import { mutation, query } from "./_generated/server";
import { Id } from "./_generated/dataModel";
import { v } from "convex/values";
import { upsertTtsAudioVariant } from "./lib/ttsAudioVariants";
import { assertPodcastAssets } from "./lib/podcastPublication";
import { assertPublicAudioWriteAttestation } from "../lib/public-audio-write-attestation";
import { assertExactCurrentEdgeAudioMetadata } from "../lib/public-edge-audio-metadata";

export const MAX_FEATURED_EPISODE_JOB_LEASE_MS = 15 * 60 * 1000;

const serverAttestationValidator = v.object({
  issuedAt: v.number(),
  expiresAt: v.number(),
  nonce: v.string(),
  signature: v.string(),
});

const featuredPodcastEpisodeStatus = v.union(
  v.literal("pending"),
  v.literal("ready"),
  v.literal("failed"),
);

const featuredPodcastJobStatus = v.union(
  v.literal("pending"),
  v.literal("running"),
  v.literal("ready"),
  v.literal("failed"),
);

const podcastShowAssetSlug = v.union(
  v.literal("featured"),
  v.literal("trending"),
  v.literal("personal"),
);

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

const withArtworkStorageUrl = async <
  T extends {
    storageId: Id<"_storage">;
  },
>(
  ctx: {
    storage: {
      getUrl(storageId: Id<"_storage">): Promise<string | null>;
    };
  },
  record: T,
) => {
  const artworkUrl = await ctx.storage.getUrl(record.storageId);
  return { ...record, artworkUrl };
};

export const getRecentFeaturedEpisodes = query({
  args: {
    limit: v.optional(v.number()),
    status: v.optional(featuredPodcastEpisodeStatus),
  },
  async handler(ctx, args) {
    const limit = Math.max(1, Math.min(args.limit ?? 20, 100));
    const records = await ctx.db.query("featuredPodcastEpisodes").collect();

    const filtered = records
      .filter((record) => (args.status ? record.status === args.status : true))
      .sort((a, b) => b.publishedAt - a.publishedAt)
      .slice(0, limit);

    return await Promise.all(
      filtered.map(async (record) => {
        const [episode, article] = await Promise.all([
          withStorageUrl(ctx, record),
          ctx.db.get(record.articleId),
        ]);
        return {
          ...episode,
          sourceRevisionId: article?.revisionId,
        };
      }),
    );
  },
});

export const getFeaturedEpisodeByDate = query({
  args: {
    featuredDate: v.string(),
  },
  async handler(ctx, args) {
    const record = await ctx.db
      .query("featuredPodcastEpisodes")
      .withIndex("by_featuredDate", (q) => q.eq("featuredDate", args.featuredDate))
      .first();

    return record ? await withStorageUrl(ctx, record) : null;
  },
});

export const getFeaturedEpisodeById = query({
  args: {
    episodeId: v.id("featuredPodcastEpisodes"),
  },
  async handler(ctx, args) {
    const record = await ctx.db.get(args.episodeId);
    return record ? await withStorageUrl(ctx, record) : null;
  },
});

export const getFeaturedEpisodeJobByDate = query({
  args: {
    featuredDate: v.string(),
  },
  async handler(ctx, args) {
    return await ctx.db
      .query("featuredPodcastJobs")
      .withIndex("by_featuredDate", (q) => q.eq("featuredDate", args.featuredDate))
      .first();
  },
});

export const claimFeaturedEpisodeJob = mutation({
  args: {
    featuredDate: v.string(),
    articleId: v.optional(v.id("articles")),
    owner: v.string(),
    leaseMs: v.number(),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "featured",
      operation: "claim-job",
      args: writeArgs,
      attestation,
    });
    const existing = await ctx.db
      .query("featuredPodcastJobs")
      .withIndex("by_featuredDate", (q) => q.eq("featuredDate", args.featuredDate))
      .first();

    const now = Date.now();
    const leaseExpiresAt =
      now +
      Math.min(
        Math.max(args.leaseMs, 1),
        MAX_FEATURED_EPISODE_JOB_LEASE_MS,
      );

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
        articleId: args.articleId,
        status: "running",
        attempts,
        lastError: undefined,
        leaseOwner: args.owner,
        leaseExpiresAt,
        updatedAt: now,
      });
      return { claimed: true, attempts };
    }

    await ctx.db.insert("featuredPodcastJobs", {
      featuredDate: args.featuredDate,
      articleId: args.articleId,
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

export const generateUploadUrl = mutation({
  args: { attestation: serverAttestationValidator },
  async handler(ctx, { attestation }) {
    await assertPublicAudioWriteAttestation({
      pipeline: "featured",
      operation: "generate-upload-url",
      args: {},
      attestation,
    });
    return await ctx.storage.generateUploadUrl();
  },
});

export const getPodcastShowAsset = query({
  args: {
    slug: podcastShowAssetSlug,
  },
  async handler(ctx, args) {
    const record = await ctx.db
      .query("podcastShowAssets")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .first();

    return record ? await withArtworkStorageUrl(ctx, record) : null;
  },
});

export const savePodcastShowAsset = mutation({
  args: {
    slug: podcastShowAssetSlug,
    storageId: v.id("_storage"),
    mimeType: v.string(),
    version: v.number(),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "featured",
      operation: "save-show-asset",
      args: writeArgs,
      attestation,
    });
    const existing = await ctx.db
      .query("podcastShowAssets")
      .withIndex("by_slug", (q) => q.eq("slug", args.slug))
      .first();

    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, {
        storageId: args.storageId,
        mimeType: args.mimeType,
        version: args.version,
        updatedAt: now,
      });
      return existing._id;
    }

    return await ctx.db.insert("podcastShowAssets", {
      slug: args.slug,
      storageId: args.storageId,
      mimeType: args.mimeType,
      version: args.version,
      createdAt: now,
      updatedAt: now,
    });
  },
});

