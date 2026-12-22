import { describe, expect, it } from "vitest";
import {
  assertExactCurrentTrendingAudioMetadata,
  getTrendingAudioCacheKey,
  isExactCurrentTrendingAudioMetadata,
} from "./trending-audio-profile";

import { ariaMetadata } from "../test-utils/tts-metadata";

describe("Trending podcast audio profile", () => {
  it("pins Aria for synthesis and qualifies only the episode key with the new script", () => {
    expect(getTrendingAudioCacheKey()).toBe(
      "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3:trending-script:ai-disclosure-v2",
    );
    expect(isExactCurrentTrendingAudioMetadata(ariaMetadata)).toBe(true);
  });

  it("accepts only the complete current Trending Aria metadata", () => {
    const current = ariaMetadata;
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
