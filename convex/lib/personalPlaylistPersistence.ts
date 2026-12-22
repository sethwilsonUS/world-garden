import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  ARTICLE_AUDIO_TTS_METADATA,
  getArticleAudioSections,
} from "./articleAudioPipeline";
import { buildArticleNarrationHash } from "../../lib/section-narration";
import {
  doesTtsMetadataMatch,
  buildTtsCacheKey,
  type TtsMetadata,
} from "../../lib/tts-profile";
import { isAccountOwnedAudioStorageContentType } from "../../lib/account-owned-audio-storage";
import {
  createPersonalFeedToken,
  isValidPersonalFeedToken,
} from "../../lib/personal-feed-token";
import { AUDIO_QUEUE_CAPACITY } from "../../lib/audio-queue";
import { PLAYLIST_QUEUE_FULL } from "../../lib/personal-playlist-messages";
import {
  getSupersededTtsAudioStorageIds,
  upsertTtsAudioVariant,
} from "./ttsAudioVariants";
import {
  deleteAccountOwnedStorageForCtx,
  isPublishedArticleAudioForCtx,
  registerAccountOwnedStorageForCtx,
} from "./accountOwnedStorage";
import {
  assertViewerAccountActiveForCtx,
  isViewerAccountDeletionActiveForCtx,
} from "./accountDeletionState";

export type PersonalPlaylistReadCtx = Pick<QueryCtx, "db" | "storage">;
export type PersonalPlaylistMutationCtx = Pick<MutationCtx, "db" | "storage">;

export const PLAYLIST_ARIA_LEASE_PREFIX = "aria:";
export const PERSONAL_PLAYLIST_LEASE_MS = 8 * 60 * 1000;
export type PersonalPlaylistEpisodeDoc = Omit<
  Doc<"personalPlaylistEpisodes">,
  "_creationTime"
>;
export type PersonalPodcastFeedDoc = Omit<
  Doc<"personalPodcastFeeds">,
  "_creationTime"
>;
export type UpsertViewerPlaylistEpisodeResult = {
  episodeId: Id<"personalPlaylistEpisodes">;
  status: PersonalPlaylistEpisodeDoc["status"];
  added: boolean;
  shouldSchedule: boolean;
};
export type ViewerPersonalFeedState =
  | {
      status: "not_created";
      feedToken: null;
      updatedAt: null;
    }
  | {
      status: "active";
      feedToken: string;
      updatedAt: number;
    }
  | {
      status: "revoked";
      feedToken: null;
      updatedAt: number;
    };
export type PersonalPodcastFeedEpisode = {
  _id: Id<"personalPlaylistEpisodes">;
  wikiPageId: string;
  slug: string;
  title: string;
  description?: string;
  imageUrl?: string;
  publishedAt: number;
  updatedAt: number;
  durationSeconds?: number;
  byteLength?: number;
  sourceRevisionId?: string;
};
export type ViewerPlaylistEpisode = {
  _id: Id<"personalPlaylistEpisodes">;
  slug: string;
  title: string;
  description?: string;
  imageUrl?: string;
  position: number;
  publishedAt: number;
  status: PersonalPlaylistEpisodeDoc["status"];
  stage?: PersonalPlaylistEpisodeDoc["stage"];
  sectionCount?: number;
  completedSectionCount?: number;
  durationSeconds?: number;
  byteLength?: number;
  lastError?: string;
};

const VIEWER_PLAYLIST_FAILURE_MESSAGE =
  "Episode generation failed. Retry when ready.";

const buildPublishedAt = (baseTimestamp: number, position: number): number =>
  baseTimestamp - position * 60_000;

const sortEpisodesByQueue = (
  episodes: PersonalPlaylistEpisodeDoc[],
): PersonalPlaylistEpisodeDoc[] =>
  episodes.toSorted(
    (left, right) =>
      left.position - right.position ||
      right.publishedAt - left.publishedAt ||
      left.createdAt - right.createdAt,
  );

export const getViewerFeedRecord = async (
  ctx: PersonalPlaylistReadCtx,
  viewerTokenIdentifier: string,
): Promise<PersonalPodcastFeedDoc | null> => {
  return await ctx.db
    .query("personalPodcastFeeds")
    .withIndex("by_viewerTokenIdentifier", (q) =>
      q.eq("viewerTokenIdentifier", viewerTokenIdentifier),
    )
    .first();
};

