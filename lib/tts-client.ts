import { normalizeTtsText } from "./tts-normalize";
import { createRequestDeadline, runWithAbortSignal } from "./request-deadline";
import { readEdgeTtsAudio } from "./edge-tts-audio";
import { concatenateMp3Blobs } from "./audio-metadata";
import {
  DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
  TTS_API_ROUTE,
  getClientTtsMaxWordsPerRequest,
  getServerTtsMaxWordsPerRequest,
  type TtsGenerationRequest,
} from "./tts-contract";
import {
  getTtsProfile,
  isTtsMetadataValid,
  parseTtsFallbackReason,
  parseTtsMetadataFromHeaders,
  type TtsMetadata,
  type TtsFallbackReason,
} from "./tts-profile";

export const readTtsError = async (response: Response): Promise<Error> => {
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
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

type SingleTtsAudioResult = TtsAudioResult & { usedFallback: boolean };

export type TtsAudioResult = {
  blob: Blob;
  metadata: TtsMetadata;
  fallbackReason?: TtsFallbackReason;
};

export type TtsAudioUrlResult = {
  url: string;
  metadata: TtsMetadata;
  fallbackReason?: TtsFallbackReason;
};

const DEFAULT_TTS_CLIENT_TIMEOUT_MS = 65_000;
const DEFAULT_TTS_CHUNK_CONCURRENCY = 2;

const parsePositiveInt = (value: string | undefined): number | null => {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const getClientTtsTimeoutMs = (): number =>
  parsePositiveInt(process.env.NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS) ??
  DEFAULT_TTS_CLIENT_TIMEOUT_MS;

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

const fetchSingleTtsAudioWithMetadata = async (
  {
    text,
    voiceId,
    provider,
    fallbackPolicy,
    expectedTtsCacheKey,
  }: TtsGenerationRequest,
  options?: TtsClientOptions,
): Promise<SingleTtsAudioResult> => {
  const requestHeaders = new Headers(options?.headers);
  requestHeaders.set("Content-Type", "application/json");
  const timeoutMs = getClientTtsTimeoutMs();
  const deadline = createRequestDeadline(
    timeoutMs,
    "Audio took too long to load. Please try again.",
    options?.signal,
  );
  try {
    return await runWithAbortSignal(deadline.signal, async () => {
      const url = resolveTtsApiRoute(options?.apiBaseUrl);
      const body = JSON.stringify({
        text,
        ...(voiceId ? { voiceId } : {}),
        ...(provider ? { provider } : {}),
        ...(fallbackPolicy ? { fallbackPolicy } : {}),
        ...(expectedTtsCacheKey ? { expectedTtsCacheKey } : {}),
      });
      if (options?.signRequest)
        await options.signRequest(url, body, requestHeaders);
      const resp = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: requestHeaders,
        body,
        signal: deadline.signal,
      });

      if (!resp.ok) throw await readTtsError(resp);

      const headers = resp.headers;
      const usedFallback = headers.get("X-Curio-TTS-Fallback") === "true";
      const fallbackReason = parseTtsFallbackReason(
        headers.get("X-Curio-TTS-Fallback-Reason"),
      );
      if (
        provider === "edge" ||
        headers.get("X-Curio-TTS-Provider") === "edge"
      ) {
        const { audio, metadata } = await readEdgeTtsAudio(resp);
        return {
          blob: new Blob([audio], { type: "audio/mpeg" }),
          metadata,
          usedFallback,
          fallbackReason,
        };
      }

      const metadata = parseTtsMetadataFromHeaders(headers);
      const blob = await resp.blob();
      if (!metadata || blob.size === 0) {
        throw new Error("The recording was incomplete. Please try again.");
      }
      return { blob, metadata, usedFallback, fallbackReason };
    });
  } finally {
    deadline.dispose();
  }
};

export const generateTtsAudioWithMetadata = async (
  { text, ...request }: TtsGenerationRequest,
  options?: TtsClientOptions,
): Promise<TtsAudioResult> => {
  const chunks = splitTtsTextIntoChunks(text);
  if (!chunks.length) throw new Error("Text is too short to generate audio");

  const expectedTtsCacheKey =
    request.expectedTtsCacheKey ??
    getTtsProfile(request.provider, request.voiceId).ttsCacheKey;
  const results: SingleTtsAudioResult[] = [];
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
        const result = await fetchSingleTtsAudioWithMetadata(
          { ...request, text: chunks[index], expectedTtsCacheKey },
          { ...options, signal: controller.signal },
        );
        const singleFallback =
          chunks.length === 1 &&
          request.provider === "openai" &&
          request.fallbackPolicy !== "forbid" &&
          result.usedFallback &&
          result.metadata.provider === "edge";
        if (
          !singleFallback &&
          (result.usedFallback ||
            result.metadata.provider !== request.provider ||
            result.metadata.ttsCacheKey !== expectedTtsCacheKey ||
            !isTtsMetadataValid(result.metadata))
        ) {
          throw new Error("The narrator changed. Refresh the page to listen.");
        }
        results[index] = result;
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
  const { metadata, fallbackReason } = results[0];
  let blob = parts[0];
  if (parts.length > 1) {
    blob =
      request.provider === "edge"
        ? new Blob(parts, { type: "audio/mpeg" })
        : await concatenateMp3Blobs(parts, { stripId3Tags: "leading" });
    parent?.throwIfAborted();
  }
  return { blob, metadata, ...(fallbackReason ? { fallbackReason } : {}) };
};

export const generateTtsAudio = async (
  request: TtsGenerationRequest,
  options?: TtsClientOptions,
): Promise<Blob> => (await generateTtsAudioWithMetadata(request, options)).blob;

export const generateTtsAudioUrl = async (
  request: TtsGenerationRequest,
  options?: TtsClientOptions,
): Promise<string> =>
  URL.createObjectURL(await generateTtsAudio(request, options));

export const generateTtsAudioUrlWithMetadata = async (
  request: TtsGenerationRequest,
  options?: TtsClientOptions,
): Promise<TtsAudioUrlResult> => {
  const result = await generateTtsAudioWithMetadata(request, options);
  return {
    url: URL.createObjectURL(result.blob),
    metadata: result.metadata,
    ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
  };
};
