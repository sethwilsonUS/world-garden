import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  GUEST_ARTICLE_EXPORT_CONTENT_TYPE,
  isAccountOwnedAudioStorageContentType,
} from "../lib/account-owned-audio-storage";
import { buildArticleNarrationTracks } from "../lib/section-narration";
import { TTS_NORM_VERSION } from "../lib/tts-normalize";
import {
  DEFAULT_EDGE_TTS_VOICE,
  doesTtsMetadataMatch,
  getEdgeTtsProfile,
  normalizeTtsProvider,
  type TtsProvider,
} from "../lib/tts-profile";
import {
  AUDIO_CACHE_READ_ATTESTATION_SCOPE,
  AUDIO_CACHE_READ_RESULT_ATTESTATION_SCOPE,
  AUDIO_CACHE_SAVE_ATTESTATION_SCOPE,
  AUDIO_CACHE_UPLOAD_ATTESTATION_SCOPE,
  AUDIO_CACHE_WRITE_FAILURE_ATTESTATION_SCOPE,
  buildAudioCacheReadAttestationPayload,
  buildAudioCacheReadResultAttestationPayload,
  buildAudioCacheSaveAttestationPayload,
  buildAudioCacheUploadAttestationPayload,
  buildAudioCacheWriteFailureAttestationPayload,
} from "../lib/audio-cache-attestation";
import {
  verifyServerAttestation,
  type ServerAttestation,
  type ServerAttestationPayloadValue,
} from "../lib/server-attestation";
import {
  aiCostSourceValidator,
  aiCostProviderValidator,
  type AiCostSource,
} from "../lib/ai-cost-ledger-contract";
import {
  scheduleCacheDecisionBestEffort,
  scheduleGenerationAssetBestEffort,
} from "./lib/aiCostPipelineInstrumentation";

type SectionAudioVariantRecord = {
  sectionKey: string;
  sourceHash?: string;
  storageId: unknown;
  ttsNormVersion?: string;
  ttsCacheKey?: string;
  provider?: string;
  model?: string;
  voiceId?: string;
  promptVersion?: string;
  cacheContractVersion?: number;
  byteLength?: number;
  ledgerAssetKey?: string;
};

const QUARANTINED_CONTEXT_AUDIO_PREFIXES = [
  "context-summary-",
  "context-description-",
] as const;

export const CURRENT_SECTION_AUDIO_CACHE_CONTRACT_VERSION = 1;
const aria = getEdgeTtsProfile(DEFAULT_EDGE_TTS_VOICE);
const isAria = (record: SectionAudioVariantRecord) =>
  doesTtsMetadataMatch(
    { ...record, provider: normalizeTtsProvider(record.provider) ?? undefined },
    aria,
  );

export type SectionAudioWriteDisposition =
  "inserted" | "idempotent_retry" | "competing_generation";

const getSectionAudioWriteDisposition = (
  existing: Doc<"sectionAudio"> | null,
  incoming: SaveSectionAudioRecordArgs,
  missingFile: boolean,
): SectionAudioWriteDisposition => {
  if (!existing) return "inserted";
  if (existing.storageId === incoming.storageId) return "idempotent_retry";
  // Older callers saw a cache miss without a storage ID. A missing URL
  // alone can't authorize replacing a file that still exists.
  if (
    existing.storageId === incoming.expectedExistingStorageId ||
    (incoming.expectedExistingStorageId === undefined && missingFile)
  )
    return "inserted";
  if (
    incoming.ledgerAssetKey &&
    existing.ledgerAssetKey === incoming.ledgerAssetKey
  )
    return "idempotent_retry";
  return "competing_generation";
};

export const getSectionAudioWriteCounters = (
  disposition: SectionAudioWriteDisposition,
) => ({
  uniqueGeneratedAssets: disposition === "inserted" ? 1 : 0,
  concurrentGenerationRaces: disposition === "competing_generation" ? 1 : 0,
  idempotentRetryWrites: disposition === "idempotent_retry" ? 1 : 0,
});

const getCacheKeyProvider = (ttsCacheKey: string): TtsProvider | null => {
  const [prefix, provider] = ttsCacheKey.split(":", 3);
  return prefix === "tts" ? normalizeTtsProvider(provider) : null;
};

