import { ConvexError, v, type Infer } from "convex/values";
import type { UserIdentity } from "convex/server";
import { internal } from "./_generated/api";
import { type Doc, type Id } from "./_generated/dataModel";
import {
  type MutationCtx,
  type QueryCtx,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";
import { TTS_NORM_VERSION } from "../lib/tts-normalize";
import { titleToSlug } from "./lib/wikipedia";
import {
  ARTICLE_AUDIO_TTS_METADATA,
  assembleArticleAudio,
  getArticleAudioSections,
  type ArticleAudioSource,
} from "./lib/articleAudioPipeline";
import {
  uploadBlobToConvexStorage,
  uploadStreamToConvexStorage,
} from "./lib/storageUpload";
import {
  buildTtsCacheKey,
  doesTtsMetadataMatch,
  type TtsProvider,
} from "../lib/tts-profile";
import { buildArticleNarrationHash } from "../lib/section-narration";
import { getAudioGenerationBaseUrl } from "../lib/audio-generation-url";
import {
  GUEST_ARTICLE_EXPORT_CONTENT_TYPE,
  getCombinedAudioStorageContentType,
} from "../lib/account-owned-audio-storage";
import { createAudioCacheLedgerAssetKey } from "../lib/audio-cache-ledger-key";
import {
  ARTICLE_AUDIO_EXPORT_READ_ATTESTATION_SCOPE,
  buildArticleAudioExportReadAttestationPayload,
} from "../lib/article-audio-export-attestation";
import { verifyServerAttestation } from "../lib/server-attestation";
import { AUDIO_QUEUE_CAPACITY } from "../lib/audio-queue";
import {
  assertViewerAccountActiveForCtx,
  isViewerAccountDeletionActiveForCtx,
} from "./lib/accountDeletionState";
import {
  deleteAccountOwnedStorageForCtx,
  hasAccountOwnedAudioStorageMarkerForCtx,
  isPublishedArticleAudioForCtx,
  registerAccountOwnedStorageForCtx,
} from "./lib/accountOwnedStorage";
import {
  recordCacheWriteFailureBestEffort,
  recordOpaquePipelineOutcomeBestEffort,
} from "./lib/aiCostPipelineInstrumentation";

type ArticleExportStage = "queued" | "rendering_audio" | "packaging";

type ArticleExportSource = ArticleAudioSource;
export const MAX_RECENT_EXPORT_CANDIDATES = 50;
const DEFAULT_RECENT_ARTICLE_AUDIO_EXPORT_LIMIT = 4;
const MAX_RECENT_ARTICLE_AUDIO_EXPORT_LIMIT = 10;
export const ARTICLE_AUDIO_EXPORT_LEASE_MS = 10 * 60 * 1000;
const ARTICLE_AUDIO_EXPORT_WATCHDOG_GRACE_MS = 1_000;

const ttsMetadataValidator = v.object({
  provider: v.union(v.literal("openai"), v.literal("edge")),
  model: v.string(),
  voiceId: v.string(),
  promptVersion: v.string(),
  ttsNormVersion: v.string(),
  ttsCacheKey: v.string(),
});

const expectedAccessValidator = v.union(
  v.object({ kind: v.literal("guest") }),
  v.object({ kind: v.literal("owner"), userId: v.string() }),
);
const ACCESS_CHANGED =
  "Your account connection changed. Refresh the page and try the export again.";

const matchesExpectedAccess = (
  identity: UserIdentity | null,
  expected: Infer<typeof expectedAccessValidator> | undefined,
): boolean =>
  identity === null
    ? expected?.kind === "guest"
    : expected?.kind === "owner" &&
      Boolean(identity.tokenIdentifier.trim()) &&
      Boolean(identity.subject) &&
      identity.subject === expected.userId;

const serverAttestationValidator = v.object({
  issuedAt: v.number(),
  expiresAt: v.number(),
  nonce: v.string(),
  signature: v.string(),
});

export const normalizeRecentArticleAudioExportLimit = (
  value?: number,
): number => {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_RECENT_ARTICLE_AUDIO_EXPORT_LIMIT;
  }
  return Math.max(
    1,
    Math.min(Math.trunc(value), MAX_RECENT_ARTICLE_AUDIO_EXPORT_LIMIT),
  );
};

type ArticleAudioExportQueueRecord = {
  clientId: string;
  queueKey?: string;
  ttsProvider?: string;
  ownerTokenIdentifier?: string;
};

export const getArticleAudioExportQueueKey = ({
  clientId,
  ownerTokenIdentifier,
}: ArticleAudioExportQueueRecord): string =>
  ownerTokenIdentifier ? `owner:${ownerTokenIdentifier}` : `client:${clientId}`;

export const resolveArticleAudioExportBaseUrl = (
  configuredBaseUrl: string,
  legacyRequestedBaseUrl?: string,
): string => {
  void legacyRequestedBaseUrl;
  return configuredBaseUrl;
};

type ArticleAudioExportAccessRecord = Partial<
  Pick<
    Doc<"articleAudioExports">,
    | "access"
    | "status"
    | "storageId"
    | "clientId"
    | "queueKey"
    | "ttsProvider"
    | "ttsCacheKey"
    | "requestedTtsMetadata"
    | "producedTtsCacheKey"
    | "ownerTokenIdentifier"
  >
>;

export const normalizeArticleAudioExportProvider = (
  provider: string | undefined,
): TtsProvider | null =>
  provider === "edge" ? "edge" : provider === "openai" ? "openai" : null;

