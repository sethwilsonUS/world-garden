import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_OWNED_AUDIO_STORAGE_CONTENT_TYPE,
  GUEST_ARTICLE_EXPORT_CONTENT_TYPE,
} from "../lib/account-owned-audio-storage";
import { getFunctionName } from "convex/server";
import type { Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { createTestConvex } from "../test-utils/convex";
import { edgeMp3 } from "../test-utils/edge-tts-audio";
import {
  assertCurrentSectionAudioCacheContract,
  assertSectionAudioCacheAccess,
  assertSectionAudioCacheReadAccess,
  assertSectionAudioCacheWriteAccess,
  assertSectionAudioKeyCanBeSaved,
  assertSectionAudioLedgerMetadata,
  getSectionAudioWriteCounters,
  hasExternalConsumptionUnknown,
  getAllSectionAudio,
  getAllSectionAudioForServer,
  getAllSectionAudioInternal,
  isQuarantinedContextAudioKey,
  recordSectionAudioCacheReadResult,
  recordSectionAudioCacheWriteFailure,
  saveSectionAudioRecord,
  saveSectionAudioRecordInternal,
  matchingSectionAudioVariants,
  summarizeSectionAudioCacheRead,
} from "./audio";
import {
  AUDIO_CACHE_READ_ATTESTATION_SCOPE,
  AUDIO_CACHE_READ_RESULT_ATTESTATION_SCOPE,
  AUDIO_CACHE_SAVE_ATTESTATION_SCOPE,
  AUDIO_CACHE_UPLOAD_ATTESTATION_SCOPE,
  AUDIO_CACHE_WRITE_FAILURE_ATTESTATION_SCOPE,
  buildAudioCacheSaveAttestationPayload,
  buildAudioCacheReadAttestationPayload,
  buildAudioCacheReadResultAttestationPayload,
  buildAudioCacheWriteFailureAttestationPayload,
  buildAudioCacheUploadAttestationPayload,
} from "../lib/audio-cache-attestation";
import { createServerAttestation } from "../lib/server-attestation";
import { buildArticleNarrationTracks } from "../lib/section-narration";
import { registeredInvoker } from "./testing/registeredFunctions";

const openAiKey =
  "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3";
const edgeKey = "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3";
const sourceHash = "section-narration:1:test";
const trustedCacheContract = {
  cacheContractVersion: 1,
  ttsNormVersion: "ttsNorm:3",
};

const article = {
  title: "The Shire",
  revisionId: "12",
  summary: "The Shire was home to the hobbits.",
  sections: [
    { title: "History", level: 2, content: "The Shire was founded in 1601." },
  ],
};
const [summaryTrack, historyTrack] = buildArticleNarrationTracks(article);
const aria = {
  provider: "edge",
  model: "edge-tts",
  voiceId: "en-US-AriaNeural",
  promptVersion: "edge-default",
  ttsNormVersion: "ttsNorm:3",
  ttsCacheKey: edgeKey,
};
const articleId = "article-1" as Id<"articles">;
const sharedSummary = {
  ...aria,
  articleId,
  sectionKey: "summary",
  sourceHash: summaryTrack.sourceHash,
  cacheContractVersion: 1,
  storageId: "good",
  ledgerAssetKey: "00000000-0000-4000-8000-000000000001",
};
const readArgs = {
  articleId,
  ttsNormVersion: "ttsNorm:3",
  ttsCacheKey: edgeKey,
  sourceHashes: [
    { sectionKey: "summary", sourceHash: summaryTrack.sourceHash },
    { sectionKey: "section-0", sourceHash: historyTrack.sourceHash },
  ],
};
const readContext = (
  rows: unknown[],
  currentArticle: typeof article | null = article,
) => ({
  db: {
    get: async () => currentArticle,
    system: {
      get: async (_table: string, id: string) => ({
        size: 288,
        contentType:
          id === "private-file"
            ? ACCOUNT_OWNED_AUDIO_STORAGE_CONTENT_TYPE
            : id === "guest-export"
              ? GUEST_ARTICLE_EXPORT_CONTENT_TYPE
              : "audio/mpeg",
      }),
    },
    query: () => ({ withIndex: () => ({ collect: async () => rows }) }),
  },
  storage: {
    getUrl: vi.fn(async (id: string) =>
      id === "missing" ? null : "https://stored.example/" + id,
    ),
  },
});

describe("public Section Audio", () => {
  it("never resolves a guest or private combined upload or a restricted alias mislabeled as Aria", async () => {
    const ctx = readContext([
      { ...sharedSummary, storageId: "private-file" },
      { ...sharedSummary, storageId: "guest-export" },
      { ...sharedSummary, storageId: "restricted-alias" },
      {
        ...sharedSummary,
        storageId: "restricted-alias",
        ttsCacheKey: openAiKey,
        provider: "openai",
      },
      sharedSummary,
    ]);
    for (const result of [
      await registeredInvoker(getAllSectionAudio)(ctx, readArgs),
      await registeredInvoker(getAllSectionAudioInternal)(ctx, readArgs),
    ]) {
      expect(result.urls).toEqual({ summary: "https://stored.example/good" });
    }
    expect(ctx.storage.getUrl.mock.calls).toEqual([["good"], ["good"]]);
  });

  it("gives trusted callers the exact repair target even for a missing object", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_READ_ATTESTATION_SCOPE,
      payload: buildAudioCacheReadAttestationPayload(readArgs),
      secret: "server-secret",
    });
    const ctx = readContext([
      { ...sharedSummary, voiceId: "marin", storageId: "bad" },
      { ...sharedSummary, storageId: "missing" },
      {
        ...sharedSummary,
        sectionKey: "section-0",
        sourceHash: historyTrack.sourceHash,
        storageId: "history",
      },
    ]);
    for (const result of [
      await registeredInvoker(getAllSectionAudioInternal)(ctx, readArgs),
      await registeredInvoker(getAllSectionAudioForServer)(ctx, {
        ...readArgs,
        attestation,
      }),
    ]) {
      expect(result).toMatchObject({
        urls: { "section-0": "https://stored.example/history" },
        storageIds: { summary: "missing", "section-0": "history" },
        ledgerAssetKeys: { summary: sharedSummary.ledgerAssetKey },
      });
    }
    expect(ctx.storage.getUrl).not.toHaveBeenCalledWith("bad");
  });

  it("withholds stale sources and missing articles from every Aria read", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_READ_ATTESTATION_SCOPE,
      payload: buildAudioCacheReadAttestationPayload(readArgs),
      secret: "server-secret",
    });
    for (const current of [null, { ...article, revisionId: "13" }]) {
      const ctx = readContext([sharedSummary], current);
      for (const result of [
        await registeredInvoker(getAllSectionAudio)(ctx, readArgs),
        await registeredInvoker(getAllSectionAudioInternal)(ctx, readArgs),
        await registeredInvoker(getAllSectionAudioForServer)(ctx, {
          ...readArgs,
          attestation,
        }),
      ]) {
        expect(result.urls).toEqual({});
      }
      expect(ctx.storage.getUrl).not.toHaveBeenCalled();
    }
  });
  it("accepts only the fixed Aria key publicly", async () => {
    const ctx = readContext([sharedSummary]);
    for (const key of [openAiKey, edgeKey.replace("Aria", "Guy")]) {
      await expect(
        registeredInvoker(getAllSectionAudio)(ctx, {
          ...readArgs,
          ttsCacheKey: key,
        }),
      ).rejects.toThrow();
    }
    expect(ctx.storage.getUrl).not.toHaveBeenCalled();
  });
  it("resolves only attested Aria clips for current public tracks, even with contradictory duplicates", async () => {
    const context = readContext([
      ...[
        { provider: "openai", voiceId: "marin", ttsCacheKey: openAiKey },
        { provider: "openai" },
        { model: "gpt-4o-mini-tts" },
        { promptVersion: undefined },
        { voiceId: "marin" },
        { ttsNormVersion: "ttsNorm:2" },
        { cacheContractVersion: undefined },
        { sectionKey: "context-summary-map" },
        { sourceHash: "old" },
      ].map((overrides) => ({
        ...sharedSummary,
        ...overrides,
        storageId: "restricted",
      })),
      { ...sharedSummary, storageId: "missing" },
      sharedSummary,
      {
        ...sharedSummary,
        sectionKey: "section-0",
        sourceHash: historyTrack.sourceHash,
        storageId: "history",
        byteLength: 288,
        durationSeconds: 15,
      },
    ]);
    const result = await registeredInvoker(getAllSectionAudio)(context, {
      ...readArgs,
      sourceHashes: [
        ...readArgs.sourceHashes,
        {
          sectionKey: "context-summary-map",
          sourceHash: summaryTrack.sourceHash,
        },
      ],
    });
    expect(result).toEqual({
      urls: {
        summary: "https://stored.example/good",
        "section-0": "https://stored.example/history",
      },
      metadata: { summary: aria, "section-0": aria },
      byteLengths: { "section-0": 288 },
      durations: { "section-0": 15 },
    });
    expect(context.storage.getUrl).not.toHaveBeenCalledWith("restricted");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("section audio provider access", () => {
  it("allows public reads of canonical Edge audio", () => {
    expect(() => assertSectionAudioCacheAccess(edgeKey)).not.toThrow();
  });

  it("keeps raw OpenAI cache URLs server-only", () => {
    expect(() => assertSectionAudioCacheAccess(openAiKey)).toThrow(
      "OpenAI cache URLs are server-only.",
    );
  });

  it("quarantines every cache contract from before trusted writes", () => {
    const oldEdgeKey =
      "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:2";

    expect(() =>
      assertCurrentSectionAudioCacheContract("ttsNorm:2", oldEdgeKey),
    ).toThrow("Unsupported TTS cache version.");
    expect(() =>
      assertCurrentSectionAudioCacheContract("ttsNorm:3", edgeKey),
    ).not.toThrow();
  });

  it("requires a valid server attestation for every public cache write", async () => {
    const payload = buildAudioCacheUploadAttestationPayload();
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_UPLOAD_ATTESTATION_SCOPE,
      payload,
      secret: "server-secret",
      now: 1_000,
      nonce: "test-nonce",
    });

    await expect(
      assertSectionAudioCacheWriteAccess({
        scope: AUDIO_CACHE_UPLOAD_ATTESTATION_SCOPE,
        payload,
        secret: "server-secret",
        now: 1_001,
      }),
    ).rejects.toThrow("A valid server attestation is required to cache audio.");
    await expect(
      assertSectionAudioCacheWriteAccess({
        attestation,
        scope: AUDIO_CACHE_UPLOAD_ATTESTATION_SCOPE,
        payload,
        secret: "wrong-secret",
        now: 1_001,
      }),
    ).rejects.toThrow("A valid server attestation is required to cache audio.");
    await expect(
      assertSectionAudioCacheWriteAccess({
        attestation,
        scope: AUDIO_CACHE_SAVE_ATTESTATION_SCOPE,
        payload,
        secret: "server-secret",
        now: 1_001,
      }),
    ).rejects.toThrow("A valid server attestation is required to cache audio.");
    await expect(
      assertSectionAudioCacheWriteAccess({
        attestation,
        scope: AUDIO_CACHE_UPLOAD_ATTESTATION_SCOPE,
        payload,
        secret: "server-secret",
        now: 1_001,
      }),
    ).resolves.toBeUndefined();
  });

  it("requires a payload-bound server attestation for protected reads", async () => {
    const readArgs = {
      articleId: "article-1" as Id<"articles">,
      ttsNormVersion: "ttsNorm:3",
      ttsCacheKey: openAiKey,
      sourceHashes: [{ sectionKey: "summary", sourceHash }],
    };
    const payload = buildAudioCacheReadAttestationPayload(readArgs);
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_READ_ATTESTATION_SCOPE,
      payload,
      secret: "server-secret",
      now: 1_000,
      nonce: "read-test-nonce",
    });

    await expect(
      assertSectionAudioCacheReadAccess({
        attestation,
        payload,
        secret: "server-secret",
        now: 1_001,
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertSectionAudioCacheReadAccess({
        attestation,
        payload: buildAudioCacheReadAttestationPayload({
          ...readArgs,
          sourceHashes: [
            { sectionKey: "summary", sourceHash: "attacker-source" },
          ],
        }),
        secret: "server-secret",
        now: 1_001,
      }),
    ).rejects.toThrow(
      "A valid server attestation is required to read protected audio.",
    );
  });

  it("fails closed for malformed public cache keys", () => {
    expect(() => assertSectionAudioCacheAccess("legacy-or-unknown")).toThrow(
      "Unsupported TTS cache version.",
    );
  });
});

