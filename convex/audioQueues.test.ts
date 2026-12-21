import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestConvex } from "../test-utils/convex";
import { ARTICLE_SECTION_NARRATION_VERSION } from "../lib/section-narration";
import { getTtsMetadata, getTtsProfile } from "../lib/tts-profile";
import type { Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";

const setup = async () => {
  const t = createTestConvex();
  const articles = await t.run(async (ctx) => {
    const rows = [];
    for (let i = 0; i < 12; i++) {
      const slug = `article-${i}`;
      const articleId = await ctx.db.insert("articles", {
        wikiPageId: String(i),
        title: `Article ${i}`,
        slug,
        language: "en",
        revisionId: "1",
        narrationVersion: ARTICLE_SECTION_NARRATION_VERSION,
        lastFetchedAt: Date.now(),
        summary: `A short introduction to article ${i}.`,
        sections: [],
      });
      rows.push({ slug, articleId });
    }
    return rows;
  });

  const immediateWorkers = async () => {
    const jobs = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    return jobs
      .filter(
        (job) =>
          job.state.kind === "pending" &&
          job.scheduledTime <= Math.ceil(job._creationTime),
      )
      .map(({ name, args }) => ({ name, args }));
  };

  const account = (userId = "owner-a") =>
    t.withIdentity({ subject: userId, tokenIdentifier: `issuer|${userId}` });

  const start = (index: number, clientId = "browser-a", userId?: string) => {
    const viewer = userId ? account(userId) : t;
    return viewer.mutation(api.articleExports.startArticleAudioExport, {
      articleId: articles[index].articleId,
      clientId,
      expectedAccess: userId ? { kind: "owner", userId } : { kind: "guest" },
    });
  };
  const claimExport = async (
    exportId: Id<"articleAudioExports">,
    owner = "worker",
  ) => {
    const job = await t.query(
      internal.articleExports.getArticleAudioExportInternal,
      { exportId },
    );
    if (!job?.requestedTtsMetadata) throw new Error("Missing export metadata");
    return t.mutation(internal.articleExports.markArticleAudioExportRunning, {
      exportId,
      owner,
      sectionCount: 1,
      ttsMetadata: job.requestedTtsMetadata,
    });
  };
  const completeExport = async (exportId: Id<"articleAudioExports">) => {
    const job = await t.query(
      internal.articleExports.getArticleAudioExportInternal,
      { exportId },
    );
    if (!job?.narrationHash || !job.ttsCacheKey)
      throw new Error("Missing export identity");
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["audio"])),
    );
    return t.mutation(internal.articleExports.completeArticleAudioExport, {
      exportId,
      owner: "worker",
      storageId,
      byteLength: 5,
      producedTtsCacheKey: job.ttsCacheKey,
      narrationHash: job.narrationHash,
    });
  };
  const add = (index: number, userId = "owner-a") =>
    account(userId).action(
      api.personalPlaylist.addViewerPlaylistEpisodeBySlug,
      {
        slug: articles[index].slug,
      },
    );
  const claimEpisode = (episodeId: Id<"personalPlaylistEpisodes">) =>
    t.mutation(
      internal.personalPlaylist.markViewerPlaylistEpisodeRunningInternal,
      {
        episodeId,
        owner: "worker",
      },
    );

  const completeEpisode = async (episodeId: Id<"personalPlaylistEpisodes">) => {
    const episode = await t.query(
      internal.personalPlaylist.getPersonalPlaylistEpisodeInternal,
      { episodeId },
    );
    if (!episode?.narrationHash) throw new Error("Missing playlist narration");
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["audio"])),
    );
    return t.mutation(
      internal.personalPlaylist.completeViewerPlaylistEpisodeInternal,
      {
        episodeId,
        owner: "worker",
        storageId,
        byteLength: 5,
        durationSeconds: 1,
        ...getTtsMetadata(getTtsProfile("edge")),
        narrationHash: episode.narrationHash,
      },
    );
  };
  const failEpisode = (episodeId: Id<"personalPlaylistEpisodes">) =>
    t.mutation(internal.personalPlaylist.failViewerPlaylistEpisodeInternal, {
      episodeId,
      owner: "worker",
      lastError: "Generation interrupted",
    });
  const retry = (episodeId: Id<"personalPlaylistEpisodes">) =>
    account().mutation(api.personalPlaylist.retryViewerPlaylistEpisode, {
      episodeId,
    });
  const remove = (episodeId: Id<"personalPlaylistEpisodes">) =>
    account().mutation(api.personalPlaylist.removeViewerPlaylistEpisode, {
      episodeId,
    });

  return {
    t,
    immediateWorkers,
    articles,
    start,
    account,
    claimExport,
    completeExport,
    add,
    claimEpisode,
    completeEpisode,
    failEpisode,
    retry,
    remove,
  };
};

