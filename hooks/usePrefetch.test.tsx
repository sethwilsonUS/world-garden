// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArticleAudioExportFallbackProvider } from "@/components/ArticleAudioExportProvider";
import { ArticleListeningControls } from "@/components/ArticleListeningControls";
import { TableOfContents } from "@/components/TableOfContents";
import { useArticleAudioController } from "./useArticleAudioController";
import { createTestSection } from "@/lib/test-section-narration";
import { ArticleLink } from "@/components/ArticleLink";
import { DataContext, type DataContextValue } from "@/lib/data-context";
import { ariaMetadata } from "@/test-utils/tts-metadata";
import { edgeSpeechHeaders } from "@/test-utils/edge-tts-audio";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sample = readFileSync(
  "public/audio/curio-garden-listening-sample-edge-v1.mp3",
);
const metadata = ariaMetadata;
const cacheMiss = { urls: {}, metadata: {}, durations: {}, byteLengths: {} };
const respondWithAudio = async () =>
  new Response(sample, { headers: edgeSpeechHeaders(sample.byteLength) });

const { query, sectionCache } = vi.hoisted(() => ({
  query: vi.fn(),
  sectionCache: vi.fn(),
}));
vi.mock("convex/react", () => ({
  useConvex: () => ({ query }),
  useQuery: sectionCache,
  useMutation: () => vi.fn(),
}));

const dataFor = (
  fetchArticle: DataContextValue["fetchArticle"],
): DataContextValue => ({
  search: async () => [],
  suggestTitles: async () => [],
  fetchArticle,
  getSectionLinkCounts: async () => [],
  getCitationCounts: async () => [],
  getSectionLinks: async () => [],
  getSectionCitations: async () => [],
  getArticleImages: async () => [],
  getRelatedArticles: async () => [],
});

const articleFixture = (slug: string) => ({
  _id: slug,
  wikiPageId: "123",
  revisionId: "456",
  title: slug,
  language: "en",
  narrationVersion: 2,
  summary: `A history of ${slug}.`,
  sections: ["North", "East", "South", "West"].map((title, index) =>
    createTestSection({
      title,
      wikiSectionIndex: String(index + 1),
      content: `A journey to the ${title}.`,
    }),
  ),
});

const Player = ({
  article,
}: {
  article: ReturnType<typeof articleFixture>;
}) => {
  const {
    state,
    actions,
    audioElement: { ref: audioRef, src: audioSrc, warmRegionRef },
  } = useArticleAudioController({
    slug: article.title,
    article,
    listenerId: null,
    updateProgress: () => {},
  });
  return (
    <>
      <ArticleLink articleTitle={article.title}>{article.title}</ArticleLink>
      <ArticleListeningControls
        identity={article}
        sections={article.sections}
        summaryText={article.summary}
        playback={state.playback}
        onPlayAll={actions.playAll}
        onWarmPlayAll={actions.warmPlayAll}
        onStopPlayAll={actions.stopPlayAll}
      />
      <div ref={warmRegionRef}>
        <TableOfContents
          identity={article}
          sections={article.sections}
          summaryText={article.summary}
          playback={state.playback}
          onListenSection={actions.listenSection}
          onWarmSection={actions.warmSection}
          onListenSummary={actions.listenSummary}
          onWarmSummary={actions.warmSummary}
        />
      </div>
      <button id="stop-listening" onClick={actions.stopPlayAll}>
        Stop
      </button>
      <button id="retry-listening" onClick={actions.retry}>
        Retry
      </button>
      <output>{state.error}</output>
      <audio ref={audioRef} src={audioSrc ?? undefined} />
    </>
  );
};

