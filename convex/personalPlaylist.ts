import {
  type MutationCtx,
  type QueryCtx,
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { ConvexError, v } from "convex/values";
import {
  PLAYLIST_ACCOUNT_CHANGED,
  PLAYLIST_VOICE_CHANGED,
} from "../lib/personal-playlist-messages";
import {
  ARTICLE_AUDIO_TTS_METADATA,
  getArticleAudioSections,
  type ArticleAudioSource,
} from "./lib/articleAudioPipeline";
import { processViewerPlaylistEpisodeForCtx } from "./lib/personalPlaylistWorker";
import { buildArticleNarrationHash } from "../lib/section-narration";
import { doesTtsMetadataMatch, type TtsMetadata } from "../lib/tts-profile";
import { verifyPersonalFeedMediaReadAttestation } from "../lib/personal-feed-media-attestation";
import {
  assertViewerAccountActiveForCtx,
  isViewerAccountDeletionActiveForCtx,
} from "./lib/accountDeletionState";
import {
  deleteAccountOwnedStorageForCtx,
  hasAccountOwnedAudioStorageMarkerForCtx,
  registerAccountOwnedStorageForCtx,
} from "./lib/accountOwnedStorage";
import {
  PERSONAL_PLAYLIST_LEASE_MS,
  PLAYLIST_ARIA_LEASE_PREFIX,
  hasActiveEpisodeLease,
  isReservedPlaylistUploadForCtx,
  completeViewerPlaylistEpisodeForCtx,
  ensureViewerPersonalPodcastFeedForCtx,
  failViewerPlaylistEpisodeForCtx,
  getNextQueuedEpisodeForViewerForCtx,
  getReadyPersonalPodcastEpisodeForFeed,
  getViewerFeedRecord,
  getViewerFeedRecordByToken,
  getViewerPersonalFeedState,
  listViewerPodcastFeedEpisodesForCtx,
  listViewerPlaylistEpisodesForCtx,
  markViewerPlaylistEpisodeRunningForCtx,
  moveViewerPlaylistEpisodeForCtx,
  removeViewerPlaylistEpisodeForCtx,
  retryViewerPlaylistEpisodeForCtx,
  revokeViewerPersonalPodcastFeedForCtx,
  rotateViewerPersonalPodcastFeedForCtx,
  updateViewerPlaylistEpisodeProgressForCtx,
  upsertViewerPlaylistEpisodeForCtx,
  type PersonalPlaylistEpisodeDoc,
  type UpsertViewerPlaylistEpisodeResult,
} from "./lib/personalPlaylistPersistence";

export {
  ensureViewerPersonalPodcastFeedForCtx,
  listViewerPlaylistEpisodesForCtx,
  moveViewerPlaylistEpisodeForCtx,
  removeViewerPlaylistEpisodeForCtx,
  upsertViewerPlaylistEpisodeForCtx,
};

const schedulePlaylistEpisode = (
  ctx: Pick<MutationCtx, "scheduler">,
  episodeId: Id<"personalPlaylistEpisodes">,
) =>
  ctx.scheduler.runAfter(
    0,
    internal.personalPlaylist.processViewerPlaylistEpisode,
    { episodeId },
  );

const moveDirectionValidator = v.union(v.literal("up"), v.literal("down"));
const ttsMetadataValidator = v.object({
  provider: v.union(v.literal("openai"), v.literal("edge")),
  model: v.string(),
  voiceId: v.string(),
  promptVersion: v.string(),
  ttsNormVersion: v.string(),
  ttsCacheKey: v.string(),
});
const serverAttestationValidator = v.object({
  issuedAt: v.number(),
  expiresAt: v.number(),
  nonce: v.string(),
  signature: v.string(),
});

const assertRequestedTtsMetadataValid = (
  metadata: TtsMetadata | undefined,
): void => {
  if (metadata && !doesTtsMetadataMatch(metadata, ARTICLE_AUDIO_TTS_METADATA)) {
    throw new ConvexError(PLAYLIST_VOICE_CHANGED);
  }
};

// Scope live queries to the signed-in reader during account transitions.
// Only Convex supplies the owner. Older clients do not send this check.
const viewerArgs = { expectedUserId: v.optional(v.string()) };

type PlaylistViewerCtx = Pick<QueryCtx, "auth" | "db"> | Pick<QueryCtx, "auth">;

const getPlaylistViewer = async (
  ctx: PlaylistViewerCtx,
  expectedUserId?: string,
) => {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthorized");
  if (expectedUserId !== undefined && identity.subject !== expectedUserId)
    return null;
  // Actions enforce this through assertViewerPlaylistAccountActiveInternal.
  if ("db" in ctx)
    await assertViewerAccountActiveForCtx(ctx, identity.tokenIdentifier);
  return identity.tokenIdentifier;
};

const requirePlaylistViewer = async (
  ctx: PlaylistViewerCtx,
  expectedUserId?: string,
) => {
  const viewer = await getPlaylistViewer(ctx, expectedUserId);
  if (!viewer) throw new ConvexError(PLAYLIST_ACCOUNT_CHANGED);
  return viewer;
};

export const getViewerFeedState = query({
  args: viewerArgs,
  async handler(ctx, args) {
    const viewerTokenIdentifier = await getPlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    if (!viewerTokenIdentifier) return getViewerPersonalFeedState(null);
    const feed = await getViewerFeedRecord(ctx, viewerTokenIdentifier);
    return getViewerPersonalFeedState(feed);
  },
});

export const rotateViewerFeedToken = mutation({
  args: viewerArgs,
  async handler(ctx, args) {
    const viewerTokenIdentifier = await requirePlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    return await rotateViewerPersonalPodcastFeedForCtx(
      ctx,
      viewerTokenIdentifier,
    );
  },
});

export const revokeViewerFeedToken = mutation({
  args: viewerArgs,
  async handler(ctx, args) {
    const viewerTokenIdentifier = await requirePlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    return await revokeViewerPersonalPodcastFeedForCtx(
      ctx,
      viewerTokenIdentifier,
    );
  },
});

export const listViewerPlaylistEpisodes = query({
  args: viewerArgs,
  async handler(ctx, args) {
    const viewerTokenIdentifier = await getPlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    if (!viewerTokenIdentifier) return [];
    return await listViewerPlaylistEpisodesForCtx(ctx, viewerTokenIdentifier);
  },
});

export const addViewerPlaylistEpisodeBySlug = action({
  args: {
    ...viewerArgs,
    slug: v.string(),
    ttsMetadata: v.optional(ttsMetadataValidator),
    // Accepted only so stale pre-deploy clients continue to validate. The
    // server deliberately ignores it and owns the worker origin.
    baseUrl: v.optional(v.string()),
  },
  async handler(ctx, args): Promise<UpsertViewerPlaylistEpisodeResult> {
    void args.baseUrl;
    const viewerTokenIdentifier = await requirePlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    assertRequestedTtsMetadataValid(args.ttsMetadata);

    await ctx.runQuery(
      internal.personalPlaylist.assertViewerPlaylistAccountActiveInternal,
      { viewerTokenIdentifier },
    );
    const article = (await ctx.runAction(api.articles.fetchAndCacheBySlug, {
      slug: args.slug,
    })) as ArticleAudioSource & {
      wikiPageId: string;
      summary?: string;
      thumbnailUrl?: string;
    };

    return await ctx.runMutation(
      internal.personalPlaylist.upsertViewerPlaylistEpisodeInternal,
      {
        viewerTokenIdentifier,
        articleId: article._id,
        wikiPageId: article.wikiPageId,
        slug: article.slug ?? args.slug,
        title: article.title,
        description: article.summary,
        imageUrl: article.thumbnailUrl,
        sectionCount: getArticleAudioSections(article).length,
        narrationHash: buildArticleNarrationHash(article),
      },
    );
  },
});

export const moveViewerPlaylistEpisode = mutation({
  args: {
    ...viewerArgs,
    episodeId: v.id("personalPlaylistEpisodes"),
    direction: moveDirectionValidator,
  },
  async handler(ctx, args) {
    const viewerTokenIdentifier = await requirePlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    const { wakeEpisodeId, ...result } = await moveViewerPlaylistEpisodeForCtx(
      ctx,
      { ...args, viewerTokenIdentifier },
    );
    if (wakeEpisodeId) await schedulePlaylistEpisode(ctx, wakeEpisodeId);
    return result;
  },
});

export const removeViewerPlaylistEpisode = mutation({
  args: {
    ...viewerArgs,
    episodeId: v.id("personalPlaylistEpisodes"),
  },
  async handler(ctx, args) {
    const viewerTokenIdentifier = await requirePlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    const { wakeEpisodeId, ...result } =
      await removeViewerPlaylistEpisodeForCtx(ctx, {
        viewerTokenIdentifier,
        episodeId: args.episodeId,
      });
    if (wakeEpisodeId) await schedulePlaylistEpisode(ctx, wakeEpisodeId);
    return result;
  },
});

export const retryViewerPlaylistEpisode = mutation({
  args: {
    ...viewerArgs,
    episodeId: v.id("personalPlaylistEpisodes"),
    ttsMetadata: v.optional(ttsMetadataValidator),
    // Accepted only so stale pre-deploy clients continue to validate. The
    // server deliberately ignores it and owns the worker origin.
    baseUrl: v.optional(v.string()),
  },
  async handler(ctx, args) {
    void args.baseUrl;
    const viewerTokenIdentifier = await requirePlaylistViewer(
      ctx,
      args.expectedUserId,
    );
    assertRequestedTtsMetadataValid(args.ttsMetadata);
    const result = await retryViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier,
      episodeId: args.episodeId,
    });

    if (result.queued) await schedulePlaylistEpisode(ctx, args.episodeId);
    return result;
  },
});

