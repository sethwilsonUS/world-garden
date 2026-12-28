import { ARIA_TTS_METADATA as aria } from "./tts-profile";

export const TTS_API_ROUTE = "/api/tts";
export const TTS_MIN_TEXT_LENGTH = 1;
export const DEFAULT_TTS_MAX_WORDS_PER_REQUEST = 800;
/** Speech request limit in UTF-16 code units, matching Python. */
export const DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST = 4_096;

export class ArticleNarrationChangedError extends Error {
  constructor(message = "The narrator changed. Refresh the page to listen.") {
    super(message);
    this.name = "ArticleNarrationChangedError";
  }
}

// These fields assert the version expected by the caller. They never select
// a different voice, even when an old tab supplies its former preferences.
export const narrationClaims = Object.freeze({
  provider: aria.provider,
  voiceId: aria.voiceId,
  expectedTtsCacheKey: aria.ttsCacheKey,
} as const);

export const matchesNarrationClaims = (
  body: Record<string, unknown>,
  requireAll = false,
): boolean =>
  Object.entries(narrationClaims).every(
    ([field, expected]) =>
      (!requireAll && !Object.hasOwn(body, field)) || body[field] === expected,
  );

export class TtsTimeoutError extends Error {
  constructor() {
    super("Audio took too long to load. Please try again.");
    this.name = "TtsTimeoutError";
  }
}

export type TtsRequest = { text: string } & Partial<typeof narrationClaims>;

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
