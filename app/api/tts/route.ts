import { after, NextRequest, NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { track } from "@vercel/analytics/server";
import {
  ArticleNarrationChangedError,
  narrationClaims,
  DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
  TTS_MIN_TEXT_LENGTH,
  getEdgeTtsUpstreamTimeoutMs,
  getServerTtsMaxWordsPerRequest,
} from "@/lib/tts-contract";
import { InvalidEdgeAudioError, readEdgeTtsAudio } from "@/lib/edge-tts-audio";
import {
  createRequestDeadline,
  runWithAbortSignal,
} from "@/lib/request-deadline";
import { ARIA_TTS_METADATA, buildTtsMetadataHeaders } from "@/lib/tts-profile";
import { getRequestAudioGenerationBaseUrl } from "@/lib/audio-generation-url";
import { getEdgeTtsGenerationHeaders } from "@/lib/audio-server-headers";
import { isLocalSpeechMode } from "@/lib/runtime-mode";
import { readTtsRequest, signTtsRequest } from "@/lib/tts-request-attestation";
import { recordProviderAttemptFailOpen } from "@/lib/ai-cost-provider-recorder";
import {
  getAiCostLedgerMode,
  type AiCostFailureCategory,
  type AiCostProviderAttempt,
  type AiCostSource,
} from "@/lib/ai-cost-ledger-contract";
import {
  resolveTtsAiCostSource,
  TTS_AI_COST_SOURCE_HEADER,
} from "@/lib/tts-source-attestation";

const countWords = (text: string): number =>
  text.split(/\s+/).filter(Boolean).length;

const estimateSpeechDurationMs = (wordCount: number): number =>
  Math.round((wordCount / 2.5) * 1_000);

class TtsUpstreamTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TtsUpstreamTimeoutError";
  }
}

const classifyTtsError = (error: unknown): AiCostFailureCategory => {
  if (error instanceof TtsUpstreamTimeoutError) return "timeout";
  if (error instanceof DOMException && error.name === "AbortError") {
    return "aborted";
  }
  if (error instanceof TypeError) return "network";
  return "unknown";
};

// Each bounded Edge call has one identity from dispatch through completion.
// Recovery inside the Python adapter is invisible at this boundary.
const createAttempt = (
  source: AiCostSource,
  text: string,
  inputWords: number,
): AiCostProviderAttempt | null => {
  if (getAiCostLedgerMode() !== "observe") return null;
  try {
    return {
      eventKey: randomUUID(),
      correlationId: randomUUID(),
      lifecycleVersion: 0,
      operation: "tts",
      source,
      requestedProvider: "edge",
      effectiveProvider: "edge",
      model: ARIA_TTS_METADATA.model,
      serviceTier: null,
      profile: ARIA_TTS_METADATA.voiceId,
      state: "unknown_after_dispatch",
      failureCategory: null,
      dispatchedAt: null,
      completedAt: null,
      inputCharacters: Array.from(text).length,
      inputWords,
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteInputTokens: null,
      outputTokens: null,
      reasoningOutputTokens: null,
      audioInputTokens: null,
      audioOutputTokens: null,
      webSearchCalls: null,
      responseAudioBytes: null,
      audioDurationMs: null,
      durationMeasurement: "unknown",
      isFallbackAttempt: false,
    };
  } catch (error) {
    console.warn(
      "[ai-cost-ledger] TTS attempt identity could not be created.",
      classifyTtsError(error),
    );
    return null;
  }
};

const recordAttempt = async (attempt: AiCostProviderAttempt) => {
  try {
    // The recorder registers its own after() task.
    await recordProviderAttemptFailOpen(attempt);
  } catch (error) {
    console.warn(
      "[ai-cost-ledger] TTS attempt recording failed.",
      classifyTtsError(error),
    );
  }
};

const getEdgeSpeechTarget = async (req: NextRequest, body: string) => {
  const origin = getRequestAudioGenerationBaseUrl(req.url);
  const url = new URL("/api/tts/edge", origin).href;
  const headers = new Headers({
    "Content-Type": "application/json",
    "Accept-Encoding": "identity",
    ...(isLocalSpeechMode() ? {} : getEdgeTtsGenerationHeaders(origin)),
  });
  const source = req.headers.get(TTS_AI_COST_SOURCE_HEADER);
  if (source) headers.set(TTS_AI_COST_SOURCE_HEADER, source);
  await signTtsRequest(url, body, headers);
  return { url, headers };
};

