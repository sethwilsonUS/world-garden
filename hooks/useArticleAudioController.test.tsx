// @vitest-environment jsdom

import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Article } from "@/lib/data-context";
import type { TtsAudioUrlResult } from "@/lib/tts-client";
import {
  type TtsProvider,
} from "@/lib/tts-profile";
import { ariaMetadata, marinMetadata } from "@/test-utils/tts-metadata";
import {
  buildArticleNarrationHash,
  buildArticleNarrationTracks,
} from "@/lib/section-narration";
import { createTestSection } from "@/lib/test-section-narration";
import { useMediaSession } from "@/hooks/useMediaSession";
import { useArticleAudioController } from "./useArticleAudioController";
import { ArticleReaderContext, useArticleVisit, useHistory } from "./useHistory";

const mocks = vi.hoisted(() => ({
  audioStartup: vi.fn(),
  claimPlayback: vi.fn(),
  downloadAll: vi.fn(),
  exportJobs: [] as Array<Record<string, unknown>>,
  exportSession: 0,
  exportStarting: false,
  generateTts: vi.fn(),
  listenSection: vi.fn(),
  mutation: vi.fn(),
  playbackSpeed: vi.fn(),
  playAll: vi.fn(),
  queueExport: vi.fn(),
  query: vi.fn(),
  sectionAudioQuery: vi.fn(),
  setPlaybackRate: vi.fn(),
  showBadgeProgressToasts: vi.fn(),
  updateProgress: vi.fn(),
  auth: {
    isLoaded: true,
    isSignedIn: false as boolean | undefined,
  },
  convexAuth: {
    isLoading: false,
    isAuthenticated: false,
  },
}));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => mocks.auth,
}));

vi.mock("convex/react", () => ({
  useConvex: () => ({ query: mocks.query }),
  useConvexAuth: () => mocks.convexAuth,
  useMutation: () => mocks.mutation,
  useQuery: (...args: unknown[]) => mocks.sectionAudioQuery(...args),
}));

vi.mock("@/components/ArticleAudioExportProvider", () => ({
  useArticleAudioExports: () => ({
    jobs: mocks.exportJobs,
    exportSession: mocks.exportSession,
    queueExport: mocks.queueExport,
    isStartingArticle: () => mocks.exportStarting,
  }),
}));

vi.mock("@/components/BadgeProgressToastProvider", () => ({
  useBadgeProgressToasts: () => ({
    showBadgeProgressToasts: mocks.showBadgeProgressToasts,
  }),
}));

vi.mock("@/hooks/useMediaSession", () => ({
  useMediaSession: vi.fn(),
}));

vi.mock("@/hooks/usePlaybackRate", () => ({
  formatRate: (rate: number) => `${rate}x`,
  usePlaybackRate: () => ({ rate: 1, setRate: mocks.setPlaybackRate }),
}));

vi.mock("@/lib/analytics", () => ({
  analytics: {
    audioStartup: mocks.audioStartup,
    downloadAll: mocks.downloadAll,
    listenSection: mocks.listenSection,
    playbackSpeed: mocks.playbackSpeed,
    playAll: mocks.playAll,
  },
}));

vi.mock("@/lib/audio-prefetch", () => ({
  getCachedSummaryAudio: vi.fn(() => null),
  evictArticleAudio: vi.fn(),
  preloadAudioUrl: vi.fn(),
  primeSummaryAudio: vi.fn(),
}));

vi.mock(
  import("@/lib/article-section-audio-client"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    generateArticleSectionAudioUrlWithMetadata: mocks.generateTts,
  }),
);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Controller = ReturnType<typeof useArticleAudioController>;
type ObservedController = Pick<Controller, "actions" | "state"> & {
  audioSrc: string | null;
};

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

type TestArticle = Article & { _id?: string };

const deferred = <T,>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((next, fail) => {
    resolve = next;
    reject = fail;
  });
  return { promise, resolve, reject };
};

const audioResult = (
  url: string,
  provider: TtsProvider = "edge",
): TtsAudioUrlResult => ({
  url,
  metadata: provider === "openai" ? marinMetadata : ariaMetadata,
});

const article: TestArticle = {
  wikiPageId: "42",
  title: "An Unexpected Journey",
  language: "en",
  revisionId: "4200",
  narrationVersion: 1,
  summary: "A hobbit leaves home for an unexpectedly long adventure.",
  sections: [
    createTestSection({
      title: "Roast Mutton",
      level: 2,
      content: "Three trolls debate dinner until the sun settles the matter.",
    }),
    createTestSection({
      title: "Riddles in the Dark",
      level: 2,
      content: "Bilbo and Gollum exchange riddles beside an underground lake.",
    }),
    createTestSection({
      title: "Table of provisions",
      level: 2,
      content: "Item Amount\nCake 2",
      narration: {
        mode: "structured",
        sourceFormat: "table",
        adapted: true,
        text: "Table of provisions. Table. Columns: Item; Amount. Row 1: Item: Cake; Amount: 2.",
      },
    }),
  ],
};
const articleTracks = buildArticleNarrationTracks(article);

let latest: ObservedController | null = null;

const captureController = (value: ObservedController) => {
  latest = value;
};

const Harness = ({
  onChange,
  history,
  articleValue = article,
  listenerId = Boolean(articleValue._id) ||
  (mocks.auth.isSignedIn === true && mocks.convexAuth.isAuthenticated)
    ? "reader-A"
    : null,
}: {
  onChange: (value: ObservedController) => void;
  history?: ReturnType<typeof useHistory>;
  articleValue?: TestArticle;
  listenerId?: string | null;
}) => {
  const {
    state,
    actions,
    audioElement: { ref: audioRef, src: audioSrc },
  } = useArticleAudioController({
    slug: "An_Unexpected_Journey",
    article: articleValue,
    listenerId: history ? history.readerId : listenerId,
    updateProgress: history?.updateProgress ?? mocks.updateProgress,
    claimPlayback: mocks.claimPlayback,
  });

  useEffect(() => {
    onChange({ state, actions, audioSrc });
  }, [actions, audioSrc, onChange, state]);

  return <audio ref={audioRef} src={audioSrc ?? undefined} />;
};

const VisitingPlayer = () => {
  useArticleVisit("An_Unexpected_Journey", article.title);
  const history = useHistory();
  return <Harness onChange={captureController} history={history} />;
};

const controller = (): ObservedController => {
  if (!latest) throw new Error("Controller has not rendered.");
  return latest;
};

const waitForExpectation = async (assertion: () => void) => {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await Promise.resolve();
      });
      assertion();
    },
    { interval: 1, timeout: 1_000 },
  );
};