export const getViewerFeedRecordByToken = async (
  ctx: PersonalPlaylistReadCtx,
  feedToken: string,
): Promise<PersonalPodcastFeedDoc | null> => {
  if (!isValidPersonalFeedToken(feedToken)) {
    return null;
  }

  const feed = await ctx.db
    .query("personalPodcastFeeds")
    .withIndex("by_feedToken", (q) => q.eq("feedToken", feedToken))
    .first();

  return feed?.revokedAt == null ? feed : null;
};

export const getReadyPersonalPodcastEpisodeForFeed = async (
  ctx: PersonalPlaylistReadCtx,
  feed: PersonalPodcastFeedDoc,
  episodeIdValue: string,
): Promise<PersonalPlaylistEpisodeDoc | null> => {
  const episodeId = ctx.db.normalizeId(
    "personalPlaylistEpisodes",
    episodeIdValue,
  );
  if (!episodeId) {
    return null;
  }

  const episode = await ctx.db.get(episodeId);
  return episode &&
    episode.viewerTokenIdentifier === feed.viewerTokenIdentifier &&
    episode.removedAt == null &&
    episode.status === "ready" &&
    episode.storageId
    ? episode
    : null;
};

export const getViewerPersonalFeedState = (
  feed: PersonalPodcastFeedDoc | null,
): ViewerPersonalFeedState =>
  feed
    ? feed.revokedAt == null
      ? {
          status: "active",
          feedToken: feed.feedToken,
          updatedAt: feed.updatedAt,
        }
      : {
          status: "revoked",
          feedToken: null,
          updatedAt: feed.revokedAt,
        }
    : {
        status: "not_created",
        feedToken: null,
        updatedAt: null,
      };

const getViewerEpisodes = async (
  ctx: PersonalPlaylistReadCtx,
  viewerTokenIdentifier: string,
): Promise<PersonalPlaylistEpisodeDoc[]> => {
  const records = await ctx.db
    .query("personalPlaylistEpisodes")
    .withIndex("by_viewerTokenIdentifier", (q) =>
      q.eq("viewerTokenIdentifier", viewerTokenIdentifier),
    )
    .collect();

  return sortEpisodesByQueue(records);
};

const getActiveViewerEpisodes = async (
  ctx: PersonalPlaylistReadCtx,
  viewerTokenIdentifier: string,
): Promise<PersonalPlaylistEpisodeDoc[]> =>
  (await getViewerEpisodes(ctx, viewerTokenIdentifier)).filter(
    (episode) => episode.removedAt == null,
  );

const isGenerating = (episode: PersonalPlaylistEpisodeDoc) =>
  episode.status === "queued" || episode.status === "running";

// An expired lease frees the worker, but its episode keeps its playlist position.
const eligiblePlaylistHead = (
  episodes: PersonalPlaylistEpisodeDoc[],
  now: number,
  excludeEpisodeId?: Id<"personalPlaylistEpisodes">,
) => {
  if (
    episodes.some(
      (episode) =>
        episode.status === "running" && (episode.leaseExpiresAt ?? 0) > now,
    )
  ) {
    return null;
  }
  return (
    episodes.find(
      (episode) => episode._id !== excludeEpisodeId && isGenerating(episode),
    ) ?? null
  );
};

const changedPlaylistHeadId = (
  before: PersonalPlaylistEpisodeDoc[],
  after: PersonalPlaylistEpisodeDoc[],
  now: number,
) => {
  const head = eligiblePlaylistHead(after, now);
  return head && head._id !== eligiblePlaylistHead(before, now)?._id
    ? head._id
    : undefined;
};

const assertPlaylistCapacity = (episodes: PersonalPlaylistEpisodeDoc[]) => {
  if (episodes.filter(isGenerating).length >= AUDIO_QUEUE_CAPACITY) {
    throw new ConvexError(PLAYLIST_QUEUE_FULL);
  }
};

const rewriteActiveViewerQueue = async (
  ctx: PersonalPlaylistMutationCtx,
  episodes: Pick<PersonalPlaylistEpisodeDoc, "_id" | "removedAt">[],
  baseTimestamp = Date.now(),
) => {
  const orderedEpisodes = episodes.filter(
    (episode) => episode.removedAt == null,
  );

  for (let index = 0; index < orderedEpisodes.length; index += 1) {
    const episode = orderedEpisodes[index];
    await ctx.db.patch(episode._id, {
      position: index,
      publishedAt: buildPublishedAt(baseTimestamp, index),
      updatedAt: baseTimestamp,
    });
  }
};

const deleteSupersededEpisodeAudioForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  episode: PersonalPlaylistEpisodeDoc,
  next?: {
    primaryStorageId?: Id<"_storage">;
    audioVariants?: PersonalPlaylistEpisodeDoc["audioVariants"];
  },
): Promise<void> => {
  const supersededStorageIds = getSupersededTtsAudioStorageIds({
    previousPrimaryStorageId: episode.storageId,
    previousVariants: episode.audioVariants,
    nextPrimaryStorageId: next?.primaryStorageId,
    nextVariants: next?.audioVariants,
  });

  for (const storageId of supersededStorageIds) {
    await deleteAccountOwnedStorageForCtx(
      ctx,
      storageId,
      episode.viewerTokenIdentifier,
    );
  }
};

const findViewerEpisodeByArticle = async (
  ctx: PersonalPlaylistReadCtx,
  viewerTokenIdentifier: string,
  articleId: Id<"articles">,
  slug: string,
): Promise<PersonalPlaylistEpisodeDoc | null> => {
  const byArticleId = await ctx.db
    .query("personalPlaylistEpisodes")
    .withIndex("by_viewerTokenIdentifier_articleId", (q) =>
      q
        .eq("viewerTokenIdentifier", viewerTokenIdentifier)
        .eq("articleId", articleId),
    )
    .collect();

  const existingByArticleId = sortEpisodesByQueue(byArticleId)[0];
  if (existingByArticleId) {
    return existingByArticleId;
  }

  const bySlug = await ctx.db
    .query("personalPlaylistEpisodes")
    .withIndex("by_viewerTokenIdentifier_slug", (q) =>
      q.eq("viewerTokenIdentifier", viewerTokenIdentifier).eq("slug", slug),
    )
    .collect();

  return sortEpisodesByQueue(bySlug)[0] ?? null;
};

export const ensureViewerPersonalPodcastFeedForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  viewerTokenIdentifier: string,
): Promise<PersonalPodcastFeedDoc> => {
  const existing = await getViewerFeedRecord(ctx, viewerTokenIdentifier);
  if (existing) {
    return existing;
  }

  const now = Date.now();
  const feedToken = createPersonalFeedToken();
  const feedId = await ctx.db.insert("personalPodcastFeeds", {
    viewerTokenIdentifier,
    feedToken,
    createdAt: now,
    updatedAt: now,
  });

  return {
    _id: feedId,
    viewerTokenIdentifier,
    feedToken,
    createdAt: now,
    updatedAt: now,
  };
};

export const rotateViewerPersonalPodcastFeedForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  viewerTokenIdentifier: string,
): Promise<ViewerPersonalFeedState> => {
  const existing = await getViewerFeedRecord(ctx, viewerTokenIdentifier);
  const now = Date.now();
  const feedToken = createPersonalFeedToken();

  if (existing) {
    await ctx.db.patch(existing._id, {
      feedToken,
      revokedAt: undefined,
      updatedAt: now,
    });
  } else {
    await ctx.db.insert("personalPodcastFeeds", {
      viewerTokenIdentifier,
      feedToken,
      createdAt: now,
      updatedAt: now,
    });
  }

  return {
    status: "active",
    feedToken,
    updatedAt: now,
  };
};

export const revokeViewerPersonalPodcastFeedForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  viewerTokenIdentifier: string,
): Promise<ViewerPersonalFeedState> => {
  const existing = await getViewerFeedRecord(ctx, viewerTokenIdentifier);
  if (!existing) {
    return getViewerPersonalFeedState(null);
  }
  if (existing.revokedAt != null) {
    return getViewerPersonalFeedState(existing);
  }

  const revokedAt = Date.now();
  const tombstoneToken = createPersonalFeedToken();
  await ctx.db.patch(existing._id, {
    feedToken: tombstoneToken,
    revokedAt,
    updatedAt: revokedAt,
  });

  return {
    status: "revoked",
    feedToken: null,
    updatedAt: revokedAt,
  };
};

export const upsertViewerPlaylistEpisodeForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    viewerTokenIdentifier: string;
    articleId: Id<"articles">;
    wikiPageId: string;
    slug: string;
    title: string;
    description?: string;
    imageUrl?: string;
    sectionCount: number;
    narrationHash: string;
  },
): Promise<UpsertViewerPlaylistEpisodeResult> => {
  await assertViewerAccountActiveForCtx(ctx, args.viewerTokenIdentifier);
  const now = Date.now();
  await ensureViewerPersonalPodcastFeedForCtx(ctx, args.viewerTokenIdentifier);
  const existing = await findViewerEpisodeByArticle(
    ctx,
    args.viewerTokenIdentifier,
    args.articleId,
    args.slug,
  );
  if (
    existing?.status === "ready" &&
    existing.removedAt == null &&
    existing.narrationHash === args.narrationHash
  ) {
    // A duplicate request must not republish an existing recording.
    return {
      episodeId: existing._id,
      status: "ready",
      added: false,
      shouldSchedule: false,
    };
  }
  const source = {
    articleId: args.articleId,
    wikiPageId: args.wikiPageId,
    slug: args.slug,
    title: args.title,
    description: args.description,
    imageUrl: args.imageUrl,
    sectionCount: args.sectionCount,
    narrationHash: args.narrationHash,
  };
  const active = existing && existing.removedAt == null;
  if (active && existing.narrationHash === args.narrationHash) {
    await ctx.db.patch(existing._id, { ...source, updatedAt: now });
    return {
      episodeId: existing._id,
      status: existing.status,
      added: false,
      shouldSchedule: false,
    };
  }

  const activeEpisodes = await getActiveViewerEpisodes(
    ctx,
    args.viewerTokenIdentifier,
  );
  if (!active || !isGenerating(existing))
    assertPlaylistCapacity(activeEpisodes);
  const queued = {
    ...source,
    viewerTokenIdentifier: args.viewerTokenIdentifier,
    position: active ? existing.position : activeEpisodes.length,
    status: "queued" as const,
    stage: "queued" as const,
    requestedTtsMetadata: ARTICLE_AUDIO_TTS_METADATA,
    completedSectionCount: 0,
    updatedAt: now,
  };
  let episodeId: Id<"personalPlaylistEpisodes">;
  if (existing) {
    // A new text or explicit re-add retires the old recording and its
    // produced metadata. Keep the ID and, for changed text, the position.
    episodeId = existing._id;
    await deleteSupersededEpisodeAudioForCtx(ctx, existing);
    await ctx.db.patch(episodeId, {
      ...queued,
      removedAt: undefined,
      storageId: undefined,
      durationSeconds: undefined,
      byteLength: undefined,
      audioVariants: undefined,
      ttsCacheKey: undefined,
      provider: undefined,
      model: undefined,
      voiceId: undefined,
      promptVersion: undefined,
      ttsNormVersion: undefined,
      lastError: undefined,
      recoveryWorkerId: undefined,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    });
  } else {
    episodeId = await ctx.db.insert("personalPlaylistEpisodes", {
      ...queued,
      publishedAt: buildPublishedAt(now, queued.position),
      createdAt: now,
    });
  }

  if (!active) {
    await rewriteActiveViewerQueue(
      ctx,
      [...activeEpisodes, { _id: episodeId }],
      now,
    );
  }
  return { episodeId, status: "queued", added: !active, shouldSchedule: true };
};

export const listViewerPlaylistEpisodesForCtx = async (
  ctx: PersonalPlaylistReadCtx,
  viewerTokenIdentifier: string,
): Promise<ViewerPlaylistEpisode[]> => {
  const episodes = await getActiveViewerEpisodes(ctx, viewerTokenIdentifier);
  return episodes.map((episode) => ({
    _id: episode._id,
    slug: episode.slug,
    title: episode.title,
    ...(episode.description !== undefined
      ? { description: episode.description }
      : {}),
    ...(episode.imageUrl !== undefined ? { imageUrl: episode.imageUrl } : {}),
    position: episode.position,
    publishedAt: episode.publishedAt,
    status: episode.status,
    ...(episode.stage !== undefined ? { stage: episode.stage } : {}),
    ...(episode.sectionCount !== undefined
      ? { sectionCount: episode.sectionCount }
      : {}),
    ...(episode.completedSectionCount !== undefined
      ? { completedSectionCount: episode.completedSectionCount }
      : {}),
    ...(episode.durationSeconds !== undefined
      ? { durationSeconds: episode.durationSeconds }
      : {}),
    ...(episode.byteLength !== undefined
      ? { byteLength: episode.byteLength }
      : {}),
    ...(episode.status === "failed"
      ? { lastError: VIEWER_PLAYLIST_FAILURE_MESSAGE }
      : {}),
  }));
};