const generateEdgeSpeech = async (
  req: NextRequest,
  text: string,
  wordCount: number,
) => {
  const source = await resolveTtsAiCostSource(req.headers);
  const attempt = createAttempt(source, text, wordCount);
  const body = JSON.stringify({ text, ...narrationClaims });
  let target: Awaited<ReturnType<typeof getEdgeSpeechTarget>>;
  try {
    target = await getEdgeSpeechTarget(req, body);
  } catch (error) {
    if (attempt)
      void recordAttempt({
        ...attempt,
        lifecycleVersion: 1,
        state: "failed_before_dispatch",
        failureCategory: "configuration",
        completedAt: Date.now(),
      });
    throw error;
  }

  req.signal.throwIfAborted();
  const dispatchedAt = Date.now();
  if (attempt) void recordAttempt({ ...attempt, dispatchedAt });
  const timeoutMs = getEdgeTtsUpstreamTimeoutMs();
  const timeoutError = new TtsUpstreamTimeoutError(
    "Edge TTS generation timed out",
  );
  const deadline = createRequestDeadline(timeoutMs, timeoutError, req.signal);
  let httpFailure: AiCostFailureCategory | undefined;
  try {
    const { audio } = await runWithAbortSignal(deadline.signal, async () => {
      const response = await fetch(target.url, {
        method: "POST",
        headers: target.headers,
        redirect: "error",
        body,
        signal: deadline.signal,
      });
      if (!response.ok) {
        // Discard proxy diagnostics and any private upstream details.
        void response.body?.cancel().catch(() => {});
        if (response.status === 504) {
          httpFailure = "timeout";
          throw timeoutError;
        }
        httpFailure =
          response.status >= 500 ? "provider_http_5xx" : "provider_http_4xx";
        if (response.status === 409) throw new ArticleNarrationChangedError();
        throw new Error("Edge TTS generation failed");
      }
      return await readEdgeTtsAudio(response);
    });
    if (attempt)
      void recordAttempt({
        ...attempt,
        lifecycleVersion: 1,
        state: "succeeded",
        dispatchedAt,
        completedAt: Date.now(),
        responseAudioBytes: audio.length,
        audioDurationMs: estimateSpeechDurationMs(wordCount),
        durationMeasurement: "estimated",
      });
    return audio;
  } catch (error) {
    const knownFailure =
      httpFailure ??
      (error instanceof InvalidEdgeAudioError ? "invalid_response" : undefined);
    if (attempt)
      void recordAttempt({
        ...attempt,
        lifecycleVersion: 1,
        state: knownFailure
          ? "failed_after_dispatch"
          : "unknown_after_dispatch",
        failureCategory:
          knownFailure ??
          (req.signal.aborted ? "aborted" : classifyTtsError(error)),
        dispatchedAt,
        completedAt: Date.now(),
      });
    throw error;
  } finally {
    deadline.dispose();
  }
};

const bucketWords = (words: number): string => {
  if (words < 50) return "<50";
  if (words < 150) return "50-149";
  if (words < 400) return "150-399";
  if (words < 800) return "400-799";
  return "800+";
};

const bucketDurationMs = (durationMs: number): string => {
  if (durationMs < 500) return "<500ms";
  if (durationMs < 1500) return "500-1499ms";
  if (durationMs < 5000) return "1.5-4.9s";
  if (durationMs < 15000) return "5-14.9s";
  return "15s+";
};

const emitTtsRouteTelemetry = (
  startedAt: number,
  wordCount: number,
  statusCode: number,
) => {
  const event = {
    provider: "edge",
    status: statusCode === 200 ? "success" : "error",
    statusCode,
    wordCount: bucketWords(wordCount),
    duration: bucketDurationMs(Date.now() - startedAt),
  };

  console.info("[/api/tts] route", event);
  try {
    after(() => track("TTS Route", event));
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    void track("TTS Route", event);
  }
};

export const POST = async (req: NextRequest) => {
  const startedAt = Date.now();
  let wordCount = 0;
  try {
    const request = await readTtsRequest(req, "/api/tts");
    if ("response" in request) return request.response;
    const text = request.body.text.trim();

    if (!text || text.length < TTS_MIN_TEXT_LENGTH) {
      return NextResponse.json(
        { error: "Text is too short to generate audio" },
        { status: 400 },
      );
    }

    const maxWordsPerRequest = getServerTtsMaxWordsPerRequest();
    wordCount = countWords(text);

    if (wordCount > maxWordsPerRequest) {
      return NextResponse.json(
        {
          error: `Text exceeds ${maxWordsPerRequest} words; split it into smaller chunks before requesting TTS`,
        },
        { status: 400 },
      );
    }

    if (text.length > DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST) {
      return NextResponse.json(
        {
          error: `Text exceeds ${DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST} characters; split it into smaller chunks before requesting TTS`,
        },
        { status: 400 },
      );
    }

    const audio = await generateEdgeSpeech(req, text, wordCount);
    emitTtsRouteTelemetry(startedAt, wordCount, 200);
    return new NextResponse(audio, {
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Length": String(audio.length),
        "Cache-Control": "no-store",
        "X-Curio-TTS-Audio-Bytes": String(audio.length),
        ...buildTtsMetadataHeaders(ARIA_TTS_METADATA),
      },
    });
  } catch (error) {
    if (req.signal.aborted) return new NextResponse(null, { status: 499 });
    const statusCode =
      error instanceof ArticleNarrationChangedError
        ? 409
        : error instanceof TtsUpstreamTimeoutError
          ? 504
          : 500;
    const message =
      error instanceof ArticleNarrationChangedError ||
      error instanceof TtsUpstreamTimeoutError ||
      error instanceof InvalidEdgeAudioError
        ? error.message
        : "Audio generation failed";
    console.error("Edge TTS generation failed:", message);
    emitTtsRouteTelemetry(startedAt, wordCount, statusCode);
    return NextResponse.json(
      { error: message },
      { status: statusCode, headers: { "Cache-Control": "no-store" } },
    );
  }
};
