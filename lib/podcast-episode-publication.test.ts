import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { edgeMp3, edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import type { FetchAndCacheResult } from "@/convex/articles";
import {
  ARTICLE_SECTION_NARRATION_VERSION,
  buildArticleNarrationHash,
} from "./section-narration";
import { getTtsMetadata, getTtsProfile } from "./tts-profile";
import { verifyPublicAudioWriteAttestation } from "./public-audio-write-attestation";

const mocks = vi.hoisted(() => ({
  addMp3MetadataToBlob: vi.fn(),
  concatenateMp3Blobs: vi.fn(),
  createAudioCacheReadAttestation: vi.fn(),
  createAudioCacheSaveAttestation: vi.fn(),
  createAudioCacheUploadAttestation: vi.fn(),
  fetchAction: vi.fn(),
  fetchMutation: vi.fn(),
  fetchQuery: vi.fn(),
  generateTtsAudioWithMetadata: vi.fn(),
  getTodayWikipediaData: vi.fn(),
  recordAudioCacheReadResultBestEffort: vi.fn(),
  recordAudioCacheWriteFailureBestEffort: vi.fn(),
  renderFeaturedPodcastArtworkPng: vi.fn(),
}));

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomUUID: () => "11111111-1111-4111-8111-111111111111",
}));

vi.mock("convex/nextjs", () => ({
  fetchAction: mocks.fetchAction,
  fetchMutation: mocks.fetchMutation,
  fetchQuery: mocks.fetchQuery,
}));

vi.mock("@/lib/audio-metadata", async (original) => ({
  ...(await original<typeof import("@/lib/audio-metadata")>()),
  addMp3MetadataToBlob: mocks.addMp3MetadataToBlob,
  concatenateMp3Blobs: mocks.concatenateMp3Blobs,
}));

vi.mock("@/lib/featured-podcast-artwork", () => ({
  FEATURED_EPISODE_ARTWORK_VERSION: 2,
  renderFeaturedPodcastArtworkPng: mocks.renderFeaturedPodcastArtworkPng,
}));

vi.mock("@/lib/today-snapshot", () => ({
  getTodayWikipediaData: mocks.getTodayWikipediaData,
}));

vi.mock("@/lib/tts-client", () => ({
  generateTtsAudioWithMetadata: mocks.generateTtsAudioWithMetadata,
}));

vi.mock("@/lib/audio-cache-ledger", () => ({
  recordAudioCacheReadResultBestEffort:
    mocks.recordAudioCacheReadResultBestEffort,
  recordAudioCacheWriteFailureBestEffort:
    mocks.recordAudioCacheWriteFailureBestEffort,
}));

vi.mock("@/lib/audio-server-headers", async (original) => ({
  ...(await original<typeof import("@/lib/audio-server-headers")>()),
  createAudioCacheReadAttestation: mocks.createAudioCacheReadAttestation,
  createAudioCacheSaveAttestation: mocks.createAudioCacheSaveAttestation,
  createAudioCacheUploadAttestation: mocks.createAudioCacheUploadAttestation,
}));

import { syncFeaturedPodcastEpisode } from "./podcast-episode";

const article = {
  _id: "article-1" as never,
  wikiPageId: "123",
  title: "Featured article",
  language: "en",
  revisionId: "456",
  narrationVersion: ARTICLE_SECTION_NARRATION_VERSION,
  lastEdited: "2026-07-26T00:00:00Z",
  summary: "A concise featured article summary for the podcast.",
  contentText: "unused",
  thumbnailUrl: "https://images.example.test/featured.jpg",
  sections: [],
} satisfies FetchAndCacheResult;

const edgeMetadata = getTtsMetadata(getTtsProfile("edge"));
const owner = "11111111-1111-4111-8111-111111111111";

const getAttestedWriteArgs = async (
  callIndex: number,
  operation:
    | "claim-job"
    | "finalize-job"
    | "generate-upload-url"
    | "refresh-artwork"
    | "save-record",
) => {
  const mutationArgs = mocks.fetchMutation.mock.calls[callIndex]?.[1] as
    | (Record<string, unknown> & {
        attestation?: Parameters<
          typeof verifyPublicAudioWriteAttestation
        >[0]["attestation"];
      })
    | undefined;
  expect(mutationArgs).toBeDefined();
  const { attestation, ...writeArgs } = mutationArgs ?? {};
  await expect(
    verifyPublicAudioWriteAttestation({
      pipeline: "featured",
      operation,
      args: writeArgs,
      attestation,
    }),
  ).resolves.toBe(true);
  return writeArgs;
};

