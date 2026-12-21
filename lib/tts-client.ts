import { normalizeTtsText } from "./tts-normalize";
import { createRequestDeadline, runWithAbortSignal } from "./request-deadline";
import { readEdgeTtsAudio } from "./edge-tts-audio";
import { concatenateMp3Blobs } from "./audio-metadata";
import {
  DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
  TTS_API_ROUTE,
  TTS_MIN_TEXT_LENGTH,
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
  type TtsProvider,
} from "./tts-profile";

type TtsErrorBody = {
  error?: string;
};

type TtsClientOptions = {
  apiBaseUrl?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

type SingleTtsAudioResult = {
  blob: Blob;
  metadata: TtsMetadata;
  usedFallback: boolean;
  fallbackReason?: TtsFallbackReason;
};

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
      const resp = await fetch(resolveTtsApiRoute(options?.apiBaseUrl), {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          text,
          ...(voiceId ? { voiceId } : {}),
          ...(provider ? { provider } : {}),
          ...(fallbackPolicy ? { fallbackPolicy } : {}),
          ...(expectedTtsCacheKey ? { expectedTtsCacheKey } : {}),
        }),
        signal: deadline.signal,
      });

      if (!resp.ok) {
        const contentType = resp.headers.get("content-type") ?? "unknown";
        const bodyText = await resp.text().catch(() => "");

        if (contentType.includes("application/json")) {
          let body: TtsErrorBody | null = null;
          try {
            body = JSON.parse(bodyText) as TtsErrorBody;
          } catch {
            // Fall through to the structured fallback below.
          }

          if (body?.error?.trim()) {
            throw new Error(body.error);
          }
        }

        throw new Error("Audio is unavailable. Please try again.");
      }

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

const generateTtsAudioForChunks = async ({
  chunks,
  voiceId,
  provider,
  fallbackPolicy,
  expectedTtsCacheKey,
  options,
}: {
  chunks: string[];
  voiceId?: string;
  provider: TtsProvider;
  fallbackPolicy?: TtsGenerationRequest["fallbackPolicy"];
  expectedTtsCacheKey: string;
  options?: TtsClientOptions;
}): Promise<TtsAudioResult> => {
  const fetchChunkResults = async (): Promise<SingleTtsAudioResult[]> => {
    const results: SingleTtsAudioResult[] = new Array(chunks.length);
    const workerCount = Math.min(getClientTtsChunkConcurrency(), chunks.length);
    let nextIndex = 0;
    const controller = new AbortController();
    const parent = options?.signal;
    parent?.throwIfAborted();
    const cancel = () => controller.abort(parent?.reason);
    parent?.addEventListener("abort", cancel, { once: true });

    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < chunks.length) {
        controller.signal.throwIfAborted();
        const index = nextIndex;
        nextIndex += 1;
        const chunk = chunks[index];

        try {
          const result = await fetchSingleTtsAudioWithMetadata(
            {
              text: chunk,
              voiceId,
              provider,
              fallbackPolicy,
              expectedTtsCacheKey,
            },
            { ...options, signal: controller.signal },
          );
          const singleFallback =
            chunks.length === 1 &&
            provider === "openai" &&
            fallbackPolicy !== "forbid" &&
            result.usedFallback &&
            result.metadata.provider === "edge";
          if (
            !singleFallback &&
            (result.usedFallback ||
              result.metadata.provider !== provider ||
              result.metadata.ttsCacheKey !== expectedTtsCacheKey ||
              !isTtsMetadataValid(result.metadata))
          ) {
            throw new Error(
              "The narrator changed. Refresh the page to listen.",
            );
          }
          results[index] = result;
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      }
    });

    try {
      await Promise.all(workers);
      return results;
    } finally {
      parent?.removeEventListener("abort", cancel);
    }
  };

  const results = await fetchChunkResults();
  options?.signal?.throwIfAborted();
  if (
    results.length !== chunks.length ||
    results.findIndex((result) => !result) !== -1
  ) {
    throw new Error("The recording was incomplete. Please try again.");
  }
  if (results.length === 1) {
    const { blob, metadata, fallbackReason } = results[0];
    return { blob, metadata, ...(fallbackReason ? { fallbackReason } : {}) };
  }

  const parts = results.map((result) => result.blob);
  const blob =
    provider === "edge"
      ? new Blob(parts, { type: "audio/mpeg" })
      : await concatenateMp3Blobs(parts, { stripId3Tags: "leading" });
  options?.signal?.throwIfAborted();
  return { blob, metadata: results[0].metadata };
};

export const generateTtsAudio = async (
  {
    text,
    voiceId,
    provider,
    fallbackPolicy,
    expectedTtsCacheKey,
  }: TtsGenerationRequest,
  options?: TtsClientOptions,
): Promise<Blob> => {
  const result = await generateTtsAudioWithMetadata(
    { text, voiceId, provider, fallbackPolicy, expectedTtsCacheKey },
    options,
  );
  return result.blob;
};

export const generateTtsAudioWithMetadata = async (
  {
    text,
    voiceId,
    provider,
    fallbackPolicy,
    expectedTtsCacheKey,
  }: TtsGenerationRequest,
  options?: TtsClientOptions,
): Promise<TtsAudioResult> => {
  const chunks = splitTtsTextIntoChunks(text);
  const joinedText = chunks.join(" ");
  const resolvedExpectedTtsCacheKey =
    expectedTtsCacheKey ?? getTtsProfile(provider, voiceId).ttsCacheKey;

  if (!joinedText || joinedText.length < TTS_MIN_TEXT_LENGTH) {
    throw new Error("Text is too short to generate audio");
  }

  return generateTtsAudioForChunks({
    chunks,
    voiceId,
    provider,
    fallbackPolicy,
    expectedTtsCacheKey: resolvedExpectedTtsCacheKey,
    options,
  });
};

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
