import { edgeMp3 } from "@/test-utils/edge-tts-audio";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { buildArticleNarrationTracks } from "@/lib/section-narration";
import {
  buildTtsMetadataHeaders,
} from "@/lib/tts-profile";
import { ariaMetadata } from "@/test-utils/tts-metadata";
import { createAudioCacheLedgerAssetKey } from "@/lib/audio-cache-ledger";

const auth = vi.hoisted(() => vi.fn());
const fetchQuery = vi.hoisted(() => vi.fn());
const fetchMutation = vi.hoisted(() => vi.fn());
const generateTtsAudioWithMetadata = vi.hoisted(() => vi.fn());
const fetchArticleByTitle = vi.hoisted(() => vi.fn());
const pendingAfterTasks = vi.hoisted(() => [] as Promise<unknown>[]);
const after = vi.hoisted(() =>
  vi.fn((task: () => unknown) => {
    pendingAfterTasks.push(Promise.resolve().then(task));
  }),
);

vi.mock("@clerk/nextjs/server", () => ({ auth }));
vi.mock("convex/nextjs", () => ({ fetchQuery, fetchMutation }));
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    mutation = fetchMutation;
  },
}));
vi.mock("@/lib/tts-client", () => ({ generateTtsAudioWithMetadata }));
vi.mock("@/convex/lib/wikipedia", () => ({
  fetchArticleByTitle,
  slugToTitle: (slug: string) => slug.replace(/_/g, " "),
}));
vi.mock("next/server", async () => {
  const actual =
    await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, after };
});

const article = {
  _id: "article-1",
  title: "The Silmarillion",
  slug: "The_Silmarillion",
  summary: "A history of the elder days of Middle-earth.",
  sections: [],
};
const summary = buildArticleNarrationTracks(article)[0];
const edgeMetadata = ariaMetadata;
const brokenLedgerAssetKey = "00000000-0000-4000-8000-000000000001";

const request = (
  provider?: "edge" | "openai",
  sourceHash = summary.sourceHash,
  sectionKey = summary.sectionKey,
) =>
  new NextRequest("https://preview.example/api/article/audio/section", {
    method: "POST",
    headers: {
      cookie: "__session=session-cookie",
      "x-forwarded-for": "203.0.113.5",
    },
    body: JSON.stringify({
      slug: article.slug,
      sectionKey,
      sourceHash,
      provider,
    }),
  });

