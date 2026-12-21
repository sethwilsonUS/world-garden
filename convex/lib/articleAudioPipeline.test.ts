import { afterEach, describe, expect, it, vi } from "vitest";
import { edgeMp3, edgeSpeechResponse } from "../../test-utils/edge-tts-audio";
import { createTestSection } from "../../lib/test-section-narration";
import { readTtsRequest } from "../../lib/tts-request-attestation";
import { TTS_AI_COST_SOURCE_HEADER } from "../../lib/tts-source-attestation";
import { uploadStreamToConvexStorage } from "./storageUpload";
import type { Id } from "../_generated/dataModel";
import {
  assembleArticleAudio,
  fetchArticleArtwork,
  type ArticleAudioSource,
} from "./articleAudioPipeline";

const aria = {
  provider: "edge",
  model: "edge-tts",
  voiceId: "en-US-AriaNeural",
  promptVersion: "edge-default",
  ttsNormVersion: "ttsNorm:3",
  ttsCacheKey: "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
} as const;

const article: ArticleAudioSource = {
  _id: "article-1" as Id<"articles">,
  title: "The Shire",
  slug: "The_Shire",
  summary: "A history of the Shire and its people.",
  sections: [
    createTestSection({
      title: "Westfarthing",
      level: 2,
      content: "Hobbiton lay in the Westfarthing.",
    }),
    createTestSection({
      title: "Eastfarthing",
      level: 2,
      content: "The Eastfarthing included the Marish.",
    }),
  ],
};
const clip = (id: number) => {
  const bytes = edgeMp3();
  bytes[100] = id;
  return bytes;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("assembleArticleAudio", () => {
  it("streams the verified Aria lead, a newly voiced gap, and the final clip in article order", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "test-only");
    vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-GuyNeural");
    const requests: Request[] = [];
    const lead = clip(1);
    // An ID3-like sequence within a frame must survive joining and tagging.
    lead.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0], 96);
    const gap = clip(2);
    const last = clip(3);
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("/artwork")) {
        return new Response("cover-art", {
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      fetched.push(url);
      if (url === "https://cdn.test/summary") return new Response(lead);
      if (url === "https://cdn.test/last") return new Response(last);
      if (url.endsWith("/api/tts")) {
        requests.push(new Request(url, init));
        return edgeSpeechResponse(gap);
      }
      throw new Error("Unexpected media request");
    });
    const saveSectionAudio = vi.fn(async () => {});
    let upload = new Uint8Array();
    const result = await assembleArticleAudio({
      article,
      albumTitle: "Curio Garden Article Audio",
      baseUrl: "https://curiogarden.org",
      aiCostSource: "article_audio_export",
      getCachedSectionAudio: async () => ({
        urls: {
          summary: "https://cdn.test/summary",
          "section-0": "https://cdn.test/marin",
          "section-1": "https://cdn.test/last",
        },
        metadata: {
          summary: aria,
          "section-0": { ...aria, voiceId: "marin" },
          "section-1": aria,
        },
        byteLengths: { summary: lead.length },
      }),
      saveSectionAudio,
      saveCombinedAudio: async ({ stream, contentType }) => {
        expect(contentType).toBe("audio/mpeg");
        expect(fetched).toHaveLength(0);
        upload = new Uint8Array(await new Response(stream).arrayBuffer());
        return { storageId: "combined", byteLength: upload.length };
      },
    });
    const tags = new TextDecoder()
      .decode(upload.slice(0, -864))
      .replaceAll("\0", "");
    expect(tags).toContain("The Shire");
    expect(tags).toContain("Curio Garden Article Audio");
    expect(tags).toContain("cover-art");
    expect(upload.slice(-864)).toEqual(
      new Uint8Array([...lead, ...gap, ...last]),
    );
    expect(result).toMatchObject({
      metadata: aria,
      generatedSectionCount: 1,
      reusedSectionCount: 2,
      sectionCount: 3,
    });
    expect(fetched).toEqual([
      "https://cdn.test/summary",
      "https://curiogarden.org/api/tts",
      "https://cdn.test/last",
    ]);
    expect(requests[0].headers.get(TTS_AI_COST_SOURCE_HEADER)).toBe(
      "article_audio_export",
    );
    expect(await readTtsRequest(requests[0], "/api/tts")).toMatchObject({
      body: {
        text: expect.stringContaining("Hobbiton"),
        provider: "edge",
        voiceId: aria.voiceId,
        expectedTtsCacheKey: aria.ttsCacheKey,
      },
    });
    expect(saveSectionAudio).toHaveBeenCalledOnce();
    expect(saveSectionAudio).toHaveBeenCalledWith(
      expect.objectContaining({ sectionKey: "section-0", metadata: aria }),
    );
  });

  it("fetches protected artwork only from the trusted Preview origin with no speech credentials", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("VERCEL_URL", "preview-test.vercel.app");
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "preview-only");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "speech-only");
    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push(new Request(url, init));
      return new Response("cover", {
        headers: { "Content-Type": "image/png" },
      });
    });
    const artwork = (baseUrl: string) =>
      fetchArticleArtwork({ baseUrl, title: "Hobbiton" });
    expect(await artwork("https://preview-test.vercel.app")).toMatchObject({
      description: "Hobbiton",
      mimeType: "image/png",
    });
    await artwork("https://other.vercel.app");
    expect(requests).toHaveLength(1);
    expect(requests[0].redirect).toBe("error");
    expect(Object.fromEntries(requests[0].headers)).toEqual({
      "x-vercel-protection-bypass": "preview-only",
    });
  });

  it("leaves oversized cover art out of the ID3 tag", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response("too large", {
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(16 * 1024 * 1024),
          },
        }),
    );
    await expect(
      fetchArticleArtwork({
        baseUrl: "https://curiogarden.org",
        title: "Hobbiton",
      }),
    ).resolves.toBeUndefined();
  });

  it.each(["section", "upload"] as const)(
    "aborts a stalled %s before the lease runs out",
    async (stall) => {
      vi.useFakeTimers();
      let reportStart!: (signal: AbortSignal | undefined) => void;
      const started = new Promise<AbortSignal | undefined>((resolve) => {
        reportStart = resolve;
      });
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        if (url.endsWith("/artwork"))
          return new Response(null, { status: 404 });
        if (url === "https://upload.test" && stall === "section") {
          await new Response(init.body).arrayBuffer();
          throw new Error("Unexpected full upload");
        }
        reportStart(init.signal ?? undefined);
        return new Promise<Response>(() => {});
      });
      const task = assembleArticleAudio({
        article,
        albumTitle: "The Shire",
        baseUrl: "https://curiogarden.org",
        aiCostSource: "article_audio_export",
        getCachedSectionAudio: async () => ({
          urls: { summary: "https://cdn.test/lead" },
          metadata: { summary: aria },
          byteLengths: {},
        }),
        saveSectionAudio: async () => {
          throw new Error("Unexpected synthesis");
        },
        saveCombinedAudio: ({ stream }) =>
          uploadStreamToConvexStorage("https://upload.test", stream),
      });
      const assertion = expect(task).rejects.toThrow(/timed out/i);
      const signal = await started;
      expect(signal).toBeDefined();
      await vi.advanceTimersByTimeAsync(
        stall === "section" ? 31_000 : 9 * 60_000,
      );
      await assertion;
      expect(signal?.aborted).toBe(true);
    },
  );
});
