import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Id } from "./_generated/dataModel";
import { type TtsMetadata } from "../lib/tts-profile";
import { buildArticleNarrationHash } from "../lib/section-narration";
import {
  addViewerPlaylistEpisodeBySlug,
  discardViewerPlaylistEpisodeStorageInternal,
  failViewerPlaylistEpisodeInternal,
  getFeedEpisodesByToken,
  getEpisodeForPersonalFeedServer,
  getViewerFeedState,
  listViewerPlaylistEpisodesForCtx as listViewerPlaylistEpisodesForCtxSignature,
  moveViewerPlaylistEpisodeForCtx as moveViewerPlaylistEpisodeForCtxSignature,
  removeViewerPlaylistEpisodeForCtx as removeViewerPlaylistEpisodeForCtxSignature,
  registerViewerPlaylistEpisodeStorageInternal,
  revokeViewerFeedToken,
  retryViewerPlaylistEpisode,
  rotateViewerFeedToken,
  upsertViewerPlaylistEpisodeForCtx as upsertViewerPlaylistEpisodeForCtxSignature,
} from "./personalPlaylist";
import {
  PERSONAL_PLAYLIST_LEASE_MS,
  completeViewerPlaylistEpisodeForCtx as completeViewerPlaylistEpisodeForCtxSignature,
  failViewerPlaylistEpisodeForCtx as failViewerPlaylistEpisodeForCtxSignature,
  getNextQueuedEpisodeForViewerForCtx as getNextQueuedEpisodeForViewerForCtxSignature,
  markViewerPlaylistEpisodeRunningForCtx as markViewerPlaylistEpisodeRunningForCtxSignature,
  retryViewerPlaylistEpisodeForCtx as retryViewerPlaylistEpisodeForCtxSignature,
  updateViewerPlaylistEpisodeProgressForCtx as updateViewerPlaylistEpisodeProgressForCtxSignature,
  type ViewerPersonalFeedState,
} from "./lib/personalPlaylistPersistence";
import { createPersonalFeedMediaReadAttestation } from "../lib/personal-feed-media-attestation";
import {
  invokeRegistered,
  validatorContractOf,
} from "./testing/registeredFunctions";

type FeedDoc = {
  _id: Id<"personalPodcastFeeds">;
  viewerTokenIdentifier: string;
  feedToken: string;
  revokedAt?: number;
  createdAt: number;
  updatedAt: number;
};

type EpisodeDoc = {
  _id: Id<"personalPlaylistEpisodes">;
  viewerTokenIdentifier: string;
  articleId: Id<"articles">;
  wikiPageId: string;
  slug: string;
  title: string;
  description?: string;
  imageUrl?: string;
  position: number;
  publishedAt: number;
  removedAt?: number;
  status: "queued" | "running" | "ready" | "failed";
  stage?: "queued" | "rendering_audio" | "packaging";
  sectionCount?: number;
  completedSectionCount?: number;
  storageId?: Id<"_storage">;
  durationSeconds?: number;
  byteLength?: number;
  narrationHash?: string;
  ttsCacheKey?: string;
  provider?: string;
  model?: string;
  voiceId?: string;
  promptVersion?: string;
  ttsNormVersion?: string;
  requestedTtsMetadata?: TtsMetadata;
  audioVariants?: unknown;
  lastError?: string;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  createdAt: number;
  updatedAt: number;
};

type AccountOwnedStorageDoc = {
  _id: Id<"accountOwnedStorage">;
  viewerTokenIdentifier: string;
  storageId: Id<"_storage">;
  kind: "personal_playlist_episode" | "article_audio_export";
  parentId: string;
  createdAt: number;
  updatedAt: number;
};

type ArticleDoc = {
  title?: string;
  summary?: string;
  _id: Id<"articles">;
  revisionId: string;
};

const requireViewerPersonalFeedState = (
  value: unknown,
): ViewerPersonalFeedState => {
  if (
    value === null ||
    typeof value !== "object" ||
    !("status" in value) ||
    !("feedToken" in value) ||
    !("updatedAt" in value)
  ) {
    throw new TypeError("Expected a personal feed state result.");
  }

  if (
    value.status === "active" &&
    typeof value.feedToken === "string" &&
    typeof value.updatedAt === "number"
  ) {
    return {
      status: value.status,
      feedToken: value.feedToken,
      updatedAt: value.updatedAt,
    };
  }
  if (
    value.status === "revoked" &&
    value.feedToken === null &&
    typeof value.updatedAt === "number"
  ) {
    return {
      status: value.status,
      feedToken: value.feedToken,
      updatedAt: value.updatedAt,
    };
  }
  if (
    value.status === "not_created" &&
    value.feedToken === null &&
    value.updatedAt === null
  ) {
    return {
      status: value.status,
      feedToken: value.feedToken,
      updatedAt: value.updatedAt,
    };
  }

  throw new TypeError("Received a malformed personal feed state result.");
};

const upsertViewerPlaylistEpisodeForTest = {
  _handler: upsertViewerPlaylistEpisodeForCtxSignature,
};
const listViewerPlaylistEpisodesForTest = {
  _handler: async (
    ctx: Parameters<typeof listViewerPlaylistEpisodesForCtxSignature>[0],
    args: { viewerTokenIdentifier: string },
  ) =>
    await listViewerPlaylistEpisodesForCtxSignature(
      ctx,
      args.viewerTokenIdentifier,
    ),
};
const moveViewerPlaylistEpisodeForTest = {
  _handler: moveViewerPlaylistEpisodeForCtxSignature,
};
const removeViewerPlaylistEpisodeForTest = {
  _handler: removeViewerPlaylistEpisodeForCtxSignature,
};
const retryViewerPlaylistEpisodeForTest = {
  _handler: retryViewerPlaylistEpisodeForCtxSignature,
};
const completeViewerPlaylistEpisodeForTest = {
  _handler: completeViewerPlaylistEpisodeForCtxSignature,
};
const failViewerPlaylistEpisodeForTest = {
  _handler: failViewerPlaylistEpisodeForCtxSignature,
};
const getNextQueuedEpisodeForViewerForTest = {
  _handler: getNextQueuedEpisodeForViewerForCtxSignature,
};
const markViewerPlaylistEpisodeRunningForTest = {
  _handler: markViewerPlaylistEpisodeRunningForCtxSignature,
};
const updateViewerPlaylistEpisodeProgressForTest = {
  _handler: updateViewerPlaylistEpisodeProgressForCtxSignature,
};

const upsertViewerPlaylistEpisodeForCtx = (
  ctx: unknown,
  args: Parameters<typeof upsertViewerPlaylistEpisodeForCtxSignature>[1],
): ReturnType<typeof upsertViewerPlaylistEpisodeForCtxSignature> =>
  invokeRegistered(upsertViewerPlaylistEpisodeForTest, ctx, args);

const listViewerPlaylistEpisodesForCtx = (
  ctx: unknown,
  viewerTokenIdentifier: string,
): ReturnType<typeof listViewerPlaylistEpisodesForCtxSignature> =>
  invokeRegistered(listViewerPlaylistEpisodesForTest, ctx, {
    viewerTokenIdentifier,
  });

