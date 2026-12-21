import { getFunctionName } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestConvex } from "../test-utils/convex";
import { ARTICLE_SECTION_NARRATION_VERSION } from "../lib/section-narration";
import { ariaMetadata, marinMetadata } from "../test-utils/tts-metadata";
import { createTestSection } from "../lib/test-section-narration";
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
  const claimExport = (
    exportId: Id<"articleAudioExports">,
    owner = "aria:worker",
  ) =>
    t.mutation(internal.articleExports.markArticleAudioExportRunning, {
      exportId,
      owner,
    });
  const completeExport = async (
    exportId: Id<"articleAudioExports">,
    fault?: "missing track" | "wrong voice" | "short upload" | "source changed",
  ) => {
    const job = await t.query(
      internal.articleExports.getArticleAudioExportInternal,
      { exportId },
    );
    if (!job?.narrationHash || !job.ttsCacheKey)
      throw new Error("Missing export identity");
    const owner = "aria:worker";
    if (fault !== "missing track") {
      await t.mutation(
        internal.articleExports.updateArticleAudioExportProgress,
        {
          exportId,
          owner,
          completedSectionCount: job.sectionCount,
          stage: "packaging",
        },
      );
    }
    if (fault === "source changed") {
      await t.run((ctx) =>
        ctx.db.patch(job.articleId, {
          summary: "Entirely different narration.",
        }),
      );
    }
    const storageId = await t.run((ctx) =>
      ctx.storage.store(
        new Blob(["audio"], {
          type: job.ownerTokenIdentifier
            ? "application/vnd.curiogarden.account-audio"
            : "audio/mpeg; curio=article-export",
        }),
      ),
    );
    return t.mutation(internal.articleExports.completeArticleAudioExport, {
      exportId,
      owner,
      storageId,
      expectedViewerTokenIdentifier: job.ownerTokenIdentifier,
      byteLength: fault === "short upload" ? 6 : 5,
      producedTtsCacheKey:
        fault === "wrong voice"
          ? marinMetadata.ttsCacheKey
          : job.ttsCacheKey,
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
        owner: "aria:worker",
      },
    );

  const completeEpisode = async (
    episodeId: Id<"personalPlaylistEpisodes">,
    fault?:
      | "wrong account"
      | "wrong voice"
      | "wrong storage type"
      | "short upload"
      | "missing track"
      | "source changed",
  ) => {
    const episode = await t.query(
      internal.personalPlaylist.getPersonalPlaylistEpisodeInternal,
      { episodeId },
    );
    if (!episode?.narrationHash || !episode.sectionCount || !episode.leaseOwner)
      throw new Error("Missing playlist narration");
    const owner = episode.leaseOwner;
    if (fault !== "missing track") {
      await t.mutation(
        internal.personalPlaylist.updateViewerPlaylistEpisodeProgressInternal,
        {
          episodeId,
          owner,
          stage: "packaging",
          completedSectionCount: episode.sectionCount,
          sectionCount: episode.sectionCount,
        },
      );
    }
    if (fault === "source changed") {
      await t.run((ctx) =>
        ctx.db.patch(episode.articleId, { summary: "A changed introduction." }),
      );
    }
    const storageId = await t.run((ctx) =>
      ctx.storage.store(
        new Blob(["audio"], {
          type:
            fault === "wrong storage type"
              ? "audio/mpeg"
              : "application/vnd.curiogarden.account-audio",
        }),
      ),
    );
    return t.mutation(
      internal.personalPlaylist.completeViewerPlaylistEpisodeInternal,
      {
        episodeId,
        owner,
        storageId,
        viewerTokenIdentifier:
          fault === "wrong account"
            ? "issuer|owner-b"
            : episode.viewerTokenIdentifier,
        byteLength: fault === "short upload" ? 6 : 5,
        durationSeconds: 1,
        ...(fault === "wrong voice" ? marinMetadata : ariaMetadata),
        narrationHash: episode.narrationHash,
      },
    );
  };
  const failEpisode = (episodeId: Id<"personalPlaylistEpisodes">) =>
    t.mutation(internal.personalPlaylist.failViewerPlaylistEpisodeInternal, {
      episodeId,
      owner: "aria:worker",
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

const legacyExportLease = (provider: "edge" | "openai" = "openai") => {
  const metadata = provider === "openai" ? marinMetadata : ariaMetadata;
  return {
    access: undefined,
    ttsProvider: provider,
    ttsCacheKey: metadata.ttsCacheKey,
    requestedTtsMetadata: metadata,
    leaseOwner: "legacy",
    leaseExpiresAt: Date.now() + 60_000,
    status: "running",
    stage: "rendering_audio",
  } as const;
};

describe("Article Export queues", () => {
  it("refuses a stale Marin request without queuing a guest or private export", async () => {
    const { t, account, articles, immediateWorkers } = await setup();
    const args = {
      clientId: "browser-a",
      articleId: articles[0].articleId,
      expectedTtsProvider: "openai" as const,
    };
    await expect(
      account().mutation(api.articleExports.startArticleAudioExport, {
        ...args,
        expectedAccess: { kind: "owner", userId: "owner-a" },
      }),
    ).rejects.toThrow(/refresh/i);
    await expect(
      t.mutation(api.articleExports.startArticleAudioExport, {
        ...args,
        expectedAccess: { kind: "guest" },
      }),
    ).rejects.toThrow(/refresh/i);
    expect(await immediateWorkers()).toHaveLength(0);
  });

  it.each(["queued", "running"] as const)(
    "reuses legacy %s work before capacity and resets it to Aria on the winning claim",
    async (status) => {
      const { t, start, account, claimExport } = await setup();
      const request = (index: number) => start(index, "browser-a", "owner-a");
      const { exportId } = await request(0);
      const marin = marinMetadata;
      await t.run((ctx) =>
        ctx.db.patch(exportId, {
          status,
          access: undefined,
          queueKey: undefined,
          stage: "packaging",
          sectionCount: 12,
          completedSectionCount: 12,
          ttsProvider: "openai",
          requestedTtsMetadata: marin,
          ttsCacheKey: marin.ttsCacheKey,
          leaseOwner: "legacy",
          leaseExpiresAt: Date.now(),
        }),
      );
      for (let index = 1; index < 5; index++) await request(index);
      await expect(start(0, "browser-b", "owner-a")).resolves.toMatchObject({
        reused: true,
        exportId,
        access: "owner",
      });
      const claims = await Promise.all([
        claimExport(exportId, "aria:first"),
        claimExport(exportId, "aria:second"),
      ]);
      expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
      const history = await account().query(
        api.articleExports.getRecentArticleAudioExports,
        {
          clientId: "browser-b",
          expectedAccess: { kind: "owner", userId: "owner-a" },
          limit: 5,
        },
      );
      expect(history.find((row) => row._id === exportId)).toMatchObject({
        access: "owner",
        ttsProvider: "edge",
        requestedTtsMetadata: { voiceId: "en-US-AriaNeural" },
        completedSectionCount: 0,
        sectionCount: 1,
        stage: "rendering_audio",
        matchesCurrentRequest: true,
      });
    },
  );

  it("declines an old worker and rejects unclaimed and expired failures", async () => {
    const { t, start, claimExport } = await setup();
    const { exportId } = await start(0);
    const fail = () =>
      t.mutation(internal.articleExports.failArticleAudioExport, {
        exportId,
        owner: "aria:worker",
        lastError: "Too late",
      });
    await expect(fail()).resolves.toEqual({ failed: false });
    await expect(
      t.mutation(internal.articleExports.markArticleAudioExportRunning, {
        exportId,
        owner: "previous-deployment",
        sectionCount: 1,
        ttsMetadata: marinMetadata,
      }),
    ).resolves.toEqual({ claimed: false });
    await expect(claimExport(exportId)).resolves.toMatchObject({
      claimed: true,
    });
    const job = await t.query(
      internal.articleExports.getArticleAudioExportInternal,
      { exportId },
    );
    vi.setSystemTime(job!.leaseExpiresAt!);
    await expect(fail()).resolves.toEqual({ failed: false });
    await expect(claimExport(exportId, "aria:new")).resolves.toMatchObject({
      claimed: true,
    });
  });

  it.each([undefined, "future-provider", "openai"])(
    "fails a legacy ownerless %s head closed and lets the next guest proceed",
    async (ttsProvider) => {
      const { t, start, claimExport, immediateWorkers } = await setup();
      const first = await start(0);
      const next = await start(1);
      await t.run((ctx) =>
        ctx.db.patch(first.exportId, {
          ttsProvider,
          access: undefined,
          requestedTtsMetadata: undefined,
          ttsCacheKey:
            ttsProvider === "openai"
              ? marinMetadata.ttsCacheKey
              : undefined,
        }),
      );
      const before = await immediateWorkers();
      await expect(claimExport(first.exportId)).resolves.toEqual({
        claimed: false,
      });
      expect((await immediateWorkers()).slice(before.length)).toMatchObject([
        { args: [{ exportId: next.exportId }] },
      ]);
      await expect(claimExport(next.exportId)).resolves.toMatchObject({
        claimed: true,
      });
    },
  );

  it("repairs only stranded queue heads once, even when two scans race", async () => {
    const { t, start, account, immediateWorkers, claimExport } = await setup();
    const queued = await start(0);
    await start(1);
    const expired = await start(2, "browser-b", "owner-b");
    const active = await start(3, "browser-c");
    await claimExport(active.exportId);
    await start(4, "browser-c");
    const failed = await start(5, "browser-d");
    const dismissed = await start(6, "browser-e");
    await start(7, "browser-f", "owner-a");
    await account().mutation(api.accountDeletion.initiateAccountDeletion, {
      clerkUserId: "owner-a",
    });
    await t.run(async (ctx) => {
      await ctx.db.patch(expired.exportId, {
        status: "running",
        leaseExpiresAt: undefined,
        leaseOwner: "lost",
        queueKey: undefined,
      });
      await ctx.db.patch(failed.exportId, { status: "failed" });
      await ctx.db.patch(dismissed.exportId, { dismissedAt: Date.now() });
    });
    const before = await immediateWorkers();
    const repair = () =>
      t.mutation(internal.articleExports.recoverArticleAudioExports, {});
    await Promise.all([repair(), repair()]);
    const pending = (await immediateWorkers()).slice(before.length);
    for (const job of pending) {
      if (
        job.name ===
        getFunctionName(internal.articleExports.recoverArticleAudioExports)
      ) {
        await t.mutation(
          internal.articleExports.recoverArticleAudioExports,
          job.args[0],
        );
      }
    }
    const woke = (await immediateWorkers())
      .slice(before.length)
      .filter(
        (job) =>
          job.name ===
          getFunctionName(internal.articleExports.processArticleAudioExport),
      );
    expect(woke.map((job) => job.args[0].exportId)).toEqual([
      queued.exportId,
      expired.exportId,
    ]);
    const claims = await Promise.all([
      claimExport(expired.exportId),
      claimExport(expired.exportId, "aria:other"),
    ]);
    expect(claims.filter(({ claimed }) => claimed)).toHaveLength(1);
  });

  it.each([
    "missing track",
    "wrong voice",
    "short upload",
    "source changed",
  ] as const)(
    "rejects publication after %s while the lease is still active",
    async (fault) => {
      const { t, start, claimExport, completeExport } = await setup();
      const { exportId } = await start(0);
      await claimExport(exportId);
      await expect(completeExport(exportId, fault)).resolves.toMatchObject({
        completed: false,
      });
      await expect(
        t.query(api.articleExports.getArticleAudioExportDownloadIdentity, {
          exportId,
        }),
      ).resolves.toBeNull();
    },
  );

  it("only retries the owner’s failed ID explicitly, behind accepted jobs and within capacity", async () => {
    const { t, account, articles, start, claimExport } = await setup();
    const { exportId } = await start(0, "browser-a", "owner-a");
    await claimExport(exportId);
    await t.mutation(internal.articleExports.failArticleAudioExport, {
      exportId,
      owner: "aria:worker",
      lastError: "Speech failed",
    });
    await expect(claimExport(exportId)).resolves.toEqual({ claimed: false });
    const retry = {
      clientId: "browser-a",
      articleId: articles[0].articleId,
      retryExportId: exportId,
    };
    await expect(
      t.mutation(api.articleExports.startArticleAudioExport, {
        ...retry,
        expectedAccess: { kind: "guest" },
      }),
    ).rejects.toThrow(/refresh/i);
    await expect(
      account("owner-b").mutation(api.articleExports.startArticleAudioExport, {
        ...retry,
        expectedAccess: { kind: "owner", userId: "owner-b" },
      }),
    ).rejects.toThrow(/refresh/i);
    const request = () =>
      account().mutation(api.articleExports.startArticleAudioExport, {
        ...retry,
        clientId: "browser-b",
        expectedAccess: { kind: "owner", userId: "owner-a" },
      });
    const ahead = await start(1, "browser-a", "owner-a");
    for (let i = 2; i <= 5; i++) await start(i, "browser-a", "owner-a");
    await expect(request()).rejects.toThrow(/queue is full/i);
    await account().mutation(api.articleExports.dismissArticleAudioExport, {
      exportId: ahead.exportId,
      clientId: "browser-a",
      expectedAccess: { kind: "owner", userId: "owner-a" },
    });
    for (const response of await Promise.all([request(), request()])) {
      expect(response).toMatchObject({
        exportId,
        access: "owner",
        status: "queued",
      });
    }
    await expect(claimExport(exportId)).resolves.toEqual({ claimed: false });
  });

  it.each(["queued", "running", "ready"])(
    "only dismisses the retried failure when its owner can reuse a %s export",
    async (status) => {
      const { t, account, articles, start, claimExport, completeExport } =
        await setup();
      const request = () => start(0, "browser-a", "owner-a");
      const fail = async () => {
        const { exportId } = await request();
        await claimExport(exportId);
        await t.mutation(internal.articleExports.failArticleAudioExport, {
          exportId,
          owner: "aria:worker",
          lastError: "Speech failed",
        });
        return exportId;
      };
      const earlier = await fail();
      const failed = await fail();
      const { exportId } = await request();
      if (status !== "queued") await claimExport(exportId);
      if (status === "ready") await completeExport(exportId);
      const scope = {
        clientId: "browser-b",
        expectedAccess: { kind: "owner", userId: "owner-a" },
      } as const;
      const recent = async () => {
        const jobs = await account().query(
          api.articleExports.getRecentArticleAudioExports,
          scope,
        );
        return jobs.map((job) => job._id);
      };
      await expect(recent()).resolves.toHaveLength(3);
      await expect(
        account().mutation(api.articleExports.startArticleAudioExport, {
          ...scope,
          articleId: articles[0].articleId,
          retryExportId: failed,
        }),
      ).resolves.toMatchObject({ exportId, status, reused: true });
      await expect(recent()).resolves.toEqual([exportId, earlier]);
      await expect(
        t.query(internal.articleExports.getArticleAudioExportInternal, {
          exportId: failed,
        }),
      ).resolves.toMatchObject({
        status: "failed",
        dismissedAt: expect.any(Number),
      });
      if (status === "ready") {
        await expect(
          account().query(
            api.articleExports.getArticleAudioExportDownloadIdentity,
            { exportId },
          ),
        ).resolves.toMatchObject({ exportId, access: "owner" });
      }
    },
  );

  it.each(["legacy Marin", "legacy Edge", "current Aria"] as const)(
    "checks a %s rendering restart and keeps packaging final",
    async (kind) => {
      const { t, articles, start, claimExport } = await setup();
      await t.run((ctx) =>
        ctx.db.patch(articles[0].articleId, {
          sections: [
            createTestSection({ title: "West", content: "Western lands." }),
            createTestSection({ title: "East", content: "Eastern lands." }),
          ],
        }),
      );
      const { exportId } = await start(0, "browser-a", "owner-a");
      const owner = kind === "current Aria" ? "aria:worker" : "legacy";
      if (kind === "current Aria") {
        await claimExport(exportId);
      } else {
        const lease = legacyExportLease(
          kind === "legacy Marin" ? "openai" : "edge",
        );
        await t.run((ctx) => ctx.db.patch(exportId, lease));
      }
      const progress = (
        completedSectionCount: number,
        stage: "rendering_audio" | "packaging" = "rendering_audio",
      ) =>
        t.mutation(internal.articleExports.updateArticleAudioExportProgress, {
          exportId,
          owner,
          completedSectionCount,
          stage,
        });
      expect(await progress(2)).toEqual({ updated: true });
      expect(await progress(0)).toEqual({ updated: false });
      expect(await progress(1)).toEqual({ updated: kind === "legacy Marin" });
      expect(await progress(2, "packaging")).toEqual({ updated: false });
      expect(await progress(3)).toEqual({ updated: true });
      expect(await progress(3, "packaging")).toEqual({ updated: true });
      expect(await progress(3)).toEqual({ updated: false });

      const job = await t.run((ctx) => ctx.db.get(exportId));
      const storageId = await t.run((ctx) =>
        ctx.storage.store(
          new Blob(["audio"], {
            type: "application/vnd.curiogarden.account-audio",
          }),
        ),
      );
      expect(
        await t.mutation(internal.articleExports.completeArticleAudioExport, {
          exportId,
          owner,
          storageId,
          expectedViewerTokenIdentifier: "issuer|owner-a",
          byteLength: 5,
          producedTtsCacheKey: ariaMetadata.ttsCacheKey,
          narrationHash: job!.narrationHash!,
        }),
      ).toEqual({ completed: true });
    },
  );

  it("hands a live legacy rendering error to Aria once in place, before the next job", async () => {
    const { t, start, claimExport, immediateWorkers } = await setup();
    const { exportId } = await start(0, "browser-a", "owner-a");
    const next = await start(1, "browser-a", "owner-a");
    const original = await t.run(async (ctx) => {
      const original = await ctx.db.get(exportId);
      await ctx.db.patch(exportId, {
        ...legacyExportLease(),
        completedSectionCount: 1,
      });
      return original;
    });
    const fail = (owner: string) =>
      t.mutation(internal.articleExports.failArticleAudioExport, {
        exportId,
        owner,
        lastError: "Rendering stopped",
      });
    const before = await immediateWorkers();
    expect(await Promise.all([fail("legacy"), fail("legacy")])).toEqual([
      { failed: false },
      { failed: false },
    ]);
    expect((await immediateWorkers()).slice(before.length)).toMatchObject([
      { args: [{ exportId }] },
    ]);
    expect(await t.run((ctx) => ctx.db.get(exportId))).toMatchObject({
      status: "queued",
      createdAt: original!.createdAt,
      ownerTokenIdentifier: "issuer|owner-a",
      completedSectionCount: 0,
    });
    await expect(claimExport(exportId)).resolves.toMatchObject({
      claimed: true,
    });
    await expect(fail("legacy")).resolves.toEqual({ failed: false });
    expect(await t.run((ctx) => ctx.db.get(exportId))).toMatchObject({
      status: "running",
      access: "owner",
      ttsProvider: "edge",
      leaseOwner: "aria:worker",
    });
    await expect(fail("aria:worker")).resolves.toEqual({ failed: true });
    await expect(fail("legacy")).resolves.toEqual({ failed: false });
    expect((await immediateWorkers()).slice(before.length)).toMatchObject([
      { args: [{ exportId }] },
      { args: [{ exportId: next.exportId }] },
    ]);
    await expect(claimExport(exportId)).resolves.toEqual({ claimed: false });
  });

  it.each(["expired", "packaging"] as const)(
    "does not hand off a legacy %s error as an unfinished rendering pass",
    async (stage) => {
      const { t, start, immediateWorkers } = await setup();
      const { exportId } = await start(0);
      await t.run((ctx) =>
        ctx.db.patch(exportId, {
          status: "running",
          stage: stage === "packaging" ? "packaging" : "rendering_audio",
          leaseOwner: "legacy",
          leaseExpiresAt: Date.now() + (stage === "expired" ? 0 : 60_000),
        }),
      );
      const before = await immediateWorkers();
      expect(
        await t.mutation(internal.articleExports.failArticleAudioExport, {
          exportId,
          owner: "legacy",
          lastError: "Stopped",
        }),
      ).toEqual({ failed: stage === "packaging" });
      expect(await immediateWorkers()).toEqual(before);
      expect((await t.run((ctx) => ctx.db.get(exportId)))?.status).toBe(
        stage === "packaging" ? "failed" : "running",
      );
    },
  );

  it.each(["marin", "fallback", "incomplete", "changed"] as const)(
    "preserves a live pre-switch lease and validates its %s completion",
    async (outcome) => {
      const { t, account, start, claimExport } = await setup();
      const { exportId } = await start(0, "browser-a", "owner-a");
      const lease = legacyExportLease();
      const { leaseOwner: owner, requestedTtsMetadata: metadata } = lease;
      const storageId = await t.run(async (ctx) => {
        await ctx.db.patch(exportId, {
          ...lease,
          stage: outcome === "incomplete" ? "rendering_audio" : "packaging",
          completedSectionCount: outcome === "incomplete" ? 0 : 1,
        });
        return ctx.storage.store(
          new Blob(["audio"], {
            type: "application/vnd.curiogarden.account-audio",
          }),
        );
      });
      await expect(claimExport(exportId)).resolves.toEqual({ claimed: false });
      const job = await t.query(
        internal.articleExports.getArticleAudioExportInternal,
        { exportId },
      );
      const producedTtsCacheKey =
        outcome === "fallback"
          ? ariaMetadata.ttsCacheKey
          : metadata.ttsCacheKey;
      const completion = {
        exportId,
        owner,
        storageId,
        expectedViewerTokenIdentifier: "issuer|owner-a",
        byteLength: 5,
        producedTtsCacheKey,
        narrationHash: job!.narrationHash!,
      };
      if (outcome === "changed") {
        await t.run((ctx) =>
          ctx.db.patch(job!.articleId, { summary: "New text" }),
        );
      }
      const result = await t.mutation(
        internal.articleExports.completeArticleAudioExport,
        completion,
      );
      if (outcome === "incomplete" || outcome === "changed") {
        expect(result.completed).toBe(false);
        return;
      }
      expect(result.completed).toBe(true);
      expect(
        await account().query(api.articleExports.getArticleAudioExportById, {
          exportId,
          ttsCacheKey: metadata.ttsCacheKey,
        }),
      ).toMatchObject({
        access: "owner",
        status: "ready",
        audioUrl: null,
        producedTtsCacheKey,
      });
      expect(
        await t.mutation(
          internal.articleExports.completeArticleAudioExport,
          completion,
        ),
      ).toEqual({ completed: true });
      expect((await start(0, "browser-b", "owner-a")).reused).toBe(
        outcome === "fallback",
      );
    },
  );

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
    await expect(claimExport(first.exportId)).resolves.toMatchObject({
      claimed: true,
    });
    await expect(claimExport(second.exportId)).resolves.toEqual({
      claimed: false,
    });
    const independent = await start(0, "browser-a", "owner-b");
    await expect(claimExport(independent.exportId)).resolves.toMatchObject({
      claimed: true,
    });
    await expect(completeExport(first.exportId)).resolves.toEqual({
      completed: true,
    });
    await expect(claimExport(second.exportId)).resolves.toMatchObject({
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
    await expect(
      claimExport(expired.exportId, "aria:replacement"),
    ).resolves.toMatchObject({
      claimed: true,
    });
    await expect(
      t.mutation(internal.articleExports.updateArticleAudioExportProgress, {
        exportId: expired.exportId,
        owner: "aria:worker",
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
    await expect(claimExport(first.exportId)).resolves.toMatchObject({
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
    await expect(claimExport(expired.exportId)).resolves.toMatchObject({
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
    await expect(claimExport(second.exportId)).resolves.toMatchObject({
      claimed: true,
    });
    await expect(completeExport(first.exportId)).resolves.toMatchObject({
      completed: false,
    });
  });

  it("resurfaces active exports without changing their lease or place in line", async () => {
    const { t, start, claimExport, completeExport } = await setup();
    const recent = () =>
      t.query(api.articleExports.getRecentArticleAudioExports, {
        clientId: "browser-a",
        expectedAccess: { kind: "guest" },
        limit: 5,
      });
    const read = (exportId: Id<"articleAudioExports">) =>
      t.query(internal.articleExports.getArticleAudioExportInternal, {
        exportId,
      });

    for (let i = 3; i < 8; i++) {
      const ready = await start(i);
      await claimExport(ready.exportId);
      await completeExport(ready.exportId);
    }
    const running = await start(0);
    await claimExport(running.exportId);
    const queued = await start(1);
    const later = await start(2);
    vi.setSystemTime(Date.now() + 1_000);
    for (let i = 3; i < 8; i++) await start(i);
    expect((await recent()).map((job) => job.status)).toEqual(
      Array(5).fill("ready"),
    );

    for (const [index, job, status] of [
      [1, queued, "queued"],
      [0, running, "running"],
    ] as const) {
      const before = await read(job.exportId);
      vi.setSystemTime(Date.now() + 1_000);
      await expect(start(index)).resolves.toMatchObject({
        exportId: job.exportId,
        status,
        reused: true,
      });
      expect((await recent())[0]).toMatchObject({ _id: job.exportId, status });
      await expect(read(job.exportId)).resolves.toEqual({
        ...before,
        updatedAt: Date.now(),
      });
    }
    await expect(claimExport(queued.exportId)).resolves.toEqual({
      claimed: false,
    });
    await completeExport(running.exportId);
    await expect(claimExport(later.exportId)).resolves.toEqual({
      claimed: false,
    });
    await expect(claimExport(queued.exportId)).resolves.toMatchObject({
      claimed: true,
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
  it("rejects a stale voice request with a refresh instruction and pins new and retried episodes to Aria", async () => {
    const { t, account, articles, add, retry, immediateWorkers } =
      await setup();
    const ttsMetadata = marinMetadata;
    await expect(
      account().action(api.personalPlaylist.addViewerPlaylistEpisodeBySlug, {
        slug: articles[0].slug,
        ttsMetadata,
      }),
    ).rejects.toMatchObject({ data: expect.stringMatching(/refresh/i) });
    expect(await immediateWorkers()).toHaveLength(0);

    const { episodeId } = await add(0);
    const read = () =>
      t.query(internal.personalPlaylist.getPersonalPlaylistEpisodeInternal, {
        episodeId,
      });
    const aria = { provider: "edge", voiceId: "en-US-AriaNeural" };
    await expect(read()).resolves.toMatchObject({
      requestedTtsMetadata: aria,
      viewerTokenIdentifier: "issuer|owner-a",
    });
    await t.run((ctx) =>
      ctx.db.patch(episodeId, {
        status: "failed",
        requestedTtsMetadata: ttsMetadata,
      }),
    );
    await expect(
      account().mutation(api.personalPlaylist.retryViewerPlaylistEpisode, {
        episodeId,
        ttsMetadata,
      }),
    ).rejects.toMatchObject({ data: expect.stringMatching(/refresh/i) });
    await expect(read()).resolves.toMatchObject({ status: "failed" });
    await expect(retry(episodeId)).resolves.toEqual({ queued: true });
    await expect(read()).resolves.toMatchObject({
      _id: episodeId,
      requestedTtsMetadata: aria,
      status: "queued",
    });
  });

  it("claims a stranded episode once in Aria, resetting stale progress while preserving the current queue order", async () => {
    const { t, account, add, immediateWorkers } = await setup();
    const first = await add(0);
    const second = await add(1);
    const { episodeId } = second;
    await account().mutation(api.personalPlaylist.moveViewerPlaylistEpisode, {
      episodeId,
      direction: "up",
    });
    await t.run((ctx) =>
      ctx.db.patch(episodeId, {
        status: "running",
        stage: "packaging",
        leaseOwner: "abandoned",
        leaseExpiresAt: Date.now(),
        requestedTtsMetadata: marinMetadata,
        completedSectionCount: 14,
        sectionCount: 14,
        narrationHash: "old",
      }),
    );
    const claim = (owner: string) =>
      t.mutation(
        internal.personalPlaylist.markViewerPlaylistEpisodeRunningInternal,
        { episodeId, owner },
      );
    await expect(claim("old-worker")).resolves.toMatchObject({
      claimed: false,
    });
    await expect(
      t.mutation(internal.personalPlaylist.failViewerPlaylistEpisodeInternal, {
        episodeId,
        owner: "abandoned",
        lastError: "Too late",
      }),
    ).resolves.toEqual({ failed: false });

    const attempts = await Promise.all([claim("aria:one"), claim("aria:two")]);
    expect(attempts.filter(({ claimed }) => claimed)).toHaveLength(1);
    const resumed = await t.query(
      internal.personalPlaylist.getPersonalPlaylistEpisodeInternal,
      { episodeId },
    );
    expect(resumed).toMatchObject({
      _id: episodeId,
      status: "running",
      stage: "rendering_audio",
      position: 0,
      viewerTokenIdentifier: "issuer|owner-a",
      completedSectionCount: 0,
      sectionCount: 1,
      requestedTtsMetadata: { provider: "edge", voiceId: "en-US-AriaNeural" },
    });
    expect(resumed?.narrationHash).not.toBe("old");
    const watchdogs = await t.run((ctx) =>
      ctx.db.system.query("_scheduled_functions").collect(),
    );
    expect(
      watchdogs.filter(
        (job) =>
          job.name ===
            getFunctionName(
              internal.personalPlaylist.processViewerPlaylistEpisode,
            ) && job.scheduledTime >= resumed!.leaseExpiresAt!,
      ),
    ).toHaveLength(1);
    const beforeFailure = await immediateWorkers();
    await t.mutation(
      internal.personalPlaylist.failViewerPlaylistEpisodeInternal,
      {
        episodeId,
        owner: resumed!.leaseOwner!,
        lastError: "Unavailable",
      },
    );
    expect(
      (await immediateWorkers()).slice(beforeFailure.length),
    ).toMatchObject([{ args: [{ episodeId: first.episodeId }] }]);
  });

  it("repairs only stranded playlist heads once without reviving removed, deleted, or failed work", async () => {
    const { t, add, account, immediateWorkers, remove } = await setup();
    const queued = await add(0);
    await add(1);
    const expired = await add(2, "owner-b");
    await add(3, "owner-b");
    const live = await add(4, "owner-c");
    await add(5, "owner-c");
    const failed = await add(6, "owner-d");
    const removed = await add(7);
    await remove(removed.episodeId);
    await add(8, "owner-e");
    await account("owner-e").mutation(
      api.accountDeletion.initiateAccountDeletion,
      {
        clerkUserId: "owner-e",
      },
    );
    await t.run(async (ctx) => {
      await ctx.db.patch(expired.episodeId, {
        status: "running",
        leaseOwner: "gone",
      });
      await ctx.db.patch(live.episodeId, {
        status: "running",
        leaseOwner: "legacy",
        leaseExpiresAt: Date.now() + 60_000,
      });
      await ctx.db.patch(failed.episodeId, { status: "failed" });
    });

    const before = await immediateWorkers();
    const repair = internal.personalPlaylist.recoverPersonalPlaylistEpisodes;
    await Promise.all([t.mutation(repair, {}), t.mutation(repair, {})]);
    for (const job of (await immediateWorkers()).slice(before.length)) {
      if (job.name === getFunctionName(repair))
        await t.mutation(repair, job.args[0]);
    }
    const woke = (await immediateWorkers())
      .slice(before.length)
      .filter(
        (job) =>
          job.name ===
          getFunctionName(
            internal.personalPlaylist.processViewerPlaylistEpisode,
          ),
      );
    expect(woke.map((job) => job.args[0].episodeId)).toEqual([
      queued.episodeId,
      expired.episodeId,
    ]);
    await expect(
      t.query(internal.personalPlaylist.getPersonalPlaylistEpisodeInternal, {
        episodeId: live.episodeId,
      }),
    ).resolves.toMatchObject({ status: "running", leaseOwner: "legacy" });
    await expect(
      account("owner-d").query(
        api.personalPlaylist.listViewerPlaylistEpisodes,
        {},
      ),
    ).resolves.toMatchObject([{ _id: failed.episodeId, status: "failed" }]);
  });

  it.each([
    "wrong account",
    "wrong voice",
    "wrong storage type",
    "short upload",
    "missing track",
    "source changed",
  ] as const)(
    "keeps an invalid playlist completion out of the private feed after %s",
    async (fault) => {
      const { t, account, add, claimEpisode, completeEpisode } = await setup();
      const { episodeId } = await add(0);
      await claimEpisode(episodeId);
      await expect(completeEpisode(episodeId, fault)).resolves.toMatchObject({
        completed: false,
      });
      const { feedToken } = await account().query(
        api.personalPlaylist.getViewerFeedState,
        {},
      );
      await expect(
        t.query(api.personalPlaylist.getFeedEpisodesByToken, {
          feedToken: feedToken!,
        }),
      ).resolves.toMatchObject({ episodes: [] });
    },
  );

  it("never hands out a feed token or changes the playlist while accounts disagree", async () => {
    const { account, add } = await setup();
    const { episodeId } = await add(0);
    const viewer = account();
    const dashboard = api.personalPlaylist;
    const before = await viewer.query(dashboard.getViewerFeedState, {});
    const switched = { expectedUserId: "owner-b" };
    await expect(
      viewer.query(dashboard.getViewerFeedState, switched),
    ).resolves.toMatchObject({ feedToken: null });
    await expect(
      viewer.query(dashboard.listViewerPlaylistEpisodes, switched),
    ).resolves.toEqual([]);
    await expect(
      viewer.mutation(dashboard.rotateViewerFeedToken, switched),
    ).rejects.toThrow(/refresh/i);
    await expect(
      viewer.mutation(dashboard.revokeViewerFeedToken, switched),
    ).rejects.toThrow(/refresh/i);
    await expect(
      viewer.action(dashboard.addViewerPlaylistEpisodeBySlug, {
        ...switched,
        slug: "article-1",
      }),
    ).rejects.toThrow(/refresh/i);
    await expect(
      viewer.mutation(dashboard.removeViewerPlaylistEpisode, {
        ...switched,
        episodeId,
      }),
    ).rejects.toThrow(/refresh/i);
    await expect(
      viewer.query(dashboard.getViewerFeedState, {}),
    ).resolves.toEqual(before);
    await expect(
      viewer.query(dashboard.listViewerPlaylistEpisodes, {}),
    ).resolves.toMatchObject([{ _id: episodeId }]);
  });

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
