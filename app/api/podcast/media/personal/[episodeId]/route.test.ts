import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMutation = vi.fn();
const createPersonalFeedMediaReadAttestation = vi.fn();
const upstreamFetch = vi.fn();
const VALID_FEED_TOKEN = "f".repeat(64);
const ATTESTATION = {
  issuedAt: 1,
  expiresAt: 2,
  nonce: "nonce",
  signature: "a".repeat(64),
};

const expectPrivateMediaHeaders = (response: Response) => {
  expect(response.headers.get("Cache-Control")).toBe(
    "private, no-store, max-age=0",
  );
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("X-Robots-Tag")).toBe(
    "noindex, nofollow, noarchive",
  );
  expect(response.headers.get("Location")).toBeNull();
};

vi.mock("@/lib/convex-request-timeout", () => ({
  fetchConvexMutationWithTimeout: fetchMutation,
}));

vi.mock("@/lib/personal-feed-media-attestation", () => ({
  createPersonalFeedMediaReadAttestation,
}));

describe("GET /api/podcast/media/personal/[episodeId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", upstreamFetch);
    createPersonalFeedMediaReadAttestation.mockResolvedValue(ATTESTATION);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("returns 404 when the token does not match an accessible episode", async () => {
    fetchMutation.mockResolvedValue(null);

    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        "https://curiogarden.org/api/podcast/media/personal/episode-1?token=bad-token",
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );

    expect(response.status).toBe(404);
    expectPrivateMediaHeaders(response);
    expect(fetchMutation).not.toHaveBeenCalled();
    expect(createPersonalFeedMediaReadAttestation).not.toHaveBeenCalled();
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it("does not trim whitespace around a bearer token", async () => {
    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=%20${VALID_FEED_TOKEN}%20`,
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );

    expect(response.status).toBe(404);
    expectPrivateMediaHeaders(response);
    expect(fetchMutation).not.toHaveBeenCalled();
    expect(createPersonalFeedMediaReadAttestation).not.toHaveBeenCalled();
  });

  it("proxies stored audio privately without exposing its permanent URL", async () => {
    fetchMutation.mockResolvedValue({
      title: "Mars",
      audioUrl: "https://cdn.example.com/mars.mp3",
    });
    upstreamFetch.mockResolvedValue(
      new Response("audio", {
        status: 200,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": "5",
          "Content-Type": "audio/mpeg",
        },
      }),
    );

    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`,
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );

    expect(response.status).toBe(200);
    expectPrivateMediaHeaders(response);
    expect(await response.text()).toBe("audio");
    expect(createPersonalFeedMediaReadAttestation).toHaveBeenCalledWith({
      feedToken: VALID_FEED_TOKEN,
      episodeId: "episode-1",
    });
    expect(fetchMutation).toHaveBeenCalledWith(
      expect.anything(),
      {
        feedToken: VALID_FEED_TOKEN,
        episodeId: "episode-1",
        attestation: ATTESTATION,
      },
      {
        timeoutMs: 5_000,
        message: "Personal podcast authorization timed out",
      },
    );
    const [upstreamUrl, upstreamOptions] = upstreamFetch.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(upstreamUrl).toBe("https://cdn.example.com/mars.mp3");
    expect(upstreamOptions.method).toBe("GET");
    expect(upstreamOptions.signal).toBeInstanceOf(AbortSignal);
    expect(upstreamOptions.signal?.aborted).toBe(false);
    const upstreamHeaders = upstreamOptions.headers as Headers;
    expect(upstreamHeaders.get("Authorization")).toBeNull();
    expect(upstreamHeaders.get("Cookie")).toBeNull();
  });

  it("authorizes and proxies HEAD requests without a response body", async () => {
    fetchMutation.mockResolvedValue({
      title: "Mars",
      audioUrl: "https://cdn.example.com/mars.mp3",
    });
    upstreamFetch.mockResolvedValue(
      new Response(null, {
        status: 200,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": "100",
          "Content-Type": "audio/mpeg",
        },
      }),
    );

    const { HEAD } = await import("./route");
    const response = await HEAD(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`,
        { method: "HEAD" },
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );

    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("Content-Length")).toBe("100");
    expectPrivateMediaHeaders(response);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
    expect(upstreamFetch.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ method: "HEAD" }),
    );
  });

  it("serves explicit downloads through the same private no-store proxy", async () => {
    fetchMutation.mockResolvedValue({
      title: "Mars: The Red Planet",
      audioUrl: "https://cdn.example.com/mars.mp3",
    });
    upstreamFetch.mockResolvedValue(
      new Response("audio", {
        status: 200,
        headers: {
          "Content-Length": "5",
          "Content-Type": "audio/mpeg",
        },
      }),
    );

    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}&download=1`,
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="Mars The Red Planet.mp3"',
    );
    expect(await response.text()).toBe("audio");
    expectPrivateMediaHeaders(response);
  });

  it("forwards byte ranges through the private proxy", async () => {
    fetchMutation.mockResolvedValue({
      title: "Mars",
      audioUrl: "https://cdn.example.com/mars.mp3",
    });
    upstreamFetch.mockResolvedValue(
      new Response("part", {
        status: 206,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": "4",
          "Content-Range": "bytes 10-13/100",
          "Content-Type": "audio/mpeg",
        },
      }),
    );

    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`,
        {
          headers: {
            Authorization: "Bearer never-forward-this",
            Cookie: "session=never-forward-this",
            Range: "bytes=10-13",
            "X-Request-Debug": "never-forward-this",
          },
        },
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );

    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe("bytes 10-13/100");
    expectPrivateMediaHeaders(response);
    const upstreamHeaders = upstreamFetch.mock.calls[0]?.[1]
      ?.headers as Headers;
    expect(Array.from(upstreamHeaders.entries())).toEqual([
      ["range", "bytes=10-13"],
    ]);
  });

  it.each([
    ["GET", "bytes=0-1,3-4"],
    ["HEAD", "bytes=0-1, -1"],
  ])("serves authorized %s as a full response for %s", async (method, Range) => {
    fetchMutation.mockResolvedValue({
      title: "Mars",
      audioUrl: "https://storage.example/private.mp3",
      byteLength: 5,
    });
    upstreamFetch.mockResolvedValue(
      new Response(method === "HEAD" ? null : "audio", {
        headers: { "Content-Length": "5", "Content-Type": "audio/mpeg" },
      }),
    );
    const { GET, HEAD } = await import("./route");
    const handler = method === "HEAD" ? HEAD : GET;
    const read = () =>
      handler(
        new NextRequest(
          `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`,
          { method, headers: { Range, Cookie: "private" } },
        ),
        { params: Promise.resolve({ episodeId: "episode-1" }) },
      );
    const response = await read();
    expect(response.status).toBe(200);
    expectPrivateMediaHeaders(response);
    expect(response.headers.get("Content-Length")).toBe("5");
    expect(response.headers.get("Content-Range")).toBeNull();
    expect(await response.text()).toBe(method === "HEAD" ? "" : "audio");
    expect(upstreamFetch.mock.calls[0][1].method).toBe(method);
    expect([...upstreamFetch.mock.calls[0][1].headers]).toEqual([]);
    fetchMutation.mockResolvedValue(null);
    const revoked = await read();
    expect(revoked.status).toBe(404);
    expectPrivateMediaHeaders(revoked);
    expect(upstreamFetch).toHaveBeenCalledOnce();
  });

  it.each([20, 18_000])(
    "streams the final %i bytes with one authorized storage request",
    async (suffix) => {
      const byteLength = 5_866_294;
      const start = byteLength - suffix;
      fetchMutation.mockResolvedValue({
        title: "Mars",
        audioUrl: "https://storage.example/private.mp3",
        byteLength,
      });
      const data = new Uint8Array(suffix).fill(42);
      upstreamFetch.mockResolvedValue(
        new Response(data, {
          status: 206,
          headers: {
            "Content-Range": `bytes ${start}-5866293/${byteLength}`,
            "Content-Length": String(suffix),
            "Content-Type": "application/vnd.curiogarden.account-audio",
          },
        }),
      );
      const { GET } = await import("./route");
      const response = await GET(
        new NextRequest(
          `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`,
          { headers: { Range: `bytes=-${suffix}`, Cookie: "private" } },
        ),
        { params: Promise.resolve({ episodeId: "episode-1" }) },
      );
      expect(fetchMutation).toHaveBeenCalledOnce();
      expect(upstreamFetch).toHaveBeenCalledOnce();
      expect([...upstreamFetch.mock.calls[0][1].headers]).toEqual([
        ["range", `bytes=${start}-5866293`],
      ]);
      expect(response.status).toBe(206);
      expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
      expectPrivateMediaHeaders(response);
      expect(Buffer.from(await response.arrayBuffer())).toEqual(
        Buffer.from(data),
      );
    },
  );

  it("rejects a seek beyond the authorized episode without contacting storage", async () => {
    fetchMutation.mockResolvedValue({
      title: "Mars",
      audioUrl: "https://storage.example/private.mp3",
      byteLength: 5_866_294,
    });
    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}&download=1`,
        { headers: { Range: "bytes=5866304-" } },
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );
    expect(fetchMutation).toHaveBeenCalledOnce();
    expect(upstreamFetch).not.toHaveBeenCalled();
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */5866294");
    expect(response.body).toBeNull();
    expectPrivateMediaHeaders(response);
  });

  it("rechecks the token before every request and skips storage after revocation", async () => {
    fetchMutation
      .mockResolvedValueOnce({
        title: "Mars",
        audioUrl: "https://cdn.example.com/mars.mp3",
      })
      .mockResolvedValueOnce(null);
    upstreamFetch.mockResolvedValueOnce(
      new Response("audio", {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    const { GET } = await import("./route");
    const requestUrl = `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`;
    const routeContext = {
      params: Promise.resolve({ episodeId: "episode-1" }),
    };
    const beforeRevocation = await GET(
      new NextRequest(requestUrl),
      routeContext,
    );
    const afterRevocation = await GET(
      new NextRequest(requestUrl, { headers: { Range: "bytes=-20" } }),
      routeContext,
    );

    expect(beforeRevocation.status).toBe(200);
    expectPrivateMediaHeaders(beforeRevocation);
    expect(afterRevocation.status).toBe(404);
    expect(await afterRevocation.json()).toEqual({
      error: "Podcast episode not found",
    });
    expectPrivateMediaHeaders(afterRevocation);
    expect(fetchMutation).toHaveBeenCalledTimes(2);
    expect(createPersonalFeedMediaReadAttestation).toHaveBeenCalledTimes(2);
    expect(upstreamFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps backend details and URLs out of responses and logs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMutation.mockRejectedValue(
      new Error(
        "Convex deployment https://storage.example/private?token=secret",
      ),
    );

    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`,
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(body).toContain("Personal podcast audio is unavailable");
    expect(body).not.toContain("Convex deployment");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /storage\.example|secret|Convex deployment/,
    );
    expect(log.mock.calls.flat().some((arg) => arg instanceof Error)).toBe(
      false,
    );
    expectPrivateMediaHeaders(response);
  });

  it("fails closed when the Convex authorization deadline expires", async () => {
    fetchMutation.mockRejectedValue(
      new Error("Personal podcast authorization timed out"),
    );

    const { GET } = await import("./route");
    const response = await GET(
      new NextRequest(
        `https://curiogarden.org/api/podcast/media/personal/episode-1?token=${VALID_FEED_TOKEN}`,
      ),
      { params: Promise.resolve({ episodeId: "episode-1" }) },
    );
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(body).toContain("Personal podcast audio is unavailable");
    expect(body).not.toContain("timed out");
    expectPrivateMediaHeaders(response);
    expect(upstreamFetch).not.toHaveBeenCalled();
  });
});