export const assertSectionAudioCacheAccess = (ttsCacheKey: string): void => {
  if (!ttsCacheKey.endsWith(`:${TTS_NORM_VERSION}`)) {
    throw new Error("Unsupported TTS cache version.");
  }

  const provider = getCacheKeyProvider(ttsCacheKey);
  if (ttsCacheKey === aria.ttsCacheKey) return;
  if (provider === "openai") {
    throw new Error("OpenAI cache URLs are server-only.");
  }
  throw new Error("Unsupported TTS cache provider.");
};

export const assertCurrentSectionAudioCacheContract = (
  ttsNormVersion: string,
  ttsCacheKey: string,
): void => {
  if (
    ttsNormVersion !== TTS_NORM_VERSION ||
    !ttsCacheKey.endsWith(`:${TTS_NORM_VERSION}`)
  ) {
    throw new Error("Unsupported TTS cache version.");
  }
};

export const assertSectionAudioCacheWriteAccess = async ({
  attestation,
  scope,
  payload,
  secret,
  now,
}: {
  attestation?: ServerAttestation;
  scope: string;
  payload: readonly ServerAttestationPayloadValue[];
  secret?: string;
  now?: number;
}): Promise<void> => {
  if (
    await verifyServerAttestation({
      attestation,
      scope,
      payload,
      secret,
      now,
    })
  ) {
    return;
  }
  throw new Error("A valid server attestation is required to cache audio.");
};

export const assertSectionAudioCacheReadAccess = async ({
  attestation,
  payload,
  secret,
  now,
}: {
  attestation?: ServerAttestation;
  payload: readonly ServerAttestationPayloadValue[];
  secret?: string;
  now?: number;
}): Promise<void> => {
  if (
    await verifyServerAttestation({
      attestation,
      scope: AUDIO_CACHE_READ_ATTESTATION_SCOPE,
      payload,
      secret,
      now,
    })
  ) {
    return;
  }
  throw new Error(
    "A valid server attestation is required to read protected audio.",
  );
};

export const isQuarantinedContextAudioKey = (sectionKey: string): boolean =>
  QUARANTINED_CONTEXT_AUDIO_PREFIXES.some((prefix) =>
    sectionKey.startsWith(prefix),
  );

export const assertSectionAudioKeyCanBeSaved = (sectionKey: string): void => {
  if (isQuarantinedContextAudioKey(sectionKey)) {
    throw new Error("Context narration audio is no longer supported.");
  }
};

const LEDGER_ASSET_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/;

export const assertSectionAudioLedgerMetadata = ({
  byteLength,
  ledgerAssetKey,
  expectedExistingLedgerAssetKey,
}: {
  byteLength?: number;
  ledgerAssetKey?: string;
  expectedExistingLedgerAssetKey?: string;
}): void => {
  if (
    byteLength != null &&
    (!Number.isSafeInteger(byteLength) || byteLength < 0)
  ) {
    throw new Error("Audio byte length must be a nonnegative safe integer.");
  }
  for (const assetKey of [ledgerAssetKey, expectedExistingLedgerAssetKey]) {
    if (assetKey != null && !LEDGER_ASSET_KEY_PATTERN.test(assetKey)) {
      throw new Error("Audio ledger asset key must be bounded and opaque.");
    }
  }
};

const EXTERNAL_CONSUMPTION_UNKNOWN_SOURCES = new Set<AiCostSource>([
  "article_audio_export",
  "personal_playlist",
  "featured_podcast",
  "trending_podcast",
  "picture_of_day",
  "unknown",
]);

export const hasExternalConsumptionUnknown = (source: AiCostSource): boolean =>
  EXTERNAL_CONSUMPTION_UNKNOWN_SOURCES.has(source);

