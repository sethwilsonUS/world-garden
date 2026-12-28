import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { edgeMp3, edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import { readTtsRequest } from "./tts-request-attestation";
import {
  addMp3Metadata,
  addMp3MetadataToBlob,
  stripAllId3Tags,
} from "./audio-metadata";
import { getFunctionName } from "convex/server";
import {
  buildTrendingBriefPrompt,
  extractTrendingBriefSources,
  generateTrendingBriefContent,
  getCachedTrendingBriefContent,
  getDailyTrendingBriefState,
  getTrendingAudioCacheKey,
  getTrendingAudioScript,
  getTrendingBriefModel,
  getTrendingBriefPromptVersion,
  hasCurrentTrendingArtworkVersion,
  isTrendingBriefEnabled,
  mergeTrendingBriefSourceGroups,
  normalizeTrendingBrief,
  selectTrendingArtworkItems,
  shouldReuseExistingTrendingBrief,
  syncDailyTrendingBrief,
  TRENDING_BRIEF_OPENAI_REQUEST_TIMEOUT_MS,
} from "./trending-brief";
import { ariaMetadata as trendingTtsProfile } from "../test-utils/tts-metadata";
import { renderTrendingPodcastArtworkPng } from "./trending-podcast-artwork";
import { verifyPublicAudioWriteAttestation } from "./public-audio-write-attestation";
import {
  createInstrumentedOpenAiFetch,
} from "./openai-client";
import {
  getTrendingOpenAIClient,
  type TrendingOpenAIClient,
} from "./trending-brief-openai";
import type { AiCostProviderAttempt } from "./ai-cost-ledger-contract";
import { TTS_AI_COST_SOURCE_HEADER } from "./tts-source-attestation";

vi.mock("convex/nextjs", () => ({
  fetchMutation: vi.fn(),
  fetchQuery: vi.fn(async () => null),
}));

vi.mock("@/lib/today-snapshot", () => ({
  getTodayWikipediaData: vi.fn(async () => ({
    feedDate: "2026-03-11",
    snapshotIsStale: false,
    trending: [
      {
        title: "Example Trend",
        extract: "A trending article.",
        views: 12345,
      },
    ],
    trendingDate: "2026-03-11",
    trendingIsStale: false,
  })),
}));

vi.mock("@/lib/trending-podcast-artwork", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./trending-podcast-artwork")>();
  return {
    ...actual,
    renderTrendingPodcastArtworkPng: vi.fn(
      actual.renderTrendingPodcastArtworkPng,
    ),
  };
});

vi.mock("@/lib/trending-brief-openai", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./trending-brief-openai")>();
  return {
    ...actual,
    getTrendingOpenAIClient: vi.fn(actual.getTrendingOpenAIClient),
  };
});

const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
const originalAiGatewayApiKey = process.env.AI_GATEWAY_API_KEY;
const originalConvexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;
const originalLocalMode = process.env.NEXT_PUBLIC_LOCAL_MODE;
const originalTrendingBriefModel = process.env.TRENDING_BRIEF_MODEL;
const currentTrendingContentMetadata = {
  model: getTrendingBriefModel(),
  briefPromptVersion: getTrendingBriefPromptVersion(),
};
const currentTrendingAudioMetadata = {
  provider: trendingTtsProfile.provider,
  ttsModel: trendingTtsProfile.model,
  voiceId: trendingTtsProfile.voiceId,
  promptVersion: trendingTtsProfile.promptVersion,
  ttsNormVersion: trendingTtsProfile.ttsNormVersion,
  ttsCacheKey: getTrendingAudioCacheKey(),
  ...currentTrendingContentMetadata,
};

const restoreEnvValue = (key: string, value: string | undefined) => {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
};