// An earlier export can have a requested provider and a different produced
// voice. Neither gives a reader access to someone else's recording.
const authorizedExportAccess = (
  record: ArticleAudioExportAccessRecord,
  viewerTokenIdentifier: string | null,
): "guest" | "owner" | null => {
  const provider = normalizeArticleAudioExportProvider(record.ttsProvider);
  const requested = record.requestedTtsMetadata;
  const produced = record.producedTtsCacheKey;
  const owner = record.ownerTokenIdentifier;
  if (
    !provider ||
    (record.status === "ready" && !record.storageId) ||
    !record.ttsCacheKey?.startsWith(`tts:${provider}:`) ||
    (requested &&
      (requested.provider !== provider ||
        requested.ttsCacheKey !== record.ttsCacheKey ||
        buildTtsCacheKey(requested) !== record.ttsCacheKey)) ||
    (produced !== undefined &&
      !produced.startsWith("tts:edge:") &&
      !produced.startsWith("tts:openai:"))
  ) {
    return null;
  }

  if (owner !== undefined) {
    return record.access !== "guest" &&
      owner.trim() &&
      owner === viewerTokenIdentifier &&
      (record.queueKey === undefined || record.queueKey === `owner:${owner}`)
      ? "owner"
      : null;
  }

  // Only the documented, ownerless Edge path ever created legacy guest files.
  return record.access !== "owner" &&
    provider === "edge" &&
    (produced === undefined || produced.startsWith("tts:edge:")) &&
    (record.queueKey === undefined ||
      record.queueKey === `client:${record.clientId}`)
    ? "guest"
    : null;
};

export const canAccessArticleAudioExport = (
  record: ArticleAudioExportAccessRecord,
  viewerTokenIdentifier: string | null,
): boolean => authorizedExportAccess(record, viewerTokenIdentifier) !== null;

export const selectAccessibleArticleAudioExportCandidates = <
  TRecord extends ArticleAudioExportAccessRecord & {
    dismissedAt?: number;
    updatedAt: number;
  },
>(
  records: TRecord[],
  viewerTokenIdentifier: string | null,
  limit: number,
): TRecord[] =>
  records
    .filter(
      (record) =>
        record.dismissedAt == null &&
        record.ownerTokenIdentifier === (viewerTokenIdentifier ?? undefined) &&
        canAccessArticleAudioExport(record, viewerTokenIdentifier),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(0, limit));

export const getArticleExportSections = getArticleAudioSections;

type ReusableArticleAudioExport = {
  status: string;
  updatedAt: number;
  leaseExpiresAt?: number;
  dismissedAt?: number;
  producedTtsCacheKey?: string;
  ttsCacheKey?: string;
  narrationHash?: string;
};

type ArticleAudioExportIdentity = Pick<
  ReusableArticleAudioExport,
  "narrationHash" | "ttsCacheKey"
>;

export const isArticleAudioExportCompatible = (
  record: ArticleAudioExportIdentity,
  ttsCacheKey: string,
  narrationHash: string,
): boolean =>
  record.narrationHash === narrationHash && record.ttsCacheKey === ttsCacheKey;

export const isArticleAudioExportReusable = (
  record: ReusableArticleAudioExport,
  ttsCacheKey: string,
  narrationHash: string,
): boolean =>
  record.narrationHash === narrationHash &&
  // Unclaimed and expired work always restarts in Aria, even when the
  // original request was for another voice. Leave live legacy workers alone.
  (record.status === "ready"
    ? (record.producedTtsCacheKey ?? record.ttsCacheKey) === ttsCacheKey
    : record.status === "queued" ||
      (record.status === "running" &&
        (record.leaseExpiresAt ?? 0) <= Date.now()) ||
      record.ttsCacheKey === ttsCacheKey);

export const findReusableArticleAudioExport = <
  TRecord extends ReusableArticleAudioExport,
>(
  records: TRecord[],
  ttsCacheKey: string,
  narrationHash: string,
): TRecord | undefined =>
  records
    .filter(
      (record) =>
        record.dismissedAt == null &&
        isArticleAudioExportReusable(record, ttsCacheKey, narrationHash) &&
        (record.status === "queued" ||
          record.status === "running" ||
          record.status === "ready"),
    )
    .sort(
      (a, b) =>
        Number(b.status === "ready") - Number(a.status === "ready") ||
        b.updatedAt - a.updatedAt,
    )[0];

// Deliberately omit queue and storage identifiers, lease details, and raw
// worker errors. Packaging errors can include a storage URL.
const exportStatus = (
  record: Doc<"articleAudioExports">,
  access: "guest" | "owner",
) => ({
  _id: record._id,
  articleId: record.articleId,
  title: record.title,
  status: record.status,
  stage: record.stage,
  sectionCount: record.sectionCount,
  completedSectionCount: record.completedSectionCount,
  narrationHash: record.narrationHash,
  access,
  ttsProvider: record.ttsProvider,
  ttsCacheKey: record.ttsCacheKey,
  requestedTtsMetadata: record.requestedTtsMetadata,
  producedTtsCacheKey: record.producedTtsCacheKey,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
});

export const getRecentArticleAudioExports = query({
  args: {
    clientId: v.string(),
    limit: v.optional(v.number()),
    expectedAccess: v.optional(expectedAccessValidator),
    // Accept old subscriptions without filtering history by the current voice.
    ttsCacheKey: v.optional(v.string()),
  },
  async handler(ctx, args) {
    const identity = await ctx.auth.getUserIdentity();
    if (!matchesExpectedAccess(identity, args.expectedAccess)) return [];
    const viewer = identity?.tokenIdentifier ?? null;
    if (viewer) await assertViewerAccountActiveForCtx(ctx, viewer);

    const exports = ctx.db.query("articleAudioExports");
    const scoped = viewer
      ? exports.withIndex("by_ownerTokenIdentifier_updatedAt", (q) =>
          q.eq("ownerTokenIdentifier", viewer),
        )
      : exports
          .withIndex("by_clientId_updatedAt", (q) =>
            q.eq("clientId", args.clientId),
          )
          .filter((q) => q.eq(q.field("ownerTokenIdentifier"), undefined));
    const records = await scoped
      .filter((q) => q.eq(q.field("dismissedAt"), undefined))
      .order("desc")
      .take(MAX_RECENT_EXPORT_CANDIDATES);
    const accessibleRecords = selectAccessibleArticleAudioExportCandidates(
      records,
      viewer,
      MAX_RECENT_EXPORT_CANDIDATES,
    );

    const limit = normalizeRecentArticleAudioExportLimit(args.limit);
    const activeKey = ARTICLE_AUDIO_TTS_METADATA.ttsCacheKey;
    const recent = [];
    for (const record of accessibleRecords) {
      const article = await ctx.db.get(record.articleId);
      if (!article) continue;
      const narrationHash = buildArticleNarrationHash(article);
      if (record.narrationHash !== narrationHash) continue;
      recent.push({
        ...exportStatus(record, identity ? "owner" : "guest"),
        ownerUserId: identity?.subject,
        matchesCurrentRequest: isArticleAudioExportReusable(
          record,
          activeKey,
          narrationHash,
        ),
      });
      if (recent.length >= limit) break;
    }
    return recent;
  },
});