export const listViewerPodcastFeedEpisodesForCtx = async (
  ctx: PersonalPlaylistReadCtx,
  viewerTokenIdentifier: string,
): Promise<PersonalPodcastFeedEpisode[]> => {
  const readyEpisodes = (
    await getActiveViewerEpisodes(ctx, viewerTokenIdentifier)
  ).filter((episode) => episode.status === "ready");

  return await Promise.all(
    readyEpisodes.map(async (episode) => {
      const article = await ctx.db.get(episode.articleId);
      return {
        _id: episode._id,
        wikiPageId: episode.wikiPageId,
        slug: episode.slug,
        title: episode.title,
        ...(episode.description == null
          ? {}
          : { description: episode.description }),
        ...(episode.imageUrl == null ? {} : { imageUrl: episode.imageUrl }),
        publishedAt: episode.publishedAt,
        updatedAt: episode.updatedAt,
        ...(episode.durationSeconds == null
          ? {}
          : { durationSeconds: episode.durationSeconds }),
        ...(episode.byteLength == null
          ? {}
          : { byteLength: episode.byteLength }),
        ...(article?.revisionId == null
          ? {}
          : { sourceRevisionId: article.revisionId }),
      };
    }),
  );
};

export const moveViewerPlaylistEpisodeForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    viewerTokenIdentifier: string;
    episodeId: Id<"personalPlaylistEpisodes">;
    direction: "up" | "down";
  },
) => {
  const targetEpisode = await ctx.db.get(args.episodeId);
  if (
    !targetEpisode ||
    targetEpisode.viewerTokenIdentifier !== args.viewerTokenIdentifier ||
    targetEpisode.removedAt != null
  ) {
    return { moved: false, position: null };
  }

  const episodes = await getActiveViewerEpisodes(
    ctx,
    args.viewerTokenIdentifier,
  );
  const currentIndex = episodes.findIndex(
    (episode) => episode._id === args.episodeId,
  );
  if (currentIndex === -1) {
    return { moved: false, position: null };
  }

  const nextIndex =
    args.direction === "up" ? currentIndex - 1 : currentIndex + 1;
  if (nextIndex < 0 || nextIndex >= episodes.length) {
    return { moved: false, position: currentIndex };
  }

  const reorderedEpisodes = [...episodes];
  const [movedEpisode] = reorderedEpisodes.splice(currentIndex, 1);
  reorderedEpisodes.splice(nextIndex, 0, movedEpisode);

  const now = Date.now();
  await rewriteActiveViewerQueue(ctx, reorderedEpisodes, now);
  return {
    moved: true,
    position: nextIndex,
    wakeEpisodeId: changedPlaylistHeadId(episodes, reorderedEpisodes, now),
  };
};

export const removeViewerPlaylistEpisodeForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    viewerTokenIdentifier: string;
    episodeId: Id<"personalPlaylistEpisodes">;
  },
) => {
  const episode = await ctx.db.get(args.episodeId);
  if (
    !episode ||
    episode.viewerTokenIdentifier !== args.viewerTokenIdentifier ||
    episode.removedAt != null
  ) {
    return { removed: false };
  }

  const now = Date.now();
  const episodes = await getActiveViewerEpisodes(
    ctx,
    args.viewerTokenIdentifier,
  );
  const remaining = episodes.filter(
    (candidate) => candidate._id !== args.episodeId,
  );
  await ctx.db.patch(args.episodeId, {
    removedAt: now,
    updatedAt: now,
  });
  await rewriteActiveViewerQueue(ctx, remaining, now);

  return {
    removed: true,
    wakeEpisodeId: changedPlaylistHeadId(episodes, remaining, now),
  };
};

export const retryViewerPlaylistEpisodeForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    viewerTokenIdentifier: string;
    episodeId: Id<"personalPlaylistEpisodes">;
  },
) => {
  const episode = await ctx.db.get(args.episodeId);

  if (
    !episode ||
    episode.viewerTokenIdentifier !== args.viewerTokenIdentifier ||
    episode.removedAt != null ||
    episode.status !== "failed"
  ) {
    return { queued: false };
  }

  assertPlaylistCapacity(
    await getActiveViewerEpisodes(ctx, args.viewerTokenIdentifier),
  );

  await ctx.db.patch(args.episodeId, {
    status: "queued",
    stage: "queued",
    completedSectionCount: 0,
    requestedTtsMetadata: ARTICLE_AUDIO_TTS_METADATA,
    lastError: undefined,
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    updatedAt: Date.now(),
  });

  return { queued: true };
};

