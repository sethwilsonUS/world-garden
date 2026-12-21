import {
  DEFAULT_EDGE_TTS_VOICE,
  getEdgeTtsProfile,
  getTtsMetadata,
  type TtsMetadata,
  type TtsProfile,
} from "./tts-profile";

export const TRENDING_AUDIO_SCRIPT_VERSION = "ai-disclosure-v2";

export type TrendingAudioMetadata = {
  provider?: string;
  model?: string;
  voiceId?: string;
  promptVersion?: string;
  ttsNormVersion?: string;
  ttsCacheKey?: string;
};

export const getTrendingTtsProfile = (): TtsProfile =>
  getEdgeTtsProfile(DEFAULT_EDGE_TTS_VOICE);

export const getTrendingAudioCacheKey = (): string =>
  `${getTrendingTtsProfile().ttsCacheKey}:trending-script:${TRENDING_AUDIO_SCRIPT_VERSION}`;

/** Metadata returned by the generic TTS route before episode qualification. */
export const getTrendingTtsMetadata = (): TtsMetadata =>
  getTtsMetadata(getTrendingTtsProfile());

export const isExactCurrentTrendingAudioMetadata = (
  metadata: TrendingAudioMetadata | null | undefined,
  scope: "speech" | "episode" = "speech",
): metadata is TtsMetadata => {
  const expected = getTrendingTtsMetadata();
  const expectedCacheKey =
    scope === "episode" ? getTrendingAudioCacheKey() : expected.ttsCacheKey;
  return (
    metadata?.provider === expected.provider &&
    metadata.model === expected.model &&
    metadata.voiceId === expected.voiceId &&
    metadata.promptVersion === expected.promptVersion &&
    metadata.ttsNormVersion === expected.ttsNormVersion &&
    metadata.ttsCacheKey === expectedCacheKey
  );
};

export const assertExactCurrentTrendingAudioMetadata: (
  metadata: TrendingAudioMetadata,
  scope?: "speech" | "episode",
) => asserts metadata is TtsMetadata = (metadata, scope) => {
  if (isExactCurrentTrendingAudioMetadata(metadata, scope)) return;
  throw new Error("Trending audio must use the current Trending Aria profile.");
};