afterEach(async () => {
  const { fetchMutation, fetchQuery } = await import("convex/nextjs");
  vi.mocked(fetchMutation).mockClear();
  vi.mocked(fetchQuery).mockClear();
  vi.mocked(renderTrendingPodcastArtworkPng).mockReset();
  vi.mocked(getTrendingOpenAIClient).mockReset();
  restoreEnvValue("OPENAI_API_KEY", originalOpenAiApiKey);
  restoreEnvValue("AI_GATEWAY_API_KEY", originalAiGatewayApiKey);
  restoreEnvValue("NEXT_PUBLIC_CONVEX_URL", originalConvexUrl);
  restoreEnvValue("NEXT_PUBLIC_LOCAL_MODE", originalLocalMode);
  restoreEnvValue("TRENDING_BRIEF_MODEL", originalTrendingBriefModel);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("normalizeTrendingBrief", () => {
  it("dedupes sources, trims fields, and strips URLs from spoken text", () => {
    const brief = normalizeTrendingBrief({
      headline: "  Big day on Wikipedia  ",
      summary: "  A concise summary.  ",
      podcastDescription: "  A compact podcast description.  ",
      spokenSummary: "Read more at https://example.com right now.  ",
      keyPoints: [" First point. ", "", "Second point."],
      sources: [
        { title: " Example ", url: "https://example.com " },
        { title: "Example duplicate", url: "https://example.com" },
        { title: "Second", url: "https://second.example" },
      ],
    });

    expect(brief.headline).toBe("Big day on Wikipedia");
    expect(brief.summary).toBe("A concise summary.");
    expect(brief.podcastDescription).toBe("A compact podcast description.");
    expect(brief.spokenSummary).not.toContain("https://");
    expect(brief.keyPoints).toEqual(["First point.", "Second point."]);
    expect(brief.sources).toEqual([
      { title: "Example", url: "https://example.com" },
      { title: "Second", url: "https://second.example" },
    ]);
  });

  it("round-robins capped deep-research sources across topics", () => {
    const sources = mergeTrendingBriefSourceGroups(
      [
        [
          { title: "Topic one A", url: "https://one.example/a" },
          { title: "Topic one B", url: "https://one.example/b" },
        ],
        [
          { title: "Topic two A", url: "https://two.example/a" },
          { title: "Shared", url: "https://shared.example/story" },
        ],
        [
          { title: "Topic three A", url: "https://three.example/a" },
          {
            title: "Shared tracked duplicate",
            url: "https://shared.example/story?sfmc_id=123&utm_source=openai",
          },
        ],
      ],
      5,
    );

    expect(sources).toEqual([
      { title: "Topic one A", url: "https://one.example/a" },
      { title: "Topic two A", url: "https://two.example/a" },
      { title: "Topic three A", url: "https://three.example/a" },
      { title: "Topic one B", url: "https://one.example/b" },
      { title: "Shared", url: "https://shared.example/story" },
    ]);
  });
});

describe("buildTrendingBriefPrompt", () => {
  it("includes the trending date and article context", () => {
    const prompt = buildTrendingBriefPrompt({
      trendingDate: "2026-03-08",
      articles: [
        {
          title: "Example Topic",
          extract: "An example extract.",
          views: 12345,
        },
      ],
    });

    expect(prompt).toContain("2026-03-08");
    expect(prompt).toContain("Example Topic");
    expect(prompt).toContain("12,345 views");
    expect(prompt).toContain("response schema is enforced separately");
  });

  it("defines the writing contract without losing quieter topics", () => {
    const prompt = buildTrendingBriefPrompt({
      trendingDate: "2026-08-24",
      articles: Array.from({ length: 10 }, (_, index) => ({
        title: `Topic ${index + 1}`,
        extract: `Context for topic ${index + 1}.`,
        views: 10_000 - index,
      })),
    });

    expect(prompt).toContain("300-420 words");
    expect(prompt).toContain("Account for all 10 topics");
    expect(prompt).toContain("supported trigger");
    expect(prompt).toContain("relevant background");
    expect(prompt).toContain("why now");
    expect(prompt).toContain("cause is uncertain");
  });
});

describe("selectTrendingArtworkItems", () => {
  it("keeps title and thumbnail pairs aligned and skips articles without thumbnails", () => {
    expect(
      selectTrendingArtworkItems([
        { title: "One", imageUrl: "1.png" },
        { title: "Two" },
        { title: "Three", imageUrl: "3.png" },
        { title: "Four", imageUrl: "" },
        { title: "Five", imageUrl: "5.png" },
      ]),
    ).toEqual([
      { title: "One", imageUrl: "1.png" },
      { title: "Three", imageUrl: "3.png" },
      { title: "Five", imageUrl: "5.png" },
    ]);
  });
});

describe("cached trending brief reuse", () => {
  it("extracts cached generated content when a brief already has summary fields", () => {
    expect(
      getCachedTrendingBriefContent({
        _id: "brief-1",
        trendingDate: "2026-03-11",
        status: "failed",
        headline: "Cached headline",
        summary: "Cached summary",
        podcastDescription: "Cached podcast description",
        spokenSummary: "Cached spoken summary",
        keyPoints: ["Point one"],
        sources: [{ title: "Reuters", url: "https://reuters.com" }],
        audioUrl: null,
        updatedAt: Date.now(),
      } as Parameters<typeof getCachedTrendingBriefContent>[0]),
    ).toEqual({
      headline: "Cached headline",
      summary: "Cached summary",
      podcastDescription: "Cached podcast description",
      spokenSummary: "Cached spoken summary",
      keyPoints: ["Point one"],
      sources: [{ title: "Reuters", url: "https://reuters.com" }],
    });
  });

  it("does not treat incomplete records as cached generated content", () => {
    expect(
      getCachedTrendingBriefContent({
        _id: "brief-1",
        trendingDate: "2026-03-11",
        status: "failed",
        headline: "Missing the rest",
        audioUrl: null,
        updatedAt: Date.now(),
      } as Parameters<typeof getCachedTrendingBriefContent>[0]),
    ).toBeNull();
  });

  it("does not reuse cached prose from a different model or prompt version", () => {
    const record = {
      _id: "brief-1",
      trendingDate: "2026-08-24",
      status: "ready" as const,
      headline: "Cached headline",
      summary: "Cached summary",
      podcastDescription: "Cached podcast description",
      spokenSummary: "Cached spoken summary",
      keyPoints: ["One", "Two", "Three"],
      sources: [{ title: "Reuters", url: "https://reuters.com" }],
      model: "gpt-5.6-luna",
      briefPromptVersion: "old-prompt",
      audioUrl: "https://cdn.example.com/brief.mp3",
      updatedAt: Date.now(),
    };

    expect(
      getCachedTrendingBriefContent(record, {
        model: "gpt-6-luna",
        briefPromptVersion: "new-prompt",
      }),
    ).toBeNull();
  });

  it("always reuses an existing ready brief, even if a force sync was requested", () => {
    expect(
      shouldReuseExistingTrendingBrief({
        _id: "brief-1",
        trendingDate: "2026-03-11",
        status: "ready",
        audioUrl: "https://cdn.example.com/brief.mp3",
        artworkVersion: 2,
        ...currentTrendingAudioMetadata,
        updatedAt: Date.now(),
      } as Parameters<typeof shouldReuseExistingTrendingBrief>[0]),
    ).toBe(true);
  });

  it("does not reuse when regenArt is requested for an older artwork version", () => {
    expect(
      shouldReuseExistingTrendingBrief(
        {
          _id: "brief-1",
          trendingDate: "2026-03-11",
          status: "ready",
          audioUrl: "https://cdn.example.com/brief.mp3",
          artworkVersion: 1,
          ...currentTrendingAudioMetadata,
          updatedAt: Date.now(),
        } as Parameters<typeof shouldReuseExistingTrendingBrief>[0],
        { regenArt: true },
      ),
    ).toBe(false);
  });

  it("reuses when regenArt is requested and artwork is already current", () => {
    expect(
      shouldReuseExistingTrendingBrief(
        {
          _id: "brief-1",
          trendingDate: "2026-03-11",
          status: "ready",
          audioUrl: "https://cdn.example.com/brief.mp3",
          artworkVersion: 2,
          ...currentTrendingAudioMetadata,
          updatedAt: Date.now(),
        } as Parameters<typeof shouldReuseExistingTrendingBrief>[0],
        { regenArt: true },
      ),
    ).toBe(true);
  });

  it("does not reuse when force and regenArt are both requested", () => {
    expect(
      shouldReuseExistingTrendingBrief(
        {
          _id: "brief-1",
          trendingDate: "2026-03-11",
          status: "ready",
          audioUrl: "https://cdn.example.com/brief.mp3",
          artworkVersion: 2,
          ...currentTrendingAudioMetadata,
          updatedAt: Date.now(),
        } as Parameters<typeof shouldReuseExistingTrendingBrief>[0],
        { force: true, regenArt: true },
      ),
    ).toBe(false);
  });

  it("leaves a published recording with a different TTS cache key alone", () => {
    expect(
      shouldReuseExistingTrendingBrief({
        _id: "brief-1",
        trendingDate: "2026-03-11",
        status: "ready",
        audioUrl: "https://cdn.example.com/brief.mp3",
        artworkVersion: 2,
        ...currentTrendingAudioMetadata,
        ttsCacheKey:
          "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
        updatedAt: Date.now(),
      } as Parameters<typeof shouldReuseExistingTrendingBrief>[0]),
    ).toBe(true);
  });

  it("does not reuse ready audio generated by an older content prompt", () => {
    expect(
      shouldReuseExistingTrendingBrief({
        _id: "brief-1",
        trendingDate: "2026-08-24",
        status: "ready",
        audioUrl: "https://cdn.example.com/brief.mp3",
        artworkVersion: 2,
        ...currentTrendingAudioMetadata,
        briefPromptVersion: "trending-brief-control-v0",
        updatedAt: Date.now(),
      } as Parameters<typeof shouldReuseExistingTrendingBrief>[0]),
    ).toBe(false);
  });

  it.each([
    "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
    "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3:trending-script:ai-disclosure-v1",
  ])("rejects unfinished audio with incompatible key %s", async (ttsCacheKey) => {
    process.env.OPENAI_API_KEY = "openai-key";
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValueOnce({
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/jpeg",
    });
    let persisted: Record<string, unknown> & {
      status: string;
      storageId: string;
      ttsCacheKey: string;
      audioUrl: string | null;
    } = {
      _id: "brief-1",
      trendingDate: "2026-03-11",
      status: "pending",
      headline: "Existing headline",
      summary: "Existing summary",
      podcastDescription: "Existing podcast description",
      spokenSummary: "Existing spoken summary",
      keyPoints: ["One", "Two", "Three"],
      articleTitles: ["Example Trend"],
      sources: [{ title: "Example", url: "https://example.com" }],
      audioUrl: "https://cdn.example.com/unqualified.mp3",
      storageId: "unqualified-audio",
      artworkStorageId: "stored-artwork",
      durationSeconds: 30,
      byteLength: 2048,
      ...currentTrendingAudioMetadata,
      ttsCacheKey,
      updatedAt: Date.now(),
    };
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, args] = callArgs;
      const functionName = getFunctionName(reference);
      if (functionName === "trending:claimTrendingBriefJob") {
        return { claimed: true } as never;
      }
      if (functionName === "trending:saveTrendingBrief") {
        persisted = {
          ...persisted,
          ...((args ?? {}) as object),
          audioUrl: (args as { storageId?: string }).storageId
            ? "https://cdn.example.com/replacement.mp3"
            : null,
          updatedAt: Date.now(),
        };
      }
      if (functionName === "trending:finalizeTrendingBriefJob") {
        return { updated: true } as never;
      }
      return undefined as never;
    });
    const ttsRequests: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        ttsRequests.push(JSON.parse(String(init?.body)));
        return Response.json({ error: "speech unavailable" }, { status: 503 });
      }),
    );

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).rejects.toThrow("speech unavailable");

    expect(ttsRequests).toEqual([
      expect.objectContaining({
        provider: "edge",
        voiceId: "en-US-AriaNeural",
        expectedTtsCacheKey:
          "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
      }),
    ]);
    expect(persisted).toMatchObject({
      status: "failed",
      audioUrl: null,
    });

    const operationByFunction = {
      "trending:claimTrendingBriefJob": "claim-job",
      "trending:finalizeTrendingBriefJob": "finalize-job",
    } as const;
    const publicationCalls = vi
      .mocked(fetchMutation)
      .mock.calls.filter(([reference]) =>
        Object.hasOwn(operationByFunction, getFunctionName(reference)),
      );
    await expect(
      Promise.all(
        publicationCalls.map(async ([reference, callArgs]) => {
          const functionName = getFunctionName(
            reference,
          ) as keyof typeof operationByFunction;
          const { attestation, ...writeArgs } = (callArgs ?? {}) as Record<
            string,
            unknown
          > & { attestation?: never };
          return await verifyPublicAudioWriteAttestation({
            pipeline: "trending",
            operation: operationByFunction[functionName],
            args: writeArgs,
            attestation,
            secret: "server-secret",
          });
        }),
      ),
    ).resolves.toEqual([true, true]);
  });

  it.each([false, true])(
    "uses Marin published during lease handoff (regenArt=%s)",
    async (regenArt) => {
      const { fetchMutation, fetchQuery } = await import("convex/nextjs");
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
      vi.stubEnv("OPENAI_API_KEY", "test-key");
      vi.stubGlobal("fetch", vi.fn(async () => new Response(edgeMp3())));
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      vi.mocked(getTrendingOpenAIClient).mockImplementation(() => {
        throw new Error("Unexpected research");
      });
      vi.mocked(renderTrendingPodcastArtworkPng).mockRejectedValue(
        new Error("Unexpected artwork"),
      );
      const published = {
        _id: "brief-1",
        status: "ready",
        trendingDate: "2026-03-11",
        ...currentTrendingContentMetadata,
        voiceId: "marin",
        audioUrl: "https://cache.example.test/marin.mp3",
        storageId: "published",
        artworkVersion: 2,
      };
      const before = regenArt
        ? { ...published, artworkVersion: 1, storageId: "previous" }
        : { status: "pending", audioUrl: null };
      vi.mocked(fetchQuery).mockResolvedValue(before);
      vi.mocked(fetchMutation)
        .mockImplementationOnce(async () => {
          vi.mocked(fetchQuery).mockResolvedValue(published);
          return { claimed: true, attempts: 2 };
        })
        .mockResolvedValue({ updated: true });
      await expect(
        syncDailyTrendingBrief({
          baseUrl: "https://curio.example.test",
          regenArt,
        }),
      ).resolves.toMatchObject({ status: "already_exists", brief: published });
      expect(
        vi
          .mocked(fetchMutation)
          .mock.calls.map(([ref]) => getFunctionName(ref)),
      ).toEqual([
        "trending:claimTrendingBriefJob",
        "trending:finalizeTrendingBriefJob",
      ]);
      expect(vi.mocked(fetchMutation).mock.calls[1]?.[1]).toMatchObject({
        status: "ready",
      });
      expect(getTrendingOpenAIClient).not.toHaveBeenCalled();
      expect(renderTrendingPodcastArtworkPng).not.toHaveBeenCalled();
      expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
        published.audioUrl,
      ]);
    },
  );

  it("keeps prose saved during lease handoff in the next attempt's pending and failure records", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    const prose = {
      ...currentTrendingContentMetadata,
      headline: "Saved headline",
      summary: "Saved summary",
      podcastDescription: "Saved description",
      spokenSummary: "Saved narration.",
      keyPoints: ["One", "Two", "Three"],
      sources: [{ title: "Source", url: "https://news.example/story" }],
    };
    vi.mocked(fetchQuery).mockResolvedValue({
      status: "pending",
      audioUrl: null,
    });
    vi.mocked(fetchMutation)
      .mockImplementationOnce(async () => {
        vi.mocked(fetchQuery).mockResolvedValue({
          status: "failed",
          audioUrl: null,
          ...prose,
        });
        return { claimed: true, attempts: 2 };
      })
      .mockResolvedValue({ updated: true });
    vi.mocked(renderTrendingPodcastArtworkPng).mockRejectedValue(
      new Error("artwork offline"),
    );
    vi.mocked(getTrendingOpenAIClient).mockImplementation(() => {
      throw new Error("Unexpected research");
    });
    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curio.example.test" }),
    ).rejects.toThrow("artwork offline");
    expect(getTrendingOpenAIClient).not.toHaveBeenCalled();
    const saves = vi
      .mocked(fetchMutation)
      .mock.calls.filter(
        ([ref]) => getFunctionName(ref) === "trending:saveTrendingBrief",
      )
      .map(([, args]) => args);
    expect(saves).toMatchObject([
      { status: "pending", ...prose },
      { status: "failed", ...prose },
    ]);
  });

  it.each(["read", "pending save"])(
    "releases the lease after a failed post-claim %s without writing stale content",
    async (failure) => {
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
      vi.stubEnv("OPENAI_API_KEY", "test-key");
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const { fetchMutation, fetchQuery } = await import("convex/nextjs");
      vi.mocked(fetchQuery).mockResolvedValue({
        status: "pending",
        audioUrl: null,
      });
      vi.mocked(fetchMutation).mockImplementation(async (...call) => {
        const name = getFunctionName(call[0]);
        if (name === "trending:claimTrendingBriefJob") {
          if (failure === "read")
            vi.mocked(fetchQuery).mockRejectedValueOnce(
              new Error("read failed"),
            );
          return { claimed: true };
        }
        if (name === "trending:saveTrendingBrief")
          throw new Error("pending save failed");
        return { updated: true };
      });
      await expect(
        syncDailyTrendingBrief({ baseUrl: "https://curio.example.test" }),
      ).rejects.toThrow(`${failure} failed`);
      const writes = vi.mocked(fetchMutation).mock.calls;
      expect(writes.map(([ref]) => getFunctionName(ref))).toEqual([
        "trending:claimTrendingBriefJob",
        ...(failure === "pending save" ? ["trending:saveTrendingBrief"] : []),
        "trending:finalizeTrendingBriefJob",
      ]);
      expect(writes.at(-1)?.[1]).toMatchObject({
        status: "failed",
        lastError: expect.stringContaining(`${failure} failed`),
      });
    },
  );

  it("leaves current artwork alone even when the published brief uses an older writing prompt", async () => {
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(edgeMp3())));
    const published = {
      _id: "brief-1",
      status: "ready",
      trendingDate: "2026-03-11",
      briefPromptVersion: "older-prompt",
      audioUrl: "https://cache.example.test/marin.mp3",
      artworkVersion: 2,
    };
    vi.mocked(fetchQuery).mockResolvedValue(published);
    await expect(
      syncDailyTrendingBrief({
        baseUrl: "https://curio.example.test",
        regenArt: true,
      }),
    ).resolves.toMatchObject({ status: "already_exists", brief: published });
    expect(fetchMutation).not.toHaveBeenCalled();
    expect(renderTrendingPodcastArtworkPng).not.toHaveBeenCalled();
  });

  it("never starts narration when an artwork-only request cannot read the original", async () => {
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.mocked(fetchQuery).mockResolvedValue({ status: "ready", audioUrl: null });
    await expect(
      syncDailyTrendingBrief({
        baseUrl: "https://curio.example.test",
        regenArt: true,
      }),
    ).rejects.toThrow("Artwork refresh requires a playable recording");
    expect(fetchMutation).not.toHaveBeenCalled();
    expect(getTrendingOpenAIClient).not.toHaveBeenCalled();
  });

  it("rejects an artwork-only sync for a missing file even if the artwork is current", async () => {
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    vi.mocked(fetchQuery).mockResolvedValue({
      status: "ready",
      audioUrl: "https://cdn.example/removed.mp3",
      artworkVersion: 2,
    });
    await expect(
      syncDailyTrendingBrief({
        baseUrl: "https://curiogarden.org",
        regenArt: true,
      }),
    ).rejects.toThrow("Artwork refresh requires a playable recording");
    expect(fetchMutation).not.toHaveBeenCalled();
    expect(renderTrendingPodcastArtworkPng).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "checks a competing repair before creating another episode (lease claimed=%s)",
    async (claimed) => {
      vi.stubEnv("OPENAI_API_KEY", "test-key");
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
      const { fetchMutation, fetchQuery } = await import("convex/nextjs");
      const published = {
        ...currentTrendingAudioMetadata,
        status: "ready",
        storageId: "replacement",
        audioUrl: "https://cdn.example/replacement.mp3",
      };
      vi.mocked(fetchQuery)
        .mockResolvedValueOnce({
          ...published,
          storageId: "removed",
          audioUrl: "https://cdn.example/removed.mp3",
        })
        .mockResolvedValue(published);
      vi.mocked(fetchMutation)
        .mockResolvedValueOnce({ claimed })
        .mockResolvedValue({ updated: true });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url) =>
          url === published.audioUrl
            ? new Response(edgeMp3())
            : new Response(null, { status: 404 }),
        ),
      );
      await expect(
        syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
      ).resolves.toMatchObject({ status: "already_exists", brief: published });
      expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
        "https://cdn.example/removed.mp3",
        published.audioUrl,
      ]);
      expect(fetchMutation).toHaveBeenCalledTimes(claimed ? 2 : 1);
    },
  );

  it("refuses a forced artwork refresh if a published Aria frame is damaged at the original length", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValue({
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/png",
    });
    const original = await addMp3MetadataToBlob(
      new Blob([edgeMp3()], { type: "audio/mpeg" }),
      { title: "Published episode" },
    );
    const damaged = new Uint8Array(await original.arrayBuffer());
    damaged[damaged.length - 144] = 0;
    const episode = {
      _id: "brief-1",
      status: "ready",
      trendingDate: "2026-03-11",
      audioUrl: "https://cdn.example/published.mp3",
      storageId: "published-audio",
      byteLength: original.size,
      artworkVersion: 2,
      ...currentTrendingAudioMetadata,
    };
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockResolvedValue(episode);
    vi.mocked(fetchMutation).mockImplementation(async (...[ref]) => {
      switch (getFunctionName(ref)) {
        case "trending:claimTrendingBriefJob":
          return { claimed: true };
        case "trending:finalizeTrendingBriefJob":
          return { updated: true };
        default:
          throw new Error(`Unexpected write: ${getFunctionName(ref)}`);
      }
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(damaged)));

    await expect(
      syncDailyTrendingBrief({
        baseUrl: "https://curiogarden.org",
        regenArt: true,
        force: true,
      }),
    ).rejects.toThrow("Incomplete published recording");
    expect(
      vi.mocked(fetchMutation).mock.calls.map(([ref]) => getFunctionName(ref)),
    ).toEqual([
      "trending:claimTrendingBriefJob",
      "trending:finalizeTrendingBriefJob",
    ]);
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://example.convex.cloud");
    await expect(getDailyTrendingBriefState()).resolves.toMatchObject({
      status: "ready",
      brief: episode,
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    currentTrendingAudioMetadata,
    {
      ...currentTrendingContentMetadata,
      provider: "openai",
      ttsModel: "gpt-4o-mini-tts",
      voiceId: "marin",
      promptVersion: "curio-warm-narrator-v1",
      ttsNormVersion: "ttsNorm:3",
      ttsCacheKey:
        "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3:trending-script:ai-disclosure-v1",
    },
  ])("retags the original $voiceId speech without research, narration, or a new publication", async (identity) => {
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValue({
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/jpeg",
    });
    const sample = await readFile(
      "public/audio/curio-garden-listening-sample-edge-v1.mp3",
    );
    // Historical files can contain another tag between sections.
    const original =
      identity.provider === "edge"
        ? sample
        : Buffer.concat([sample, addMp3Metadata(edgeMp3(), { title: "End" })]);
    const episode = {
      _id: "brief-1",
      status: "ready",
      trendingDate: "2026-03-11",
      audioUrl: "https://cdn.example/old.mp3",
      storageId: "old-audio",
      byteLength: original.length,
      artworkVersion: 1,
      headline: "Original headline",
      ...identity,
      briefPromptVersion: "older-prose",
      updatedAt: 1_000,
      durationSeconds: 18,
      draftBrief: { headline: "A repair in progress" },
    };
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockResolvedValue(episode);
    const uploads = new Map<string, Blob>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === episode.audioUrl) {
          return new Response(original, {
            headers: { "Content-Type": "audio/mpeg" },
          });
        }
        if (
          String(input) === "https://upload.example/" &&
          init?.body instanceof Blob
        ) {
          uploads.set(init.body.type, init.body);
          return Response.json({
            storageId: init.body.type === "audio/mpeg" ? "retagged" : "artwork",
          });
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );
    vi.mocked(fetchMutation).mockImplementation(async (...call) => {
      const [ref, args] = call;
      switch (getFunctionName(ref)) {
        case "trending:claimTrendingBriefJob":
          return { claimed: true };
        case "trending:generateUploadUrl":
          return "https://upload.example/";
        case "podcast:refreshPublishedEpisodeArtwork": {
          const { attestation, ...payload } = args ?? {};
          expect(payload).toEqual({
            owner: expect.any(String),
            pipeline: "trending",
            date: "2026-03-11",
            sourceStorageId: "old-audio",
            sourceByteLength: original.length,
            storageId: "retagged",
            artworkStorageId: "artwork",
            artworkVersion: 2,
            byteLength: uploads.get("audio/mpeg")?.size,
          });
          await expect(
            verifyPublicAudioWriteAttestation({
              pipeline: "trending",
              operation: "refresh-artwork",
              args: payload,
              attestation,
            }),
          ).resolves.toBe(true);
          Object.assign(episode, {
            storageId: "retagged",
            artworkVersion: 2,
            byteLength: payload.byteLength,
          });
          return episode._id;
        }
        case "trending:finalizeTrendingBriefJob":
          return { updated: true };
        default:
          throw new Error(`Unexpected write: ${getFunctionName(ref)}`);
      }
    });
    await expect(
      syncDailyTrendingBrief({
        baseUrl: "https://curiogarden.org",
        regenArt: true,
      }),
    ).resolves.toMatchObject({
      status: "created",
      brief: {
        storageId: "retagged",
        updatedAt: 1_000,
        durationSeconds: 18,
        voiceId: identity.voiceId,
      },
      publication: { regeneratedArtwork: true },
    });
    const tagged = uploads.get("audio/mpeg");
    if (!tagged) throw new Error("Missing retagged audio");
    const bytes = new Uint8Array(await tagged.arrayBuffer());
    expect(stripAllId3Tags(bytes)).toEqual(
      stripAllId3Tags(new Uint8Array(original)),
    );
    expect(getTrendingOpenAIClient).not.toHaveBeenCalled();
  });

  it.each([
    ["failed", "valid"],
    ["failed", "truncated"],
    ["failed", "broken frame"],
    ["failed", "storage outage"],
    ["failed", "interrupted transfer"],
    ["failed", "interrupted identity transfer"],
    ["ready", "valid"],
    ["ready", "missing"],
    ["ready", "gone"],
    ["ready", "truncated"],
    ["ready", "broken frame"],
    ["ready", "storage outage"],
    ["ready", "interrupted transfer"],
  ])(
    "verifies %s Aria audio and only replaces proven damage (%s)",
    async (status, condition) => {
      vi.stubEnv("OPENAI_API_KEY", "openai-key");
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      const url = "https://cdn.example.com/edge.mp3";
      const recording = await addMp3MetadataToBlob(
        new Blob([edgeMp3()], { type: "audio/mpeg" }),
        { title: "Cached headline" },
      );
      const bytes = new Uint8Array(await recording.arrayBuffer());
      if (condition === "broken frame") bytes[bytes.length - 144] = 0;
      vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValue({
        data: Uint8Array.of(1, 2, 3),
        mimeType: "image/png",
      });
      const interruptedTransfer =
        condition === "interrupted transfer" ||
        condition === "interrupted identity transfer";
      const transient = condition === "storage outage" || interruptedTransfer;
      const corrupt = ["truncated", "broken frame", "missing", "gone"].includes(
        condition,
      );
      let reads = 0;
      const speech: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          if (input === url) {
            reads += 1;
            if (condition === "missing" || condition === "gone") {
              return new Response(null, {
                status: condition === "missing" ? 404 : 410,
              });
            }
            if (condition === "storage outage" && reads === 1) {
              return new Response(null, { status: 503 });
            }
            const interrupted = interruptedTransfer && reads === 1;
            const file = condition === "truncated" ? bytes.slice(0, -1) : bytes;
            return new Response(interrupted ? file.slice(0, -1) : file, {
              headers: {
                "Content-Type": "audio/mpeg",
                "Content-Length": String(file.length),
                ...(condition === "interrupted identity transfer"
                  ? { "Content-Encoding": "Identity" }
                  : {}),
              },
            });
          }
          if (input === "https://curiogarden.org/api/tts") {
            speech.push(JSON.parse(String(init?.body)).text);
            return edgeSpeechResponse();
          }
          if (
            input === "https://upload.example/" &&
            init?.body instanceof Blob
          ) {
            return Response.json({
              storageId:
                init.body.type === "audio/mpeg" ? "fresh-audio" : "fresh-cover",
            });
          }
          throw new Error("Unexpected request");
        }),
      );
      let persisted: Record<string, unknown> & {
        status: string;
        audioUrl: string | null;
      } = {
        _id: "brief-1",
        trendingDate: "2026-03-11",
        status,
        headline: "Cached headline",
        summary: "Cached summary",
        podcastDescription: "Cached description",
        spokenSummary: "Cached spoken summary",
        keyPoints: ["One", "Two", "Three"],
        articleTitles: ["Example Trend"],
        sources: [{ title: "Example", url: "https://example.com" }],
        storageId: "edge-storage",
        artworkStorageId: "artwork-storage",
        durationSeconds: 42,
        byteLength: recording.size,
        ...currentTrendingAudioMetadata,
        audioUrl: url,
        artworkUrl: "https://cdn.example.com/cover.png",
        updatedAt: 1_700_000_000_000,
      };
      const { fetchMutation, fetchQuery } = await import("convex/nextjs");
      vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
      vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
        const [reference, args] = callArgs;
        const functionName = getFunctionName(reference);
        if (functionName === "trending:claimTrendingBriefJob") {
          return { claimed: true } as never;
        }
        if (functionName === "trending:generateUploadUrl") {
          return "https://upload.example/" as never;
        }
        if (functionName === "trending:saveTrendingBrief") {
          const saved = args as { status: string; storageId?: string };
          if (status === "ready" && saved.status !== "ready") {
            throw new Error("Repairs must leave the published episode live");
          }
          persisted = {
            ...saved,
            audioUrl: saved.storageId ? url : null,
            updatedAt: status === "ready" ? persisted.updatedAt : Date.now(),
          };
          return "brief-1" as never;
        }
        if (functionName === "trending:finalizeTrendingBriefJob") {
          return { updated: true } as never;
        }
        throw new Error(`Unexpected mutation: ${functionName}`);
      });

      const run = () =>
        syncDailyTrendingBrief({
          baseUrl: "https://curiogarden.org",
          force: condition === "broken frame",
        });
      if (transient) {
        if (status === "ready") {
          await expect(run()).rejects.toThrow();
        } else {
          await expect(run()).rejects.toThrow("validating_stored_audio");
        }
        expect(persisted).toMatchObject({
          status,
          spokenSummary: "Cached spoken summary",
          storageId: "edge-storage",
        });
        expect(speech).toHaveLength(0);
      }
      const reusePublication = status === "ready" && !corrupt;
      await expect(run()).resolves.toMatchObject({
        status: reusePublication ? "already_exists" : "created",
        publication: { repairedExisting: status === "ready" && corrupt },
        brief: {
          storageId: corrupt ? "fresh-audio" : "edge-storage",
          artworkStorageId: corrupt ? "fresh-cover" : "artwork-storage",
          ...(status === "ready" ? { updatedAt: 1_700_000_000_000 } : {}),
        },
      });
      if (reusePublication) expect(fetchMutation).not.toHaveBeenCalled();
      expect(getTrendingOpenAIClient).not.toHaveBeenCalled();
      expect(reads).toBe(transient ? 2 : 1);
      expect(speech).toEqual(
        corrupt ? [expect.stringContaining("Cached spoken summary")] : [],
      );
      if (condition !== "valid" || reusePublication) return;

      const operationByFunction = {
        "trending:claimTrendingBriefJob": "claim-job",
        "trending:saveTrendingBrief": "save-record",
        "trending:finalizeTrendingBriefJob": "finalize-job",
      } as const;
      const validity = await Promise.all(
        vi
          .mocked(fetchMutation)
          .mock.calls.map(async ([reference, callArgs]) => {
            const functionName = getFunctionName(
              reference,
            ) as keyof typeof operationByFunction;
            const { attestation, ...writeArgs } = (callArgs ?? {}) as Record<
              string,
              unknown
            > & { attestation?: never };
            return await verifyPublicAudioWriteAttestation({
              pipeline: "trending",
              operation: operationByFunction[functionName],
              args: writeArgs,
              attestation,
              secret: "server-secret",
            });
          }),
      );
      expect(validity).toEqual([true, true, true, true]);
    },
  );

  it("signs every Aria request and both uploads before publishing the qualified episode", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValueOnce({
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/png",
    });
    let persisted: Record<string, unknown> & {
      status: string;
      audioUrl: string | null;
    } = {
      _id: "brief-1",
      trendingDate: "2026-03-11",
      status: "failed",
      headline: "Cached headline",
      summary: "Cached summary",
      podcastDescription: "Cached description",
      spokenSummary: "Cached spoken summary with enough words for narration.",
      keyPoints: ["One", "Two", "Three"],
      articleTitles: ["Example Trend"],
      sources: [{ title: "Example", url: "https://example.com" }],
      ...currentTrendingContentMetadata,
      audioUrl: null,
      updatedAt: Date.now(),
    };
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    let uploadUrlCount = 0;
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, args] = callArgs;
      const functionName = getFunctionName(reference);
      if (functionName === "trending:claimTrendingBriefJob") {
        return { claimed: true } as never;
      }
      if (functionName === "trending:generateUploadUrl") {
        uploadUrlCount += 1;
        return `https://upload.example/${uploadUrlCount}` as never;
      }
      if (functionName === "trending:saveTrendingBrief") {
        persisted = {
          ...persisted,
          ...((args ?? {}) as object),
          audioUrl:
            (args as { status?: string }).status === "ready"
              ? "https://cdn.example.com/edge.mp3"
              : persisted.audioUrl,
          updatedAt: Date.now(),
        };
        return "brief-1" as never;
      }
      if (functionName === "trending:finalizeTrendingBriefJob") {
        return { updated: true } as never;
      }
      throw new Error(`Unexpected mutation: ${functionName}`);
    });
    const ttsSources: Array<string | null> = [];
    const speechRequests: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://curiogarden.org/api/tts") {
          const headers = new Headers(init?.headers);
          ttsSources.push(headers.get(TTS_AI_COST_SOURCE_HEADER));
          speechRequests.push(
            await readTtsRequest(new Request(url, init), "/api/tts"),
          );
          expect(headers.has("X-Curio-TTS-Quota-Bypass")).toBe(false);
          return edgeSpeechResponse();
        }
        if (url.startsWith("https://upload.example/")) {
          return Response.json({
            storageId: url.endsWith("/1") ? "audio-storage" : "artwork-storage",
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).resolves.toMatchObject({ status: "created" });
    expect(ttsSources).toEqual(["trending_podcast"]);
    expect(speechRequests).toEqual([
      {
        body: {
          text: "Curio Garden used OpenAI to write this briefing from Wikimedia pageviews and linked reporting. The voice is synthetic, and the briefing may contain errors. Cached spoken summary with enough words for narration.",
          provider: "edge",
          voiceId: "en-US-AriaNeural",
          expectedTtsCacheKey:
            "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
        },
      },
    ]);

    const readySaveArgs = vi
      .mocked(fetchMutation)
      .mock.calls.find(
        ([reference, args]) =>
          getFunctionName(reference) === "trending:saveTrendingBrief" &&
          (args as { status?: string }).status === "ready",
      )?.[1] as Record<string, unknown> | undefined;
    expect(readySaveArgs).toMatchObject({
      provider: "edge",
      voiceId: "en-US-AriaNeural",
      ttsCacheKey:
        "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3:trending-script:ai-disclosure-v2",
      ledgerAssetKey: expect.any(String),
      ledgerGeneratedAt: expect.any(Number),
    });

    const operationByFunction = {
      "trending:claimTrendingBriefJob": "claim-job",
      "trending:saveTrendingBrief": "save-record",
      "trending:generateUploadUrl": "generate-upload-url",
      "trending:finalizeTrendingBriefJob": "finalize-job",
    } as const;
    const validity = await Promise.all(
      vi.mocked(fetchMutation).mock.calls.map(async ([reference, callArgs]) => {
        const functionName = getFunctionName(
          reference,
        ) as keyof typeof operationByFunction;
        const { attestation, ...writeArgs } = (callArgs ?? {}) as Record<
          string,
          unknown
        > & { attestation?: never };
        return await verifyPublicAudioWriteAttestation({
          pipeline: "trending",
          operation: operationByFunction[functionName],
          args: writeArgs,
          attestation,
          secret: "server-secret",
        });
      }),
    );
    expect(validity).toEqual([true, true, true, true, true, true]);
  });

  it("persists research after a failed word-band repair and reuses it on retry", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockRejectedValue(
      new Error("artwork unavailable"),
    );

    const research = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_text: "Trigger: supported. Uncertainty: labelled.",
      output: [
        {
          type: "web_search_call",
          action: { sources: [{ url: "https://news.example.com/story" }] },
        },
      ],
      usage: null,
    }));
    let writingAttempt = 0;
    const writing = vi.fn(async () => {
      writingAttempt += 1;
      return {
        model: "gpt-6-luna",
        output_parsed: {
          headline: "Researched headline",
          summary: "Researched summary.",
          podcastDescription: "Researched description.",
          spokenSummary: Array.from(
            { length: writingAttempt <= 2 ? 120 : 320 },
            (_, index) => `word${index + 1}`,
          ).join(" "),
          keyPoints: ["One", "Two", "Three"],
        },
        usage: null,
      };
    });
    vi.mocked(getTrendingOpenAIClient).mockReturnValue({
      responses: { create: research, parse: writing },
    } satisfies TrendingOpenAIClient);

    type PersistedBrief = Record<string, unknown> & {
      status: string;
      audioUrl: string | null;
      draftResearch?: Record<string, unknown>;
    };
    let persisted: PersistedBrief | null = null;
    const researchDraftSaves: Array<Record<string, unknown>> = [];
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, rawArgs] = callArgs;
      const functionName = getFunctionName(reference);
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (functionName === "trending:claimTrendingBriefJob") {
        return { claimed: true } as never;
      }
      if (functionName === "trending:saveTrendingBriefResearchDraft") {
        researchDraftSaves.push(args);
        persisted = {
          ...(persisted ?? {}),
          draftResearch: args.draftResearch as Record<string, unknown>,
        } as PersistedBrief;
        return "brief-1" as never;
      }
      if (functionName === "trending:saveTrendingBrief") {
        persisted = {
          ...(persisted ?? {}),
          ...args,
          _id: "brief-1",
          audioUrl: null,
          updatedAt: Date.now(),
        } as PersistedBrief;
        return "brief-1" as never;
      }
      if (functionName === "trending:finalizeTrendingBriefJob") {
        return { updated: true } as never;
      }
      throw new Error(`Unexpected mutation: ${functionName}`);
    });

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).rejects.toThrow("outside 300-420 words after one repair");

    expect(researchDraftSaves).toHaveLength(1);
    expect(research).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-6-luna",
        reasoning: { effort: "high" },
        max_output_tokens: 12_000,
      }),
      expect.anything(),
    );
    for (const attempt of [1, 2]) {
      expect(writing).toHaveBeenNthCalledWith(
        attempt,
        expect.objectContaining({
          model: "gpt-6-luna",
          reasoning: { effort: "high" },
          max_output_tokens: 12_000,
        }),
        expect.anything(),
      );
    }
    expect(persisted).toMatchObject({
      status: "failed",
      draftResearch: {
        text: "Topic 1: Example Trend\nTrigger: supported. Uncertainty: labelled.",
        model: "gpt-6-luna",
        briefPromptVersion: "trending-brief-deep-research-v1",
        articleTitles: ["Example Trend"],
      },
    });

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).rejects.toThrow("artwork unavailable");

    expect(getTrendingOpenAIClient).toHaveBeenCalledTimes(2);
    expect(research).toHaveBeenCalledOnce();
    expect(writing).toHaveBeenCalledTimes(3);
    expect(renderTrendingPodcastArtworkPng).toHaveBeenCalledOnce();
  });

  it("narrates new prose instead of reusing orphaned audio and keeps the prose for retry", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValue({
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/png",
    });

    const research = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_text: [
        "Trigger: A supported recent event.",
        "Timeline: The event happened this week.",
        "Background: Relevant context.",
        "Confidence: High.",
        "Uncertainty: None material.",
      ].join("\n"),
      output: [
        {
          type: "web_search_call",
          action: {
            sources: [{ url: "https://news.example.com/trending" }],
          },
        },
      ],
      usage: null,
    }));
    const spokenSummary = Array.from(
      { length: 320 },
      (_, index) => `word${index + 1}`,
    ).join(" ");
    const writing = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_parsed: {
        headline: "Freshly researched headline",
        summary: "Freshly researched summary.",
        podcastDescription: "Freshly researched description.",
        spokenSummary,
        keyPoints: ["One", "Two", "Three"],
      },
      usage: null,
    }));
    const openAiClient = {
      responses: { create: research, parse: writing },
    } satisfies TrendingOpenAIClient;
    vi.mocked(getTrendingOpenAIClient).mockReturnValue(openAiClient);

    type PersistedBrief = Record<string, unknown> & {
      status: string;
      audioUrl: string | null;
    };
    let persisted: PersistedBrief = {
      ...currentTrendingAudioMetadata,
      status: "failed",
      audioUrl: "https://cdn.example.com/orphaned.mp3",
      storageId: "orphaned-audio",
      artworkStorageId: "orphaned-artwork",
      durationSeconds: 90,
      byteLength: 2048,
    };
    const saveCalls: Array<Record<string, unknown>> = [];
    let uploadUrlCount = 0;
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, rawArgs] = callArgs;
      const functionName = getFunctionName(reference);
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (functionName === "trending:claimTrendingBriefJob") {
        return { claimed: true } as never;
      }
      if (functionName === "trending:generateUploadUrl") {
        uploadUrlCount += 1;
        return `https://upload.example/${uploadUrlCount}` as never;
      }
      if (functionName === "trending:saveTrendingBrief") {
        saveCalls.push(args);
        persisted = {
          ...args,
          status: String(args.status),
          _id: "brief-1",
          audioUrl:
            args.status === "ready" && args.storageId
              ? "https://cdn.example.com/trending.mp3"
              : null,
          updatedAt: Date.now(),
        };
        return "brief-1" as never;
      }
      if (functionName === "trending:finalizeTrendingBriefJob") {
        return { updated: true } as never;
      }
      throw new Error(`Unexpected mutation: ${functionName}`);
    });

    let ttsAttempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://curiogarden.org/api/tts") {
          ttsAttempt += 1;
          if (ttsAttempt === 1) {
            return Response.json(
              { error: "speech unavailable" },
              { status: 503 },
            );
          }
          return edgeSpeechResponse();
        }
        if (url.startsWith("https://upload.example/")) {
          return Response.json({
            storageId: url.endsWith("/1") ? "audio-storage" : "artwork-storage",
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).rejects.toThrow("speech unavailable");

    expect(persisted).toMatchObject({
      status: "failed",
      headline: "Freshly researched headline",
      spokenSummary,
      model: "gpt-6-luna",
      briefPromptVersion: "trending-brief-deep-research-v1",
    });
    expect(getTrendingOpenAIClient).toHaveBeenCalledOnce();
    expect(research).toHaveBeenCalledOnce();
    expect(writing).toHaveBeenCalledOnce();
    expect(
      saveCalls.some(
        (args) =>
          args.status === "failed" &&
          args.headline === "Freshly researched headline",
      ),
    ).toBe(true);

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).resolves.toMatchObject({ status: "created" });

    expect(ttsAttempt).toBe(2);
    expect(getTrendingOpenAIClient).toHaveBeenCalledOnce();
    expect(research).toHaveBeenCalledOnce();
    expect(writing).toHaveBeenCalledOnce();
    expect(persisted).toMatchObject({
      status: "ready",
      headline: "Freshly researched headline",
      spokenSummary,
    });
  });

  it("keeps an older voice live until a replacement draft survives a failed narration and retry", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValue({
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/png",
    });

    const research = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_text: [
        "Trigger: A supported recent event.",
        "Timeline: The event happened this week.",
        "Background: Relevant context.",
        "Confidence: High.",
        "Uncertainty: None material.",
      ].join("\n"),
      output: [
        {
          type: "web_search_call",
          action: {
            sources: [{ url: "https://news.example.com/replacement" }],
          },
        },
      ],
      usage: null,
    }));
    const spokenSummary = Array.from(
      { length: 320 },
      (_, index) => `word${index + 1}`,
    ).join(" ");
    const writing = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_parsed: {
        headline: "Replacement headline",
        summary: "Replacement summary.",
        podcastDescription: "Replacement description.",
        spokenSummary,
        keyPoints: ["One", "Two", "Three"],
      },
      usage: null,
    }));
    vi.mocked(getTrendingOpenAIClient).mockReturnValue({
      responses: { create: research, parse: writing },
    } satisfies TrendingOpenAIClient);

    type PersistedBrief = Record<string, unknown> & {
      status: string;
      audioUrl: string | null;
      draftBrief?: Record<string, unknown>;
    };
    let persisted: PersistedBrief = {
      _id: "brief-1",
      trendingDate: "2026-03-11",
      status: "ready",
      headline: "Published headline",
      summary: "Published summary.",
      podcastDescription: "Published description.",
      spokenSummary: "Published spoken summary.",
      keyPoints: ["Published one", "Published two", "Published three"],
      sources: [{ title: "Old news", url: "https://old.example/story" }],
      storageId: "published-audio",
      artworkStorageId: "published-artwork",
      artworkVersion: 2,
      durationSeconds: 60,
      byteLength: 2_048,
      audioUrl: "https://cdn.example.com/published.mp3",
      ...currentTrendingAudioMetadata,
      ttsCacheKey: "historical-key",
      briefPromptVersion: "trending-brief-control-v0",
      updatedAt: Date.now(),
    };
    const mutationCalls: Array<{
      functionName: string;
      args: Record<string, unknown>;
    }> = [];
    let uploadUrlCount = 0;
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, rawArgs] = callArgs;
      const functionName = getFunctionName(reference);
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      mutationCalls.push({ functionName, args });
      if (functionName === "trending:claimTrendingBriefJob") {
        return { claimed: true } as never;
      }
      if (functionName === "trending:saveTrendingBriefDraft") {
        persisted = {
          ...persisted,
          draftBrief: args.draftBrief as Record<string, unknown>,
        };
        return "brief-1" as never;
      }
      if (functionName === "trending:generateUploadUrl") {
        uploadUrlCount += 1;
        return `https://upload.example/${uploadUrlCount}` as never;
      }
      if (functionName === "trending:saveTrendingBrief") {
        if (args.status !== "ready") {
          throw new Error(
            "The published record must remain ready during retry",
          );
        }
        persisted = {
          ...persisted,
          ...args,
          draftBrief: undefined,
          audioUrl: "https://cdn.example.com/replacement.mp3",
        };
        return "brief-1" as never;
      }
      if (functionName === "trending:finalizeTrendingBriefJob") {
        return { updated: true } as never;
      }
      throw new Error(`Unexpected mutation: ${functionName}`);
    });

    let ttsAttempt = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://curiogarden.org/api/tts") {
          ttsAttempt += 1;
          if (ttsAttempt === 1) {
            return Response.json(
              { error: "speech unavailable" },
              { status: 503 },
            );
          }
          return edgeSpeechResponse();
        }
        if (url.startsWith("https://upload.example/")) {
          return Response.json({
            storageId: url.endsWith("/1")
              ? "replacement-audio"
              : "replacement-artwork",
          });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).rejects.toThrow("speech unavailable");

    expect(persisted).toMatchObject({
      status: "ready",
      headline: "Published headline",
      storageId: "published-audio",
      artworkStorageId: "published-artwork",
      ttsCacheKey: "historical-key",
      audioUrl: "https://cdn.example.com/published.mp3",
      draftBrief: {
        headline: "Replacement headline",
        spokenSummary,
        model: "gpt-6-luna",
        briefPromptVersion: "trending-brief-deep-research-v1",
      },
    });
    expect(research).toHaveBeenCalledOnce();
    expect(writing).toHaveBeenCalledOnce();
    const draftSave = mutationCalls.find(
      ({ functionName }) => functionName === "trending:saveTrendingBriefDraft",
    );
    expect(draftSave?.args).toMatchObject({
      trendingDate: "2026-03-11",
      owner: expect.any(String),
      draftBrief: expect.objectContaining({
        headline: "Replacement headline",
        briefPromptVersion: "trending-brief-deep-research-v1",
      }),
      attestation: expect.any(Object),
    });
    if (!draftSave) throw new Error("Expected a replacement draft save");
    const { attestation: draftAttestation, ...draftWriteArgs } = draftSave.args;
    await expect(
      verifyPublicAudioWriteAttestation({
        pipeline: "trending",
        operation: "save-record",
        args: draftWriteArgs,
        attestation: draftAttestation as never,
        secret: "server-secret",
      }),
    ).resolves.toBe(true);

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).resolves.toMatchObject({
      status: "created",
      publication: { repairedExisting: true },
    });

    expect(ttsAttempt).toBe(2);
    expect(getTrendingOpenAIClient).toHaveBeenCalledOnce();
    expect(research).toHaveBeenCalledOnce();
    expect(writing).toHaveBeenCalledOnce();
    expect(persisted).toMatchObject({
      status: "ready",
      headline: "Replacement headline",
      spokenSummary,
      storageId: "replacement-audio",
      audioUrl: "https://cdn.example.com/replacement.mp3",
    });
    expect(persisted.draftBrief).toBeUndefined();
    const owners = mutationCalls
      .filter(
        ({ functionName }) => functionName === "trending:claimTrendingBriefJob",
      )
      .map(({ args }) => args.owner);
    expect(owners).toHaveLength(2);
    expect(owners[0]).not.toBe(owners[1]);
    expect(draftSave.args.owner).toBe(owners[0]);
    expect(
      mutationCalls.find(
        ({ functionName }) => functionName === "trending:saveTrendingBrief",
      )?.args.owner,
    ).toBe(owners[1]);
  });

  it("attests failed brief persistence after generation errors", async () => {
    vi.stubEnv("OPENAI_API_KEY", "openai-key");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(renderTrendingPodcastArtworkPng).mockResolvedValueOnce({
      data: Uint8Array.of(1, 2, 3),
      mimeType: "image/png",
    });
    const existing = {
      _id: "brief-1",
      trendingDate: "2026-03-11",
      status: "failed",
      headline: "Cached headline",
      summary: "Cached summary",
      podcastDescription: "Cached description",
      spokenSummary: "Cached spoken summary with enough narration words.",
      keyPoints: ["One", "Two", "Three"],
      articleTitles: ["Example Trend"],
      sources: [{ title: "Example", url: "https://example.com" }],
      audioUrl: null,
      updatedAt: Date.now(),
    };
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockResolvedValue(existing as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const functionName = getFunctionName(callArgs[0]);
      if (functionName === "trending:claimTrendingBriefJob") {
        return { claimed: true } as never;
      }
      if (functionName === "trending:saveTrendingBrief") {
        return "brief-1" as never;
      }
      if (functionName === "trending:finalizeTrendingBriefJob") {
        return { updated: true } as never;
      }
      throw new Error(`Unexpected mutation: ${functionName}`);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: "speech unavailable" }, { status: 503 }),
      ),
    );

    await expect(
      syncDailyTrendingBrief({ baseUrl: "https://curiogarden.org" }),
    ).rejects.toThrow("speech unavailable");

    const operationByFunction = {
      "trending:claimTrendingBriefJob": "claim-job",
      "trending:saveTrendingBrief": "save-record",
      "trending:finalizeTrendingBriefJob": "finalize-job",
    } as const;
    const validity = await Promise.all(
      vi.mocked(fetchMutation).mock.calls.map(async ([reference, callArgs]) => {
        const functionName = getFunctionName(
          reference,
        ) as keyof typeof operationByFunction;
        const { attestation, ...writeArgs } = (callArgs ?? {}) as Record<
          string,
          unknown
        > & { attestation?: never };
        return await verifyPublicAudioWriteAttestation({
          pipeline: "trending",
          operation: operationByFunction[functionName],
          args: writeArgs,
          attestation,
          secret: "server-secret",
        });
      }),
    );
    expect(validity).toEqual([true, true, true, true]);
  });
});

