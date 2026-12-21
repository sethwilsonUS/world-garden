import { afterEach, describe, expect, it, vi } from "vitest";
import { edgeSpeechResponse } from "../../test-utils/edge-tts-audio";
import type { TtsMetadata } from "../../lib/tts-profile";
import type { Id } from "../_generated/dataModel";
import {
  getFunctionName,
  type FunctionReference,
  type FunctionReference_future,
} from "convex/server";
import {
  processViewerPlaylistEpisodeForCtx,
  type PersonalPlaylistWorkerCtx,
} from "./personalPlaylistWorker";

const buildCombinedUploadHarness = ({
  registration,
  completion,
  discard = { discarded: true, referenced: false },
  sectionSave,
}: {
  registration: { registered: boolean } | Error;
  completion: { completed: boolean } | Error;
  discard?: { discarded: boolean; referenced: boolean };
  sectionSave?: Error;
}) => {
  vi.stubEnv("AUDIO_GENERATION_BASE_URL", "https://example.com");
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "synthetic-ledger-secret");
  vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
  const episodeId = "episode-1" as Id<"personalPlaylistEpisodes">;
  const articleId = "article-1" as Id<"articles">;
  const article = {
    _id: articleId,
    title: "Mars",
    slug: "mars",
    revisionId: "100",
    narrationVersion: 2,
    summary:
      "Mars is the fourth planet from the Sun and has a long history of scientific observation.",
    sections: [],
  };
  const runQuery = vi
    .fn()
    .mockResolvedValue({ urls: {}, metadata: {}, byteLengths: {} });
  const runMutation = vi.fn(
    async (
      reference:
        | FunctionReference<"mutation", "public" | "internal">
        | FunctionReference_future<"mutation", "public" | "internal">,
      args?: unknown,
    ) => {
      switch (getFunctionName(reference)) {
        case "personalPlaylist:markViewerPlaylistEpisodeRunningInternal":
          return { claimed: true, viewerTokenIdentifier: "user-1", article };
        case "personalPlaylist:updateViewerPlaylistEpisodeProgressInternal":
          return { updated: true };
        case "audio:generateUploadUrlInternal":
          return "https://upload.test/audio";
        case "audio:saveSectionAudioRecordInternal": {
          if (sectionSave) throw sectionSave;
          const saved = args as TtsMetadata & {
            sectionKey: string;
            byteLength: number;
          };
          runQuery.mockResolvedValue({
            urls: { [saved.sectionKey]: "https://upload.test/clip" },
            metadata: { [saved.sectionKey]: saved },
            byteLengths: { [saved.sectionKey]: saved.byteLength },
          });
          return undefined;
        }
        case "personalPlaylist:registerViewerPlaylistEpisodeStorageInternal":
          if (registration instanceof Error) throw registration;
          return registration;
        case "personalPlaylist:completeViewerPlaylistEpisodeInternal":
          if (completion instanceof Error) throw completion;
          return completion;
        case "aiCostLedger:recordPipelineOutcomeInternal":
          return { created: true, disposition: "inserted" };
        case "aiCostLedger:recordCacheDecisionInternal":
          return { created: true, disposition: "inserted" };
        case "personalPlaylist:discardViewerPlaylistEpisodeStorageInternal":
          return discard;
        case "personalPlaylist:failViewerPlaylistEpisodeInternal":
          return { failed: true };
        default:
          throw new Error(`Unexpected mutation: ${getFunctionName(reference)}`);
      }
    },
  );
  const ctx = { runQuery, runMutation } satisfies PersonalPlaylistWorkerCtx;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://example.com/api/tts") return edgeSpeechResponse();
      if (url === "https://upload.test/clip") return edgeSpeechResponse();
      if (url === "https://upload.test/audio") {
        if (init?.body instanceof Blob) {
          return Response.json({ storageId: "section-storage" });
        }
        await new Response(init?.body).arrayBuffer();
        return Response.json({ storageId: "combined-storage" });
      }
      if (url.endsWith("/api/article/mars/artwork")) {
        return new Response("not found", { status: 404 });
      }
      throw new Error(`Unexpected fetch request: ${url}`);
    }),
  );

  return { ctx, episodeId, runMutation };
};

