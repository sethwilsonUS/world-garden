import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { edgeMp3, edgeSpeechResponse } from "../test-utils/edge-tts-audio";
import { buildTtsMetadataHeaders, getTtsProfile } from "./tts-profile";
import {
  generateTtsAudio,
  generateTtsAudioWithMetadata,
  generateTtsAudioUrl,
  generateTtsAudioUrlWithMetadata,
  splitTtsTextIntoChunks,
} from "./tts-client";
import {
  DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
  DEFAULT_TTS_MAX_WORDS_PER_REQUEST,
  TTS_API_ROUTE,
} from "./tts-contract";

const makeWords = (prefix: string, count: number): string =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`).join(" ");

const countWords = (text: string): number =>
  text.split(/\s+/).filter(Boolean).length;
const legacyResponse = (voiceId = "marin") =>
  new Response(edgeMp3(), {
    headers: {
      "Content-Type": "audio/mpeg",
      ...buildTtsMetadataHeaders(getTtsProfile("openai", voiceId)),
    },
  });

describe("tts-client", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.stubEnv("TTS_MAX_WORDS_PER_REQUEST", undefined);
    vi.stubEnv("NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST", undefined);
    vi.stubEnv("NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS", undefined);
    vi.stubEnv("NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => edgeSpeechResponse()),
    );
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:tts-audio");
  });

  it.each([
    ["missing voice", "X-Curio-TTS-Voice", null],
    ["wrong narrator", "X-Curio-TTS-Voice", "en-US-GuyNeural"],
    ["wrong model", "X-Curio-TTS-Model", "unknown"],
    ["wrong prompt", "X-Curio-TTS-Prompt-Version", "edge-custom"],
    ["wrong normalization", "X-Curio-TTS-Norm-Version", "ttsNorm:2"],
    ["conflicting identity", "X-Curio-TTS-Cache-Key", "other-key"],
    ["missing byte count", "X-Curio-TTS-Audio-Bytes", null],
    ["truncated transfer", "X-Curio-TTS-Audio-Bytes", "576"],
    ["wrong media type", "Content-Type", "text/plain"],
  ])(
    "rejects a middle chunk with %s and never creates a URL",
    async (_, name, value) => {
      vi.stubEnv("NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST", "1");
      const incomplete = edgeSpeechResponse();
      if (value === null) incomplete.headers.delete(name);
      else incomplete.headers.set(name, value);
      vi.mocked(fetch)
        .mockResolvedValueOnce(edgeSpeechResponse())
        .mockResolvedValueOnce(incomplete)
        .mockResolvedValueOnce(edgeSpeechResponse());

      await expect(
        generateTtsAudioUrlWithMetadata({
          text: "first middle last",
          provider: "edge",
        }),
      ).rejects.toThrow(/^The recording was incomplete. Please try again[.]$/);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid frames with the advertised length, even on a single request", async () => {
    const bytes = edgeMp3();
    bytes[144] = 0;
    vi.mocked(fetch).mockResolvedValueOnce(edgeSpeechResponse(bytes));
    await expect(
      generateTtsAudio({ text: "Bad audio.", provider: "edge" }),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("discards the section when the final response fails after all advertised bytes", async () => {
    vi.stubEnv("NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST", "1");
    vi.stubEnv("NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY", "1");
    const lateFailure = new ReadableStream({
      start(controller) {
        controller.enqueue(edgeMp3());
      },
      pull(controller) {
        controller.error(new TypeError("Connection closed"));
      },
    });
    vi.mocked(fetch)
      .mockResolvedValueOnce(edgeSpeechResponse())
      .mockResolvedValueOnce(edgeSpeechResponse())
      .mockResolvedValueOnce(edgeSpeechResponse(lateFailure));

    await expect(
      generateTtsAudioUrlWithMetadata({
        text: "first middle last",
        provider: "edge",
      }),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("uses a single request when text is under the limit", async () => {
    const text =
      "This article summary is comfortably under the configured request limit.";

    const blob = await generateTtsAudio({ text, provider: "edge" });

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      TTS_API_ROUTE,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          text,
          provider: "edge",
          expectedTtsCacheKey:
            "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
        }),
      }),
    );
    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({
      text,
      provider: "edge",
      expectedTtsCacheKey:
        "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
    });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(edgeMp3());
  });

  it("forwards the requested voice and optimistic profile key", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(legacyResponse("cedar"));
    const text = "A profile-pinned narration request.";
    const expectedTtsCacheKey =
      "tts:openai:gpt-4o-mini-tts:cedar:curio-warm-narrator-v1:ttsNorm:3";

    await generateTtsAudio({
      text,
      provider: "openai",
      voiceId: "cedar",
      expectedTtsCacheKey,
    });

    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({
      text,
      voiceId: "cedar",
      provider: "openai",
      expectedTtsCacheKey,
    });
  });

  it("forwards a strict fallback policy to every TTS chunk", async () => {
    process.env.NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST = "2";
    vi.mocked(fetch).mockImplementation(async () => legacyResponse());
    await generateTtsAudio({
      text: "A trusted background narration request continues.",
      provider: "openai",
      fallbackPolicy: "forbid",
    });

    const requestBodies = vi
      .mocked(fetch)
      .mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(requestBodies).toHaveLength(3);
    expect(requestBodies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "openai",
          fallbackPolicy: "forbid",
        }),
      ]),
    );
    expect(
      requestBodies.every((body) => body.fallbackPolicy === "forbid"),
    ).toBe(true);
  });

  it("chunks oversized text into bounded requests and combines the audio", async () => {
    const text = [
      makeWords("alpha", 700),
      makeWords("beta", 650),
      makeWords("gamma", 300),
    ].join("\n\n");

    const blob = await generateTtsAudio({ text, provider: "edge" });
    const calls = vi.mocked(fetch).mock.calls;

    expect(calls.length).toBeGreaterThan(3);

    const requestBodies = calls.map(
      ([, init]) => JSON.parse(String(init?.body)) as { text: string },
    );

    for (const body of requestBodies) {
      expect(countWords(body.text)).toBeLessThanOrEqual(
        DEFAULT_TTS_MAX_WORDS_PER_REQUEST,
      );
      expect(body.text.length).toBeLessThanOrEqual(
        DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
      );
    }

    expect(requestBodies.flatMap((body) => body.text.split(/\s+/))).toEqual(
      text.split(/\s+/),
    );
    expect(blob.size).toBe(requestBodies.length * 288);
  });

  it("fetches chunks with concurrency 2 while preserving output order", async () => {
    process.env.NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST = "2";
    process.env.NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY = "2";

    const releases: Array<{ text: string; resolve: () => void }> = [];
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const request = JSON.parse(String(init?.body)) as { text: string };
        calls.push(request.text);
        active += 1;
        maxActive = Math.max(maxActive, active);

        await new Promise<void>((resolve) => {
          releases.push({ text: request.text, resolve });
        });

        active -= 1;
        const audio = edgeMp3();
        audio[287] = request.text.charCodeAt(0);
        return edgeSpeechResponse(audio);
      }),
    );

    const pending = generateTtsAudio({
      text: "one two three four five six seven eight",
      provider: "edge",
    });

    const waitForReleases = async (count: number) => {
      await vi.waitFor(() => expect(releases).toHaveLength(count));
    };

    await waitForReleases(2);
    releases[1]?.resolve();
    await waitForReleases(3);
    releases[2]?.resolve();
    await waitForReleases(4);
    releases[3]?.resolve();
    releases[0]?.resolve();

    const blob = await pending;

    expect(maxActive).toBe(2);
    expect(calls).toEqual(["one two", "three four", "five six", "seven eight"]);
    const audio = new Uint8Array(await blob.arrayBuffer());
    expect(audio.length).toBe(4 * 288);
    expect([audio[287], audio[575], audio[863], audio[1151]]).toEqual([
      111,
      116,
      102,
      115, // o, t, f, s
    ]);
  });

  it("splits sentence-free text without exceeding either request limit", () => {
    const text = makeWords("word", 2505);

    const chunks = splitTtsTextIntoChunks(text);

    expect(chunks.every((chunk) => countWords(chunk) <= 800)).toBe(true);
    expect(chunks.every((chunk) => chunk.length <= 4_096)).toBe(true);
    expect(chunks.join(" ")).toBe(text);
  });

  it("keeps the exact request limits and splits at the next word or UTF-16 unit", () => {
    const words = "a ".repeat(799) + "b";
    const token = "🌿".repeat(2_048);
    expect(splitTtsTextIntoChunks(words)).toEqual([words]);
    expect(splitTtsTextIntoChunks(words + " c")).toEqual([words, "c"]);
    expect(splitTtsTextIntoChunks(token)).toEqual([token]);
    expect(splitTtsTextIntoChunks(token + "x")).toEqual([token, "x"]);
  });

  it("avoids leaving a final word in a separate Edge turn after XML escaping", () => {
    const first = "a".repeat(3_800) + ".";
    const second = "É".repeat(140) + " & London.";
    // 3,801 + 1 + 280 + 1 + 5 (&amp;) + 1 + 7 = 4,096 UTF-8 bytes.
    const exact = first + " " + second;
    expect(splitTtsTextIntoChunks(exact)).toEqual([exact]);
    expect(splitTtsTextIntoChunks(exact + "!")).toEqual([first, second + "!"]);
  });

  it("keeps Unicode pairs intact across repeated cuts in an unbroken token", () => {
    const part = "é".repeat(4_095);
    const next = "🌿" + "界".repeat(4_093);
    const tail = "🌿!";
    expect(splitTtsTextIntoChunks(part + next + tail)).toEqual([
      part,
      next,
      tail,
    ]);
  });

  it("hard-splits a single token at the character limit", () => {
    const text = "a".repeat(DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST + 1);

    const chunks = splitTtsTextIntoChunks(text);

    expect(chunks.map((chunk) => chunk.length)).toEqual([
      DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
      1,
    ]);
    expect(chunks.join("")).toBe(text);
  });

  it("keeps punctuation, names and decimals with their words across paragraphs", () => {
    const text = [
      "…Dr. Rivera told Zoë, “It’s 3.14, not 3.15!” Then 李 smiled.",
      "“Really?!” asked María. Aria read the last line.",
    ].join("\n\n");

    expect(splitTtsTextIntoChunks(text, 7)).toEqual([
      "…Doctor Rivera told Zoë, “It’s 3.14, not",
      "3.15!” Then 李 smiled.",
      "“Really?!” asked María.",
      "Aria read the last line.",
    ]);
  });

  it("prefers sentence boundaries when the combined text exceeds the character limit", () => {
    const firstSentence = `${"a".repeat(2_200)}.`;
    const secondSentence = `${"b".repeat(2_200)}.`;

    expect(
      splitTtsTextIntoChunks(`${firstSentence} ${secondSentence}`),
    ).toEqual([firstSentence, secondSentence]);
  });

  it("prefers paragraph boundaries when the combined text exceeds the character limit", () => {
    const firstParagraph = "a".repeat(3_000);
    const secondParagraph = "b".repeat(3_000);

    expect(
      splitTtsTextIntoChunks(`${firstParagraph}\n\n${secondParagraph}`),
    ).toEqual([firstParagraph, secondParagraph]);
  });

  it("keeps multi-word chunks within both request limits", () => {
    const text = Array.from({ length: 600 }, () => "abcdefghij").join(" ");

    const chunks = splitTtsTextIntoChunks(text);

    expect(chunks.length).toBeGreaterThan(1);
    expect(
      chunks.every(
        (chunk) =>
          chunk.length <= DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST &&
          countWords(chunk) <= DEFAULT_TTS_MAX_WORDS_PER_REQUEST,
      ),
    ).toBe(true);
    expect(chunks.join(" ")).toBe(text);
  });

  it("hard-splits an oversized sentence before packing nearby sentences", () => {
    const longSentence = `${Array.from({ length: 600 }, () => "abcdefghij").join(" ")}.`;
    const text = `${longSentence} A short closing sentence.`;

    const chunks = splitTtsTextIntoChunks(text);

    expect(chunks.every((chunk) => countWords(chunk) <= 800)).toBe(true);
    expect(chunks.every((chunk) => chunk.length <= 4_096)).toBe(true);
    expect(chunks.join(" ")).toBe(text);
  });

  it("honors the same server-side word override as the speech endpoints", () => {
    vi.stubEnv("TTS_MAX_WORDS_PER_REQUEST", "2");
    vi.stubEnv("NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST", "5");
    expect(splitTtsTextIntoChunks("one two three four five")).toEqual([
      "one two",
      "three four",
      "five",
    ]);
  });

  it("honors a lower env-configured chunk limit", () => {
    process.env.NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST = "400";

    const chunks = splitTtsTextIntoChunks(makeWords("word", 1001));

    expect(chunks.map(countWords)).toEqual([400, 400, 201]);
  });

  it("creates an object URL from the generated audio blob", async () => {
    const url = await generateTtsAudioUrl({
      text: "This article summary is comfortably under the configured request limit.",
      provider: "edge",
    });

    expect(url).toBe("blob:tts-audio");
    expect(URL.createObjectURL).toHaveBeenCalledOnce();
  });

  it("preserves an authentication fallback reason from the TTS route", async () => {
    const response = edgeSpeechResponse();
    response.headers.set("X-Curio-TTS-Fallback", "true");
    response.headers.set("X-Curio-TTS-Fallback-Reason", "openai_auth");
    vi.mocked(fetch).mockResolvedValueOnce(response);

    const result = await generateTtsAudioWithMetadata({
      text: "This article summary is comfortably under the configured request limit.",
      provider: "openai",
    });

    expect(result.metadata.provider).toBe("edge");
    expect(result.fallbackReason).toBe("openai_auth");
  });

  it("forwards extra request headers when provided", async () => {
    const headersSeen: Headers[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        headersSeen.push(new Headers(init?.headers));
        return edgeSpeechResponse();
      }),
    );

    await generateTtsAudioWithMetadata(
      {
        text: "This article summary is comfortably under the configured request limit.",
        provider: "edge",
      },
      {
        headers: {
          "X-Curio-TTS-Quota-Bypass": "internal-secret",
        },
      },
    );

    expect(headersSeen[0]?.get("Content-Type")).toBe("application/json");
    expect(headersSeen[0]?.get("X-Curio-TTS-Quota-Bypass")).toBe(
      "internal-secret",
    );
  });

  it("aborts slow client-side TTS requests after the configured timeout", async () => {
    vi.useFakeTimers();
    process.env.NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS = "25";

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal | undefined;
        return new Promise<Response>((resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(
              new DOMException("The operation was aborted.", "AbortError"),
            );
          });
          setTimeout(() => {
            resolve(
              new Response("audio", {
                status: 200,
                headers: { "Content-Type": "audio/mpeg" },
              }),
            );
          }, 100);
        });
      }),
    );

    const pending = generateTtsAudioWithMetadata({
      text: "This article summary is comfortably under the configured request limit.",
      provider: "edge",
    });
    const rejection = expect(pending).rejects.toThrow(
      "Audio took too long to load. Please try again.",
    );

    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    vi.useRealTimers();
  });

  it.each([200, 500])(
    "keeps the timeout active while reading a stalled %s response body",
    async (status) => {
      vi.useFakeTimers();
      process.env.NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS = "25";
      let requestSignal: AbortSignal | undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, init) => {
          requestSignal = init.signal;
          return new Response(
            new ReadableStream({
              start(controller) {
                requestSignal?.addEventListener(
                  "abort",
                  () => controller.error(requestSignal?.reason),
                  { once: true },
                );
              },
            }),
            { status, headers: edgeSpeechResponse().headers },
          );
        }),
      );
      const pending = generateTtsAudioWithMetadata({
        text: "An article summary.",
        provider: "edge",
      });
      const rejection = expect(pending).rejects.toThrow(
        "Audio took too long to load. Please try again.",
      );
      await vi.advanceTimersByTimeAsync(25);
      await rejection;
      expect(requestSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    },
  );

  it("cancels peers and leaves queued speech untouched when the middle chunk is missing", async () => {
    vi.stubEnv("NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST", "1");
    const parent = new AbortController();
    let peer: AbortSignal | null | undefined;
    vi.mocked(fetch)
      .mockImplementationOnce((_url, init) => {
        peer = init?.signal;
        return new Promise((_resolve, reject) => {
          peer?.addEventListener("abort", () => reject(peer?.reason));
        });
      })
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    try {
      await expect(
        generateTtsAudioUrlWithMetadata(
          { text: "first middle last", provider: "edge" },
          { signal: parent.signal },
        ),
      ).rejects.toThrow();
      expect(peer?.aborted).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    } finally {
      parent.abort();
    }
  });

  it("cancels an active body read and does not start queued chunks when its parent aborts", async () => {
    vi.useFakeTimers();
    process.env.NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST = "2";
    process.env.NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY = "1";
    const parent = new AbortController();
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) => {
        requestSignal = init.signal;
        return edgeSpeechResponse(
          new ReadableStream({
            start(controller) {
              requestSignal?.addEventListener(
                "abort",
                () => controller.error(requestSignal?.reason),
                { once: true },
              );
            },
          }),
        );
      }),
    );
    const pending = generateTtsAudioWithMetadata(
      { text: "One two three four five six.", provider: "edge" },
      { signal: parent.signal },
    );
    const rejection = expect(pending).rejects.toThrow("Warm deadline reached");
    await vi.advanceTimersByTimeAsync(0);
    parent.abort(new Error("Warm deadline reached"));
    await rejection;
    expect(requestSignal?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("keeps the JSON content type authoritative when forwarding headers", async () => {
    const headersSeen: Headers[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        headersSeen.push(new Headers(init?.headers));
        return edgeSpeechResponse();
      }),
    );

    await generateTtsAudioWithMetadata(
      {
        text: "This article summary is comfortably under the configured request limit.",
        provider: "edge",
      },
      {
        headers: {
          "Content-Type": "text/plain",
          "X-Curio-TTS-Quota-Bypass": "internal-secret",
        },
      },
    );

    expect(headersSeen[0]?.get("Content-Type")).toBe("application/json");
    expect(headersSeen[0]?.get("X-Curio-TTS-Quota-Bypass")).toBe(
      "internal-secret",
    );
  });

  it("rejects a voice switch without replaying any chunk", async () => {
    vi.stubEnv("NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST", "1");
    const fallback = edgeSpeechResponse();
    fallback.headers.set("X-Curio-TTS-Fallback", "true");
    fallback.headers.set("X-Curio-TTS-Fallback-Reason", "openai_auth");
    vi.mocked(fetch)
      .mockResolvedValueOnce(legacyResponse())
      .mockResolvedValueOnce(fallback);

    await expect(
      generateTtsAudioWithMetadata({
        text: "one two",
        provider: "openai",
      }),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("creates an object URL with verified metadata", async () => {
    const result = await generateTtsAudioUrlWithMetadata({
      text: "An article summary.",
      provider: "edge",
    });

    expect(result.url).toBe("blob:tts-audio");
    expect(result.metadata).toEqual({
      provider: "edge",
      model: "edge-tts",
      voiceId: "en-US-AriaNeural",
      promptVersion: "edge-default",
      ttsNormVersion: "ttsNorm:3",
      ttsCacheKey: "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
    });
  });

  it("keeps a useful retry wait without a chunk number or word count", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({ error: "Try again in 42 seconds." }, { status: 429 }),
    );
    await expect(
      generateTtsAudio({ text: "Please read.", provider: "edge" }),
    ).rejects.toThrow(/^Try again in 42 seconds[.]$/);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["HTML", new Response("<html>Bad gateway</html>", { status: 502 })],
    [
      "invalid JSON",
      Response.json({ error: { message: "private" } }, { status: 502 }),
    ],
  ] as const)(
    "keeps upstream %s out of reader error messages",
    async (_, response) => {
      vi.mocked(fetch).mockResolvedValueOnce(response);
      await expect(
        generateTtsAudio({ text: "Please read.", provider: "edge" }),
      ).rejects.toThrow(/^Audio is unavailable. Please try again[.]$/);
    },
  );
});
