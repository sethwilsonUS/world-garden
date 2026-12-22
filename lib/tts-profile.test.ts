import { describe, expect, it } from "vitest";
import {
  ariaMetadata,
  jennyMetadata,
  marinMetadata,
} from "../test-utils/tts-metadata";
import {
  ARIA_TTS_METADATA,
  buildTtsCacheKey,
  buildTtsMetadataHeaders,
  doesTtsMetadataMatch,
  parseTtsMetadataFromHeaders,
} from "./tts-profile";

describe("narration identity", () => {
  it("keeps the same Aria cache key for unchanged public text", () => {
    expect(ARIA_TTS_METADATA).toEqual(ariaMetadata);
    expect(doesTtsMetadataMatch(ariaMetadata, ARIA_TTS_METADATA)).toBe(true);
  });

  it.each([marinMetadata, jennyMetadata])(
    "reads historical $voiceId metadata without accepting it for a new recording",
    (metadata) => {
      expect(buildTtsCacheKey(metadata)).toBe(metadata.ttsCacheKey);
      const headers = new Headers(buildTtsMetadataHeaders(metadata));
      const decoded = parseTtsMetadataFromHeaders(headers);
      expect(decoded).toEqual(metadata);
      expect(doesTtsMetadataMatch(decoded, ARIA_TTS_METADATA)).toBe(false);
      expect(
        doesTtsMetadataMatch(
          { ...metadata, ttsCacheKey: ariaMetadata.ttsCacheKey },
          ARIA_TTS_METADATA,
        ),
      ).toBe(false);
    },
  );
});