describe("personal playlist worker orchestration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("persists the generated and reused section summary with the lease run key", async () => {
    const { ctx, episodeId, runMutation } = buildCombinedUploadHarness({
      registration: { registered: true },
      completion: { completed: true },
    });

    await processViewerPlaylistEpisodeForCtx(ctx, { episodeId });

    const pipelineCall = runMutation.mock.calls.find(
      ([reference]) =>
        getFunctionName(reference) ===
        "aiCostLedger:recordPipelineOutcomeInternal",
    );
    const pipelineArgs = pipelineCall?.[1] as { eventKey?: string } | undefined;
    expect(pipelineArgs).toEqual({
      eventKey: expect.stringMatching(
        /^opaque:pipeline-personal-playlist:[a-f0-9]{64}$/,
      ),
      source: "personal_playlist",
      provider: "edge",
      operation: "tts",
      generatedSections: 1,
      reusedSections: 0,
      recordedAt: expect.any(Number),
    });
    expect(pipelineArgs?.eventKey).not.toContain(String(episodeId));
  });

  it("records a section cache write failure after generation and still follows worker failure handling", async () => {
    const { ctx, episodeId, runMutation } = buildCombinedUploadHarness({
      registration: { registered: true },
      completion: { completed: true },
      sectionSave: new Error("cache save unavailable"),
    });

    await processViewerPlaylistEpisodeForCtx(ctx, { episodeId });

    const cacheFailureCall = runMutation.mock.calls.find(
      ([reference]) =>
        getFunctionName(reference) ===
        "aiCostLedger:recordCacheDecisionInternal",
    );
    expect(cacheFailureCall?.[1]).toMatchObject({
      eventKey: expect.stringMatching(/^cache-write-failure:/),
      source: "personal_playlist",
      provider: "edge",
      operation: "tts",
      cacheWriteFailures: 1,
      uniqueGeneratedAssets: 0,
    });
    expect(
      runMutation.mock.calls.map(([reference]) => getFunctionName(reference)),
    ).toContain("personalPlaylist:failViewerPlaylistEpisodeInternal");
  });

  it("compensates for a combined-upload registration failure", async () => {
    const { ctx, episodeId, runMutation } = buildCombinedUploadHarness({
      registration: new Error(
        "[CONVEX] POST https://example.test/storage?token=secret",
      ),
      completion: { completed: true },
    });

    await processViewerPlaylistEpisodeForCtx(ctx, { episodeId });

    const discardCall = runMutation.mock.calls.find(
      ([reference]) =>
        getFunctionName(reference) ===
        "personalPlaylist:discardViewerPlaylistEpisodeStorageInternal",
    );
    expect(discardCall?.[1]).toEqual({
      episodeId,
      viewerTokenIdentifier: "user-1",
      owner: expect.stringMatching(/^aria:/),
      storageId: "combined-storage",
    });
    const failureCall = runMutation.mock.calls.find(
      ([reference]) =>
        getFunctionName(reference) ===
        "personalPlaylist:failViewerPlaylistEpisodeInternal",
    );
    expect(failureCall?.[1]).toEqual({
      episodeId,
      owner: expect.stringMatching(/^aria:/),
    });
  });

  it("discards a registered upload when completion is refused", async () => {
    const { ctx, episodeId, runMutation } = buildCombinedUploadHarness({
      registration: { registered: true },
      completion: { completed: false },
    });

    await processViewerPlaylistEpisodeForCtx(ctx, { episodeId });

    const discardCall = runMutation.mock.calls.find(
      ([reference]) =>
        getFunctionName(reference) ===
        "personalPlaylist:discardViewerPlaylistEpisodeStorageInternal",
    );
    expect(discardCall?.[1]).toEqual({
      episodeId,
      viewerTokenIdentifier: "user-1",
      owner: expect.stringMatching(/^aria:/),
      storageId: "combined-storage",
    });
    expect(
      runMutation.mock.calls.map(([reference]) => getFunctionName(reference)),
    ).toContain("personalPlaylist:failViewerPlaylistEpisodeInternal");
  });

  it("preserves a blob when completion committed but its response was lost", async () => {
    const { ctx, episodeId, runMutation } = buildCombinedUploadHarness({
      registration: { registered: true },
      completion: new Error("completion response lost"),
      discard: { discarded: false, referenced: true },
    });

    await processViewerPlaylistEpisodeForCtx(ctx, { episodeId });

    const discardCall = runMutation.mock.calls.find(
      ([reference]) =>
        getFunctionName(reference) ===
        "personalPlaylist:discardViewerPlaylistEpisodeStorageInternal",
    );
    expect(discardCall?.[1]).toEqual({
      episodeId,
      viewerTokenIdentifier: "user-1",
      owner: expect.stringMatching(/^aria:/),
      storageId: "combined-storage",
    });
    const calledMutationNames = runMutation.mock.calls.map(([reference]) =>
      getFunctionName(reference),
    );
    expect(calledMutationNames).not.toContain(
      "personalPlaylist:failViewerPlaylistEpisodeInternal",
    );
  });
});
