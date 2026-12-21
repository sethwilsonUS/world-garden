import { mutation, query } from "./_generated/server";
import { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { upsertTtsAudioVariant } from "./lib/ttsAudioVariants";
import { assertPodcastAssets } from "./lib/podcastPublication";
import { assertPublicAudioWriteAttestation } from "../lib/public-audio-write-attestation";
import { hasPublicAudioMetadata } from "../lib/public-edge-audio-metadata";
import {
  assertExactCurrentTrendingAudioMetadata,
  getTrendingAudioCacheKey,
} from "../lib/trending-audio-profile";
import { scheduleGenerationAssetBestEffort } from "./lib/aiCostPipelineInstrumentation";
import {
  trendingBriefDraftValidator,
  trendingBriefResearchDraftValidator,
} from "./lib/trendingBriefDraft";

const serverAttestationValidator = v.object({
  issuedAt: v.number(),
  expiresAt: v.number(),
  nonce: v.string(),
  signature: v.string(),
});

const trendingBriefStatus = v.union(
  v.literal("pending"),
  v.literal("ready"),
  v.literal("failed"),
);

export const MAX_TRENDING_BRIEF_JOB_LEASE_MS = 15 * 60 * 1000;

const withStorageUrl = async <
  T extends {
    storageId?: Id<"_storage">;
    artworkStorageId?: Id<"_storage">;
  },
>(
  ctx: {
    storage: {
      getUrl(storageId: Id<"_storage">): Promise<string | null>;
    };
  },
  record: T,
) => {
  const audioUrl = record.storageId
    ? await ctx.storage.getUrl(record.storageId)
    : null;
  const artworkUrl = record.artworkStorageId
    ? await ctx.storage.getUrl(record.artworkStorageId)
    : null;
  return { ...record, audioUrl, artworkUrl };
};

export const getTrendingBriefByDate = query({
  args: {
    trendingDate: v.string(),
  },
  async handler(ctx, args) {
    const record = await ctx.db
      .query("trendingBriefs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();

    return record ? await withStorageUrl(ctx, record) : null;
  },
});

export const getTrendingBriefById = query({
  args: {
    briefId: v.id("trendingBriefs"),
  },
  async handler(ctx, args) {
    const record = await ctx.db.get(args.briefId);
    return record ? await withStorageUrl(ctx, record) : null;
  },
});

export const getRecentTrendingBriefs = query({
  args: {
    limit: v.optional(v.number()),
    status: v.optional(trendingBriefStatus),
  },
  async handler(ctx, args) {
    const limit = Math.max(1, Math.min(args.limit ?? 20, 100));
    const records = await ctx.db.query("trendingBriefs").collect();

    const filtered = records
      .filter((record) => (args.status ? record.status === args.status : true))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);

    return await Promise.all(
      filtered.map((record) => withStorageUrl(ctx, record)),
    );
  },
});

export const generateUploadUrl = mutation({
  args: {
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    await assertPublicAudioWriteAttestation({
      pipeline: "trending",
      operation: "generate-upload-url",
      args: {},
      attestation: args.attestation,
    });
    return await ctx.storage.generateUploadUrl();
  },
});

export const getTrendingBriefJobByDate = query({
  args: {
    trendingDate: v.string(),
  },
  async handler(ctx, args) {
    return await ctx.db
      .query("trendingBriefJobs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();
  },
});

export const claimTrendingBriefJob = mutation({
  args: {
    trendingDate: v.string(),
    owner: v.string(),
    leaseMs: v.number(),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const writeArgs = {
      trendingDate: args.trendingDate,
      owner: args.owner,
      leaseMs: args.leaseMs,
    };
    await assertPublicAudioWriteAttestation({
      pipeline: "trending",
      operation: "claim-job",
      args: writeArgs,
      attestation: args.attestation,
    });
    const existing = await ctx.db
      .query("trendingBriefJobs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();

    const now = Date.now();
    const leaseExpiresAt =
      now +
      Math.min(Math.max(args.leaseMs, 1), MAX_TRENDING_BRIEF_JOB_LEASE_MS);

    if (
      existing &&
      existing.status === "running" &&
      existing.leaseOwner &&
      existing.leaseOwner !== args.owner &&
      (existing.leaseExpiresAt ?? 0) > now
    ) {
      return { claimed: false, attempts: existing.attempts };
    }

    const attempts = (existing?.attempts ?? 0) + 1;

    if (existing) {
      await ctx.db.patch(existing._id, {
        status: "running",
        attempts,
        lastError: undefined,
        leaseOwner: args.owner,
        leaseExpiresAt,
        updatedAt: now,
      });
      return { claimed: true, attempts };
    }

    await ctx.db.insert("trendingBriefJobs", {
      trendingDate: args.trendingDate,
      status: "running",
      attempts,
      lastError: undefined,
      leaseOwner: args.owner,
      leaseExpiresAt,
      createdAt: now,
      updatedAt: now,
    });

    return { claimed: true, attempts };
  },
});

export const saveTrendingBriefDraft = mutation({
  args: {
    trendingDate: v.string(),
    owner: v.string(),
    draftBrief: trendingBriefDraftValidator,
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "trending",
      operation: "save-record",
      args: writeArgs,
      attestation,
    });
    const now = Date.now();
    const job = await ctx.db
      .query("trendingBriefJobs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();
    if (
      !job ||
      job.status !== "running" ||
      job.leaseOwner !== args.owner ||
      (job.leaseExpiresAt ?? 0) <= now
    ) {
      throw new Error("The Trending audio publication lease was lost.");
    }
    const existing = await ctx.db
      .query("trendingBriefs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();
    if (!existing || existing.status !== "ready") {
      throw new Error("A ready Trending brief is required to cache a draft.");
    }

    // A ready episode's updatedAt is its RSS publication date.
    await ctx.db.patch(existing._id, { draftBrief: args.draftBrief });
    return existing._id;
  },
});

export const saveTrendingBriefResearchDraft = mutation({
  args: {
    trendingDate: v.string(),
    owner: v.string(),
    draftResearch: trendingBriefResearchDraftValidator,
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "trending",
      operation: "save-record",
      args: writeArgs,
      attestation,
    });
    const now = Date.now();
    const job = await ctx.db
      .query("trendingBriefJobs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();
    if (
      !job ||
      job.status !== "running" ||
      job.leaseOwner !== args.owner ||
      (job.leaseExpiresAt ?? 0) <= now
    ) {
      throw new Error("The Trending audio publication lease was lost.");
    }
    const existing = await ctx.db
      .query("trendingBriefs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();
    if (!existing) {
      throw new Error("A Trending brief is required to cache research.");
    }

    await ctx.db.patch(existing._id, {
      draftResearch: args.draftResearch,
      ...(existing.status === "ready" ? {} : { updatedAt: now }),
    });
    return existing._id;
  },
});

export const saveTrendingBrief = mutation({
  args: {
    trendingDate: v.string(),
    owner: v.string(),
    status: trendingBriefStatus,
    headline: v.optional(v.string()),
    summary: v.optional(v.string()),
    podcastDescription: v.optional(v.string()),
    spokenSummary: v.optional(v.string()),
    keyPoints: v.optional(v.array(v.string())),
    articleTitles: v.optional(v.array(v.string())),
    imageUrls: v.optional(v.array(v.string())),
    artworkItems: v.optional(
      v.array(
        v.object({
          title: v.string(),
          imageUrl: v.string(),
        }),
      ),
    ),
    sources: v.optional(
      v.array(
        v.object({
          title: v.string(),
          url: v.string(),
        }),
      ),
    ),
    storageId: v.optional(v.id("_storage")),
    artworkStorageId: v.optional(v.id("_storage")),
    artworkVersion: v.optional(v.number()),
    durationSeconds: v.optional(v.number()),
    byteLength: v.optional(v.number()),
    model: v.optional(v.string()),
    briefPromptVersion: v.optional(v.string()),
    ttsModel: v.optional(v.string()),
    ttsCacheKey: v.optional(v.string()),
    provider: v.optional(v.string()),
    voiceId: v.optional(v.string()),
    promptVersion: v.optional(v.string()),
    ttsNormVersion: v.optional(v.string()),
    ledgerAssetKey: v.optional(v.string()),
    ledgerGeneratedAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "trending",
      operation: "save-record",
      args: writeArgs,
      attestation,
    });
    const now = Date.now();
    const job = await ctx.db
      .query("trendingBriefJobs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();
    if (
      !job ||
      job.status !== "running" ||
      job.leaseOwner !== args.owner ||
      (job.leaseExpiresAt ?? 0) <= now
    ) {
      throw new Error("The Trending audio publication lease was lost.");
    }
    const audioMetadata = {
      provider: args.provider,
      model: args.ttsModel,
      voiceId: args.voiceId,
      promptVersion: args.promptVersion,
      ttsNormVersion: args.ttsNormVersion,
      ttsCacheKey: args.ttsCacheKey,
    };
    const actualProvider =
      args.provider === "openai" || args.provider === "edge"
        ? args.provider
        : null;
    if (args.status === "ready" || hasPublicAudioMetadata(audioMetadata)) {
      assertExactCurrentTrendingAudioMetadata(
        audioMetadata,
        getTrendingAudioCacheKey(),
      );
    }
    if (args.status === "ready" && !args.storageId) {
      throw new Error("Ready Trending audio requires a stored audio asset.");
    }
    const existing = await ctx.db
      .query("trendingBriefs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();

    // A repair's progress and errors belong to the job until publication.
    if (existing?.status === "ready" && args.status !== "ready") {
      return existing._id;
    }
    if (args.status === "ready") await assertPodcastAssets(ctx, args);

    const audioVariants = upsertTtsAudioVariant(
      existing?.audioVariants,
      {
        storageId: args.storageId,
        durationSeconds: args.durationSeconds,
        byteLength: args.byteLength,
        ttsCacheKey: args.ttsCacheKey,
        provider: args.provider,
        model: args.ttsModel,
        voiceId: args.voiceId,
        promptVersion: args.promptVersion,
        ttsNormVersion: args.ttsNormVersion,
      },
      now,
    );

    let savedId;
    if (existing) {
      await ctx.db.patch(existing._id, {
        status: args.status,
        headline: args.headline,
        summary: args.summary,
        podcastDescription: args.podcastDescription,
        spokenSummary: args.spokenSummary,
        keyPoints: args.keyPoints,
        articleTitles: args.articleTitles,
        imageUrls: args.imageUrls,
        artworkItems: args.artworkItems,
        sources: args.sources,
        storageId: args.storageId,
        artworkStorageId: args.artworkStorageId,
        artworkVersion: args.artworkVersion,
        durationSeconds: args.durationSeconds,
        byteLength: args.byteLength,
        model: args.model,
        briefPromptVersion: args.briefPromptVersion,
        ...(args.status === "ready"
          ? { draftBrief: undefined, draftResearch: undefined }
          : {}),
        ttsModel: args.ttsModel,
        ttsCacheKey: args.ttsCacheKey,
        provider: args.provider,
        voiceId: args.voiceId,
        promptVersion: args.promptVersion,
        ttsNormVersion: args.ttsNormVersion,
        audioVariants,
        lastError: args.lastError,
        updatedAt: existing.status === "ready" ? existing.updatedAt : now,
      });
      savedId = existing._id;
    } else {
      savedId = await ctx.db.insert("trendingBriefs", {
        trendingDate: args.trendingDate,
        status: args.status,
        headline: args.headline,
        summary: args.summary,
        podcastDescription: args.podcastDescription,
        spokenSummary: args.spokenSummary,
        keyPoints: args.keyPoints,
        articleTitles: args.articleTitles,
        imageUrls: args.imageUrls,
        artworkItems: args.artworkItems,
        sources: args.sources,
        storageId: args.storageId,
        artworkStorageId: args.artworkStorageId,
        artworkVersion: args.artworkVersion,
        durationSeconds: args.durationSeconds,
        byteLength: args.byteLength,
        model: args.model,
        briefPromptVersion: args.briefPromptVersion,
        ttsModel: args.ttsModel,
        ttsCacheKey: args.ttsCacheKey,
        provider: args.provider,
        voiceId: args.voiceId,
        promptVersion: args.promptVersion,
        ttsNormVersion: args.ttsNormVersion,
        audioVariants,
        lastError: args.lastError,
        createdAt: now,
        updatedAt: now,
      });
    }

    if (
      args.status === "ready" &&
      args.ledgerAssetKey &&
      args.ledgerGeneratedAt != null &&
      args.byteLength != null &&
      args.byteLength > 0 &&
      args.durationSeconds != null &&
      args.durationSeconds > 0 &&
      actualProvider !== null
    ) {
      await scheduleGenerationAssetBestEffort(ctx, {
        eventKey: args.ledgerAssetKey,
        source: "trending_podcast",
        provider: actualProvider,
        model: audioMetadata.model ?? null,
        byteLength: args.byteLength,
        durationMs: Math.round(args.durationSeconds * 1_000),
        durationMeasurement: "estimated",
        externalConsumptionUnknown: true,
        generatedAt: args.ledgerGeneratedAt,
      });
    }

    return savedId;
  },
});

export const finalizeTrendingBriefJob = mutation({
  args: {
    trendingDate: v.string(),
    owner: v.string(),
    status: v.union(v.literal("ready"), v.literal("failed")),
    lastError: v.optional(v.string()),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "trending",
      operation: "finalize-job",
      args: writeArgs,
      attestation,
    });
    const existing = await ctx.db
      .query("trendingBriefJobs")
      .withIndex("by_trendingDate", (q) =>
        q.eq("trendingDate", args.trendingDate),
      )
      .first();

    const now = Date.now();
    if (
      !existing ||
      existing.status !== "running" ||
      existing.leaseOwner !== args.owner ||
      (existing.leaseExpiresAt ?? 0) <= now
    ) {
      return { updated: false };
    }

    await ctx.db.patch(existing._id, {
      status: args.status,
      lastError: args.lastError,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
    });

    return { updated: true };
  },
});
