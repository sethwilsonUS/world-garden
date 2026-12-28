import { normalizeTtsText } from "./tts-normalize";
import { createRequestDeadline, runWithAbortSignal } from "./request-deadline";
import { readEdgeTtsAudio } from "./edge-tts-audio";
import {
  ArticleNarrationChangedError,
  DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
  TTS_API_ROUTE,
  TtsTimeoutError,
  getClientTtsMaxWordsPerRequest,
  getClientTtsTimeoutMs,
  getServerTtsMaxWordsPerRequest,
  narrationClaims,
} from "./tts-contract";
import type { TtsMetadata } from "./tts-profile";

export const readTtsError = async (response: Response): Promise<Error> => {
  if (response.status === 504) {
    void response.body?.cancel().catch(() => {});
    return new TtsTimeoutError();
  }
  const body = await response.json().catch(() => null);
  return new Error(
    response.headers.get("Content-Type")?.includes("application/json") &&
      typeof body?.error === "string" &&
      body.error.trim()
      ? body.error
      : "Audio is unavailable. Please try again.",
  );
};

type TtsClientOptions = (
  | { apiBaseUrl?: undefined; signRequest?: never }
  | {
      apiBaseUrl: string;
      signRequest: (
        url: string,
        body: string,
        headers: Headers,
      ) => Promise<void>;
    }
) & {
  signal?: AbortSignal;
};

export type TtsAudioResult = {
  blob: Blob;
  metadata: TtsMetadata;
};

export type TtsAudioUrlResult = {
  url: string;
  metadata: TtsMetadata;
};

const DEFAULT_TTS_CHUNK_CONCURRENCY = 2;

const parsePositiveInt = (value: string | undefined): number | null => {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const getClientTtsChunkConcurrency = (): number =>
  parsePositiveInt(process.env.NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY) ??
  DEFAULT_TTS_CHUNK_CONCURRENCY;

const resolveTtsApiRoute = (apiBaseUrl?: string): string =>
  apiBaseUrl ? new URL(TTS_API_ROUTE, apiBaseUrl).toString() : TTS_API_ROUTE;

// edge-tts 7.4.2 splits XML-escaped UTF-8 at 4,096 bytes. Prefer our own
// sentence breaks over a second turn for a single trailing word.
const EDGE_TURN_BYTES = 4_096;
const encoder = new TextEncoder();
const edgeTurnBytes = (text: string) =>
  encoder.encode(
    text
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;"),
  ).length;

export const splitTtsTextIntoChunks = (
  text: string,
  maxWords = typeof window === "undefined"
    ? getServerTtsMaxWordsPerRequest()
    : getClientTtsMaxWordsPerRequest(),
): string[] => {
  const normalized = normalizeTtsText(text).trim();
  const limit = DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST;
  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    // Look one unit ahead so a word ending exactly on the limit still fits.
    const candidate = normalized.slice(start, start + limit + 1);
    const overTurnLimit = edgeTurnBytes(candidate) > EDGE_TURN_BYTES;
    let bytes = 0;
    let paragraphEnd = 0;
    let sentenceEnd = 0;
    let wordEnd = 0;
    let words = 0;
    for (const gap of candidate.matchAll(/\s+/g)) {
      const word = candidate.slice(wordEnd, gap.index);
      if (overTurnLimit) {
        // Include the previous gap. Leave unbroken tokens to the library
        // unless they also cross the app's hard UTF-16 limit.
        bytes += edgeTurnBytes(word);
        if (bytes > EDGE_TURN_BYTES && wordEnd > 0) break;
      }
      wordEnd = gap.index;
      if (/\n\s*\n/.test(gap[0])) paragraphEnd = wordEnd;
      if (/[.!?]["'”’)\]]*$/u.test(word)) sentenceEnd = wordEnd;
      words++;
      if (words === maxWords) break;
    }

    if (
      candidate.length <= limit &&
      words < maxWords &&
      (!overTurnLimit || !wordEnd)
    ) {
      chunks.push(candidate);
      break;
    }

    // Cut only at whitespace unless a single token is too long. Slice the
    // source directly so we never need to reconstruct punctuation or decimals.
    let end = paragraphEnd || sentenceEnd || wordEnd || limit;
    if ((candidate.codePointAt(end - 1) ?? 0) > 0xffff) end -= 1;
    chunks.push(candidate.slice(0, end));
    start += end;
    while (start < normalized.length && /\s/.test(normalized[start])) start++;
  }
  return chunks;
};

const fetchTtsChunk = async (
  text: string,
  options: TtsClientOptions,
): Promise<TtsAudioResult> => {
  const requestHeaders = new Headers({ "Content-Type": "application/json" });
  const deadline = createRequestDeadline(
    getClientTtsTimeoutMs(),
    new TtsTimeoutError(),
    options.signal,
  );
  try {
    return await runWithAbortSignal(deadline.signal, async () => {
      const url = resolveTtsApiRoute(options.apiBaseUrl);
      const body = JSON.stringify({ text, ...narrationClaims });
      await options.signRequest?.(url, body, requestHeaders);
      deadline.signal.throwIfAborted();
      const resp = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: requestHeaders,
        body,
        signal: deadline.signal,
      });

      if (resp.status === 409) {
        void resp.body?.cancel().catch(() => {});
        throw new ArticleNarrationChangedError();
      }
      if (!resp.ok) throw await readTtsError(resp);

      const { audio, metadata } = await readEdgeTtsAudio(resp);
      return { blob: new Blob([audio], { type: "audio/mpeg" }), metadata };
    });
  } finally {
    deadline.dispose();
  }
};

export const generateTtsAudioWithMetadata = async (
  { text }: { text: string },
  options?: TtsClientOptions,
): Promise<TtsAudioResult> => {
  const chunks = splitTtsTextIntoChunks(text);
  if (!chunks.length) throw new Error("Text is too short to generate audio");

  const results: TtsAudioResult[] = [];
  const workerCount = Math.min(getClientTtsChunkConcurrency(), chunks.length);
  const controller = new AbortController();
  const parent = options?.signal;
  parent?.throwIfAborted();
  const cancel = () => controller.abort(parent?.reason);
  parent?.addEventListener("abort", cancel, { once: true });

  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < chunks.length) {
      controller.signal.throwIfAborted();
      const index = nextIndex++;
      try {
        results[index] = await fetchTtsChunk(chunks[index], {
          ...options,
          signal: controller.signal,
        });
      } catch (error) {
        // Stop all in-flight and queued chunks. Python owns the retry budget.
        controller.abort(error);
        throw error;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: workerCount }, worker));
  } finally {
    parent?.removeEventListener("abort", cancel);
  }

  parent?.throwIfAborted();
  // Walk the requested sequence, since mapping over a sparse results array
  // could silently skip a missing chunk.
  const parts = chunks.map((_, index) => {
    const result = results[index];
    if (!result)
      throw new Error("The recording was incomplete. Please try again.");
    return result.blob;
  });
  return {
    blob:
      parts.length === 1 ? parts[0] : new Blob(parts, { type: "audio/mpeg" }),
    metadata: results[0].metadata,
  };
};

export const generateTtsAudioUrlWithMetadata = async (
  request: { text: string },
  options?: TtsClientOptions,
): Promise<TtsAudioUrlResult> => {
  const result = await generateTtsAudioWithMetadata(request, options);
  return {
    url: URL.createObjectURL(result.blob),
    metadata: result.metadata,
  };
};
