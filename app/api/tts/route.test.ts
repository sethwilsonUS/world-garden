import { signedTtsRequest } from "@/test-utils/signed-tts-request";
import { edgeMp3, edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTrustedTtsGenerationHeaders } from "@/lib/audio-server-headers";
import type { AiCostProviderAttempt } from "@/lib/ai-cost-ledger-contract";
import { TTS_AI_COST_SOURCE_HEADER } from "@/lib/tts-source-attestation";

const track = vi.hoisted(() =>
  vi.fn<typeof import("@vercel/analytics/server").track>(async () => {}),
);
const after = vi.hoisted(() => vi.fn((task: () => void) => task()));
const recordProviderAttempt = vi.hoisted(() =>
  vi.fn<(attempt: AiCostProviderAttempt) => Promise<void>>(
    async () => undefined,
  ),
);

vi.mock("@vercel/analytics/server", () => ({
  track,
}));

vi.mock("@/lib/ai-cost-provider-recorder", () => ({
  recordProviderAttemptFailOpen: recordProviderAttempt,
}));

vi.mock("next/server", async () => {
  const actual =
    await vi.importActual<typeof import("next/server")>("next/server");
  return {
    ...actual,
    after,
  };
});

describe("POST /api/tts", () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "quota-attestation-secret");
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    recordProviderAttempt.mockReset();
    recordProviderAttempt.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("requests identity encoding and verifies decoded audio if a proxy compresses it", async () => {
    // Fetch exposes decoded bytes while preserving the compressed wire length.
    const upstream = edgeSpeechResponse();
    upstream.headers.set("Content-Type", "Audio/MPEG; charset=binary");
    upstream.headers.set("Content-Encoding", "gzip");
    upstream.headers.set("Content-Length", "42");
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(upstream);
    vi.stubGlobal("fetch", fetchMock);
    const { POST } = await import("./route");
    const response = await POST(
      await signedTtsRequest("https://curiogarden.org/api/tts", {
        method: "POST",
        body: JSON.stringify({ text: "Silver lanterns." }),
      }),
    );
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(edgeMp3());
    expect(
      new Headers(fetchMock.mock.calls[0][1]?.headers).get("Accept-Encoding"),
    ).toBe("identity");
  });

  it.each([
    "truncated",
    "invalid",
    "missing metadata",
    "other voice",
    "wrong length",
    "wrong wire length",
    "wrong identity length",
    "compressed, missing decoded length",
    "compressed, wrong decoded length",
  ])(
    "fails closed on %s Edge responses before returning audio",
    async (fault) => {
      const bytes = edgeMp3();
      if (fault === "invalid") bytes[144] = 0;
      const upstream = edgeSpeechResponse(
        fault === "truncated" ? bytes.slice(0, 144) : bytes,
      );
      if (fault === "missing metadata")
        upstream.headers.delete("X-Curio-TTS-Cache-Key");
      if (fault === "other voice")
        upstream.headers.set("X-Curio-TTS-Voice", "en-US-GuyNeural");
      if (fault === "wrong length")
        upstream.headers.set("X-Curio-TTS-Audio-Bytes", "432");
      if (fault === "wrong wire length" || fault === "wrong identity length")
        upstream.headers.set("Content-Length", "42");
      if (fault === "wrong identity length")
        upstream.headers.set("Content-Encoding", "identity");
      if (fault.startsWith("compressed,")) {
        upstream.headers.set("Content-Encoding", "br");
        upstream.headers.set("Content-Length", "42");
        if (fault.includes("missing"))
          upstream.headers.delete("X-Curio-TTS-Audio-Bytes");
        else upstream.headers.set("X-Curio-TTS-Audio-Bytes", "432");
      }
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(upstream));
      const { POST } = await import("./route");
      const response = await POST(
        await signedTtsRequest("https://curiogarden.org/api/tts", {
          method: "POST",
          body: JSON.stringify({ text: "Silver lanterns." }),
        }),
      );
      expect(response.ok).toBe(false);
      expect(response.headers.get("Content-Type")).toContain(
        "application/json",
      );
      expect(fetch).toHaveBeenCalledOnce();
      expect(recordProviderAttempt).toHaveBeenLastCalledWith(
        expect.objectContaining({
          failureCategory: "invalid_response",
          state: "failed_after_dispatch",
        }),
      );
    },
  );

  it.each([
    [409, "The narrator changed. Refresh the page to listen."],
    [504, "Edge TTS generation timed out"],
  ] as const)(
    "preserves Edge status %i with a safe message",
    async (status, error) => {
      const upstream = Response.json(
        { error: "Private upstream details" },
        { status },
      );
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(upstream));
      const { POST } = await import("./route");
      const response = await POST(
        await signedTtsRequest("https://curiogarden.org/api/tts", {
          method: "POST",
          body: JSON.stringify({
            text: "Silver lanterns.",
            provider: "edge",
            voiceId: "en-US-AriaNeural",
          }),
        }),
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
      expect(track).toHaveBeenCalledWith(
        "TTS Route",
        expect.objectContaining({ status: "error", statusCode: status }),
      );
    },
  );

  it.each([
    [59_999, 200],
    [60_000, 504],
  ])("bounds a slow Edge response after %i ms", async (delay, status) => {
    vi.useFakeTimers();
    vi.stubEnv("TTS_UPSTREAM_TIMEOUT_MS", undefined);
    // Signing uses real Web Crypto. Advance the deadline only after dispatch.
    const dispatched = Promise.withResolvers<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        dispatched.resolve();
        await new Promise((resolve) => setTimeout(resolve, delay));
        return edgeSpeechResponse();
      }),
    );
    const { POST } = await import("./route");
    const pending = POST(
      await signedTtsRequest("https://curiogarden.org/api/tts", {
        method: "POST",
        body: JSON.stringify({ text: "Roads ".repeat(650), provider: "edge" }),
      }),
    );
    await dispatched.promise;
    await vi.advanceTimersByTimeAsync(delay);
    expect((await pending).status).toBe(status);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["cancelled", "timed out"])(
    "discards a %s Edge body after the response headers arrive",
    async (reason) => {
      vi.useFakeTimers();
      vi.stubEnv("TTS_UPSTREAM_TIMEOUT_MS", "150");
      const caller = new AbortController();
      const reading = Promise.withResolvers<void>();
      const stream = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            controller.enqueue(edgeMp3());
            reading.resolve();
            await new Promise((resolve) => setTimeout(resolve, 300));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const upstream = edgeSpeechResponse(stream);
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(upstream));
      const { POST } = await import("./route");
      const pending = POST(
        await signedTtsRequest("https://curiogarden.org/api/tts", {
          method: "POST",
          body: JSON.stringify({ text: "Silver lanterns." }),
          signal: caller.signal,
        }),
      );
      await reading.promise;
      expect(upstream.bodyUsed).toBe(true);
      if (reason === "cancelled") caller.abort();
      await vi.advanceTimersByTimeAsync(350);
      expect((await pending).status).toBe(reason === "cancelled" ? 499 : 504);
      expect(fetch).toHaveBeenCalledOnce();
      expect(recordProviderAttempt).toHaveBeenLastCalledWith(
        expect.objectContaining({
          failureCategory: reason === "cancelled" ? "aborted" : "timeout",
        }),
      );
    },
  );

  it("rejects direct requests above the speech character limit", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const { POST } = await import("./route");
    const response = await POST(
      await signedTtsRequest("https://curiogarden.org/api/tts", {
        method: "POST",
        body: JSON.stringify({ text: "x".repeat(4_097) }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error:
        "Text exceeds 4096 characters; split it into smaller chunks before requesting TTS",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("records a server-attested source on every TTS lifecycle write", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => edgeSpeechResponse()),
    );
    const headers = await getTrustedTtsGenerationHeaders(
      "https://curiogarden.org",
      "featured_podcast",
    );

    const { POST } = await import("./route");
    const response = await POST(
      await signedTtsRequest("https://curiogarden.org/api/tts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          text: "This featured episode text is comfortably long enough.",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(recordProviderAttempt).toHaveBeenCalledTimes(2),
    );
    expect(
      recordProviderAttempt.mock.calls.map(([attempt]) => attempt.source),
    ).toEqual(["featured_podcast", "featured_podcast"]);
  });

  it("records an unverified cost source as unknown on an authorized request", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => edgeSpeechResponse()),
    );

    const { POST } = await import("./route");
    const response = await POST(
      await signedTtsRequest("https://curiogarden.org/api/tts", {
        method: "POST",
        headers: {
          [TTS_AI_COST_SOURCE_HEADER]: "picture_of_day",
        },
        body: JSON.stringify({
          text: "This public request text is comfortably long enough.",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await vi.waitFor(() =>
      expect(recordProviderAttempt).toHaveBeenCalledTimes(2),
    );
    expect(
      recordProviderAttempt.mock.calls.map(([attempt]) => attempt.source),
    ).toEqual(["unknown", "unknown"]);
  });

  it.each([
    [429, "provider_http_4xx"],
    [503, "provider_http_5xx"],
    [504, "timeout"],
  ] as const)(
    "classifies an Edge %i and keeps failed usage unknown",
    async (status, category) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("private details", { status })),
      );
      const { POST } = await import("./route");
      const response = await POST(
        await signedTtsRequest("https://curiogarden.org/api/tts", {
          method: "POST",
          body: JSON.stringify({ text: "The Old Forest." }),
        }),
      );
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toContain("private details");
      const [dispatch, completion] = recordProviderAttempt.mock.calls.map(
        ([event]) => event,
      );
      expect(completion).toMatchObject({
        ...dispatch,
        completedAt: expect.any(Number),
        lifecycleVersion: 1,
        state: "failed_after_dispatch",
        failureCategory: category,
        responseAudioBytes: null,
        audioDurationMs: null,
        durationMeasurement: "unknown",
      });
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("does not forward raw request headers to analytics", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "internal-secret");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => edgeSpeechResponse()),
    );

    const { POST } = await import("./route");
    const response = await POST(
      await signedTtsRequest("https://curiogarden.org/api/tts", {
        method: "POST",
        headers: {
          cookie: "session=secret",
          authorization: "Bearer user-token",
        },
        body: JSON.stringify({
          text: "This article section text is comfortably long enough.",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(track).toHaveBeenCalledOnce();
    expect(track.mock.calls[0]?.[0]).toBe("TTS Route");
    expect(track.mock.calls[0]?.[2]).toBeUndefined();
    expect(track.mock.calls[0]?.[1]).toEqual({
      provider: "edge",
      status: "success",
      statusCode: 200,
      wordCount: "<50",
      duration: expect.any(String),
    });
  });

  it("requires signed Trending synthesis to use the bare Aria profile", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => edgeSpeechResponse());
    vi.stubGlobal("fetch", fetchMock);
    // The source in the signed request is binding even when attribution fails.
    const headers = { [TTS_AI_COST_SOURCE_HEADER]: "trending_podcast" };
    const { POST } = await import("./route");
    const aria = {
      text: "This Trending narration uses its pinned profile.",
      provider: "edge",
      voiceId: "en-US-AriaNeural",
      expectedTtsCacheKey:
        "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
    };
    const synthesize = async (body: unknown) =>
      POST(
        await signedTtsRequest("https://curiogarden.org/api/tts", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      );

    for (const stale of [
      { provider: "openai", voiceId: "marin" },
      { voiceId: "en-US-GuyNeural" },
      { voiceId: undefined },
      { expectedTtsCacheKey: undefined },
      {
        expectedTtsCacheKey: `${aria.expectedTtsCacheKey}:trending-script:ai-disclosure-v2`,
      },
    ]) {
      expect((await synthesize({ ...aria, ...stale })).status).toBe(409);
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const response = await synthesize(aria);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Curio-TTS-Cache-Key")).toBe(
      aria.expectedTtsCacheKey,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://curiogarden.org/api/tts/edge",
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual(aria);
  });

  it("never sends the bypass secret to an untrusted request origin", async () => {
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "preview-bypass-secret");
    vi.stubEnv("VERCEL_URL", "attacker.example");
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const { POST } = await import("./route");
    const response = await POST(
      new NextRequest("https://attacker.example/api/tts", {
        method: "POST",
        body: JSON.stringify({
          text: "This article section text is comfortably long enough.",
          provider: "edge",
        }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "A verified speech request is required.",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "preview-bypass-secret",
    );
    consoleError.mockRestore();
  });

  it("keeps successful speech delivery fail-open when the recorder rejects", async () => {
    const consoleWarn = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    recordProviderAttempt.mockRejectedValue(
      new Error("ledger database details"),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => edgeSpeechResponse()),
    );

    const { POST } = await import("./route");
    const response = await POST(
      await signedTtsRequest("https://curiogarden.org/api/tts", {
        method: "POST",
        body: JSON.stringify({
          text: "This Edge narration remains available during ledger failure.",
          provider: "edge",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("X-Curio-TTS-Provider")).toBe("edge");
    await vi.waitFor(() => expect(consoleWarn).toHaveBeenCalled());
    expect(JSON.stringify(consoleWarn.mock.calls)).not.toContain(
      "ledger database details",
    );
    consoleWarn.mockRestore();
  });
});
