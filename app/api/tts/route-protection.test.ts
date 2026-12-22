import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getTrustedTtsGenerationHeaders,
  getTrustedTtsGenerationOptions,
} from "@/lib/audio-server-headers";
import { TTS_AI_COST_SOURCES } from "@/lib/tts-source-attestation";
import { generateTtsAudioWithMetadata } from "@/lib/tts-client";
import { signTtsRequest } from "@/lib/tts-request-attestation";
import fixture from "@/test-utils/edge-request.json";
import { POST as raw } from "./route";
import type { AiCostProviderAttempt } from "@/lib/ai-cost-ledger-contract";
const edge = async (request: NextRequest) =>
  (await import("./edge/route")).POST(request);

// Signed-in and guest requests without an explicit profile must both
// work with a configured text key, even if every quota check would pass.
const auth = vi.hoisted(() => vi.fn());
vi.mock("@clerk/nextjs/server", () => ({ auth }));
vi.mock("convex/nextjs", () => ({
  fetchMutation: async () => ({
    allowed: true,
    remaining: 119,
    resetAt: Date.now() + 60000,
  }),
}));
vi.mock("@vercel/analytics/server", () => ({ track: vi.fn() }));

const baseUrl = "https://speech.example";
const text = "Read this private draft about Elanor.";
const body = JSON.stringify({ text, provider: "edge" });
const fetchMock = vi.fn<typeof fetch>();
const speechAttempts: string[] = [];
const recordAttempt = vi.hoisted(() =>
  vi.fn<(attempt: AiCostProviderAttempt) => Promise<void>>(async () => {}),
);
vi.mock("@/lib/ai-cost-provider-recorder", () => ({
  recordProviderAttemptFailOpen: recordAttempt,
}));

beforeEach(() => {
  vi.stubEnv("EDGE_TTS_PYTHON_PATH", resolve("test-utils/fake-edge-tts.mjs"));
  vi.stubEnv("LOCAL_MODE", undefined);
  vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", undefined);
  vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
  vi.stubEnv("OPENAI_API_KEY", "offline-text-key");
  vi.stubEnv("OPENAI_BASE_URL", "https://api.openai.com/v1");
  speechAttempts.length = 0;
  recordAttempt.mockClear();
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
  vi.stubEnv("AUDIO_GENERATION_BASE_URL", baseUrl);
  vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "preview-pass");
  // Install before the lazy OpenAI client captures the transport. Keep this
  // count outside the fetch mock so even a swallowed failure fails the test.
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        baseUrl,
      );
      if (/\/audio\/speech\/?$/i.test(url.pathname)) {
        speechAttempts.push(url.pathname);
        throw new Error("Speech endpoint retired");
      }
      if (url.href === "https://api.openai.com/v1/responses") {
        return Response.json({
          id: "resp_offline",
          object: "response",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "Athelas." }],
            },
          ],
        });
      }
      return fetchMock(input, init);
    },
  );
});

afterEach(() => {
  fetchMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(speechAttempts).toEqual([]);
});

it("still allows the shared OpenAI client to write text", async () => {
  const { getOpenAIClient } = await import("@/lib/openai-client");
  const response = await getOpenAIClient().responses.create({
    model: "gpt-4.1-mini",
    input: "What herb is kingsfoil?",
  });
  expect(response.output_text).toBe("Athelas.");
});