describe("POST /api/article/audio/section", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    pendingAfterTasks.length = 0;
    fetchQuery.mockReset();
    fetchMutation.mockReset();
    generateTtsAudioWithMetadata.mockReset();
    fetchArticleByTitle.mockReset();
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://test.convex.cloud");
    vi.stubEnv("AUDIO_GENERATION_BASE_URL", "https://trusted.example");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    auth.mockResolvedValue({ userId: null, getToken: vi.fn() });
    fetchQuery.mockResolvedValueOnce(article);
    fetchMutation.mockImplementation(async (functionReference) => {
      switch (getFunctionName(functionReference)) {
        case "rateLimits:consumeRouteQuota":
          return { allowed: true };
        case "audio:getAllSectionAudioForServer":
          return { urls: {}, durations: {}, metadata: {} };
        case "audio:recordSectionAudioCacheReadResult":
        case "audio:recordSectionAudioCacheWriteFailure":
          return { created: true, disposition: "inserted" };
        case "audio:generateUploadUrl":
          return "https://upload.example/audio";
        case "audio:saveSectionAudioRecord":
          return "audio-record-1";
        default:
          throw new Error(
            `Unexpected mutation: ${getFunctionName(functionReference)}`,
          );
      }
    });
    generateTtsAudioWithMetadata.mockResolvedValue({
      blob: new Blob([edgeMp3()], { type: "audio/mpeg" }),
      metadata: edgeMetadata,
    });
    fetchArticleByTitle.mockResolvedValue({
      title: article.title,
      summary: article.summary,
      sections: article.sections,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "https://upload.example/audio") {
          return Response.json({ storageId: "storage-1" });
        }
        throw new Error(`Unexpected fetch: ${String(input)}`);
      }),
    );
  });

  it("discards a cancelled generation before scheduling a cache upload", async () => {
    const controller = new AbortController();
    const req = new NextRequest(request(), { signal: controller.signal });
    generateTtsAudioWithMetadata.mockImplementationOnce(async () => {
      controller.abort();
      return {
        blob: new Blob([edgeMp3()], { type: "audio/mpeg" }),
        metadata: edgeMetadata,
      };
    });
    const { POST } = await import("./route");
    const response = await POST(req);
    await Promise.all(pendingAfterTasks);
    expect(response.status).toBe(499);
    expect(generateTtsAudioWithMetadata.mock.calls[0][1].signal).toBe(
      req.signal,
    );
    expect(
      fetchMutation.mock.calls.map(([fn]) => getFunctionName(fn)),
    ).not.toContain("audio:generateUploadUrl");
  });

  it("generates and persists canonical Aria audio without voice or auth selection", async () => {
    vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-GuyNeural");
    const { POST } = await import("./route");
    const response = await POST(request());
    await Promise.all(pendingAfterTasks);

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Curio-TTS-Provider")).toBe("edge");
    expect(response.headers.get("X-Curio-TTS-Audio-Bytes")).toBe("288");
    expect(response.headers.has("X-Curio-TTS-Fallback-Reason")).toBe(false);
    expect(auth).not.toHaveBeenCalled();
    expect(generateTtsAudioWithMetadata).toHaveBeenCalledWith(
      { text: summary.text },
      {
        apiBaseUrl: "https://trusted.example",
        signal: expect.any(AbortSignal),
        signRequest: expect.any(Function),
      },
    );
    expect(fetchMutation).toHaveBeenCalledTimes(5);
    expect(fetchMutation.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        articleId: article._id,
        ttsCacheKey: edgeMetadata.ttsCacheKey,
        attestation: expect.any(Object),
      }),
    );
    const saveCall = fetchMutation.mock.calls.find(
      ([functionReference]) =>
        getFunctionName(functionReference) === "audio:saveSectionAudioRecord",
    );
    expect(saveCall?.[1]).toEqual(
      expect.objectContaining({
        articleId: article._id,
        sectionKey: summary.sectionKey,
        sourceHash: summary.sourceHash,
        storageId: "storage-1",
        provider: "edge",
        byteLength: 288,
        ledgerAssetKey: expect.any(String),
        ledgerSource: "interactive_article",
        attestation: expect.any(Object),
      }),
    );
  });

  it("persists generated audio when ledger identity creation fails", async () => {
    vi.stubEnv("LOCAL_MODE", "true");
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "true");
    fetchQuery.mockReset();
    fetchArticleByTitle.mockResolvedValue(article);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const audioRequest = request();
    const { POST } = await import("./route");
    vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
      if (
        (new Error().stack ?? "").includes("createAudioCacheLedgerAssetKey")
      ) {
        throw new Error("random source unavailable");
      }
      return "00000000-0000-4000-8000-000000000002";
    });

    const response = await POST(audioRequest);
    await Promise.all(pendingAfterTasks);

    expect(response.status).toBe(200);
    const saveCall = fetchMutation.mock.calls.find(
      ([functionReference]) =>
        getFunctionName(functionReference) === "audio:saveSectionAudioRecord",
    );
    expect(saveCall?.[1]).toEqual(
      expect.objectContaining({
        articleId: article._id,
        storageId: "storage-1",
        byteLength: 288,
        attestation: expect.any(Object),
      }),
    );
    expect(saveCall?.[1]).not.toHaveProperty("ledgerAssetKey");
    expect(saveCall?.[1]).not.toHaveProperty("ledgerSource");
    expect(
      fetchMutation.mock.calls.some(
        ([functionReference]) =>
          getFunctionName(functionReference) ===
          "audio:recordSectionAudioCacheWriteFailure",
      ),
    ).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "[ai-cost-ledger] Audio cache identity was not created.",
    );
  });

  it("keeps cache persistence uninstrumented while the ledger is off", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "off");

    const { POST } = await import("./route");
    const createId = vi.fn(() => "00000000-0000-4000-8000-000000000003");
    expect(
      createAudioCacheLedgerAssetKey({ mode: "off", createId }),
    ).toBeUndefined();
    expect(createId).not.toHaveBeenCalled();
    const response = await POST(request());
    await Promise.all(pendingAfterTasks);

    expect(response.status).toBe(200);
    const saveCall = fetchMutation.mock.calls.find(
      ([functionReference]) =>
        getFunctionName(functionReference) === "audio:saveSectionAudioRecord",
    );
    expect(saveCall?.[1]).toEqual(
      expect.objectContaining({
        articleId: article._id,
        storageId: "storage-1",
        byteLength: 288,
        attestation: expect.any(Object),
      }),
    );
    expect(saveCall?.[1]).not.toHaveProperty("ledgerAssetKey");
    expect(saveCall?.[1]).not.toHaveProperty("expectedExistingLedgerAssetKey");
    expect(saveCall?.[1]).not.toHaveProperty("ledgerSource");
  });

  it("uses the same public clip after sign-in without forwarding authentication", async () => {
    auth.mockResolvedValue({ userId: "user-1", getToken: vi.fn() });
    fetchMutation.mockResolvedValueOnce({
      urls: { summary: "https://storage.example/shared.mp3" },
      metadata: { summary: edgeMetadata },
    });
    vi.mocked(fetch).mockResolvedValueOnce(new Response(edgeMp3()));
    const { POST } = await import("./route");
    const response = await POST(request());
    await Promise.all(pendingAfterTasks);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Curio-TTS-Voice")).toBe("en-US-AriaNeural");
    expect(auth).not.toHaveBeenCalled();
    expect(fetchMutation.mock.calls[0][2]).toBeUndefined();
    expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
  });

  it.each(["missing", "wrong voice", "damaged"])(
    "asks an old guest tab to refresh without charging or generating on a %s Aria clip",
    async (fault) => {
      if (fault !== "missing") {
        fetchMutation.mockResolvedValueOnce({
          urls: { summary: "https://storage.example/summary.mp3" },
          metadata: {
            summary:
              fault === "wrong voice"
                ? { ...edgeMetadata, voiceId: "marin" }
                : edgeMetadata,
          },
        });
        vi.mocked(fetch).mockResolvedValueOnce(
          new Response(new Uint8Array(288)),
        );
      }
      const { POST } = await import("./route");
      const response = await POST(request("edge"));
      await Promise.all(pendingAfterTasks);
      expect(response.status).toBe(409);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: "Refresh the page to load new audio.",
      });
      const operations = fetchMutation.mock.calls.map(([fn]) =>
        getFunctionName(fn),
      );
      expect(operations).not.toContain("rateLimits:consumeRouteQuota");
      expect(operations).not.toContain("audio:generateUploadUrl");
      expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    },
  );

  it.each([
    { provider: "openai" },
    { provider: "edge", voiceId: "marin" },
    { expectedTtsCacheKey: "tts:openai:obsolete" },
  ])(
    "returns one refresh instruction before doing work for stale tabs (%j)",
    async (stale) => {
      const { POST } = await import("./route");
      const response = await POST(
        new NextRequest(request(), {
          body: JSON.stringify({
            slug: article.slug,
            sectionKey: summary.sectionKey,
            sourceHash: summary.sourceHash,
            ...stale,
          }),
        }),
      );
      expect(response.status).toBe(409);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: "The narrator changed. Refresh the page to listen.",
      });
      expect(fetchQuery).not.toHaveBeenCalled();
      expect(fetchMutation).not.toHaveBeenCalled();
      expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    },
  );

  describe.each(["sourceHash", "sectionKey"] as const)(
    "%s validation",
    (field) => {
      it.each([
        ["missing", undefined],
        ["empty", ""],
        ["whitespace-only", " \t "],
        ["non-string", 42],
        ["null", null],
        ["overlong", "x".repeat(501)],
      ])(
        "rejects a %s value before doing server work",
        async (_label, value) => {
          const malformedRequest = new NextRequest(
            "https://preview.example/api/article/audio/section",
            {
              method: "POST",
              body: JSON.stringify({
                slug: article.slug,
                sectionKey: summary.sectionKey,
                sourceHash: summary.sourceHash,
                provider: "edge",
                [field]: value,
              }),
            },
          );
          const { POST } = await import("./route");

          const response = await POST(malformedRequest);

          expect(response.status).toBe(400);
          expect(response.headers.get("Cache-Control")).toBe("no-store");
          await expect(response.json()).resolves.toEqual({
            error: "A valid article audio request is required.",
          });
          expect(auth).not.toHaveBeenCalled();
          expect(fetchQuery).not.toHaveBeenCalled();
          expect(fetchArticleByTitle).not.toHaveBeenCalled();
          expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
          expect(fetchMutation).not.toHaveBeenCalled();
          expect(fetch).not.toHaveBeenCalled();
          expect(after).not.toHaveBeenCalled();
        },
      );
    },
  );

  it("does not expose unexpected server error details", async () => {
    fetchQuery.mockReset();
    fetchQuery.mockRejectedValue(new Error("private.session.jwt"));
    const errorLog = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const { POST } = await import("./route");
    const response = await POST(request("edge"));

    expect(response.status).toBe(500);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Article audio generation failed.",
    });
    expect(errorLog).toHaveBeenCalledWith(
      "[/api/article/audio/section] request failed",
    );
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(
      "private.session.jwt",
    );
  });

  it("serves an exact cached variant to an old guest tab without charging or regenerating", async () => {
    fetchMutation.mockReset();
    fetchMutation.mockImplementation(async (functionReference) => {
      switch (getFunctionName(functionReference)) {
        case "rateLimits:consumeRouteQuota":
          return { allowed: true };
        case "audio:getAllSectionAudioForServer":
          return {
            urls: { summary: "https://storage.example/summary.mp3" },
            durations: { summary: 12 },
            metadata: { summary: edgeMetadata },
          };
        case "audio:recordSectionAudioCacheReadResult":
          return { created: true, disposition: "inserted" };
        default:
          throw new Error(
            `Unexpected mutation: ${getFunctionName(functionReference)}`,
          );
      }
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("https://storage.example/summary.mp3");
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return new Response(edgeMp3(), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }),
    );

    const { POST } = await import("./route");
    const response = await POST(request("edge"));
    await Promise.all(pendingAfterTasks);

    expect(new Uint8Array(await response.arrayBuffer())).toEqual(edgeMp3());
    expect(response.headers.get("X-Curio-TTS-Audio-Bytes")).toBe("288");
    for (const [name, value] of Object.entries(
      buildTtsMetadataHeaders(edgeMetadata),
    )) {
      expect(response.headers.get(name)).toBe(value);
    }
    expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    expect(fetchMutation).toHaveBeenCalledTimes(2);
    expect(fetchMutation.mock.calls[0][1]).toHaveProperty("attestation");
    expect(after).toHaveBeenCalledOnce();
    const cacheResultCall = fetchMutation.mock.calls.find(
      ([functionReference]) =>
        getFunctionName(functionReference) ===
        "audio:recordSectionAudioCacheReadResult",
    );
    expect(cacheResultCall?.[1]).toEqual({
      source: "interactive_article",
      provider: "edge",
      hit: true,
      byteLength: 288,
      durationSeconds: 12,
      attestation: expect.any(Object),
    });
  });

  it("estimates reused seconds when a legacy cache entry has no duration", async () => {
    fetchMutation.mockReset();
    fetchMutation.mockImplementation(async (functionReference) => {
      switch (getFunctionName(functionReference)) {
        case "rateLimits:consumeRouteQuota":
          return { allowed: true };
        case "audio:getAllSectionAudioForServer":
          return {
            urls: { summary: "https://storage.example/legacy-summary.mp3" },
            durations: {},
            metadata: { summary: edgeMetadata },
          };
        case "audio:recordSectionAudioCacheReadResult":
          return { created: true, disposition: "inserted" };
        default:
          throw new Error(
            `Unexpected mutation: ${getFunctionName(functionReference)}`,
          );
      }
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(edgeMp3(), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }),
    );

    const { POST } = await import("./route");
    const response = await POST(request("edge"));
    await Promise.all(pendingAfterTasks);

    expect(response.status).toBe(200);
    const cacheResultCall = fetchMutation.mock.calls.find(
      ([functionReference]) =>
        getFunctionName(functionReference) ===
        "audio:recordSectionAudioCacheReadResult",
    );
    expect(cacheResultCall?.[1]).toEqual({
      source: "interactive_article",
      provider: "edge",
      hit: true,
      byteLength: 288,
      durationSeconds: 3,
      attestation: expect.any(Object),
    });
  });

  it.each(["missing", "invalid MP3", "frame-aligned short file"])(
    "regenerates only unusable cached speech (%s)",
    async (fault) => {
      fetchMutation.mockReset();
      fetchMutation.mockImplementation(async (functionReference) => {
        switch (getFunctionName(functionReference)) {
          case "rateLimits:consumeRouteQuota":
            return { allowed: true };
          case "audio:getAllSectionAudioForServer":
            return {
              urls: { summary: "https://storage.example/broken.mp3" },
              durations: { summary: 12 },
              metadata: { summary: edgeMetadata },
              ledgerAssetKeys: { summary: brokenLedgerAssetKey },
              storageIds: { summary: "old" },
              byteLengths: { summary: 576 },
            };
          case "audio:recordSectionAudioCacheReadResult":
            return { created: true, disposition: "inserted" };
          case "audio:generateUploadUrl":
            return "https://upload.example/audio";
          case "audio:saveSectionAudioRecord":
            return "audio-record-1";
          default:
            throw new Error(
              `Unexpected mutation: ${getFunctionName(functionReference)}`,
            );
        }
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input) === "https://storage.example/broken.mp3") {
            if (fault === "invalid MP3")
              return new Response(new Uint8Array(288));
            if (fault === "missing") return new Response(null, { status: 404 });
            return new Response(edgeMp3(), {
              headers: { "Content-Length": "288" },
            });
          }
          if (String(input) === "https://upload.example/audio") {
            return Response.json({ storageId: "storage-1" });
          }
          throw new Error(`Unexpected fetch: ${String(input)}`);
        }),
      );

      const { POST } = await import("./route");
      const response = await POST(request());
      await Promise.all(pendingAfterTasks);

      expect(response.status).toBe(200);
      expect(generateTtsAudioWithMetadata).toHaveBeenCalledOnce();
      const cacheResultCall = fetchMutation.mock.calls.find(
        ([functionReference]) =>
          getFunctionName(functionReference) ===
          "audio:recordSectionAudioCacheReadResult",
      );
      expect(cacheResultCall?.[1]).toEqual({
        source: "interactive_article",
        provider: "edge",
        hit: false,
        byteLength: 0,
        durationSeconds: 0,
        attestation: expect.any(Object),
      });
      const saveCall = fetchMutation.mock.calls.find(
        ([functionReference]) =>
          getFunctionName(functionReference) === "audio:saveSectionAudioRecord",
      );
      expect(saveCall?.[1]).toEqual(
        expect.objectContaining({
          expectedExistingLedgerAssetKey: brokenLedgerAssetKey,
          expectedExistingStorageId: "old",
          ledgerAssetKey: expect.any(String),
        }),
      );
    },
  );

  it.each([
    "lookup",
    "timeout",
    "transport length",
    "partial",
    "late close",
    "outage",
  ])(
    "does not charge for or replace a recording when storage cannot be verified (%s)",
    async (fault) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      if (fault === "lookup")
        fetchMutation.mockRejectedValueOnce(new Error("private details"));
      else
        fetchMutation.mockResolvedValueOnce({
          urls: { summary: "https://storage.example/slow.mp3" },
          metadata: { summary: edgeMetadata },
        });
      vi.mocked(fetch).mockImplementationOnce(async (_input, init) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        if (fault === "timeout")
          throw new DOMException("Timed out", "TimeoutError");
        if (fault === "transport length")
          return new Response(edgeMp3(), {
            headers: { "Content-Length": "576" },
          });
        if (fault === "partial")
          return new Response(edgeMp3(), { status: 206 });
        if (fault === "late close")
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(edgeMp3());
              },
              pull(controller) {
                controller.error(new Error("late error"));
              },
            }),
          );
        return new Response(null, { status: 503 });
      });
      const { POST } = await import("./route");
      const response = await POST(request());
      await Promise.all(pendingAfterTasks);
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: "Saved audio is temporarily unavailable. Please try again.",
      });
      expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
      expect(fetchMutation).toHaveBeenCalledOnce();
      expect(after).not.toHaveBeenCalled();
    },
  );

  it("rejects stale client narration before generation or cache writes", async () => {
    const { POST } = await import("./route");
    const response = await POST(request("edge", "stale-source"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Article narration changed; refresh and try again.",
    });
    expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    expect(fetchMutation).not.toHaveBeenCalled();
  });

  it("rejects an unknown section before generation or cache writes", async () => {
    const { POST } = await import("./route");
    const response = await POST(
      request("edge", summary.sourceHash, "section-999"),
    );

    expect(response.status).toBe(409);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Article narration changed; refresh and try again.",
    });
    expect(fetchQuery).toHaveBeenCalledOnce();
    expect(getFunctionName(fetchQuery.mock.calls[0][0])).toBe(
      "articles:getBySlug",
    );
    expect(fetchQuery.mock.calls[0][1]).toEqual({ slug: article.slug });
    expect(generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    expect(fetchMutation).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });

  it("keeps successful playback independent from best-effort cache failure", async () => {
    fetchMutation.mockReset();
    fetchMutation.mockImplementation(async (reference) => {
      if (getFunctionName(reference) === "rateLimits:consumeRouteQuota") {
        return { allowed: true };
      }
      if (getFunctionName(reference) === "audio:getAllSectionAudioForServer") {
        return { urls: {}, metadata: {} };
      }
      throw new Error("Cache unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { POST } = await import("./route");
    const response = await POST(request());
    await Promise.all(pendingAfterTasks);

    expect(response.status).toBe(200);
    expect(await response.blob()).toHaveProperty("size", 288);
    expect(warn).toHaveBeenCalledWith(
      "[article-audio-cache] Failed to persist canonical section audio.",
    );
  });

  it("records a paid-generation cache upload failure without changing playback", async () => {
    fetchMutation.mockReset();
    fetchMutation.mockImplementation(async (functionReference) => {
      switch (getFunctionName(functionReference)) {
        case "rateLimits:consumeRouteQuota":
          return { allowed: true };
        case "audio:getAllSectionAudioForServer":
          return { urls: {}, durations: {}, metadata: {} };
        case "audio:recordSectionAudioCacheReadResult":
        case "audio:recordSectionAudioCacheWriteFailure":
          return { created: true, disposition: "inserted" };
        case "audio:generateUploadUrl":
          return "https://upload.example/audio";
        default:
          throw new Error(
            `Unexpected mutation: ${getFunctionName(functionReference)}`,
          );
      }
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 })),
    );
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const { POST } = await import("./route");
    const response = await POST(request());
    await Promise.all(pendingAfterTasks);

    expect(response.status).toBe(200);
    expect(await response.blob()).toHaveProperty("size", 288);
    const failureCall = fetchMutation.mock.calls.find(
      ([functionReference]) =>
        getFunctionName(functionReference) ===
        "audio:recordSectionAudioCacheWriteFailure",
    );
    expect(failureCall?.[1]).toEqual({
      ledgerAssetKey: expect.any(String),
      source: "interactive_article",
      provider: "edge",
      attestation: expect.any(Object),
    });
  });

  it("keeps local Edge playback independent from Convex", async () => {
    vi.stubEnv("LOCAL_MODE", "true");
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "true");
    fetchQuery.mockReset();

    const { POST } = await import("./route");
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Curio-TTS-Provider")).toBe("edge");
    expect(response.headers.get("X-Curio-TTS-Audio-Bytes")).toBe("288");
    expect(fetchArticleByTitle).toHaveBeenCalledWith("The Silmarillion");
    expect(fetchQuery).not.toHaveBeenCalled();
    expect(auth).not.toHaveBeenCalled();
    expect(after).not.toHaveBeenCalled();
  });
});
