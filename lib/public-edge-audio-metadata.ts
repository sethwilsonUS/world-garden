import {
  ARIA_TTS_METADATA,
  doesTtsMetadataMatch,
  type StoredTtsMetadata,
  type TtsMetadata,
} from "./tts-profile";

export type PublicEdgeAudioMetadata = StoredTtsMetadata;

export const hasPublicAudioMetadata = (
  metadata: PublicEdgeAudioMetadata,
): boolean =>
  metadata.provider != null ||
  metadata.model != null ||
  metadata.voiceId != null ||
  metadata.promptVersion != null ||
  metadata.ttsNormVersion != null ||
  metadata.ttsCacheKey != null;

export const isExactCurrentEdgeAudioMetadata = (
  metadata: PublicEdgeAudioMetadata | null | undefined,
  expectedCacheKey = ARIA_TTS_METADATA.ttsCacheKey,
): metadata is TtsMetadata =>
  doesTtsMetadataMatch(metadata, {
    ...ARIA_TTS_METADATA,
    ttsCacheKey: expectedCacheKey,
  });

export const assertExactCurrentEdgeAudioMetadata = (
  metadata: PublicEdgeAudioMetadata,
  expectedCacheKey?: string,
): void => {
  if (isExactCurrentEdgeAudioMetadata(metadata, expectedCacheKey)) return;
  throw new Error("Public audio must use the current Edge TTS profile.");
};