describe("matchingSectionAudioVariants", () => {
  it("prefers the requested provider variant over legacy normalization matches", () => {
    const selected = matchingSectionAudioVariants(
      [
        {
          ...trustedCacheContract,
          sectionKey: "summary",
          sourceHash,
          storageId: "edge-storage",
          ttsCacheKey: edgeKey,
        },
        {
          ...trustedCacheContract,
          sectionKey: "summary",
          sourceHash,
          storageId: "openai-storage",
          ttsCacheKey: openAiKey,
        },
        {
          sectionKey: "summary",
          sourceHash,
          storageId: "legacy-storage",
          ttsNormVersion: "ttsNorm:2",
        },
      ],
      {
        sectionKey: "summary",
        ttsNormVersion: "ttsNorm:3",
        ttsCacheKey: openAiKey,
        sourceHash,
      },
    );

    expect(selected.map(({ storageId }) => storageId)).toEqual([
      "openai-storage",
    ]);
  });

  it("does not use legacy audio when a provider cache key is requested", () => {
    const selected = matchingSectionAudioVariants(
      [
        {
          sectionKey: "summary",
          sourceHash,
          storageId: "legacy-storage",
          ttsNormVersion: "ttsNorm:2",
        },
      ],
      {
        sectionKey: "summary",
        ttsNormVersion: "ttsNorm:3",
        ttsCacheKey: openAiKey,
        sourceHash,
      },
    );

    expect(selected).toEqual([]);
  });

  it("does not trust a matching cache row from before attestations", () => {
    const selected = matchingSectionAudioVariants(
      [
        {
          sectionKey: "summary",
          sourceHash,
          storageId: "untrusted-storage",
          ttsNormVersion: "ttsNorm:3",
          ttsCacheKey: openAiKey,
        },
      ],
      {
        sectionKey: "summary",
        ttsNormVersion: "ttsNorm:3",
        ttsCacheKey: openAiKey,
        sourceHash,
      },
    );

    expect(selected).toEqual([]);
  });

  it.each(["context-summary-map-hash", "context-description-timeline-hash"])(
    "quarantines legacy context narration reads for %s",
    (sectionKey) => {
      const selected = matchingSectionAudioVariants(
        [
          {
            sectionKey,
            ...trustedCacheContract,
            sourceHash,
            storageId: "legacy-context-storage",
            ttsCacheKey: openAiKey,
          },
        ],
        {
          sectionKey,
          ttsNormVersion: "ttsNorm:3",
          ttsCacheKey: openAiKey,
          sourceHash,
        },
      );

      expect(selected).toEqual([]);
      expect(isQuarantinedContextAudioKey(sectionKey)).toBe(true);
    },
  );

  it.each(["summary", "section-0", "contextual-history"])(
    "continues to allow ordinary article audio for %s",
    (sectionKey) => {
      expect(isQuarantinedContextAudioKey(sectionKey)).toBe(false);
      expect(() => assertSectionAudioKeyCanBeSaved(sectionKey)).not.toThrow();
    },
  );

  it("rejects audio rendered from different narration text", () => {
    const selected = matchingSectionAudioVariants(
      [
        {
          sectionKey: "summary",
          ...trustedCacheContract,
          sourceHash: "old-source",
          storageId: "old-storage",
          ttsCacheKey: openAiKey,
        },
      ],
      {
        sectionKey: "summary",
        sourceHash: "current-source",
        ttsNormVersion: "ttsNorm:3",
        ttsCacheKey: openAiKey,
      },
    );

    expect(selected).toEqual([]);
  });

  it.each(["context-summary-map-hash", "context-description-timeline-hash"])(
    "rejects future context narration saves for %s",
    (sectionKey) => {
      expect(() => assertSectionAudioKeyCanBeSaved(sectionKey)).toThrow(
        "Context narration audio is no longer supported.",
      );
    },
  );
});