export const getArticleAudioExportById = query({
  args: {
    exportId: v.id("articleAudioExports"),
    ttsCacheKey: v.string(),
  },
  async handler(ctx, args) {
    const identity = await ctx.auth.getUserIdentity();
    const viewerTokenIdentifier = identity?.tokenIdentifier ?? null;
    if (viewerTokenIdentifier) {
      await assertViewerAccountActiveForCtx(ctx, viewerTokenIdentifier);
    }

    const record = await ctx.db.get(args.exportId);
    if (!record) return null;
    const access = authorizedExportAccess(record, viewerTokenIdentifier);
    if (!access) return null;
    const article = await ctx.db.get(record.articleId);
    if (
      !article ||
      !isArticleAudioExportCompatible(
        record,
        args.ttsCacheKey,
        buildArticleNarrationHash(article),
      )
    ) {
      return null;
    }
    return {
      ...exportStatus(record, access),
      audioUrl:
        access === "guest" && record.status === "ready" && record.storageId
          ? await ctx.storage.getUrl(record.storageId)
          : null,
    };
  },
});

export const getArticleAudioExportForServer = mutation({
  args: {
    exportId: v.id("articleAudioExports"),
    ttsCacheKey: v.string(),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const read = {
      attestation: args.attestation,
      payload: buildArticleAudioExportReadAttestationPayload(args),
      secret: process.env.TTS_QUOTA_BYPASS_SECRET?.trim() || undefined,
    };
    const currentRead = await verifyServerAttestation({
      ...read,
      scope: ARTICLE_AUDIO_EXPORT_READ_ATTESTATION_SCOPE,
    });
    // During deployment, older Next.js instances privately proxy only OpenAI
    // requests. Check both the signed key here and the stored request below.
    const legacyRead =
      !currentRead &&
      args.ttsCacheKey.startsWith("tts:openai:") &&
      (await verifyServerAttestation({
        ...read,
        scope: "article-audio-export:read",
      }));
    if (!currentRead && !legacyRead) {
      throw new Error(
        "A valid server attestation is required to read this audio export.",
      );
    }

    const identity = await ctx.auth.getUserIdentity();
    const viewerTokenIdentifier = identity?.tokenIdentifier ?? null;
    if (viewerTokenIdentifier) {
      await assertViewerAccountActiveForCtx(ctx, viewerTokenIdentifier);
    }

    const record = await ctx.db.get(args.exportId);
    const ttsProvider = normalizeArticleAudioExportProvider(
      record?.ttsProvider,
    );
    if (
      !record ||
      (legacyRead &&
        (record.access !== undefined || ttsProvider !== "openai")) ||
      !ttsProvider ||
      record.status !== "ready" ||
      !record.storageId
    ) {
      return null;
    }

    const access = authorizedExportAccess(record, viewerTokenIdentifier);
    if (access !== "owner") return null;

    const article = await ctx.db.get(record.articleId);
    if (
      !article ||
      !isArticleAudioExportCompatible(
        record,
        args.ttsCacheKey,
        buildArticleNarrationHash(article),
      )
    ) {
      return null;
    }

    const audioUrl = await ctx.storage.getUrl(record.storageId);
    if (!audioUrl) return null;

    return {
      _id: record._id,
      title: record.title,
      status: record.status,
      access,
      ttsProvider,
      audioUrl,
    };
  },
});

export const getArticleAudioExportDownloadIdentity = query({
  args: {
    exportId: v.string(),
  },
  async handler(ctx, args) {
    const identity = await ctx.auth.getUserIdentity();
    const viewerTokenIdentifier = identity?.tokenIdentifier ?? null;
    if (viewerTokenIdentifier) {
      await assertViewerAccountActiveForCtx(ctx, viewerTokenIdentifier);
    }

    const exportId = ctx.db.normalizeId("articleAudioExports", args.exportId);
    if (!exportId) return null;

    const record = await ctx.db.get(exportId);
    const ttsProvider = normalizeArticleAudioExportProvider(
      record?.ttsProvider,
    );
    if (
      !record ||
      !ttsProvider ||
      record.status !== "ready" ||
      !record.storageId ||
      !record.ttsCacheKey
    ) {
      return null;
    }
    const access = authorizedExportAccess(record, viewerTokenIdentifier);
    if (!access) return null;
    const article = await ctx.db.get(record.articleId);
    if (
      !article ||
      record.narrationHash !== buildArticleNarrationHash(article)
    ) {
      return null;
    }
    return {
      exportId: record._id,
      access,
      ownerUserId: access === "owner" ? identity?.subject : undefined,
      ttsCacheKey: record.ttsCacheKey,
      ttsProvider,
    };
  },
});

// Scope by ownership directly so pre-queueKey jobs and work from another
// browser belonging to the same account participate in the same transaction.
const activeExports = (
  ctx: Pick<QueryCtx, "db">,
  { clientId, ownerTokenIdentifier }: ArticleAudioExportQueueRecord,
  status: "queued" | "running",
) => {
  const exports = ctx.db.query("articleAudioExports");
  const scoped = ownerTokenIdentifier
    ? exports.withIndex("by_owner_queue", (q) =>
        q
          .eq("ownerTokenIdentifier", ownerTokenIdentifier)
          .eq("dismissedAt", undefined)
          .eq("status", status),
      )
    : exports.withIndex("by_guest_queue", (q) =>
        q
          .eq("clientId", clientId)
          .eq("ownerTokenIdentifier", undefined)
          .eq("dismissedAt", undefined)
          .eq("status", status),
      );
  return scoped.order("asc");
};