describe("getDailyTrendingBriefState", () => {
  it("plays an older recording even when new brief generation is unavailable", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://example.convex.cloud");
    vi.stubEnv("OPENAI_API_KEY", "");
    const published = {
      _id: "brief-1",
      trendingDate: "2026-03-11",
      status: "ready",
      audioUrl: "https://cdn.example.com/brief.mp3",
      provider: "openai",
      voiceId: "marin",
      ttsCacheKey: "historical-key",
      briefPromptVersion: "earlier-writing-prompt",
      updatedAt: Date.UTC(2026, 2, 12, 4, 45),
    };
    const { fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockResolvedValueOnce(published);

    await expect(getDailyTrendingBriefState()).resolves.toMatchObject({
      enabled: true,
      status: "ready",
      brief: published,
    });
  });

  it("returns disabled without querying Convex in local mode without a Convex URL", async () => {
    process.env.OPENAI_API_KEY = "openai-key";
    process.env.NEXT_PUBLIC_LOCAL_MODE = "true";
    process.env.NEXT_PUBLIC_CONVEX_URL = "";

    await expect(getDailyTrendingBriefState()).resolves.toMatchObject({
      enabled: false,
      status: "disabled",
      trendingDate: "2026-03-11",
      articleTitles: ["Example Trend"],
      brief: null,
    });

    const { fetchQuery } = await import("convex/nextjs");
    expect(fetchQuery).not.toHaveBeenCalled();
  });
});

