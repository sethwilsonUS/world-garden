"use client";

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useConvex, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import type { Article } from "@/lib/data-context";
import { useArticleAudioExports } from "@/components/ArticleAudioExportProvider";
import { useBadgeProgressToasts } from "@/components/BadgeProgressToastProvider";
import { useAudioElement } from "@/hooks/useAudioElement";
import { useBadgeListenTracking } from "@/hooks/useBadgeListenTracking";
import { useMediaSession } from "@/hooks/useMediaSession";
import {
  formatRate,
  usePlaybackRate,
  type PlaybackRate,
} from "@/hooks/usePlaybackRate";
import { analytics } from "@/lib/analytics";
import {
  getCachedSummaryAudio,
  evictArticleAudio,
  preloadAudioUrl,
  primeSummaryAudio,
} from "@/lib/audio-prefetch";
import {
  awaitAudioRequest,
  bucketAudioStartupMs,
  clearAudioRequest,
  createAudioRequestCache,
  getAudioRequestResult,
  primeAudioRequest,
  resolveAudioStartup,
  selectNextWarmQueueItems,
  startAudioRequest,
  type AudioRequestOwner,
  type AudioStartupPath,
  type AudioStartupScope,
  type AudioStartupSource,
} from "@/lib/audio-startup";
import {
  ARTICLE_AUDIO_PROFILE,
  buildCachedTtsResult,
  buildPlayAllQueue,
  isReusableArticleAudio,
  createIdleAudioPlayback,
  getAudioRetryTarget,
  type AudioPlaybackMode,
  type AudioPlaybackState,
  type QueueItem,
} from "@/lib/article-audio-playback";
import { buildAwardedBadgeProgress } from "@/lib/badges";
import {
  getPlayAllSecondsRemaining,
  getSectionNavigation,
} from "@/lib/article-section-navigation";
import {
  buildArticleNarrationHash,
  buildArticleNarrationTracks,
} from "@/lib/section-narration";
import { TTS_NORM_VERSION } from "@/lib/tts-normalize";
import type { TtsAudioUrlResult } from "@/lib/tts-client";
import { ArticleNarrationChangedError } from "@/lib/tts-contract";
import { generateArticleSectionAudioUrlWithMetadata } from "@/lib/article-section-audio-client";

const PLAY_ALL_WARM_WINDOW = 2;
const SLOW_TTS_LOADING_NUDGE_MS = 8_000;

type ArticleAudioArticle = Article & {
  _id?: string;
};

type UpdateProgress = (
  slug: string,
  sectionKey: string,
  sectionIndex: number | null,
) => void;

type UseArticleAudioControllerArgs = {
  claimPlayback?: () => void;
  ownsMediaSession?: boolean;
  slug: string;
  article: ArticleAudioArticle | null;
  listenerId: string | null | undefined;
  updateProgress: UpdateProgress;
};

const getStartupNow = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

const shouldBypassAudioCacheForStress = (): boolean =>
  process.env.NODE_ENV !== "production" &&
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("ttsStress") === "1";

type NavigatorConnectionLike = {
  saveData?: boolean;
  effectiveType?: string;
};

const canUseViewportAudioWarm = (): boolean => {
  if (typeof navigator === "undefined") return false;
  const connection = (
    navigator as Navigator & {
      connection?: NavigatorConnectionLike;
    }
  ).connection;
  if (connection?.saveData) return false;
  return (
    connection?.effectiveType !== "slow-2g" &&
    connection?.effectiveType !== "2g"
  );
};