describe("useArticleAudioController", () => {
  let container: HTMLDivElement;
  let root: Root;
  let mounted: boolean;
  let playSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.exportJobs.length = 0;
    mocks.exportSession = 0;
    mocks.exportStarting = false;
    mocks.mutation.mockResolvedValue(undefined);
    mocks.query.mockResolvedValue({ badges: [] });
    mocks.sectionAudioQuery.mockReturnValue(undefined);
    mocks.queueExport.mockResolvedValue({
      exportId: "export-1",
      status: "queued",
    });
    mocks.exportJobs = [];
    mocks.auth.isLoaded = true;
    mocks.auth.isSignedIn = false;
    mocks.convexAuth.isLoading = false;
    mocks.convexAuth.isAuthenticated = false;

    const playingMedia = new WeakSet<HTMLMediaElement>();
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(
      function (this: HTMLMediaElement) {
        return !playingMedia.has(this);
      },
    );
    playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(function (this: HTMLMediaElement) {
        playingMedia.add(this);
        this.dispatchEvent(new Event("play"));
        this.dispatchEvent(new Event("playing"));
        return Promise.resolve();
      });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      playingMedia.delete(this);
      this.dispatchEvent(new Event("pause"));
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mounted = true;
    await act(async () => {
      root.render(<Harness onChange={captureController} />);
    });
    await waitForExpectation(() => expect(latest).not.toBeNull());
  });

  afterEach(() => {
    if (mounted) {
      act(() => root.unmount());
    }
    latest = null;
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("leaves focus at the document start and exposes Now playing actions", async () => {
    await act(async () => {
      root.render(<Harness onChange={captureController} />);
    });

    await waitForExpectation(() => {
      expect(typeof controller().actions.skipBy).toBe("function");
      expect(typeof controller().actions.togglePlayback).toBe("function");
    });
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps a full export queue separate from paused playback when the reader retries Download", async () => {
    await act(async () => {
      root.render(
        <Harness
          onChange={captureController}
          articleValue={{ ...article, _id: "article-1" }}
        />,
      );
    });
    mocks.generateTts.mockResolvedValueOnce(audioResult("blob:summary"));
    act(() => controller().actions.listenSummary());
    await waitForExpectation(() => {
      expect(controller().state.playback.status).toBe("playing");
    });
    act(() => controller().actions.pauseForOtherMedia());
    const paused = controller().state.playback;
    const capacity =
      "Your article export queue is full. Try again when one finishes.";
    mocks.queueExport.mockRejectedValueOnce(new Error(capacity));

    await act(async () => controller().actions.downloadAll());
    expect(controller().state.error).toBeNull();
    expect(controller().state.download.error).toBe(capacity);
    expect(controller().state.playback).toEqual(paused);

    await act(async () => controller().actions.downloadAll());
    expect(controller().state.download.error).toBeNull();
    expect(controller().state.playback).toEqual(paused);
    expect(mocks.queueExport).toHaveBeenCalledTimes(2);
    expect(mocks.generateTts).toHaveBeenCalledTimes(1);
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  const articleWithExport = { ...article, _id: "article-1" };
  const renderExportSession = async (session: number) => {
    mocks.exportSession = session;
    await act(async () => {
      root.render(
        <Harness
          onChange={captureController}
          articleValue={articleWithExport}
        />,
      );
    });
  };

  it("clears a visible queue error on an export session change without remounting the article player", async () => {
    await renderExportSession(1);
    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();
    mocks.queueExport.mockRejectedValueOnce(new Error("Guest queue full."));
    await act(async () => controller().actions.downloadAll());
    expect(controller().state.download.error).toBe("Guest queue full.");

    await renderExportSession(2);
    expect(controller().state.download.error).toBeNull();
    expect(container.querySelector("audio")).toBe(audio);
    expect(playSpy).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "ignores an earlier session's pending rejection after a switch (new error present: %s)",
    async (hasNewError) => {
      await renderExportSession(1);
      const pending = deferred<never>();
      mocks.queueExport.mockReturnValueOnce(pending.promise);
      let request!: Promise<void>;
      await act(async () => {
        request = controller().actions.downloadAll();
      });

      await renderExportSession(2);
      if (hasNewError) {
        mocks.queueExport.mockRejectedValueOnce(
          new Error("Current queue full."),
        );
        await act(async () => controller().actions.downloadAll());
      }
      await act(async () => {
        pending.reject(new Error("Previous queue full."));
        await request;
      });
      expect(controller().state.download.error).toBe(
        hasNewError ? "Current queue full." : null,
      );
      expect(playSpy).not.toHaveBeenCalled();
    },
  );

  it("preserves the current request until the queue accepts or declines it", async () => {
    await renderExportSession(1);
    const pending = deferred<never>();
    mocks.queueExport.mockReturnValueOnce(pending.promise);
    let request!: Promise<void>;
    await act(async () => {
      request = controller().actions.downloadAll();
    });
    mocks.exportStarting = true;
    await renderExportSession(1);
    expect(controller().state.download.downloading).toBe(true);

    mocks.exportStarting = false;
    await renderExportSession(1);
    await act(async () => {
      pending.reject(new Error("Your article export queue is full."));
      await request;
    });
    expect(controller().state.download.error).toBe(
      "Your article export queue is full.",
    );
  });

  it.each(["queued", "running", "ready"])(
    "retires a queue error after a matching export becomes %s, even after dismissal",
    async (status) => {
      await renderExportSession(1);
      const full = "Your article export queue is full.";
      mocks.queueExport.mockRejectedValueOnce(new Error(full));
      await act(async () => controller().actions.downloadAll());
      expect(controller().state.download.error).toBe(full);

      const job = {
        _id: "export-from-another-tab",
        articleId: articleWithExport._id,
        narrationHash: buildArticleNarrationHash(articleWithExport),
        matchesCurrentRequest: true,
        status,
      };
      mocks.exportJobs = [{ ...job, narrationHash: "previous-revision" }];
      await renderExportSession(1);
      expect(controller().state.download.error).toBe(full);

      mocks.exportJobs = [job];
      await renderExportSession(1);
      expect(controller().state.download.status).toBe(status);
      expect(controller().state.download.error).toBeNull();

      mocks.exportJobs = [];
      await renderExportSession(1);
      expect(controller().state.download.error).toBeNull();
      expect(mocks.queueExport).toHaveBeenCalledOnce();
      expect(playSpy).not.toHaveBeenCalled();
    },
  );

  it("ignores a ready combined export generated with another TTS profile", async () => {
    const articleWithId = { ...article, _id: "article-1" };
    const narrationHash = buildArticleNarrationHash(articleWithId);
    mocks.exportJobs.push({
      _id: "stale-export",
      articleId: "article-1",
      title: articleWithId.title,
      status: "ready",
      sectionCount: 4,
      completedSectionCount: 4,
      narrationHash,
      ttsCacheKey: "previous-profile",
      matchesCurrentRequest: false,
      createdAt: 1,
      updatedAt: 1,
    });

    await act(async () => {
      root.render(
        <Harness onChange={captureController} articleValue={articleWithId} />,
      );
    });

    await waitForExpectation(() => {
      expect(controller().state.download.href).toBeUndefined();
      expect(controller().state.download.status).toBeNull();
    });
  });

  it("offers a compatible recording with current narration even when listening uses a different profile", async () => {
    const articleWithId = { ...article, _id: "article-1" };
    const narrationHash = buildArticleNarrationHash(articleWithId);
    const ttsCacheKey = marinMetadata.ttsCacheKey;
    mocks.exportJobs.push({
      _id: "current-export",
      articleId: "article-1",
      title: articleWithId.title,
      status: "ready",
      sectionCount: 4,
      completedSectionCount: 4,
      narrationHash,
      ttsCacheKey,
      ttsProvider: marinMetadata.provider,
      matchesCurrentRequest: true,
      createdAt: 1,
      updatedAt: 1,
    });

    await act(async () => {
      root.render(
        <Harness onChange={captureController} articleValue={articleWithId} />,
      );
    });

    await waitForExpectation(() => {
      expect(controller().state.download.href).toBe(
        "/api/article/audio-export/current-export?download=1",
      );
      expect(controller().state.download.status).toBe("ready");
    });
  });

  it("keeps the shared Aria cache subscription after authentication", async () => {
    const articleWithId = { ...article, _id: "article-1" };
    await act(async () => {
      root.render(
        <Harness onChange={captureController} articleValue={articleWithId} />,
      );
    });
    expect(mocks.sectionAudioQuery.mock.calls.at(-1)?.[1]).toMatchObject({
      articleId: "article-1",
      ttsCacheKey: ariaMetadata.ttsCacheKey,
    });

    mocks.auth.isSignedIn = true;
    mocks.convexAuth.isAuthenticated = true;
    await act(async () => {
      root.render(
        <Harness onChange={captureController} articleValue={articleWithId} />,
      );
    });

    expect(mocks.sectionAudioQuery.mock.calls.at(-1)?.[1]).toMatchObject({
      articleId: "article-1",
      ttsCacheKey: ariaMetadata.ttsCacheKey,
    });
  });

  it.each([
    { reader: null, action: "continue", pause: "never" },
    { reader: "A", action: "continue", pause: "never" },
    { reader: null, action: "continue", pause: "before" },
    { reader: "A", action: "continue", pause: "after" },
    { reader: "A", action: "switch", pause: "never" },
    { reader: "A", action: "switch", pause: "after" },
    { reader: "A", action: "stop", pause: "before" },
    { reader: "A", action: "change section", pause: "after" },
  ])(
    "only records audio heard by the first confirmed reader ($reader, then $action, pause $pause)",
    async ({ reader, action, pause }) => {
      const key = `curio-garden-history:${reader ? "owner:A" : "guest"}`;
      const otherKey = "curio-garden-history:owner:B";
      const previous = JSON.stringify([
        {
          slug: "An_Unexpected_Journey",
          title: article.title,
          lastSectionKey: "summary",
        },
      ]);
      localStorage.removeItem(key);
      localStorage.setItem(otherKey, previous);
      const identify = async (value?: string | null) => {
        await act(async () =>
          root.render(
            <ArticleReaderContext.Provider value={value}>
              <VisitingPlayer />
            </ArticleReaderContext.Provider>,
          ),
        );
      };
      await identify();
      mocks.generateTts.mockImplementation(async ({ sectionKey }) =>
        audioResult("blob:" + sectionKey),
      );
      await act(async () => controller().actions.listenSection(1));
      expect(controller().state.playback.status).toBe("playing");
      expect(localStorage.getItem(key)).toBeNull();
      const audio = container.querySelector("audio")!;
      const listen = () =>
        act(() => {
          audio.currentTime += 0.25;
          audio.dispatchEvent(new Event("timeupdate"));
        });
      if (pause === "before") act(() => controller().actions.togglePlayback());
      await identify(reader);
      if (pause === "after") act(() => controller().actions.togglePlayback());
      const visit = () => JSON.parse(localStorage.getItem(key)!)[0];
      expect(visit().lastSectionKey).toBeUndefined();
      if (pause !== "never") {
        expect(audio.paused).toBe(true);
        for (const time of [8, 3]) {
          act(() => {
            controller().actions.seek(time);
            audio.dispatchEvent(new Event("timeupdate"));
          });
          expect(visit().lastSectionKey).toBeUndefined();
        }
      }
      if (action === "continue") {
        if (audio.paused) act(() => controller().actions.togglePlayback());
        expect(audio.paused).toBe(false);
        act(() => {
          audio.dispatchEvent(new Event("timeupdate"));
        });
        expect(visit().lastSectionKey).toBeUndefined();
        listen();
        expect(visit()).toMatchObject({
          lastSectionKey: "section-1",
          lastSectionIndex: 1,
        });
      } else if (action === "stop") {
        await act(async () => controller().actions.stopPlayAll());
        listen();
      } else if (action === "change section") {
        await act(async () => controller().actions.listenSection(0));
        listen();
        expect(visit().lastSectionKey).toBe("section-0");
      }
      await identify();
      await identify("B");
      if (action === "switch" && audio.paused) {
        act(() => controller().actions.togglePlayback());
      }
      listen();
      expect(localStorage.getItem(otherKey)).toBe(previous);
      if (action === "stop" || action === "switch") {
        await identify(reader);
        listen();
        expect(visit().lastSectionKey).toBeUndefined();
      }
      localStorage.removeItem(key);
      localStorage.removeItem(otherKey);
    },
  );

  it("ignores a stale section completion after a newer request wins", async () => {
    const first = deferred<TtsAudioUrlResult>();
    const second = deferred<TtsAudioUrlResult>();
    mocks.generateTts
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    act(() => {
      controller().actions.listenSection(0);
    });
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(1),
    );
    act(() => {
      controller().actions.listenSection(1);
    });
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(2),
    );

    await act(async () => {
      second.resolve(audioResult("blob:newer"));
    });
    await waitForExpectation(() => {
      expect(controller().state.playback.sectionKey).toBe("section-1");
      expect(controller().audioSrc).toBe("blob:newer");
    });

    await act(async () => {
      first.resolve(audioResult("blob:stale"));
      await first.promise;
    });
    expect(controller().state.playback.sectionKey).toBe("section-1");
    expect(controller().audioSrc).toBe("blob:newer");
  });

  it.each([false, true])(
    "keeps Play All and reuses the loaded summary across account changes (initially signed in %s)",
    async (signedIn) => {
      const switchTo = async (signedIn: boolean) => {
        mocks.auth.isSignedIn = signedIn;
        mocks.convexAuth.isAuthenticated = signedIn;
        await act(async () => {
          root.render(<Harness onChange={captureController} />);
        });
      };
      await switchTo(signedIn);
      const first = deferred<TtsAudioUrlResult>();
      mocks.generateTts
        .mockReturnValueOnce(first.promise)
        .mockImplementation(async ({ sectionKey }) =>
          audioResult("blob:" + sectionKey),
        );
      await act(async () => controller().actions.playAll());
      expect(mocks.generateTts).toHaveBeenCalledWith({
        slug: "An_Unexpected_Journey",
        sectionKey: "summary",
        sourceHash: articleTracks[0].sourceHash,
        localText: article.summary,
      });
      await switchTo(!signedIn);
      expect(controller().state.playback.status).toBe("loading");
      await act(async () => first.resolve(audioResult("blob:shared")));
      const element = container.querySelector("audio")!;
      element.currentTime = 7;
      await switchTo(signedIn);
      expect(controller().audioSrc).toBe("blob:shared");
      expect(controller().state.playback.status).toBe("playing");
      expect(element.currentTime).toBe(7);
      expect(playSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        element.dispatchEvent(new Event("ended"));
      });
      expect(controller().audioSrc).toBe("blob:section-0");
      await switchTo(!signedIn);
      await act(async () => controller().actions.listenSummary());
      expect(controller().audioSrc).toBe("blob:shared");
      expect(
        mocks.generateTts.mock.calls.filter(
          ([args]) => args.sectionKey === "summary",
        ),
      ).toHaveLength(1);
    },
  );

  it("keeps historical fallback recordings out of the new export action", async () => {
    const articleWithId = { ...article, _id: "article-42" };
    mocks.exportJobs = [
      {
        _id: "openai-export",
        articleId: articleWithId._id,
        title: article.title,
        status: "ready",
        sectionCount: 4,
        completedSectionCount: 4,
        narrationHash: buildArticleNarrationHash(articleWithId),
        ttsCacheKey: marinMetadata.ttsCacheKey,
        ttsProvider: "openai",
        producedTtsCacheKey: ariaMetadata.ttsCacheKey,
        matchesCurrentRequest: false,
        createdAt: 1,
        updatedAt: 1,
      },
    ];

    await act(async () => {
      root.render(
        <Harness articleValue={articleWithId} onChange={captureController} />,
      );
    });
    expect(controller().state.download.href).toBeUndefined();

    mocks.auth.isSignedIn = true;
    mocks.convexAuth.isAuthenticated = true;
    await act(async () => {
      root.render(
        <Harness articleValue={articleWithId} onChange={captureController} />,
      );
    });
    expect(controller().state.download.href).toBeUndefined();
  });

  it("shows the slow-loading nudge at eight seconds and clears it on success", async () => {
    const request = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockReturnValueOnce(request.promise);

    act(() => {
      controller().actions.listenSummary();
    });
    expect(controller().state.playback.slowLoading).toBe(false);

    act(() => vi.advanceTimersByTime(7_999));
    expect(controller().state.playback.slowLoading).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(controller().state.playback.slowLoading).toBe(true);

    await act(async () => {
      request.resolve(audioResult("blob:summary"));
    });
    await waitForExpectation(() => {
      expect(controller().state.playback.slowLoading).toBe(false);
      expect(controller().state.playback.status).toBe("playing");
    });
  });

  it("keeps an interrupted article paused when a stale play event arrives", async () => {
    mocks.generateTts.mockResolvedValueOnce(audioResult("blob:summary"));
    act(() => controller().actions.listenSummary());
    await waitForExpectation(() => {
      expect(controller().state.playback.status).toBe("playing");
    });

    const audio = container.querySelector("audio")!;
    act(() => controller().actions.pauseForOtherMedia());
    expect(audio.paused).toBe(true);
    expect(controller().state.playback.status).toBe("paused");

    // A queued native event can arrive after pause() changed the media state.
    act(() => audio.dispatchEvent(new Event("play")));
    expect(controller().state.playback.status).toBe("paused");

    await act(async () => controller().actions.togglePlayback());
    expect(audio.paused).toBe(false);
    expect(controller().state.playback.status).toBe("playing");
    expect(mocks.generateTts).toHaveBeenCalledTimes(1);
  });

  it("holds a pending track when another player starts until the listener resumes", async () => {
    const request = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockReturnValueOnce(request.promise);
    act(() => controller().actions.listenSummary());
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(1),
    );

    act(() => controller().actions.pauseForOtherMedia());
    await act(async () => request.resolve(audioResult("blob:interrupted")));
    await waitForExpectation(() => {
      expect(controller().audioSrc).toBe("blob:interrupted");
      expect(controller().state.playback.status).toBe("paused");
    });
    expect(playSpy).not.toHaveBeenCalled();

    await act(async () => controller().actions.togglePlayback());
    expect(controller().state.playback.status).toBe("playing");
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(mocks.generateTts).toHaveBeenCalledTimes(1);
  });

  it("retains generated audio in a paused state when autoplay is rejected", async () => {
    const request = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockReturnValueOnce(request.promise);
    playSpy.mockImplementationOnce(() => Promise.reject(new Error("blocked")));

    act(() => {
      controller().actions.listenSummary();
    });
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(1),
    );
    await act(async () => {
      request.resolve(audioResult("blob:blocked"));
    });

    await waitForExpectation(() => {
      expect(controller().audioSrc).toBe("blob:blocked");
      expect(controller().state.playback).toMatchObject({
        status: "paused",
        sectionKey: "summary",
        slowLoading: false,
      });
    });
  });

  it("advances Play All through every narrated section and finishes cleanly", async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(
          sectionKey === "summary"
            ? "blob:summary"
            : sectionKey === "section-0"
              ? "blob:section-0"
              : "blob:section-1",
        ),
    );

    act(() => {
      controller().actions.playAll();
    });
    await waitForExpectation(() => {
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        mode: "play_all",
        sectionKey: "summary",
      });
    });

    const audio = container.querySelector("audio")!;
    act(() => {
      audio.dispatchEvent(new Event("ended"));
    });
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-0"),
    );

    act(() => {
      audio.dispatchEvent(new Event("ended"));
    });
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-1"),
    );

    act(() => {
      audio.dispatchEvent(new Event("ended"));
    });
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-2"),
    );

    act(() => {
      audio.dispatchEvent(new Event("ended"));
    });
    await waitForExpectation(() => {
      expect(controller().state.playback.status).toBe("idle");
      expect(controller().state.finishedPlaying).toBe(true);
    });
    expect(mocks.updateProgress).toHaveBeenCalledWith(
      "An_Unexpected_Journey",
      "section-2",
      2,
    );
  });

  it("speaks queue transitions without counting them toward progress", async () => {
    const transitionArticle: TestArticle = {
      ...article,
      sections: [
        createTestSection({
          title: "Misty Mountains",
          level: 2,
          content: "",
          narration: {
            mode: "transition",
            sourceFormat: "heading",
            text: "Next section: Misty Mountains.",
          },
        }),
        createTestSection({
          title: "Riddles in the Dark",
          level: 3,
          content:
            "Bilbo and Gollum exchange riddles beside an underground lake.",
        }),
      ],
    };
    await act(async () => {
      root.render(
        <Harness
          articleValue={transitionArticle}
          onChange={captureController}
        />,
      );
    });
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );

    act(() => controller().actions.playAll());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("summary"),
    );
    mocks.updateProgress.mockClear();

    const audio = container.querySelector("audio")!;
    act(() => audio.dispatchEvent(new Event("ended")));
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-0"),
    );
    expect(mocks.generateTts).toHaveBeenCalledWith({
      slug: "An_Unexpected_Journey",
      sectionKey: "section-0",
      sourceHash: buildArticleNarrationTracks(transitionArticle).find(
        (track) => track.sectionKey === "section-0",
      )?.sourceHash,
      localText: "Next section: Misty Mountains.",
    });
    expect(mocks.updateProgress).not.toHaveBeenCalled();

    act(() => audio.dispatchEvent(new Event("ended")));
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-1"),
    );
    expect(mocks.updateProgress).toHaveBeenCalledWith(
      "An_Unexpected_Journey",
      "section-1",
      1,
    );
  });

  it("skips a loading Play All item without letting its late result return", async () => {
    const summary = deferred<TtsAudioUrlResult>();
    const firstSection = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockImplementation(
      ({ sectionKey }: { sectionKey: string }) =>
        sectionKey === "summary" ? summary.promise : firstSection.promise,
    );

    act(() => {
      controller().actions.playAll();
    });
    expect(controller().state.playback).toMatchObject({
      status: "loading",
      sectionKey: "summary",
      mode: "play_all",
    });

    act(() => {
      controller().actions.skipSection();
    });
    await waitForExpectation(() => {
      expect(controller().state.playback).toMatchObject({
        status: "loading",
        sectionKey: "section-0",
        mode: "play_all",
      });
    });
    await act(async () => {
      firstSection.resolve(audioResult("blob:first-section"));
    });
    await waitForExpectation(() => {
      expect(controller().state.playback.sectionKey).toBe("section-0");
      expect(controller().audioSrc).toBe("blob:first-section");
    });

    await act(async () => {
      summary.resolve(audioResult("blob:late-summary"));
      await summary.promise;
    });
    expect(controller().state.playback.sectionKey).toBe("section-0");
    expect(controller().audioSrc).toBe("blob:first-section");
  });

  it("keeps a failed Play All section in place without recording it as heard", async () => {
    mocks.generateTts.mockImplementation(
      ({ sectionKey }: { sectionKey: string }) => {
        if (sectionKey === "section-0") {
          return Promise.reject(new Error("Troll trouble"));
        }
        return Promise.resolve(audioResult(`blob:${sectionKey}`));
      },
    );

    act(() => {
      controller().actions.playAll();
    });
    await waitForExpectation(() =>
      expect(controller().state.playback.status).toBe("playing"),
    );
    // A failed lookahead request doesn't interrupt the summary.
    expect(controller().state.error).toBeNull();

    const audio = container.querySelector("audio")!;
    act(() => {
      audio.dispatchEvent(new Event("ended"));
    });

    await waitForExpectation(() => {
      expect(controller().state.error).toBe("Troll trouble");
      expect(controller().state.playback).toMatchObject({
        status: "error",
        mode: "play_all",
        sectionKey: "section-0",
        sectionIdx: 0,
      });
    });
    expect(controller().state.finishedPlaying).toBe(false);
    expect(controller().state.navigation.position).toEqual({
      current: 2,
      total: 4,
    });
    expect(mocks.updateProgress.mock.calls).toEqual([
      ["An_Unexpected_Journey", "summary", null],
    ]);

    // A late media event from the summary must not advance the queue.
    await act(async () => {
      audio.dispatchEvent(new Event("ended"));
    });
    expect(controller().state.playback.sectionKey).toBe("section-0");
    await act(async () => controller().actions.skipSection());
    expect(controller().state.error).toBeNull();
    expect(controller().state.playback).toMatchObject({
      mode: "play_all",
      status: "playing",
      sectionKey: "section-1",
    });
    expect(mocks.updateProgress.mock.calls.map(([, key]) => key)).toEqual([
      "summary",
      "section-1",
    ]);
  });

  it("retries the first failed section repeatedly and then resumes the original queue", async () => {
    let unavailable = true;
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) => {
        if (sectionKey === "summary" && unavailable) {
          throw new Error("Summary unavailable");
        }
        return audioResult(`blob:${sectionKey}`);
      },
    );
    await act(async () => controller().actions.playAll());
    const failedSummary = {
      mode: "play_all",
      status: "error",
      sectionKey: "summary",
    };
    expect(controller().state.playback).toMatchObject(failedSummary);
    await act(async () => controller().actions.retry());
    expect(controller().state.playback).toMatchObject(failedSummary);
    expect(mocks.updateProgress).not.toHaveBeenCalled();

    unavailable = false;
    await act(async () => controller().actions.retry());
    expect(controller().state.error).toBeNull();
    const audio = container.querySelector("audio")!;
    for (const sectionKey of [
      "summary",
      "section-0",
      "section-1",
      "section-2",
    ]) {
      expect(controller().state.playback).toMatchObject({
        mode: "play_all",
        status: "playing",
        sectionKey,
      });
      await act(async () => {
        audio.dispatchEvent(new Event("ended"));
      });
    }
    expect(controller().state.finishedPlaying).toBe(true);
  });

  it("reports every five seconds during timeupdates and keeps one Play All element through reauthentication", async () => {
    const longArticle = { ...article, _id: "article-42" };
    const switchReader = async (listenerId: string | null) => {
      await act(async () => {
        root.render(
          <Harness
            onChange={captureController}
            articleValue={longArticle}
            listenerId={listenerId}
          />,
        );
      });
    };
    const delayed = deferred<unknown>();
    mocks.mutation
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("Unauthorized"));
    mocks.generateTts.mockImplementation(async ({ sectionKey }) =>
      audioResult("blob:" + sectionKey),
    );
    await switchReader(null);
    await act(async () => controller().actions.playAll());
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 667 });
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
    });
    const playUntil = async (time: number) => {
      while (audio.currentTime < time) {
        await act(async () => {
          audio.currentTime += 0.25;
          vi.advanceTimersByTime(250);
          audio.dispatchEvent(new Event("timeupdate"));
        });
      }
    };

    await playUntil(2);
    await switchReader("reader-A");
    await playUntil(7);
    expect(mocks.mutation).toHaveBeenCalledTimes(1);
    await playUntil(12);
    await switchReader(null);
    await playUntil(14);
    await switchReader("reader-B");
    await playUntil(19);
    await switchReader(null);
    await playUntil(20);
    await switchReader("reader-B");
    await playUntil(25);
    await switchReader("reader-A");
    await act(async () => delayed.resolve({ awardedBadgeKeys: ["history"] }));
    await playUntil(30);

    expect(container.querySelector("audio")).toBe(audio);
    expect(playSpy).toHaveBeenCalledOnce();
    expect(controller().state.playback).toMatchObject({
      status: "playing",
      mode: "play_all",
      sectionKey: "summary",
    });
    expect(
      mocks.mutation.mock.calls.map(([batch]) => [
        batch.expectedUserId,
        batch.heardRanges,
      ]),
    ).toEqual([
      ["reader-A", [{ startSecond: 2, endSecond: 7 }]],
      ["reader-A", [{ startSecond: 7, endSecond: 12 }]],
      ["reader-B", [{ startSecond: 14, endSecond: 19 }]],
      ["reader-B", [{ startSecond: 20, endSecond: 25 }]],
      ["reader-A", [{ startSecond: 25, endSecond: 30 }]],
    ]);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.showBadgeProgressToasts).not.toHaveBeenCalled();
  });

  it("ends Play All without completion or listening credit when the listener skips a failed final section", async () => {
    await act(async () => {
      root.render(
        <Harness
          onChange={captureController}
          articleValue={{ ...article, _id: "article-42" }}
        />,
      );
    });
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) => {
        if (sectionKey === "section-2") throw new Error("Audio unavailable");
        return audioResult(`blob:${sectionKey}`);
      },
    );
    await act(async () => controller().actions.playAll());
    const audio = container.querySelector("audio")!;
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        audio.currentTime = 1;
        vi.advanceTimersByTime(1_000);
        audio.currentTime = 0;
        audio.dispatchEvent(new Event("ended"));
      });
    }
    expect(controller().state.playback).toMatchObject({
      status: "error",
      sectionKey: "section-2",
    });
    expect(controller().state.finishedPlaying).toBe(false);
    expect(controller().state.navigation.next).toBeNull();

    mocks.claimPlayback.mockClear();
    await act(async () => controller().actions.skipSection());
    expect(mocks.claimPlayback).not.toHaveBeenCalled();
    expect(controller().state.playback.status).toBe("idle");
    expect(controller().state.finishedPlaying).toBe(false);
    expect(controller().state.error).toBeNull();
    expect(mocks.updateProgress.mock.calls.map(([, key]) => key)).toEqual([
      "summary",
      "section-0",
      "section-1",
    ]);
    expect(
      mocks.mutation.mock.calls.map(([batch]) => batch.sectionKey),
    ).toEqual(["summary", "section-0", "section-1"]);
  });

  it("doesn't record a listen when the browser tries to play but cannot decode the clip", async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );
    const audio = container.querySelector("audio")!;
    playSpy.mockImplementationOnce(async () => {
      Object.defineProperty(audio, "paused", { value: false });
      audio.dispatchEvent(new Event("play"));
      throw new DOMException("Cannot decode audio", "NotSupportedError");
    });
    await act(async () => controller().actions.playAll());
    expect(mocks.updateProgress).not.toHaveBeenCalled();
    expect(controller().state.playback).toMatchObject({
      mode: "play_all",
      status: "error",
      sectionKey: "summary",
    });
    expect(controller().state.error).toBe("Audio playback failed.");
  });

  it("replaces an undecodable next section without inheriting the previous playhead", async () => {
    let nextUrl = "blob:undecodable";
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(
          sectionKey === "section-0" ? nextUrl : `blob:${sectionKey}`,
        ),
    );
    mocks.sectionAudioQuery.mockReturnValue({
      urls: {},
      durations: { "section-0": 30, "section-1": 20, "section-2": 10 },
    });
    await act(async () => controller().actions.playAll());
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 30, configurable: true });
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
      audio.currentTime = 12;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    playSpy.mockImplementationOnce(async () => {
      Object.defineProperty(audio, "duration", { value: Number.NaN });
      throw new DOMException("Cannot decode audio", "NotSupportedError");
    });
    await act(async () => {
      audio.dispatchEvent(new Event("ended"));
    });
    expect(controller().state.playback).toMatchObject({
      status: "error",
      sectionKey: "section-0",
    });
    expect(controller().state.audioProgress).toBeUndefined();
    expect(controller().state.navigation.playAllSecondsRemaining).toBe(60);

    nextUrl = "blob:replacement";
    await act(async () => controller().actions.retry());
    expect(controller().audioSrc).toBe(nextUrl);
    expect(audio.currentTime).toBe(0);
  });

  const playSummaryToTwelveSeconds = async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );
    await act(async () => controller().actions.playAll());
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 30 });
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
      audio.currentTime = 12;
      audio.dispatchEvent(new Event("timeupdate"));
    });
    return audio;
  };

  it("preserves a seek to zero even if an error precedes the next timeupdate", async () => {
    const audio = await playSummaryToTwelveSeconds();
    await act(async () => {
      audio.currentTime = 0;
      audio.dispatchEvent(new Event("error"));
    });
    expect(controller().state.audioProgress?.currentTime).toBe(0);
    await act(async () => controller().actions.retry());
    expect(audio.currentTime).toBe(0);
  });

  it("tracks seeks while a replacement is paused and retries from the new position", async () => {
    const audio = await playSummaryToTwelveSeconds();
    await act(async () => {
      audio.dispatchEvent(new Event("error"));
    });
    playSpy.mockRejectedValueOnce(
      new DOMException("Autoplay blocked", "NotAllowedError"),
    );
    await act(async () => controller().actions.retry());
    expect(controller().state.playback.status).toBe("paused");
    expect(audio.currentTime).toBe(12);
    const remaining = controller().state.navigation.playAllSecondsRemaining!;
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
      controller().actions.seek(20);
      audio.dispatchEvent(new Event("timeupdate"));
    });
    expect(controller().state.audioProgress?.currentTime).toBe(20);
    expect(controller().state.navigation.playAllSecondsRemaining).toBe(
      remaining - 8,
    );
    await act(async () => {
      audio.dispatchEvent(new Event("error"));
    });
    expect(controller().state.audioProgress?.currentTime).toBe(20);
    audio.currentTime = 0;
    await act(async () => controller().actions.retry());
    expect(audio.currentTime).toBe(20);
  });

  it("resumes interrupted audio at its last position after a failed retry, then continues Play All", async () => {
    let summaryUrl: string | null = "blob:summary";
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) => {
        if (sectionKey !== "summary") return audioResult(`blob:${sectionKey}`);
        if (!summaryUrl) throw new Error("Audio unavailable");
        return audioResult(summaryUrl);
      },
    );
    await act(async () => controller().actions.playAll());
    const audio = container.querySelector("audio")!;
    Object.defineProperty(audio, "duration", { value: 30 });
    await act(async () => {
      audio.dispatchEvent(new Event("loadedmetadata"));
      audio.currentTime = 12;
      audio.dispatchEvent(new Event("timeupdate"));
      audio.dispatchEvent(new Event("error"));
      audio.dispatchEvent(new Event("ended"));
    });
    expect(controller().state.playback.status).toBe("error");
    expect(controller().state.audioProgress).toEqual({
      currentTime: 12,
      duration: 30,
    });
    expect(audio.paused).toBe(true);

    summaryUrl = null;
    audio.currentTime = 0;
    await act(async () => controller().actions.retry());
    expect(controller().state.error).toBe("Audio unavailable");
    expect(controller().state.audioProgress?.currentTime).toBe(12);
    summaryUrl = "blob:replacement";
    await act(async () => controller().actions.retry());
    expect(controller().audioSrc).toBe("blob:replacement");
    expect(audio.currentTime).toBe(12);
    expect(controller().state.playback.status).toBe("playing");
    await act(async () => {
      audio.dispatchEvent(new Event("ended"));
    });
    expect(controller().state.playback.sectionKey).toBe("section-0");
  });

  it("joins slow but live Play All lookahead without making another request", async () => {
    const next = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockImplementation(
      ({ sectionKey }: { sectionKey: string }) =>
        sectionKey === "section-0"
          ? next.promise
          : Promise.resolve(audioResult("blob:" + sectionKey)),
    );
    await act(async () => controller().actions.playAll());
    await act(async () => {
      vi.advanceTimersByTime(7_000);
    });
    await act(async () => {
      container.querySelector("audio")!.dispatchEvent(new Event("ended"));
    });
    expect(controller().state.playback.status).toBe("loading");
    await act(async () => next.resolve(audioResult("blob:slow")));
    expect(controller().audioSrc).toBe("blob:slow");
    expect(
      mocks.generateTts.mock.calls.filter(
        ([args]) => args.sectionKey === "section-0",
      ),
    ).toHaveLength(1);
  });

  it("does not start another request or report a late failure after Stop during lookahead", async () => {
    const lookahead = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockImplementation(
      ({ sectionKey }: { sectionKey: string }) =>
        sectionKey === "section-0"
          ? lookahead.promise
          : Promise.resolve(audioResult(`blob:${sectionKey}`)),
    );
    await act(async () => controller().actions.playAll());
    const audio = container.querySelector("audio")!;
    await act(async () => {
      audio.dispatchEvent(new Event("ended"));
    });
    expect(controller().state.playback.status).toBe("loading");
    await act(async () => controller().actions.stopPlayAll());
    mocks.generateTts.mockClear();
    await act(async () => lookahead.reject(new Error("Late failure")));
    expect(mocks.generateTts).not.toHaveBeenCalled();
    expect(controller().state.error).toBeNull();
    expect(controller().state.playback.status).toBe("idle");
    expect(controller().state.finishedPlaying).toBe(false);
  });

  it("pauses earlier audio when Play All starts and ignores a superseded retry failure", async () => {
    const retry = deferred<TtsAudioUrlResult>();
    let firstAttempt = true;
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) => {
        if (sectionKey !== "summary") return audioResult(`blob:${sectionKey}`);
        if (firstAttempt) {
          firstAttempt = false;
          throw new Error("Summary unavailable");
        }
        return retry.promise;
      },
    );
    await act(async () => controller().actions.listenSection(1));
    const audio = container.querySelector("audio")!;
    expect(audio.paused).toBe(false);
    await act(async () => controller().actions.playAll());
    expect(controller().state.playback.status).toBe("error");
    expect(audio.paused).toBe(true);
    expect(controller().state.audioProgress).toBeUndefined();
    await act(async () => controller().actions.retry());
    await act(async () => controller().actions.listenSection(0));
    await act(async () => retry.reject(new Error("Superseded")));
    expect(controller().state.error).toBeNull();
    expect(controller().state.playback).toMatchObject({
      mode: "single",
      status: "playing",
      sectionKey: "section-0",
    });
    expect(mocks.updateProgress.mock.calls.map(([, key]) => key)).toEqual([
      "section-1",
      "section-0",
    ]);
  });

  it("exposes a single-item failure and retries it successfully", async () => {
    const failed = deferred<TtsAudioUrlResult>();
    const retried = deferred<TtsAudioUrlResult>();
    mocks.generateTts
      .mockReturnValueOnce(failed.promise)
      .mockReturnValueOnce(retried.promise);

    act(() => {
      controller().actions.listenSection(0);
    });
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(1),
    );
    await act(async () => {
      failed.reject(new Error("The road goes ever on"));
    });
    await waitForExpectation(() => {
      expect(controller().state.error).toBe("The road goes ever on");
      expect(controller().state.playback.status).toBe("error");
    });

    act(() => {
      controller().actions.retry();
    });
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(2),
    );
    await act(async () => {
      retried.resolve(audioResult("blob:retried"));
    });
    await waitForExpectation(() => {
      expect(controller().state.error).toBeNull();
      expect(controller().audioSrc).toBe("blob:retried");
      expect(controller().state.playback.status).toBe("playing");
    });
  });

  it("falls back to the summary when saved progress points outside the article", async () => {
    mocks.generateTts.mockResolvedValueOnce(
      audioResult("blob:summary-fallback"),
    );

    act(() => {
      controller().actions.resume("section-99", 99);
    });
    await waitForExpectation(() =>
      expect(controller().audioSrc).toBe("blob:summary-fallback"),
    );

    expect(mocks.generateTts).toHaveBeenCalledTimes(1);
    expect(mocks.updateProgress).toHaveBeenCalledWith(
      "An_Unexpected_Journey",
      "summary",
      null,
    );
    expect(controller().state.playback.sectionKey).toBe("summary");
    expect(controller().audioSrc).toBe("blob:summary-fallback");
  });

  it("stops pending work without letting its late result restart playback", async () => {
    const request = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockReturnValueOnce(request.promise);

    act(() => {
      controller().actions.listenSection(0);
    });
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(1),
    );
    act(() => controller().actions.stopPlayAll());
    expect(controller().state.playback.status).toBe("idle");
    expect(controller().audioSrc).toBeNull();

    await act(async () => {
      request.resolve(audioResult("blob:too-late"));
      await request.promise;
    });
    expect(controller().state.playback.status).toBe("idle");
    expect(controller().audioSrc).toBeNull();
    expect(mocks.audioStartup).not.toHaveBeenCalled();
  });

  it("invalidates pending work and clears delayed analytics on unmount", async () => {
    const request = deferred<TtsAudioUrlResult>();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.generateTts.mockReturnValueOnce(request.promise);

    act(() => {
      controller().actions.listenSection(0);
      controller().actions.changePlaybackRate(1.25);
    });
    await waitForExpectation(() =>
      expect(mocks.generateTts).toHaveBeenCalledTimes(1),
    );

    act(() => root.unmount());
    mounted = false;
    await act(async () => {
      request.resolve(audioResult("blob:too-late"));
      await request.promise;
      vi.advanceTimersByTime(2_000);
    });

    expect(errorSpy).not.toHaveBeenCalled();
    expect(mocks.audioStartup).not.toHaveBeenCalled();
    expect(mocks.playbackSpeed).not.toHaveBeenCalled();
    expect(playSpy).not.toHaveBeenCalled();
  });
  it("steps between single sections without starting Play all", async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );

    act(() => controller().actions.listenSection(0));
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        mode: "single",
        sectionKey: "section-0",
      }),
    );
    expect(controller().state.navigation).toEqual({
      position: { current: 2, total: 4 },
      previous: { sectionKey: "summary", title: "Summary" },
      next: { sectionKey: "section-1", title: "Riddles in the Dark" },
      canGoToPrevious: true,
      canGoToNext: true,
      playAllSecondsRemaining: null,
    });

    act(() => controller().actions.nextSection());
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        mode: "single",
        sectionKey: "section-1",
        label: "Riddles in the Dark — An Unexpected Journey",
      }),
    );
    expect(controller().audioSrc).toBe("blob:section-1");

    act(() => controller().actions.previousSection());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-0"),
    );
    act(() => controller().actions.previousSection());
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        mode: "single",
        sectionKey: "summary",
      }),
    );
    expect(controller().state.navigation).toMatchObject({
      position: { current: 1, total: 4 },
      previous: null,
      canGoToPrevious: false,
    });

    // Nothing comes before the summary, so the request is ignored.
    const calls = mocks.generateTts.mock.calls.length;
    act(() => controller().actions.previousSection());
    expect(controller().state.playback.sectionKey).toBe("summary");
    expect(mocks.generateTts).toHaveBeenCalledTimes(calls);

    // A single section ends on its own instead of continuing the article.
    const audio = container.querySelector("audio")!;
    act(() => audio.dispatchEvent(new Event("ended")));
    await waitForExpectation(() => {
      expect(controller().state.playback.status).toBe("idle");
      expect(controller().state.finishedPlaying).toBe(false);
    });
  });

  it("moves back during Play all and continues through the rest of the article", async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );

    act(() => controller().actions.playAll());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("summary"),
    );
    const audio = container.querySelector("audio")!;
    act(() => audio.dispatchEvent(new Event("ended")));
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-0"),
    );
    act(() => audio.dispatchEvent(new Event("ended")));
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-1"),
    );
    expect(controller().state.navigation.position).toEqual({
      current: 3,
      total: 4,
    });
    expect(controller().state.navigation.playAllSecondsRemaining).toEqual(
      expect.any(Number),
    );

    act(() => controller().actions.previousSection());
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        mode: "play_all",
        sectionKey: "section-0",
      }),
    );

    act(() => audio.dispatchEvent(new Event("ended")));
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        mode: "play_all",
        sectionKey: "section-1",
      }),
    );
    act(() => controller().actions.nextSection());
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        mode: "play_all",
        sectionKey: "section-2",
      }),
    );
    expect(controller().state.navigation).toMatchObject({
      next: null,
      canGoToNext: true,
    });

    // Skipping the last section ends the queue without finishing the article.
    act(() => controller().actions.nextSection());
    await waitForExpectation(() => {
      expect(controller().state.playback.status).toBe("idle");
      expect(controller().state.finishedPlaying).toBe(false);
    });
  });

  it("gives lock-screen and headphone track buttons the same section steps", async () => {
    const mediaSession = vi.mocked(useMediaSession);
    const latestSession = () => mediaSession.mock.calls.at(-1)![0];
    expect(latestSession().onPreviousTrack).toBeUndefined();
    expect(latestSession().onNextTrack).toBeUndefined();

    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );
    act(() => controller().actions.listenSection(1));
    await waitForExpectation(() =>
      expect(controller().state.playback.status).toBe("playing"),
    );
    expect(latestSession().onPreviousTrack).toEqual(expect.any(Function));
    expect(latestSession().onNextTrack).toEqual(expect.any(Function));

    act(() => latestSession().onPreviousTrack!());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-0"),
    );
    act(() => latestSession().onNextTrack!());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-1"),
    );
  });

  it("brings this article back when a section is chosen after another player took over", async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );
    act(() => controller().actions.listenSummary());
    await waitForExpectation(() =>
      expect(controller().state.playback.status).toBe("playing"),
    );
    act(() => controller().actions.pauseForOtherMedia());
    expect(controller().state.playback.status).toBe("paused");
    playSpy.mockClear();

    act(() => controller().actions.nextSection());
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        sectionKey: "section-0",
      }),
    );
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it("brings Play all back when the listener steps sections after another player took over", async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );
    act(() => controller().actions.playAll());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("summary"),
    );

    for (const [step, sectionKey] of [
      ["nextSection", "section-0"],
      ["previousSection", "summary"],
    ] as const) {
      act(() => controller().actions.pauseForOtherMedia());
      expect(controller().state.playback.status).toBe("paused");
      playSpy.mockClear();

      act(() => controller().actions[step]());
      await waitForExpectation(() =>
        expect(controller().state.playback).toMatchObject({
          status: "playing",
          mode: "play_all",
          sectionKey,
        }),
      );
      expect(playSpy).toHaveBeenCalledTimes(1);
    }
  });
  it("restarts the loaded section when the listener steps back before the next one arrives", async () => {
    const nextSection = deferred<TtsAudioUrlResult>();
    mocks.generateTts.mockImplementation(
      ({ sectionKey }: { sectionKey: string }) =>
        sectionKey === "section-1"
          ? nextSection.promise
          : Promise.resolve(audioResult(`blob:${sectionKey}`)),
    );
    act(() => controller().actions.listenSection(0));
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        sectionKey: "section-0",
      }),
    );
    const audio = container.querySelector("audio")!;
    act(() => controller().actions.seek(12));
    expect(audio.currentTime).toBe(12);

    act(() => controller().actions.nextSection());
    expect(controller().state.playback).toMatchObject({
      status: "loading",
      sectionKey: "section-1",
    });
    expect(audio.paused).toBe(true);
    playSpy.mockClear();

    // The element still holds section 0, so this reload changes no URL.
    act(() => controller().actions.previousSection());
    await waitForExpectation(() =>
      expect(controller().state.playback).toMatchObject({
        status: "playing",
        sectionKey: "section-0",
      }),
    );
    expect(controller().audioSrc).toBe("blob:section-0");
    expect(audio.currentTime).toBe(0);
    expect(playSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      nextSection.resolve(audioResult("blob:too-late"));
      await nextSection.promise;
    });
    expect(controller().state.playback.sectionKey).toBe("section-0");
    expect(controller().audioSrc).toBe("blob:section-0");
  });

  it("reclaims Now playing when the listener steps through Play all", async () => {
    mocks.generateTts.mockImplementation(
      async ({ sectionKey }: { sectionKey: string }) =>
        audioResult(`blob:${sectionKey}`),
    );
    act(() => controller().actions.playAll());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("summary"),
    );
    mocks.claimPlayback.mockClear();

    act(() => controller().actions.nextSection());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-0"),
    );
    expect(mocks.claimPlayback).toHaveBeenCalledTimes(1);

    act(() => controller().actions.previousSection());
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("summary"),
    );
    expect(mocks.claimPlayback).toHaveBeenCalledTimes(2);

    // Play all advancing on its own leaves ownership where it is.
    const audio = container.querySelector("audio")!;
    act(() => audio.dispatchEvent(new Event("ended")));
    await waitForExpectation(() =>
      expect(controller().state.playback.sectionKey).toBe("section-0"),
    );
    expect(mocks.claimPlayback).toHaveBeenCalledTimes(2);
  });
});
