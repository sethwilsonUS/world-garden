import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  createAttestation: vi.fn(),
  fetchMutation: vi.fn(),
  fetchQuery: vi.fn(),
  getToken: vi.fn(),
}));

vi.mock("@clerk/nextjs/server", () => ({ auth: mocks.auth }));
vi.mock("convex/nextjs", () => ({
  fetchMutation: mocks.fetchMutation,
  fetchQuery: mocks.fetchQuery,
}));
vi.mock("@/lib/article-audio-export-attestation", () => ({
  createArticleAudioExportReadAttestation: mocks.createAttestation,
}));

import { GET, HEAD } from "./route";

const EDGE_TTS_CACHE_KEY =
  "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3";
const OPENAI_TTS_CACHE_KEY =
  "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3";
const ATTESTATION = {
  issuedAt: 1,
  expiresAt: 2,
  nonce: "nonce",
  signature: "signature",
};

const request = (
  exportId = "export-1",
  init?: ConstructorParameters<typeof NextRequest>[1],
) =>
  new NextRequest(
    `https://curiogarden.org/api/article/audio-export/${exportId}`,
    init,
  );
const context = (exportId = "export-1") => ({
  params: Promise.resolve({ exportId }),
});

const mockReadyEdgeExport = () => {
  mocks.fetchQuery
    .mockResolvedValueOnce({
      exportId: "export-1",
      ttsCacheKey: EDGE_TTS_CACHE_KEY,
      ttsProvider: "edge",
      access: "guest",
    })
    .mockResolvedValueOnce({
      _id: "export-1",
      title: "An Unexpected Journey",
      status: "ready",
      ttsProvider: "edge",
      access: "guest",
      audioUrl: "https://cdn.example.com/export-1.mp3",
    });
};

const mockReadyPrivateExport = (
  provider: "openai" | "edge" = "openai",
  byteLength?: number,
) => {
  mocks.fetchQuery.mockResolvedValueOnce({
    exportId: "export-1",
    ttsCacheKey:
      provider === "edge" ? EDGE_TTS_CACHE_KEY : OPENAI_TTS_CACHE_KEY,
    ttsProvider: provider,
    access: "owner",
    ownerUserId: "user-1",
  });
  mocks.fetchMutation.mockResolvedValueOnce({
    _id: "export-1",
    title: "An Unexpected Journey",
    status: "ready",
    ttsProvider: provider,
    access: "owner",
    byteLength,
    audioUrl: "https://storage.example.com/private-export.mp3",
  });
};