describe("article audio prefetch", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("Unexpected speech request")),
    );
    query.mockResolvedValue(cacheMiss);
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:article-audio");
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(
      async function (this: HTMLMediaElement) {
        Object.defineProperty(this, "paused", {
          configurable: true,
          value: false,
        });
        this.dispatchEvent(new Event("play"));
        this.dispatchEvent(new Event("playing"));
      },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    query.mockReset();
    sectionCache.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const renderPlayer = async (slug: string) => {
    const article = articleFixture(slug);
    const data = dataFor(async () => article);
    await act(async () => {
      root.render(
        <ArticleAudioExportFallbackProvider>
          <DataContext.Provider value={data}>
            <Player article={article} />
          </DataContext.Provider>
        </ArticleAudioExportFallbackProvider>,
      );
    });
    return {
      playAll: container.querySelector<HTMLButtonElement>(
        "[data-article-listening-controls] button",
      )!,
      summary: container.querySelector<HTMLButtonElement>(
        "#toc-listen-summary",
      )!,
      firstSection: container.querySelector<HTMLButtonElement>(
        "#toc-listen-section-0",
      )!,
      link: container.querySelector("a")!,
      audio: container.querySelector("audio")!,
    };
  };

  const observeViewport = () => {
    let enterViewport!: () => void;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(
          callback: (entries: { isIntersecting: boolean }[]) => void,
        ) {
          enterViewport = () => callback([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    return () => enterViewport();
  };

  it("preloads a matching section that arrives after viewport entry and plays it without generation", async () => {
    const enterViewport = observeViewport();
    await renderPlayer("Hollin");
    await act(async () => enterViewport());

    const url = "https://storage.example/hollin.mp3";
    vi.mocked(fetch).mockResolvedValueOnce(new Response(sample));
    sectionCache.mockReturnValue({
      ...cacheMiss,
      urls: { "section-0": url },
      metadata: { "section-0": metadata },
    });
    const { firstSection, audio } = await renderPlayer("Hollin");
    expect(audio.load).toHaveBeenCalledTimes(1);
    expect(audio.play).not.toHaveBeenCalled();

    await act(async () => firstSection.click());
    expect(audio.src).toBe("blob:article-audio");
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each(["stop", "retry"])(
    "evicts failed summary audio across %s, reactive updates and remounts",
    async (action) => {
      const slug = action === "stop" ? "Dale" : "Lake-town";
      const old = "https://storage.example/" + slug + ".mp3";
      const stored = {
        ...cacheMiss,
        urls: { summary: old },
        metadata: { summary: metadata },
      };
      query.mockResolvedValue(stored);
      sectionCache.mockReturnValue(stored);
      vi.mocked(fetch).mockImplementation(respondWithAudio);
      vi.mocked(URL.createObjectURL)
        .mockReturnValueOnce("blob:bad-" + slug)
        .mockReturnValue("blob:replacement-" + slug);
      const { audio, link, summary } = await renderPlayer(slug);
      await act(async () => link.focus());
      await act(async () => summary.click());
      expect(audio.src).toBe("blob:bad-" + slug);
      expect(fetch).toHaveBeenCalledOnce();
      await act(async () => {
        audio.dispatchEvent(new Event("error"));
      });
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>("#" + action + "-listening")!
          .click(),
      );
      if (action === "stop") {
        await act(async () => root.render(null));
        const player = await renderPlayer(slug);
        await act(async () => player.summary.click());
      }
      expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
        old,
        "/api/article/audio/section",
      ]);
      sectionCache.mockReturnValue({ ...stored });
      await act(async () => root.render(null));
      const replay = await renderPlayer(slug);
      await act(async () => replay.summary.click());
      expect(replay.audio.src).toBe("blob:replacement-" + slug);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it("plays valid Aria clips from a mixed article and only requests missing or corrupt speech", async () => {
    const stored = {
      urls: {
        summary: "https://storage.example/shared.mp3",
        "section-0": "https://storage.example/restricted.mp3",
        "section-1": "https://storage.example/short.mp3",
        "section-2": "https://storage.example/matching.mp3",
      },
      metadata: {
        summary: metadata,
        "section-0": { ...metadata, provider: "openai", voiceId: "marin" },
        "section-1": metadata,
        "section-2": metadata,
      },
      byteLengths: { "section-1": sample.length + 144 },
    };
    sectionCache.mockReturnValue(stored);
    const spoken: string[] = [];
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (url === "/api/article/audio/section") {
        const request = JSON.parse(String(init?.body));
        expect(request).not.toHaveProperty("provider");
        spoken.push(request.sectionKey);
        return await respondWithAudio();
      }
      return new Response(sample);
    });
    const { playAll, audio } = await renderPlayer("Erebor");
    await act(async () => playAll.focus());
    expect(spoken).toEqual([]);
    await act(async () => playAll.click());
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        audio.dispatchEvent(new Event("ended"));
      });
    }
    expect(audio.play).toHaveBeenCalledTimes(5);
    expect(spoken.toSorted()).toEqual(["section-0", "section-1", "section-3"]);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).not.toContain(
      stored.urls["section-0"],
    );
    vi.mocked(fetch).mockClear();
    await act(async () => playAll.click());
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["before", false],
    ["after", false],
    ["before", true],
    ["after", true],
  ] as const)(
    "finishes loaded audio and surfaces one refresh instruction when lookahead returns 409 %s the transition (local %s)",
    async (when, local) => {
      vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", String(local));
      const requests: string[] = [];
      const stale = Promise.withResolvers<Response>();
      const message = "The narrator changed. Refresh the page to listen.";
      vi.mocked(fetch).mockImplementation(async (_url, init) => {
        const { sectionKey, text } = JSON.parse(String(init?.body));
        const key = local && text.includes("North") ? "section-0" : sectionKey;
        requests.push(key);
        return key === "section-0" ? stale.promise : respondWithAudio();
      });

      const { playAll, audio } = await renderPlayer("Stale-" + when);
      await act(async () => playAll.click());
      const finish = async () =>
        act(async () => {
          audio.dispatchEvent(new Event("ended"));
        });
      if (when === "after") await finish();
      await act(async () => {
        stale.resolve(
          Response.json(
            { error: local ? "Private details" : message },
            { status: 409 },
          ),
        );
      });
      if (when === "before") {
        expect(container.querySelector("output")?.textContent).toBe("");
        await finish();
      }
      expect(audio.play).toHaveBeenCalledTimes(1);
      expect(requests.filter((key) => key === "section-0")).toHaveLength(1);
      expect(container.querySelector("output")?.textContent).toBe(message);
    },
  );

  it("never requests speech when the listening controls enter the viewport or receive focus", async () => {
    const enterViewport = observeViewport();
    const { playAll, summary, firstSection, audio } =
      await renderPlayer("Eriador");
    await act(async () => enterViewport());
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => {
      playAll.focus();
      summary.focus();
      firstSection.focus();
    });
    expect(document.activeElement).toBe(firstSection);
    expect(fetch).not.toHaveBeenCalled();
    expect(audio.hasAttribute("src")).toBe(false);
  });

  it("plays once immediately while a link cache lookup is still pending", async () => {
    const lookup = Promise.withResolvers<typeof cacheMiss>();
    query.mockReturnValueOnce(lookup.promise);
    vi.mocked(fetch).mockImplementation(respondWithAudio);
    const { link, summary, audio } = await renderPlayer("Lorien");

    await act(async () => link.focus());
    expect(query).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => summary.click());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "/api/article/audio/section",
      expect.objectContaining({ method: "POST" }),
    );
    expect(audio.src).toBe("blob:article-audio");
    expect(audio.play).toHaveBeenCalledTimes(1);

    await act(async () => lookup.resolve(cacheMiss));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(audio.play).toHaveBeenCalledTimes(1);
  });

  it("requests the current track first and stays two sections ahead only after Play all", async () => {
    const { playAll, audio } = await renderPlayer("Rivendell");
    const first = Promise.withResolvers<Response>();
    vi.mocked(fetch)
      .mockReturnValueOnce(first.promise)
      .mockImplementation(respondWithAudio);
    const requestedSections = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(
          ([, init]) => JSON.parse(String(init?.body)).sectionKey,
        );

    await act(async () => playAll.focus());
    expect(requestedSections()).toEqual([]);
    await act(async () => playAll.click());
    expect(requestedSections()).toEqual(["summary", "section-0", "section-1"]);

    await act(async () => first.resolve(await respondWithAudio()));
    await act(async () => {
      audio.dispatchEvent(new Event("ended"));
    });
    expect(requestedSections()).toEqual([
      "summary",
      "section-0",
      "section-1",
      "section-2",
    ]);
    expect(audio.play).toHaveBeenCalledTimes(2);
  });

  it("rejoins a cold Play All after Stop without duplicating live section requests", async () => {
    const { playAll, audio } = await renderPlayer("Eastfold");
    const gate = Promise.withResolvers<void>();
    const requests: string[] = [];
    const signals: AbortSignal[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      const { sectionKey } = JSON.parse(String(init?.body));
      requests.push(sectionKey);
      const signal = init?.signal;
      if (!signal) throw new Error("Section requests need a deadline");
      signals.push(signal);
      await gate.promise;
      signal.throwIfAborted();
      return respondWithAudio();
    });

    await act(async () => playAll.click());
    const initialWindow = ["summary", "section-0", "section-1"];
    expect(requests).toEqual(initialWindow);
    await act(async () => playAll.click()); // Stop while loading.
    expect(playAll.textContent).toContain("Play all");
    await act(async () => playAll.click());
    expect(requests).toEqual(initialWindow);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
    await act(async () => gate.resolve());
    expect(audio.play).toHaveBeenCalledOnce();
    await act(async () => {
      audio.dispatchEvent(new Event("ended"));
    });
    expect(audio.play).toHaveBeenCalledTimes(2);
    expect(requests).toEqual([...initialWindow, "section-2"]);
  });

  it("drops timed-out work while stopped and lets a later Play All start fresh", async () => {
    vi.useFakeTimers();
    try {
      vi.stubEnv("NEXT_PUBLIC_ARTICLE_SECTION_AUDIO_TIMEOUT_MS", "25");
      const { playAll, audio } = await renderPlayer("Edoras");
      const signals: AbortSignal[] = [];
      vi.mocked(fetch).mockImplementation(async (_url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error("Section requests need a deadline");
        signals.push(signal);
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      });
      await act(async () => playAll.click());
      await act(async () => playAll.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(25);
      });
      expect(signals).toHaveLength(3);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(container.querySelector("output")?.textContent).toBe("");
      expect(audio.play).not.toHaveBeenCalled();

      vi.mocked(fetch).mockClear().mockImplementation(respondWithAudio);
      await act(async () => playAll.click());
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(audio.play).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejoins a pending summary after the listener switches to a section and back", async () => {
    const { summary, firstSection, audio } = await renderPlayer("Snowbourn");
    const gate = Promise.withResolvers<void>();
    const requests: string[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).sectionKey);
      await gate.promise;
      return respondWithAudio();
    });
    await act(async () => summary.click());
    await act(async () => firstSection.click());
    await act(async () => summary.click());
    await act(async () => gate.resolve());
    expect(requests).toEqual(["summary", "section-0"]);
    expect(audio.play).toHaveBeenCalledOnce();
  });

  it("waits for Retry after a rejoined foreground request fails", async () => {
    const { playAll, audio } = await renderPlayer("Westfold");
    const summary = Promise.withResolvers<Response>();
    const requests: string[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      const { sectionKey } = JSON.parse(String(init?.body));
      requests.push(sectionKey);
      if (requests.length === 1) return summary.promise;
      return respondWithAudio();
    });
    await act(async () => playAll.click());
    await act(async () => playAll.click());
    await act(async () => playAll.click());
    await act(async () =>
      summary.resolve(
        Response.json({ error: "Try again in 42 seconds." }, { status: 429 }),
      ),
    );
    expect(requests).toEqual(["summary", "section-0", "section-1"]);
    expect(container.querySelector("output")?.textContent).toBe(
      "Try again in 42 seconds.",
    );
    expect(audio.play).not.toHaveBeenCalled();
    await act(async () =>
      container.querySelector<HTMLButtonElement>("#retry-listening")!.click(),
    );
    expect(requests).toEqual(["summary", "section-0", "section-1", "summary"]);
    expect(audio.play).toHaveBeenCalledOnce();
    expect(container.querySelector("output")?.textContent).toBe("");
  });

  it("tries fast-failing lookahead once per Play All run and leaves playback and Retry available", async () => {
    const summary = Promise.withResolvers<Response>();
    const requests: string[] = [];
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      const { sectionKey } = JSON.parse(String(init?.body));
      requests.push(sectionKey);
      if (sectionKey === "summary") return summary.promise;
      if (sectionKey === "section-1") {
        return Response.json({ error: "Audio unavailable." }, { status: 503 });
      }
      return respondWithAudio();
    });
    const { playAll, audio } = await renderPlayer("Buckland");
    const finishTrack = () =>
      act(async () => {
        audio.dispatchEvent(new Event("ended"));
      });
    const attempts = () => requests.filter((key) => key === "section-1").length;
    const message = () => container.querySelector("output")?.textContent;

    await act(async () => playAll.click());
    await act(async () => summary.resolve(await respondWithAudio()));
    const initialWindow = ["summary", "section-0", "section-1"];
    expect(requests).toEqual(initialWindow);
    await finishTrack();
    expect(requests).toEqual([...initialWindow, "section-2"]);
    expect(message()).toBe("");

    await finishTrack();
    expect(attempts()).toBe(2);
    expect(message()).toBe("Audio unavailable.");
    await act(async () =>
      container.querySelector<HTMLButtonElement>("#retry-listening")!.click(),
    );
    expect(attempts()).toBe(3);

    await act(async () =>
      container.querySelector<HTMLButtonElement>("#stop-listening")!.click(),
    );
    await act(async () => playAll.click());
    expect(attempts()).toBe(4);
    expect(message()).toBe("");
  });

  it("leaves an incompatible section alone until the reader requests the current recording", async () => {
    sectionCache.mockReturnValue({
      ...cacheMiss,
      urls: { "section-0": "https://storage.example/wrong-voice.mp3" },
      metadata: { "section-0": { ...metadata, voiceId: "en-US-GuyNeural" } },
    });
    const { firstSection, audio } = await renderPlayer("Mirkwood");
    await act(async () => firstSection.focus());
    expect(audio.load).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    vi.mocked(fetch).mockImplementation(respondWithAudio);
    await act(async () => firstSection.click());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(audio.src).toBe("blob:article-audio");
  });

  it("only checks the public cache when article data arrives after keyboard, hover, touch or pointer hints", async () => {
    const titles = ["The Silmarillion", "Beleriand", "Gondolin", "Doriath"];
    const pending = Promise.withResolvers<void>();
    const fetchArticle = vi.fn(async ({ slug }: { slug: string }) => {
      await pending.promise;
      return {
        ...articleFixture(slug),
        thumbnailUrl: `https://images.example/${slug}.jpg`,
      };
    });
    const imageSrc = vi.spyOn(HTMLImageElement.prototype, "src", "set");
    const data = dataFor(fetchArticle);

    await act(async () => {
      root.render(
        <DataContext.Provider value={data}>
          {titles.map((title) => (
            <ArticleLink key={title} articleTitle={title}>
              {title}
            </ArticleLink>
          ))}
        </DataContext.Provider>,
      );
    });

    const links = container.querySelectorAll("a");
    act(() => {
      links[0].focus();
      links[1].dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      links[2].dispatchEvent(new Event("touchstart", { bubbles: true }));
      links[3].dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(document.activeElement).toBe(links[0]);
    expect(fetchArticle).toHaveBeenCalledTimes(4);
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => pending.resolve());

    expect(fetch).not.toHaveBeenCalled();
    expect(imageSrc).toHaveBeenCalledTimes(4);
    expect(imageSrc).toHaveBeenCalledWith(
      "https://images.example/The_Silmarillion.jpg",
    );
    expect(query).toHaveBeenCalledTimes(4);
    for (const [reference, args] of query.mock.calls) {
      expect(getFunctionName(reference)).toBe("audio:getAllSectionAudio");
      expect(args).toMatchObject({
        ttsCacheKey: ariaMetadata.ttsCacheKey,
        sourceHashes: [
          { sectionKey: "summary", sourceHash: expect.any(String) },
        ],
      });
    }
  });
});