const moveViewerPlaylistEpisodeForCtx = (
  ctx: unknown,
  args: Parameters<typeof moveViewerPlaylistEpisodeForCtxSignature>[1],
): ReturnType<typeof moveViewerPlaylistEpisodeForCtxSignature> => {
  return invokeRegistered(moveViewerPlaylistEpisodeForTest, ctx, args);
};

const removeViewerPlaylistEpisodeForCtx = (
  ctx: unknown,
  args: Parameters<typeof removeViewerPlaylistEpisodeForCtxSignature>[1],
): ReturnType<typeof removeViewerPlaylistEpisodeForCtxSignature> => {
  return invokeRegistered(removeViewerPlaylistEpisodeForTest, ctx, args);
};

const retryViewerPlaylistEpisodeForCtx = (
  ctx: unknown,
  args: Parameters<typeof retryViewerPlaylistEpisodeForCtxSignature>[1],
): ReturnType<typeof retryViewerPlaylistEpisodeForCtxSignature> => {
  return invokeRegistered(retryViewerPlaylistEpisodeForTest, ctx, args);
};

const completeViewerPlaylistEpisodeForCtx = (
  ctx: unknown,
  args: Parameters<typeof completeViewerPlaylistEpisodeForCtxSignature>[1],
): ReturnType<typeof completeViewerPlaylistEpisodeForCtxSignature> =>
  invokeRegistered(completeViewerPlaylistEpisodeForTest, ctx, args);

const failViewerPlaylistEpisodeForCtx = (
  ctx: unknown,
  args: Parameters<typeof failViewerPlaylistEpisodeForCtxSignature>[1],
): ReturnType<typeof failViewerPlaylistEpisodeForCtxSignature> =>
  invokeRegistered(failViewerPlaylistEpisodeForTest, ctx, args);

const getNextQueuedEpisodeForViewerForCtx = (
  ctx: unknown,
  args: Parameters<typeof getNextQueuedEpisodeForViewerForCtxSignature>[1],
): ReturnType<typeof getNextQueuedEpisodeForViewerForCtxSignature> =>
  invokeRegistered(getNextQueuedEpisodeForViewerForTest, ctx, args);

const markViewerPlaylistEpisodeRunningForCtx = (
  ctx: unknown,
  args: Parameters<typeof markViewerPlaylistEpisodeRunningForCtxSignature>[1],
): ReturnType<typeof markViewerPlaylistEpisodeRunningForCtxSignature> =>
  invokeRegistered(markViewerPlaylistEpisodeRunningForTest, ctx, args);

const updateViewerPlaylistEpisodeProgressForCtx = (
  ctx: unknown,
  args: Parameters<
    typeof updateViewerPlaylistEpisodeProgressForCtxSignature
  >[1],
): ReturnType<typeof updateViewerPlaylistEpisodeProgressForCtxSignature> =>
  invokeRegistered(updateViewerPlaylistEpisodeProgressForTest, ctx, args);

const buildEpisode = (
  overrides: Partial<EpisodeDoc> &
    Pick<EpisodeDoc, "_id" | "articleId" | "slug" | "title">,
): EpisodeDoc => ({
  viewerTokenIdentifier: "user-1",
  wikiPageId: `wiki-${overrides.slug}`,
  position: 0,
  publishedAt: Date.now(),
  status: "queued",
  createdAt: Date.now(),
  updatedAt: Date.now(),
  ...overrides,
});

const createCtx = (seed?: {
  articles?: ArticleDoc[];
  feeds?: FeedDoc[];
  episodes?: EpisodeDoc[];
  ownedStorage?: AccountOwnedStorageDoc[];
  storageContentTypes?: Record<string, string | undefined>;
  viewerTokenIdentifier?: string | null;
  deletingViewerTokenIdentifiers?: string[];
}) => {
  const articles = [...(seed?.articles ?? [])];
  let feeds = [...(seed?.feeds ?? [])];
  let episodes = [...(seed?.episodes ?? [])];
  let ownedStorage = [...(seed?.ownedStorage ?? [])];
  let idCounter = feeds.length + episodes.length + ownedStorage.length;
  const getStorageUrl = vi.fn(
    async (storageId: Id<"_storage">) =>
      `https://cdn.example.com/${storageId}.mp3`,
  );
  const deleteStorage = vi.fn(async (storageId: Id<"_storage">) => {
    void storageId;
  });

  const matchesFilters = (
    doc: Record<string, unknown>,
    filters: Array<[string, unknown]>,
  ) => filters.every(([field, value]) => doc[field] === value);

  const ctx = {
    auth: {
      getUserIdentity: async () =>
        seed?.viewerTokenIdentifier === null
          ? null
          : {
              tokenIdentifier: seed?.viewerTokenIdentifier ?? "user-1",
            },
    },
    db: {
      system: {
        get: async (_tableName: "_storage", storageId: Id<"_storage">) => ({
          _id: storageId,
          _creationTime: 1,
          sha256: "sha256",
          size: 1,
          contentType:
            seed?.storageContentTypes?.[String(storageId)] ??
            "application/vnd.curiogarden.account-audio",
        }),
      },
      query: (
        tableName:
          | "personalPodcastFeeds"
          | "personalPlaylistEpisodes"
          | "sectionAudio"
          | "articleAudioExports"
          | "accountDeletionRequests"
          | "accountOwnedStorage",
      ) => ({
        withIndex: (
          _indexName: string,
          apply: (builder: {
            eq: (field: string, value: unknown) => unknown;
          }) => unknown,
        ) => {
          const filters: Array<[string, unknown]> = [];
          const builder = {
            eq: (field: string, value: unknown) => {
              filters.push([field, value]);
              return builder;
            },
          };
          apply(builder);
          if (
            tableName === "sectionAudio" ||
            tableName === "articleAudioExports"
          ) {
            return { first: async () => null };
          }
          if (tableName === "accountDeletionRequests") {
            const viewerTokenIdentifier = filters.find(
              ([field]) => field === "viewerTokenIdentifier",
            )?.[1];
            const deleting =
              typeof viewerTokenIdentifier === "string" &&
              (seed?.deletingViewerTokenIdentifiers ?? []).includes(
                viewerTokenIdentifier,
              );
            return {
              first: async () =>
                deleting
                  ? { _id: "account-deletion-1", viewerTokenIdentifier }
                  : null,
              collect: async () =>
                deleting
                  ? [{ _id: "account-deletion-1", viewerTokenIdentifier }]
                  : [],
            };
          }
          const docs =
            tableName === "personalPodcastFeeds"
              ? feeds
              : tableName === "personalPlaylistEpisodes"
                ? episodes
                : tableName === "accountOwnedStorage"
                  ? ownedStorage
                  : null;
          if (docs === null) {
            throw new Error(`Unexpected table: ${tableName}`);
          }
          const filtered = docs.filter((doc) =>
            matchesFilters(doc as Record<string, unknown>, filters),
          );
          return {
            first: async () => filtered[0] ?? null,
            collect: async () => filtered,
          };
        },
      }),
      insert: async (
        tableName:
          | "personalPodcastFeeds"
          | "personalPlaylistEpisodes"
          | "accountOwnedStorage",
        value:
          | Omit<FeedDoc, "_id">
          | Omit<EpisodeDoc, "_id">
          | Omit<AccountOwnedStorageDoc, "_id">,
      ) => {
        idCounter += 1;
        const id = `${tableName}-${idCounter}` as never;
        if (tableName === "personalPodcastFeeds") {
          feeds.push({ _id: id, ...(value as Omit<FeedDoc, "_id">) });
        } else if (tableName === "personalPlaylistEpisodes") {
          episodes.push({ _id: id, ...(value as Omit<EpisodeDoc, "_id">) });
        } else if (tableName === "accountOwnedStorage") {
          ownedStorage.push({
            _id: id,
            ...(value as Omit<AccountOwnedStorageDoc, "_id">),
          });
        } else {
          throw new Error(`Unexpected table: ${tableName}`);
        }
        return id;
      },
      patch: async (id: string, value: Record<string, unknown>) => {
        feeds = feeds.map((doc) =>
          doc._id === id ? ({ ...doc, ...value } as FeedDoc) : doc,
        );
        episodes = episodes.map((doc) =>
          doc._id === id ? ({ ...doc, ...value } as EpisodeDoc) : doc,
        );
        ownedStorage = ownedStorage.map((doc) =>
          doc._id === id
            ? ({ ...doc, ...value } as AccountOwnedStorageDoc)
            : doc,
        );
      },
      delete: async (id: string) => {
        feeds = feeds.filter((doc) => doc._id !== id);
        episodes = episodes.filter((doc) => doc._id !== id);
        ownedStorage = ownedStorage.filter((doc) => doc._id !== id);
      },
      get: async (id: string) => {
        return (
          episodes.find((doc) => doc._id === id) ??
          feeds.find((doc) => doc._id === id) ??
          ownedStorage.find((doc) => doc._id === id) ??
          articles.find((doc) => doc._id === id) ??
          null
        );
      },
      normalizeId: (tableName: string, id: string) =>
        tableName === "personalPlaylistEpisodes" &&
        episodes.some((episode) => episode._id === id)
          ? (id as Id<"personalPlaylistEpisodes">)
          : null,
    },
    storage: {
      getUrl: getStorageUrl,
      delete: deleteStorage,
    },
  };

  return {
    ctx,
    getFeeds: () => feeds,
    getEpisodes: () => episodes,
    getOwnedStorage: () => ownedStorage,
    getStorageUrl,
    deleteStorage,
  };
};

