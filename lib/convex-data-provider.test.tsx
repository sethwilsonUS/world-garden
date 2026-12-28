// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getFunctionName, type FunctionReference } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/convex/_generated/api";
import { useArticleVisit, useHistory } from "@/hooks/useHistory";
import { useArticleGalleryImages } from "@/hooks/useArticleGalleryImages";
import { useArticleSectionCounts } from "@/hooks/useArticleSectionMetadata";
import { useData, type WikipediaRevisionIdentity } from "./data-context";
import type { WikipediaParsedPageData } from "./wikipedia-contracts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { actionSpies, resetActionSpies } = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CONVEX_URL = "https://example.convex.cloud";
  const spies = new Map<string, ReturnType<typeof vi.fn>>();
  return {
    actionSpies: spies,
    resetActionSpies: () => spies.clear(),
  };
});

const auth = vi.hoisted(() => ({
  clerk: null as string | null,
  convex: null as string | null,
}));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({
    isLoaded: true,
    isSignedIn: !!auth.clerk,
    userId: auth.clerk,
  }),
}));

vi.mock("convex/react", () => ({
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: !!auth.convex }),
  useQuery: () => (auth.convex ? { subject: auth.convex } : null),
  ConvexReactClient: class MockConvexReactClient {
    url: string;
    constructor(url: string) {
      this.url = url;
    }
  },
  useAction: (actionRef: FunctionReference<"action">) => {
    const key = getFunctionName(actionRef);
    let spy = actionSpies.get(key);
    if (!spy) {
      spy = vi.fn();
      actionSpies.set(key, spy);
    }
    return spy;
  },
}));

vi.mock("convex/react-clerk", () => ({
  ConvexProviderWithClerk: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/hooks/useBookmarks", () => ({
  HybridBookmarkProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/hooks/usePersonalPlaylist", () => ({
  PersonalPlaylistProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/components/ArticleAudioExportProvider", () => ({
  ArticleAudioExportProvider: ({ children }: { children: ReactNode }) =>
    children,
}));

vi.mock("@/components/BadgeProgressToastProvider", () => ({
  BadgeProgressToastProvider: ({ children }: { children: ReactNode }) =>
    children,
}));

import { ConvexDataProvider } from "./convex-data-provider";

const sampleIdentity: WikipediaRevisionIdentity = {
  wikiPageId: "974",
  revisionId: "12345",
  title: "Ada Lovelace",
  language: "en",
};

const sampleMetadata: WikipediaParsedPageData = {
  linkCounts: [
    { index: "__summary__", title: "__summary__", count: 2 },
    { index: "1", title: "Early life", count: 4 },
  ],
  citations: [{ id: "cite_note-1", index: 1, text: "Biographical note." }],
  sectionCitations: [
    {
      index: "__summary__",
      title: "__summary__",
      count: 0,
      citationIds: [],
    },
    {
      index: "1",
      title: "Early life",
      count: 1,
      citationIds: ["cite_note-1"],
    },
  ],
  sectionIndexMap: [{ title: "Early life", index: "1" }],
  images: [
    {
      src: "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Ada.jpg/330px-Ada.jpg",
      lightboxSrc:
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Ada.jpg/1600px-Ada.jpg",
      lightboxWidth: 1600,
      lightboxHeight: 2000,
      alt: "Portrait of Ada Lovelace",
      caption: "Ada Lovelace",
    },
  ],
};

