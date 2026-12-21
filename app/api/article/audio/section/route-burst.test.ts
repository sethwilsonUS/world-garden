import { resolve } from "node:path";
import { getFunctionName } from "convex/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { consumeRouteQuota } from "@/convex/rateLimits";
import { invokeRegistered } from "@/convex/testing/registeredFunctions";
import { buildArticleNarrationTracks } from "@/lib/section-narration";
import { getTtsMetadata, getTtsProfile } from "@/lib/tts-profile";
import { edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import { POST } from "./route";

const fetchMutation = vi.hoisted(() => vi.fn());
const fetchQuery = vi.hoisted(() => vi.fn());
vi.mock("convex/nextjs", () => ({ fetchQuery, fetchMutation }));
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    mutation = fetchMutation;
  },
}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: null }),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));

const article = {
  _id: "article-1",
  slug: "Eriador",
  title: "Eriador",
  summary: "The road goes ever on and on. ".repeat(160),
};
const { sectionKey, sourceHash } = buildArticleNarrationTracks(article)[0];
const metadata = getTtsMetadata(getTtsProfile("edge"));
const request = (ip = "203.0.113.4") =>
  new NextRequest("https://public.example/api/article/audio/section", {
    method: "POST",
    headers: { "x-forwarded-for": ip },
    body: JSON.stringify({
      slug: article.slug,
      sectionKey,
      sourceHash,
      provider: "edge",
    }),
  });

