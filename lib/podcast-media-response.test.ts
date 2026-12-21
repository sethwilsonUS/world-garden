import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  buildPodcastDownloadFilename,
  createPodcastAttachmentResponse,
  createPodcastInlineResponse,
  isPodcastDownloadRequest,
} from "@/lib/podcast-media-response";

describe("buildPodcastDownloadFilename", () => {
  it("adds an mp3 extension when missing", () => {
    expect(
      buildPodcastDownloadFilename("Featured Article", "fallback.mp3"),
    ).toBe("Featured Article.mp3");
  });

  it("removes unsafe filename characters", () => {
    expect(buildPodcastDownloadFilename('A/B:C*D?"', "fallback.mp3")).toBe(
      "ABCD.mp3",
    );
  });

  it("falls back when the title sanitizes to empty", () => {
    expect(buildPodcastDownloadFilename("////", "fallback.mp3")).toBe(
      "fallback.mp3",
    );
  });
});

describe("isPodcastDownloadRequest", () => {
  it("returns true when the download flag is present", () => {
    const request = new NextRequest("https://example.com/audio?download=1");
    expect(isPodcastDownloadRequest(request)).toBe(true);
  });

  it("returns false when the download flag is absent", () => {
    const request = new NextRequest("https://example.com/audio");
    expect(isPodcastDownloadRequest(request)).toBe(false);
  });
});

