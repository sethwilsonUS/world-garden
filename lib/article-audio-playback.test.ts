import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCachedTtsResult,
  createIdleAudioPlayback,
} from "./article-audio-playback";
import { getTtsMetadata, getTtsProfile } from "./tts-profile";
import { edgeMp3 } from "../test-utils/edge-tts-audio";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createIdleAudioPlayback", () => {
  it("creates a fresh idle single-section playback state", () => {
    const first = createIdleAudioPlayback();
    const second = createIdleAudioPlayback();

    expect(first).toEqual({
      status: "idle",
      sectionKey: null,
      sectionIdx: null,
      label: null,
      mode: "single",
      slowLoading: false,
    });
    expect(second).not.toBe(first);
  });
});

describe("buildCachedTtsResult", () => {
  const metadata = getTtsMetadata(getTtsProfile("edge"));
  const url = "https://storage.example/summary.mp3";

  it("never fetches a clip with missing, blank, contradictory or protected metadata", async () => {
    vi.stubGlobal("fetch", vi.fn());
    for (const row of [
      undefined,
      { ...metadata, voiceId: "" },
      { ...metadata, provider: "unknown" },
      { ...metadata, model: "wrong" },
      { ...metadata, promptVersion: " " },
      { ...metadata, ttsNormVersion: "ttsNorm:2" },
      { ...metadata, ttsCacheKey: "other" },
      getTtsMetadata(getTtsProfile("openai")),
    ]) {
      expect(await buildCachedTtsResult(url, row, "source")).toBeNull();
    }
    expect(
      await buildCachedTtsResult(undefined, metadata, "source"),
    ).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shares a single validated download and plays those bytes, never the unchecked URL", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(edgeMp3())));
    const create = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:complete");
    const [first, other] = await Promise.all([
      buildCachedTtsResult(url, metadata, "source", 288),
      buildCachedTtsResult(url, metadata, "source", 288),
    ]);
    expect(first).toEqual({ url: "blob:complete", metadata });
    expect(other).toBe(first);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ size: 288, type: "audio/mpeg" }),
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
});