export const useArticleAudioController = ({
  slug,
  article,
  listenerId,
  updateProgress,
  claimPlayback,
  ownsMediaSession = true,
}: UseArticleAudioControllerArgs) => {
  const bypassAudioCacheForStress = shouldBypassAudioCacheForStress();
  const convex = useConvex();
  const { showBadgeProgressToasts } = useBadgeProgressToasts();
  const {
    jobs: articleAudioExports,
    exportSession,
    queueExport,
    isStartingArticle,
  } = useArticleAudioExports();
  const { rate: playbackRate, setRate: setPlaybackRate } = usePlaybackRate();

  const articleId = article?._id as Id<"articles"> | undefined;
  const activeTtsCacheKey = ARTICLE_AUDIO_PROFILE.ttsCacheKey;
  const narrationTracks = useMemo(
    () => (article ? buildArticleNarrationTracks(article) : []),
    [article],
  );
  const activeNarrationHash = useMemo(
    () => (article ? buildArticleNarrationHash(article) : null),
    [article],
  );
  const summarySourceHash = narrationTracks.find(
    (track) => track.sectionKey === "summary",
  )?.sourceHash;
  const cachedAudio = useQuery(
    api.audio.getAllSectionAudio,
    articleId
      ? {
          articleId,
          ttsNormVersion: TTS_NORM_VERSION,
          ttsCacheKey: activeTtsCacheKey,
          sourceHashes: narrationTracks.map(({ sectionKey, sourceHash }) => ({
            sectionKey,
            sourceHash,
          })),
        }
      : "skip",
  );
  const reportBadgeListenProgress = useMutation(
    api.badges.recordViewerArticleListenProgress,
  );

  const [audioError, setAudioError] = useState<string | null>(null);
  const [downloadAttempt, setDownloadAttempt] = useState<{
    articleId: string;
    exportSession: number;
    error: string | null;
  } | null>(null);
  const [audioPlayback, setAudioPlayback] = useState<AudioPlaybackState>(
    createIdleAudioPlayback,
  );
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  // The URL in the element, readable from async completions, and a counter
  // that re-runs autoplay even when a track reloads the URL already there.
  const audioUrlRef = useRef<string | null>(null);
  const [audioLoadId, setAudioLoadId] = useState(0);
  const [failedMedia, setFailedMedia] = useState<{
    sectionKey: string;
    progress?: { currentTime: number; duration: number };
  } | null>(null);
  const interruptedProgress =
    failedMedia?.sectionKey === audioPlayback.sectionKey
      ? failedMedia.progress
      : undefined;
  const [pausedForOtherMedia, setPausedForOtherMedia] = useState(false);
  const [finishedPlaying, setFinishedPlaying] = useState(false);
  const [trackingSectionKey, setTrackingSectionKey] = useState<string | null>(
    null,
  );
  const activeSectionIndex = audioPlayback.sectionIdx;
  const isPaused = audioPlayback.status === "paused";
  const isSpeaking =
    audioPlayback.status === "playing" || audioPlayback.status === "paused";
  const isPlayingAll =
    audioPlayback.mode === "play_all" && audioPlayback.status !== "idle";

  const requestId = useRef(0);
  const playAllQueue = useRef<QueueItem[]>([]);
  const playAllLookahead = useRef(new Set<string>());
  const playbackRateTrackRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const pendingAutoPlay = useRef(false);
  const [warmRegion, setWarmRegion] = useState<HTMLDivElement | null>(null);
  const viewportWarmedArticleKey = useRef<string | null>(null);
  const slowLoadingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ttsCache = useRef<Map<string, TtsAudioUrlResult>>(new Map());
  // Stop and navigation invalidate playback via requestId. Keep pending
  // public clips joinable until their deadline, failure or a narration change.
  const ttsRequestCache = useRef(createAudioRequestCache());
  const refreshRequired = useRef<ArticleNarrationChangedError | null>(null);
  const seededStartupPath = useRef<Map<string, AudioStartupPath>>(new Map());
  const activeAudioIdentityRef = useRef<string | null>(null);

  const clearSlowLoadingTimer = useCallback(() => {
    if (!slowLoadingTimer.current) return;
    clearTimeout(slowLoadingTimer.current);
    slowLoadingTimer.current = null;
  }, []);

  const startSlowLoadingTimer = useCallback(
    (currentRequest: number) => {
      clearSlowLoadingTimer();
      slowLoadingTimer.current = setTimeout(() => {
        if (requestId.current !== currentRequest) return;
        setAudioPlayback((current) =>
          current.status === "loading"
            ? { ...current, slowLoading: true }
            : current,
        );
        slowLoadingTimer.current = null;
      }, SLOW_TTS_LOADING_NUDGE_MS);
    },
    [clearSlowLoadingTimer],
  );

  const resetAudioPlayback = useCallback(() => {
    clearSlowLoadingTimer();
    audioUrlRef.current = null;
    setAudioUrl(null);
    setFailedMedia(null);
    setAudioError(null);
    setAudioPlayback(createIdleAudioPlayback());
  }, [clearSlowLoadingTimer]);

  const currentArticleExport =
    articleAudioExports.find(
      (job) =>
        job.articleId === articleId &&
        job.narrationHash === activeNarrationHash &&
        job.matchesCurrentRequest,
    ) ?? null;
  const isExportStarting = articleId ? isStartingArticle(articleId) : false;
  const isExportRunning =
    currentArticleExport?.status === "queued" ||
    currentArticleExport?.status === "running";
  const downloading = isExportStarting || isExportRunning;
  const downloadProgress = downloading
    ? {
        current: currentArticleExport?.completedSectionCount ?? 0,
        total: Math.max(currentArticleExport?.sectionCount ?? 1, 1),
      }
    : { current: 0, total: 0 };
  const downloadStatus = currentArticleExport?.status ?? null;
  const downloadStage = currentArticleExport?.stage ?? null;
  const readyDownloadHref =
    currentArticleExport?.status === "ready"
      ? `/api/article/audio-export/${currentArticleExport._id}?download=1`
      : undefined;
  if (
    downloadAttempt &&
    (downloadAttempt.articleId !== articleId ||
      downloadAttempt.exportSession !== exportSession ||
      (downloadAttempt.error !== null && (downloading || readyDownloadHref)))
  ) {
    setDownloadAttempt(null);
  }

  useEffect(
    () => () => {
      requestId.current += 1;
      clearSlowLoadingTimer();
      if (playbackRateTrackRef.current) {
        clearTimeout(playbackRateTrackRef.current);
        playbackRateTrackRef.current = null;
      }
      pendingAutoPlay.current = false;
    },
    [clearSlowLoadingTimer],
  );

  const generateTtsFromApi = useCallback(
    async (
      text: string,
      sectionKey: string,
      options: { force?: boolean; owner?: AudioRequestOwner } = {},
    ): Promise<TtsAudioUrlResult> => {
      const ready = ttsCache.current.get(sectionKey);
      if (!options.force && isReusableArticleAudio(ready)) return ready;
      if (refreshRequired.current) throw refreshRequired.current;

      const narrationTrack = narrationTracks.find(
        (track) => track.sectionKey === sectionKey,
      );
      if (!narrationTrack) {
        throw new Error("Article narration changed; refresh and try again.");
      }

      const generationRequestId = requestId.current;
      const requestCache = ttsRequestCache.current;
      const result = await startAudioRequest(
        requestCache,
        sectionKey,
        async () => {
          const clip = await generateArticleSectionAudioUrlWithMetadata({
            slug,
            sectionKey,
            sourceHash: narrationTrack.sourceHash,
            localText: text,
          }).catch((error) => {
            // Let loaded audio finish. A speculative 409 is permanent for this
            // narration and must not trigger the usual foreground retry.
            if (
              error instanceof ArticleNarrationChangedError &&
              requestCache === ttsRequestCache.current
            ) {
              refreshRequired.current = error;
            }
            throw error;
          });
          if (!isReusableArticleAudio(clip)) {
            throw new Error(
              "The narrator changed. Refresh the page to listen.",
            );
          }
          return clip;
        },
        {
          force: options.force,
          owner: options.owner,
        },
      );

      if (
        requestId.current === generationRequestId &&
        ttsRequestCache.current === requestCache
      ) {
        ttsCache.current.set(sectionKey, result);
      }
      return result;
    },
    [narrationTracks, slug],
  );

  const getTextForSection = useCallback(
    (sectionKey: string): string =>
      narrationTracks.find((track) => track.sectionKey === sectionKey)?.text ??
      "",
    [narrationTracks],
  );

  const getCachedAudioResult = useCallback(
    (sectionKey: string) => {
      if (bypassAudioCacheForStress) return null;
      return buildCachedTtsResult(
        cachedAudio?.urls[sectionKey],
        cachedAudio?.metadata?.[sectionKey],
        narrationTracks.find((track) => track.sectionKey === sectionKey)
          ?.sourceHash,
        cachedAudio?.byteLengths?.[sectionKey],
      );
    },
    [bypassAudioCacheForStress, cachedAudio, narrationTracks],
  );

  const getPrefetchedAudio = useCallback(
    (sectionKey: string) => {
      const result =
        getAudioRequestResult(ttsRequestCache.current, sectionKey) ??
        (sectionKey === "summary"
          ? getCachedSummaryAudio(slug, summarySourceHash)
          : null);
      return isReusableArticleAudio(result) ? result : null;
    },
    [slug, summarySourceHash],
  );

  const seedAudioResult = useCallback(
    (
      sectionKey: string,
      result: TtsAudioUrlResult,
      startupPath?: AudioStartupPath,
    ) => {
      ttsCache.current.set(sectionKey, result);
      primeAudioRequest(ttsRequestCache.current, sectionKey, result);
      if (sectionKey === "summary") {
        primeSummaryAudio(slug, result, summarySourceHash);
      }
      preloadAudioUrl(result.url);
      if (startupPath) {
        seededStartupPath.current.set(sectionKey, startupPath);
      }
    },
    [slug, summarySourceHash],
  );

  const trackAudioStartup = useCallback(
    (
      scope: AudioStartupScope,
      source: AudioStartupSource,
      path: AudioStartupPath,
      result: TtsAudioUrlResult,
      startedAt: number,
    ) => {
      analytics.audioStartup({
        scope,
        source,
        path,
        provider: result.metadata.provider,
        timing: bucketAudioStartupMs(getStartupNow() - startedAt),
      });
    },
    [],
  );

  // Hints may verify stored bytes. Only listening may start synthesis.
  const preloadCachedAudio = useCallback(
    (sectionKey: string): Promise<TtsAudioUrlResult | null> | null => {
      const ready =
        ttsCache.current.get(sectionKey) ?? getPrefetchedAudio(sectionKey);
      if (isReusableArticleAudio(ready)) {
        preloadAudioUrl(ready.url);
        return Promise.resolve(ready);
      }
      const requests = ttsRequestCache.current;
      if (requests.has(sectionKey)) return null;
      const reading = getCachedAudioResult(sectionKey);
      if (!reading) return null;
      return reading.then((result) => {
        if (
          isReusableArticleAudio(result) &&
          ttsRequestCache.current === requests &&
          !requests.has(sectionKey) &&
          !ttsCache.current.has(sectionKey)
        ) {
          seedAudioResult(sectionKey, result, "convex");
        }
        return result;
      });
    },
    [getCachedAudioResult, getPrefetchedAudio, seedAudioResult],
  );

  const warmSummaryForIntent = useCallback(() => {
    preloadCachedAudio("summary");
  }, [preloadCachedAudio]);

  const warmPlayAllSection = useCallback(
    async (sectionKey: string): Promise<TtsAudioUrlResult | null> => {
      const warmRequestId = requestId.current;
      const pending = preloadCachedAudio(sectionKey);
      const cached = pending && (await pending);
      if (cached || requestId.current !== warmRequestId) return cached;

      const text = getTextForSection(sectionKey);
      if (!text) return null;

      try {
        const result = await generateTtsFromApi(text, sectionKey, {
          owner: "warm",
        });
        if (requestId.current !== warmRequestId) return null;
        seedAudioResult(sectionKey, result, "prefetch");
        return result;
      } catch {
        seededStartupPath.current.delete(sectionKey);
        return null;
      }
    },
    [
      generateTtsFromApi,
      getTextForSection,
      preloadCachedAudio,
      seedAudioResult,
    ],
  );

  const warmPlayAllQueue = useCallback(
    (queue: QueueItem[]) => {
      for (const item of selectNextWarmQueueItems(
        queue,
        PLAY_ALL_WARM_WINDOW,
      )) {
        // The window overlaps as tracks load. A failed lookahead gets its
        // next attempt when playback reaches it, without widening the window.
        if (playAllLookahead.current.has(item.sectionKey)) continue;
        playAllLookahead.current.add(item.sectionKey);
        void warmPlayAllSection(item.sectionKey);
      }
    },
    [warmPlayAllSection],
  );

  const warmPlayAllForIntent = useCallback(() => {
    warmSummaryForIntent();
    for (const item of selectNextWarmQueueItems(
      narrationTracks,
      PLAY_ALL_WARM_WINDOW,
    )) {
      preloadCachedAudio(item.sectionKey);
    }
  }, [narrationTracks, preloadCachedAudio, warmSummaryForIntent]);

  const audioEndedRef = useRef<() => void>(() => {});

  const {
    audioRef,
    playing: audioElPlaying,
    currentTime: audioElCurrentTime,
    duration: audioElDuration,
    play: audioElPlay,
    pause: audioElPause,
    seek: audioElSeek,
    skip: audioElSkip,
  } = useAudioElement({
    url: audioUrl,
    onEnded: () => {
      if (audioLoadId === requestId.current) audioEndedRef.current();
    },
    // "play" can fire before the browser has decoded a single frame.
    playingEvent: "playing",
    onPlayingChange: (playing) => {
      if (playing) {
        if (audioLoadId !== requestId.current) return;
        const { sectionKey, sectionIdx, status } = audioPlayback;
        if (status === "idle" || status === "error") return;
        setFailedMedia(null);
        if (
          sectionKey &&
          sectionKey !== trackingSectionKey &&
          narrationTracks.find((track) => track.sectionKey === sectionKey)
            ?.countsTowardProgress
        ) {
          setTrackingSectionKey(sectionKey);
          updateProgress(slug, sectionKey, sectionIdx);
        }
        setPausedForOtherMedia(false);
        clearSlowLoadingTimer();
        setAudioPlayback((current) =>
          current.status === "idle" || current.status === "error"
            ? current
            : { ...current, status: "playing", slowLoading: false },
        );
      } else {
        setAudioPlayback((current) =>
          current.status === "playing"
            ? { ...current, status: "paused", slowLoading: false }
            : current,
        );
      }
    },
    playbackRate,
  });

  // A cached section can already be playing when the first reader resolves.
  // Only save a position if playback continues for that confirmed reader.
  // Never carry a cursor across sign-in, sign-out or account changes.
  const awaitingFirstReader = useRef(listenerId === undefined);
  useEffect(() => {
    if (!awaitingFirstReader.current || listenerId === undefined) return;
    awaitingFirstReader.current = false;
    const audio = audioRef.current;
    if (!audio || !trackingSectionKey || !isSpeaking) return;

    // Keep the same reader and load through a pause. A seek or a resume
    // establishes a new starting point, not evidence of listening.
    const events = new AbortController();
    const { signal } = events;
    let position: number | null = null;
    const markPosition = () => {
      position = audio.paused || audio.seeking ? null : audio.currentTime;
    };
    markPosition();
    audio.addEventListener("pause", markPosition, { signal });
    audio.addEventListener("playing", markPosition, { signal });
    audio.addEventListener("seeking", markPosition, { signal });
    audio.addEventListener("seeked", markPosition, { signal });
    const record = () => {
      if (
        audioLoadId === requestId.current &&
        !audio.paused &&
        !audio.seeking &&
        position !== null &&
        audio.currentTime > position
      ) {
        events.abort();
        updateProgress(slug, trackingSectionKey, audioPlayback.sectionIdx);
      }
    };
    audio.addEventListener("timeupdate", record, { signal });
    return () => events.abort();
  }, [
    listenerId,
    audioRef,
    audioLoadId,
    isSpeaking,
    audioPlayback.sectionIdx,
    trackingSectionKey,
    slug,
    articleId,
    activeNarrationHash,
    updateProgress,
  ]);

  /**
   * Put a track's audio in the element. Returning to the URL that is already
   * loaded (Next, then Previous before the next section arrives) changes no
   * state, so start it from the beginning and count the load to re-run the
   * autoplay effect.
   */
  const loadAudioUrl = useCallback(
    (url: string) => {
      if (audioUrlRef.current === url) audioElSeek(0);
      audioUrlRef.current = url;
      setAudioUrl(url);
      setAudioLoadId(requestId.current);
    },
    [audioElSeek],
  );

  const pauseForOtherMedia = useCallback(() => {
    setPausedForOtherMedia(true);
    audioElPause();
  }, [audioElPause]);

  const failPlayback = useEffectEvent((currentRequest: number) => {
    const audio = audioRef.current;
    const { sectionKey } = audioPlayback;
    if (!audio || !sectionKey || requestId.current !== currentRequest) return;
    // Both the play promise and the native error event can report this load.
    requestId.current += 1;
    const failed = ttsCache.current.get(sectionKey);
    if (failed && failed.url === audioUrlRef.current) {
      evictArticleAudio(
        slug,
        failed,
        sectionKey === "summary" ? summarySourceHash : undefined,
      );
      ttsCache.current.delete(sectionKey);
      clearAudioRequest(ttsRequestCache.current, sectionKey);
      seededStartupPath.current.delete(sectionKey);
    }
    // An undecodable clip needs a fresh URL even if we never played it.
    // The element may still report the previous section's playhead.
    const hasMetadata = Number.isFinite(audio.duration) && audio.duration > 0;
    const duration = hasMetadata ? audio.duration : audioElDuration;
    const currentTime = hasMetadata ? audio.currentTime : audioElCurrentTime;
    setFailedMedia({
      sectionKey,
      progress:
        isSpeaking && duration > 0
          ? { currentTime, duration }
          : interruptedProgress,
    });
    audio.pause();
    audioUrlRef.current = null;
    setAudioUrl(null);
    clearSlowLoadingTimer();
    setTrackingSectionKey(null);
    setAudioPlayback((current) => ({
      ...current,
      status: "error",
      slowLoading: false,
    }));
    setAudioError("Audio playback failed.");
  });

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || !audioUrl) return;
    const onError = () => {
      if (audio.error?.code === 1) return; // MEDIA_ERR_ABORTED
      failPlayback(audioLoadId);
    };
    audio.addEventListener("error", onError);
    return () => audio.removeEventListener("error", onError);
  }, [audioLoadId, audioRef, audioUrl]);

  const startReadyAudio = useEffectEvent((audio: HTMLAudioElement) => {
    const currentRequest = requestId.current;
    if (failedMedia?.sectionKey === audioPlayback.sectionKey) {
      audioElSeek(interruptedProgress?.currentTime ?? 0);
    }
    const leavePaused = () => {
      if (requestId.current !== currentRequest) return;
      clearSlowLoadingTimer();
      setAudioPlayback((current) =>
        current.status === "loading" || current.status === "playing"
          ? { ...current, status: "paused", slowLoading: false }
          : current,
      );
    };

    // A sample or podcast can start while this track is still generating.
    // Keep the resulting source and queue ready for an explicit resume.
    if (pausedForOtherMedia) leavePaused();
    else
      audio.play()?.catch((error: unknown) => {
        if (
          error instanceof DOMException &&
          error.name === "NotSupportedError"
        ) {
          failPlayback(currentRequest);
        } else {
          leavePaused();
        }
      });
  });

  useEffect(() => {
    if (
      !audioUrl ||
      !pendingAutoPlay.current ||
      audioLoadId !== requestId.current
    )
      return;
    pendingAutoPlay.current = false;
    if (audioRef.current) startReadyAudio(audioRef.current);

    if (isPlayingAll && playAllQueue.current.length > 0) {
      warmPlayAllQueue(playAllQueue.current);
    }
  }, [audioLoadId, audioUrl, audioRef, isPlayingAll, warmPlayAllQueue]);

  const activeAudioIdentity = activeNarrationHash
    ? `${activeNarrationHash}::${activeTtsCacheKey}`
    : null;

  useEffect(() => {
    if (
      activeAudioIdentityRef.current &&
      activeAudioIdentityRef.current !== activeAudioIdentity
    ) {
      requestId.current += 1;
      clearSlowLoadingTimer();
      ttsCache.current.clear();
      ttsRequestCache.current = createAudioRequestCache();
      refreshRequired.current = null;
      seededStartupPath.current.clear();
      playAllQueue.current = [];
      pendingAutoPlay.current = false;
      viewportWarmedArticleKey.current = null;
      setTrackingSectionKey(null);
      setAudioError(null);
      setFinishedPlaying(false);
      audioRef.current?.pause();
      resetAudioPlayback();
    }
    activeAudioIdentityRef.current = activeAudioIdentity;
  }, [
    activeAudioIdentity,
    audioRef,
    clearSlowLoadingTimer,
    resetAudioPlayback,
  ]);

  useEffect(() => {
    if (!article) return;
    if (!canUseViewportAudioWarm()) return;
    const viewportWarmKey = `${activeTtsCacheKey}::${slug}`;
    if (!warmRegion || typeof IntersectionObserver === "undefined") return;

    const preloadVisibleAudio = () => {
      warmSummaryForIntent();
      const first = narrationTracks.find((track) => track.sectionIdx !== null);
      if (first) preloadCachedAudio(first.sectionKey);
    };
    if (viewportWarmedArticleKey.current === viewportWarmKey) {
      // The cache subscription may resolve after the first intersection.
      preloadVisibleAudio();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;

        observer.disconnect();
        viewportWarmedArticleKey.current = viewportWarmKey;
        preloadVisibleAudio();
      },
      { rootMargin: "160px 0px" },
    );

    observer.observe(warmRegion);
    return () => observer.disconnect();
  }, [
    article,
    activeTtsCacheKey,
    narrationTracks,
    preloadCachedAudio,
    slug,
    warmSummaryForIntent,
    warmRegion,
  ]);

  const generateAudio = useCallback(
    (
      sectionKey: string,
      label: string,
      sectionIdx: number | null,
      source: AudioStartupSource = sectionKey === "summary"
        ? "summary"
        : "section",
    ) => {
      const currentRequest = ++requestId.current;
      const startupStartedAt = getStartupNow();
      const scope: AudioStartupScope =
        sectionKey === "summary" ? "summary" : "section";
      const playbackMode: AudioPlaybackMode =
        source === "play_all" ||
        source === "auto_next" ||
        (source === "retry" && isPlayingAll)
          ? "play_all"
          : "single";
      const narrationTrack = narrationTracks.find(
        (track) => track.sectionKey === sectionKey,
      );

      if (
        narrationTrack &&
        !narrationTrack.individuallyPlayable &&
        playbackMode !== "play_all"
      ) {
        setAudioError("Section is not available for audio.");
        setAudioPlayback({
          status: "error",
          sectionKey,
          sectionIdx,
          label,
          mode: playbackMode,
          slowLoading: false,
        });
        return;
      }

      if (source !== "auto_next") {
        setPausedForOtherMedia(false);
        claimPlayback?.();
      }
      const replaceBrokenAudio =
        source === "retry" && failedMedia?.sectionKey === sectionKey;
      if (!replaceBrokenAudio) setFailedMedia(null);
      setAudioError(null);
      setAudioPlayback({
        status: "loading",
        sectionKey,
        sectionIdx,
        label,
        mode: playbackMode,
        slowLoading: false,
      });
      // A request, including one for the final section, isn't a listen.
      setTrackingSectionKey(null);
      setFinishedPlaying(false);

      const memoryCached =
        !replaceBrokenAudio && ttsCache.current.get(sectionKey);
      if (memoryCached && isReusableArticleAudio(memoryCached)) {
        const startupPath =
          seededStartupPath.current.get(sectionKey) ?? "memory";
        seededStartupPath.current.delete(sectionKey);
        loadAudioUrl(memoryCached.url);
        pendingAutoPlay.current = true;
        trackAudioStartup(
          scope,
          source,
          startupPath,
          memoryCached,
          startupStartedAt,
        );
        return;
      }

      const textContent = getTextForSection(sectionKey);
      if (!textContent) {
        setAudioError("Section does not contain source text to read aloud.");
        setAudioPlayback({
          status: "error",
          sectionKey,
          sectionIdx,
          label,
          mode: playbackMode,
          slowLoading: false,
        });
        return;
      }

      startSlowLoadingTimer(currentRequest);
      pendingAutoPlay.current = true;

      const finishWithAudio = (
        path: AudioStartupPath,
        result: TtsAudioUrlResult,
      ) => {
        if (requestId.current !== currentRequest) return;
        clearSlowLoadingTimer();
        seedAudioResult(sectionKey, result);
        seededStartupPath.current.delete(sectionKey);
        loadAudioUrl(result.url);
        trackAudioStartup(scope, source, path, result, startupStartedAt);
      };

      const prefetchedAudio = replaceBrokenAudio
        ? null
        : getPrefetchedAudio(sectionKey);
      // Both lookahead and a previous Play have their own deadline.
      const inflightAudio =
        replaceBrokenAudio || prefetchedAudio
          ? null
          : awaitAudioRequest(ttsRequestCache.current, sectionKey);
      const stored =
        replaceBrokenAudio || prefetchedAudio || inflightAudio
          ? null
          : getCachedAudioResult(sectionKey);
      resolveAudioStartup({
        memory: null,
        convex: null,
        prefetched: prefetchedAudio,
        inflight: inflightAudio ?? stored,
        generate: () => {
          // Lookahead may fail after the listener has stopped or moved on.
          if (requestId.current !== currentRequest) {
            throw new DOMException("Playback cancelled", "AbortError");
          }
          return generateTtsFromApi(textContent, sectionKey, {
            force: replaceBrokenAudio,
          });
        },
      })
        .then(({ path, result }) => {
          finishWithAudio(
            stored && path === "prefetch" ? "convex" : path,
            result,
          );
        })
        .catch((error) => {
          if (requestId.current !== currentRequest) return;
          clearSlowLoadingTimer();
          seededStartupPath.current.delete(sectionKey);
          clearAudioRequest(ttsRequestCache.current, sectionKey);
          pendingAutoPlay.current = false;

          setAudioPlayback({
            status: "error",
            sectionKey,
            sectionIdx,
            label,
            mode: playbackMode,
            slowLoading: false,
          });
          setAudioError(
            error instanceof Error ? error.message : "Audio generation failed",
          );
        });
    },
    [
      claimPlayback,
      clearSlowLoadingTimer,
      failedMedia,
      generateTtsFromApi,
      getCachedAudioResult,
      getPrefetchedAudio,
      getTextForSection,
      isPlayingAll,
      loadAudioUrl,
      narrationTracks,
      seedAudioResult,
      startSlowLoadingTimer,
      trackAudioStartup,
    ],
  );

  const handleAudioEnded = useCallback(() => {
    if (!isSpeaking) return;
    if (isPlayingAll && playAllQueue.current.length > 0) {
      const next = playAllQueue.current.shift()!;
      generateAudio(next.sectionKey, next.label, next.sectionIdx, "auto_next");
      return;
    }

    pendingAutoPlay.current = false;
    setTrackingSectionKey(null);
    resetAudioPlayback();
    if (isPlayingAll) {
      setFinishedPlaying(true);
    }
  }, [generateAudio, isPlayingAll, isSpeaking, resetAudioPlayback]);

  useEffect(() => {
    audioEndedRef.current = handleAudioEnded;
  });

  const handlePlayAll = useCallback(() => {
    if (!article) return;
    const summaryOnly = narrationTracks.every(
      (track) => track.mode === "summary",
    );
    analytics.playAll(summaryOnly ? "summary" : "full");
    const queue = buildPlayAllQueue(article);
    if (queue.length === 0) return;
    audioElPause();

    const first = queue.shift()!;
    playAllQueue.current = queue;
    playAllLookahead.current.clear();
    generateAudio(first.sectionKey, first.label, first.sectionIdx, "play_all");
    warmPlayAllQueue(queue);
  }, [article, audioElPause, generateAudio, narrationTracks, warmPlayAllQueue]);

  const handleStopPlayAll = useCallback(() => {
    requestId.current += 1;
    playAllQueue.current = [];
    pendingAutoPlay.current = false;
    setTrackingSectionKey(null);
    resetAudioPlayback();
    audioElPause();
  }, [audioElPause, resetAudioPlayback]);

  const handleSkipSection = useCallback(() => {
    if (!isPlayingAll) return;
    requestId.current += 1;
    pendingAutoPlay.current = false;
    clearSlowLoadingTimer();
    // Skipping is an explicit request to hear this article again.
    setPausedForOtherMedia(false);
    audioElPause();
    if (playAllQueue.current.length > 0) {
      const next = playAllQueue.current.shift()!;
      // "auto_next" does not claim on its own; a listener's skip does.
      claimPlayback?.();
      generateAudio(next.sectionKey, next.label, next.sectionIdx, "auto_next");
    } else {
      setTrackingSectionKey(null);
      resetAudioPlayback();
    }
  }, [
    audioElPause,
    claimPlayback,
    clearSlowLoadingTimer,
    generateAudio,
    isPlayingAll,
    resetAudioPlayback,
  ]);

  const sectionNavigation = useMemo(
    () => getSectionNavigation(narrationTracks, audioPlayback.sectionKey),
    [audioPlayback.sectionKey, narrationTracks],
  );

  /**
   * Start a different track from the player. Play all keeps going from the
   * new place; a single section stays a single section.
   */
  const navigateToTrack = useCallback(
    (trackIndex: number, continuePlayAll: boolean) => {
      const target = narrationTracks[trackIndex];
      if (!target) return;
      requestId.current += 1;
      pendingAutoPlay.current = false;
      clearSlowLoadingTimer();
      // Choosing a section is an explicit request to hear this article.
      setPausedForOtherMedia(false);
      audioElPause();

      if (continuePlayAll) {
        playAllQueue.current = narrationTracks
          .slice(trackIndex + 1)
          .map((track) => ({ ...track, label: track.title }));
        claimPlayback?.();
        generateAudio(
          target.sectionKey,
          target.title,
          target.sectionIdx,
          "auto_next",
        );
        return;
      }

      playAllQueue.current = [];
      generateAudio(
        target.sectionKey,
        target.title,
        target.sectionIdx,
        target.sectionKey === "summary" ? "summary" : "section",
      );
    },
    [
      audioElPause,
      claimPlayback,
      clearSlowLoadingTimer,
      generateAudio,
      narrationTracks,
    ],
  );

  const handlePreviousSection = useCallback(() => {
    const { previousIndex, previousStartIndex } = sectionNavigation;
    if (previousIndex === null) return;
    if (isPlayingAll)
      navigateToTrack(previousStartIndex ?? previousIndex, true);
    else navigateToTrack(previousIndex, false);
  }, [isPlayingAll, navigateToTrack, sectionNavigation]);

  const handleNextSection = useCallback(() => {
    // Play all already has its queue; skipping past the end finishes it.
    if (isPlayingAll) {
      handleSkipSection();
      return;
    }
    const { nextIndex } = sectionNavigation;
    if (nextIndex !== null) navigateToTrack(nextIndex, false);
  }, [handleSkipSection, isPlayingAll, navigateToTrack, sectionNavigation]);

  const canGoToPreviousSection = sectionNavigation.previousIndex !== null;
  const canGoToNextSection =
    isPlayingAll || sectionNavigation.nextIndex !== null;

  const navigationTarget = (trackIndex: number | null) => {
    const track = trackIndex === null ? undefined : narrationTracks[trackIndex];
    if (!track) return null;
    return {
      sectionKey: track.sectionKey,
      title:
        track.sectionIdx === null
          ? "Summary"
          : (article?.sections?.[track.sectionIdx]?.title ?? track.title),
    };
  };

  // While loading or after an unsuccessful request the element can still
  // contain the previous section. Only show progress from the current one.
  const audioProgress =
    audioUrl && isSpeaking
      ? {
          currentTime: audioElCurrentTime,
          duration: audioElDuration || interruptedProgress?.duration || 0,
        }
      : interruptedProgress;
  const playAllSecondsRemaining = isPlayingAll
    ? getPlayAllSecondsRemaining({
        tracks: narrationTracks,
        sectionKey: audioPlayback.sectionKey,
        currentTime: audioProgress?.currentTime ?? 0,
        duration: audioProgress?.duration ?? Number.NaN,
        durations: cachedAudio?.durations,
        playbackRate,
      })
    : null;

  const mediaSessionTitle =
    isSpeaking || audioElPlaying
      ? (audioPlayback.label ??
        (activeSectionIndex != null && article?.sections?.[activeSectionIndex]
          ? `${article.sections[activeSectionIndex].title} — ${article.title}`
          : article
            ? `Summary — ${article.title}`
            : null))
      : null;

  useMediaSession({
    enabled:
      ownsMediaSession &&
      !pausedForOtherMedia &&
      audioPlayback.status !== "error",
    title: mediaSessionTitle,
    artworkUrl: article?.thumbnailUrl,
    playing: audioElPlaying,
    currentTime: audioElCurrentTime,
    duration: audioElDuration,
    playbackRate,
    onPlay: audioElPlay,
    onPause: audioElPause,
    onSeekForward: () => audioElSkip(10),
    onSeekBackward: () => audioElSkip(-10),
    onSeekTo: audioElSeek,
    onStop: handleStopPlayAll,
    onPreviousTrack: canGoToPreviousSection ? handlePreviousSection : undefined,
    onNextTrack: canGoToNextSection ? handleNextSection : undefined,
  });

  useBadgeListenTracking({
    listenerId,
    articleId,
    wikiPageId: article?.wikiPageId,
    revisionId: article?.revisionId,
    narrationVersion: article?.narrationVersion,
    slug,
    title: article?.title,
    summaryText: article?.summary,
    sections: article?.sections ?? [],
    sectionDurations: cachedAudio?.durations,
    trackingSectionKey,
    audioDurationSeconds: audioElDuration,
    isPlaying: audioElPlaying,
    audioRef,
    reportProgress: reportBadgeListenProgress,
    resolveAwardedBadges: async (awardedBadgeKeys) => {
      const viewerBadgeProgress = await convex.query(
        api.badges.getViewerBadgeProgress,
        {},
      );

      return viewerBadgeProgress.badges
        .filter((badge) => awardedBadgeKeys.includes(badge.key))
        .map((badge) => buildAwardedBadgeProgress(badge.key, badge.exp));
    },
    onBadgesAwarded: ({ articleTitle, badges }) => {
      showBadgeProgressToasts({ articleTitle, badges });
    },
  });

  const handlePlaybackRateChange = useCallback(
    (rate: PlaybackRate) => {
      setPlaybackRate(rate);
      if (playbackRateTrackRef.current) {
        clearTimeout(playbackRateTrackRef.current);
      }
      playbackRateTrackRef.current = setTimeout(() => {
        analytics.playbackSpeed(formatRate(rate));
        playbackRateTrackRef.current = null;
      }, 2_000);
    },
    [setPlaybackRate],
  );

  const handleTogglePlayAll = useCallback(() => {
    if (isPaused) {
      audioElPlay();
      setAudioPlayback((current) =>
        current.status === "paused"
          ? { ...current, status: "playing", slowLoading: false }
          : current,
      );
    } else {
      audioElPause();
      setAudioPlayback((current) =>
        current.status === "playing"
          ? { ...current, status: "paused", slowLoading: false }
          : current,
      );
    }
  }, [audioElPause, audioElPlay, isPaused]);

  const handleListenSection = useCallback(
    (index: number) => {
      if (!article) return;
      if (activeSectionIndex === index && isSpeaking) {
        if (audioElPlaying) {
          audioElPause();
          setAudioPlayback((current) =>
            current.status === "playing"
              ? { ...current, status: "paused", slowLoading: false }
              : current,
          );
        } else {
          audioElPlay();
          setAudioPlayback((current) =>
            current.status === "paused"
              ? { ...current, status: "playing", slowLoading: false }
              : current,
          );
        }
        return;
      }
      playAllQueue.current = [];
      pendingAutoPlay.current = false;
      clearSlowLoadingTimer();
      audioElPause();
      analytics.listenSection();
      const section = (article.sections ?? [])[index];
      if (!section) return;
      generateAudio(
        `section-${index}`,
        `${section.title} — ${article.title}`,
        index,
        "section",
      );
    },
    [
      activeSectionIndex,
      article,
      audioElPause,
      audioElPlay,
      audioElPlaying,
      clearSlowLoadingTimer,
      generateAudio,
      isSpeaking,
    ],
  );

  const handleListenSummary = useCallback(() => {
    if (!article) return;
    warmSummaryForIntent();
    if (audioPlayback.sectionKey === "summary" && isSpeaking) {
      if (audioElPlaying) {
        audioElPause();
        setAudioPlayback((current) =>
          current.status === "playing"
            ? { ...current, status: "paused", slowLoading: false }
            : current,
        );
      } else {
        audioElPlay();
        setAudioPlayback((current) =>
          current.status === "paused"
            ? { ...current, status: "playing", slowLoading: false }
            : current,
        );
      }
      return;
    }
    playAllQueue.current = [];
    pendingAutoPlay.current = false;
    clearSlowLoadingTimer();
    audioElPause();
    analytics.listenSection();
    generateAudio("summary", `${article.title} — Summary`, null, "summary");
  }, [
    article,
    audioElPause,
    audioElPlay,
    audioElPlaying,
    audioPlayback.sectionKey,
    clearSlowLoadingTimer,
    generateAudio,
    isSpeaking,
    warmSummaryForIntent,
  ]);

  const handleWarmSection = useCallback(
    (index: number) => {
      preloadCachedAudio(`section-${index}`);
    },
    [preloadCachedAudio],
  );

  const handleDownloadAll = useCallback(async () => {
    if (!article || !articleId || downloading) return;
    const summaryOnly = narrationTracks.every(
      (track) => track.mode === "summary",
    );
    analytics.downloadAll(summaryOnly ? "summary" : "full");

    const attempt = { articleId, exportSession, error: null };
    setDownloadAttempt(attempt);
    try {
      await queueExport({ articleId, title: article.title });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Could not queue article download.";
      // An account switch or a newer attempt may have superseded this request.
      setDownloadAttempt((current) =>
        current === attempt ? { ...attempt, error: message } : current,
      );
    }
  }, [
    article,
    articleId,
    downloading,
    exportSession,
    narrationTracks,
    queueExport,
  ]);

  const handleRetry = useCallback(() => {
    if (!article) return;
    const target = getAudioRetryTarget(audioPlayback, article.title);
    if (target.sectionKey === "summary") {
      warmSummaryForIntent();
    }
    generateAudio(target.sectionKey, target.label, target.sectionIdx, "retry");
  }, [article, audioPlayback, generateAudio, warmSummaryForIntent]);

  const handleResume = useCallback(
    (sectionKey: string, sectionIndex: number | null) => {
      if (!article) return;
      const requestedSection =
        sectionIndex !== null ? (article.sections ?? [])[sectionIndex] : null;
      const requestedTrack = narrationTracks.find(
        (track) => track.sectionKey === sectionKey,
      );
      const nextPlayableTrack =
        requestedTrack && !requestedTrack.individuallyPlayable
          ? narrationTracks.find(
              (track) =>
                track.sectionIdx !== null &&
                track.sectionIdx > (sectionIndex ?? -1) &&
                track.individuallyPlayable,
            )
          : requestedTrack;
      const index =
        requestedSection && nextPlayableTrack?.individuallyPlayable
          ? nextPlayableTrack.sectionIdx
          : null;
      const section = index !== null ? (article.sections ?? [])[index] : null;
      const label = section
        ? `${section.title} — ${article.title}`
        : `${article.title} — Summary`;
      if (index === null) {
        warmSummaryForIntent();
      }
      generateAudio(
        index !== null ? nextPlayableTrack!.sectionKey : "summary",
        label,
        index,
        "resume",
      );
    },
    [article, generateAudio, narrationTracks, warmSummaryForIntent],
  );

  const handleStartFromBeginning = useCallback(() => {
    if (!article) return;
    warmSummaryForIntent();
    generateAudio("summary", `${article.title} — Summary`, null, "start_over");
  }, [article, generateAudio, warmSummaryForIntent]);

  const retryTarget = getAudioRetryTarget(
    audioPlayback,
    article?.title ?? "Article",
  );

  return {
    state: {
      playback: audioPlayback,
      error: audioError,
      retryLabel: retryTarget.ariaLabel,
      finishedPlaying,
      playbackRate,
      sectionDurations: cachedAudio?.durations,
      navigation: {
        position: sectionNavigation.position,
        previous: navigationTarget(sectionNavigation.previousIndex),
        next: navigationTarget(sectionNavigation.nextIndex),
        canGoToPrevious: canGoToPreviousSection,
        canGoToNext: canGoToNextSection,
        playAllSecondsRemaining,
      },
      audioProgress,
      download: {
        error: downloadAttempt?.error ?? null,
        href: readyDownloadHref,
        downloading,
        progress: downloadProgress,
        status: downloadStatus,
        stage: downloadStage,
      },
    },
    actions: {
      listenSection: handleListenSection,
      listenSummary: handleListenSummary,
      playAll: handlePlayAll,
      warmPlayAll: warmPlayAllForIntent,
      warmSummary: warmSummaryForIntent,
      warmSection: handleWarmSection,
      stopPlayAll: handleStopPlayAll,
      pauseForOtherMedia,
      togglePlayAll: handleTogglePlayAll,
      skipSection: handleSkipSection,
      previousSection: handlePreviousSection,
      nextSection: handleNextSection,
      downloadAll: handleDownloadAll,
      retry: handleRetry,
      resume: handleResume,
      startFromBeginning: handleStartFromBeginning,
      changePlaybackRate: handlePlaybackRateChange,
      seek: audioElSeek,
      skipBy: audioElSkip,
      togglePlayback: handleTogglePlayAll,
    },
    audioElement: {
      ref: audioRef,
      src: audioUrl,
      warmRegionRef: setWarmRegion,
    },
  } as const;
};