// A live worker blocks the whole queue. Otherwise the two status indexes
// each contribute their earliest candidate, including legacy expired leases.
const getExportQueueState = async (
  ctx: Pick<QueryCtx, "db">,
  scope: ArticleAudioExportQueueRecord,
  excludeExportId?: Id<"articleAudioExports">,
) => {
  const now = Date.now();
  const [live] = await activeExports(ctx, scope, "running")
    .filter((q) => q.gt(q.field("leaseExpiresAt"), now))
    .take(1);
  if (live?.leaseExpiresAt != null && live.leaseExpiresAt > now) {
    return { head: null, busyUntil: live.leaseExpiresAt };
  }

  const limit = excludeExportId ? 2 : 1;
  const [queued, expired] = await Promise.all([
    activeExports(ctx, scope, "queued").take(limit),
    activeExports(ctx, scope, "running").take(limit),
  ]);
  const head = [...queued, ...expired]
    .toSorted(
      (a, b) => a.createdAt - b.createdAt || a._creationTime - b._creationTime,
    )
    .find((candidate) => candidate._id !== excludeExportId);
  return { head: head ?? null, busyUntil: null };
};

const wakeExportQueue = async (
  ctx: MutationCtx,
  scope: ArticleAudioExportQueueRecord,
) => {
  const { head } = await getExportQueueState(ctx, scope);
  if (head) {
    await ctx.scheduler.runAfter(
      0,
      internal.articleExports.processArticleAudioExport,
      { exportId: head._id },
    );
  }
};

export const startArticleAudioExport = mutation({
  args: {
    clientId: v.string(),
    articleId: v.id("articles"),
    retryExportId: v.optional(v.id("articleAudioExports")),
    // Validate older tabs too, so the mutation can return a refresh instruction.
    expectedAccess: v.optional(expectedAccessValidator),
    expectedTtsProvider: v.optional(
      v.union(v.literal("openai"), v.literal("edge")),
    ),
  },
  async handler(ctx, args) {
    const identity = await ctx.auth.getUserIdentity();
    if (!matchesExpectedAccess(identity, args.expectedAccess)) {
      throw new ConvexError(ACCESS_CHANGED);
    }
    if (identity) {
      await assertViewerAccountActiveForCtx(ctx, identity.tokenIdentifier);
    }
    const ownerTokenIdentifier = identity?.tokenIdentifier;
    const access: "owner" | "guest" = identity ? "owner" : "guest";

    const article = await ctx.db.get(args.articleId);
    if (!article) {
      throw new Error("Article not found");
    }

    const requestedTtsMetadata = ARTICLE_AUDIO_TTS_METADATA;
    const { provider: ttsProvider, ttsCacheKey: activeTtsCacheKey } =
      requestedTtsMetadata;
    if (
      args.expectedTtsProvider != null &&
      args.expectedTtsProvider !== ttsProvider
    ) {
      throw new ConvexError("Audio voice changed. Refresh and try again.");
    }
    const queueKey = getArticleAudioExportQueueKey({
      clientId: args.clientId,
      ttsProvider,
      ownerTokenIdentifier,
    });
    const narrationHash = buildArticleNarrationHash(article);
    const now = Date.now();
    const exports = ctx.db.query("articleAudioExports");
    const candidates = ownerTokenIdentifier
      ? exports.withIndex("by_ownerTokenIdentifier_articleId", (q) =>
          q
            .eq("ownerTokenIdentifier", ownerTokenIdentifier)
            .eq("articleId", args.articleId),
        )
      : exports.withIndex("by_clientId_articleId", (q) =>
          q.eq("clientId", args.clientId).eq("articleId", args.articleId),
        );
    const accessible = (await candidates.collect()).filter(
      (record) =>
        record.ownerTokenIdentifier === ownerTokenIdentifier &&
        canAccessArticleAudioExport(record, ownerTokenIdentifier ?? null),
    );
    const retry = args.retryExportId
      ? accessible.find(
          (record) =>
            record._id === args.retryExportId &&
            record.dismissedAt == null &&
            record.narrationHash === narrationHash,
        )
      : undefined;
    if (args.retryExportId && !retry) throw new ConvexError(ACCESS_CHANGED);

    const existing = findReusableArticleAudioExport(
      accessible,
      activeTtsCacheKey,
      narrationHash,
    );

    if (existing) {
      if (existing.status === "ready") {
        // A reused file may have fallen outside the tray's recent window.
        await ctx.db.patch(existing._id, { updatedAt: now });
      } else if (
        existing.status === "queued" ||
        (existing.status === "running" && (existing.leaseExpiresAt ?? 0) <= now)
      ) {
        await ctx.scheduler.runAfter(
          0,
          internal.articleExports.processArticleAudioExport,
          { exportId: existing._id },
        );
      }
      return {
        exportId: existing._id,
        status: existing.status,
        access,
        ttsProvider,
        reused: true,
      };
    }

    if (retry && retry.status !== "failed")
      throw new ConvexError(ACCESS_CHANGED);
    const sectionCount = getArticleExportSections(article).length;
    let queuedAt = now;

    if (sectionCount > 0) {
      const scope = { clientId: args.clientId, ownerTokenIdentifier };
      const [queued, running] = await Promise.all([
        activeExports(ctx, scope, "queued").take(AUDIO_QUEUE_CAPACITY),
        activeExports(ctx, scope, "running").take(AUDIO_QUEUE_CAPACITY),
      ]);
      // A retry retains its old Convex creation time, so a millisecond tie
      // would otherwise let it jump ahead of an already accepted request.
      for (const job of [...queued, ...running]) {
        queuedAt = Math.max(queuedAt, job.createdAt + (retry ? 1 : 0));
      }
      if (queued.length + running.length >= AUDIO_QUEUE_CAPACITY) {
        throw new ConvexError(
          `Your article export queue is full. Up to ${AUDIO_QUEUE_CAPACITY} exports can be queued or running. Try again when one finishes.`,
        );
      }
    }

    const request = {
      clientId: args.clientId,
      articleId: args.articleId,
      slug: article.slug ?? titleToSlug(article.title),
      title: article.title,
      status: sectionCount > 0 ? "queued" : "failed",
      stage: sectionCount > 0 ? "queued" : undefined,
      sectionCount,
      completedSectionCount: 0,
      narrationHash,
      requestedTtsMetadata,
      ttsCacheKey: activeTtsCacheKey,
      access,
      ttsProvider,
      ownerTokenIdentifier,
      queueKey,
      lastError:
        sectionCount > 0
          ? undefined
          : "Article does not contain any narratable source tracks.",
      createdAt: queuedAt,
      updatedAt: now,
    } as const;
    // Explicit Retry reserves a new place in line but keeps the original ID.
    const exportId =
      retry?._id ?? (await ctx.db.insert("articleAudioExports", request));
    if (retry) {
      await ctx.db.patch(exportId, {
        ...request,
        producedTtsCacheKey: undefined,
        recoveryWorkerId: undefined,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
      });
    }

    if (sectionCount > 0) {
      await ctx.scheduler.runAfter(
        0,
        internal.articleExports.processArticleAudioExport,
        {
          exportId,
        },
      );
    }

    return {
      exportId,
      status: sectionCount > 0 ? "queued" : "failed",
      access,
      ttsProvider,
      reused: false,
    };
  },
});