/** Retagging never accepts a narration identity, replacement text or publication date. */
export const refreshPublishedEpisodeArtwork = mutation({
  args: {
    pipeline: v.union(v.literal("featured"), v.literal("trending")),
    date: v.string(),
    owner: v.string(),
    sourceStorageId: v.id("_storage"),
    sourceByteLength: v.number(),
    storageId: v.id("_storage"),
    artworkStorageId: v.id("_storage"),
    artworkVersion: v.number(),
    byteLength: v.number(),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: args.pipeline,
      operation: "refresh-artwork",
      args: writeArgs,
      attestation,
    });
    const [job, episode] =
      args.pipeline === "featured"
        ? await Promise.all([
            ctx.db
              .query("featuredPodcastJobs")
              .withIndex("by_featuredDate", (q) =>
                q.eq("featuredDate", args.date),
              )
              .first(),
            ctx.db
              .query("featuredPodcastEpisodes")
              .withIndex("by_featuredDate", (q) =>
                q.eq("featuredDate", args.date),
              )
              .first(),
          ])
        : await Promise.all([
            ctx.db
              .query("trendingBriefJobs")
              .withIndex("by_trendingDate", (q) =>
                q.eq("trendingDate", args.date),
              )
              .first(),
            ctx.db
              .query("trendingBriefs")
              .withIndex("by_trendingDate", (q) =>
                q.eq("trendingDate", args.date),
              )
              .first(),
          ]);
    if (
      !job ||
      job.status !== "running" ||
      job.leaseOwner !== args.owner ||
      (job.leaseExpiresAt ?? 0) <= Date.now()
    ) {
      throw new Error("The podcast artwork publication lease was lost.");
    }
    if (
      episode?.status !== "ready" ||
      episode.storageId !== args.sourceStorageId
    ) {
      throw new Error(
        "The published recording changed during artwork refresh.",
      );
    }
    const source = await ctx.db.system.get("_storage", args.sourceStorageId);
    if (!source || source.size <= 0 || source.size !== args.sourceByteLength) {
      throw new Error(
        "The complete published recording is required for artwork refresh.",
      );
    }
    await assertPodcastAssets(ctx, args);
    await ctx.db.patch(episode._id, {
      storageId: args.storageId,
      artworkStorageId: args.artworkStorageId,
      artworkVersion: args.artworkVersion,
      byteLength: args.byteLength,
    });
    return episode._id;
  },
});