export const getNextQueuedEpisodeForViewerForCtx = async (
  ctx: PersonalPlaylistReadCtx,
  args: {
    viewerTokenIdentifier: string;
    excludeEpisodeId?: Id<"personalPlaylistEpisodes">;
  },
): Promise<PersonalPlaylistEpisodeDoc | null> => {
  if (
    await isViewerAccountDeletionActiveForCtx(ctx, args.viewerTokenIdentifier)
  ) {
    return null;
  }
  // Recovery and claims only need the active queue, not all prior episodes.
  const readStatus = (status: "queued" | "running") =>
    ctx.db
      .query("personalPlaylistEpisodes")
      .withIndex("by_viewer_queue", (q) =>
        q
          .eq("viewerTokenIdentifier", args.viewerTokenIdentifier)
          .eq("removedAt", undefined)
          .eq("status", status),
      )
      .collect();
  const [queued, running] = await Promise.all([
    readStatus("queued"),
    readStatus("running"),
  ]);
  return eligiblePlaylistHead(
    sortEpisodesByQueue([...queued, ...running]),
    Date.now(),
    args.excludeEpisodeId,
  );
};

export const hasActiveEpisodeLease = (
  episode: PersonalPlaylistEpisodeDoc | null,
  owner: string,
  now: number,
): episode is PersonalPlaylistEpisodeDoc =>
  Boolean(
    episode &&
    episode.removedAt == null &&
    episode.status === "running" &&
    episode.leaseOwner === owner &&
    (episode.leaseExpiresAt ?? 0) > now,
  );

export const markViewerPlaylistEpisodeRunningForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    episodeId: Id<"personalPlaylistEpisodes">;
    owner: string;
  },
) => {
  const declined = { claimed: false, viewerTokenIdentifier: null } as const;
  // Existing leases may finish, but pre-deploy workers cannot start new speech.
  if (!args.owner.startsWith(PLAYLIST_ARIA_LEASE_PREFIX)) return declined;
  const episode = await ctx.db.get(args.episodeId);
  if (!episode || episode.removedAt != null || !isGenerating(episode)) {
    return declined;
  }

  const { viewerTokenIdentifier } = episode;
  const head = await getNextQueuedEpisodeForViewerForCtx(ctx, {
    viewerTokenIdentifier,
  });
  if (!head) return declined;
  if (head._id !== args.episodeId) {
    return { ...declined, wakeEpisodeId: head._id };
  }

  const article = await ctx.db.get(episode.articleId);
  const sectionCount = article ? getArticleAudioSections(article).length : 0;
  const now = Date.now();
  if (!article || !sectionCount) {
    await ctx.db.patch(args.episodeId, {
      status: "failed",
      stage: undefined,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      lastError: "Article narration is unavailable.",
      updatedAt: now,
    });
    const next = await getNextQueuedEpisodeForViewerForCtx(ctx, {
      viewerTokenIdentifier,
    });
    return { ...declined, wakeEpisodeId: next?._id };
  }

  await ctx.db.patch(args.episodeId, {
    status: "running",
    stage: "rendering_audio",
    lastError: undefined,
    completedSectionCount: 0,
    sectionCount,
    requestedTtsMetadata: ARTICLE_AUDIO_TTS_METADATA,
    narrationHash: buildArticleNarrationHash(article),
    recoveryWorkerId: undefined,
    leaseOwner: args.owner,
    leaseExpiresAt: now + PERSONAL_PLAYLIST_LEASE_MS,
    updatedAt: now,
  });

  return {
    claimed: true as const,
    viewerTokenIdentifier,
    article: { ...article, slug: article.slug ?? episode.slug },
  };
};

// The same reader can have uploads for other episodes, exports, or a
// replacement lease for this very episode. None belongs to an older worker.
export const isReservedPlaylistUploadForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  episode: PersonalPlaylistEpisodeDoc | null,
  args: {
    episodeId: Id<"personalPlaylistEpisodes">;
    viewerTokenIdentifier?: string;
    owner?: string;
    storageId: Id<"_storage">;
  },
) => {
  if (
    !args.viewerTokenIdentifier ||
    (episode && episode.viewerTokenIdentifier !== args.viewerTokenIdentifier) ||
    episode?.audioVariants?.some(
      (variant) => variant.storageId === args.storageId,
    ) ||
    (await isPublishedArticleAudioForCtx(ctx, args.storageId))
  )
    return true;
  const reservations = await ctx.db
    .query("accountOwnedStorage")
    .withIndex("by_storageId", (q) => q.eq("storageId", args.storageId))
    .collect();
  return reservations.some(
    (row) =>
      row.viewerTokenIdentifier !== args.viewerTokenIdentifier ||
      row.kind !== "personal_playlist_episode" ||
      row.parentId !== args.episodeId ||
      (row.playlistLeaseOwner !== undefined &&
        row.playlistLeaseOwner !== args.owner),
  );
};

