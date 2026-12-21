import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARTICLE_SECTION_NARRATION_VERSION,
  buildArticleNarrationTracks,
} from "./section-narration";
import { edgeMp3 } from "../test-utils/edge-tts-audio";
import { getTtsMetadata, getTtsProfile } from "./tts-profile";

let warmSummaryAudio: typeof import("./audio-prefetch").warmSummaryAudio;
let getCachedSummaryUrl: typeof import("./audio-prefetch").getCachedSummaryUrl;
let getCachedSummaryAudio: typeof import("./audio-prefetch").getCachedSummaryAudio;
let awaitSummaryAudio: typeof import("./audio-prefetch").awaitSummaryAudio;
let primeSummaryAudio: typeof import("./audio-prefetch").primeSummaryAudio;

const mockFetchArticle = vi.fn();
const convex = { query: vi.fn() };
const preload = vi.fn();
const cachedAudioUrl = "https://storage.example/cached-summary.mp3";
const primedAudioUrl = "blob:primed";
const playbackUrl = "blob:verified";
const articleFixture = (
  overrides: Partial<{
    wikiPageId: string;
    revisionId: string;
    title: string;
    language: string;
    narrationVersion: number;
    summary: string;
    thumbnailUrl: string;
  }> = {},
) => ({
  _id: "article-42",
  wikiPageId: "42",
  revisionId: "100",
  title: "Test Article",
  language: "en",
  narrationVersion: ARTICLE_SECTION_NARRATION_VERSION,
  summary: "This is a long enough summary for TTS generation.",
  ...overrides,
});

const summarySourceHash = (
  article: ReturnType<typeof articleFixture>,
): string =>
  buildArticleNarrationTracks(article).find(
    (track) => track.sectionKey === "summary",
  )!.sourceHash;

const edgeProfile = getTtsProfile("edge");
const openAiProfile = getTtsProfile("openai");
const openAiMetadata = getTtsMetadata(openAiProfile);

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(edgeMp3())),
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValue(playbackUrl);
  vi.stubGlobal(
    "Audio",
    class {
      src = "";
      load() {
        preload(this.src);
      }
    },
  );
  convex.query.mockResolvedValue({
    urls: { summary: cachedAudioUrl },
    metadata: { summary: getTtsMetadata(edgeProfile) },
    durations: {},
    byteLengths: {},
  });
  mockFetchArticle.mockReset();
  mockFetchArticle.mockResolvedValue(articleFixture());

  const mod = await import("./audio-prefetch");
  warmSummaryAudio = mod.warmSummaryAudio;
  getCachedSummaryUrl = mod.getCachedSummaryUrl;
  getCachedSummaryAudio = mod.getCachedSummaryAudio;
  awaitSummaryAudio = mod.awaitSummaryAudio;
  primeSummaryAudio = mod.primeSummaryAudio;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  convex.query.mockReset();
  preload.mockClear();
});

