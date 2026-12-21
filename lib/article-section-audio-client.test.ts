import { afterEach, describe, expect, it, vi } from "vitest";
import { edgeMp3, edgeSpeechResponse } from "../test-utils/edge-tts-audio";
import { generateArticleSectionAudioUrlWithMetadata } from "./article-section-audio-client";
import { getTtsMetadata, getTtsProfile } from "./tts-profile";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("generateArticleSectionAudioUrlWithMetadata", () => {
  it("requests canonical cached audio without sending browser-supplied text", async () => {
    const metadata = getTtsMetadata(getTtsProfile("edge"));
    const fetchMock = vi.fn().mockResolvedValue(edgeSpeechResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:section-audio");

    const result = await generateArticleSectionAudioUrlWithMetadata({
      slug: "The_Silmarillion",
      sectionKey: "summary",
      sourceHash: "source-hash",
    });

    expect(result).toEqual({ url: "blob:section-audio", metadata });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/article/audio/section");
    expect(JSON.parse(String(init.body))).toEqual({
      slug: "The_Silmarillion",
      sectionKey: "summary",
      sourceHash: "source-hash",
    });
    expect(String(init.body)).not.toContain("text");
  });

  it("rejects a historical Marin recording even when all its headers agree", async () => {
    const response = edgeSpeechResponse();
    response.headers.set("X-Curio-TTS-Provider", "openai");
    response.headers.set("X-Curio-TTS-Voice", "marin");
    response.headers.set("X-Curio-TTS-Model", "gpt-4o-mini-tts");
    response.headers.set(
      "X-Curio-TTS-Prompt-Version",
      "curio-warm-narrator-v1",
    );
    response.headers.set(
      "X-Curio-TTS-Cache-Key",
      "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3",
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const createUrl = vi.spyOn(URL, "createObjectURL");
    await expect(
      generateArticleSectionAudioUrlWithMetadata({
        slug: "The_Silmarillion",
        sectionKey: "summary",
        sourceHash: "source-hash",
      }),
    ).rejects.toThrow("incomplete");
    expect(createUrl).not.toHaveBeenCalled();
  });

  it.each(["missing metadata", "wrong voice", "short body", "bad frame"])(
    "never turns a section with %s into a reusable playback URL",
    async (fault) => {
      const bytes = edgeMp3();
      if (fault === "bad frame") bytes[144] = 0;
      const response = edgeSpeechResponse(bytes);
      if (fault === "missing metadata")
        response.headers.delete("X-Curio-TTS-Provider");
      if (fault === "wrong voice")
        response.headers.set("X-Curio-TTS-Voice", "en-US-GuyNeural");
      if (fault === "short body")
        response.headers.set("X-Curio-TTS-Audio-Bytes", "576");
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      const createUrl = vi
        .spyOn(URL, "createObjectURL")
        .mockReturnValue("blob:unusable");

      await expect(
        generateArticleSectionAudioUrlWithMetadata({
          slug: "The_Silmarillion",
          sectionKey: "summary",
          sourceHash: "source-hash",
        }),
      ).rejects.toThrow();
      expect(createUrl).not.toHaveBeenCalled();
    },
  );

  it("accepts a complete section larger than the 4 MiB per-request limit", async () => {
    const part = edgeMp3();
    const audio = new Uint8Array(15_000 * part.length);
    for (let offset = 0; offset < audio.length; offset += part.length) {
      audio.set(part, offset);
    }
    const response = edgeSpeechResponse(audio);
    response.headers.set("X-Curio-TTS-Audio-Bytes", String(audio.length));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    const createUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:long-section");

    await generateArticleSectionAudioUrlWithMetadata({
      slug: "The_Silmarillion",
      sectionKey: "summary",
      sourceHash: "source-hash",
    });
    expect(createUrl).toHaveBeenCalledWith(
      expect.objectContaining({ size: audio.length }),
    );
  });

  it.each([
    [409, "Article narration changed; refresh and try again."],
    [
      429,
      "New section audio is being requested too often. Try again in 58 seconds.",
    ],
    [
      503,
      "New section audio is temporarily unavailable. Try again in 60 seconds.",
    ],
  ] as const)(
    "surfaces the %i message for the player without an automatic retry",
    async (status, error) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(Response.json({ error }, { status })),
      );

      await expect(
        generateArticleSectionAudioUrlWithMetadata({
          slug: "The_Silmarillion",
          sectionKey: "summary",
          sourceHash: "stale",
        }),
      ).rejects.toThrow(error);
      expect(fetch).toHaveBeenCalledOnce();
    },
  );

  it("offers a retry for a gateway timeout without exposing its body", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("Provider diagnostic", { status: 504 }),
        ),
    );
    await expect(
      generateArticleSectionAudioUrlWithMetadata({
        slug: "The_Silmarillion",
        sectionKey: "summary",
        sourceHash: "source-hash",
      }),
    ).rejects.toThrow("Audio took too long to load. Please try again.");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(["headers", "body"])(
    "aborts a stalled canonical audio request while reading %s",
    async (stage) => {
      vi.useFakeTimers();
      vi.stubEnv("NEXT_PUBLIC_ARTICLE_SECTION_AUDIO_TIMEOUT_MS", "25");
      let signal: AbortSignal | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          signal = init?.signal ?? undefined;
          if (stage === "body") {
            return Promise.resolve(
              edgeSpeechResponse(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(edgeMp3());
                    signal?.addEventListener("abort", () =>
                      controller.error(signal?.reason),
                    );
                  },
                }),
              ),
            );
          }
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }),
      );

      const result = generateArticleSectionAudioUrlWithMetadata({
        slug: "The_Silmarillion",
        sectionKey: "summary",
        sourceHash: "source-hash",
      });
      const rejection = expect(result).rejects.toThrow(
        "Audio took too long to load. Please try again.",
      );
      await vi.advanceTimersByTimeAsync(25);

      expect(signal?.aborted).toBe(true);
      await rejection;
    },
  );

  it("uses direct Edge speech in local mode without a second article fetch", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "true");
    vi.stubEnv("NEXT_PUBLIC_EDGE_TTS_VOICE_ID", "en-US-GuyNeural");
    const fetchMock = vi.fn().mockResolvedValue(edgeSpeechResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:local-edge");

    await expect(
      generateArticleSectionAudioUrlWithMetadata({
        slug: "The_Silmarillion",
        sectionKey: "summary",
        sourceHash: "source-hash",
        localText: "Already fetched canonical local narration.",
      }),
    ).resolves.toMatchObject({
      url: "blob:local-edge",
      metadata: { provider: "edge" },
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/tts",
      expect.objectContaining({
        body: expect.stringContaining('"provider":"edge"'),
      }),
    );
  });
});