describe("getSectionAudioWriteCounters", () => {
  it("counts one unique insert without overcounting retries or races", () => {
    expect(getSectionAudioWriteCounters("inserted")).toEqual({
      uniqueGeneratedAssets: 1,
      concurrentGenerationRaces: 0,
      idempotentRetryWrites: 0,
    });
    expect(getSectionAudioWriteCounters("idempotent_retry")).toEqual({
      uniqueGeneratedAssets: 0,
      concurrentGenerationRaces: 0,
      idempotentRetryWrites: 1,
    });
    expect(getSectionAudioWriteCounters("competing_generation")).toEqual({
      uniqueGeneratedAssets: 0,
      concurrentGenerationRaces: 1,
      idempotentRetryWrites: 0,
    });
  });
});

describe("summarizeSectionAudioCacheRead", () => {
  it("counts served cache units and known bytes without exposing asset keys", () => {
    expect(
      summarizeSectionAudioCacheRead({
        requestedSectionKeys: ["summary", "section-0", "summary"],
        servedRecords: [
          {
            sectionKey: "summary",
            byteLength: 2_048,
            durationSeconds: 12,
          },
        ],
      }),
    ).toEqual({
      requests: 2,
      hits: 1,
      misses: 1,
      reusedAssetServes: 1,
      avoidedGeneration: 1,
      bytes: 2_048,
      seconds: 12,
    });
  });
});