// Run the real attested mutation against a fresh in-memory routeQuotas table.
const quotaDatabase = () => {
  type Row = { key: string; count: number; expiresAt: number };
  const rows = new Map<string, Row>();
  return {
    query: () => ({
      withIndex: (
        _index: string,
        byKey: (query: {
          eq: (field: string, key: string) => string;
        }) => string,
      ) => {
        const key = byKey({ eq: (_field, value) => value });
        return {
          first: () => (rows.has(key) ? { ...rows.get(key), _id: key } : null),
        };
      },
    }),
    insert: (_table: string, row: Row) => rows.set(row.key, row),
    patch: (key: string, row: Partial<Row>) =>
      rows.set(key, { ...rows.get(key)!, ...row }),
  };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("LOCAL_MODE", "false");
  vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://test.convex.cloud");
  vi.stubEnv("AUDIO_GENERATION_BASE_URL", "https://speech.example");
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "test-only");
  vi.stubEnv("AI_COST_LEDGER_MODE", "off");
  const db = quotaDatabase();
  fetchQuery.mockResolvedValue(article);
  fetchMutation.mockImplementation(async (reference, args) => {
    switch (getFunctionName(reference)) {
      case "rateLimits:consumeRouteQuota":
        return invokeRegistered(consumeRouteQuota, { db }, args);
      case "audio:getAllSectionAudioForServer":
        return { urls: {}, metadata: {} };
      default:
        throw new Error("Unexpected mutation");
    }
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => edgeSpeechResponse()),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("admits 120 uncached multi-chunk sections per IP, keeps cached playback free, and resets after ten minutes", async () => {
  const start = Date.now();
  for (let i = 1; i <= 120; i++) {
    const response = await POST(request());
    expect(response.status, `section ${i}`).toBe(200);
  }
  expect(fetch).toHaveBeenCalledTimes(240);
  vi.setSystemTime(start + 542_100);
  const limited = await POST(request());
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("58");
  expect(await limited.json()).toMatchObject({
    error: expect.stringContaining("58 seconds"),
  });
  expect(fetch).toHaveBeenCalledTimes(240);

  fetchMutation.mockResolvedValueOnce({
    urls: { summary: "https://storage.example/summary.mp3" },
    metadata: { summary: metadata },
  });
  expect((await POST(request())).status).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(241);
  expect((await POST(request("203.0.113.5"))).status).toBe(200);
  vi.setSystemTime(start + 600_000);
  expect((await POST(request())).status).toBe(200);
});

it("gives the reader a one-minute retry without exposing a counter failure or generating speech", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  fetchMutation
    .mockResolvedValueOnce({ urls: {}, metadata: {} })
    .mockRejectedValueOnce(new Error("private counter payload"));
  const unavailable = await POST(request());
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("Retry-After")).toBe("60");
  expect(unavailable.headers.get("Cache-Control")).toBe("no-store");
  expect(await unavailable.json()).toEqual({
    error:
      "New section audio is temporarily unavailable. Try again in 60 seconds.",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(error.mock.calls.flat().map(String)).not.toContainEqual(
    expect.stringContaining("private counter payload"),
  );
});

it("does not serve a different voice at capacity even when a cached URL is present", async () => {
  fetchMutation
    .mockResolvedValueOnce({
      urls: { summary: "https://storage.example/not-aria.mp3" },
      metadata: { summary: { ...metadata, voiceId: "marin" } },
    })
    .mockResolvedValueOnce({
      allowed: false,
      remaining: 0,
      resetAt: Date.now() + 100,
    });
  const limited = await POST(request());
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("1");
  expect(await limited.json()).toMatchObject({
    error: expect.stringContaining("1 second."),
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("signs each canonical chunk for the configured destination without forwarding reader credentials", async () => {
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("VERCEL_URL", "garden-preview.vercel.app");
  vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "preview-pass");
  vi.stubEnv("EDGE_TTS_PYTHON_PATH", resolve("test-utils/fake-edge-tts.mjs"));
  vi.spyOn(console, "info").mockImplementation(() => {});
  const { POST: raw } = await import("@/app/api/tts/route");
  const { POST: edge } = await import("@/app/api/tts/edge/route");
  const target = "https://garden-preview.vercel.app/api/tts";
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = String(input);
    const req = new NextRequest(url, {
      method: init?.method,
      body: init?.body,
      headers: init?.headers,
      signal: init?.signal ?? undefined,
    });
    if (url === target) return raw(req);
    if (url === target + "/edge") return edge(req);
    throw new Error("Unexpected speech destination");
  });
  const inbound = request();
  inbound.headers.set("cookie", "session=private");
  inbound.headers.set("authorization", "Bearer private");
  const response = await POST(inbound);
  expect(response.status).toBe(200);
  expect((await response.blob()).size).toBe(576);
  const calls = vi.mocked(fetch).mock.calls;
  expect(calls).toHaveLength(4);
  const signatures = new Set();
  for (const [url, init] of calls) {
    expect([target, target + "/edge"]).toContain(String(url));
    const headers = new Headers(init?.headers);
    const proof = headers.get("X-Curio-TTS-Request");
    expect(proof).toBeTruthy();
    expect(proof).not.toContain("test-only");
    expect(proof).not.toContain("road goes");
    signatures.add(proof);
    expect(headers.get("X-Curio-AI-Cost-Source")).toBe("interactive_article");
    expect(headers.has("cookie")).toBe(false);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.get("x-vercel-protection-bypass")).toBe("preview-pass");
    expect(init?.redirect).toBe("error");
  }
  expect(signatures.size).toBe(4);
  expect(response.headers.has("X-Curio-TTS-Request")).toBe(false);
  expect(response.headers.has("x-vercel-protection-bypass")).toBe(false);
});

it.each([null, { allowed: "true" }, { allowed: false, resetAt: null }])(
  "treats an invalid counter response as an outage",
  async (invalid) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMutation
      .mockResolvedValueOnce({ urls: {}, metadata: {} })
      .mockResolvedValueOnce(invalid);
    const unavailable = await POST(request());
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("Retry-After")).toBe("60");
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("ends a stalled counter check before the listener's request times out", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  let entered = false;
  fetchMutation
    .mockResolvedValueOnce({ urls: {}, metadata: {} })
    .mockImplementationOnce(() => {
      entered = true;
      return new Promise(() => {});
    });
  const pending = POST(request());
  await vi.waitFor(() => expect(entered).toBe(true));
  await vi.advanceTimersByTimeAsync(5_000);
  const response = await Promise.race([pending, Promise.resolve(null)]);
  expect(response?.status).toBe(503);
  expect(response?.headers.get("Retry-After")).toBe("60");
  expect(fetch).not.toHaveBeenCalled();
});