export const summarizeSectionAudioCacheRead = ({
  requestedSectionKeys,
  servedRecords,
}: {
  requestedSectionKeys: string[];
  servedRecords: Array<{
    sectionKey: string;
    byteLength?: number;
    durationSeconds?: number;
  }>;
}) => {
  const requestedKeys = new Set(
    requestedSectionKeys.filter(
      (sectionKey) => !isQuarantinedContextAudioKey(sectionKey),
    ),
  );
  const servedByKey = new Map(
    servedRecords
      .filter((record) => requestedKeys.has(record.sectionKey))
      .map((record) => [record.sectionKey, record]),
  );
  const requests = requestedKeys.size;
  const hits = servedByKey.size;

  return {
    requests,
    hits,
    misses: Math.max(0, requests - hits),
    reusedAssetServes: hits,
    avoidedGeneration: hits,
    bytes: [...servedByKey.values()].reduce(
      (total, record) =>
        total +
        (Number.isFinite(record.byteLength) && (record.byteLength ?? 0) > 0
          ? record.byteLength!
          : 0),
      0,
    ),
    seconds: [...servedByKey.values()].reduce(
      (total, record) =>
        total +
        (Number.isFinite(record.durationSeconds) &&
        (record.durationSeconds ?? 0) > 0
          ? record.durationSeconds!
          : 0),
      0,
    ),
  };
};

export const matchingSectionAudioVariants = <
  TRecord extends SectionAudioVariantRecord,
>(
  records: TRecord[],
  args: {
    sectionKey: string;
    ttsNormVersion: string;
    ttsCacheKey: string;
    sourceHash: string;
  },
): TRecord[] => {
  if (isQuarantinedContextAudioKey(args.sectionKey)) return [];
  const protectedRead = getCacheKeyProvider(args.ttsCacheKey) === "openai";
  return records.filter(
    (record) =>
      record.sectionKey === args.sectionKey &&
      record.sourceHash === args.sourceHash &&
      record.cacheContractVersion ===
        CURRENT_SECTION_AUDIO_CACHE_CONTRACT_VERSION &&
      record.ttsNormVersion === args.ttsNormVersion &&
      record.ttsCacheKey === args.ttsCacheKey &&
      (protectedRead || isAria(record)),
  );
};

const getAllSectionAudioArgs = {
  articleId: v.id("articles"),
  ttsNormVersion: v.string(),
  ttsCacheKey: v.string(),
  sourceHashes: v.array(
    v.object({ sectionKey: v.string(), sourceHash: v.string() }),
  ),
  ledgerSource: v.optional(aiCostSourceValidator),
};

const serverAttestationValidator = v.object({
  issuedAt: v.number(),
  expiresAt: v.number(),
  nonce: v.string(),
  signature: v.string(),
});

type GetAllSectionAudioArgs = {
  articleId: Id<"articles">;
  ttsNormVersion: string;
  ttsCacheKey: string;
  sourceHashes: Array<{ sectionKey: string; sourceHash: string }>;
  ledgerSource?: AiCostSource;
};

const currentSectionSources = async (
  ctx: Pick<QueryCtx, "db">,
  articleId: Id<"articles">,
) => {
  const article = await ctx.db.get("articles", articleId);
  return new Map(
    article
      ? buildArticleNarrationTracks(article).map(
          ({ sectionKey, sourceHash }) => [sectionKey, sourceHash],
        )
      : [],
  );
};

const articleSectionRows = (
  ctx: Pick<QueryCtx, "db">,
  articleId: Id<"articles">,
) =>
  ctx.db
    .query("sectionAudio")
    .withIndex("by_article_section", (q) => q.eq("articleId", articleId))
    .collect();

// A second row claiming the same file belongs to a restricted or unverified
// recording takes precedence over an otherwise plausible Aria row.
const shareableAriaRows = (rows: Doc<"sectionAudio">[]) => {
  const restricted = new Set(
    rows
      .filter(
        (row) =>
          !isAria(row) ||
          row.cacheContractVersion !==
            CURRENT_SECTION_AUDIO_CACHE_CONTRACT_VERSION ||
          isQuarantinedContextAudioKey(row.sectionKey),
      )
      .map((row) => row.storageId),
  );
  return rows.filter((row) => !restricted.has(row.storageId));
};

const isCombinedAudioUpload = (contentType?: string) =>
  isAccountOwnedAudioStorageContentType(contentType) ||
  contentType === GUEST_ARTICLE_EXPORT_CONTENT_TYPE;

