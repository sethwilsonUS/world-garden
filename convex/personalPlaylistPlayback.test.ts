import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestConvex } from "../test-utils/convex";
import { edgeMp3, edgeSpeechResponse } from "../test-utils/edge-tts-audio";
import { createPersonalFeedMediaReadAttestation } from "../lib/personal-feed-media-attestation";
import { ARTICLE_SECTION_NARRATION_VERSION } from "../lib/section-narration";
import { createTestSection } from "../lib/test-section-narration";
import { readTtsRequest } from "../lib/tts-request-attestation";
import { TTS_AI_COST_SOURCE_HEADER } from "../lib/tts-source-attestation";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const privateAudio = "application/vnd.curiogarden.account-audio";
const marin = {
  provider: "openai",
  model: "gpt-4o-mini-tts",
  voiceId: "marin",
  promptVersion: "curio-warm-narrator-v1",
  ttsNormVersion: "ttsNorm:3",
  ttsCacheKey:
    "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3",
} as const;

const setup = async () => {
  const t = createTestConvex();
  const owner = t.withIdentity({
    subject: "reader",
    tokenIdentifier: "issuer|reader",
  });
  const other = t.withIdentity({
    subject: "other",
    tokenIdentifier: "issuer|other",
  });
  const articleId = await t.run(async (ctx) => {
    const common = {
      language: "en",
      revisionId: "1",
      narrationVersion: ARTICLE_SECTION_NARRATION_VERSION,
      lastFetchedAt: Date.now(),
    };
    await ctx.db.insert("articles", {
      ...common,
      title: "Bree",
      slug: "bree",
      wikiPageId: "1",
      summary: "Bree was home to both hobbits and men.",
      sections: [],
    });
    return ctx.db.insert("articles", {
      ...common,
      title: "The Shire",
      slug: "shire",
      wikiPageId: "2",
      summary: "The Shire was home to hobbits.",
      sections: [
        createTestSection({
          title: "Eastfarthing",
          content: "The Marish lay in the Eastfarthing.",
        }),
        createTestSection({
          wikiSectionIndex: "2",
          title: "Westfarthing",
          content: "Hobbiton lay in the Westfarthing.",
        }),
      ],
    });
  });

  const add = (slug: string) =>
    owner.action(api.personalPlaylist.addViewerPlaylistEpisodeBySlug, { slug });
  const read = (episodeId: Id<"personalPlaylistEpisodes">) =>
    t.query(internal.personalPlaylist.getPersonalPlaylistEpisodeInternal, {
      episodeId,
    });
  const process = (episodeId: Id<"personalPlaylistEpisodes">) =>
    t.action(internal.personalPlaylist.processViewerPlaylistEpisode, {
      episodeId,
      baseUrl: "https://untrusted.example",
    });
  const feed = (feedToken: string) =>
    t.query(api.personalPlaylist.getFeedEpisodesByToken, { feedToken });
  const media = async (feedToken: string, episodeId: string) =>
    t.mutation(api.personalPlaylist.getEpisodeForPersonalFeedServer, {
      feedToken,
      episodeId,
      attestation: await createPersonalFeedMediaReadAttestation({
        feedToken,
        episodeId,
      }),
    });
  const files = new Map<string, Blob>();
  const uploaded = vi.fn<(storageId: Id<"_storage">) => Promise<void>>();
  const speech: Request[] = [];
  const frames: Uint8Array<ArrayBuffer>[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.href === "https://example.com/api/article/shire/artwork") {
      return new Response("shire-cover", {
        headers: { "Content-Type": "image/jpeg" },
      });
    }
    if (url.href === "https://example.com/api/tts") {
      speech.push(new Request(input, init));
      const bytes = edgeMp3();
      bytes[100] = speech.length;
      frames.push(bytes);
      return edgeSpeechResponse(bytes);
    }
    if (url.pathname === "/api/storage/upload" && init?.method === "POST") {
      const body = await new Response(init.body, {
        headers: init.headers,
      }).blob();
      const storageId = await t.run((ctx) => ctx.storage.store(body));
      const storedUrl = await t.run((ctx) => ctx.storage.getUrl(storageId));
      if (storedUrl) files.set(storedUrl, body);
      if (body.type === privateAudio) await uploaded(storageId);
      return Response.json({ storageId });
    }
    const clip = files.get(input);
    if (clip) return new Response(clip);
    throw new Error("Unexpected request to " + url.pathname);
  });
  return {
    t,
    owner,
    other,
    articleId,
    add,
    read,
    process,
    feed,
    media,
    files,
    frames,
    speech,
    uploaded,
  };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("AUDIO_GENERATION_BASE_URL", "https://example.com");
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "test-only");
  vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-GuyNeural");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Personal Playlist playback", () => {
  it.each(["removal", "account deletion"])(
    "discards the combined upload after %s and cannot resurrect the episode",
    async (event) => {
      const { t, owner, add, process, read, feed, media, uploaded, speech } =
        await setup();
      const { episodeId } = await add("shire");
      const { feedToken } = await owner.query(
        api.personalPlaylist.getViewerFeedState,
        {},
      );
      if (!feedToken) throw new Error("Missing subscription");
      uploaded.mockImplementationOnce(async () => {
        if (event === "removal") {
          await owner.mutation(
            api.personalPlaylist.removeViewerPlaylistEpisode,
            { episodeId },
          );
        } else {
          await owner.mutation(api.accountDeletion.initiateAccountDeletion, {
            clerkUserId: "reader",
          });
        }
      });
      await process(episodeId);
      expect(uploaded).toHaveBeenCalledOnce();
      const [orphan] = uploaded.mock.calls[0];
      await expect(
        t.run((ctx) => ctx.storage.getUrl(orphan)),
      ).resolves.toBeNull();
      vi.setSystemTime(Date.now() + 10 * 60_000);
      await expect(
        t.mutation(internal.personalPlaylist.recoverPersonalPlaylistEpisodes, {
          status: "running",
        }),
      ).resolves.toMatchObject({ scheduled: 0 });
      await process(episodeId);
      expect(speech).toHaveLength(3);
      await expect(media(feedToken, episodeId)).resolves.toBeNull();
      if (event === "removal") {
        await expect(feed(feedToken)).resolves.toMatchObject({ episodes: [] });
        await expect(add("shire")).resolves.toMatchObject({
          episodeId,
          status: "queued",
        });
        await process(episodeId);
        expect(speech).toHaveLength(3);
        await expect(read(episodeId)).resolves.toMatchObject({
          status: "ready",
          voiceId: "en-US-AriaNeural",
        });
        await expect(media(feedToken, episodeId)).resolves.toMatchObject({
          title: "The Shire",
        });
      } else {
        await expect(feed(feedToken)).resolves.toBeNull();
        await expect(add("shire")).rejects.toThrow(
          "ACCOUNT_DELETION_IN_PROGRESS",
        );
      }
    },
  );

  it("keeps a lost packaging response private and retries with the saved sections", async () => {
    const { t, owner, add, process, read, uploaded, speech, feed } =
      await setup();
    const { episodeId } = await add("shire");
    const { feedToken } = await owner.query(
      api.personalPlaylist.getViewerFeedState,
      {},
    );
    uploaded.mockRejectedValueOnce(
      new Error("[CONVEX] POST https://example.test/storage?token=secret"),
    );
    await process(episodeId);
    const failed = await read(episodeId);
    expect(failed).toMatchObject({
      status: "failed",
      completedSectionCount: 3,
      lastError: "Episode generation failed. Retry when ready.",
    });
    expect(failed?.storageId).toBeUndefined();
    await expect(feed(feedToken!)).resolves.toMatchObject({ episodes: [] });
    await owner.mutation(api.personalPlaylist.retryViewerPlaylistEpisode, {
      episodeId,
    });
    await process(episodeId);
    const committed = uploaded.mock.calls[1][0];
    await expect(read(episodeId)).resolves.toMatchObject({
      status: "ready",
      storageId: committed,
    });
    expect(speech).toHaveLength(3);
    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    await t.mutation(
      internal.accountOwnedStorage.sweepAccountOwnedStorageOrphans,
      { continuation: false },
    );
    await expect(
      t.run((ctx) => ctx.storage.getUrl(uploaded.mock.calls[0][0])),
    ).resolves.toBeNull();
    await expect(
      t.run((ctx) => ctx.storage.getUrl(committed)),
    ).resolves.toBeTruthy();
  });

  it("does not resurrect a removed upload when the same episode is re-added before it returns", async () => {
    const { t, owner, add, process, read, uploaded, speech } = await setup();
    const { episodeId } = await add("shire");
    uploaded.mockImplementationOnce(async () => {
      await owner.mutation(api.personalPlaylist.removeViewerPlaylistEpisode, {
        episodeId,
      });
      await add("shire");
    });
    await process(episodeId);
    await expect(read(episodeId)).resolves.toMatchObject({ status: "queued" });
    await expect(
      t.run((ctx) => ctx.storage.getUrl(uploaded.mock.calls[0][0])),
    ).resolves.toBeNull();
    await process(episodeId);
    await expect(read(episodeId)).resolves.toMatchObject({
      status: "ready",
      storageId: uploaded.mock.calls[1][0],
    });
    expect(speech).toHaveLength(3);
  });

  it("keeps the episode ID when narration changes and reuses only the unchanged public tracks", async () => {
    const { t, articleId, add, read, process, speech, uploaded } =
      await setup();
    const { episodeId } = await add("shire");
    await process(episodeId);
    const [first] = uploaded.mock.calls[0];
    await t.run((ctx) =>
      ctx.db.patch(articleId, { summary: "A different introduction." }),
    );
    await expect(add("shire")).resolves.toMatchObject({
      episodeId,
      status: "queued",
    });
    const queued = await read(episodeId);
    expect(queued?.voiceId).toBeUndefined();
    expect(queued?.audioVariants).toBeUndefined();
    expect(queued?.storageId).toBeUndefined();
    await expect(t.run((ctx) => ctx.storage.getUrl(first))).resolves.toBeNull();
    await process(episodeId);
    expect(speech).toHaveLength(4);
    await expect(read(episodeId)).resolves.toMatchObject({
      status: "ready",
      storageId: uploaded.mock.calls[1][0],
      voiceId: "en-US-AriaNeural",
    });
  });

  it("reports a missing source and immediately wakes the next episode", async () => {
    const { t, articleId, add, read, process, speech } = await setup();
    const { episodeId } = await add("shire");
    const next = await add("bree");
    await t.run((ctx) => ctx.db.delete(articleId));
    const pending = () =>
      t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const before = await pending();
    await process(episodeId);
    await expect(read(episodeId)).resolves.toMatchObject({ status: "failed" });
    expect((await pending()).slice(before.length)).toMatchObject([
      { args: [{ episodeId: next.episodeId }] },
    ]);
    expect(speech).toHaveLength(0);
  });

  it("hands off a live legacy rendering error once and leaves any subsequent Aria failure for explicit Retry", async () => {
    const { t, add, read, owner, process, speech } = await setup();
    const { episodeId } = await add("shire");
    await t.run((ctx) =>
      ctx.db.patch(episodeId, {
        status: "running",
        stage: "rendering_audio",
        completedSectionCount: 2,
        requestedTtsMetadata: marin,
        leaseOwner: "legacy",
        leaseExpiresAt: Date.now() + 60_000,
      }),
    );
    const fail = (worker: string) =>
      t.mutation(internal.personalPlaylist.failViewerPlaylistEpisodeInternal, {
        episodeId,
        owner: worker,
        lastError: "Narrator unavailable",
      });
    const pending = () =>
      t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const before = await pending();
    await fail("wrong-owner");
    await expect(read(episodeId)).resolves.toMatchObject({
      leaseOwner: "legacy",
    });
    await fail("legacy");
    await fail("legacy");
    await expect(read(episodeId)).resolves.toMatchObject({
      status: "queued",
      stage: "queued",
      completedSectionCount: 0,
      requestedTtsMetadata: { voiceId: "en-US-AriaNeural" },
    });
    expect((await pending()).slice(before.length)).toMatchObject([
      { args: [{ episodeId }] },
    ]);
    await t.mutation(
      internal.personalPlaylist.markViewerPlaylistEpisodeRunningInternal,
      { episodeId, owner: "aria:current" },
    );
    const progress = (completedSectionCount: number) =>
      t.mutation(
        internal.personalPlaylist.updateViewerPlaylistEpisodeProgressInternal,
        {
          episodeId,
          owner: "aria:current",
          completedSectionCount,
          sectionCount: 3,
          stage: "rendering_audio",
        },
      );
    await expect(progress(2)).resolves.toEqual({ updated: true });
    await expect(progress(1)).resolves.toEqual({ updated: false });
    await fail("legacy");
    await expect(read(episodeId)).resolves.toMatchObject({
      leaseOwner: "aria:current",
    });
    await fail("aria:current");
    await process(episodeId);
    expect(speech).toHaveLength(0);
    await expect(read(episodeId)).resolves.toMatchObject({ status: "failed" });
    await owner.mutation(api.personalPlaylist.retryViewerPlaylistEpisode, {
      episodeId,
    });
    await process(episodeId);
    await expect(read(episodeId)).resolves.toMatchObject({
      status: "ready",
      voiceId: "en-US-AriaNeural",
    });
  });

  it("lets an already-live legacy lease finish across its old restart and rejects incomplete progress", async () => {
    const { t, add, read, process, speech } = await setup();
    const { episodeId } = await add("shire");
    const owner = "before-deploy";
    await t.run((ctx) =>
      ctx.db.patch(episodeId, {
        status: "running",
        stage: "rendering_audio",
        completedSectionCount: 1,
        requestedTtsMetadata: marin,
        leaseOwner: owner,
        leaseExpiresAt: Date.now() + 60_000,
      }),
    );
    await process(episodeId);
    expect(speech).toHaveLength(0);
    const progress = (
      completedSectionCount: number,
      stage: "packaging" | "rendering_audio",
      sectionCount = 3,
    ) =>
      t.mutation(
        internal.personalPlaylist.updateViewerPlaylistEpisodeProgressInternal,
        {
          episodeId,
          owner,
          completedSectionCount,
          sectionCount,
          stage,
        },
      );
    await expect(progress(2, "packaging")).resolves.toEqual({ updated: false });
    await expect(progress(2, "packaging", 2)).resolves.toEqual({
      updated: false,
    });
    await expect(progress(2, "rendering_audio")).resolves.toEqual({
      updated: true,
    });
    await expect(progress(1, "rendering_audio")).resolves.toEqual({
      updated: true,
    });
    vi.setSystemTime(Date.now() + 65_000);
    await process(episodeId);
    expect(speech).toHaveLength(0);
    await expect(progress(3, "packaging")).resolves.toEqual({ updated: true });
    const record = await read(episodeId);
    if (!record?.narrationHash) throw new Error("Missing article hash");
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["original"], { type: privateAudio })),
    );
    const completion = {
      episodeId,
      owner,
      storageId,
      ...marin,
      narrationHash: record.narrationHash,
      durationSeconds: 5,
      byteLength: 8,
      viewerTokenIdentifier: record.viewerTokenIdentifier,
    };
    const complete =
      internal.personalPlaylist.completeViewerPlaylistEpisodeInternal;
    await expect(t.mutation(complete, completion)).resolves.toEqual({
      completed: true,
    });
    await expect(t.mutation(complete, completion)).resolves.toEqual({
      completed: true,
    });
    await expect(
      t.mutation(complete, { ...completion, byteLength: 7 }),
    ).resolves.toEqual({ completed: false });
    await expect(read(episodeId)).resolves.toMatchObject({
      status: "ready",
      ...marin,
    });
  });

  it("protects the replacement worker’s upload from late cleanup, then sweeps only abandoned private files", async () => {
    const { t, add, read } = await setup();
    const { episodeId } = await add("shire");
    const viewerTokenIdentifier = "issuer|reader";
    const claim = (owner: string) =>
      t.mutation(
        internal.personalPlaylist.markViewerPlaylistEpisodeRunningInternal,
        {
          episodeId,
          owner,
        },
      );
    const upload = (text: string) =>
      t.run((ctx) =>
        ctx.storage.store(new Blob([text], { type: privateAudio })),
      );
    const reserve = (owner: string, storageId: Id<"_storage">) =>
      t.mutation(
        internal.personalPlaylist.registerViewerPlaylistEpisodeStorageInternal,
        {
          episodeId,
          viewerTokenIdentifier,
          owner,
          storageId,
        },
      );
    const exists = (storageId: Id<"_storage">) =>
      t.run((ctx) => ctx.storage.getUrl(storageId));

    await claim("aria:abandoned");
    const abandoned = await upload("abandoned");
    await expect(reserve("aria:abandoned", abandoned)).resolves.toEqual({
      registered: true,
    });
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await claim("aria:replacement");
    const replacement = await upload("replacement");
    await expect(reserve("aria:replacement", replacement)).resolves.toEqual({
      registered: true,
    });
    await expect(reserve("aria:abandoned", replacement)).resolves.toEqual({
      registered: false,
    });
    await expect(exists(replacement)).resolves.toBeTruthy();

    const published = await upload("published");
    const variant = await upload("variant");
    await t.run(async (ctx) => {
      await ctx.db.patch(episodeId, {
        status: "ready",
        storageId: published,
        audioVariants: [
          { storageId: variant, ...marin, createdAt: Date.now() },
        ],
      });
      await ctx.db.insert("accountOwnedStorage", {
        viewerTokenIdentifier,
        storageId: variant,
        kind: "personal_playlist_episode",
        parentId: episodeId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });
    const another = await add("bree");
    for (const storageId of [variant, published]) {
      await expect(
        t.mutation(
          internal.personalPlaylist.discardViewerPlaylistEpisodeStorageInternal,
          {
            episodeId: another.episodeId,
            viewerTokenIdentifier,
            storageId,
          },
        ),
      ).resolves.toMatchObject({ discarded: false });
    }
    vi.setSystemTime(Date.now() + 3 * 3_600_000);
    await t.mutation(
      internal.accountOwnedStorage.sweepAccountOwnedStorageOrphans,
      { continuation: false },
    );
    await expect(exists(abandoned)).resolves.toBeNull();
    await expect(exists(replacement)).resolves.toBeNull();
    await expect(exists(published)).resolves.toBeTruthy();
    await expect(exists(variant)).resolves.toBeTruthy();
    await expect(read(episodeId)).resolves.toMatchObject({
      status: "ready",
      storageId: published,
    });
  });

  it("publishes all Aria tracks with artwork beside a Marin recording on the same private subscription", async () => {
    const {
      t,
      owner,
      other,
      add,
      read,
      process,
      feed,
      media,
      files,
      frames,
      speech,
    } = await setup();
    const older = await add("bree");
    const { feedToken } = await owner.query(
      api.personalPlaylist.getViewerFeedState,
      {},
    );
    if (!feedToken) throw new Error("Missing original subscription");
    const original = await t.run(async (ctx) => {
      const storageId = await ctx.storage.store(
        new Blob(["original"], { type: privateAudio }),
      );
      await ctx.db.patch(older.episodeId, {
        status: "ready",
        stage: undefined,
        storageId,
        byteLength: 8,
        durationSeconds: 2,
        requestedTtsMetadata: marin,
        ...marin,
        audioVariants: [{ ...marin, storageId, createdAt: Date.now() }],
      });
      return ctx.storage.getUrl(storageId);
    });
    const originalEpisode = await read(older.episodeId);
    vi.setSystemTime(Date.now() + 30_000);
    await expect(add("bree")).resolves.toMatchObject({
      episodeId: older.episodeId,
      status: "ready",
      shouldSchedule: false,
    });
    await expect(read(older.episodeId)).resolves.toEqual(originalEpisode);
    const { episodeId } = await add("shire");
    await t.run((ctx) =>
      ctx.db.patch(episodeId, { requestedTtsMetadata: marin }),
    );
    await process(episodeId);

    await expect(read(episodeId)).resolves.toMatchObject({
      status: "ready",
      provider: "edge",
      voiceId: "en-US-AriaNeural",
      completedSectionCount: 3,
      sectionCount: 3,
      viewerTokenIdentifier: "issuer|reader",
    });
    expect(speech).toHaveLength(3);
    for (const request of speech) {
      expect(request.headers.get(TTS_AI_COST_SOURCE_HEADER)).toBe(
        "personal_playlist",
      );
      expect(await readTtsRequest(request, "/api/tts")).toMatchObject({
        body: { provider: "edge", voiceId: "en-US-AriaNeural" },
      });
    }
    const rss = await feed(feedToken);
    expect(rss?.episodes.map((episode) => episode._id)).toEqual([
      older.episodeId,
      episodeId,
    ]);
    expect(JSON.stringify(rss)).not.toMatch(/audioUrl|storageId|convex.cloud/);
    await expect(read(older.episodeId)).resolves.toMatchObject({
      ...marin,
      requestedTtsMetadata: marin,
      audioVariants: [expect.objectContaining(marin)],
    });
    await expect(media(feedToken, older.episodeId)).resolves.toMatchObject({
      audioUrl: original,
    });
    const stream = await media(feedToken, episodeId);
    const audio = stream && files.get(stream.audioUrl);
    if (!audio) throw new Error("Missing private audio");
    expect(audio.type).toBe(privateAudio);
    const bytes = new Uint8Array(await audio.arrayBuffer());
    expect(bytes.slice(-864)).toEqual(
      new Uint8Array([...frames[0], ...frames[1], ...frames[2]]),
    );
    const tags = new TextDecoder()
      .decode(bytes.slice(0, -864))
      .replaceAll("\0", "");
    expect(tags).toContain("Curio Garden Personal Playlist");
    expect(tags).toContain("shire-cover");

    await expect(
      other.query(api.personalPlaylist.listViewerPlaylistEpisodes, {}),
    ).resolves.toEqual([]);
    const otherFeed = await other.mutation(
      api.personalPlaylist.rotateViewerFeedToken,
      {},
    );
    await expect(media(otherFeed.feedToken!, episodeId)).resolves.toBeNull();
    const rotated = await owner.mutation(
      api.personalPlaylist.rotateViewerFeedToken,
      {},
    );
    await expect(media(feedToken, episodeId)).resolves.toBeNull();
    await expect(feed(feedToken)).resolves.toBeNull();
    await expect(media(rotated.feedToken!, episodeId)).resolves.toEqual(stream);
    await owner.mutation(api.personalPlaylist.revokeViewerFeedToken, {});
    await expect(media(rotated.feedToken!, episodeId)).resolves.toBeNull();
    await expect(feed(rotated.feedToken!)).resolves.toBeNull();
  });
});