describe("assertSectionAudioLedgerMetadata", () => {
  it("accepts bounded opaque asset keys and safe byte counts", () => {
    expect(() =>
      assertSectionAudioLedgerMetadata({
        byteLength: 3,
        ledgerAssetKey: "00000000-0000-4000-8000-000000000001",
      }),
    ).not.toThrow();
  });

  it("rejects unsafe byte counts and descriptive asset keys", () => {
    expect(() =>
      assertSectionAudioLedgerMetadata({
        byteLength: -1,
        ledgerAssetKey: "00000000-0000-4000-8000-000000000001",
      }),
    ).toThrow("byte length");
    expect(() =>
      assertSectionAudioLedgerMetadata({
        byteLength: 3,
        ledgerAssetKey: "The Silmarillion summary audio",
      }),
    ).toThrow("asset key");
  });
});

describe("hasExternalConsumptionUnknown", () => {
  it("keeps direct podcast/download generation unknown without hiding warm-cache observability", () => {
    expect(hasExternalConsumptionUnknown("interactive_article")).toBe(false);
    expect(hasExternalConsumptionUnknown("featured_audio_warm")).toBe(false);
    expect(hasExternalConsumptionUnknown("article_audio_export")).toBe(true);
    expect(hasExternalConsumptionUnknown("personal_playlist")).toBe(true);
    expect(hasExternalConsumptionUnknown("featured_podcast")).toBe(true);
    expect(hasExternalConsumptionUnknown("trending_podcast")).toBe(true);
    expect(hasExternalConsumptionUnknown("picture_of_day")).toBe(true);
    expect(hasExternalConsumptionUnknown("unknown")).toBe(true);
  });
});