describe("createPodcastAttachmentResponse", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns an attachment response with audio headers", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("audio-data", {
        headers: {
          "Content-Length": "10",
          "Content-Type": "audio/mpeg",
        },
      }),
    );

    const response = await createPodcastAttachmentResponse({
      audioUrl: "https://example.com/audio.mp3",
      title: "Featured Article",
      fallbackFilename: "fallback.mp3",
      request: new NextRequest("https://example.com/download?download=1"),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="Featured Article.mp3"',
    );
    expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(response.headers.get("Vary")).toBe("Range");
    expect(await response.text()).toBe("audio-data");
  });

  it("normalizes private account-owned storage media to MP3", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("private-audio", {
        headers: {
          "Content-Type": "application/vnd.curiogarden.account-audio",
        },
      }),
    );

    const response = await createPodcastAttachmentResponse({
      audioUrl: "https://example.com/private-audio",
      title: "Private Article",
      fallbackFilename: "fallback.mp3",
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/download?download=1"),
    });

    expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
  });

  it("supports private cache policy for authenticated audio downloads", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("audio-data", {
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    const response = await createPodcastAttachmentResponse({
      audioUrl: "https://example.com/private-audio.mp3",
      title: "Private Article",
      fallbackFilename: "fallback.mp3",
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/download?download=1"),
    });

    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("proxies private inline audio and forwards only the byte range", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("partial-audio", {
        status: 206,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Length": "13",
          "Content-Range": "bytes 10-22/100",
          "Content-Type": "audio/mpeg",
        },
      }),
    );
    const request = new NextRequest("https://example.com/private-audio", {
      headers: {
        Authorization: "Bearer never-forward-this",
        Cookie: "session=never-forward-this",
        Range: "bytes=10-",
      },
    });

    const response = await createPodcastInlineResponse({
      audioUrl: "https://storage.example/private.mp3",
      cacheControl: "private, no-store",
      request,
    });

    expect(response.status).toBe(206);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Content-Range")).toBe("bytes 10-22/100");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.get("Content-Disposition")).toBeNull();
    expect(await response.text()).toBe("partial-audio");

    const [, init] = fetchSpy.mock.calls[0];
    expect(init).toEqual(
      expect.objectContaining({ cache: "no-store", method: "GET" }),
    );
    const forwardedHeaders = new Headers(init?.headers);
    expect(forwardedHeaders.get("Range")).toBe("bytes=10-");
    expect(forwardedHeaders.get("Authorization")).toBeNull();
    expect(forwardedHeaders.get("Cookie")).toBeNull();
  });

  it("proxies private HEAD requests without a response body", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, {
        headers: {
          "Content-Length": "100",
          "Content-Type": "audio/mpeg",
        },
      }),
    );

    const response = await createPodcastInlineResponse({
      audioUrl: "https://storage.example/private.mp3",
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/private-audio", {
        method: "HEAD",
      }),
    });

    expect(response.body).toBeNull();
    expect(fetchSpy.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ method: "HEAD" }),
    );
  });

  it.each([
    "bytes=-0",
    "bytes=5-",
    "bytes=9007199254740993-",
    "bytes=3-2",
    "bytes=-",
    "bytes=invalid",
    "bytes=0-1,3-4",
  ])("rejects %s without fetching the authorized file", async (Range) => {
    const upstream = vi.spyOn(globalThis, "fetch");
    const response = await createPodcastInlineResponse({
      audioUrl: "https://storage.example/private.mp3",
      byteLength: 5,
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/audio", {
        headers: { Range },
      }),
    });
    expect(upstream).not.toHaveBeenCalled();
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */5");
    expect(response.body).toBeNull();
  });

  it.each([
    ["bytes=-9", "0-4", "hello"],
    ["bytes=-9007199254740993", "0-4", "hello"],
    ["bytes=2-99", "2-4", "llo"],
    ["bytes=2-9007199254740993", "2-4", "llo"],
    ["bytes=0-0", "0-0", "h"],
  ])("bounds %s to one request for %s", async (Range, offsets, body) => {
    const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, {
        status: 206,
        headers: {
          "Content-Range": `bytes ${offsets}/5`,
          "Content-Length": String(body.length),
        },
      }),
    );
    const response = await createPodcastInlineResponse({
      audioUrl: "https://storage.example/private.mp3",
      byteLength: 5,
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/audio", {
        headers: { Range },
      }),
    });
    expect(upstream).toHaveBeenCalledOnce();
    expect(new Headers(upstream.mock.calls[0][1]?.headers).get("Range")).toBe(
      `bytes=${offsets}`,
    );
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe(`bytes ${offsets}/5`);
    expect(await response.text()).toBe(body);
  });

  it("rejects inconsistent storage lengths without forwarding an error body", async () => {
    const cancel = vi.fn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new ReadableStream({ cancel }), {
        status: 206,
        headers: { "Content-Range": "bytes 1-3/5", "Content-Length": "4" },
      }),
    );
    await expect(
      createPodcastInlineResponse({
        audioUrl: "https://storage.example/private.mp3",
        cacheControl: "private, no-store",
        request: new NextRequest("https://example.com/audio", {
          headers: { Range: "bytes=1-3" },
        }),
      }),
    ).rejects.toThrow("Invalid podcast audio range response");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("uses a bounded, credential-free HEAD only to resolve a legacy suffix", async () => {
    const upstream = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(null, { headers: { "Content-Length": "100" } }),
      )
      .mockResolvedValueOnce(
        new Response("tail", {
          status: 206,
          headers: {
            "Content-Range": "bytes 96-99/100",
            "Content-Length": "4",
          },
        }),
      );
    const response = await createPodcastAttachmentResponse({
      audioUrl: "https://storage.example/private.mp3",
      title: "Mars",
      fallbackFilename: "episode.mp3",
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/download", {
        headers: { Range: "bytes=-4", Authorization: "private" },
      }),
    });
    expect(upstream).toHaveBeenCalledTimes(2);
    const head = upstream.mock.calls[0][1];
    expect(head).toMatchObject({
      method: "HEAD",
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    expect([...new Headers(head?.headers)]).toEqual([]);
    const get = upstream.mock.calls[1][1];
    expect(get?.method).toBe("GET");
    expect([...new Headers(get?.headers)]).toEqual([["range", "bytes=96-99"]]);
    expect(response.status).toBe(206);
    expect(await response.text()).toBe("tail");
  });

  it("turns an inverted storage 206 beyond EOF into a bodyless private 416", async () => {
    const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("private storage error", {
        status: 206,
        headers: {
          "Content-Range": "bytes 5866304-5866293/5866294",
          "Content-Length": "0",
        },
      }),
    );
    const response = await createPodcastInlineResponse({
      audioUrl: "https://storage.example/older.mp3",
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/audio", {
        headers: { Range: "bytes=5866304-" },
      }),
    });
    expect(upstream).toHaveBeenCalledOnce();
    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */5866294");
    expect(response.headers.get("Content-Length")).toBeNull();
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.body).toBeNull();
  });

  it("preserves an unsatisfiable range response without caching it", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, {
        status: 416,
        headers: {
          "Accept-Ranges": "bytes",
          "Content-Range": "bytes */100",
        },
      }),
    );

    const response = await createPodcastInlineResponse({
      audioUrl: "https://storage.example/private.mp3",
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/private-audio", {
        headers: { Range: "bytes=500-" },
      }),
    });

    expect(response.status).toBe(416);
    expect(response.headers.get("Content-Range")).toBe("bytes */100");
    expect(response.headers.get("Accept-Ranges")).toBe("bytes");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("Range");
  });

  it("aborts an upstream handshake that exceeds its bounded timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Timed out", "AbortError")),
            { once: true },
          );
        }),
    );

    const responsePromise = createPodcastInlineResponse({
      audioUrl: "https://storage.example/private.mp3",
      cacheControl: "private, no-store",
      request: new NextRequest("https://example.com/private-audio"),
      upstreamTimeoutMs: 25,
    });
    const rejection = expect(responsePromise).rejects.toMatchObject({
      name: "AbortError",
    });

    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });
});