export const dismissArticleAudioExport = mutation({
  args: {
    exportId: v.id("articleAudioExports"),
    clientId: v.string(),
    expectedAccess: v.optional(expectedAccessValidator),
  },
  async handler(ctx, args) {
    const identity = await ctx.auth.getUserIdentity();
    const viewerTokenIdentifier = identity?.tokenIdentifier ?? null;
    if (viewerTokenIdentifier) {
      await assertViewerAccountActiveForCtx(ctx, viewerTokenIdentifier);
    }

    if (!matchesExpectedAccess(identity, args.expectedAccess)) {
      throw new ConvexError(ACCESS_CHANGED);
    }
    const record = await ctx.db.get(args.exportId);
    if (
      !record ||
      record.ownerTokenIdentifier !== identity?.tokenIdentifier ||
      (!identity && record.clientId !== args.clientId) ||
      !canAccessArticleAudioExport(record, viewerTokenIdentifier)
    ) {
      return { dismissed: false };
    }

    const now = Date.now();
    await ctx.db.patch(args.exportId, {
      dismissedAt: now,
      updatedAt: now,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    });
    if (record.status === "running" || record.status === "queued") {
      await wakeExportQueue(ctx, record);
    }

    return { dismissed: true };
  },
});

export const getArticleExportSource = internalQuery({
  args: {
    articleId: v.id("articles"),
  },
  async handler(ctx, args) {
    return (await ctx.db.get(args.articleId)) as ArticleExportSource | null;
  },
});

export const getArticleAudioExportInternal = internalQuery({
  args: {
    exportId: v.id("articleAudioExports"),
  },
  async handler(ctx, args) {
    return await ctx.db.get(args.exportId);
  },
});

export const getNextQueuedArticleAudioExportForQueue = internalQuery({
  args: {
    queueKey: v.string(),
    legacyClientId: v.string(),
    excludeExportId: v.optional(v.id("articleAudioExports")),
  },
  async handler(ctx, args) {
    const scope = {
      clientId: args.legacyClientId,
      ownerTokenIdentifier: args.queueKey.startsWith("owner:")
        ? args.queueKey.slice("owner:".length)
        : undefined,
    };
    if (getArticleAudioExportQueueKey(scope) !== args.queueKey) return null;
    if (
      scope.ownerTokenIdentifier &&
      (await isViewerAccountDeletionActiveForCtx(
        ctx,
        scope.ownerTokenIdentifier,
      ))
    ) {
      return null;
    }
    const { head } = await getExportQueueState(
      ctx,
      scope,
      args.excludeExportId,
    );
    return head;
  },
});

// Invoke with {} once at cutover. The periodic pass also covers an action
// lost before it could claim work or a watchdog that ran before a renewal.
export const recoverArticleAudioExports = internalMutation({
  args: {
    status: v.optional(v.union(v.literal("queued"), v.literal("running"))),
    cursor: v.optional(v.string()),
  },
  async handler(ctx, { status = "queued", cursor }) {
    const now = Date.now();
    const page = await ctx.db
      .query("articleAudioExports")
      .withIndex("by_recovery", (q) => {
        const active = q.eq("status", status).eq("dismissedAt", undefined);
        return status === "running"
          ? active.lte("leaseExpiresAt", now)
          : active;
      })
      .paginate({ numItems: 32, cursor: cursor ?? null });

    let scheduled = 0;
    for (const record of page.page) {
      if (
        record.ownerTokenIdentifier &&
        (await isViewerAccountDeletionActiveForCtx(
          ctx,
          record.ownerTokenIdentifier,
        ))
      )
        continue;
      const { head } = await getExportQueueState(ctx, record);
      if (head?._id !== record._id) continue;
      if (record.recoveryWorkerId) {
        const worker = await ctx.db.system.get(
          "_scheduled_functions",
          record.recoveryWorkerId,
        );
        if (
          worker?.state.kind === "pending" ||
          worker?.state.kind === "inProgress"
        )
          continue;
      }
      const recoveryWorkerId = await ctx.scheduler.runAfter(
        0,
        internal.articleExports.processArticleAudioExport,
        { exportId: record._id },
      );
      await ctx.db.patch(record._id, { recoveryWorkerId });
      scheduled++;
    }
    if (!page.isDone || status === "queued") {
      await ctx.scheduler.runAfter(
        0,
        internal.articleExports.recoverArticleAudioExports,
        page.isDone
          ? { status: "running" }
          : { status, cursor: page.continueCursor },
      );
    }
    return { scanned: page.page.length, scheduled };
  },
});

const ARIA_LEASE_PREFIX = "aria:";