describe("hasCurrentTrendingArtworkVersion", () => {
  it("detects the current artwork version", () => {
    expect(
      hasCurrentTrendingArtworkVersion({
        artworkVersion: 2,
      } as Parameters<typeof hasCurrentTrendingArtworkVersion>[0]),
    ).toBe(true);

    expect(
      hasCurrentTrendingArtworkVersion({
        artworkVersion: 1,
      } as Parameters<typeof hasCurrentTrendingArtworkVersion>[0]),
    ).toBe(false);
  });
});

describe("direct OpenAI trending generation", () => {
  it("adds the spoken disclosure exactly once without changing the final sentence", () => {
    const intro =
      "Curio Garden used OpenAI to write this briefing from Wikimedia pageviews and linked reporting. The voice is synthetic, and the briefing may contain errors.";
    const prose = "Here is today's briefing. That is the last sentence.";

    expect(getTrendingAudioScript(prose)).toBe(`${intro} ${prose}`);
    expect(getTrendingAudioScript(`${intro} ${prose}`)).toBe(`${intro} ${prose}`);
  });

  it("uses Responses web search, Structured Outputs, and cited source metadata", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const record = vi.fn<(attempt: AiCostProviderAttempt) => Promise<void>>(
      async () => undefined,
    );
    const providerFetch = createInstrumentedOpenAiFetch({
      fetch: vi.fn(async () =>
        Response.json({
          model: "gpt-6-luna",
          service_tier: "auto",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      ),
      record,
    });
    const create = vi.fn(async (request: unknown) => {
      void request;
      await providerFetch("https://api.openai.com/v1/responses");
      return {
        model: "gpt-6-luna",
        output_text: "The topic followed a recent announcement.",
        output: [
          {
            type: "web_search_call",
            status: "completed",
            action: {
              type: "search",
              sources: [
                { type: "url", url: "https://www.reuters.com/example" },
                { type: "url", url: "https://www.bbc.com/example" },
              ],
            },
          },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                annotations: [
                  {
                    type: "url_citation",
                    title: "Reuters report",
                    url: "https://www.reuters.com/example",
                  },
                ],
              },
            ],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      };
    });
    const parse = vi.fn(async () => {
      await providerFetch("https://api.openai.com/v1/responses");
      return {
        model: "gpt-6-luna",
        output_parsed: {
          headline: "  A headline  ",
          summary: "A sourced summary.",
          podcastDescription: "A compact description.",
          spokenSummary: Array.from({ length: 320 }, (_, index) => `word${index + 1}`).join(" "),
          keyPoints: ["One", "Two", "Three"],
        },
        usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 },
      };
    });
    const client = {
      responses: { create, parse },
    } satisfies TrendingOpenAIClient;

    const brief = await generateTrendingBriefContent({
      client,
      model: "gpt-6-luna",
      trendingDate: "2026-07-13",
      articles: [
        {
          title: "Example Topic",
          extract: "An example extract.",
          views: 12_345,
        },
      ],
    });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-6-luna",
        tools: [{ type: "web_search", search_context_size: "high" }],
        tool_choice: "required",
        include: ["web_search_call.action.sources"],
        store: false,
      }),
      expect.objectContaining({
        maxRetries: 0,
        signal: expect.any(AbortSignal),
        timeout: TRENDING_BRIEF_OPENAI_REQUEST_TIMEOUT_MS,
      }),
    );
    expect(parse).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-6-luna",
        text: expect.objectContaining({ format: expect.any(Object) }),
        store: false,
      }),
      expect.objectContaining({
        maxRetries: 0,
        signal: expect.any(AbortSignal),
        timeout: TRENDING_BRIEF_OPENAI_REQUEST_TIMEOUT_MS,
      }),
    );
    expect(brief).toMatchObject({
      headline: "A headline",
      sources: [
        {
          title: "Reuters report",
          url: "https://www.reuters.com/example",
        },
        { title: "bbc.com", url: "https://www.bbc.com/example" },
      ],
    });
    await vi.waitFor(() => expect(record).toHaveBeenCalledTimes(5));
    expect(
      record.mock.calls
        .map(([attempt]) => attempt)
        .filter(
          ({ state, lifecycleVersion }) =>
            state === "succeeded" && lifecycleVersion === 1,
        )
        .map(({ operation }) => operation),
    ).toEqual(["trending_brief_research", "trending_brief_writing"]);
    expect(
      record.mock.calls
        .map(([attempt]) => attempt)
        .find(
          ({ operation, lifecycleVersion }) =>
            operation === "trending_brief_research" && lifecycleVersion === 2,
        ),
    ).toMatchObject({
      operation: "trending_brief_research",
      lifecycleVersion: 2,
      state: "succeeded",
      webSearchCalls: 1,
    });
  });

  it("uses high reasoning throughout per-topic research and writing", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    let researchIndex = 0;
    const create = vi.fn(async (request: unknown) => {
      void request;
      researchIndex += 1;
      return {
        model: "gpt-6-luna",
        output_text: [
          `Topic ${researchIndex}`,
          "Trigger: A supported recent event.",
          "Timeline: The event happened this week.",
          "Background: Relevant historical context.",
          "Confidence: High.",
          "Uncertainty: None material.",
        ].join("\n"),
        output: [
          {
            type: "web_search_call",
            action: {
              sources: [
                {
                  type: "url",
                  url: `https://news.example.com/topic-${researchIndex}`,
                },
              ],
            },
          },
        ],
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 },
      };
    });
    const parse = vi.fn(async (request: unknown) => {
      void request;
      return {
        model: "gpt-6-luna",
        output_parsed: {
          headline: "Three stories in context",
          summary: "A supported summary.",
          podcastDescription: "Three Wikipedia trends, explained.",
          spokenSummary: Array.from(
            { length: 320 },
            (_, index) => `word${index + 1}`,
          ).join(" "),
          keyPoints: ["One", "Two", "Three"],
        },
        usage: { input_tokens: 300, output_tokens: 400, total_tokens: 700 },
      };
    });
    const client = {
      responses: { create, parse },
    } satisfies TrendingOpenAIClient;

    const brief = await generateTrendingBriefContent({
      client,
      model: "gpt-6-luna",
      trendingDate: "2026-08-24",
      articles: [
        { title: "Topic One", extract: "First.", views: 3_000 },
        { title: "Topic Two", extract: "Second.", views: 2_000 },
        { title: "Topic Three", extract: "Third.", views: 1_000 },
      ],
    });

    expect(create).toHaveBeenCalledTimes(3);
    for (const [request] of create.mock.calls) {
      expect(request).toEqual(
        expect.objectContaining({
          tools: [{ type: "web_search", search_context_size: "high" }],
          tool_choice: "required",
          reasoning: { effort: "high" },
          max_output_tokens: 12_000,
        }),
      );
      expect(request).not.toHaveProperty("max_tool_calls");
    }
    expect(parse).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.objectContaining({ verbosity: "medium" }),
        input: expect.stringContaining("Confidence: High"),
        reasoning: { effort: "high" },
        max_output_tokens: 12_000,
      }),
      expect.objectContaining({
        maxRetries: 0,
        signal: expect.any(AbortSignal),
        timeout: TRENDING_BRIEF_OPENAI_REQUEST_TIMEOUT_MS,
      }),
    );
    expect(brief.sources).toHaveLength(3);
  });

  it("stops dequeuing after a deep-research worker fails and aborts its peers", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const receivedSignals: AbortSignal[] = [];
    const create = vi.fn(
      async (_request: unknown, options?: { signal?: AbortSignal }) => {
        const signal = options?.signal;
        if (signal) receivedSignals.push(signal);
        if (create.mock.calls.length === 1) {
          throw new Error("first topic research failed");
        }

        return await new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => {
            reject(signal.reason);
          });
          setTimeout(() => reject(new Error("late worker failure")), 20);
        });
      },
    );
    const client = {
      responses: { create, parse: vi.fn() },
    } satisfies TrendingOpenAIClient;

    await expect(
      generateTrendingBriefContent({
        client,
        model: "gpt-6-luna",
        trendingDate: "2026-08-24",
        articles: Array.from({ length: 6 }, (_, index) => ({
          title: `Topic ${index + 1}`,
          extract: "Context.",
          views: 1_000 - index,
        })),
      }),
    ).rejects.toThrow("first topic research failed");

    expect(create).toHaveBeenCalledTimes(4);
    expect(receivedSignals).toHaveLength(4);
    expect(new Set(receivedSignals)).toHaveProperty("size", 1);
    expect(receivedSignals.every((signal) => signal.aborted)).toBe(true);
  });

  it("aborts the entire brief workflow at its injected deadline", async () => {
    vi.useFakeTimers();
    const receivedSignals: AbortSignal[] = [];
    const create = vi.fn(
      async (_request: unknown, options?: { signal?: AbortSignal }) =>
        await new Promise<never>((_, reject) => {
          const signal = options?.signal;
          if (signal) receivedSignals.push(signal);
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    const parse = vi.fn();
    const client = {
      responses: { create, parse },
    } satisfies TrendingOpenAIClient;
    const generation = generateTrendingBriefContent({
      client,
      model: "gpt-6-luna",
      deadlineMs: 25,
      trendingDate: "2026-08-24",
      articles: Array.from({ length: 4 }, (_, index) => ({
        title: `Topic ${index + 1}`,
        extract: "Context.",
        views: 1_000 - index,
      })),
    });
    const deadlineExpectation = expect(generation).rejects.toThrow(
      "Trending brief generation exceeded its 25ms deadline",
    );

    await vi.advanceTimersByTimeAsync(25);

    await deadlineExpectation;
    expect(create).toHaveBeenCalledTimes(4);
    expect(receivedSignals).toHaveLength(4);
    expect(receivedSignals.every((signal) => signal.aborted)).toBe(true);
    expect(parse).not.toHaveBeenCalled();
  });

  it("repairs an out-of-band depth script once using the same research", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const create = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_text: "Trigger: A supported event. Uncertainty: none material.",
      output: [
        {
          type: "web_search_call",
          action: {
            sources: [{ url: "https://news.example.com/story" }],
          },
        },
      ],
      usage: null,
    }));
    let writingAttempt = 0;
    const parse = vi.fn(async (request: unknown) => {
      void request;
      writingAttempt += 1;
      return {
        model: "gpt-6-luna",
        output_parsed: {
          headline: "A headline",
          summary: "A supported summary.",
          podcastDescription: "A compact description.",
          spokenSummary: Array.from(
            { length: writingAttempt === 1 ? 120 : 320 },
            (_, index) => `word${index + 1}`,
          ).join(" "),
          keyPoints: ["One", "Two", "Three"],
        },
        usage: null,
      };
    });
    const cacheResearch = vi.fn(async () => {
      throw new Error("cache temporarily unavailable");
    });
    const client = {
      responses: { create, parse },
    } satisfies TrendingOpenAIClient;

    const brief = await generateTrendingBriefContent({
      client,
      model: "gpt-6-luna",
      trendingDate: "2026-08-24",
      articles: [{ title: "Topic", extract: "Context.", views: 1_000 }],
      onWordBandRepairRequired: cacheResearch,
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(parse.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        input: expect.stringContaining(
          "Trigger: A supported event. Uncertainty: none material.",
        ),
        text: expect.objectContaining({ verbosity: "medium" }),
      }),
    );
    expect(brief.spokenSummary.split(/\s+/)).toHaveLength(320);
    expect(cacheResearch).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("continuing with the repair"),
      expect.any(Error),
    );
    expect(parse.mock.calls[0]?.[0]).toMatchObject({
      metadata: { stage: "writing" },
    });
    expect(parse.mock.calls[1]?.[0]).toMatchObject({
      metadata: { stage: "writing-repair" },
    });
  });

  it("reuses captured research after a single repair still misses the word band", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const create = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_text: "Trigger: supported. Uncertainty: labelled.",
      output: [
        {
          type: "web_search_call",
          action: { sources: [{ url: "https://news.example.com/story" }] },
        },
      ],
      usage: null,
    }));
    let writingAttempt = 0;
    const parse = vi.fn(async () => {
      writingAttempt += 1;
      return {
        model: "gpt-6-luna",
        output_parsed: {
          headline: "Headline",
          summary: "Summary",
          podcastDescription: "Description",
          spokenSummary: Array.from(
            { length: writingAttempt <= 2 ? 120 : 320 },
            (_, index) => `word${index + 1}`,
          ).join(" "),
          keyPoints: ["One", "Two", "Three"],
        },
        usage: null,
      };
    });
    const client = {
      responses: { create, parse },
    } satisfies TrendingOpenAIClient;

    let capturedResearch:
      | { text: string; sources: Array<{ title: string; url: string }> }
      | undefined;
    await expect(
      generateTrendingBriefContent({
        client,
        model: "gpt-6-luna",
        trendingDate: "2026-08-24",
        articles: [{ title: "Topic", extract: "Context.", views: 1_000 }],
        onWordBandRepairRequired: (research) => {
          capturedResearch = research;
        },
      }),
    ).rejects.toThrow("outside 300-420 words after one repair");
    expect(parse).toHaveBeenCalledTimes(2);
    expect(capturedResearch).toEqual({
      text: "Topic 1: Topic\nTrigger: supported. Uncertainty: labelled.",
      sources: [
        { title: "news.example.com", url: "https://news.example.com/story" },
      ],
    });

    const retry = await generateTrendingBriefContent({
      client,
      model: "gpt-6-luna",
      trendingDate: "2026-08-24",
      articles: [{ title: "Topic", extract: "Context.", views: 1_000 }],
      research: capturedResearch,
    });

    expect(retry.spokenSummary.split(/\s+/u)).toHaveLength(320);
    expect(create).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(3);
  });

  it("rejects normalized output that loses required non-empty key points", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const create = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_text: "A researched explanation.",
      output: [
        {
          type: "web_search_call",
          action: {
            sources: [{ type: "url", url: "https://www.reuters.com/example" }],
          },
        },
      ],
      usage: null,
    }));
    const parse = vi.fn(async () => ({
      model: "gpt-6-luna",
      output_parsed: {
        headline: "Headline",
        summary: "Summary",
        podcastDescription: "Description",
        spokenSummary: "Spoken summary",
        keyPoints: ["One", "   ", "Three"],
      },
      usage: null,
    }));
    const client = {
      responses: { create, parse },
    } satisfies TrendingOpenAIClient;

    await expect(
      generateTrendingBriefContent({
        client,
        model: "gpt-6-luna",
        trendingDate: "2026-07-13",
        articles: [
          { title: "Example", extract: "Example extract", views: 1_000 },
        ],
      }),
    ).rejects.toThrow();
  });

  it("extracts titled citations before consulted URLs and rejects unsafe URLs", () => {
    expect(
      extractTrendingBriefSources([
        {
          type: "web_search_call",
          action: {
            sources: [
              { url: "https://example.com/story" },
              { url: "javascript:alert(1)" },
            ],
          },
        },
        {
          type: "message",
          content: [
            {
              annotations: [
                {
                  type: "url_citation",
                  title: "Example story",
                  url: "https://example.com/story",
                },
              ],
            },
          ],
        },
      ]),
    ).toEqual([{ title: "Example story", url: "https://example.com/story" }]);
  });

  it("enables Trending from OPENAI_API_KEY rather than AI Gateway", () => {
    delete process.env.OPENAI_API_KEY;
    process.env.AI_GATEWAY_API_KEY = "legacy-key";
    expect(isTrendingBriefEnabled()).toBe(false);

    process.env.OPENAI_API_KEY = "openai-key";
    expect(isTrendingBriefEnabled()).toBe(true);
  });

  it("pins GPT-6 Luna even when a retired model override remains configured", () => {
    delete process.env.TRENDING_BRIEF_MODEL;
    expect(getTrendingBriefModel()).toBe("gpt-6-luna");

    process.env.TRENDING_BRIEF_MODEL = "openai/retired-text-model";
    expect(getTrendingBriefModel()).toBe("gpt-6-luna");

    process.env.TRENDING_BRIEF_MODEL = "retired-text-model";
    expect(getTrendingBriefModel()).toBe("gpt-6-luna");
  });

  it("preserves the production prompt identity for cached episodes", () => {
    expect(getTrendingBriefPromptVersion()).toBe(
      "trending-brief-deep-research-v1",
    );
  });
});
