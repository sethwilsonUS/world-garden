import { createRequestDeadline, runWithAbortSignal } from "./request-deadline";
import {
  InvalidEdgeAudioError,
  validateEdgeSectionAudio,
} from "./edge-tts-audio";
import {
  isTtsMetadataValid,
  parseTtsFallbackReason,
  parseTtsMetadataFromHeaders,
  type TtsProvider,
} from "./tts-profile";
import {
  generateTtsAudioUrlWithMetadata,
  type TtsAudioUrlResult,
} from "./tts-client";

export const ARTICLE_SECTION_AUDIO_ROUTE = "/api/article/audio/section";
const DEFAULT_ARTICLE_SECTION_AUDIO_TIMEOUT_MS = 180_000;

type ArticleSectionAudioRequest = {
  slug: string;
  sectionKey: string;
  sourceHash: string;
  provider: TtsProvider;
  /** Local mode has no shared cache, so it can use already-fetched text. */
  localText?: string;
};

const getRequestTimeoutMs = (): number => {
  const parsed = Number.parseInt(
    process.env.NEXT_PUBLIC_ARTICLE_SECTION_AUDIO_TIMEOUT_MS ?? "",
    10,
  );
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_ARTICLE_SECTION_AUDIO_TIMEOUT_MS;
};

export const generateArticleSectionAudioUrlWithMetadata = async (
  request: ArticleSectionAudioRequest,
): Promise<TtsAudioUrlResult> => {
  if (process.env.NEXT_PUBLIC_LOCAL_MODE === "true") {
    return await generateTtsAudioUrlWithMetadata({
      text: request.localText ?? "",
      provider: "edge",
    });
  }

  const deadline = createRequestDeadline(
    getRequestTimeoutMs(),
    "Audio took too long to load. Please try again.",
  );
  try {
    return await runWithAbortSignal(deadline.signal, async () => {
      const response = await fetch(ARTICLE_SECTION_AUDIO_ROUTE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug: request.slug,
          sectionKey: request.sectionKey,
          sourceHash: request.sourceHash,
          provider: request.provider,
        }),
        signal: deadline.signal,
      });

      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(
          typeof body?.error === "string" && body.error.trim()
            ? body.error
            : "Audio is unavailable. Please try again.",
        );
      }

      const audio = new Uint8Array(await response.arrayBuffer());
      deadline.signal.throwIfAborted();
      const metadata =
        request.provider === "edge" ||
        response.headers.get("X-Curio-TTS-Provider") === "edge"
          ? validateEdgeSectionAudio(response.headers, audio)
          : parseTtsMetadataFromHeaders(response.headers);
      if (
        response.status !== 200 ||
        !audio.length ||
        !isTtsMetadataValid(metadata)
      ) {
        throw new InvalidEdgeAudioError();
      }

      const fallbackReason = parseTtsFallbackReason(
        response.headers.get("X-Curio-TTS-Fallback-Reason"),
      );
      const blob = new Blob([audio], { type: "audio/mpeg" });
      return {
        url: URL.createObjectURL(blob),
        metadata,
        ...(fallbackReason ? { fallbackReason } : {}),
      };
    });
  } finally {
    deadline.dispose();
  }
};