const newSummary = {
  articleId,
  ...aria,
  sectionKey: "summary",
  sourceHash: summaryTrack.sourceHash,
  storageId: "storage-new" as Id<"_storage">,
};
const writeContext = (rows: unknown[] = [], size = 288) => {
  const read = readContext(rows);
  return {
    db: {
      ...read.db,
      query: () => ({
        withIndex: () => ({
          first: async () => rows[0] ?? null,
          collect: async () => rows,
        }),
      }),
      system: {
        get: async (table: string, id: string) =>
          id === "missing"
            ? null
            : {
                ...(await read.db.system.get(table, id)),
                size,
              },
      },
      insert: vi.fn(async (_table: string, row: Record<string, unknown>) => {
        rows.push({ ...row, _id: "audio-new" });
        return "audio-new";
      }),
      patch: vi.fn(async (id: string, patch: Record<string, unknown>) => {
        const index = rows.findIndex(
          (row) => (row as { _id: string })._id === id,
        );
        rows[index] = { ...(rows[index] as object), ...patch };
      }),
      delete: vi.fn(),
    },
    storage: { ...read.storage, delete: vi.fn() },
    scheduler: { runAfter: vi.fn().mockResolvedValue("scheduled") },
  };
};

describe("writing Section Audio", () => {
  it.each(["attested", "internal"])(
    "repairs a deleted object on an %s cache miss without an observed ID and preserves the racing winner",
    async (caller) => {
      vi.stubEnv("AI_COST_LEDGER_MODE", "off");
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
      const t = createTestConvex();
      const clip = new Blob([edgeMp3()], { type: "audio/mpeg" });
      const { articleId, rowId, privateId, replacementId, late } = await t.run(
        async (ctx) => {
          const articleId = await ctx.db.insert("articles", {
            ...article,
            language: "en",
            wikiPageId: "123",
            lastFetchedAt: Date.now(),
          });
          const privateId = await ctx.storage.store(
            new Blob([edgeMp3()], {
              type: ACCOUNT_OWNED_AUDIO_STORAGE_CONTENT_TYPE,
            }),
          );
          const row = { ...sharedSummary, articleId, createdAt: Date.now() };
          await ctx.db.insert("sectionAudio", { ...row, storageId: privateId });
          const missing = await ctx.storage.store(clip);
          const rowId = await ctx.db.insert("sectionAudio", {
            ...row,
            storageId: missing,
          });
          await ctx.storage.delete(missing);
          // Both callers finish uploading before either saves a cache record.
          const replacementId = await ctx.storage.store(clip);
          const late = await ctx.storage.store(clip);
          return { articleId, rowId, privateId, replacementId, late };
        },
      );
      const read = { ...readArgs, articleId };
      expect((await t.query(api.audio.getAllSectionAudio, read)).urls).toEqual(
        {},
      );
      const args = { ...newSummary, articleId, storageId: replacementId };
      const saved =
        caller === "attested"
          ? await t.mutation(api.audio.saveSectionAudioRecord, {
              ...args,
              attestation: await createServerAttestation({
                scope: AUDIO_CACHE_SAVE_ATTESTATION_SCOPE,
                payload: buildAudioCacheSaveAttestationPayload(args),
                secret: "server-secret",
              }),
            })
          : await t.mutation(
              internal.audio.saveSectionAudioRecordInternal,
              args,
            );
      expect(saved).toBe(rowId);
      expect(
        await t.run((ctx) => ctx.db.get("sectionAudio", rowId)),
      ).toMatchObject({
        storageId: replacementId,
        byteLength: clip.size,
      });

      expect(
        await t.mutation(internal.audio.saveSectionAudioRecordInternal, {
          ...args,
          storageId: late,
        }),
      ).toBe(rowId);
      const winner = await t.run((ctx) => ctx.storage.getUrl(replacementId));
      expect(winner).toBeTruthy();
      expect((await t.query(api.audio.getAllSectionAudio, read)).urls).toEqual({
        summary: winner,
      });
      expect(await t.run((ctx) => ctx.storage.getUrl(late))).toBeNull();
      expect(
        await t.run((ctx) => ctx.db.system.get("_storage", privateId)),
      ).toMatchObject({
        contentType: ACCOUNT_OWNED_AUDIO_STORAGE_CONTENT_TYPE,
      });
    },
  );

  it("keeps a stored file if its URL is unavailable and no repair target was specified", async () => {
    const ctx = writeContext([{ ...sharedSummary, _id: "live" }]);
    ctx.storage.getUrl.mockResolvedValueOnce(null);
    await registeredInvoker(saveSectionAudioRecordInternal)(ctx, newSummary);
    expect(ctx.db.patch).not.toHaveBeenCalled();
    expect(
      (await registeredInvoker(getAllSectionAudio)(ctx, readArgs)).urls,
    ).toEqual({
      summary: "https://stored.example/good",
    });
  });

  it("does not let a stale repair claim a different missing file", async () => {
    const ctx = writeContext([
      { ...sharedSummary, _id: "other", storageId: "missing" },
    ]);
    await registeredInvoker(saveSectionAudioRecordInternal)(ctx, {
      ...newSummary,
      expectedExistingStorageId: "different" as Id<"_storage">,
    });
    expect(ctx.db.patch).not.toHaveBeenCalled();
    expect(ctx.storage.delete.mock.calls).toEqual([["storage-new"]]);
  });

  it("rejects wrong voice, incomplete metadata, stale narration, combined uploads and mismatched bytes on either save path", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    const ctx = writeContext();
    for (const change of [
      { provider: "openai", ttsCacheKey: openAiKey, voiceId: "marin" },
      { voiceId: "marin" },
      { model: undefined },
      { promptVersion: "" },
      { sourceHash: "old" },
      { sectionKey: "section-100" },
      { byteLength: 576 },
      { storageId: "private-file" as Id<"_storage"> },
      { storageId: "guest-export" as Id<"_storage"> },
    ]) {
      const args = { ...newSummary, ...change };
      const attestation = await createServerAttestation({
        scope: AUDIO_CACHE_SAVE_ATTESTATION_SCOPE,
        payload: buildAudioCacheSaveAttestationPayload(args),
        secret: "server-secret",
      });
      await expect(
        registeredInvoker(saveSectionAudioRecord)(ctx, {
          ...args,
          attestation,
        }),
      ).rejects.toThrow();
      await expect(
        registeredInvoker(saveSectionAudioRecordInternal)(ctx, args),
      ).rejects.toThrow();
    }
    expect(ctx.db.insert).not.toHaveBeenCalled();
  });
});

