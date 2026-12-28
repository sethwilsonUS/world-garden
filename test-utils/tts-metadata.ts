import type { TtsMetadata } from "../lib/tts-profile";

// Independent wire and storage fixtures. Reading earlier recordings must
// never require a production voice selector or the service that made them.
export const ariaMetadata = {
  provider: "edge",
  model: "edge-tts",
  voiceId: "en-US-AriaNeural",
  promptVersion: "edge-default",
  ttsNormVersion: "ttsNorm:3",
  ttsCacheKey: "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
} satisfies TtsMetadata;

export const marinMetadata = {
  provider: "openai",
  model: "gpt-4o-mini-tts",
  voiceId: "marin",
  promptVersion: "curio-warm-narrator-v1",
  ttsNormVersion: "ttsNorm:3",
  ttsCacheKey:
    "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3",
} satisfies TtsMetadata;

export const jennyMetadata = {
  ...ariaMetadata,
  voiceId: "en-US-JennyNeural",
  ttsCacheKey: "tts:edge:edge-tts:en-US-JennyNeural:edge-default:ttsNorm:3",
} satisfies TtsMetadata;