describe.each([
  ["/api/tts", raw],
  ["/api/tts/edge", edge],
] as const)("%s production protection", (path, post) => {
  const url = baseUrl + path;

  it("rejects unsigned requests even with cost attribution and deployment protection", async () => {
    const headers = await getTrustedTtsGenerationHeaders(
      baseUrl,
      "featured_podcast",
    );
    const response = await post(
      new NextRequest(url, { method: "POST", headers, body }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: "A verified speech request is required.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    "wrong request",
    "wrong origin",
    "wrong path",
    "expired",
    "malformed",
    "wrong source",
    "missing secret",
  ])("rejects a %s proof", async (mismatch) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const headers = new Headers();
    await signTtsRequest(
      mismatch === "wrong path"
        ? baseUrl + (path === "/api/tts" ? "/api/tts/edge" : "/api/tts")
        : url,
      body,
      headers,
    );
    if (mismatch === "expired") vi.setSystemTime(Date.now() + 60_000);
    if (mismatch === "malformed")
      headers.set("X-Curio-TTS-Request", "not JSON");
    if (mismatch === "wrong source")
      headers.set("X-Curio-AI-Cost-Source", "featured_podcast");
    if (mismatch === "missing secret")
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", undefined);
    const response = await post(
      new NextRequest(
        mismatch === "wrong origin" ? "https://other.example" + path : url,
        {
          method: "POST",
          headers,
          body:
            mismatch === "wrong request"
              ? JSON.stringify({ text: "Changed." })
              : body,
        },
      ),
    );
    expect(response.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { provider: "openai" },
    { provider: "other" },
    { voiceId: "en-US-JennyNeural" },
    { expectedTtsCacheKey: "tts:edge:previous" },
    { expectedTtsCacheKey: null },
  ])(
    "declines an authorized stale request %j before synthesis",
    async (stale) => {
      const headers = new Headers();
      const payload = JSON.stringify({ text, ...stale });
      await signTtsRequest(url, payload, headers);
      const response = await post(
        new NextRequest(url, { method: "POST", headers, body: payload }),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        error: "The narrator changed. Refresh the page to listen.",
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(recordAttempt).not.toHaveBeenCalled();
    },
  );

  it("keeps production closed with only the browser mode flag or a deployed local configuration", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "true");
    expect(
      (await post(new NextRequest(url, { method: "POST", body }))).status,
    ).toBe(403);
    vi.stubEnv("LOCAL_MODE", "true");
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(
      (await post(new NextRequest(url, { method: "POST", body }))).status,
    ).toBe(403);
  });
});

it.each([null, "reader"])(
  "uses only Aria for an unqualified request by %s",
  async (userId) => {
    auth.mockResolvedValue({ userId });
    const payload = JSON.stringify({ text });
    const headers = new Headers();
    await signTtsRequest(baseUrl + "/api/tts", payload, headers);
    fetchMock.mockImplementation(async (url, init) =>
      edge(
        new NextRequest(String(url), {
          method: "POST",
          headers: init?.headers,
          body: init?.body,
        }),
      ),
    );
    const response = await raw(
      new NextRequest(baseUrl + "/api/tts", {
        method: "POST",
        body: payload,
        headers,
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Curio-TTS-Voice")).toBe("en-US-AriaNeural");
    expect(response.headers.has("X-Curio-TTS-Fallback")).toBe(false);
    expect(response.headers.has("X-Curio-TTS-Quota-Mode")).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
  },
);

it.each(TTS_AI_COST_SOURCES)(
  "accepts %s work through both production handlers",
  async (source) => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      const request = new NextRequest(url, {
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
        signal: init?.signal ?? undefined,
      });
      if (url === baseUrl + "/api/tts") return raw(request);
      if (url === baseUrl + "/api/tts/edge") return edge(request);
      throw new Error("Unexpected destination");
    });
    const result = await generateTtsAudioWithMetadata(
      { text },
      getTrustedTtsGenerationOptions(baseUrl, source),
    );
    expect(result.blob.size).toBe(288);
    expect(recordAttempt).toHaveBeenCalledTimes(2);
    const [dispatched, completed] = recordAttempt.mock.calls.map(
      ([attempt]) => attempt,
    );
    expect(dispatched).toMatchObject({
      source,
      operation: "tts",
      requestedProvider: "edge",
      effectiveProvider: "edge",
      model: "edge-tts",
      profile: "en-US-AriaNeural",
      isFallbackAttempt: false,
      lifecycleVersion: 0,
      state: "unknown_after_dispatch",
      eventKey: expect.any(String),
      correlationId: expect.any(String),
    });
    expect(completed).toMatchObject({
      ...dispatched,
      lifecycleVersion: 1,
      state: "succeeded",
      completedAt: expect.any(Number),
      responseAudioBytes: 288,
      audioDurationMs: 2400,
      durationMeasurement: "estimated",
      inputTokens: null,
      outputTokens: null,
    });
    expect(result.metadata.voiceId).toBe("en-US-AriaNeural");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Curio-TTS-Request")).toBeTruthy();
      expect(headers.get("X-Curio-AI-Cost-Source")).toBe(source);
      expect(headers.get("x-vercel-protection-bypass")).toBe("preview-pass");
      expect(init?.redirect).toBe("error");
    }
  },
);