describe("article audio export download route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({
      userId: null,
      getToken: mocks.getToken,
    });
    mocks.createAttestation.mockResolvedValue(ATTESTATION);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps a guest Edge stream anonymous and publicly cacheable", async () => {
    mockReadyEdgeExport();

    const response = await GET(request(), context());

    expect(mocks.fetchQuery).toHaveBeenCalledTimes(2);
    expect(mocks.fetchQuery.mock.calls[0]?.slice(1)).toEqual([
      { exportId: "export-1" },
      {},
    ]);
    expect(mocks.fetchQuery.mock.calls[1]?.slice(1)).toEqual([
      { exportId: "export-1", ttsCacheKey: EDGE_TTS_CACHE_KEY },
      {},
    ]);
    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "https://cdn.example.com/export-1.mp3",
    );
    expect(response.headers.get("cache-control")).toContain("public");
  });

  it("proxies signed-in OpenAI media privately without exposing its storage URL", async () => {
    mocks.auth.mockResolvedValue({
      userId: "user-1",
      getToken: mocks.getToken,
    });
    mocks.getToken.mockResolvedValue("convex-jwt");
    mockReadyPrivateExport();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("private-audio", {
        status: 206,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": "13",
          "Content-Range": "bytes 10-22/100",
          "Content-Type": "audio/mpeg",
        },
      }),
    );

    const response = await GET(
      request("export-1", {
        headers: {
          Authorization: "Bearer never-forward-this",
          Cookie: "session=never-forward-this",
          Range: "bytes=10-",
        },
      }),
      context(),
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-range")).toBe("bytes 10-22/100");
    expect(await response.text()).toBe("private-audio");
    expect(mocks.getToken).toHaveBeenCalledWith({ template: "convex" });
    expect(mocks.fetchQuery).toHaveBeenCalledTimes(1);
    expect(mocks.fetchQuery.mock.calls[0]?.slice(1)).toEqual([
      { exportId: "export-1" },
      { token: "convex-jwt" },
    ]);
    expect(mocks.createAttestation).toHaveBeenCalledWith({
      exportId: "export-1",
      ttsCacheKey: OPENAI_TTS_CACHE_KEY,
    });
    expect(mocks.fetchMutation.mock.calls[0]?.slice(1)).toEqual([
      {
        exportId: "export-1",
        ttsCacheKey: OPENAI_TTS_CACHE_KEY,
        attestation: ATTESTATION,
      },
      { token: "convex-jwt" },
    ]);

    const [upstreamUrl, upstreamInit] = fetchSpy.mock.calls[0] ?? [];
    expect(upstreamUrl).toBe("https://storage.example.com/private-export.mp3");
    expect(upstreamInit).toEqual(
      expect.objectContaining({ cache: "no-store", method: "GET" }),
    );
    const upstreamHeaders = new Headers(upstreamInit?.headers);
    expect(upstreamHeaders.get("range")).toBe("bytes=10-");
    expect(upstreamHeaders.get("authorization")).toBeNull();
    expect(upstreamHeaders.get("cookie")).toBeNull();
  });

  it("proxies signed-in OpenAI downloads as private attachments", async () => {
    mocks.auth.mockResolvedValue({
      userId: "user-1",
      getToken: mocks.getToken,
    });
    mocks.getToken.mockResolvedValue("convex-jwt");
    mockReadyPrivateExport();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("private-audio", {
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    const response = await GET(
      new NextRequest(
        "https://curiogarden.org/api/article/audio-export/export-1?download=1",
      ),
      context(),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="An Unexpected Journey.mp3"',
    );
  });

  it.each([
    { method: "GET", attachment: false, ranged: false },
    { method: "HEAD", attachment: false, ranged: false },
    { method: "GET", attachment: true, ranged: true },
    { method: "HEAD", attachment: true, ranged: true },
  ])(
    "privately proxies owned Edge $method with attachment=$attachment and range=$ranged",
    async ({ method, attachment, ranged }) => {
      mocks.auth.mockResolvedValue({
        userId: "user-1",
        getToken: mocks.getToken,
      });
      mocks.getToken.mockResolvedValue("convex-jwt");
      mockReadyPrivateExport("edge");
      const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(method === "HEAD" ? null : "audio", {
          status: ranged ? 206 : 200,
          headers: {
            "Content-Type": "audio/mpeg",
            Location: "https://storage.example.com/private-export.mp3",
            ...(ranged ? { "Content-Range": "bytes 0-4/50" } : {}),
          },
        }),
      );
      const handler = method === "HEAD" ? HEAD : GET;
      const response = await handler(
        request(attachment ? "export-1?download=1" : "export-1", {
          method,
          headers: ranged ? { Range: "bytes=0-4" } : {},
        }),
        context(),
      );
      expect(response.status).toBe(ranged ? 206 : 200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.has("content-disposition")).toBe(attachment);
      expect(response.headers.has("location")).toBe(false);
      expect(JSON.stringify([...response.headers])).not.toContain(
        "private-export",
      );
      expect(await response.text()).toBe(method === "HEAD" ? "" : "audio");
      expect(upstream.mock.calls[0]?.[1]).toMatchObject({
        method,
        cache: "no-store",
      });
      expect(mocks.fetchMutation.mock.calls[0]?.slice(1)).toEqual([
        {
          exportId: "export-1",
          ttsCacheKey: EDGE_TTS_CACHE_KEY,
          attestation: ATTESTATION,
        },
        { token: "convex-jwt" },
      ]);
    },
  );

  it("normalizes an owned suffix download after authorizing the export", async () => {
    mocks.auth.mockResolvedValue({
      userId: "user-1",
      getToken: mocks.getToken,
    });
    mocks.getToken.mockResolvedValue("convex-jwt");
    mockReadyPrivateExport("edge", 50);
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response("hello", {
          status: 206,
          headers: { "Content-Range": "bytes 45-49/50", "Content-Length": "5" },
        }),
      );
    const response = await GET(
      request("export-1?download=1", { headers: { Range: "bytes=-5" } }),
      context(),
    );
    expect(mocks.fetchMutation).toHaveBeenCalledOnce();
    expect(upstream).toHaveBeenCalledOnce();
    expect([...new Headers(upstream.mock.calls[0][1]?.headers)]).toEqual([
      ["range", "bytes=45-49"],
    ]);
    expect(response.status).toBe(206);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Content-Disposition")).toContain("attachment");
    expect(await response.text()).toBe("hello");
  });

  it("keeps the private storage error body out of rejected range responses", async () => {
    mocks.auth.mockResolvedValue({
      userId: "user-1",
      getToken: mocks.getToken,
    });
    mocks.getToken.mockResolvedValue("convex-jwt");
    mockReadyPrivateExport("edge");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        "Unsatisfiable range for https://storage.example.com/private-export.mp3",
        {
          status: 416,
          headers: { "Content-Range": "bytes */50", "Content-Length": "70" },
        },
      ),
    );
    const response = await GET(
      request("export-1", { headers: { Range: "bytes=100-" } }),
      context(),
    );
    expect(response.status).toBe(416);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-range")).toBe("bytes */50");
    expect(await response.text()).toBe("");
    expect(response.headers.get("content-length")).toBeNull();
  });

  it("does not expose Edge media from a server with no explicit access classification", async () => {
    mocks.fetchQuery.mockResolvedValueOnce({
      exportId: "export-1",
      ttsCacheKey: EDGE_TTS_CACHE_KEY,
      ttsProvider: "edge",
    });
    expect((await GET(request(), context())).status).toBe(404);
    expect(mocks.fetchQuery).toHaveBeenCalledOnce();
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
  });

  it("does not sign a private read if Clerk and Convex disagree on the owner", async () => {
    mocks.auth.mockResolvedValue({
      userId: "user-2",
      getToken: mocks.getToken,
    });
    mocks.getToken.mockResolvedValue("stale-token");
    mockReadyPrivateExport("edge");
    expect((await GET(request(), context())).status).toBe(404);
    expect(mocks.fetchQuery).toHaveBeenCalledOnce();
    expect(mocks.createAttestation).not.toHaveBeenCalled();
  });

  it("fails closed when Convex token resolution fails for a signed-in user", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.auth.mockResolvedValue({
      userId: "user-1",
      getToken: mocks.getToken,
    });
    mocks.getToken.mockRejectedValue(new Error("Convex token unavailable"));
    mocks.fetchQuery.mockResolvedValueOnce(null);

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    expect(mocks.fetchQuery.mock.calls[0]?.slice(1)).toEqual([
      { exportId: "export-1" },
      {},
    ]);
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith(
      "[article-audio-export] Convex auth token unavailable",
      "Error",
    );
  });

  it("rejects an OpenAI identity when no authenticated token is available", async () => {
    mocks.fetchQuery.mockResolvedValueOnce({
      exportId: "export-1",
      ttsCacheKey: OPENAI_TTS_CACHE_KEY,
      ttsProvider: "openai",
      access: "owner",
      ownerUserId: "user-1",
    });

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    expect(mocks.createAttestation).not.toHaveBeenCalled();
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
  });

  it("returns 404 without a second lookup for a malformed ID", async () => {
    mocks.fetchQuery.mockResolvedValueOnce(null);

    const response = await GET(
      request("not-a-convex-id"),
      context("not-a-convex-id"),
    );

    expect(mocks.fetchQuery).toHaveBeenCalledOnce();
    expect(mocks.fetchQuery.mock.calls[0]?.slice(1)).toEqual([
      { exportId: "not-a-convex-id" },
      {},
    ]);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Article audio export not found",
    });
  });

  it("returns a safe no-store error without leaking backend details", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.fetchQuery.mockRejectedValueOnce(
      new Error("Secret Convex deployment details"),
    );

    const response = await GET(
      request("backend-failure"),
      context("backend-failure"),
    );

    expect(warning).toHaveBeenCalledOnce();
    expect(JSON.stringify(warning.mock.calls)).not.toContain(
      "Secret Convex deployment details",
    );
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({
      error: "Failed to resolve article audio export",
    });
  });
});