// Only a worker with an unexpired lease from before the cutover can submit
// legacy metadata. Check its shape and key without recreating a voice selector.
const isLegacyPlaylistRecording = (record: TtsMetadata) =>
  record.ttsNormVersion === ARTICLE_AUDIO_TTS_METADATA.ttsNormVersion &&
  [record.model, record.voiceId, record.promptVersion].every(
    (value) => value.trim().length > 0 && value.length <= 200,
  ) &&
  (record.provider === "edge"
    ? /^[a-z]{2,3}-[A-Z]{2}(?:-[A-Za-z]+)+(?:Neural|:DragonHD(?:Omni)?(?:Latest)?Neural)$/.test(
        record.voiceId,
      )
    : /^[a-z]+$/.test(record.voiceId)) &&
  record.ttsCacheKey === buildTtsCacheKey(record);

export const completeViewerPlaylistEpisodeForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    episodeId: Id<"personalPlaylistEpisodes">;
    owner: string;
    storageId: Id<"_storage">;
    durationSeconds: number;
    byteLength: number;
    narrationHash: string;
    viewerTokenIdentifier?: string;
  } & TtsMetadata,
) => {
  const episode = await ctx.db.get(args.episodeId);
  const now = Date.now();
  if (episode && args.viewerTokenIdentifier !== episode.viewerTokenIdentifier) {
    return { completed: false };
  }
  const deleting =
    episode &&
    (await isViewerAccountDeletionActiveForCtx(
      ctx,
      episode.viewerTokenIdentifier,
    ));
  if (episode?.storageId === args.storageId) {
    // A lost response can replay an exact commit, without mutating its ledger.
    return {
      completed:
        !deleting &&
        episode.removedAt == null &&
        episode.status === "ready" &&
        episode.narrationHash === args.narrationHash &&
        episode.byteLength === args.byteLength &&
        episode.durationSeconds === args.durationSeconds &&
        episode.sectionCount === episode.completedSectionCount &&
        episode.provider === args.provider &&
        episode.model === args.model &&
        episode.voiceId === args.voiceId &&
        episode.promptVersion === args.promptVersion &&
        episode.ttsNormVersion === args.ttsNormVersion &&
        episode.ttsCacheKey === args.ttsCacheKey,
    };
  }
  if (await isReservedPlaylistUploadForCtx(ctx, episode, args)) {
    return { completed: false };
  }
  if (!hasActiveEpisodeLease(episode, args.owner, now) || deleting) {
    if (await ctx.db.system.get("_storage", args.storageId)) {
      await deleteAccountOwnedStorageForCtx(
        ctx,
        args.storageId,
        args.viewerTokenIdentifier,
      );
    }
    return { completed: false };
  }

  // Only a worker already holding a pre-deploy lease can finish the earlier
  // profile or its Edge fallback. Never infer the produced voice from a request.
  const matchesVoice = args.owner.startsWith(PLAYLIST_ARIA_LEASE_PREFIX)
    ? doesTtsMetadataMatch(
        episode.requestedTtsMetadata,
        ARTICLE_AUDIO_TTS_METADATA,
      ) && doesTtsMetadataMatch(args, ARTICLE_AUDIO_TTS_METADATA)
    : isLegacyPlaylistRecording(args) &&
      (!episode.requestedTtsMetadata ||
        doesTtsMetadataMatch(args, episode.requestedTtsMetadata) ||
        args.provider === "edge");
  const [article, upload] = await Promise.all([
    ctx.db.get(episode.articleId),
    ctx.db.system.get("_storage", args.storageId),
  ]);
  if (
    !matchesVoice ||
    !article ||
    !upload ||
    !isAccountOwnedAudioStorageContentType(upload.contentType) ||
    upload.size !== args.byteLength ||
    args.byteLength <= 0 ||
    !Number.isFinite(args.durationSeconds) ||
    args.durationSeconds < 0 ||
    episode.stage !== "packaging" ||
    !episode.sectionCount ||
    episode.completedSectionCount !== episode.sectionCount ||
    getArticleAudioSections(article).length !== episode.sectionCount ||
    (episode.narrationHash !== undefined &&
      episode.narrationHash !== args.narrationHash) ||
    buildArticleNarrationHash(article) !== args.narrationHash
  ) {
    return { completed: false };
  }

  const registration = await registerAccountOwnedStorageForCtx(ctx, {
    viewerTokenIdentifier: episode.viewerTokenIdentifier,
    storageId: args.storageId,
    kind: "personal_playlist_episode",
    parentId: String(episode._id),
  });
  if (!registration.registered) {
    return { completed: false };
  }

  const audioVariants = upsertTtsAudioVariant(
    episode.audioVariants,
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

  await deleteSupersededEpisodeAudioForCtx(ctx, episode, {
    primaryStorageId: args.storageId,
    audioVariants,
  });
  await ctx.db.patch(args.episodeId, {
    status: "ready",
    stage: undefined,
    storageId: args.storageId,
    durationSeconds: args.durationSeconds,
    byteLength: args.byteLength,
    ttsCacheKey: args.ttsCacheKey,
    provider: args.provider,
    model: args.model,
    voiceId: args.voiceId,
    promptVersion: args.promptVersion,
    ttsNormVersion: args.ttsNormVersion,
    narrationHash: args.narrationHash,
    audioVariants,
    lastError: undefined,
    completedSectionCount: episode.sectionCount,
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    updatedAt: now,
  });

  const next = await getNextQueuedEpisodeForViewerForCtx(ctx, episode);
  return { completed: true, wakeEpisodeId: next?._id };
};

export const failViewerPlaylistEpisodeForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    episodeId: Id<"personalPlaylistEpisodes">;
    owner: string;
  },
) => {
  const episode = await ctx.db.get(args.episodeId);
  const now = Date.now();
  if (
    !hasActiveEpisodeLease(episode, args.owner, now) ||
    (episode &&
      (await isViewerAccountDeletionActiveForCtx(
        ctx,
        episode.viewerTokenIdentifier,
      )))
  ) {
    return { failed: false };
  }

  // A pre-deploy worker can lose its speech endpoint during the switch.
  // Release that one live lease before the failure becomes a settled episode.
  if (
    !args.owner.startsWith(PLAYLIST_ARIA_LEASE_PREFIX) &&
    episode.stage === "rendering_audio"
  ) {
    await ctx.db.patch(args.episodeId, {
      status: "queued",
      stage: "queued",
      requestedTtsMetadata: ARTICLE_AUDIO_TTS_METADATA,
      completedSectionCount: 0,
      lastError: undefined,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
      updatedAt: now,
    });
    const next = await getNextQueuedEpisodeForViewerForCtx(ctx, episode);
    return { failed: false, wakeEpisodeId: next?._id };
  }

  await ctx.db.patch(args.episodeId, {
    status: "failed",
    stage: undefined,
    lastError: VIEWER_PLAYLIST_FAILURE_MESSAGE,
    leaseOwner: undefined,
    leaseExpiresAt: undefined,
    updatedAt: now,
  });

  const next = await getNextQueuedEpisodeForViewerForCtx(ctx, episode);
  return { failed: true, wakeEpisodeId: next?._id };
};