it("signs the source and exact Aria identity afresh on late chunks of a long job", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("TTS_MAX_WORDS_PER_REQUEST", "1");
  vi.stubEnv("NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY", "1");
  vi.spyOn(console, "info").mockImplementation(() => {});
  fetchMock.mockImplementation(async (input, init) => {
    const request = new NextRequest(String(input), {
      method: "POST",
      headers: init?.headers,
      body: init?.body,
    });
    if (String(input) === baseUrl + "/api/tts/edge") return edge(request);
    const response = await raw(request);
    vi.setSystemTime(Date.now() + 301_000);
    return response;
  });
  await generateTtsAudioWithMetadata(
    { text: "One. Two." },
    getTrustedTtsGenerationOptions(baseUrl, "featured_audio_warm"),
  );
  expect(recordAttempt.mock.calls.map(([attempt]) => attempt.source)).toEqual(
    Array(4).fill("featured_audio_warm"),
  );
  for (const [, init] of fetchMock.mock.calls) {
    expect(JSON.parse(String(init?.body))).toEqual({
      text: expect.any(String),
      voiceId: "en-US-AriaNeural",
      provider: "edge",
      expectedTtsCacheKey:
        "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
    });
  }
});

it("keeps explicit local-mode listening on loopback without any speech credentials, even in a production build", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("LOCAL_MODE", "true");
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", undefined);
  vi.spyOn(console, "info").mockImplementation(() => {});
  fetchMock.mockImplementation(async (url, init) =>
    edge(
      new NextRequest(String(url), {
        method: "POST",
        headers: init?.headers,
        body: init?.body,
      }),
    ),
  );
  const response = await raw(
    new NextRequest("http://localhost:3100/api/tts", { method: "POST", body }),
  );
  expect(response.status).toBe(200);
  const [url, init] = fetchMock.mock.calls[0];
  expect(String(url)).toBe("http://localhost:3100/api/tts/edge");
  const headers = new Headers(init?.headers);
  expect(headers.has("X-Curio-TTS-Request")).toBe(false);
  expect(headers.has("x-vercel-protection-bypass")).toBe(false);
});

it("redacts provider exceptions from browser-visible errors and logs", async () => {
  const warnings = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  fetchMock.mockRejectedValueOnce(new Error("sensitive request data"));
  const headers = new Headers();
  await signTtsRequest(baseUrl + "/api/tts", body, headers);
  const response = await raw(
    new NextRequest(baseUrl + "/api/tts", { method: "POST", body, headers }),
  );
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain("sensitive request data");
  expect(warnings.mock.calls.flat().map(String)).not.toContainEqual(
    expect.stringContaining("sensitive request data"),
  );
});

it("produces the exact signed Unicode request accepted by the standalone Python handler", async () => {
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "fixture-only");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(fixture.attestation.issuedAt);
  vi.spyOn(crypto, "randomUUID").mockReturnValue(
    fixture.attestation.nonce as ReturnType<typeof crypto.randomUUID>,
  );
  const headers = new Headers();
  await signTtsRequest(baseUrl + "/api/tts/edge", fixture.body, headers);
  expect(headers.get("X-Curio-TTS-Request")).toBe(
    JSON.stringify(fixture.attestation),
  );
});