beforeEach(() => {
  // Drive worker claims explicitly, without dispatching speech requests.
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("Article Export queues", () => {
  it("admits only one concurrent request for the fifth slot, then reuses a duplicate", async () => {
    const { start } = await setup();
    const first = await start(0);
    for (let i = 1; i < 4; i++) await start(i);
    const race = await Promise.allSettled([start(4), start(5)]);
    expect(race.filter((result) => result.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(
      race.find((result) => result.status === "rejected")?.reason,
    ).toMatchObject({
      data: expect.stringMatching(/export queue is full.*finish/i),
    });
    await expect(start(0)).resolves.toMatchObject({
      exportId: first.exportId,
      reused: true,
    });
    await expect(start(5, "browser-b")).resolves.toMatchObject({
      reused: false,
    });
    await expect(start(5, "browser-a", "owner-a")).resolves.toMatchObject({
      reused: false,
    });
  });

  it("keeps one worker in request order across an owner's browsers and drains older jobs without queue keys", async () => {
    const { t, start, claimExport, completeExport } = await setup();
    const first = await start(0, "browser-a", "owner-a");
    await t.run((ctx) => ctx.db.patch(first.exportId, { queueKey: undefined }));
    const second = await start(1, "browser-b", "owner-a");

    await expect(
      t.query(internal.articleExports.getNextQueuedArticleAudioExportForQueue, {
        queueKey: "owner:issuer|owner-a",
        legacyClientId: "browser-b",
      }),
    ).resolves.toMatchObject({ _id: first.exportId });
    await expect(claimExport(second.exportId)).resolves.toEqual({
      claimed: false,
    });
    await expect(claimExport(first.exportId)).resolves.toEqual({
      claimed: true,
    });
    await expect(claimExport(second.exportId)).resolves.toEqual({
      claimed: false,
    });
    const independent = await start(0, "browser-a", "owner-b");
    await expect(claimExport(independent.exportId)).resolves.toEqual({
      claimed: true,
    });
    await expect(completeExport(first.exportId)).resolves.toEqual({
      completed: true,
    });
    await expect(claimExport(second.exportId)).resolves.toEqual({
      claimed: true,
    });
  });

  it("wakes an expired export before newer work and rejects progress from its old worker", async () => {
    const { t, start, claimExport, immediateWorkers } = await setup();
    const expired = await start(0);
    await claimExport(expired.exportId);
    const next = await start(1);
    const head = () =>
      t.query(internal.articleExports.getNextQueuedArticleAudioExportForQueue, {
        queueKey: "client:browser-a",
        legacyClientId: "browser-a",
      });
    await expect(head()).resolves.toBeNull();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await expect(head()).resolves.toMatchObject({ _id: expired.exportId });
    const before = await immediateWorkers();
    await expect(claimExport(next.exportId)).resolves.toEqual({
      claimed: false,
    });
    expect((await immediateWorkers()).slice(before.length)).toEqual([
      {
        name: getFunctionName(
          internal.articleExports.processArticleAudioExport,
        ),
        args: [{ exportId: expired.exportId }],
      },
    ]);
    await expect(claimExport(expired.exportId, "replacement")).resolves.toEqual(
      {
        claimed: true,
      },
    );
    await expect(
      t.mutation(internal.articleExports.updateArticleAudioExportProgress, {
        exportId: expired.exportId,
        owner: "worker",
        completedSectionCount: 1,
        stage: "packaging",
      }),
    ).resolves.toEqual({ updated: false });
  });

  it("keeps a later expired export behind an older queued one and wakes it on dismissal", async () => {
    const { t, start, claimExport, immediateWorkers } = await setup();
    const first = await start(0);
    const expired = await start(1);
    await t.run((ctx) =>
      ctx.db.patch(expired.exportId, {
        status: "running",
        leaseOwner: "lost",
        leaseExpiresAt: undefined,
      }),
    );
    await expect(claimExport(expired.exportId)).resolves.toEqual({
      claimed: false,
    });
    await expect(claimExport(first.exportId)).resolves.toEqual({
      claimed: true,
    });
    const before = await immediateWorkers();
    await t.mutation(api.articleExports.dismissArticleAudioExport, {
      exportId: first.exportId,
      clientId: "browser-a",
      expectedAccess: { kind: "guest" },
    });
    expect((await immediateWorkers()).slice(before.length)).toMatchObject([
      { args: [{ exportId: expired.exportId }] },
    ]);
    await expect(claimExport(expired.exportId)).resolves.toEqual({
      claimed: true,
    });
  });

  it("discards a late upload if an older client dismissed a job with a live lease", async () => {
    const { t, start, claimExport, completeExport } = await setup();
    const { exportId } = await start(0);
    await claimExport(exportId);
    await t.run((ctx) => ctx.db.patch(exportId, { dismissedAt: Date.now() }));
    await expect(completeExport(exportId)).resolves.toEqual({
      completed: false,
      uploadAlreadyDiscarded: true,
    });
  });

  it("releases a dismissed job's slot without allowing its old worker to publish", async () => {
    const { t, start, claimExport, completeExport } = await setup();
    const first = await start(0);
    await claimExport(first.exportId);
    const second = await start(1);
    for (let index = 2; index < 5; index++) await start(index);

    await t.mutation(api.articleExports.dismissArticleAudioExport, {
      exportId: first.exportId,
      clientId: "browser-a",
      expectedAccess: { kind: "guest" },
    });
    await expect(start(5)).resolves.toMatchObject({ status: "queued" });
    await expect(claimExport(second.exportId)).resolves.toEqual({
      claimed: true,
    });
    await expect(completeExport(first.exportId)).resolves.toMatchObject({
      completed: false,
    });
  });

  it("keeps ready files available with one running and four queued, and frees capacity on completion", async () => {
    const { start, claimExport, completeExport } = await setup();
    const request = (i: number) => start(i, "browser-a", "owner-a");
    const first = await request(0);
    await claimExport(first.exportId);
    await completeExport(first.exportId);
    const second = await request(1);
    await claimExport(second.exportId);
    for (let i = 2; i <= 5; i++) await request(i);
    await expect(start(6, "browser-b", "owner-a")).rejects.toThrow(
      /export queue is full/i,
    );
    await expect(start(0, "browser-b", "owner-a")).resolves.toMatchObject({
      exportId: first.exportId,
      reused: true,
      status: "ready",
    });
    await completeExport(second.exportId);
    await expect(request(6)).resolves.toMatchObject({
      reused: false,
      status: "queued",
    });
  });
});

describe("Personal Playlist queues", () => {
  it("shares five slots across queued and running episodes, independently of exports and other accounts", async () => {
    const { add, account, claimEpisode, start } = await setup();
    const first = await add(0);
    await expect(claimEpisode(first.episodeId)).resolves.toMatchObject({
      claimed: true,
    });
    for (let i = 1; i < 5; i++) await add(i);
    await expect(add(0)).resolves.toMatchObject({
      episodeId: first.episodeId,
      added: false,
      shouldSchedule: false,
    });
    await expect(add(5)).rejects.toMatchObject({
      data: expect.stringMatching(/playlist queue is full.*finish/i),
    });
    await expect(add(5, "owner-b")).resolves.toMatchObject({ added: true });
    await expect(start(5, "browser-a", "owner-a")).resolves.toMatchObject({
      reused: false,
    });
    await expect(
      account().query(api.accountData.getViewerAccountDataOverview, {}),
    ).resolves.toMatchObject({ quotas: [] });
  });

  it("schedules a newly admitted playlist episode in the same mutation, with no duplicate on reuse", async () => {
    const { t, articles, immediateWorkers } = await setup();
    const admit = () =>
      t.mutation(
        internal.personalPlaylist.upsertViewerPlaylistEpisodeInternal,
        {
          viewerTokenIdentifier: "issuer|owner-a",
          articleId: articles[0].articleId,
          wikiPageId: "0",
          slug: articles[0].slug,
          title: "Article 0",
          sectionCount: 1,
          narrationHash: "initial",
        },
      );
    const { episodeId } = await admit();
    await admit();
    expect(await immediateWorkers()).toEqual([
      {
        name: getFunctionName(
          internal.personalPlaylist.processViewerPlaylistEpisode,
        ),
        args: [{ episodeId }],
      },
    ]);
  });

  it("wakes the next eligible episode when the current one is removed", async () => {
    const { add, remove, claimEpisode, immediateWorkers } = await setup();
    const first = await add(0);
    const second = await add(1);
    const third = await add(2);
    await claimEpisode(first.episodeId);
    const before = await immediateWorkers();
    await remove(third.episodeId);
    expect(await immediateWorkers()).toEqual(before);
    await remove(first.episodeId);
    expect((await immediateWorkers()).slice(before.length)).toMatchObject([
      { args: [{ episodeId: second.episodeId }] },
    ]);
  });

  it("immediately wakes the new playlist head when a scheduled worker loses its place after a reorder", async () => {
    const { add, account, claimEpisode, immediateWorkers } = await setup();
    const first = await add(0);
    const second = await add(1);
    const initial = await immediateWorkers();
    await account().mutation(api.personalPlaylist.moveViewerPlaylistEpisode, {
      episodeId: second.episodeId,
      direction: "up",
    });
    const before = await immediateWorkers();
    expect(before.slice(initial.length)).toMatchObject([
      { args: [{ episodeId: second.episodeId }] },
    ]);
    await expect(claimEpisode(first.episodeId)).resolves.toMatchObject({
      claimed: false,
    });
    const after = await immediateWorkers();
    expect(after.slice(before.length)).toEqual([
      {
        name: getFunctionName(
          internal.personalPlaylist.processViewerPlaylistEpisode,
        ),
        args: [{ episodeId: second.episodeId }],
      },
    ]);
    await expect(claimEpisode(second.episodeId)).resolves.toMatchObject({
      claimed: true,
    });
    await expect(claimEpisode(first.episodeId)).resolves.toMatchObject({
      claimed: false,
    });
    expect(await immediateWorkers()).toEqual(after);
  });

  it("orders expired leases with queued episodes and respects reordering without interrupting a live worker", async () => {
    const { t, account, add, claimEpisode, completeEpisode, immediateWorkers } =
      await setup();
    const first = await add(0);
    const second = await add(1);
    const next = () =>
      t.query(internal.personalPlaylist.getNextQueuedEpisodeForViewerInternal, {
        viewerTokenIdentifier: "issuer|owner-a",
      });

    await claimEpisode(first.episodeId);
    await expect(next()).resolves.toBeNull();
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await expect(next()).resolves.toMatchObject({ _id: first.episodeId });
    const before = await immediateWorkers();
    await expect(claimEpisode(second.episodeId)).resolves.toMatchObject({
      claimed: false,
    });
    expect((await immediateWorkers()).slice(before.length)).toMatchObject([
      { args: [{ episodeId: first.episodeId }] },
    ]);

    await account().mutation(api.personalPlaylist.moveViewerPlaylistEpisode, {
      episodeId: second.episodeId,
      direction: "up",
    });
    await expect(claimEpisode(first.episodeId)).resolves.toMatchObject({
      claimed: false,
    });
    await expect(claimEpisode(second.episodeId)).resolves.toMatchObject({
      claimed: true,
    });
    await completeEpisode(second.episodeId);
    await expect(next()).resolves.toMatchObject({ _id: first.episodeId });
    await expect(claimEpisode(first.episodeId)).resolves.toMatchObject({
      claimed: true,
    });
  });

  it("reuses a ready episode at capacity and reserves space before replacing its audio", async () => {
    const { t, articles, add, account, claimEpisode, completeEpisode, remove } =
      await setup();
    const first = await add(0);
    await claimEpisode(first.episodeId);
    await completeEpisode(first.episodeId);
    const second = await add(1);
    for (let index = 2; index <= 5; index++) await add(index);
    await expect(add(0)).resolves.toMatchObject({
      episodeId: first.episodeId,
      status: "ready",
      shouldSchedule: false,
    });

    await t.run(async (ctx) => {
      for (const index of [0, 1]) {
        await ctx.db.patch(articles[index].articleId, {
          summary: "A revised introduction.",
        });
      }
    });
    await expect(add(0)).rejects.toThrow(/playlist queue is full/i);
    const entries = await account().query(
      api.personalPlaylist.listViewerPlaylistEpisodes,
      {},
    );
    expect(entries[0]).toMatchObject({ _id: first.episodeId, status: "ready" });
    await expect(add(1)).resolves.toMatchObject({
      episodeId: second.episodeId,
      shouldSchedule: true,
    });
    await remove(second.episodeId);
    await expect(add(0)).resolves.toMatchObject({
      episodeId: first.episodeId,
      status: "queued",
      shouldSchedule: true,
    });
  });

  it("leaves failed episodes retryable when a full queue rejects them", async () => {
    const { add, account, claimEpisode, failEpisode, remove, retry } =
      await setup();
    const failed = await add(0);
    await claimEpisode(failed.episodeId);
    await failEpisode(failed.episodeId);
    const first = await add(1);
    for (let i = 2; i <= 5; i++) await add(i);
    await expect(retry(failed.episodeId)).rejects.toMatchObject({
      data: expect.stringMatching(/playlist queue is full/i),
    });
    await expect(
      account().query(api.personalPlaylist.listViewerPlaylistEpisodes, {}),
    ).resolves.toContainEqual(
      expect.objectContaining({ _id: failed.episodeId, status: "failed" }),
    );
    await remove(first.episodeId);
    await expect(retry(failed.episodeId)).resolves.toEqual({ queued: true });
  });

  it("reserves the final slot once across retry, reactivation and a new request", async () => {
    const { add, account, claimEpisode, failEpisode, retry, remove } =
      await setup();
    const failed = await add(0);
    await claimEpisode(failed.episodeId);
    await failEpisode(failed.episodeId);
    const removed = await add(1);
    await remove(removed.episodeId);
    for (let i = 2; i < 6; i++) await add(i);
    const race = await Promise.allSettled([
      retry(failed.episodeId),
      add(1),
      add(6),
    ]);
    expect(race.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    for (const item of race) {
      if (item.status === "rejected") {
        expect(item.reason).toMatchObject({
          data: expect.stringMatching(/playlist queue is full/i),
        });
      }
    }
    const visible = await account().query(
      api.personalPlaylist.listViewerPlaylistEpisodes,
      {},
    );
    expect(
      visible.filter((episode) => episode.status === "queued"),
    ).toHaveLength(5);
  });
});

describe("Audio queue continuity", () => {
  it("drains previously accepted backlogs in order and only admits new jobs below five", async () => {
    const {
      t,
      start,
      add,
      claimExport,
      completeExport,
      claimEpisode,
      completeEpisode,
    } = await setup();
    const exports = [];
    const episodes = [];
    for (let index = 0; index < 5; index++) {
      exports.push(await start(index));
      episodes.push(await add(index));
    }
    // Seed an older sixth accepted job in each scope without bypassing the
    // public admission rules for any of the operations under test.
    const extraExport = await start(5, "browser-b");
    const extraEpisode = await add(5, "owner-b");
    await t.run(async (ctx) => {
      await ctx.db.patch(extraExport.exportId, {
        clientId: "browser-a",
        queueKey: undefined,
      });
      await ctx.db.patch(extraEpisode.episodeId, {
        viewerTokenIdentifier: "issuer|owner-a",
        position: 5,
      });
    });
    exports.push(extraExport);
    episodes.push(extraEpisode);

    for (let index = 0; index < 6; index++) {
      if (index < 2) {
        await expect(start(6)).rejects.toThrow(/export queue is full/i);
        await expect(add(6)).rejects.toThrow(/playlist queue is full/i);
      }
      if (index === 2) {
        await expect(start(6)).resolves.toMatchObject({ status: "queued" });
        await expect(add(6)).resolves.toMatchObject({ status: "queued" });
      }
      const { exportId } = exports[index];
      const { episodeId } = episodes[index];
      await expect(claimExport(exportId)).resolves.toMatchObject({
        claimed: true,
      });
      await expect(completeExport(exportId)).resolves.toEqual({
        completed: true,
      });
      await expect(claimEpisode(episodeId)).resolves.toMatchObject({
        claimed: true,
      });
      await expect(completeEpisode(episodeId)).resolves.toEqual({
        completed: true,
      });
    }
  });

  it("completes more than both old daily caps, including repeated retries, without changing historical counters", async () => {
    const {
      t,
      start,
      account,
      claimExport,
      completeExport,
      add,
      claimEpisode,
      completeEpisode,
      failEpisode,
      retry,
    } = await setup();
    await t.run(async (ctx) => {
      const now = Date.now();
      for (const [key, count] of [
        ["personal-playlist:openai:daily:issuer|owner-a", 10],
        ["article-audio-export:openai:daily:issuer|owner-a", 5],
      ] as const) {
        await ctx.db.insert("routeQuotas", {
          key,
          count,
          createdAt: now,
          updatedAt: now,
          windowStart: now,
          expiresAt: now + 60_000,
        });
      }
    });
    const overview = () =>
      account().query(api.accountData.getViewerAccountDataOverview, {});
    const before = await overview();
    expect(before.quotas).toMatchObject([{ count: 10 }, { count: 5 }]);

    for (let index = 0; index < 6; index++) {
      const { exportId } = await start(index, "browser-a", "owner-a");
      await claimExport(exportId);
      await expect(completeExport(exportId)).resolves.toEqual({
        completed: true,
      });
    }
    for (let index = 0; index < 11; index++) {
      const { episodeId } = await add(index);
      if (index === 0) {
        for (let attempt = 0; attempt < 3; attempt++) {
          await claimEpisode(episodeId);
          await expect(failEpisode(episodeId)).resolves.toEqual({
            failed: true,
          });
          await expect(retry(episodeId)).resolves.toEqual({ queued: true });
        }
      }
      await claimEpisode(episodeId);
      await expect(completeEpisode(episodeId)).resolves.toEqual({
        completed: true,
      });
    }
    expect((await overview()).quotas).toEqual(before.quotas);
    vi.setSystemTime(Date.now() + 60_001);
    await expect(
      t.mutation(internal.rateLimits.cleanupExpiredRouteQuotas, {}),
    ).resolves.toEqual({ deleted: 2 });
    expect((await overview()).quotas).toEqual([]);
  });

  it("blocks fresh work, retries and late worker claims once deletion starts", async () => {
    const {
      t,
      start,
      account,
      claimExport,
      add,
      claimEpisode,
      failEpisode,
      retry,
    } = await setup();
    const { exportId } = await start(0, "browser-a", "owner-a");
    const failed = await add(0);
    await claimEpisode(failed.episodeId);
    await failEpisode(failed.episodeId);
    const queued = await add(1);
    await account().mutation(api.accountDeletion.initiateAccountDeletion, {
      clerkUserId: "owner-a",
    });

    await expect(start(1, "browser-a", "owner-a")).rejects.toThrow(
      "ACCOUNT_DELETION_IN_PROGRESS",
    );
    await expect(add(2)).rejects.toThrow("ACCOUNT_DELETION_IN_PROGRESS");
    await expect(retry(failed.episodeId)).rejects.toThrow(
      "ACCOUNT_DELETION_IN_PROGRESS",
    );
    await expect(
      t.query(internal.articleExports.getNextQueuedArticleAudioExportForQueue, {
        queueKey: "owner:issuer|owner-a",
        legacyClientId: "browser-a",
      }),
    ).resolves.toBeNull();
    await expect(claimExport(exportId)).resolves.toMatchObject({
      claimed: false,
    });
    await expect(claimEpisode(queued.episodeId)).resolves.toMatchObject({
      claimed: false,
    });
  });
});