// Use the same winner for reads and compare-and-replace. A missing object may
// have a usable duplicate. Keep the repair target only if no URL survives.
const resolveStoredSection = async (
  ctx: Pick<QueryCtx, "storage" | "db">,
  candidates: Doc<"sectionAudio">[],
) => {
  let unavailable: Doc<"sectionAudio"> | null = null;
  let missingFile = false;
  for (const record of candidates) {
    const file = isAria(record)
      ? await ctx.db.system.get("_storage", record.storageId)
      : undefined;
    if (isCombinedAudioUpload(file?.contentType)) continue;
    const url = await ctx.storage.getUrl(record.storageId);
    if (url) return { record, url, missingFile: false };
    if (!unavailable) {
      unavailable = record;
      missingFile = file === null;
    }
  }
  return { record: unavailable, url: null, missingFile };
};

const getAllSectionAudioHandler = async (
  ctx: Pick<QueryCtx, "db" | "storage">,
  args: GetAllSectionAudioArgs,
  onCacheRead?: (
    summary: ReturnType<typeof summarizeSectionAudioCacheRead>,
  ) => Promise<void>,
  trustedRead = false,
) => {
  assertCurrentSectionAudioCacheContract(args.ttsNormVersion, args.ttsCacheKey);
  const rows = await articleSectionRows(ctx, args.articleId);
  const records =
    args.ttsCacheKey === aria.ttsCacheKey ? shareableAriaRows(rows) : rows;

  const urls: Record<string, string> = {};
  const durations: Record<string, number> = {};
  const byteLengths: Record<string, number> = {};
  const metadata: Record<string, Record<string, string>> = {};
  const ledgerAssetKeys: Record<string, string> = {};
  const storageIds: Record<string, Id<"_storage">> = {};
  const servedRecords: Array<{
    sectionKey: string;
    byteLength?: number;
    durationSeconds?: number;
  }> = [];
  const requestedSources = new Map(
    args.sourceHashes
      .filter(({ sectionKey }) => !isQuarantinedContextAudioKey(sectionKey))
      .map(({ sectionKey, sourceHash }) => [sectionKey, sourceHash]),
  );

  const publicSources =
    args.ttsCacheKey === aria.ttsCacheKey
      ? await currentSectionSources(ctx, args.articleId)
      : null;
  for (const [sectionKey, sourceHash] of requestedSources) {
    if (publicSources && publicSources.get(sectionKey) !== sourceHash) continue;
    const candidates = matchingSectionAudioVariants(records, {
      sectionKey,
      ttsNormVersion: args.ttsNormVersion,
      ttsCacheKey: args.ttsCacheKey,
      sourceHash,
    });
    const { record: r, url } = await resolveStoredSection(ctx, candidates);
    if (!r) continue;
    if (trustedRead) {
      storageIds[r.sectionKey] = r.storageId;
      if (r.ledgerAssetKey) ledgerAssetKeys[r.sectionKey] = r.ledgerAssetKey;
    }
    if (url) {
      urls[r.sectionKey] = url;
      metadata[r.sectionKey] = {};
      if (r.ttsNormVersion) {
        metadata[r.sectionKey].ttsNormVersion = r.ttsNormVersion;
      }
      if (r.ttsCacheKey) metadata[r.sectionKey].ttsCacheKey = r.ttsCacheKey;
      if (r.provider) metadata[r.sectionKey].provider = r.provider;
      if (r.model) metadata[r.sectionKey].model = r.model;
      if (r.voiceId) metadata[r.sectionKey].voiceId = r.voiceId;
      if (r.promptVersion)
        metadata[r.sectionKey].promptVersion = r.promptVersion;
      if (r.durationSeconds != null) {
        durations[r.sectionKey] = r.durationSeconds;
      }
      if (r.byteLength != null) {
        byteLengths[r.sectionKey] = r.byteLength;
      }
      servedRecords.push({
        sectionKey: r.sectionKey,
        byteLength: r.byteLength,
        durationSeconds: r.durationSeconds,
      });
    }
  }
  await onCacheRead?.(
    summarizeSectionAudioCacheRead({
      requestedSectionKeys: [...requestedSources.keys()],
      servedRecords,
    }),
  );
  return {
    urls,
    durations,
    byteLengths,
    metadata,
    ...(trustedRead ? { ledgerAssetKeys, storageIds } : {}),
  };
};