describe("personal playlist data helpers", () => {
  const narrationHash = "article-narration-current";
  const requestedTtsMetadata = {
    provider: "edge" as const,
    model: "edge-tts",
    voiceId: "en-US-AriaNeural",
    promptVersion: "edge-default",
    ttsNormVersion: "ttsNorm:3",
    ttsCacheKey: "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
  } satisfies TtsMetadata;
  const historicalTtsMetadata = {
    provider: "openai" as const,
    model: "gpt-4o-mini-tts",
    voiceId: "cedar",
    promptVersion: "curio-warm-narrator-v2",
    ttsNormVersion: "ttsNorm:3",
    ttsCacheKey:
      "tts:openai:gpt-4o-mini-tts:cedar:curio-warm-narrator-v2:ttsNorm:3",
  } satisfies TtsMetadata;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-16T18:00:00Z"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("accepts the ignored legacy baseUrl on public add and retry calls", () => {
    const legacyBaseUrlValidator = {
      fieldType: { type: "string" },
      optional: true,
    };
    const exportArgs = (registeredFunction: unknown) =>
      validatorContractOf(registeredFunction).exportArgs();
    const addArgs = JSON.parse(exportArgs(addViewerPlaylistEpisodeBySlug)) as {
      value: Record<string, unknown>;
    };
    const retryArgs = JSON.parse(exportArgs(retryViewerPlaylistEpisode)) as {
      value: Record<string, unknown>;
    };

    expect(addArgs.value.baseUrl).toEqual(legacyBaseUrlValidator);
    expect(retryArgs.value.baseUrl).toEqual(legacyBaseUrlValidator);
  });

  it("checks the durable deletion barrier before fetching an article", async () => {
    const runAction = vi.fn(async () => {
      throw new Error("Article fetch should not run");
    });
    const runQuery = vi
      .fn()
      .mockRejectedValue(new Error("ACCOUNT_DELETION_IN_PROGRESS"));

    await expect(
      invokeRegistered(
        addViewerPlaylistEpisodeBySlug,
        {
          auth: {
            getUserIdentity: vi.fn().mockResolvedValue({
              tokenIdentifier: "user-1",
            }),
          },
          runQuery,
          runAction,
        },
        { slug: "mars" },
      ),
    ).rejects.toThrow("ACCOUNT_DELETION_IN_PROGRESS");

    expect(runQuery).toHaveBeenCalledWith(expect.anything(), {
      viewerTokenIdentifier: "user-1",
    });
    expect(runAction).not.toHaveBeenCalled();
  });

  it("creates a feed token and queued episode on first add", async () => {
    const { ctx, getFeeds, getEpisodes } = createCtx();

    const result = await upsertViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-1",
      slug: "mars",
      title: "Mars",
      description: "Planet article",
      imageUrl: "https://images.example.com/mars.jpg",
      sectionCount: 4,
      narrationHash,
    });

    expect(result.added).toBe(true);
    expect(result.shouldSchedule).toBe(true);
    expect(result.status).toBe("queued");
    expect(getFeeds()).toHaveLength(1);
    expect(getFeeds()[0].feedToken).toHaveLength(64);
    expect(getEpisodes()).toEqual([
      expect.objectContaining({
        viewerTokenIdentifier: "user-1",
        slug: "mars",
        title: "Mars",
        position: 0,
        publishedAt: Date.now(),
        status: "queued",
        requestedTtsMetadata,
      }),
    ]);
  });

  it("rejects a late internal playlist upsert after deletion starts", async () => {
    const { ctx, getEpisodes, getFeeds } = createCtx({
      deletingViewerTokenIdentifiers: ["user-1"],
    });

    await expect(
      upsertViewerPlaylistEpisodeForCtx(ctx, {
        viewerTokenIdentifier: "user-1",
        articleId: "article-1" as Id<"articles">,
        wikiPageId: "wiki-1",
        slug: "mars",
        title: "Mars",
        sectionCount: 4,
        narrationHash,
      }),
    ).rejects.toThrow("ACCOUNT_DELETION_IN_PROGRESS");
    expect(getEpisodes()).toEqual([]);
    expect(getFeeds()).toEqual([]);
  });

  it("rotates the signed-in viewer's feed token and invalidates the old URL", async () => {
    const oldFeedToken = "a".repeat(64);
    const otherFeedToken = "c".repeat(64);
    const { ctx, getFeeds } = createCtx({
      feeds: [
        {
          _id: "personalPodcastFeeds-1" as Id<"personalPodcastFeeds">,
          viewerTokenIdentifier: "user-1",
          feedToken: oldFeedToken,
          createdAt: Date.now() - 1_000,
          updatedAt: Date.now() - 1_000,
        },
        {
          _id: "personalPodcastFeeds-2" as Id<"personalPodcastFeeds">,
          viewerTokenIdentifier: "user-2",
          feedToken: otherFeedToken,
          createdAt: Date.now() - 1_000,
          updatedAt: Date.now() - 1_000,
        },
      ],
    });

    const rotated = requireViewerPersonalFeedState(
      await invokeRegistered(rotateViewerFeedToken, ctx, {}),
    );
    const activeState = requireViewerPersonalFeedState(
      await invokeRegistered(getViewerFeedState, ctx, {}),
    );
    const oldPublicFeed = await invokeRegistered(getFeedEpisodesByToken, ctx, {
      feedToken: oldFeedToken,
    });
    const newPublicFeed = await invokeRegistered(getFeedEpisodesByToken, ctx, {
      feedToken: rotated.feedToken ?? "",
    });

    expect(rotated).toMatchObject({ status: "active" });
    expect(rotated.feedToken).toMatch(/^[a-f0-9]{64}$/);
    expect(rotated.feedToken).not.toBe(oldFeedToken);
    expect(activeState).toEqual(rotated);
    expect(oldPublicFeed).toBeNull();
    expect(newPublicFeed).not.toBeNull();
    expect(
      getFeeds().find(
        ({ viewerTokenIdentifier }) => viewerTokenIdentifier === "user-2",
      )?.feedToken,
    ).toBe(otherFeedToken);
  });

  it("rejects unauthenticated feed lifecycle mutations", async () => {
    const { ctx } = createCtx({ viewerTokenIdentifier: null });

    await expect(
      invokeRegistered(rotateViewerFeedToken, ctx, {}),
    ).rejects.toThrow("Unauthorized");
    await expect(
      invokeRegistered(revokeViewerFeedToken, ctx, {}),
    ).rejects.toThrow("Unauthorized");
  });

  it("revokes feed access idempotently without deleting the playlist and allows reactivation", async () => {
    const originalFeedToken = "b".repeat(64);
    const episode = buildEpisode({
      _id: "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">,
      articleId: "article-1" as Id<"articles">,
      slug: "mars",
      title: "Mars",
      status: "ready",
      storageId: "storage-1" as Id<"_storage">,
    });
    const { ctx, getEpisodes, getFeeds } = createCtx({
      feeds: [
        {
          _id: "personalPodcastFeeds-1" as Id<"personalPodcastFeeds">,
          viewerTokenIdentifier: "user-1",
          feedToken: originalFeedToken,
          createdAt: Date.now() - 1_000,
          updatedAt: Date.now() - 1_000,
        },
      ],
      episodes: [episode],
    });

    const revoked = requireViewerPersonalFeedState(
      await invokeRegistered(revokeViewerFeedToken, ctx, {}),
    );
    const repeated = requireViewerPersonalFeedState(
      await invokeRegistered(revokeViewerFeedToken, ctx, {}),
    );
    const viewerState = requireViewerPersonalFeedState(
      await invokeRegistered(getViewerFeedState, ctx, {}),
    );
    const publicFeed = await invokeRegistered(getFeedEpisodesByToken, ctx, {
      feedToken: originalFeedToken,
    });

    expect(revoked).toEqual({
      status: "revoked",
      feedToken: null,
      updatedAt: Date.now(),
    });
    expect(repeated).toEqual(revoked);
    expect(viewerState).toEqual(revoked);
    expect(publicFeed).toBeNull();
    expect(getEpisodes()).toEqual([episode]);
    expect(getFeeds()[0]).toMatchObject({
      revokedAt: Date.now(),
    });
    const tombstoneToken = getFeeds()[0].feedToken;
    expect(tombstoneToken).toMatch(/^[a-f0-9]{64}$/);
    expect(tombstoneToken).not.toBe(originalFeedToken);

    const addedWhileRevoked = await upsertViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      articleId: "article-2" as Id<"articles">,
      wikiPageId: "wiki-2",
      slug: "venus",
      title: "Venus",
      sectionCount: 2,
      narrationHash: "venus-narration",
    });
    const stillRevoked = requireViewerPersonalFeedState(
      await invokeRegistered(getViewerFeedState, ctx, {}),
    );

    expect(addedWhileRevoked).not.toHaveProperty("feedToken");
    expect(stillRevoked.status).toBe("revoked");
    expect(getFeeds()[0].feedToken).toBe(tombstoneToken);

    vi.advanceTimersByTime(1_000);
    const reactivated = requireViewerPersonalFeedState(
      await invokeRegistered(rotateViewerFeedToken, ctx, {}),
    );

    expect(reactivated.status).toBe("active");
    expect(reactivated.feedToken).toMatch(/^[a-f0-9]{64}$/);
    expect(reactivated.feedToken).not.toBe(originalFeedToken);
    expect(getFeeds()[0].revokedAt).toBeUndefined();
    expect(getEpisodes().map(({ title }) => title)).toEqual(["Mars", "Venus"]);
  });

  it("returns only the RSS fields for ready episodes without creating storage URLs", async () => {
    const feedToken = "d".repeat(64);
    const readyEpisode = buildEpisode({
      _id: "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">,
      articleId: "article-1" as Id<"articles">,
      slug: "mars",
      title: "Mars",
      description: "The red planet.",
      imageUrl: "https://images.example.com/mars.jpg",
      status: "ready",
      storageId: "storage-1" as Id<"_storage">,
      durationSeconds: 120,
      byteLength: 12_345,
      ttsCacheKey: "private-cache-key",
      lastError: "internal worker detail",
      leaseOwner: "worker-secret",
      updatedAt: 2_000,
      publishedAt: 1_500,
    });
    const failedEpisode = buildEpisode({
      _id: "personalPlaylistEpisodes-2" as Id<"personalPlaylistEpisodes">,
      articleId: "article-2" as Id<"articles">,
      slug: "venus",
      title: "Venus",
      status: "failed",
      lastError: "private failure",
    });
    const { ctx, getStorageUrl } = createCtx({
      articles: [
        {
          _id: "article-1" as Id<"articles">,
          revisionId: "revision-42",
        },
      ],
      feeds: [
        {
          _id: "personalPodcastFeeds-1" as Id<"personalPodcastFeeds">,
          viewerTokenIdentifier: "user-1",
          feedToken,
          createdAt: 1_000,
          updatedAt: 2_500,
        },
      ],
      episodes: [readyEpisode, failedEpisode],
    });

    const payload = await invokeRegistered(getFeedEpisodesByToken, ctx, {
      feedToken,
    });

    expect(payload).toEqual({
      feed: { updatedAt: 2_500 },
      episodes: [
        {
          _id: readyEpisode._id,
          wikiPageId: readyEpisode.wikiPageId,
          slug: "mars",
          title: "Mars",
          description: "The red planet.",
          imageUrl: "https://images.example.com/mars.jpg",
          publishedAt: 1_500,
          updatedAt: 2_000,
          durationSeconds: 120,
          byteLength: 12_345,
          sourceRevisionId: "revision-42",
        },
      ],
    });
    expect(getStorageUrl).not.toHaveBeenCalled();
  });

  it("invalidates an otherwise active private feed as soon as deletion starts", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "personal-media-server-secret");
    const feedToken = "f".repeat(64);
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, getStorageUrl } = createCtx({
      deletingViewerTokenIdentifiers: ["user-1"],
      feeds: [
        {
          _id: "personalPodcastFeeds-1" as Id<"personalPodcastFeeds">,
          viewerTokenIdentifier: "user-1",
          feedToken,
          createdAt: 1_000,
          updatedAt: 2_000,
        },
      ],
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "ready",
          storageId: "storage-1" as Id<"_storage">,
        }),
      ],
    });

    await expect(
      invokeRegistered(getFeedEpisodesByToken, ctx, { feedToken }),
    ).resolves.toBeNull();

    const identity = { feedToken, episodeId };
    const attestation = await createPersonalFeedMediaReadAttestation(identity);
    await expect(
      invokeRegistered(getEpisodeForPersonalFeedServer, ctx, {
        ...identity,
        attestation,
      }),
    ).resolves.toBeNull();
    expect(getStorageUrl).not.toHaveBeenCalled();
  });

  it("resolves one ready episode's media only for a server-attested request", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "personal-media-server-secret");
    const feedToken = "e".repeat(64);
    const episode = buildEpisode({
      _id: "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">,
      articleId: "article-1" as Id<"articles">,
      slug: "mars",
      title: "Mars",
      byteLength: 123,
      status: "ready",
      storageId: "storage-1" as Id<"_storage">,
    });
    const { ctx, getStorageUrl } = createCtx({
      feeds: [
        {
          _id: "personalPodcastFeeds-1" as Id<"personalPodcastFeeds">,
          viewerTokenIdentifier: "user-1",
          feedToken,
          createdAt: 1_000,
          updatedAt: 2_000,
        },
      ],
      episodes: [episode],
    });
    const identity = { feedToken, episodeId: episode._id };
    const attestation = await createPersonalFeedMediaReadAttestation(identity);

    const resolved = await invokeRegistered(
      getEpisodeForPersonalFeedServer,
      ctx,
      {
        ...identity,
        attestation,
      },
    );

    expect(resolved).toEqual({
      title: "Mars",
      byteLength: 123,
      audioUrl: "https://cdn.example.com/storage-1.mp3",
    });
    expect(getStorageUrl).toHaveBeenCalledTimes(1);

    await expect(
      invokeRegistered(getEpisodeForPersonalFeedServer, ctx, {
        feedToken,
        episodeId: "personalPlaylistEpisodes-2",
        attestation,
      }),
    ).rejects.toThrow("valid server attestation");
    expect(getStorageUrl).toHaveBeenCalledTimes(1);
  });

  it("does not create duplicate active episodes for the same article", async () => {
    const { ctx, getEpisodes } = createCtx();
    const args = {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-1",
      slug: "mars",
      title: "Mars",
      description: "Planet article",
      imageUrl: "https://images.example.com/mars.jpg",
      sectionCount: 4,
      narrationHash,
    };

    const first = await upsertViewerPlaylistEpisodeForCtx(ctx, args);
    const second = await upsertViewerPlaylistEpisodeForCtx(ctx, args);

    expect(first.added).toBe(true);
    expect(second.added).toBe(false);
    expect(getEpisodes()).toHaveLength(1);
  });

  it("does not backfill an unchanged ready episode after the active profile changes", async () => {
    const episodeId =
      "personalPlaylistEpisodes-ready" as Id<"personalPlaylistEpisodes">;
    const { ctx, getEpisodes } = createCtx({
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "ready",
          narrationHash,
          requestedTtsMetadata: historicalTtsMetadata,
          storageId: "storage-ready" as Id<"_storage">,
        }),
      ],
    });

    const result = await upsertViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-mars",
      slug: "mars",
      title: "Mars",
      sectionCount: 4,
      narrationHash,
    });

    expect(result).toMatchObject({
      status: "ready",
      shouldSchedule: false,
    });
    expect(getEpisodes()[0]).toMatchObject({
      storageId: "storage-ready",
      requestedTtsMetadata: historicalTtsMetadata,
    });
  });

  it("requeues an active episode when its article narration changes", async () => {
    const { ctx, getEpisodes } = createCtx();
    const args = {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-1",
      slug: "mars",
      title: "Mars",
      sectionCount: 4,
      narrationHash: "narration-v1",
      requestedTtsMetadata,
    };
    await upsertViewerPlaylistEpisodeForCtx(ctx, args);

    const refreshed = await upsertViewerPlaylistEpisodeForCtx(ctx, {
      ...args,
      narrationHash: "narration-v2",
    });

    expect(refreshed).toMatchObject({
      added: false,
      shouldSchedule: true,
      status: "queued",
    });
    expect(getEpisodes()[0]).toMatchObject({
      narrationHash: "narration-v2",
      status: "queued",
      completedSectionCount: 0,
      requestedTtsMetadata,
    });
  });

  it("deletes audio that becomes unreferenced when narration changes", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, deleteStorage } = createCtx({
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "ready",
          narrationHash: "narration-v1",
          storageId: "primary-old" as Id<"_storage">,
          audioVariants: [
            {
              storageId: "primary-old",
              ttsCacheKey: "voice-a",
              provider: "openai",
              model: "gpt-4o-mini-tts",
              voiceId: "sage",
              promptVersion: "v1",
              ttsNormVersion: "v1",
              createdAt: 1,
            },
            {
              storageId: "alternate-old",
              ttsCacheKey: "voice-b",
              provider: "openai",
              model: "gpt-4o-mini-tts",
              voiceId: "cedar",
              promptVersion: "v1",
              ttsNormVersion: "v1",
              createdAt: 1,
            },
          ],
        }),
      ],
    });

    await upsertViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-mars",
      slug: "mars",
      title: "Mars",
      sectionCount: 4,
      narrationHash: "narration-v2",
    });

    expect(deleteStorage.mock.calls.map(([id]) => id).sort()).toEqual([
      "alternate-old",
      "primary-old",
    ]);
  });

  it("soft-removes and later restores the same episode record in queued state", async () => {
    const { ctx, getEpisodes } = createCtx();
    const args = {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-1",
      slug: "mars",
      title: "Mars",
      description: "Planet article",
      imageUrl: "https://images.example.com/mars.jpg",
      sectionCount: 4,
      narrationHash,
    };

    const first = await upsertViewerPlaylistEpisodeForCtx(ctx, args);
    await removeViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      episodeId: first.episodeId,
    });

    let visible = await listViewerPlaylistEpisodesForCtx(ctx, "user-1");
    expect(visible).toEqual([]);

    const restored = await upsertViewerPlaylistEpisodeForCtx(ctx, args);
    visible = await listViewerPlaylistEpisodesForCtx(ctx, "user-1");

    expect(restored.episodeId).toBe(first.episodeId);
    expect(restored.status).toBe("queued");
    expect(restored.shouldSchedule).toBe(true);
    expect(getEpisodes()).toHaveLength(1);
    expect(visible).toHaveLength(1);
    expect(visible[0]._id).toBe(first.episodeId);
    expect(visible[0].status).toBe("queued");
    expect(visible[0]).not.toHaveProperty("requestedTtsMetadata");
  });

  it("pins a restored episode to Aria even if a previous add used a legacy voice", async () => {
    const { ctx, getEpisodes } = createCtx();
    const args = {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-1",
      slug: "mars",
      title: "Mars",
      sectionCount: 4,
      narrationHash,
    };
    const first = await upsertViewerPlaylistEpisodeForCtx(ctx, args);
    await ctx.db.patch(first.episodeId, {
      requestedTtsMetadata: historicalTtsMetadata,
    });
    await removeViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      episodeId: first.episodeId,
    });
    await upsertViewerPlaylistEpisodeForCtx(ctx, args);

    expect(getEpisodes()[0].requestedTtsMetadata).toEqual(requestedTtsMetadata);
  });

  it("rewrites queue position and synthetic publishedAt when moved", async () => {
    const { ctx, getEpisodes } = createCtx();

    await upsertViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      articleId: "article-1" as Id<"articles">,
      wikiPageId: "wiki-1",
      slug: "mars",
      title: "Mars",
      sectionCount: 3,
      narrationHash: "mars-narration",
    });
    vi.advanceTimersByTime(1_000);
    const second = await upsertViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      articleId: "article-2" as Id<"articles">,
      wikiPageId: "wiki-2",
      slug: "venus",
      title: "Venus",
      sectionCount: 5,
      narrationHash: "venus-narration",
    });

    await moveViewerPlaylistEpisodeForCtx(ctx, {
      viewerTokenIdentifier: "user-1",
      episodeId: second.episodeId,
      direction: "up",
    });

    const ordered = [...getEpisodes()].sort(
      (left, right) => left.position - right.position,
    );
    expect(ordered.map((episode) => episode.slug)).toEqual(["venus", "mars"]);
    expect(ordered[0].publishedAt).toBeGreaterThan(ordered[1].publishedAt);
  });

  it("keeps viewer queries scoped to the current account", async () => {
    const { ctx, getStorageUrl } = createCtx({
      feeds: [
        {
          _id: "personalPodcastFeeds-1" as Id<"personalPodcastFeeds">,
          viewerTokenIdentifier: "user-1",
          feedToken: "feed-1",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      episodes: [
        {
          _id: "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">,
          viewerTokenIdentifier: "user-1",
          articleId: "article-1" as Id<"articles">,
          wikiPageId: "wiki-1",
          slug: "mars",
          title: "Mars",
          position: 0,
          publishedAt: 10,
          status: "failed",
          stage: "rendering_audio",
          sectionCount: 4,
          completedSectionCount: 2,
          storageId: "storage-1" as Id<"_storage">,
          narrationHash: "private-narration-hash",
          requestedTtsMetadata,
          audioVariants: [{ storageId: "variant-secret" }],
          lastError: "private worker stack trace",
          leaseOwner: "worker-secret",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          _id: "personalPlaylistEpisodes-2" as Id<"personalPlaylistEpisodes">,
          viewerTokenIdentifier: "user-2",
          articleId: "article-2" as Id<"articles">,
          wikiPageId: "wiki-2",
          slug: "venus",
          title: "Venus",
          position: 0,
          publishedAt: 20,
          status: "ready",
          storageId: "storage-2" as Id<"_storage">,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    });

    const visible = await listViewerPlaylistEpisodesForCtx(ctx, "user-1");

    expect(visible).toHaveLength(1);
    expect(visible[0]).toEqual({
      _id: "personalPlaylistEpisodes-1",
      slug: "mars",
      title: "Mars",
      position: 0,
      publishedAt: 10,
      status: "failed",
      stage: "rendering_audio",
      sectionCount: 4,
      completedSectionCount: 2,
      lastError: "Episode generation failed. Retry when ready.",
    });
    expect(getStorageUrl).not.toHaveBeenCalled();
  });

  it("honors another worker's lease and hands work back to the earlier episode after expiry", async () => {
    const headId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const targetId =
      "personalPlaylistEpisodes-2" as Id<"personalPlaylistEpisodes">;
    const { ctx, getEpisodes } = createCtx({
      articles: [
        {
          _id: "article-1" as Id<"articles">,
          title: "Mars",
          revisionId: "1",
          summary: "Mars is a planet.",
        },
      ],
      episodes: [
        buildEpisode({
          _id: headId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          leaseOwner: "worker-a",
          leaseExpiresAt: Date.now() + 30_000,
        }),
        buildEpisode({
          _id: targetId,
          articleId: "article-2" as Id<"articles">,
          slug: "venus",
          title: "Venus",
          position: 1,
        }),
      ],
    });

    await expect(
      markViewerPlaylistEpisodeRunningForCtx(ctx, {
        episodeId: targetId,
        owner: "aria:worker-b",
      }),
    ).resolves.toEqual({ claimed: false, viewerTokenIdentifier: null });

    vi.advanceTimersByTime(30_001);
    await expect(
      markViewerPlaylistEpisodeRunningForCtx(ctx, {
        episodeId: targetId,
        owner: "aria:worker-b",
      }),
    ).resolves.toMatchObject({ claimed: false, wakeEpisodeId: headId });
    await expect(
      markViewerPlaylistEpisodeRunningForCtx(ctx, {
        episodeId: headId,
        owner: "aria:worker-b",
      }),
    ).resolves.toMatchObject({
      claimed: true,
      viewerTokenIdentifier: "user-1",
    });

    expect(
      getEpisodes().find((episode) => episode._id === headId),
    ).toMatchObject({
      status: "running",
      stage: "rendering_audio",
      leaseOwner: "aria:worker-b",
      leaseExpiresAt: Date.now() + 8 * 60 * 1_000,
    });
  });

  it("blocks playlist workers and deletes a late upload after deletion starts", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, deleteStorage, getEpisodes } = createCtx({
      deletingViewerTokenIdentifiers: ["user-1"],
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          stage: "packaging",
          leaseOwner: "worker-a",
          leaseExpiresAt: Date.now() + 60_000,
        }),
      ],
    });

    await expect(
      markViewerPlaylistEpisodeRunningForCtx(ctx, {
        episodeId,
        owner: "worker-b",
      }),
    ).resolves.toEqual({ claimed: false, viewerTokenIdentifier: null });
    await expect(
      completeViewerPlaylistEpisodeForCtx(ctx, {
        episodeId,
        owner: "worker-a",
        storageId: "late-upload" as Id<"_storage">,
        viewerTokenIdentifier: "user-1",
        durationSeconds: 120,
        byteLength: 12_000,
        ttsCacheKey: "voice-a",
        provider: "openai",
        model: "gpt-4o-mini-tts",
        voiceId: "sage",
        promptVersion: "v1",
        ttsNormVersion: "v1",
        narrationHash,
      }),
    ).resolves.toEqual({ completed: false });

    expect(deleteStorage).toHaveBeenCalledWith("late-upload");
    expect(getEpisodes()[0]).toMatchObject({ status: "running" });
    expect(getEpisodes()[0]).not.toHaveProperty("storageId");
  });

  it("rejects duplicate completion after deletion starts and leaves the published blob to account erasure", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const storageId = "ready-storage" as Id<"_storage">;
    const { ctx, deleteStorage, getOwnedStorage } = createCtx({
      deletingViewerTokenIdentifiers: ["user-1"],
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "ready",
          storageId,
        }),
      ],
      ownedStorage: [
        {
          _id: "accountOwnedStorage-1" as Id<"accountOwnedStorage">,
          viewerTokenIdentifier: "user-1",
          storageId,
          kind: "personal_playlist_episode",
          parentId: String(episodeId),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
    });

    await expect(
      completeViewerPlaylistEpisodeForCtx(ctx, {
        episodeId,
        owner: "worker-a",
        storageId,
        durationSeconds: 120,
        byteLength: 12_000,
        ttsCacheKey: "voice-a",
        provider: "openai",
        model: "gpt-4o-mini-tts",
        voiceId: "sage",
        promptVersion: "v1",
        ttsNormVersion: "v1",
        narrationHash,
        viewerTokenIdentifier: "user-1",
      }),
    ).resolves.toEqual({ completed: false });

    expect(deleteStorage).not.toHaveBeenCalled();
    expect(getOwnedStorage()).toHaveLength(1);
  });

  it("binds combined-upload registration to the current unexpired lease", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, deleteStorage, getOwnedStorage } = createCtx({
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          leaseOwner: "worker-current",
          leaseExpiresAt: Date.now() + 60_000,
        }),
      ],
    });

    await expect(
      invokeRegistered(registerViewerPlaylistEpisodeStorageInternal, ctx, {
        episodeId,
        viewerTokenIdentifier: "user-1",
        owner: "worker-stale",
        storageId: "stale-upload" as Id<"_storage">,
      }),
    ).resolves.toEqual({ registered: false });
    expect(deleteStorage).toHaveBeenCalledWith("stale-upload");
    expect(getOwnedStorage()).toEqual([]);

    await expect(
      invokeRegistered(registerViewerPlaylistEpisodeStorageInternal, ctx, {
        episodeId,
        viewerTokenIdentifier: "user-1",
        owner: "worker-current",
        storageId: "current-upload" as Id<"_storage">,
      }),
    ).resolves.toEqual({ registered: true });
    expect(getOwnedStorage()).toEqual([
      expect.objectContaining({
        viewerTokenIdentifier: "user-1",
        storageId: "current-upload",
        parentId: String(episodeId),
      }),
    ]);

    vi.advanceTimersByTime(60_001);
    await expect(
      invokeRegistered(registerViewerPlaylistEpisodeStorageInternal, ctx, {
        episodeId,
        viewerTokenIdentifier: "user-1",
        owner: "worker-current",
        storageId: "expired-upload" as Id<"_storage">,
      }),
    ).resolves.toEqual({ registered: false });
    expect(deleteStorage).toHaveBeenCalledWith("expired-upload");
  });

  it("rejects an account-owned upload without the exact storage marker", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, deleteStorage, getOwnedStorage } = createCtx({
      storageContentTypes: { "unmarked-upload": "audio/mpeg" },
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          leaseOwner: "worker-current",
          leaseExpiresAt: Date.now() + 60_000,
        }),
      ],
    });

    await expect(
      invokeRegistered(registerViewerPlaylistEpisodeStorageInternal, ctx, {
        episodeId,
        viewerTokenIdentifier: "user-1",
        owner: "worker-current",
        storageId: "unmarked-upload" as Id<"_storage">,
      }),
    ).resolves.toEqual({ registered: false });

    expect(deleteStorage).toHaveBeenCalledWith("unmarked-upload");
    expect(getOwnedStorage()).toEqual([]);
  });

  it("discards unattached audio without deleting the episode's published blob", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const currentStorageId = "current-storage" as Id<"_storage">;
    const { ctx, deleteStorage } = createCtx({
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "ready",
          storageId: currentStorageId,
        }),
      ],
    });

    await expect(
      invokeRegistered(discardViewerPlaylistEpisodeStorageInternal, ctx, {
        episodeId,
        viewerTokenIdentifier: "user-1",
        storageId: currentStorageId,
      }),
    ).resolves.toEqual({ discarded: false, referenced: true });
    expect(deleteStorage).not.toHaveBeenCalled();

    await expect(
      invokeRegistered(discardViewerPlaylistEpisodeStorageInternal, ctx, {
        episodeId,
        viewerTokenIdentifier: "user-1",
        storageId: "unattached-storage" as Id<"_storage">,
      }),
    ).resolves.toEqual({ discarded: true, referenced: false });
    expect(deleteStorage).toHaveBeenCalledWith("unattached-storage");
  });

  it("reclaims an expired running episode and rejects the stale owner", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, getEpisodes } = createCtx({
      articles: [
        {
          _id: "article-1" as Id<"articles">,
          title: "Mars",
          revisionId: "1",
          summary: "Mars is a planet.",
        },
      ],
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          stage: "rendering_audio",
          leaseOwner: "worker-a",
          leaseExpiresAt: Date.now() + 30_000,
        }),
      ],
    });

    await expect(
      markViewerPlaylistEpisodeRunningForCtx(ctx, {
        episodeId,
        owner: "aria:worker-b",
      }),
    ).resolves.toEqual({ claimed: false, viewerTokenIdentifier: null });

    vi.advanceTimersByTime(30_001);
    await expect(
      markViewerPlaylistEpisodeRunningForCtx(ctx, {
        episodeId,
        owner: "aria:worker-b",
      }),
    ).resolves.toMatchObject({
      claimed: true,
      viewerTokenIdentifier: "user-1",
    });
    await expect(
      updateViewerPlaylistEpisodeProgressForCtx(ctx, {
        episodeId,
        owner: "worker-a",
        completedSectionCount: 1,
        sectionCount: 1,
        stage: "packaging",
      }),
    ).resolves.toEqual({ updated: false });
    await expect(
      failViewerPlaylistEpisodeForCtx(ctx, {
        episodeId,
        owner: "worker-a",
      }),
    ).resolves.toEqual({ failed: false });
    await expect(
      completeViewerPlaylistEpisodeForCtx(ctx, {
        episodeId,
        owner: "worker-a",
        storageId: "storage-1" as Id<"_storage">,
        durationSeconds: 120,
        byteLength: 12_000,
        ttsCacheKey: "tts-key",
        provider: "edge",
        model: "edge-tts",
        voiceId: "voice-1",
        promptVersion: "prompt-1",
        ttsNormVersion: "norm-1",
        narrationHash,
      }),
    ).resolves.toEqual({ completed: false });

    await expect(
      updateViewerPlaylistEpisodeProgressForCtx(ctx, {
        episodeId,
        owner: "aria:worker-b",
        completedSectionCount: 1,
        sectionCount: 1,
        stage: "packaging",
      }),
    ).resolves.toEqual({ updated: true });
    expect(getEpisodes()[0]).toMatchObject({
      status: "running",
      leaseOwner: "aria:worker-b",
      leaseExpiresAt: Date.now() + PERSONAL_PLAYLIST_LEASE_MS,
    });
  });

  it("requires lease ownership for progress and failure, then permits retry", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, getEpisodes } = createCtx({
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          stage: "rendering_audio",
          sectionCount: 4,
          completedSectionCount: 1,
          leaseOwner: "worker-a",
          leaseExpiresAt: Date.now() + 60_000,
        }),
      ],
    });

    await expect(
      updateViewerPlaylistEpisodeProgressForCtx(ctx, {
        episodeId,
        owner: "worker-b",
        completedSectionCount: 2,
        sectionCount: 4,
        stage: "packaging",
      }),
    ).resolves.toEqual({ updated: false });
    await expect(
      updateViewerPlaylistEpisodeProgressForCtx(ctx, {
        episodeId,
        owner: "worker-a",
        completedSectionCount: 4,
        sectionCount: 4,
        stage: "packaging",
      }),
    ).resolves.toEqual({ updated: true });
    await expect(
      failViewerPlaylistEpisodeForCtx(ctx, {
        episodeId,
        owner: "worker-b",
      }),
    ).resolves.toEqual({ failed: false });
    await expect(
      invokeRegistered(failViewerPlaylistEpisodeInternal, ctx, {
        episodeId,
        owner: "worker-a",
        lastError: "[CONVEX] GET https://example.test/storage?token=secret",
      }),
    ).resolves.toEqual({ failed: true });

    expect(getEpisodes()[0]).toMatchObject({
      status: "failed",
      completedSectionCount: 4,
      lastError: "Episode generation failed. Retry when ready.",
      leaseOwner: undefined,
    });
    await expect(
      retryViewerPlaylistEpisodeForCtx(ctx, {
        viewerTokenIdentifier: "user-2",
        episodeId,
      }),
    ).resolves.toEqual({ queued: false });
    await expect(
      retryViewerPlaylistEpisodeForCtx(ctx, {
        viewerTokenIdentifier: "user-1",
        episodeId,
      }),
    ).resolves.toEqual({ queued: true });
    expect(getEpisodes()[0]).toMatchObject({
      status: "queued",
      stage: "queued",
      completedSectionCount: 0,
      lastError: undefined,
      requestedTtsMetadata,
    });
  });

  const source = {
    _id: "article-1" as Id<"articles">,
    title: "Mars",
    revisionId: "1",
    summary: "Mars is a planet.",
  };

  it("completes only for the lease owner and records the generated audio variant", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, getEpisodes } = createCtx({
      articles: [source],
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          stage: "packaging",
          sectionCount: 1,
          completedSectionCount: 1,

          leaseOwner: "worker-a",
          leaseExpiresAt: Date.now() + 60_000,
        }),
      ],
    });
    const completion = {
      episodeId,
      storageId: "storage-1" as Id<"_storage">,
      durationSeconds: 120,
      byteLength: 1,
      viewerTokenIdentifier: "user-1",
      ...requestedTtsMetadata,
      narrationHash: buildArticleNarrationHash(source),
    };

    await expect(
      completeViewerPlaylistEpisodeForCtx(ctx, {
        ...completion,
        owner: "worker-b",
      }),
    ).resolves.toEqual({ completed: false });
    await expect(
      completeViewerPlaylistEpisodeForCtx(ctx, {
        ...completion,
        owner: "worker-a",
      }),
    ).resolves.toEqual({ completed: true });

    expect(getEpisodes()[0]).toMatchObject({
      status: "ready",
      stage: undefined,
      storageId: "storage-1",
      durationSeconds: 120,
      completedSectionCount: 1,
      leaseOwner: undefined,
    });
    expect(getEpisodes()[0].audioVariants).toEqual([
      expect.objectContaining({
        storageId: "storage-1",
        ttsCacheKey: requestedTtsMetadata.ttsCacheKey,
      }),
    ]);
  });

  it("deletes only the audio variant superseded by a successful completion", async () => {
    const episodeId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const { ctx, deleteStorage, getEpisodes } = createCtx({
      articles: [source],
      episodes: [
        buildEpisode({
          _id: episodeId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          status: "running",
          stage: "packaging",
          sectionCount: 1,
          completedSectionCount: 1,
          leaseOwner: "worker-a",
          leaseExpiresAt: Date.now() + 60_000,
          storageId: "voice-a-old" as Id<"_storage">,
          audioVariants: [
            {
              storageId: "voice-a-old",
              ...historicalTtsMetadata,
              createdAt: 1,
            },
            {
              storageId: "voice-b-keep",
              ttsCacheKey: "voice-b",
              provider: "openai",
              model: "gpt-4o-mini-tts",
              voiceId: "cedar",
              promptVersion: "v1",
              ttsNormVersion: "v1",
              createdAt: 1,
            },
          ],
        }),
      ],
    });

    await expect(
      completeViewerPlaylistEpisodeForCtx(ctx, {
        episodeId,
        owner: "worker-a",
        storageId: "voice-a-new" as Id<"_storage">,
        durationSeconds: 120,
        byteLength: 1,
        viewerTokenIdentifier: "user-1",
        ...historicalTtsMetadata,
        narrationHash: buildArticleNarrationHash(source),
      }),
    ).resolves.toEqual({ completed: true });

    expect(deleteStorage).toHaveBeenCalledOnce();
    expect(deleteStorage).toHaveBeenCalledWith("voice-a-old");
    expect(getEpisodes()[0].audioVariants).toEqual([
      expect.objectContaining({ storageId: "voice-b-keep" }),
      expect.objectContaining({ storageId: "voice-a-new" }),
    ]);
  });

  it("selects the next queued episode in queue order while honoring exclusions", async () => {
    const firstId =
      "personalPlaylistEpisodes-1" as Id<"personalPlaylistEpisodes">;
    const secondId =
      "personalPlaylistEpisodes-2" as Id<"personalPlaylistEpisodes">;
    const { ctx } = createCtx({
      episodes: [
        buildEpisode({
          _id: secondId,
          articleId: "article-2" as Id<"articles">,
          slug: "venus",
          title: "Venus",
          position: 1,
        }),
        buildEpisode({
          _id: firstId,
          articleId: "article-1" as Id<"articles">,
          slug: "mars",
          title: "Mars",
          position: 0,
        }),
      ],
    });

    await expect(
      getNextQueuedEpisodeForViewerForCtx(ctx, {
        viewerTokenIdentifier: "user-1",
      }),
    ).resolves.toMatchObject({ _id: firstId });
    await expect(
      getNextQueuedEpisodeForViewerForCtx(ctx, {
        viewerTokenIdentifier: "user-1",
        excludeEpisodeId: firstId,
      }),
    ).resolves.toMatchObject({ _id: secondId });
  });
});