export const saveFeaturedEpisode = mutation({
  args: {
    featuredDate: v.string(),
    articleId: v.id("articles"),
    owner: v.string(),
    wikiPageId: v.string(),
    slug: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    storageId: v.optional(v.id("_storage")),
    artworkStorageId: v.optional(v.id("_storage")),
    artworkVersion: v.optional(v.number()),
    durationSeconds: v.optional(v.number()),
    byteLength: v.optional(v.number()),
    narrationHash: v.string(),
    ttsNormVersion: v.string(),
    ttsCacheKey: v.optional(v.string()),
    provider: v.optional(v.string()),
    model: v.optional(v.string()),
    voiceId: v.optional(v.string()),
    promptVersion: v.optional(v.string()),
    status: featuredPodcastEpisodeStatus,
    publishedAt: v.number(),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "featured",
      operation: "save-record",
      args: writeArgs,
      attestation,
    });
    assertExactCurrentEdgeAudioMetadata(writeArgs);
    if (args.status === "ready" && !args.storageId) {
      throw new Error("Ready Featured podcast audio requires stored audio.");
    }
    const job = await ctx.db
      .query("featuredPodcastJobs")
      .withIndex("by_featuredDate", (q) => q.eq("featuredDate", args.featuredDate))
      .first();
    const now = Date.now();
    if (
      !job ||
      job.status !== "running" ||
      job.leaseOwner !== args.owner ||
      (job.leaseExpiresAt ?? 0) <= now
    ) {
      throw new Error("Featured podcast publication lease is no longer active.");
    }
    const existing = await ctx.db
      .query("featuredPodcastEpisodes")
      .withIndex("by_featuredDate", (q) => q.eq("featuredDate", args.featuredDate))
      .first();

    if (existing?.status === "ready" && args.status !== "ready") {
      return existing._id;
    }
    if (args.status === "ready") await assertPodcastAssets(ctx, args);

    const audioVariants = upsertTtsAudioVariant(
      existing && existing.narrationHash === args.narrationHash
        ? existing.audioVariants
        : undefined,
      {
        storageId: args.storageId,
        durationSeconds: args.durationSeconds,
        byteLength: args.byteLength,
        ttsCacheKey: args.ttsCacheKey,
        provider: args.provider,
        model: args.model,
        voiceId: args.voiceId,
        promptVersion: args.promptVersion,
        ttsNormVersion: args.ttsNormVersion,
      },
      now,
    );
    if (existing) {
      await ctx.db.patch(existing._id, {
        articleId: args.articleId,
        wikiPageId: args.wikiPageId,
        slug: args.slug,
        title: args.title,
        description: args.description,
        imageUrl: args.imageUrl,
        storageId: args.storageId,
        artworkStorageId: args.artworkStorageId,
        artworkVersion: args.artworkVersion,
        durationSeconds: args.durationSeconds,
        byteLength: args.byteLength,
        narrationHash: args.narrationHash,
        ttsNormVersion: args.ttsNormVersion,
        ttsCacheKey: args.ttsCacheKey,
        provider: args.provider,
        model: args.model,
        voiceId: args.voiceId,
        promptVersion: args.promptVersion,
        audioVariants,
        status: args.status,
        // Keep both the original article date and the RSS publication date.
        publishedAt:
          existing.status === "ready" ? existing.publishedAt : args.publishedAt,
        updatedAt: existing.status === "ready" ? existing.updatedAt : now,
      });
      return existing._id;
    }

    return await ctx.db.insert("featuredPodcastEpisodes", {
      featuredDate: args.featuredDate,
      articleId: args.articleId,
      wikiPageId: args.wikiPageId,
      slug: args.slug,
      title: args.title,
      description: args.description,
      imageUrl: args.imageUrl,
      storageId: args.storageId,
      artworkStorageId: args.artworkStorageId,
      artworkVersion: args.artworkVersion,
      durationSeconds: args.durationSeconds,
      byteLength: args.byteLength,
      narrationHash: args.narrationHash,
      ttsNormVersion: args.ttsNormVersion,
      ttsCacheKey: args.ttsCacheKey,
      provider: args.provider,
      model: args.model,
      voiceId: args.voiceId,
      promptVersion: args.promptVersion,
      audioVariants,
      status: args.status,
      publishedAt: args.publishedAt,
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const upsertFeaturedEpisodeJob = mutation({
  args: {
    featuredDate: v.string(),
    articleId: v.optional(v.id("articles")),
    status: featuredPodcastJobStatus,
    attempts: v.number(),
    lastError: v.optional(v.string()),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "featured",
      operation: "upsert-job",
      args: writeArgs,
      attestation,
    });
    const existing = await ctx.db
      .query("featuredPodcastJobs")
      .withIndex("by_featuredDate", (q) => q.eq("featuredDate", args.featuredDate))
      .first();

    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, {
        articleId: args.articleId,
        status: args.status,
        attempts: args.attempts,
        lastError: args.lastError,
        updatedAt: now,
      });
      return existing._id;
    }

    return await ctx.db.insert("featuredPodcastJobs", {
      featuredDate: args.featuredDate,
      articleId: args.articleId,
      status: args.status,
      attempts: args.attempts,
      lastError: args.lastError,
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const finalizeFeaturedEpisodeJob = mutation({
  args: {
    featuredDate: v.string(),
    articleId: v.optional(v.id("articles")),
    owner: v.string(),
    status: v.union(v.literal("ready"), v.literal("failed")),
    lastError: v.optional(v.string()),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const { attestation, ...writeArgs } = args;
    await assertPublicAudioWriteAttestation({
      pipeline: "featured",
      operation: "finalize-job",
      args: writeArgs,
      attestation,
    });
    const existing = await ctx.db
      .query("featuredPodcastJobs")
      .withIndex("by_featuredDate", (q) => q.eq("featuredDate", args.featuredDate))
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
      articleId: args.articleId,
      status: args.status,
      lastError: args.lastError,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
    });

    return { updated: true };
  },
});