describe("section audio ledger scheduling", () => {
  it("returns cached audio while scheduling its idempotent cache-read event", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    const now = Date.now();
    const args = {
      articleId: "article-1" as Id<"articles">,
      ttsNormVersion: "ttsNorm:3",
      ttsCacheKey: openAiKey,
      sourceHashes: [{ sectionKey: "summary", sourceHash }],
      ledgerSource: "interactive_article" as const,
    };
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_READ_ATTESTATION_SCOPE,
      payload: buildAudioCacheReadAttestationPayload(args),
      secret: "server-secret",
      now,
      nonce: "cache-read-nonce",
    });
    const runAfter = vi.fn().mockResolvedValue("scheduled-1");
    const handler = registeredInvoker(getAllSectionAudioForServer);

    await expect(
      handler(
        {
          db: {
            query: vi.fn(() => ({
              withIndex: vi.fn(() => ({
                collect: async () => [
                  {
                    _id: "audio-1",
                    ...trustedCacheContract,
                    articleId: "article-1",
                    sectionKey: "summary",
                    sourceHash,
                    storageId: "storage-1",
                    ttsCacheKey: openAiKey,
                    provider: "openai",
                    byteLength: 2_048,
                    durationSeconds: 12,
                  },
                ],
              })),
            })),
          },
          storage: {
            getUrl: vi.fn().mockResolvedValue("https://cdn.test/summary.mp3"),
          },
          scheduler: { runAfter },
        },
        { ...args, attestation },
      ),
    ).resolves.toMatchObject({
      urls: { summary: "https://cdn.test/summary.mp3" },
      durations: { summary: 12 },
    });

    expect(runAfter).toHaveBeenCalledOnce();
    expect(getFunctionName(runAfter.mock.calls[0][1])).toBe(
      "aiCostLedger:recordCacheDecisionInternal",
    );
    expect(runAfter.mock.calls[0][2]).toMatchObject({
      eventKey: "cache-read:cache-read-nonce",
      source: "interactive_article",
      provider: "openai",
      requests: 1,
      hits: 1,
      misses: 0,
      reusedAssetServes: 1,
      avoidedGeneration: 1,
    });
  });

  it("records a legacy cache hit whose byte length is unknown", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    const input = {
      source: "featured_audio_warm" as const,
      provider: "edge" as const,
      hit: true,
      byteLength: 0,
      durationSeconds: 12,
    };
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_READ_RESULT_ATTESTATION_SCOPE,
      payload: buildAudioCacheReadResultAttestationPayload(input),
      secret: "server-secret",
      now: Date.now(),
      nonce: "legacy-cache-read-result-nonce",
    });
    const runAfter = vi.fn().mockResolvedValue("scheduled-legacy-hit");
    const handler = registeredInvoker(recordSectionAudioCacheReadResult);

    await expect(
      handler({ scheduler: { runAfter } }, { ...input, attestation }),
    ).resolves.toEqual({ created: true, disposition: "inserted" });

    expect(runAfter).toHaveBeenCalledOnce();
    expect(runAfter.mock.calls[0][2]).toMatchObject({
      source: "featured_audio_warm",
      provider: "edge",
      hits: 1,
      misses: 0,
      reusedAssetServes: 1,
      avoidedGeneration: 1,
      bytes: 0,
      seconds: 12,
    });
  });

  const incoming = {
    ...newSummary,
    durationSeconds: 12,
    byteLength: 288,
    ledgerAssetKey: "00000000-0000-4000-8000-000000000002",
    ledgerSource: "interactive_article" as const,
  };

  it("commits a section save result even when ledger enqueueing fails", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    const ctx = writeContext();
    ctx.scheduler.runAfter.mockRejectedValue(
      new Error("scheduler unavailable"),
    );
    await expect(
      registeredInvoker(saveSectionAudioRecordInternal)(ctx, incoming),
    ).resolves.toBe("audio-new");
    expect(
      (await registeredInvoker(getAllSectionAudio)(ctx, readArgs)).urls,
    ).toEqual({
      summary: "https://stored.example/storage-new",
    });
    const { runAfter } = ctx.scheduler;
    expect(runAfter.mock.calls.map((call) => getFunctionName(call[1]))).toEqual(
      [
        "aiCostLedger:recordGenerationAssetInternal",
        "aiCostLedger:recordCacheDecisionInternal",
      ],
    );
    expect(runAfter.mock.calls[0][2]).toMatchObject({
      eventKey: incoming.ledgerAssetKey,
      source: "interactive_article",
      provider: "edge",
      byteLength: 288,
    });
    expect(runAfter.mock.calls[1][2]).toMatchObject({
      eventKey: "cache-write:00000000-0000-4000-8000-000000000002:inserted",
      source: "interactive_article",
      provider: "edge",
      uniqueGeneratedAssets: 1,
    });
  });

  it("counts a repeated save without deleting its own live upload", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    const ctx = writeContext();
    const save = registeredInvoker(saveSectionAudioRecordInternal);
    await save(ctx, incoming);
    await save(ctx, incoming);
    expect(ctx.storage.delete).not.toHaveBeenCalled();
    expect(ctx.db.insert).toHaveBeenCalledOnce();
    expect(ctx.db.patch).not.toHaveBeenCalled();
    expect(ctx.scheduler.runAfter.mock.calls.at(-1)?.[2]).toMatchObject({
      uniqueGeneratedAssets: 0,
      idempotentRetryWrites: 1,
    });
  });

  it("preserves the winner and its generation cohort when two requests fill the same gap", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    const ctx = writeContext([{ ...sharedSummary, _id: "audio-winner" }]);
    await expect(
      registeredInvoker(saveSectionAudioRecordInternal)(ctx, incoming),
    ).resolves.toBe("audio-winner");
    expect(
      await registeredInvoker(getAllSectionAudioInternal)(ctx, readArgs),
    ).toMatchObject({
      urls: { summary: "https://stored.example/good" },
      storageIds: { summary: "good" },
      ledgerAssetKeys: { summary: sharedSummary.ledgerAssetKey },
    });
    expect(ctx.storage.delete).toHaveBeenCalledWith("storage-new");
    const { runAfter } = ctx.scheduler;
    expect(runAfter).toHaveBeenCalledOnce();
    expect(getFunctionName(runAfter.mock.calls[0][1])).toBe(
      "aiCostLedger:recordCacheDecisionInternal",
    );
    expect(runAfter.mock.calls[0][2]).toMatchObject({
      eventKey:
        "cache-write:00000000-0000-4000-8000-000000000002:competing_generation",
      uniqueGeneratedAssets: 0,
      concurrentGenerationRaces: 1,
    });
  });

  it("replaces an unusable cached asset only when the save names the version it observed", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    const ctx = writeContext([{ ...sharedSummary, _id: "audio-broken" }]);
    await registeredInvoker(saveSectionAudioRecordInternal)(ctx, {
      ...incoming,
      expectedExistingStorageId: "good" as Id<"_storage">,
      expectedExistingLedgerAssetKey: sharedSummary.ledgerAssetKey,
    });
    expect(
      await registeredInvoker(getAllSectionAudioInternal)(ctx, readArgs),
    ).toMatchObject({
      storageIds: { summary: "storage-new" },
      ledgerAssetKeys: { summary: incoming.ledgerAssetKey },
      byteLengths: { summary: 288 },
    });
    const { runAfter } = ctx.scheduler;
    expect(runAfter).toHaveBeenCalledTimes(2);
    expect(runAfter.mock.calls[0]?.[2]).toMatchObject({
      eventKey: incoming.ledgerAssetKey,
      byteLength: 288,
    });
    expect(runAfter.mock.calls[1]?.[2]).toMatchObject({
      uniqueGeneratedAssets: 1,
      concurrentGenerationRaces: 0,
    });
  });

  it("repairs a legacy clip once with the ledger off and ignores a stale repair", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "off");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    const ctx = writeContext([
      {
        ...sharedSummary,
        _id: "old",
        ledgerAssetKey: undefined,
        storageId: "missing",
      },
      {
        ...sharedSummary,
        _id: "private",
        ttsCacheKey: openAiKey,
        provider: "openai",
        storageId: "private",
      },
      {
        ...sharedSummary,
        _id: "unknown",
        ttsCacheKey: undefined,
        storageId: "unknown",
      },
    ]);
    const save = registeredInvoker(saveSectionAudioRecord);
    const args = {
      ...newSummary,
      expectedExistingStorageId: "missing" as Id<"_storage">,
    };
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_SAVE_ATTESTATION_SCOPE,
      payload: buildAudioCacheSaveAttestationPayload(args),
      secret: "server-secret",
    });
    await expect(
      save(ctx, {
        ...args,
        expectedExistingStorageId: "other" as Id<"_storage">,
        attestation,
      }),
    ).rejects.toThrow("attestation");
    await save(ctx, { ...args, attestation });
    await registeredInvoker(saveSectionAudioRecordInternal)(ctx, {
      ...args,
      storageId: "late" as Id<"_storage">,
    });
    expect(
      await registeredInvoker(getAllSectionAudio)(ctx, readArgs),
    ).toMatchObject({
      urls: { summary: "https://stored.example/storage-new" },
      byteLengths: { summary: 288 },
    });
    expect(ctx.db.delete).not.toHaveBeenCalled();
    expect(ctx.storage.delete.mock.calls).toEqual([["late"]]);
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });

  it("schedules an idempotent cache-write-failure event after attestation", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    const input = {
      ledgerAssetKey: "00000000-0000-4000-8000-000000000001",
      source: "featured_podcast" as const,
      provider: "openai" as const,
    };
    const attestation = await createServerAttestation({
      scope: AUDIO_CACHE_WRITE_FAILURE_ATTESTATION_SCOPE,
      payload: buildAudioCacheWriteFailureAttestationPayload(input),
      secret: "server-secret",
      now: Date.now(),
      nonce: "cache-write-failure-nonce",
    });
    const runAfter = vi.fn().mockResolvedValue("scheduled-failure");
    const handler = registeredInvoker(recordSectionAudioCacheWriteFailure);

    await expect(
      handler({ scheduler: { runAfter } }, { ...input, attestation }),
    ).resolves.toEqual({ created: true, disposition: "inserted" });

    expect(runAfter).toHaveBeenCalledOnce();
    expect(getFunctionName(runAfter.mock.calls[0][1])).toBe(
      "aiCostLedger:recordCacheDecisionInternal",
    );
    expect(runAfter.mock.calls[0][2]).toMatchObject({
      eventKey: "cache-write-failure:00000000-0000-4000-8000-000000000001",
      source: "featured_podcast",
      provider: "openai",
      cacheWriteFailures: 1,
    });
  });
});
