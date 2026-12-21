import type { Section } from "@/lib/data-context";
import {
  buildArticleNarrationTracks,
  type ArticleNarrationTrack,
} from "@/lib/section-narration";
import { readStoredEdgeSectionAudio } from "./edge-tts-audio";
import { createRequestDeadline, runWithAbortSignal } from "./request-deadline";
import type { TtsAudioUrlResult } from "@/lib/tts-client";
import {
  DEFAULT_EDGE_TTS_VOICE,
  getEdgeTtsProfile,
  doesTtsMetadataMatch,
  isTtsMetadataValid,
} from "@/lib/tts-profile";

export const ARTICLE_AUDIO_PROFILE = getEdgeTtsProfile(DEFAULT_EDGE_TTS_VOICE);

export type AudioPlaybackStatus =
  "idle" | "loading" | "playing" | "paused" | "error";

export type AudioPlaybackMode = "single" | "play_all";

export type AudioPlaybackState = {
  status: AudioPlaybackStatus;
  sectionKey: string | null;
  sectionIdx: number | null;
  label: string | null;
  mode: AudioPlaybackMode;
  slowLoading: boolean;
};

export type QueueItem = ArticleNarrationTrack & { label: string };

export type AudioRetryTarget = Pick<
  QueueItem,
  "sectionKey" | "label" | "sectionIdx"
> & {
  ariaLabel: string;
};

export type CachedTtsMetadata = Record<string, string> | undefined;

export const createIdleAudioPlayback = (): AudioPlaybackState => ({
  status: "idle",
  sectionKey: null,
  sectionIdx: null,
  label: null,
  mode: "single",
  slowLoading: false,
});

export const buildPlayAllQueue = (article: {
  title: string;
  summary?: string;
  sections?: Section[];
}): QueueItem[] =>
  buildArticleNarrationTracks(article).map((track) => ({
    ...track,
    label: track.title,
  }));

export const getAudioRetryTarget = (
  playback: AudioPlaybackState,
  articleTitle: string,
): AudioRetryTarget => {
  if (
    playback.status === "error" &&
    playback.sectionKey &&
    playback.sectionKey !== "summary" &&
    playback.sectionIdx !== null
  ) {
    const label = playback.label ?? `${articleTitle} \u2014 Section`;
    return {
      sectionKey: playback.sectionKey,
      sectionIdx: playback.sectionIdx,
      label,
      ariaLabel: `Try generating audio for ${label} again`,
    };
  }

  return {
    sectionKey: "summary",
    sectionIdx: null,
    label: `${articleTitle} \u2014 Summary`,
    ariaLabel: "Try generating summary audio again",
  };
};

const storedOrigins = new WeakMap<TtsAudioUrlResult, string>();
const failedClips = new WeakSet<TtsAudioUrlResult>();
const failedStorage = new Set<string>();

export const rejectArticleAudio = (clip: TtsAudioUrlResult) => {
  failedClips.add(clip);
  const key = storedOrigins.get(clip);
  if (key) failedStorage.add(key);
};

export const isReusableArticleAudio = (
  result: TtsAudioUrlResult | null | undefined,
): result is TtsAudioUrlResult =>
  !!result &&
  !failedClips.has(result) &&
  result.url.startsWith("blob:") &&
  doesTtsMetadataMatch(result?.metadata, ARTICLE_AUDIO_PROFILE);

const storageRequests = new Map<string, Promise<TtsAudioUrlResult | null>>();

export const buildCachedTtsResult = (
  url: string | undefined,
  metadata: CachedTtsMetadata,
  sourceHash: string | undefined,
  byteLength?: number,
): Promise<TtsAudioUrlResult | null> | null => {
  if (
    !url ||
    !sourceHash ||
    !isTtsMetadataValid(metadata) ||
    !doesTtsMetadataMatch(metadata, ARTICLE_AUDIO_PROFILE)
  )
    return null;
  const origin = JSON.stringify([sourceHash, url]);
  if (failedStorage.has(origin)) return null;
  const key = JSON.stringify([sourceHash, url, byteLength]);
  const pending = storageRequests.get(key);
  if (pending) return pending;
  const deadline = createRequestDeadline(5_000, "Storage timeout");
  const request = runWithAbortSignal(deadline.signal, async () =>
    readStoredEdgeSectionAudio(
      await fetch(url, { signal: deadline.signal }),
      byteLength,
    ),
  )
    .then((blob) => {
      if (!blob) failedStorage.add(origin);
      if (!blob || failedStorage.has(origin)) return null;
      const result = { url: URL.createObjectURL(blob), metadata };
      storedOrigins.set(result, origin);
      return result;
    })
    .catch(() => null)
    .finally(() => {
      deadline.dispose();
      storageRequests.delete(key);
    });
  storageRequests.set(key, request);
  return request;
};