export const getFeedEpisodesByToken = query({
  args: {
    feedToken: v.string(),
  },
  async handler(ctx, args) {
    const feed = await getViewerFeedRecordByToken(ctx, args.feedToken);
    if (!feed) {
      return null;
    }
    if (
      await isViewerAccountDeletionActiveForCtx(ctx, feed.viewerTokenIdentifier)
    ) {
      return null;
    }

    const episodes = await listViewerPodcastFeedEpisodesForCtx(
      ctx,
      feed.viewerTokenIdentifier,
    );

    return {
      feed: { updatedAt: feed.updatedAt },
      episodes,
    };
  },
});

export const getEpisodeForPersonalFeedServer = mutation({
  args: {
    feedToken: v.string(),
    episodeId: v.string(),
    attestation: serverAttestationValidator,
  },
  async handler(ctx, args) {
    const validAttestation = await verifyPersonalFeedMediaReadAttestation({
      feedToken: args.feedToken,
      episodeId: args.episodeId,
      attestation: args.attestation,
    });
    if (!validAttestation) {
      throw new Error(
        "A valid server attestation is required to read personal feed media.",
      );
    }

    const feed = await getViewerFeedRecordByToken(ctx, args.feedToken);
    if (!feed) {
      return null;
    }
    if (
      await isViewerAccountDeletionActiveForCtx(ctx, feed.viewerTokenIdentifier)
    ) {
      return null;
    }
    const episode = await getReadyPersonalPodcastEpisodeForFeed(
      ctx,
      feed,
      args.episodeId,
    );
    if (!episode?.storageId) {
      return null;
    }
    const audioUrl = await ctx.storage.getUrl(episode.storageId);
    return audioUrl
      ? { title: episode.title, audioUrl, byteLength: episode.byteLength }
      : null;
  },
});

