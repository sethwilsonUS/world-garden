import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { edgeMp3, edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import type { TodayWikipediaData } from "./today-snapshot";
import { getTtsMetadata, getTtsProfile } from "./tts-profile";

const mocks = vi.hoisted(() => ({
  fetchAction: vi.fn(),
  fetchMutation: vi.fn(),
  fetchQuery: vi.fn(),
  uploadBlobToConvexStorage: vi.fn(),
  generateTtsAudioWithMetadata: vi.fn(),
  createAudioCacheReadAttestation: vi.fn(),
  createAudioCacheSaveAttestation: vi.fn(),
  createAudioCacheUploadAttestation: vi.fn(),
  recordAudioCacheReadResultBestEffort: vi.fn(),
  recordAudioCacheWriteFailureBestEffort: vi.fn(),
  createAudioCacheLedgerAssetKey: vi.fn(),
}));

vi.mock("@/lib/convex-request-timeout", () => ({
  fetchConvexActionWithTimeout: mocks.fetchAction,
  fetchConvexMutationWithTimeout: mocks.fetchMutation,
  fetchConvexQueryWithTimeout: mocks.fetchQuery,
}));
vi.mock("@/convex/lib/storageUpload", () => ({
  uploadBlobToConvexStorage: mocks.uploadBlobToConvexStorage,
}));
vi.mock("@/lib/tts-client", () => ({
  generateTtsAudioWithMetadata: mocks.generateTtsAudioWithMetadata,
}));
vi.mock("@/lib/audio-server-headers", async (original) => ({
  ...(await original<typeof import("@/lib/audio-server-headers")>()),
  createAudioCacheReadAttestation: mocks.createAudioCacheReadAttestation,
  createAudioCacheSaveAttestation: mocks.createAudioCacheSaveAttestation,
  createAudioCacheUploadAttestation: mocks.createAudioCacheUploadAttestation,
}));
vi.mock("@/lib/audio-cache-ledger", () => ({
  recordAudioCacheReadResultBestEffort:
    mocks.recordAudioCacheReadResultBestEffort,
  recordAudioCacheWriteFailureBestEffort:
    mocks.recordAudioCacheWriteFailureBestEffort,
}));
vi.mock("@/lib/audio-cache-ledger-key", () => ({
  createAudioCacheLedgerAssetKey: mocks.createAudioCacheLedgerAssetKey,
}));

import { warmHomepageArticleSummaries } from "./homepage-audio-warm";

const edgeMetadata = getTtsMetadata(getTtsProfile("edge"));
const snapshot: TodayWikipediaData = {
  tfa: {
    title: "Legacy",
    extract: "",
    featuredDate: null,
    wikiPageId: "1",
  },
  trending: [],
  didYouKnow: [],
  inTheNews: [],
  pictureOfDay: null,
  onThisDay: [],
  trendingDate: null,
  trendingSource: null,
  trendingSourceType: null,
  trendingIsStale: false,
  feedDate: "2026-07-10",
  snapshotFeedDate: "2026-07-10",
  snapshotGeneratedAt: 1,
  snapshotIsStale: false,
};
const article = {
  _id: "article-1",
  title: "Legacy",
  revisionId: "revision-1",
  narrationVersion: 1,
  summary: "A sufficiently long legacy article summary.",
};

describe("homepage summary audio production adapter", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    mocks.fetchAction.mockResolvedValue(article);
    mocks.fetchMutation.mockResolvedValue({
      urls: {},
      metadata: {},
      durations: {},
      byteLengths: {},
    });
    mocks.fetchQuery.mockResolvedValue({
      urls: {},
      metadata: {},
      durations: {},
      byteLengths: {},
    });
    mocks.createAudioCacheReadAttestation.mockResolvedValue({
      issuedAt: 1,
      expiresAt: 2,
      nonce: "read",
      signature: "signature",
    });
    mocks.createAudioCacheUploadAttestation.mockResolvedValue({
      issuedAt: 1,
      expiresAt: 2,
      nonce: "upload",
      signature: "signature",
    });
    mocks.createAudioCacheSaveAttestation.mockResolvedValue({
      issuedAt: 1,
      expiresAt: 2,
      nonce: "save",
      signature: "signature",
    });
    mocks.generateTtsAudioWithMetadata.mockResolvedValue({
      blob: new Blob([edgeMp3()], { type: "audio/mpeg" }),
      metadata: edgeMetadata,
    });
    mocks.uploadBlobToConvexStorage.mockResolvedValue("storage-1");
    mocks.recordAudioCacheReadResultBestEffort.mockResolvedValue(undefined);
    mocks.recordAudioCacheWriteFailureBestEffort.mockResolvedValue(undefined);
    mocks.createAudioCacheLedgerAssetKey.mockReturnValue(
      "00000000-0000-4000-8000-000000000001",
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("falls back to the public Edge cache read when the attestation secret is missing", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "");
    mocks.createAudioCacheReadAttestation.mockRejectedValue(
      new Error("TTS_QUOTA_BYPASS_SECRET must be configured"),
    );
    mocks.fetchQuery.mockResolvedValue({
      urls: { summary: "https://audio.test/legacy.mp3" },
      metadata: { summary: edgeMetadata },
      durations: { summary: 12 },
      byteLengths: {},
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(edgeMp3(), { status: 200 })),
    );

    const result = await warmHomepageArticleSummaries({
      baseUrl: "https://curiogarden.org",
      snapshot,
    });

    expect(result).toMatchObject({
      status: "completed",
      reused: 1,
      generated: 0,
      failed: 0,
    });
    expect(mocks.fetchQuery).toHaveBeenCalledOnce();
    expect(mocks.fetchMutation).not.toHaveBeenCalled();
  });

  it("repairs only the matching short recording and stores the actual length with the ledger off", async () => {
    const client =
      await vi.importActual<typeof import("./tts-client")>("./tts-client");
    mocks.generateTtsAudioWithMetadata.mockImplementationOnce(
      client.generateTtsAudioWithMetadata,
    );
    mocks.createAudioCacheLedgerAssetKey.mockReturnValue(undefined);
    mocks.fetchMutation
      .mockResolvedValueOnce({
        urls: { summary: "https://audio.test/old.mp3" },
        metadata: { summary: edgeMetadata },
        storageIds: { summary: "storage-old" },
        byteLengths: { summary: 576 },
      })
      .mockResolvedValueOnce("https://upload.test/audio")
      .mockResolvedValueOnce("summary-record");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input) =>
        String(input) === "https://curiogarden.org/api/tts"
          ? edgeSpeechResponse()
          : new Response(edgeMp3()),
      ),
    );

    const result = await warmHomepageArticleSummaries({
      baseUrl: "https://curiogarden.org",
      snapshot,
    });
    const speech = vi
      .mocked(fetch)
      .mock.calls.find(
        ([url]) => url === "https://curiogarden.org/api/tts",
      )?.[1];
    const headers = new Headers(speech?.headers);
    expect(headers.get("X-Curio-TTS-Request")).toBeTruthy();
    expect(headers.get("X-Curio-AI-Cost-Source")).toBe("featured_audio_warm");

    expect(result).toMatchObject({ generated: 1, reused: 0, failed: 0 });
    expect(mocks.fetchMutation.mock.calls.at(-1)?.[1]).toMatchObject({
      expectedExistingStorageId: "storage-old",
      byteLength: 288,
      storageId: "storage-1",
      ...edgeMetadata,
    });
    expect(mocks.recordAudioCacheReadResultBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({ hit: false }),
      expect.any(AbortSignal),
    );
  });

  it.each([
    ["storage unavailable", () => new Response(null, { status: 503 })],
    [
      "a short transfer",
      () =>
        new Response(edgeMp3(), {
          headers: { "Content-Length": "576" },
        }),
    ],
    [
      "a late stream error",
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(edgeMp3());
            },
            pull(controller) {
              controller.error(new Error("connection lost"));
            },
          }),
        ),
    ],
  ] as const)(
    "does not count a hit or replace a summary after %s",
    async (_, response) => {
      mocks.fetchMutation.mockResolvedValue({
        urls: { summary: "https://audio.test/old.mp3" },
        metadata: { summary: edgeMetadata },
        storageIds: { summary: "storage-old" },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => response()),
      );

      const result = await warmHomepageArticleSummaries({
        baseUrl: "https://curiogarden.org",
        snapshot,
      });

      expect(result).toMatchObject({
        status: "partial",
        generated: 0,
        reused: 0,
        failed: 1,
      });
      expect(mocks.recordAudioCacheReadResultBestEffort).not.toHaveBeenCalled();
      expect(mocks.generateTtsAudioWithMetadata).not.toHaveBeenCalled();
      expect(mocks.uploadBlobToConvexStorage).not.toHaveBeenCalled();
    },
  );

  it("does not attribute upload setup failures to the cache record write", async () => {
    mocks.createAudioCacheUploadAttestation.mockRejectedValue(
      new Error("upload attestation unavailable"),
    );

    const result = await warmHomepageArticleSummaries({
      baseUrl: "https://curiogarden.org",
      snapshot,
    });

    expect(result.failed).toBe(1);
    expect(mocks.recordAudioCacheWriteFailureBestEffort).not.toHaveBeenCalled();
  });

  it("attributes a saveSectionAudioRecord failure to the cache record write", async () => {
    mocks.fetchMutation
      .mockResolvedValueOnce({
        urls: {},
        metadata: {},
        durations: {},
        byteLengths: {},
      })
      .mockResolvedValueOnce("https://upload.test/audio")
      .mockRejectedValueOnce(new Error("save failed"));

    const result = await warmHomepageArticleSummaries({
      baseUrl: "https://curiogarden.org",
      snapshot,
    });

    expect(result.failed).toBe(1);
    expect(mocks.recordAudioCacheWriteFailureBestEffort).toHaveBeenCalledWith(
      {
        ledgerAssetKey: "00000000-0000-4000-8000-000000000001",
        source: "featured_audio_warm",
        provider: "edge",
      },
      expect.any(AbortSignal),
    );
  });

  it("aborts a stalled cached-audio request instead of starting regeneration", async () => {
    vi.useFakeTimers();
    mocks.fetchMutation.mockResolvedValue({
      urls: { summary: "https://audio.test/cached.mp3" },
      metadata: { summary: edgeMetadata },
    });
    let requestSignal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url, init) => {
        requestSignal = init.signal;
        return new Promise<Response>(() => {});
      }),
    );
    const pending = warmHomepageArticleSummaries({
      baseUrl: "https://curiogarden.org",
      snapshot,
      deadlineMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      status: "partial",
      reused: 0,
      generated: 0,
      deadlineSkipped: 1,
    });
    expect(requestSignal?.aborted).toBe(true);
    expect(mocks.generateTtsAudioWithMetadata).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels an upload and prevents a late completion from saving its cache record", async () => {
    vi.useFakeTimers();
    mocks.fetchMutation
      .mockResolvedValueOnce({ urls: {}, metadata: {} })
      .mockResolvedValueOnce("https://upload.test/audio");
    let finishUpload!: (storageId: string) => void;
    mocks.uploadBlobToConvexStorage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        }),
    );
    const pending = warmHomepageArticleSummaries({
      baseUrl: "https://curiogarden.org",
      snapshot,
      deadlineMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(await pending).toMatchObject({
      status: "partial",
      generated: 0,
      deadlineSkipped: 1,
    });
    const uploadSignal = mocks.uploadBlobToConvexStorage.mock
      .calls[0][2] as AbortSignal;
    expect(uploadSignal.aborted).toBe(true);
    finishUpload("late-storage-id");
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fetchMutation).toHaveBeenCalledTimes(2);
    expect(mocks.createAudioCacheSaveAttestation).not.toHaveBeenCalled();
  });
});
