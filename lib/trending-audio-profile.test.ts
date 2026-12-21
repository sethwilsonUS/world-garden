import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertExactCurrentTrendingAudioMetadata,
  getTrendingAudioCacheKey,
  getTrendingTtsMetadata,
  getTrendingTtsProfile,
  isExactCurrentTrendingAudioMetadata,
} from "./trending-audio-profile";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Trending podcast audio profile", () => {
  it("pins Aria for synthesis and qualifies only the episode key with the new script", () => {
    vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-GuyNeural");
    vi.stubEnv("NEXT_PUBLIC_EDGE_TTS_VOICE_ID", "en-US-JennyNeural");

    expect(getTrendingTtsProfile()).toMatchObject({
      provider: "edge",
      model: "edge-tts",
      voiceId: "en-US-AriaNeural",
      promptVersion: "edge-default",
      ttsNormVersion: "ttsNorm:3",
      ttsCacheKey: "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
    });
    expect(getTrendingAudioCacheKey()).toBe(
      "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3:trending-script:ai-disclosure-v2",
    );
    expect(getTrendingTtsMetadata()).toMatchObject({
      provider: "edge",
      model: "edge-tts",
      voiceId: "en-US-AriaNeural",
      ttsCacheKey: getTrendingTtsProfile().ttsCacheKey,
    });
  });

  it("accepts only the complete current Trending Aria metadata", () => {
    const current = getTrendingTtsMetadata();
    const persisted = {
      ...current,
      ttsCacheKey: getTrendingAudioCacheKey(),
    };

    expect(isExactCurrentTrendingAudioMetadata(current)).toBe(true);
    expect(() =>
      assertExactCurrentTrendingAudioMetadata(current),
    ).not.toThrow();
    expect(isExactCurrentTrendingAudioMetadata(persisted, "episode")).toBe(
      true,
    );
    expect(() =>
      assertExactCurrentTrendingAudioMetadata(persisted, "episode"),
    ).not.toThrow();

    expect(isExactCurrentTrendingAudioMetadata(current, "episode")).toBe(false);

    for (const incompatible of [
      { ...current, provider: "openai" },
      { ...current, model: "different-model" },
      { ...current, voiceId: "en-US-GuyNeural" },
      { ...current, promptVersion: "different-prompt" },
      { ...current, ttsNormVersion: "ttsNorm:2" },
      { ...current, ttsCacheKey: "different-key" },
      persisted,
      { ttsCacheKey: current.ttsCacheKey },
    ]) {
      expect(isExactCurrentTrendingAudioMetadata(incompatible)).toBe(false);
      expect(() =>
        assertExactCurrentTrendingAudioMetadata(incompatible),
      ).toThrow("current Trending Aria profile");
    }
  });
});
