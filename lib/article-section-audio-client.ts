import { TtsTimeoutError } from "./tts-contract";
import { createRequestDeadline, runWithAbortSignal } from "./request-deadline";
import {
  InvalidEdgeAudioError,
  validateEdgeSectionAudio,
} from "./edge-tts-audio";
import { DEFAULT_EDGE_TTS_VOICE } from "./tts-profile";
import {
  generateTtsAudioUrlWithMetadata,
  readTtsError,
  type TtsAudioUrlResult,
} from "./tts-client";

export const ARTICLE_SECTION_AUDIO_ROUTE = "/api/article/audio/section";
const DEFAULT_ARTICLE_SECTION_AUDIO_TIMEOUT_MS = 180_000;

export class ArticleNarrationChangedError extends Error {}

type ArticleSectionAudioRequest = {
  slug: string;
  sectionKey: string;
  sourceHash: string;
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
      voiceId: DEFAULT_EDGE_TTS_VOICE,
    });
  }

  const deadline = createRequestDeadline(
    getRequestTimeoutMs(),
    new TtsTimeoutError(),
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
        }),
        signal: deadline.signal,
      });

      if (!response.ok) {
        const error = await readTtsError(response);
        if (response.status === 409) {
          throw new ArticleNarrationChangedError(error.message);
        }
        throw error;
      }

      const audio = new Uint8Array(await response.arrayBuffer());
      deadline.signal.throwIfAborted();
      if (response.status !== 200) throw new InvalidEdgeAudioError();
      const metadata = validateEdgeSectionAudio(response.headers, audio);
      const blob = new Blob([audio], { type: "audio/mpeg" });
      return { url: URL.createObjectURL(blob), metadata };
    });
  } finally {
    deadline.dispose();
  }
};
