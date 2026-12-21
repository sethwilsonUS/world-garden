import {
  ARIA_TTS_METADATA,
  type StoredTtsMetadata,
  type TtsMetadata,
} from "./tts-profile";
import { isExactCurrentEdgeAudioMetadata } from "./public-edge-audio-metadata";

export const TRENDING_AUDIO_SCRIPT_VERSION = "ai-disclosure-v2";

export type TrendingAudioMetadata = StoredTtsMetadata;

// Trending stores the writer in model and the narrator in ttsModel.
export const getTrendingEpisodeAudioMetadata = (
  record: StoredTtsMetadata & { ttsModel?: string },
): TrendingAudioMetadata => ({
  provider: record.provider,
  model: record.ttsModel,
  voiceId: record.voiceId,
  promptVersion: record.promptVersion,
  ttsNormVersion: record.ttsNormVersion,
  ttsCacheKey: record.ttsCacheKey,
});

export const getTrendingAudioCacheKey = (): string =>
  `${ARIA_TTS_METADATA.ttsCacheKey}:trending-script:${TRENDING_AUDIO_SCRIPT_VERSION}`;

export const isExactCurrentTrendingAudioMetadata = (
  metadata: TrendingAudioMetadata | null | undefined,
  scope: "speech" | "episode" = "speech",
): metadata is TtsMetadata =>
  isExactCurrentEdgeAudioMetadata(
    metadata,
    scope === "episode"
      ? getTrendingAudioCacheKey()
      : ARIA_TTS_METADATA.ttsCacheKey,
  );

export const assertExactCurrentTrendingAudioMetadata: (
  metadata: TrendingAudioMetadata,
  scope?: "speech" | "episode",
) => asserts metadata is TtsMetadata = (metadata, scope) => {
  if (isExactCurrentTrendingAudioMetadata(metadata, scope)) return;
  throw new Error("Trending audio must use the current Trending Aria profile.");
};