export const markArticleAudioExportRunning = internalMutation({
  args: {
    exportId: v.id("articleAudioExports"),
    owner: v.string(),
    // A preceding deployment may still have an action waiting to claim.
    sectionCount: v.optional(v.number()),
    ttsMetadata: v.optional(ttsMetadataValidator),
  },
  async handler(ctx, args) {
    const declined = { claimed: false } as const;
    if (!args.owner.startsWith(ARIA_LEASE_PREFIX)) return declined;
    const record = await ctx.db.get(args.exportId);
    const now = Date.now();
    if (
      !record ||
      record.dismissedAt != null ||
      record.status === "ready" ||
      record.status === "failed" ||
      (record.status === "running" && (record.leaseExpiresAt ?? 0) > now) ||
      (record.ownerTokenIdentifier &&
        (await isViewerAccountDeletionActiveForCtx(
          ctx,
          record.ownerTokenIdentifier,
        )))
    ) {
      return declined;
    }

    const { head } = await getExportQueueState(ctx, record);
    if (!head) return declined;
    if (head._id !== args.exportId) {
      await ctx.scheduler.runAfter(
        0,
        internal.articleExports.processArticleAudioExport,
        { exportId: head._id },
      );
      return declined;
    }

    // Resolve access against the original voice and ownership before changing
    // anything. An unknown ownerless job must never turn into a guest file.
    const access = authorizedExportAccess(
      record,
      record.ownerTokenIdentifier ?? null,
    );
    const article = access ? await ctx.db.get(record.articleId) : null;
    const sectionCount = article ? getArticleExportSections(article).length : 0;
    if (!access || !article || !sectionCount) {
      await ctx.db.patch(args.exportId, {
        status: "failed",
        stage: undefined,
        leaseOwner: undefined,
        leaseExpiresAt: undefined,
        lastError: !access
          ? ACCESS_CHANGED
          : "Article narration is unavailable.",
        updatedAt: now,
      });
      await wakeExportQueue(ctx, record);
      return declined;
    }
    await ctx.db.patch(args.exportId, {
      status: "running",
      stage: "rendering_audio",
      access,
      queueKey: getArticleAudioExportQueueKey(record),
      sectionCount,
      completedSectionCount: 0,
      narrationHash: buildArticleNarrationHash(article),
      ttsProvider: ARTICLE_AUDIO_TTS_METADATA.provider,
      requestedTtsMetadata: ARTICLE_AUDIO_TTS_METADATA,
      ttsCacheKey: ARTICLE_AUDIO_TTS_METADATA.ttsCacheKey,
      producedTtsCacheKey: undefined,
      lastError: undefined,
      recoveryWorkerId: undefined,
      leaseOwner: args.owner,
      leaseExpiresAt: now + ARTICLE_AUDIO_EXPORT_LEASE_MS,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(
      ARTICLE_AUDIO_EXPORT_LEASE_MS + ARTICLE_AUDIO_EXPORT_WATCHDOG_GRACE_MS,
      internal.articleExports.processArticleAudioExport,
      { exportId: args.exportId },
    );
    return {
      claimed: true as const,
      article: { ...article, slug: article.slug ?? record.slug },
      ownerTokenIdentifier: record.ownerTokenIdentifier,
    };
  },
});

const hasActiveExportLease = (
  record: Doc<"articleAudioExports">,
  owner: string,
  now: number,
): boolean =>
  record.dismissedAt == null &&
  record.status === "running" &&
  record.leaseOwner === owner &&
  (record.leaseExpiresAt ?? 0) > now;

export const updateArticleAudioExportProgress = internalMutation({
  args: {
    exportId: v.id("articleAudioExports"),
    owner: v.string(),
    completedSectionCount: v.number(),
    stage: v.union(
      v.literal("queued"),
      v.literal("rendering_audio"),
      v.literal("packaging"),
    ),
  },
  async handler(ctx, args) {
    const record = await ctx.db.get(args.exportId);
    const now = Date.now();
    if (!record || !hasActiveExportLease(record, args.owner, now)) {
      return { updated: false };
    }
    if (
      record.ownerTokenIdentifier &&
      (await isViewerAccountDeletionActiveForCtx(
        ctx,
        record.ownerTokenIdentifier,
      ))
    ) {
      return { updated: false };
    }

    if (
      args.stage === "queued" ||
      !Number.isSafeInteger(args.completedSectionCount) ||
      args.completedSectionCount < record.completedSectionCount ||
      args.completedSectionCount > record.sectionCount ||
      (args.stage === "packaging" &&
        args.completedSectionCount !== record.sectionCount)
    )
      return { updated: false };

    await ctx.db.patch(args.exportId, {
      status: "running",
      stage: args.stage,
      completedSectionCount: args.completedSectionCount,
      leaseExpiresAt: now + ARTICLE_AUDIO_EXPORT_LEASE_MS,
      updatedAt: now,
    });
    return { updated: true };
  },
});

export const completeArticleAudioExport = internalMutation({
  args: {
    exportId: v.id("articleAudioExports"),
    owner: v.string(),
    storageId: v.id("_storage"),
    expectedViewerTokenIdentifier: v.optional(v.string()),
    byteLength: v.number(),
    producedTtsCacheKey: v.string(),
    narrationHash: v.string(),
  },
  async handler(ctx, args) {
    const record = await ctx.db.get(args.exportId);
    const now = Date.now();

    if (
      record?.storageId !== args.storageId &&
      (await isPublishedArticleAudioForCtx(ctx, args.storageId))
    ) {
      return { completed: false };
    }
    if (!record) {
      await deleteAccountOwnedStorageForCtx(
        ctx,
        args.storageId,
        args.expectedViewerTokenIdentifier,
      );
      return { completed: false, uploadAlreadyDiscarded: true };
    }

    if (
      record.ownerTokenIdentifier &&
      (await isViewerAccountDeletionActiveForCtx(
        ctx,
        record.ownerTokenIdentifier,
      ))
    ) {
      await deleteAccountOwnedStorageForCtx(
        ctx,
        args.storageId,
        record.ownerTokenIdentifier,
      );
      return { completed: false, uploadAlreadyDiscarded: true };
    }

    const exactDuplicate =
      record.status === "ready" &&
      record.storageId === args.storageId &&
      record.byteLength === args.byteLength &&
      record.producedTtsCacheKey === args.producedTtsCacheKey &&
      record.narrationHash === args.narrationHash &&
      record.completedSectionCount === record.sectionCount;

    if (exactDuplicate) return { completed: true };

    if (!hasActiveExportLease(record, args.owner, now)) {
      if (record.storageId !== args.storageId) {
        await deleteAccountOwnedStorageForCtx(
          ctx,
          args.storageId,
          record.ownerTokenIdentifier,
        );
        return { completed: false, uploadAlreadyDiscarded: true };
      }
      return { completed: false };
    }

    // A previous deployment can finish only its already-live lease. A new
    // worker must have packaged the exact recording selected at claim time.
    if (args.owner.startsWith(ARIA_LEASE_PREFIX)) {
      const article = await ctx.db.get(record.articleId);
      const upload = await ctx.db.system.get("_storage", args.storageId);
      if (
        !article ||
        !upload ||
        upload.size !== args.byteLength ||
        upload.contentType !==
          getCombinedAudioStorageContentType(
            GUEST_ARTICLE_EXPORT_CONTENT_TYPE,
            record.ownerTokenIdentifier !== undefined,
          ) ||
        args.byteLength <= 0 ||
        record.stage !== "packaging" ||
        record.sectionCount <= 0 ||
        record.completedSectionCount !== record.sectionCount ||
        record.ownerTokenIdentifier !== args.expectedViewerTokenIdentifier ||
        !authorizedExportAccess(
          record,
          args.expectedViewerTokenIdentifier ?? null,
        ) ||
        !doesTtsMetadataMatch(
          record.requestedTtsMetadata,
          ARTICLE_AUDIO_TTS_METADATA,
        ) ||
        args.producedTtsCacheKey !== ARTICLE_AUDIO_TTS_METADATA.ttsCacheKey ||
        record.narrationHash !== args.narrationHash ||
        buildArticleNarrationHash(article) !== args.narrationHash
      )
        return { completed: false };
    }

    if (record.ownerTokenIdentifier) {
      const registration = await registerAccountOwnedStorageForCtx(ctx, {
        viewerTokenIdentifier: record.ownerTokenIdentifier,
        storageId: args.storageId,
        kind: "article_audio_export",
        parentId: String(args.exportId),
      });
      if (!registration.registered) {
        return { completed: false, uploadAlreadyDiscarded: true };
      }
    }

    await ctx.db.patch(args.exportId, {
      status: "ready",
      stage: undefined,
      storageId: args.storageId,
      byteLength: args.byteLength,
      producedTtsCacheKey: args.producedTtsCacheKey,
      narrationHash: args.narrationHash,
      completedSectionCount: record.sectionCount,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
    });
    await wakeExportQueue(ctx, record);
    return { completed: true };
  },
});

export const discardArticleAudioExportUpload = internalMutation({
  args: {
    exportId: v.id("articleAudioExports"),
    storageId: v.id("_storage"),
    expectedViewerTokenIdentifier: v.optional(v.string()),
  },
  async handler(ctx, args) {
    const record = await ctx.db.get(args.exportId);
    if (
      record?.storageId === args.storageId ||
      (await isPublishedArticleAudioForCtx(ctx, args.storageId))
    ) {
      return { discarded: false, referenced: true };
    }

    if (
      record &&
      args.expectedViewerTokenIdentifier !== undefined &&
      record.ownerTokenIdentifier !== args.expectedViewerTokenIdentifier
    ) {
      throw new Error("Article audio export upload owner mismatch.");
    }

    await deleteAccountOwnedStorageForCtx(
      ctx,
      args.storageId,
      record?.ownerTokenIdentifier ?? args.expectedViewerTokenIdentifier,
    );
    return { discarded: true, referenced: false };
  },
});

export const registerArticleAudioExportUpload = internalMutation({
  args: {
    exportId: v.id("articleAudioExports"),
    owner: v.string(),
    storageId: v.id("_storage"),
  },
  async handler(ctx, args) {
    const record = await ctx.db.get(args.exportId);
    const now = Date.now();
    if (await isPublishedArticleAudioForCtx(ctx, args.storageId)) {
      return { registered: false };
    }
    if (!record || !hasActiveExportLease(record, args.owner, now)) {
      if (record?.storageId !== args.storageId) {
        await deleteAccountOwnedStorageForCtx(
          ctx,
          args.storageId,
          record?.ownerTokenIdentifier,
        );
      }
      return { registered: false };
    }

    if (!record.ownerTokenIdentifier) {
      return { registered: true };
    }

    if (!(await hasAccountOwnedAudioStorageMarkerForCtx(ctx, args.storageId))) {
      await deleteAccountOwnedStorageForCtx(
        ctx,
        args.storageId,
        record.ownerTokenIdentifier,
      );
      return { registered: false };
    }

    return await registerAccountOwnedStorageForCtx(ctx, {
      viewerTokenIdentifier: record.ownerTokenIdentifier,
      storageId: args.storageId,
      kind: "article_audio_export",
      parentId: String(args.exportId),
    });
  },
});

export const failArticleAudioExport = internalMutation({
  args: {
    exportId: v.id("articleAudioExports"),
    owner: v.string(),
    lastError: v.string(),
  },
  async handler(ctx, args) {
    const record = await ctx.db.get(args.exportId);
    const now = Date.now();
    if (!record || !hasActiveExportLease(record, args.owner, now)) {
      return { failed: false };
    }
    if (
      record.ownerTokenIdentifier &&
      (await isViewerAccountDeletionActiveForCtx(
        ctx,
        record.ownerTokenIdentifier,
      ))
    ) {
      return { failed: false };
    }

    await ctx.db.patch(args.exportId, {
      status: "failed",
      stage: undefined,
      lastError: args.lastError,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
    });
    await wakeExportQueue(ctx, record);
    return { failed: true };
  },
});

export const processArticleAudioExport = internalAction({
  args: {
    exportId: v.id("articleAudioExports"),
    // Kept only so jobs scheduled by the previous deployment still validate.
    // The value is deliberately ignored in favor of the server-owned origin.
    baseUrl: v.optional(v.string()),
  },
  async handler(ctx, args) {
    const baseUrl = resolveArticleAudioExportBaseUrl(
      getAudioGenerationBaseUrl(),
      args.baseUrl,
    );
    const owner = ARIA_LEASE_PREFIX + crypto.randomUUID();
    const claim = await ctx.runMutation(
      internal.articleExports.markArticleAudioExportRunning,
      { exportId: args.exportId, owner },
    );
    if (!claim.claimed) return;
    const { article, ownerTokenIdentifier } = claim;

    let uploadedCombinedStorageId: Id<"_storage"> | null = null;
    const discardCombinedUpload = async () => {
      if (!uploadedCombinedStorageId) return "none" as const;
      try {
        const discard = await ctx.runMutation(
          internal.articleExports.discardArticleAudioExportUpload,
          {
            exportId: args.exportId,
            storageId: uploadedCombinedStorageId,
            ...(ownerTokenIdentifier
              ? {
                  expectedViewerTokenIdentifier: ownerTokenIdentifier,
                }
              : {}),
          },
        );
        if (discard.referenced) {
          uploadedCombinedStorageId = null;
          return "referenced" as const;
        }
        if (discard.discarded) {
          uploadedCombinedStorageId = null;
          return "discarded" as const;
        }
        return "failed" as const;
      } catch (discardError) {
        console.error(
          "[article-export] Combined upload discard failed",
          discardError instanceof Error
            ? discardError.name
            : typeof discardError,
        );
        return "failed" as const;
      }
    };

    try {
      const result = await assembleArticleAudio({
        aiCostSource: "article_audio_export",
        article,
        albumTitle: "Curio Garden Article Audio",
        baseUrl,
        getCachedSectionAudio: async ({ ttsCacheKey, sourceHashes }) => {
          const cachedAudio = await ctx.runQuery(
            internal.audio.getAllSectionAudioInternal,
            {
              articleId: article._id,
              ttsNormVersion: TTS_NORM_VERSION,
              ttsCacheKey,
              sourceHashes,
            },
          );
          return cachedAudio;
        },
        saveSectionAudio: async ({
          sectionKey,
          sourceHash,
          blob,
          durationSeconds,
          metadata,
          expectedExistingStorageId,
          signal,
        }) => {
          const ledgerAssetKey = createAudioCacheLedgerAssetKey();
          let storageId: Id<"_storage">;
          try {
            const uploadUrl = await ctx.runMutation(
              internal.audio.generateUploadUrlInternal,
              {},
            );
            storageId = await uploadBlobToConvexStorage(
              uploadUrl,
              blob,
              signal,
            );
            await ctx.runMutation(
              internal.audio.saveSectionAudioRecordInternal,
              {
                articleId: article._id,
                sectionKey,
                sourceHash,
                storageId,
                ttsNormVersion: TTS_NORM_VERSION,
                ttsCacheKey: metadata.ttsCacheKey,
                provider: metadata.provider,
                model: metadata.model,
                voiceId: metadata.voiceId,
                promptVersion: metadata.promptVersion,
                durationSeconds,
                byteLength: blob.size,
                expectedExistingStorageId,
                ...(ledgerAssetKey
                  ? {
                      ledgerAssetKey,
                      ledgerSource: "article_audio_export" as const,
                    }
                  : {}),
              },
            );
          } catch (error) {
            if (ledgerAssetKey) {
              await recordCacheWriteFailureBestEffort(ctx, {
                eventKey: `cache-write-failure:${ledgerAssetKey}`,
                source: "article_audio_export",
                provider: metadata.provider,
              });
            }
            throw error;
          }
        },
        saveCombinedAudio: async ({ stream }) => {
          const uploadUrl = await ctx.runMutation(
            internal.audio.generateUploadUrlInternal,
            {},
          );
          const upload = await uploadStreamToConvexStorage(
            uploadUrl,
            stream,
            getCombinedAudioStorageContentType(
              GUEST_ARTICLE_EXPORT_CONTENT_TYPE,
              ownerTokenIdentifier !== undefined,
            ),
          );
          uploadedCombinedStorageId = upload.storageId;
          const registration = await ctx.runMutation(
            internal.articleExports.registerArticleAudioExportUpload,
            {
              exportId: args.exportId,
              owner,
              storageId: upload.storageId,
            },
          );
          if (!registration.registered) {
            uploadedCombinedStorageId = null;
            throw new Error("Article audio export lease was lost.");
          }
          return upload;
        },
        onProgress: async ({ completedSectionCount, stage }) => {
          const progress = await ctx.runMutation(
            internal.articleExports.updateArticleAudioExportProgress,
            {
              exportId: args.exportId,
              owner,
              completedSectionCount,
              stage: stage satisfies ArticleExportStage,
            },
          );
          if (!progress.updated) {
            throw new Error("Article audio export lease was lost.");
          }
        },
      });

      const completion = await (async () => {
        try {
          return await ctx.runMutation(
            internal.articleExports.completeArticleAudioExport,
            {
              exportId: args.exportId,
              owner,
              storageId: result.storageId,
              ...(ownerTokenIdentifier
                ? {
                    expectedViewerTokenIdentifier: ownerTokenIdentifier,
                  }
                : {}),
              byteLength: result.byteLength,
              producedTtsCacheKey: result.metadata.ttsCacheKey,
              narrationHash: result.narrationHash,
            },
          );
        } finally {
          await recordOpaquePipelineOutcomeBestEffort(
            ctx,
            {
              namespace: "pipeline-article-export",
              identityParts: [String(args.exportId), owner],
            },
            {
              source: "article_audio_export",
              provider: result.metadata.provider,
              operation: "tts",
              generatedSections: result.generatedSectionCount,
              reusedSections: result.reusedSectionCount,
              recordedAt: Date.now(),
            },
          );
        }
      })();
      if (!completion.completed) {
        if (
          "uploadAlreadyDiscarded" in completion &&
          completion.uploadAlreadyDiscarded
        ) {
          uploadedCombinedStorageId = null;
          return;
        }
        throw new Error("Article audio export could not be published.");
      }
      uploadedCombinedStorageId = null;
    } catch (error) {
      const disposition = await discardCombinedUpload();
      if (disposition === "referenced") return;
      await ctx.runMutation(internal.articleExports.failArticleAudioExport, {
        exportId: args.exportId,
        owner,
        lastError:
          error instanceof Error
            ? error.message
            : "Article audio export failed.",
      });
    }
  },
});