export const getAllSectionAudio = query({
  args: getAllSectionAudioArgs,
  async handler(ctx, args) {
    assertSectionAudioCacheAccess(args.ttsCacheKey);
    return await getAllSectionAudioHandler(ctx, args);
  },
});

export const getAllSectionAudioForServer = mutation({
  args: {
    ...getAllSectionAudioArgs,
    attestation: v.optional(serverAttestationValidator),
  },
  async handler(ctx, { attestation, ...args }) {
    await assertSectionAudioCacheReadAccess({
      attestation,
      payload: buildAudioCacheReadAttestationPayload(args),
      secret: process.env.TTS_QUOTA_BYPASS_SECRET?.trim(),
    });
    return await getAllSectionAudioHandler(
      ctx,
      args,
      async (summary) => {
        if (!attestation || !args.ledgerSource) return;
        try {
          const provider = getCacheKeyProvider(args.ttsCacheKey);
          if (!provider) throw new Error("Unsupported TTS cache provider.");
          await scheduleCacheDecisionBestEffort(ctx, {
            eventKey: `cache-read:${attestation.nonce}`,
            source: args.ledgerSource,
            provider,
            operation: "tts",
            ...summary,
            uniqueGeneratedAssets: 0,
            concurrentGenerationRaces: 0,
            cacheWriteFailures: 0,
            idempotentRetryWrites: 0,
            recordedAt: Date.now(),
          });
        } catch {
          console.warn("[ai-cost-ledger] Audio cache read was not recorded.");
        }
      },
      true,
    );
  },
});

export const getAllSectionAudioInternal = internalQuery({
  args: getAllSectionAudioArgs,
  handler: (ctx, args) => getAllSectionAudioHandler(ctx, args, undefined, true),
});

export const recordSectionAudioCacheReadResult = mutation({
  args: {
    source: aiCostSourceValidator,
    provider: aiCostProviderValidator,
    hit: v.boolean(),
    byteLength: v.number(),
    durationSeconds: v.number(),
    attestation: v.optional(serverAttestationValidator),
  },
  async handler(ctx, { attestation, ...result }) {
    await assertSectionAudioCacheWriteAccess({
      attestation,
      scope: AUDIO_CACHE_READ_RESULT_ATTESTATION_SCOPE,
      payload: buildAudioCacheReadResultAttestationPayload(result),
      secret: process.env.TTS_QUOTA_BYPASS_SECRET?.trim(),
    });
    assertSectionAudioLedgerMetadata({ byteLength: result.byteLength });
    if (
      !Number.isFinite(result.durationSeconds) ||
      result.durationSeconds < 0 ||
      (!result.hit && (result.byteLength !== 0 || result.durationSeconds !== 0))
    ) {
      throw new Error("Audio cache read result is inconsistent.");
    }
    const scheduled = await scheduleCacheDecisionBestEffort(ctx, {
      eventKey: `cache-read-result:${attestation?.nonce ?? "missing"}`,
      source: result.source,
      provider: result.provider,
      operation: "tts",
      requests: 1,
      hits: result.hit ? 1 : 0,
      misses: result.hit ? 0 : 1,
      reusedAssetServes: result.hit ? 1 : 0,
      avoidedGeneration: result.hit ? 1 : 0,
      uniqueGeneratedAssets: 0,
      concurrentGenerationRaces: 0,
      cacheWriteFailures: 0,
      idempotentRetryWrites: 0,
      bytes: result.byteLength,
      seconds: result.durationSeconds,
      recordedAt: Date.now(),
    });
    return {
      created: scheduled,
      disposition: scheduled ? ("inserted" as const) : ("disabled" as const),
    };
  },
});

const generateUploadUrlHandler = async (ctx: MutationCtx) =>
  await ctx.storage.generateUploadUrl();

export const generateUploadUrl = mutation({
  args: { attestation: v.optional(serverAttestationValidator) },
  async handler(ctx, args) {
    await assertSectionAudioCacheWriteAccess({
      attestation: args.attestation,
      scope: AUDIO_CACHE_UPLOAD_ATTESTATION_SCOPE,
      payload: buildAudioCacheUploadAttestationPayload(),
      secret: process.env.TTS_QUOTA_BYPASS_SECRET?.trim(),
    });
    return await generateUploadUrlHandler(ctx);
  },
});