describe("warmSummaryAudio", () => {
  it("preloads the matching cached summary without requesting speech", async () => {
    const result = await warmSummaryAudio(
      "Test_Article",
      mockFetchArticle,
      convex,
    );

    expect(result?.url).toBe(playbackUrl);
    expect(mockFetchArticle).toHaveBeenCalledWith({ slug: "Test_Article" });
    expect(convex.query).toHaveBeenCalledWith(expect.anything(), {
      articleId: "article-42",
      ttsNormVersion: edgeProfile.ttsNormVersion,
      ttsCacheKey: edgeProfile.ttsCacheKey,
      sourceHashes: [
        {
          sectionKey: "summary",
          sourceHash: summarySourceHash(articleFixture()),
        },
      ],
    });
    expect(preload).toHaveBeenCalledWith(playbackUrl);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(
      cachedAudioUrl,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("leaves restricted, contradictory and incomplete clips out of the browser cache", async () => {
    for (const metadata of [
      openAiMetadata,
      { ...edgeProfile, voiceId: "marin" },
      { provider: "edge" },
    ]) {
      convex.query.mockResolvedValueOnce({
        urls: { summary: cachedAudioUrl },
        metadata: { summary: metadata },
      });
      expect(
        await warmSummaryAudio("Mixed", mockFetchArticle, convex),
      ).toBeNull();
    }
    expect(fetch).not.toHaveBeenCalled();
    convex.query.mockResolvedValueOnce({
      urls: { summary: cachedAudioUrl },
      metadata: { summary: getTtsMetadata(edgeProfile) },
      byteLengths: { summary: 576 },
    });
    expect(
      await warmSummaryAudio("Mixed", mockFetchArticle, convex),
    ).toBeNull();
    expect(fetch).toHaveBeenCalledOnce();
    expect(preload).not.toHaveBeenCalled();
    expect(
      getCachedSummaryAudio("Mixed", summarySourceHash(articleFixture())),
    ).toBeNull();
  });

  it("stores link-prefetched audio only under the canonical revision source hash", async () => {
    const article = articleFixture({
      title: "Revisioned Article",
      summary: "A canonical summary for this exact source revision.",
    });
    mockFetchArticle.mockResolvedValue(article);
    const sourceHash = summarySourceHash(article);

    await warmSummaryAudio("Revisioned_Article", mockFetchArticle, convex);

    expect(getCachedSummaryAudio("Revisioned_Article", sourceHash)?.url).toBe(
      playbackUrl,
    );
    expect(getCachedSummaryAudio("Revisioned_Article")).toBeNull();
    expect(
      getCachedSummaryAudio("Revisioned_Article", "different-revision-hash"),
    ).toBeNull();
  });

  it("populates getCachedSummaryUrl after completion", async () => {
    const article = articleFixture();
    const sourceHash = summarySourceHash(article);
    mockFetchArticle.mockResolvedValue(article);
    const pending = warmSummaryAudio(
      "Cached_Article",
      mockFetchArticle,
      convex,
    );

    expect(getCachedSummaryUrl("Cached_Article", sourceHash)).toBeNull();
    await pending;
    expect(getCachedSummaryUrl("Cached_Article", sourceHash)).toBe(playbackUrl);
  });

  it("deduplicates concurrent calls for the same profile and revision", async () => {
    await Promise.all([
      warmSummaryAudio("Dedup_Article", mockFetchArticle, convex),
      warmSummaryAudio("Dedup_Article", mockFetchArticle, convex),
      warmSummaryAudio("Dedup_Article", mockFetchArticle, convex),
    ]);

    expect(mockFetchArticle).toHaveBeenCalledTimes(1);
    expect(convex.query).toHaveBeenCalledTimes(1);
  });

  it("reuses only a verified Aria blob primed for the same source", async () => {
    const result = {
      url: primedAudioUrl,
      metadata: getTtsMetadata(edgeProfile),
    };
    primeSummaryAudio("Primed", result, "source-v1");
    expect(await awaitSummaryAudio("Primed", "source-v1")).toBe(primedAudioUrl);
    expect(getCachedSummaryAudio("Primed", "source-v1")).toEqual(result);
    expect(getCachedSummaryAudio("Primed", "source-v2")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not prime unverified URLs, restricted recordings or contradictory metadata", () => {
    for (const result of [
      { url: primedAudioUrl, metadata: openAiMetadata },
      { url: primedAudioUrl, metadata: { ...edgeProfile, voiceId: "marin" } },
      { url: cachedAudioUrl, metadata: getTtsMetadata(edgeProfile) },
    ]) {
      primeSummaryAudio("Unverified", result, "source");
      expect(getCachedSummaryAudio("Unverified", "source")).toBeNull();
    }
  });

  it("returns null for whitespace-only summaries", async () => {
    mockFetchArticle.mockResolvedValue(articleFixture({ summary: "  \n  " }));

    await expect(
      warmSummaryAudio("Short_Article", mockFetchArticle, convex),
    ).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("warms valid summaries shorter than ten characters", async () => {
    mockFetchArticle.mockResolvedValue(articleFixture({ summary: "Brief." }));

    await expect(
      warmSummaryAudio("Brief_Article", mockFetchArticle, convex),
    ).resolves.toMatchObject({ url: playbackUrl });
  });

  it("returns null when the article fetch fails", async () => {
    mockFetchArticle.mockRejectedValue(new Error("Network error"));

    await expect(
      warmSummaryAudio("Failing_Article", mockFetchArticle, convex),
    ).resolves.toBeNull();
  });

  it("clears failed warm attempts so the same revision can be retried", async () => {
    convex.query.mockRejectedValueOnce(new Error("Cache unavailable"));

    await expect(
      warmSummaryAudio("Retry_Article", mockFetchArticle, convex),
    ).resolves.toBeNull();
    await expect(
      warmSummaryAudio("Retry_Article", mockFetchArticle, convex),
    ).resolves.toMatchObject({ url: playbackUrl });
    expect(convex.query).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("unknown summary entries", () => {
  it("return null from synchronous and asynchronous cache lookups", () => {
    expect(getCachedSummaryUrl("nonexistent", "source-v1")).toBeNull();
    expect(awaitSummaryAudio("nonexistent", "source-v1")).toBeNull();
  });
});