export const upsertViewerPlaylistEpisodeInternal = internalMutation({
  args: {
    viewerTokenIdentifier: v.string(),
    articleId: v.id("articles"),
    wikiPageId: v.string(),
    slug: v.string(),
    title: v.string(),
    description: v.optional(v.string()),
    imageUrl: v.optional(v.string()),
    sectionCount: v.number(),
    narrationHash: v.string(),
    requestedTtsMetadata: v.optional(ttsMetadataValidator),
  },
  async handler(ctx, args) {
    assertRequestedTtsMetadataValid(args.requestedTtsMetadata);
    const result = await upsertViewerPlaylistEpisodeForCtx(ctx, args);
    if (result.shouldSchedule) {
      await schedulePlaylistEpisode(ctx, result.episodeId);
    }
    return result;
  },
});

export const getPersonalPlaylistEpisodeInternal = internalQuery({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
  },
  async handler(ctx, args) {
    return (await ctx.db.get(
      args.episodeId,
    )) as PersonalPlaylistEpisodeDoc | null;
  },
});

export const assertViewerPlaylistAccountActiveInternal = internalQuery({
  args: {
    viewerTokenIdentifier: v.string(),
  },
  async handler(ctx, args) {
    await assertViewerAccountActiveForCtx(ctx, args.viewerTokenIdentifier);
    return { active: true as const };
  },
});