describe("ConvexDataProvider coalesced metadata", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://example.convex.cloud");
    resetActionSpies();
    auth.clerk = auth.convex = null;
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("isolates visits and resume points while accounts change without claiming old shared history", async () => {
    const unowned = JSON.stringify([{ slug: "shared", title: "Old history" }]);
    localStorage.setItem("curio-garden-history", unowned);
    let history!: ReturnType<typeof useHistory>;
    const Probe = () => {
      history = useHistory();
      return null;
    };
    const become = async (clerk: string | null, convex = clerk) => {
      auth.clerk = clerk;
      auth.convex = convex;
      await act(async () => {
        root.render(
          <ConvexDataProvider>
            <Probe />
          </ConvexDataProvider>,
        );
      });
    };

    await become(null);
    expect(history.entries).toEqual([]);
    await act(async () => history.recordVisit("guest", "For guests"));
    await become("A");
    expect(history.entries).toEqual([]);
    await act(async () => {
      history.recordVisit("article", "A's visit");
      history.updateProgress("article", "section-2", 2);
    });
    await become("B", "A");
    expect(history.entries).toEqual([]);
    await act(async () => history.recordVisit("pending", "During a switch"));
    await become("B");
    expect(history.entries).toEqual([]);
    await act(async () => history.recordVisit("article", "B's visit"));
    expect(history.getProgress("article")?.lastSectionKey).toBeUndefined();
    await become(null);
    expect(history.entries.map(({ slug }) => slug)).toEqual(["guest"]);
    await act(async () => history.clearHistory());
    await become("A");
    expect(history.getProgress("article")).toMatchObject({
      title: "A's visit",
      lastSectionKey: "section-2",
    });
    expect(localStorage.getItem("curio-garden-history")).toBe(unowned);
  });

  it("hides the old resume prompt and does not transfer an in-flight visit across readers", async () => {
    let history!: ReturnType<typeof useHistory>;
    const Probe = ({ title }: { title?: string }) => {
      history = useHistory();
      const previousVisit = useArticleVisit("article", title);
      return <p>{previousVisit?.lastSectionKey}</p>;
    };
    const visit = async (reader: string, title?: string, key = "first") => {
      auth.clerk = auth.convex = reader;
      await act(async () => {
        root.render(
          <ConvexDataProvider>
            <Probe key={key} title={title} />
          </ConvexDataProvider>,
        );
      });
    };

    await visit("A");
    await act(async () => {
      history.recordVisit("article", "A's visit");
      history.updateProgress("article", "section-2", 2);
    });
    await visit("A", "Loaded article");
    expect(container.textContent).toBe("section-2");
    await visit("B", "Loaded article");
    expect(container.textContent).toBe("");
    expect(history.entries).toEqual([]);
    await visit("A", undefined, "next");
    await visit("B", "Delayed response", "next");
    expect(container.textContent).toBe("");
    expect(history.entries).toEqual([]);
  });

  it("fires one coalesced getArticleMetadata Convex action when mounting counts and gallery hooks", async () => {
    let finishMetadata: ((data: WikipediaParsedPageData) => void) | undefined;
    const metadataSpy = vi.fn(
      () =>
        new Promise<WikipediaParsedPageData>((resolve) => {
          finishMetadata = resolve;
        }),
    );
    actionSpies.set(
      getFunctionName(api.articles.getArticleMetadata),
      metadataSpy,
    );

    let latestCounts: ReturnType<typeof useArticleSectionCounts> | undefined;
    let latestGallery: ReturnType<typeof useArticleGalleryImages> | undefined;
    let dataApi: ReturnType<typeof useData> | undefined;

    const ArticleMountProbe = () => {
      dataApi = useData();
      latestCounts = useArticleSectionCounts(sampleIdentity);
      latestGallery = useArticleGalleryImages(sampleIdentity);
      return null;
    };

    await act(async () => {
      root.render(
        <ConvexDataProvider>
          <ArticleMountProbe />
        </ConvexDataProvider>,
      );
    });

    expect(metadataSpy).toHaveBeenCalledTimes(1);
    expect(metadataSpy).toHaveBeenCalledWith(sampleIdentity);
    expect(
      actionSpies.get(getFunctionName(api.articles.getSectionLinkCounts)),
    ).toBeUndefined();
    expect(
      actionSpies.get(getFunctionName(api.articles.getCitationCounts)),
    ).toBeUndefined();
    expect(
      actionSpies.get(getFunctionName(api.articles.getArticleImages)),
    ).toBeUndefined();
    expect(
      actionSpies.get(getFunctionName(api.articles.getSectionCitations)),
    ).toBeUndefined();

    await act(async () => {
      finishMetadata?.(sampleMetadata);
      await Promise.resolve();
    });

    await vi.waitFor(async () => {
      await act(async () => {
        await Promise.resolve();
      });
      expect(latestCounts?.linkCounts).toEqual({
        __summary__: 2,
        "1": 4,
      });
      expect(latestCounts?.citationCounts).toEqual({
        __summary__: 0,
        "1": 1,
      });
      expect(latestGallery?.loading).toBe(false);
      expect(latestGallery?.images).toEqual(sampleMetadata.images);
    });

    // Opening section citations reuses the client cache with zero extra Convex action calls.
    await expect(
      dataApi?.getSectionCitations({
        identity: sampleIdentity,
        sectionTitle: "Early life",
        sectionIndex: "1",
      }),
    ).resolves.toEqual(sampleMetadata.citations);
    expect(metadataSpy).toHaveBeenCalledTimes(1);
  });

  it("coalesces and caches non-empty related articles while allowing empty/failed results to retry", async () => {
    const relatedSpy = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          wikiPageId: "1271",
          title: "Analytical engine",
          description: "Mechanical computer",
        },
      ]);
    actionSpies.set(
      getFunctionName(api.articles.getRelatedArticles),
      relatedSpy,
    );

    let dataApi: ReturnType<typeof useData> | undefined;
    const Probe = () => {
      dataApi = useData();
      return null;
    };

    await act(async () => {
      root.render(
        <ConvexDataProvider>
          <Probe />
        </ConvexDataProvider>,
      );
    });

    // Empty result is not pinned in SPA memory so transient upstream errors can recover.
    await expect(
      dataApi?.getRelatedArticles({ identity: sampleIdentity }),
    ).resolves.toEqual([]);
    expect(relatedSpy).toHaveBeenCalledTimes(1);

    // Next call resolves non-empty and gets cached across revision bumps.
    const [first, second] = await Promise.all([
      dataApi?.getRelatedArticles({ identity: sampleIdentity }),
      dataApi?.getRelatedArticles({
        identity: { ...sampleIdentity, revisionId: "12346" },
      }),
    ]);
    expect(first).toEqual([
      {
        wikiPageId: "1271",
        title: "Analytical engine",
        description: "Mechanical computer",
      },
    ]);
    expect(second).toEqual(first);
    expect(relatedSpy).toHaveBeenCalledTimes(2);
  });
});
