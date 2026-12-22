import { TTS_NORM_VERSION } from "./tts-normalize";

// Older recordings may have a different provider. Their metadata identifies
// stored assets and never selects a synthesis path.
export type TtsProvider = "openai" | "edge";

export type TtsMetadata = {
  provider: TtsProvider;
  model: string;
  voiceId: string;
  promptVersion: string;
  ttsNormVersion: string;
  ttsCacheKey: string;
};

export type StoredTtsMetadata = Partial<Record<keyof TtsMetadata, string>>;

export const normalizeTtsProvider = (
  provider: string | undefined,
): TtsProvider | null =>
  provider === "openai" || provider === "edge" ? provider : null;

export const buildTtsCacheKey = ({
  provider,
  model,
  voiceId,
  promptVersion,
  ttsNormVersion = TTS_NORM_VERSION,
}: {
  provider: TtsProvider;
  model: string;
  voiceId: string;
  promptVersion: string;
  ttsNormVersion?: string;
}): string =>
  ["tts", provider, model, voiceId, promptVersion, ttsNormVersion].join(":");

const aria = {
  provider: "edge",
  model: "edge-tts",
  voiceId: "en-US-AriaNeural",
  promptVersion: "edge-default",
  ttsNormVersion: TTS_NORM_VERSION,
} as const;

export const ARIA_TTS_METADATA = Object.freeze({
  ...aria,
  ttsCacheKey: buildTtsCacheKey(aria),
});

export const doesTtsMetadataMatch = (
  actual: StoredTtsMetadata | null | undefined,
  expected: TtsMetadata,
): boolean =>
  actual?.provider === expected.provider &&
  actual.model === expected.model &&
  actual.voiceId === expected.voiceId &&
  actual.promptVersion === expected.promptVersion &&
  actual.ttsNormVersion === expected.ttsNormVersion &&
  actual.ttsCacheKey === expected.ttsCacheKey;

export const parseTtsMetadataFromHeaders = (
  headers: Pick<Headers, "get">,
): TtsMetadata | null => {
  const provider = normalizeTtsProvider(
    headers.get("X-Curio-TTS-Provider") ?? undefined,
  );
  const model = headers.get("X-Curio-TTS-Model")?.trim();
  const voiceId = headers.get("X-Curio-TTS-Voice")?.trim();
  const promptVersion = headers.get("X-Curio-TTS-Prompt-Version")?.trim();
  const ttsNormVersion = headers.get("X-Curio-TTS-Norm-Version")?.trim();
  const ttsCacheKey = headers.get("X-Curio-TTS-Cache-Key")?.trim();

  if (
    !provider ||
    !model ||
    !voiceId ||
    !promptVersion ||
    !ttsNormVersion ||
    !ttsCacheKey
  ) {
    return null;
  }

  return {
    provider,
    model,
    voiceId,
    promptVersion,
    ttsNormVersion,
    ttsCacheKey,
  };
};

export const buildTtsMetadataHeaders = (
  metadata: TtsMetadata,
): Record<string, string> => ({
  "X-Curio-TTS-Provider": metadata.provider,
  "X-Curio-TTS-Model": metadata.model,
  "X-Curio-TTS-Voice": metadata.voiceId,
  "X-Curio-TTS-Prompt-Version": metadata.promptVersion,
  "X-Curio-TTS-Norm-Version": metadata.ttsNormVersion,
  "X-Curio-TTS-Cache-Key": metadata.ttsCacheKey,
});