export const getPersonalPlaylistArticleInternal = internalQuery({
  args: {
    articleId: v.id("articles"),
  },
  async handler(ctx, args) {
    return (await ctx.db.get(args.articleId)) as ArticleAudioSource | null;
  },
});

export const getNextQueuedEpisodeForViewerInternal = internalQuery({
  args: {
    viewerTokenIdentifier: v.string(),
    excludeEpisodeId: v.optional(v.id("personalPlaylistEpisodes")),
  },
  async handler(ctx, args) {
    return await getNextQueuedEpisodeForViewerForCtx(ctx, args);
  },
});

// Invoke with {} at cutover. The periodic pass covers dropped actions and
// workers that die after extending a lease beyond the initial watchdog.
export const recoverPersonalPlaylistEpisodes = internalMutation({
  args: {
    status: v.optional(v.union(v.literal("queued"), v.literal("running"))),
    cursor: v.optional(v.string()),
  },
  async handler(ctx, { status = "queued", cursor }) {
    const now = Date.now();
    const page = await ctx.db
      .query("personalPlaylistEpisodes")
      .withIndex("by_recovery", (q) => {
        const active = q.eq("status", status).eq("removedAt", undefined);
        return status === "running"
          ? active.lte("leaseExpiresAt", now)
          : active;
      })
      .paginate({ numItems: 32, cursor: cursor ?? null });

    let scheduled = 0;
    for (const episode of page.page) {
      const head = await getNextQueuedEpisodeForViewerForCtx(ctx, episode);
      if (head?._id !== episode._id) continue;
      if (episode.recoveryWorkerId) {
        const worker = await ctx.db.system.get(
          "_scheduled_functions",
          episode.recoveryWorkerId,
        );
        if (
          worker?.state.kind === "pending" ||
          worker?.state.kind === "inProgress"
        )
          continue;
      }
      const recoveryWorkerId = await schedulePlaylistEpisode(ctx, episode._id);
      await ctx.db.patch(episode._id, { recoveryWorkerId });
      scheduled++;
    }
    if (!page.isDone || status === "queued") {
      await ctx.scheduler.runAfter(
        0,
        internal.personalPlaylist.recoverPersonalPlaylistEpisodes,
        page.isDone
          ? { status: "running" }
          : { status, cursor: page.continueCursor },
      );
    }
    return { scanned: page.page.length, scheduled };
  },
});

export const markViewerPlaylistEpisodeRunningInternal = internalMutation({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
    owner: v.string(),
  },
  async handler(ctx, args) {
    const claim = await markViewerPlaylistEpisodeRunningForCtx(ctx, args);
    if (!claim.claimed) {
      // The new head may have yielded to this worker before a reorder.
      if ("wakeEpisodeId" in claim && claim.wakeEpisodeId) {
        await schedulePlaylistEpisode(ctx, claim.wakeEpisodeId);
      }
      return { claimed: false as const, viewerTokenIdentifier: null };
    }
    // A killed action may never reach its catch block.
    await ctx.scheduler.runAfter(
      PERSONAL_PLAYLIST_LEASE_MS + 1_000,
      internal.personalPlaylist.processViewerPlaylistEpisode,
      { episodeId: args.episodeId },
    );
    return claim;
  },
});