export const updateViewerPlaylistEpisodeProgressForCtx = async (
  ctx: PersonalPlaylistMutationCtx,
  args: {
    episodeId: Id<"personalPlaylistEpisodes">;
    owner: string;
    completedSectionCount: number;
    sectionCount: number;
    stage: PersonalPlaylistEpisodeDoc["stage"];
  },
) => {
  const episode = await ctx.db.get(args.episodeId);
  const now = Date.now();
  if (
    !hasActiveEpisodeLease(episode, args.owner, now) ||
    (episode &&
      (await isViewerAccountDeletionActiveForCtx(
        ctx,
        episode.viewerTokenIdentifier,
      )))
  ) {
    return { updated: false };
  }

  // A legacy pass can start again from track one on its existing lease.
  const legacyRestart =
    !args.owner.startsWith(PLAYLIST_ARIA_LEASE_PREFIX) &&
    episode.stage === "rendering_audio" &&
    args.stage === "rendering_audio" &&
    args.completedSectionCount === 1;
  if (
    !Number.isSafeInteger(args.sectionCount) ||
    args.sectionCount <= 0 ||
    (episode.sectionCount !== undefined &&
      args.sectionCount !== episode.sectionCount) ||
    !Number.isSafeInteger(args.completedSectionCount) ||
    (!legacyRestart &&
      args.completedSectionCount < (episode.completedSectionCount ?? 0)) ||
    args.completedSectionCount > args.sectionCount ||
    (args.stage !== "rendering_audio" && args.stage !== "packaging") ||
    (args.stage === "packaging" &&
      args.completedSectionCount !== args.sectionCount) ||
    (episode.stage === "packaging" && args.stage !== "packaging")
  ) {
    return { updated: false };
  }

  await ctx.db.patch(args.episodeId, {
    stage: args.stage,
    sectionCount: args.sectionCount,
    completedSectionCount: args.completedSectionCount,
    leaseExpiresAt: now + PERSONAL_PLAYLIST_LEASE_MS,
    updatedAt: now,
  });

  return { updated: true };
};