const createAudioResponse = () =>
  new Response(new Blob([edgeMp3()], { type: "audio/mpeg" }), {
    status: 200,
    headers: { "Content-Type": "audio/mpeg" },
  });

const publishedEpisode = {
  _id: "episode-1",
  status: "ready",
  audioUrl: "https://cache.example.test/episode.mp3",
  artworkUrl: "https://cache.example.test/artwork.png",
  ...edgeMetadata,
};

const createAssetUploadResponse = (
  init: RequestInit | undefined,
  suffix: string,
): Response => {
  const contentType = new Headers(init?.headers).get("Content-Type");
  if (contentType === "audio/mpeg") {
    return Response.json({ storageId: `audio-storage-${suffix}` });
  }
  if (contentType === "image/png") {
    return Response.json({ storageId: `artwork-storage-${suffix}` });
  }
  return new Response(null, { status: 415 });
};

beforeEach(() => {
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "publication-secret");
  Object.values(mocks).forEach((mock) => mock.mockReset());
  mocks.getTodayWikipediaData.mockResolvedValue({
    feedDate: "2026-07-26",
    tfa: {
      title: article.title,
      extract: article.summary,
      featuredDate: "2026-07-26T00:00:00.000Z",
    },
  });
  mocks.fetchAction.mockResolvedValue(article);
  mocks.concatenateMp3Blobs.mockResolvedValue(
    new Blob(["combined audio"], { type: "audio/mpeg" }),
  );
  mocks.addMp3MetadataToBlob.mockImplementation(async (blob: Blob) => blob);
  mocks.renderFeaturedPodcastArtworkPng.mockResolvedValue({
    data: new Uint8Array([1, 2, 3]),
    mimeType: "image/png",
  });
  mocks.createAudioCacheReadAttestation.mockResolvedValue({
    signature: "read-attestation",
  });
  mocks.createAudioCacheSaveAttestation.mockResolvedValue({
    signature: "save-attestation",
  });
  mocks.createAudioCacheUploadAttestation.mockResolvedValue({
    signature: "upload-attestation",
  });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("syncFeaturedPodcastEpisode publication attestations", () => {
  it.each([false, true])(
    "uses the Featured recording published during lease handoff (regenArt=%s)",
    async (regenArt) => {
      const published = {
        _id: "episode-1",
        status: "ready",
        wikiPageId: article.wikiPageId,
        title: article.title,
        narrationHash: buildArticleNarrationHash(article),
        audioUrl: "https://cache.example.test/original.mp3",
        storageId: "published",
        artworkVersion: 2,
        voiceId: "marin",
      };
      const before = regenArt
        ? { ...published, artworkVersion: 1, storageId: "previous" }
        : null;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => createAudioResponse()),
      );
      mocks.fetchQuery.mockResolvedValue(before);
      mocks.fetchMutation
        .mockImplementationOnce(async () => {
          mocks.fetchQuery.mockResolvedValue(published);
          return { claimed: true, attempts: 2 };
        })
        .mockResolvedValue({ updated: true });

      await expect(
        syncFeaturedPodcastEpisode({
          baseUrl: "https://curio.example.test",
          regenArt,
        }),
      ).resolves.toMatchObject({
        status: "already_exists",
        episode: published,
      });
      expect(mocks.fetchMutation).toHaveBeenCalledTimes(2);
      await expect(
        getAttestedWriteArgs(1, "finalize-job"),
      ).resolves.toMatchObject({ status: "ready", owner });
      expect(mocks.renderFeaturedPodcastArtworkPng).not.toHaveBeenCalled();
      expect(mocks.generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    },
  );

  it("releases the Featured lease if the new recording cannot be checked", async () => {
    mocks.fetchQuery
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("read failed"));
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true })
      .mockResolvedValueOnce({ updated: true });
    await expect(
      syncFeaturedPodcastEpisode({
        baseUrl: "https://curio.example.test",
      }),
    ).rejects.toThrow("read failed");
    expect(mocks.fetchMutation).toHaveBeenCalledTimes(2);
    await expect(
      getAttestedWriteArgs(1, "finalize-job"),
    ).resolves.toMatchObject({
      owner,
      status: "failed",
      lastError: expect.stringContaining("read failed"),
    });
  });

  it("signs a new Aria section without replacing an unrelated voice recording", async () => {
    const baseUrl = "https://curio.example.test";
    vi.stubEnv("AUDIO_GENERATION_BASE_URL", baseUrl);
    vi.stubEnv("VERCEL_AUTOMATION_BYPASS_SECRET", "preview-secret");
    mocks.fetchQuery
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(publishedEpisode);
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true, attempts: 1 })
      .mockResolvedValueOnce("pending-episode")
      .mockResolvedValueOnce({
        urls: { summary: "https://cache.example.test/other.mp3" },
        metadata: { summary: getTtsProfile("edge", "en-US-JennyNeural") },
        storageIds: { summary: "unrelated" },
      })
      .mockResolvedValueOnce("https://upload.example.test/section")
      .mockResolvedValueOnce("section-record")
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("episode-1")
      .mockResolvedValueOnce({ updated: true });
    const client =
      await vi.importActual<typeof import("./tts-client")>("./tts-client");
    mocks.generateTtsAudioWithMetadata.mockImplementation(
      client.generateTtsAudioWithMetadata,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === baseUrl + "/api/tts") return edgeSpeechResponse();
        if (url === "https://upload.example.test/section") {
          return Response.json({ storageId: "section-storage-1" });
        }
        if (url === "https://upload.example.test/assets") {
          return createAssetUploadResponse(init, "generated");
        }
        return new Response(null, { status: 404 });
      }),
    );

    await expect(
      syncFeaturedPodcastEpisode({ baseUrl }),
    ).resolves.toMatchObject({ status: "created", generatedSectionCount: 1 });
    const speech = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => url === baseUrl + "/api/tts")?.[1];
    const headers = new Headers(speech?.headers);
    expect(headers.get("X-Curio-TTS-Request")).toBeTruthy();
    expect(headers.get("X-Curio-AI-Cost-Source")).toBe("featured_podcast");
    expect(headers.get("x-vercel-protection-bypass")).toBe("preview-secret");
    expect(JSON.parse(String(speech?.body))).toMatchObject({
      provider: "edge",
      voiceId: "en-US-AriaNeural",
    });
    expect(mocks.createAudioCacheSaveAttestation).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceId: "en-US-AriaNeural",
        expectedExistingStorageId: undefined,
      }),
    );
    expect(mocks.recordAudioCacheReadResultBestEffort).toHaveBeenCalledWith({
      source: "featured_podcast",
      provider: "edge",
      hit: false,
      byteLength: 0,
      durationSeconds: 0,
    });
  });

  it("attests every claim, upload, save, and finalize write on a new episode", async () => {
    mocks.fetchQuery
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(publishedEpisode);
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true, attempts: 1 })
      .mockResolvedValueOnce("pending-episode")
      .mockResolvedValueOnce({
        urls: { summary: "https://cache.example.test/summary.mp3" },
        metadata: { summary: edgeMetadata },
        durations: { summary: 11 },
      })
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("episode-1")
      .mockResolvedValueOnce({ updated: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://cache.example.test/summary.mp3") {
          return createAudioResponse();
        }
        if (url === "https://upload.example.test/assets") {
          return createAssetUploadResponse(init, "1");
        }
        return new Response(null, { status: 404 });
      }),
    );

    await expect(
      syncFeaturedPodcastEpisode({ baseUrl: "https://curio.example.test" }),
    ).resolves.toMatchObject({ status: "created" });

    expect(mocks.createAudioCacheReadAttestation).toHaveBeenCalledWith(
      expect.not.objectContaining({ ledgerSource: expect.anything() }),
    );
    expect(mocks.recordAudioCacheReadResultBestEffort).toHaveBeenCalledWith({
      source: "featured_podcast",
      provider: "edge",
      hit: true,
      byteLength: 288,
      durationSeconds: 11,
    });
    expect(mocks.fetchMutation).toHaveBeenCalledTimes(7);
    await expect(getAttestedWriteArgs(0, "claim-job")).resolves.toEqual({
      featuredDate: "2026-07-26",
      articleId: "article-1",
      owner,
      leaseMs: 8 * 60 * 1000,
    });
    await expect(getAttestedWriteArgs(1, "save-record")).resolves.toMatchObject(
      {
        featuredDate: "2026-07-26",
        articleId: "article-1",
        owner,
        status: "pending",
        provider: "edge",
      },
    );
    await expect(
      getAttestedWriteArgs(3, "generate-upload-url"),
    ).resolves.toEqual({});
    await expect(
      getAttestedWriteArgs(4, "generate-upload-url"),
    ).resolves.toEqual({});
    await expect(getAttestedWriteArgs(5, "save-record")).resolves.toMatchObject(
      {
        featuredDate: "2026-07-26",
        storageId: "audio-storage-1",
        artworkStorageId: "artwork-storage-1",
        owner,
        status: "ready",
        provider: "edge",
      },
    );
    await expect(getAttestedWriteArgs(6, "finalize-job")).resolves.toEqual({
      featuredDate: "2026-07-26",
      articleId: "article-1",
      owner,
      status: "ready",
      lastError: undefined,
    });
    expect(mocks.generateTtsAudioWithMetadata).not.toHaveBeenCalled();
  });

  it.each(["audioUrl", "artworkUrl"])(
    "does not mark the job successful if the saved %s is missing",
    async (missing) => {
      mocks.fetchQuery
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...publishedEpisode, [missing]: null });
      mocks.fetchMutation
        .mockResolvedValueOnce({ claimed: true })
        .mockResolvedValueOnce("episode-1")
        .mockResolvedValueOnce({
          urls: { summary: "https://cache.example.test/summary.mp3" },
          metadata: { summary: edgeMetadata },
        })
        .mockResolvedValueOnce("https://upload.example.test/assets")
        .mockResolvedValueOnce("https://upload.example.test/assets")
        .mockResolvedValueOnce("episode-1")
        .mockResolvedValueOnce({ updated: true });
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? createAssetUploadResponse(init, "1")
          : createAudioResponse(),
      );
      await expect(
        syncFeaturedPodcastEpisode({ baseUrl: "https://curio.example.test" }),
      ).rejects.toThrow("could not be reloaded");
      await expect(
        getAttestedWriteArgs(6, "finalize-job"),
      ).resolves.toMatchObject({
        owner,
        status: "failed",
      });
    },
  );

  it("attests failed finalization and the failed episode record", async () => {
    mocks.fetchQuery.mockResolvedValue(null);
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true, attempts: 1 })
      .mockResolvedValueOnce("pending-episode")
      .mockResolvedValueOnce({
        urls: { summary: "https://cache.example.test/summary.mp3" },
        metadata: { summary: edgeMetadata },
      })
      .mockResolvedValueOnce("failed-episode")
      .mockResolvedValueOnce({ updated: true });
    mocks.concatenateMp3Blobs.mockRejectedValue(new Error("concat exploded"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => createAudioResponse()),
    );

    await expect(
      syncFeaturedPodcastEpisode({ baseUrl: "https://curio.example.test" }),
    ).rejects.toThrow("concat exploded");

    expect(mocks.fetchMutation).toHaveBeenCalledTimes(5);
    await expect(getAttestedWriteArgs(3, "save-record")).resolves.toMatchObject(
      {
        featuredDate: "2026-07-26",
        articleId: "article-1",
        owner,
        status: "failed",
        provider: "edge",
      },
    );
    await expect(
      getAttestedWriteArgs(4, "finalize-job"),
    ).resolves.toMatchObject({
      featuredDate: "2026-07-26",
      articleId: "article-1",
      owner,
      status: "failed",
      lastError: expect.stringContaining("concat exploded"),
    });
  });

  it("leaves current artwork alone even when the published article has older narration", async () => {
    const published = {
      _id: "episode-1",
      status: "ready",
      wikiPageId: article.wikiPageId,
      title: article.title,
      narrationHash: "earlier-text",
      audioUrl: "https://cache.example.test/original.mp3",
      artworkVersion: 2,
    };
    mocks.fetchQuery.mockResolvedValue(published);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => createAudioResponse()),
    );
    await expect(
      syncFeaturedPodcastEpisode({
        baseUrl: "https://curio.example.test",
        regenArt: true,
      }),
    ).resolves.toMatchObject({ status: "already_exists", episode: published });
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
    expect(mocks.renderFeaturedPodcastArtworkPng).not.toHaveBeenCalled();
  });

  it("never starts narration when an artwork-only request cannot read the original", async () => {
    mocks.fetchQuery.mockResolvedValue({ status: "ready", audioUrl: null });
    await expect(
      syncFeaturedPodcastEpisode({
        baseUrl: "https://curio.example.test",
        regenArt: true,
      }),
    ).rejects.toThrow("Artwork refresh requires a playable recording");
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
    expect(mocks.generateTtsAudioWithMetadata).not.toHaveBeenCalled();
  });

  it("attests an artwork-only refresh without replacing older speech metadata", async () => {
    const narrationHash = buildArticleNarrationHash(article);
    const existingEpisode = {
      _id: "episode-1",
      status: "ready",
      articleId: "article-1",
      wikiPageId: article.wikiPageId,
      title: article.title,
      artworkVersion: 1,
      storageId: "original-storage",
      audioUrl: "https://cache.example.test/episode.mp3",
      narrationHash,
      durationSeconds: 24,
      ttsNormVersion: "ttsNorm:1",
    };
    mocks.fetchQuery
      .mockResolvedValueOnce(existingEpisode)
      .mockResolvedValueOnce(existingEpisode)
      .mockResolvedValueOnce({ ...existingEpisode, artworkVersion: 2 });
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true, attempts: 1 })
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("episode-1")
      .mockResolvedValueOnce({ updated: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === existingEpisode.audioUrl) return createAudioResponse();
        if (url === "https://upload.example.test/assets") {
          return createAssetUploadResponse(init, "2");
        }
        return new Response(null, { status: 404 });
      }),
    );

    await expect(
      syncFeaturedPodcastEpisode({
        baseUrl: "https://curio.example.test",
        regenArt: true,
      }),
    ).resolves.toMatchObject({
      status: "created",
      publication: { regeneratedArtwork: true },
    });

    expect(mocks.fetchMutation).toHaveBeenCalledTimes(5);
    await expect(
      getAttestedWriteArgs(1, "generate-upload-url"),
    ).resolves.toEqual({});
    await expect(
      getAttestedWriteArgs(2, "generate-upload-url"),
    ).resolves.toEqual({});
    expect(mocks.generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    await expect(getAttestedWriteArgs(3, "refresh-artwork")).resolves.toEqual({
      pipeline: "featured",
      date: "2026-07-26",
      sourceStorageId: "original-storage",
      sourceByteLength: 288,
      storageId: "audio-storage-2",
      artworkStorageId: "artwork-storage-2",
      artworkVersion: 2,
      byteLength: 288,
      owner,
    });
    await expect(
      getAttestedWriteArgs(4, "finalize-job"),
    ).resolves.toMatchObject({ status: "ready", owner });
  });

  it("fails the workflow when the ready job can no longer be finalized", async () => {
    const existingEpisode = {
      _id: "episode-1",
      status: "ready",
      articleId: "article-1",
      wikiPageId: article.wikiPageId,
      title: article.title,
      artworkVersion: 1,
      storageId: "original-storage",
      audioUrl: "https://cache.example.test/episode.mp3",
      narrationHash: buildArticleNarrationHash(article),
      durationSeconds: 24,
      ...edgeMetadata,
    };
    mocks.fetchQuery.mockResolvedValue(existingEpisode);
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true, attempts: 1 })
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("episode-1")
      .mockResolvedValueOnce({ updated: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === existingEpisode.audioUrl) return createAudioResponse();
        if (url === "https://upload.example.test/assets") {
          return createAssetUploadResponse(init, "lost");
        }
        return new Response(null, { status: 404 });
      }),
    );

    await expect(
      syncFeaturedPodcastEpisode({
        baseUrl: "https://curio.example.test",
        regenArt: true,
      }),
    ).rejects.toThrow(
      "Featured podcast job lease was lost before finalization",
    );
  });

  it("preserves a usable exact-Edge prior episode when artwork repair fails", async () => {
    const existingEpisode = {
      _id: "episode-1",
      status: "ready",
      articleId: "article-1",
      wikiPageId: article.wikiPageId,
      title: article.title,
      artworkVersion: 1,
      storageId: "original-storage",
      audioUrl: "https://cache.example.test/episode.mp3",
      narrationHash: buildArticleNarrationHash(article),
      durationSeconds: 24,
      ...edgeMetadata,
    };
    mocks.fetchQuery.mockResolvedValue(existingEpisode);
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true, attempts: 1 })
      .mockResolvedValueOnce({ updated: true });
    mocks.renderFeaturedPodcastArtworkPng.mockRejectedValue(
      new Error("artwork renderer unavailable"),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => createAudioResponse()),
    );

    await expect(
      syncFeaturedPodcastEpisode({
        baseUrl: "https://curio.example.test",
        regenArt: true,
      }),
    ).rejects.toThrow("artwork renderer unavailable");

    expect(mocks.fetchMutation).toHaveBeenCalledTimes(2);
    await expect(
      getAttestedWriteArgs(1, "finalize-job"),
    ).resolves.toMatchObject({
      owner,
      status: "failed",
    });
  });

  it("repairs a changed narration under the same ID without unpublishing it", async () => {
    const narrationHash = "older-text";
    const existingEpisode = {
      _id: "episode-1",
      status: "ready",
      articleId: "article-1",
      wikiPageId: article.wikiPageId,
      title: article.title,
      artworkVersion: 1,
      audioUrl: "https://cache.example.test/original-episode.mp3",
      narrationHash,
      durationSeconds: 24,
      provider: "openai",
      voiceId: "marin",
    };
    mocks.fetchQuery
      .mockResolvedValueOnce(existingEpisode)
      .mockResolvedValueOnce(existingEpisode)
      .mockResolvedValueOnce({
        ...existingEpisode,
        ...publishedEpisode,
        artworkVersion: 2,
      });
    mocks.fetchMutation
      .mockResolvedValueOnce({ claimed: true, attempts: 1 })
      .mockResolvedValueOnce({
        urls: { summary: "https://cache.example.test/summary.mp3" },
        metadata: { summary: edgeMetadata },
      })
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("https://upload.example.test/assets")
      .mockResolvedValueOnce("episode-1")
      .mockResolvedValueOnce({ updated: true });
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://cache.example.test/summary.mp3") {
          return createAudioResponse();
        }
        if (url === "https://upload.example.test/assets") {
          return createAssetUploadResponse(init, "3");
        }
        return new Response(null, { status: 404 });
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      syncFeaturedPodcastEpisode({
        baseUrl: "https://curio.example.test",
      }),
    ).resolves.toMatchObject({
      status: "created",
      reusedSectionCount: 1,
      totalSectionCount: 1,
      publication: { repairedExisting: true, regeneratedArtwork: false },
    });
    expect(fetchMock).not.toHaveBeenCalledWith(
      existingEpisode.audioUrl,
      expect.anything(),
    );
    expect(mocks.fetchMutation).toHaveBeenCalledTimes(6);
    await expect(getAttestedWriteArgs(4, "save-record")).resolves.toMatchObject(
      { ...edgeMetadata, owner, status: "ready", storageId: "audio-storage-3" },
    );
  });

  it.each([
    [
      "changed narration",
      {
        audioUrl: "https://cache.example.test/episode.mp3",
        narrationHash: "older-text",
      },
    ],
    ["missing audio", { audioUrl: null }],
  ] as const)(
    "keeps a ready row intact after a failed repair for %s",
    async (_condition, incompatibleFields) => {
      const existingEpisode = {
        _id: "episode-1",
        status: "ready",
        articleId: "article-1",
        wikiPageId: article.wikiPageId,
        title: article.title,
        artworkVersion: 1,
        narrationHash: buildArticleNarrationHash(article),
        durationSeconds: 24,
        ...edgeMetadata,
        ...incompatibleFields,
      };
      mocks.fetchQuery.mockResolvedValue(existingEpisode);
      mocks.fetchMutation
        .mockResolvedValueOnce({ claimed: true, attempts: 1 })
        .mockResolvedValueOnce({
          urls: { summary: "https://cache.example.test/summary.mp3" },
          metadata: { summary: edgeMetadata },
        })
        .mockResolvedValueOnce({ updated: true });
      mocks.concatenateMp3Blobs.mockRejectedValue(
        new Error("repair concatenation failed"),
      );
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => createAudioResponse()),
      );

      await expect(
        syncFeaturedPodcastEpisode({
          baseUrl: "https://curio.example.test",
        }),
      ).rejects.toThrow("repair concatenation failed");

      expect(mocks.fetchMutation).toHaveBeenCalledTimes(3);
      await expect(
        getAttestedWriteArgs(2, "finalize-job"),
      ).resolves.toMatchObject({
        owner,
        status: "failed",
        lastError: expect.stringContaining("repair concatenation failed"),
      });
    },
  );
});
