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
import {
  buildTtsMetadataHeaders,
  getTtsMetadata,
  getTtsProfile,
} from "@/lib/tts-profile";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sample = readFileSync(
  "public/audio/curio-garden-listening-sample-edge-v1.mp3",
);
const metadata = getTtsMetadata(getTtsProfile("edge"));
const cacheMiss = { urls: {}, metadata: {}, durations: {}, byteLengths: {} };
const respondWithAudio = async () =>
  new Response(sample, {
    headers: {
      "Content-Type": "audio/mpeg",
      ...buildTtsMetadataHeaders(metadata),
    },
  });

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
    badgeTrackingEnabled: false,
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
    sectionCache.mockReturnValue({
      ...cacheMiss,
      urls: { "section-0": url },
      metadata: { "section-0": metadata },
    });
    const { firstSection, audio } = await renderPlayer("Hollin");
    expect(audio.load).toHaveBeenCalledTimes(1);
    expect(audio.play).not.toHaveBeenCalled();

    await act(async () => firstSection.click());
    expect(audio.src).toBe(url);
    expect(audio.play).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });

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
        ttsCacheKey: getTtsProfile("edge").ttsCacheKey,
        sourceHashes: [
          { sectionKey: "summary", sourceHash: expect.any(String) },
        ],
      });
    }
  });
});