export const generateUploadUrlInternal = internalMutation({
  args: {},
  handler: generateUploadUrlHandler,
});

export const recordSectionAudioCacheWriteFailure = mutation({
  args: {
    ledgerAssetKey: v.string(),
    source: aiCostSourceValidator,
    provider: aiCostProviderValidator,
    attestation: v.optional(serverAttestationValidator),
  },
  async handler(ctx, args) {
    await assertSectionAudioCacheWriteAccess({
      attestation: args.attestation,
      scope: AUDIO_CACHE_WRITE_FAILURE_ATTESTATION_SCOPE,
      payload: buildAudioCacheWriteFailureAttestationPayload(args),
      secret: process.env.TTS_QUOTA_BYPASS_SECRET?.trim(),
    });
    assertSectionAudioLedgerMetadata({
      byteLength: 0,
      ledgerAssetKey: args.ledgerAssetKey,
    });
    try {
      const scheduled = await scheduleCacheDecisionBestEffort(ctx, {
        eventKey: `cache-write-failure:${args.ledgerAssetKey}`,
        source: args.source,
        provider: args.provider,
        operation: "tts",
        requests: 0,
        hits: 0,
        misses: 0,
        reusedAssetServes: 0,
        avoidedGeneration: 0,
        uniqueGeneratedAssets: 0,
        concurrentGenerationRaces: 0,
        cacheWriteFailures: 1,
        idempotentRetryWrites: 0,
        bytes: 0,
        seconds: 0,
        recordedAt: Date.now(),
      });
      return {
        created: scheduled,
        disposition: scheduled ? ("inserted" as const) : ("disabled" as const),
      };
    } catch {
      console.warn("[ai-cost-ledger] Audio cache failure was not recorded.");
      return { created: false, disposition: "disabled" as const };
    }
  },
});

const saveSectionAudioRecordArgs = {
  articleId: v.id("articles"),
  sectionKey: v.string(),
  sourceHash: v.string(),
  storageId: v.id("_storage"),
  ttsNormVersion: v.string(),
  ttsCacheKey: v.string(),
  provider: v.optional(v.string()),
  model: v.optional(v.string()),
  voiceId: v.optional(v.string()),
  promptVersion: v.optional(v.string()),
  durationSeconds: v.optional(v.number()),
  byteLength: v.optional(v.number()),
  ledgerAssetKey: v.optional(v.string()),
  expectedExistingLedgerAssetKey: v.optional(v.string()),
  expectedExistingStorageId: v.optional(v.id("_storage")),
  ledgerSource: v.optional(aiCostSourceValidator),
  attestation: v.optional(serverAttestationValidator),
};

type SaveSectionAudioRecordArgs = {
  articleId: Id<"articles">;
  sectionKey: string;
  sourceHash: string;
  storageId: Id<"_storage">;
  ttsNormVersion: string;
  ttsCacheKey: string;
  provider?: string;
  model?: string;
  voiceId?: string;
  promptVersion?: string;
  durationSeconds?: number;
  byteLength?: number;
  ledgerAssetKey?: string;
  expectedExistingLedgerAssetKey?: string;
  expectedExistingStorageId?: Id<"_storage">;
  ledgerSource?: AiCostSource;
  attestation?: ServerAttestation;
};

