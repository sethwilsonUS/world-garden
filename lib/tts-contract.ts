import { ARIA_TTS_METADATA as aria, type TtsProvider } from "./tts-profile";

export const TTS_API_ROUTE = "/api/tts";
export const TTS_MIN_TEXT_LENGTH = 1;
export const DEFAULT_TTS_MAX_WORDS_PER_REQUEST = 800;
/** Speech request limit in UTF-16 code units, matching Python. */
export const DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST = 4_096;

// This is the current backend default. Treat it as contract metadata rather
// than a frontend engine choice.
export const CURRENT_TTS_DEFAULT_VOICE = "marin";

export class ArticleNarrationChangedError extends Error {
  constructor() {
    super("The narrator changed. Refresh the page to listen.");
    this.name = "ArticleNarrationChangedError";
  }
}

// These fields assert the version expected by the caller. They never select
// a different voice, even when an old tab supplies its former preferences.
export const narrationClaims = {
  provider: aria.provider,
  voiceId: aria.voiceId,
  expectedTtsCacheKey: aria.ttsCacheKey,
} as const;

export class TtsTimeoutError extends Error {
  constructor() {
    super("Audio took too long to load. Please try again.");
    this.name = "TtsTimeoutError";
  }
}

export type TtsFallbackPolicy = "allow" | "forbid";

export type TtsRequest = {
  text: string;
  voiceId?: string;
  provider?: TtsProvider;
  /** Defaults to `allow`; `forbid` is honored only for trusted background requests. */
  fallbackPolicy?: TtsFallbackPolicy;
  /** Reject before generation if the server's active profile has changed. */
  expectedTtsCacheKey?: string;
};

export type TtsGenerationRequest = Omit<TtsRequest, "provider"> & {
  provider: TtsProvider;
};

const parsePositiveInt = (value: string | undefined): number | null => {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

// Keep the default deadlines in sync with _python/tts.py. Python consumes
// at most 90% of the shortest budget, including any recovery attempt.
export const getEdgeTtsUpstreamTimeoutMs = (): number =>
  parsePositiveInt(process.env.TTS_UPSTREAM_TIMEOUT_MS) ?? 60_000;

export const getClientTtsTimeoutMs = (): number =>
  parsePositiveInt(process.env.NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS) ?? 65_000;

export const getLocalEdgeTtsTimeoutMs = (): number =>
  Math.floor(
    0.95 *
      Math.min(
        parsePositiveInt(process.env.EDGE_TTS_TIMEOUT_MS) ?? 55_000,
        getEdgeTtsUpstreamTimeoutMs(),
        getClientTtsTimeoutMs(),
      ),
  );

export const getClientTtsMaxWordsPerRequest = (): number =>
  parsePositiveInt(process.env.NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST) ??
  DEFAULT_TTS_MAX_WORDS_PER_REQUEST;

export const getServerTtsMaxWordsPerRequest = (): number =>
  parsePositiveInt(
    process.env.TTS_MAX_WORDS_PER_REQUEST ??
      process.env.NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST,
  ) ?? DEFAULT_TTS_MAX_WORDS_PER_REQUEST;