export const completeViewerPlaylistEpisodeInternal = internalMutation({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
    owner: v.string(),
    storageId: v.id("_storage"),
    durationSeconds: v.number(),
    byteLength: v.number(),
    ttsCacheKey: v.string(),
    provider: v.union(v.literal("edge"), v.literal("openai")),
    model: v.string(),
    voiceId: v.string(),
    promptVersion: v.string(),
    ttsNormVersion: v.string(),
    narrationHash: v.string(),
    viewerTokenIdentifier: v.optional(v.string()),
  },
  async handler(ctx, args) {
    const { wakeEpisodeId, ...result } =
      await completeViewerPlaylistEpisodeForCtx(ctx, args);
    if (wakeEpisodeId) await schedulePlaylistEpisode(ctx, wakeEpisodeId);
    return result;
  },
});

export const registerViewerPlaylistEpisodeStorageInternal = internalMutation({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
    viewerTokenIdentifier: v.string(),
    owner: v.string(),
    storageId: v.id("_storage"),
  },
  async handler(ctx, args) {
    const episode = await ctx.db.get(args.episodeId);
    if (await isReservedPlaylistUploadForCtx(ctx, episode, args)) {
      return { registered: false };
    }
    if (
      !hasActiveEpisodeLease(episode, args.owner, Date.now()) ||
      !(await hasAccountOwnedAudioStorageMarkerForCtx(ctx, args.storageId))
    ) {
      if (await ctx.db.system.get("_storage", args.storageId)) {
        await deleteAccountOwnedStorageForCtx(
          ctx,
          args.storageId,
          args.viewerTokenIdentifier,
        );
      }
      return { registered: false };
    }

    return await registerAccountOwnedStorageForCtx(ctx, {
      viewerTokenIdentifier: args.viewerTokenIdentifier,
      storageId: args.storageId,
      kind: "personal_playlist_episode",
      parentId: String(args.episodeId),
      playlistLeaseOwner: args.owner.startsWith(PLAYLIST_ARIA_LEASE_PREFIX)
        ? args.owner
        : undefined,
    });
  },
});

export const discardViewerPlaylistEpisodeStorageInternal = internalMutation({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
    viewerTokenIdentifier: v.string(),
    storageId: v.id("_storage"),
    owner: v.optional(v.string()),
  },
  async handler(ctx, args) {
    const episode = await ctx.db.get(args.episodeId);
    if (
      episode &&
      episode.viewerTokenIdentifier !== args.viewerTokenIdentifier
    ) {
      return { discarded: false, referenced: false };
    }
    if (await isReservedPlaylistUploadForCtx(ctx, episode, args)) {
      return { discarded: false, referenced: true };
    }

    if (await ctx.db.system.get("_storage", args.storageId)) {
      await deleteAccountOwnedStorageForCtx(
        ctx,
        args.storageId,
        args.viewerTokenIdentifier,
      );
    }
    return { discarded: true, referenced: false };
  },
});

export const failViewerPlaylistEpisodeInternal = internalMutation({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
    owner: v.string(),
    // Legacy actions sent raw transport errors. Never store or forward those.
    lastError: v.optional(v.string()),
  },
  async handler(ctx, args) {
    const { wakeEpisodeId, ...result } = await failViewerPlaylistEpisodeForCtx(
      ctx,
      { episodeId: args.episodeId, owner: args.owner },
    );
    if (wakeEpisodeId) await schedulePlaylistEpisode(ctx, wakeEpisodeId);
    return result;
  },
});

export const updateViewerPlaylistEpisodeProgressInternal = internalMutation({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
    owner: v.string(),
    completedSectionCount: v.number(),
    sectionCount: v.number(),
    stage: v.union(
      v.literal("queued"),
      v.literal("rendering_audio"),
      v.literal("packaging"),
    ),
  },
  async handler(ctx, args) {
    return await updateViewerPlaylistEpisodeProgressForCtx(ctx, args);
  },
});

export const processViewerPlaylistEpisode = internalAction({
  args: {
    episodeId: v.id("personalPlaylistEpisodes"),
    // Accepted only so already-scheduled pre-deploy jobs still validate. The
    // worker deliberately ignores it and resolves a server-owned origin.
    baseUrl: v.optional(v.string()),
  },
  async handler(ctx, args) {
    await processViewerPlaylistEpisodeForCtx(ctx, {
      episodeId: args.episodeId,
    });
  },
});