const saveSectionAudioRecordHandler = async (
  ctx: MutationCtx,
  args: SaveSectionAudioRecordArgs,
) => {
  assertSectionAudioKeyCanBeSaved(args.sectionKey);
  assertSectionAudioLedgerMetadata(args);
  assertCurrentSectionAudioCacheContract(args.ttsNormVersion, args.ttsCacheKey);
  if (!isAria(args)) throw new Error("New Section Audio must use Aria.");
  const sources = await currentSectionSources(ctx, args.articleId);
  if (sources.get(args.sectionKey) !== args.sourceHash) {
    throw new Error(
      "Article narration changed before this recording was saved.",
    );
  }
  const file = await ctx.db.system.get("_storage", args.storageId);
  if (
    !file ||
    isCombinedAudioUpload(file.contentType) ||
    file.size <= 0 ||
    (args.byteLength !== undefined && args.byteLength !== file.size)
  ) {
    throw new Error("Invalid Section Audio upload.");
  }

  // Keep unrelated cache fills independent. Only repairs and races need the
  // article's other rows to rule out conflicting aliases of the same file.
  const prior = await ctx.db
    .query("sectionAudio")
    .withIndex("by_article_section_cache_source", (q) =>
      q
        .eq("articleId", args.articleId)
        .eq("sectionKey", args.sectionKey)
        .eq("ttsCacheKey", args.ttsCacheKey)
        .eq("sourceHash", args.sourceHash),
    )
    .first();
  const rows = prior ? await articleSectionRows(ctx, args.articleId) : [];
  const { record: existing, missingFile } = await resolveStoredSection(
    ctx,
    matchingSectionAudioVariants(shareableAriaRows(rows), args),
  );
  const ledgerWriteDisposition = getSectionAudioWriteDisposition(
    existing,
    args,
    missingFile,
  );
  const record = {
    articleId: args.articleId,
    sectionKey: args.sectionKey,
    sourceHash: args.sourceHash,
    storageId: args.storageId,
    ...aria,
    durationSeconds: args.durationSeconds,
    byteLength: file.size,
    ledgerAssetKey: args.ledgerAssetKey,
    cacheContractVersion: CURRENT_SECTION_AUDIO_CACHE_CONTRACT_VERSION,
    createdAt: Date.now(),
  };
  let savedId;
  if (!existing) {
    savedId = await ctx.db.insert("sectionAudio", record);
  } else {
    savedId = existing._id;
    if (ledgerWriteDisposition === "inserted") {
      await ctx.db.patch(existing._id, record);
    } else if (!rows.some((row) => row.storageId === args.storageId)) {
      await ctx.storage.delete(args.storageId);
    }
  }

  if (args.ledgerAssetKey && args.ledgerSource) {
    try {
      const provider = getCacheKeyProvider(args.ttsCacheKey);
      if (!provider) throw new Error("Unsupported TTS cache provider.");
      const durationMs =
        args.durationSeconds != null &&
        Number.isFinite(args.durationSeconds) &&
        args.durationSeconds > 0
          ? Math.round(args.durationSeconds * 1_000)
          : 0;
      const recordedAt = Date.now();

      if (ledgerWriteDisposition === "inserted") {
        await scheduleGenerationAssetBestEffort(ctx, {
          eventKey: args.ledgerAssetKey,
          articleId: args.articleId,
          sectionKey: args.sectionKey,
          source: args.ledgerSource,
          provider,
          model: args.model ?? null,
          byteLength: file.size,
          durationMs,
          durationMeasurement: durationMs > 0 ? "estimated" : "unknown",
          externalConsumptionUnknown: hasExternalConsumptionUnknown(
            args.ledgerSource,
          ),
          generatedAt: recordedAt,
        });
      }

      await scheduleCacheDecisionBestEffort(ctx, {
        eventKey: [
          "cache-write",
          args.ledgerAssetKey,
          ledgerWriteDisposition,
        ].join(":"),
        source: args.ledgerSource,
        provider,
        operation: "tts",
        requests: 0,
        hits: 0,
        misses: 0,
        reusedAssetServes: 0,
        avoidedGeneration: 0,
        ...getSectionAudioWriteCounters(ledgerWriteDisposition),
        cacheWriteFailures: 0,
        bytes: 0,
        seconds: 0,
        recordedAt,
      });
    } catch {
      console.warn("[ai-cost-ledger] Audio cache write was not recorded.");
    }
  }

  return savedId;
};

export const saveSectionAudioRecord = mutation({
  args: saveSectionAudioRecordArgs,
  async handler(ctx, args) {
    await assertSectionAudioCacheWriteAccess({
      attestation: args.attestation,
      scope: AUDIO_CACHE_SAVE_ATTESTATION_SCOPE,
      payload: buildAudioCacheSaveAttestationPayload(args),
      secret: process.env.TTS_QUOTA_BYPASS_SECRET?.trim(),
    });
    return await saveSectionAudioRecordHandler(ctx, args);
  },
});

export const saveSectionAudioRecordInternal = internalMutation({
  args: saveSectionAudioRecordArgs,
  handler: saveSectionAudioRecordHandler,
});
