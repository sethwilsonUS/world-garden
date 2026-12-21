import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTrustedTtsGenerationHeaders } from "@/lib/tts-quota-bypass";
import { TTS_AI_COST_SOURCES } from "@/lib/tts-source-attestation";
import { generateTtsAudioWithMetadata } from "@/lib/tts-client";
import { signTtsRequest } from "@/lib/tts-request-attestation";
import fixture from "@/test-utils/edge-request.json";
import { POST as raw } from "./route";
const edge = async (request: NextRequest) =>
  (await import("./edge/route")).POST(request);

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: null }),
}));
vi.mock("@vercel/analytics/server", () => ({ track: vi.fn() }));

const baseUrl = "https://speech.example";
const text = "Read this private draft about Elanor.";
const body = JSON.stringify({ text, provider: "edge" });
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv("EDGE_TTS_PYTHON_PATH", resolve("test-utils/fake-edge-tts.mjs"));
  vi.stubEnv("LOCAL_MODE", undefined);
  vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", undefined);
  vi.stubEnv("AI_COST_LEDGER_MODE", "off");
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
  vi.stubEnv("AUDIO_GENERATION_BASE_URL", baseUrl);
  vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "preview-pass");
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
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
      {
        provider: "edge",
        text,
        ...(source === "trending_podcast" ? { voiceId: "en-US-AriaNeural" } : {}),
      },
      {
        apiBaseUrl: baseUrl,
        signRequest: signTtsRequest,
        headers: await getTrustedTtsGenerationHeaders(baseUrl, source),
      },
    );
    expect(result.blob.size).toBe(288);
    expect(result.metadata.voiceId).toBe("en-US-AriaNeural");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Curio-TTS-Request")).toBeTruthy();
      expect(headers.get("x-vercel-protection-bypass")).toBe("preview-pass");
      expect(init?.redirect).toBe("error");
    }
  },
);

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
