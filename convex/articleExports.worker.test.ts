import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestConvex } from "../test-utils/convex";
import { edgeMp3, edgeSpeechResponse } from "../test-utils/edge-tts-audio";
import { createTestSection } from "../lib/test-section-narration";
import { ARTICLE_SECTION_NARRATION_VERSION } from "../lib/section-narration";
import { createArticleAudioExportReadAttestation } from "../lib/article-audio-export-attestation";
import { readTtsRequest } from "../lib/tts-request-attestation";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const aria = "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3";
const guest = { kind: "guest" } as const;
const owner = { kind: "owner", userId: "owner" } as const;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "test-requests");
  vi.stubEnv("LOCAL_MODE", "false");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const setup = async () => {
  const t = createTestConvex();
  const articleId = await t.run((ctx) =>
    ctx.db.insert("articles", {
      wikiPageId: "7",
      title: "The Shire",
      slug: "The_Shire",
      language: "en",
      revisionId: "20",
      narrationVersion: ARTICLE_SECTION_NARRATION_VERSION,
      lastFetchedAt: Date.now(),
      summary: "Hobbits lived in the Shire.",
      sections: [
        createTestSection({
          title: "Westfarthing",
          content: "Hobbiton lay in the Westfarthing.",
        }),
        createTestSection({
          title: "Eastfarthing",
          content: "The Eastfarthing included the Marish.",
        }),
      ],
    }),
  );
  const account = t.withIdentity({
    subject: owner.userId,
    tokenIdentifier: "issuer|owner",
  });
  const start = (
    expectedAccess: typeof guest | typeof owner,
    clientId = "browser",
  ) =>
    (expectedAccess.kind === "owner" ? account : t).mutation(
      api.articleExports.startArticleAudioExport,
      {
        articleId,
        expectedAccess,
        clientId,
      },
    );
  const process = (exportId: Id<"articleAudioExports">) =>
    t.action(internal.articleExports.processArticleAudioExport, { exportId });
  const expectRecording = async (
    exportId: Id<"articleAudioExports">,
    clips: number[],
  ) => {
    const row = await t.query(
      internal.articleExports.getArticleAudioExportInternal,
      { exportId },
    );
    expect(row?.status).toBe("ready");
    const file = await t.run(async (ctx) =>
      (await ctx.storage.get(row!.storageId!))!.arrayBuffer(),
    );
    const expected = new Uint8Array(
      clips.flatMap((id) => {
        const bytes = edgeMp3();
        bytes[40] = id;
        return [...bytes];
      }),
    );
    expect(new Uint8Array(file).slice(-expected.length)).toEqual(expected);
  };
  const stored = new Map<string, Blob>();
  const spoken: string[] = [];
  const faults: {
    stopAfterTag?: boolean;
    beforeRegistration?: () => Promise<unknown>;
    beforeSectionSave?: () => Promise<void>;
    transfer?:
      | "interrupted"
      | "short"
      | "corrupt"
      | "bad voice"
      | "truncated generation"
      | "damaged during packaging"
      | "sensitive upload error"
      | "upload failure";
  } = {};
  let packaging = false;
  const network = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/artwork")) {
      return new Response("art", { headers: { "Content-Type": "image/jpeg" } });
    }
    if (url.endsWith("/api/tts")) {
      const verified = await readTtsRequest(new Request(url, init), "/api/tts");
      if ("response" in verified) return verified.response;
      expect(verified.body.expectedTtsCacheKey).toBe(aria);
      spoken.push(verified.body.text);
      const bytes = edgeMp3();
      bytes[40] = spoken.length;
      if (faults.transfer === "truncated generation")
        return edgeSpeechResponse(bytes.slice(0, -1));
      const response = edgeSpeechResponse(bytes);
      if (faults.transfer === "bad voice")
        response.headers.set("X-Curio-TTS-Voice", "marin");
      return response;
    }
    if (url.includes("/api/storage/upload?")) {
      const type = new Headers(init?.headers).get("content-type")!;
      const body = init?.body;
      if (
        body instanceof ReadableStream &&
        faults.transfer === "sensitive upload error"
      ) {
        throw new Error(
          "error sending request for url (https://internal.test/api/storage?token=private)",
        );
      }
      let blob: Blob;
      if (body instanceof ReadableStream) packaging = true;
      if (body instanceof Blob) blob = body;
      else if (body instanceof ReadableStream && faults.stopAfterTag) {
        const { value } = await body.getReader().read();
        blob = new Blob([value], { type });
        await setImmediate();
      } else {
        blob = new Blob([await new Response(body).arrayBuffer()], { type });
      }
      if (
        body instanceof ReadableStream &&
        faults.transfer === "upload failure"
      ) {
        return new Response(null, { status: 502 });
      }
      const { storageId, storageUrl } = await t.run(async (ctx) => {
        const storageId = await ctx.storage.store(blob);
        return { storageId, storageUrl: await ctx.storage.getUrl(storageId) };
      });
      stored.set(storageUrl!, blob);
      if (body instanceof ReadableStream) {
        packaging = false;
        await faults.beforeRegistration?.();
      } else if (body instanceof Blob) await faults.beforeSectionSave?.();
      return Response.json({ storageId });
    }
    const clip = stored.get(url);
    if (clip) {
      const bytes = new Uint8Array(await clip.arrayBuffer());
      if (
        bytes[40] === 2 &&
        (faults.transfer === "corrupt" ||
          (packaging && faults.transfer === "damaged during packaging"))
      ) {
        return new Response(bytes.slice(0, -1));
      }
      if (bytes[40] === 2 && faults.transfer === "interrupted") {
        let sent = false;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (sent)
                controller.error(
                  new Error("Interrupted after apparent final frame"),
                );
              else controller.enqueue(bytes);
              sent = true;
            },
          }),
        );
      }
      if (bytes[40] === 2 && faults.transfer === "short") {
        return new Response(bytes, {
          headers: { "Content-Length": String(bytes.length * 2) },
        });
      }
      return new Response(clip);
    }
    throw new Error("Unexpected request");
  });
  vi.stubGlobal("fetch", network);
  return {
    t,
    account,
    start,
    process,
    spoken,
    faults,
    stored,
    expectRecording,
  };
};

describe("Aria export worker", () => {
  it("shares only section clips across a guest and private download", async () => {
    const { t, account, start, process, spoken, stored } = await setup();
    const browser = await start(guest);
    await process(browser.exportId);
    const member = await start(owner);
    await process(member.exportId);
    const read = { exportId: member.exportId, ttsCacheKey: aria };
    expect(
      await t.query(api.articleExports.getArticleAudioExportById, read),
    ).toBeNull();
    expect(
      await account.query(api.articleExports.getArticleAudioExportById, read),
    ).toMatchObject({
      status: "ready",
      access: "owner",
      audioUrl: null,
      producedTtsCacheKey: aria,
    });
    const signed = {
      ...read,
      attestation: await createArticleAudioExportReadAttestation(read),
    };
    const own = await account.mutation(
      api.articleExports.getArticleAudioExportForServer,
      signed,
    );
    expect(
      await t.mutation(
        api.articleExports.getArticleAudioExportForServer,
        signed,
      ),
    ).toBeNull();
    const linked = await t.query(api.articleExports.getArticleAudioExportById, {
      exportId: browser.exportId,
      ttsCacheKey: aria,
    });
    expect(linked).toMatchObject({
      status: "ready",
      access: "guest",
      producedTtsCacheKey: aria,
    });
    for (const url of [own?.audioUrl, linked?.audioUrl]) {
      const file = stored.get(url!);
      const audio = new Uint8Array(await file!.arrayBuffer()).slice(-864);
      expect([audio[40], audio[328], audio[616]]).toEqual([1, 2, 3]);
    }
    expect(spoken).toEqual([
      expect.stringContaining("Hobbits"),
      expect.stringContaining("Hobbiton"),
      expect.stringContaining("Marish"),
    ]);
  });

  it("streams the verified winners when another worker wins every section save", async () => {
    const { t, start, process, spoken, faults, expectRecording } =
      await setup();
    const browser = await start(guest);
    const member = await start(owner);
    // Both saw a cold cache. Let the private worker finish between the
    // guest's first upload and its attempt to publish the first clip.
    faults.beforeSectionSave = async () => {
      faults.beforeSectionSave = undefined;
      await process(member.exportId);
    };
    await process(browser.exportId);
    await expectRecording(member.exportId, [2, 3, 4]);
    await expectRecording(browser.exportId, [2, 3, 4]);
    // The three discarded uploads are gone. A fresh export reuses the
    // private worker's winning clips without synthesizing any more audio.
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(5);
    const other = await start(guest, "other-browser");
    await process(other.exportId);
    await expectRecording(other.exportId, [2, 3, 4]);
    expect(spoken).toHaveLength(6);
  });

  it("replaces a demonstrably corrupt middle clip and reuses the verified repair", async () => {
    const { start, process, spoken, faults, expectRecording } = await setup();
    const job = await start(guest);
    await process(job.exportId);
    faults.transfer = "corrupt";
    const member = await start(owner);
    await process(member.exportId);
    await expectRecording(member.exportId, [1, 4, 3]);
    const other = await start(guest, "new-browser");
    await process(other.exportId);
    expect(spoken).toHaveLength(4);
    expect(spoken[3]).toBe(spoken[1]);
  });

  it("discards a stopped upload containing only the ID3 tag after all clips are prepared", async () => {
    const { t, account, start, process, spoken, faults } = await setup();
    const warm = await start(guest);
    await process(warm.exportId);
    faults.stopAfterTag = true;
    const { exportId } = await start(owner);
    await process(exportId);
    const status = await account.query(
      api.articleExports.getArticleAudioExportById,
      { exportId, ttsCacheKey: aria },
    );
    expect(status).toMatchObject({
      status: "failed",
      audioUrl: null,
      completedSectionCount: 3,
    });
    expect(spoken).toHaveLength(3);
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(4);
  });

  it.each(["damaged during packaging", "sensitive upload error"] as const)(
    "fails safely on %s and retries with the complete shared clips",
    async (fault) => {
      const { t, account, start, process, faults, spoken, expectRecording } =
        await setup();
      const { exportId } = await start(owner);
      faults.transfer = fault;
      await process(exportId);
      const failed = await t.run((ctx) => ctx.db.get(exportId));
      expect(failed?.status).toBe("failed");
      expect(failed?.lastError).not.toMatch(/https?:|api\/storage|private/i);
      expect(failed?.storageId).toBeUndefined();
      expect(
        await t.run((ctx) => ctx.db.system.query("_storage").collect()),
      ).toHaveLength(3);
      faults.transfer = undefined;
      const retry = await account.mutation(
        api.articleExports.startArticleAudioExport,
        {
          articleId: failed!.articleId,
          retryExportId: exportId,
          clientId: "browser",
          expectedAccess: owner,
        },
      );
      expect(retry.exportId).toBe(exportId);
      await process(exportId);
      await expectRecording(exportId, [1, 2, 3]);
      expect(spoken).toHaveLength(3);
    },
  );

  it.each([
    "bad voice",
    "truncated generation",
    "interrupted",
    "short",
    "upload failure",
  ] as const)("does not publish after %s", async (fault) => {
    const { t, account, start, process, faults, spoken } = await setup();
    const cached = fault === "interrupted" || fault === "short";
    if (cached) await process((await start(guest)).exportId);
    faults.transfer = fault;
    const { exportId } = await start(owner);
    await process(exportId);
    expect(
      await account.query(api.articleExports.getArticleAudioExportById, {
        exportId,
        ttsCacheKey: aria,
      }),
    ).toMatchObject({ status: "failed", audioUrl: null });
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(cached ? 4 : fault === "upload failure" ? 3 : 0);
    expect(spoken).toHaveLength(cached || fault === "upload failure" ? 3 : 1);
  });

  it.each(["deletion", "dismissal", "expiry", "source change"] as const)(
    "discards only the combined upload when %s wins just before registration",
    async (race) => {
      const { t, account, start, process, faults } = await setup();
      const { exportId } = await start(owner);
      faults.beforeRegistration = async () => {
        if (race === "deletion") {
          await account.mutation(api.accountDeletion.initiateAccountDeletion, {
            clerkUserId: owner.userId,
          });
        } else if (race === "dismissal") {
          await account.mutation(api.articleExports.dismissArticleAudioExport, {
            clientId: "browser",
            expectedAccess: owner,
            exportId,
          });
        } else if (race === "expiry") {
          vi.setSystemTime(Date.now() + 11 * 60_000);
        } else {
          await t.run(async (ctx) => {
            const row = await ctx.db.get(exportId);
            await ctx.db.patch(row!.articleId, {
              summary: "The text changed.",
            });
          });
        }
      };
      await process(exportId);
      const row = await t.query(
        internal.articleExports.getArticleAudioExportInternal,
        { exportId },
      );
      expect(row?.status).not.toBe("ready");
      expect(row?.storageId).toBeUndefined();
      const files = await t.run((ctx) =>
        ctx.db.system.query("_storage").collect(),
      );
      expect(files.map((file) => file.size)).toEqual([288, 288, 288]);
    },
  );

  it("sweeps a crashed worker’s abandoned guest and registered private uploads only", async () => {
    const { t, start, process } = await setup();
    const browser = await start(guest);
    await process(browser.exportId);
    const member = await start(owner);
    const lease = { exportId: member.exportId, owner: "aria:crashed" };
    await t.mutation(
      internal.articleExports.markArticleAudioExportRunning,
      lease,
    );
    const { abandonedGuest, abandonedOwned } = await t.run(async (ctx) => {
      const published = await ctx.db.get(browser.exportId);
      const file = await ctx.db.system.get("_storage", published!.storageId!);
      return {
        abandonedGuest: await ctx.storage.store(
          new Blob(["unused"], { type: file!.contentType }),
        ),
        abandonedOwned: await ctx.storage.store(
          new Blob(["private"], {
            type: "application/vnd.curiogarden.account-audio",
          }),
        ),
      };
    });
    await expect(
      t.mutation(internal.articleExports.registerArticleAudioExportUpload, {
        ...lease,
        storageId: abandonedOwned,
      }),
    ).resolves.toMatchObject({ registered: true });
    vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
    await t.mutation(
      internal.accountOwnedStorage.sweepAccountOwnedStorageOrphans,
      { continuation: false },
    );
    const files = await t.run((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    expect(files.map((file) => file._id)).not.toContain(abandonedGuest);
    expect(files.map((file) => file._id)).not.toContain(abandonedOwned);
    expect(files).toHaveLength(4);
    await process(member.exportId);
    const ready = await t.query(
      internal.articleExports.getArticleAudioExportInternal,
      { exportId: member.exportId },
    );
    expect(ready?.status).toBe("ready");
    // Even an incomplete historical ledger cannot make published audio orphaned.
    await t.run(async (ctx) => {
      const ledger = await ctx.db
        .query("accountOwnedStorage")
        .withIndex("by_storageId", (q) => q.eq("storageId", ready!.storageId!))
        .unique();
      await ctx.db.delete(ledger!._id);
    });
    vi.setSystemTime(Date.now() + 3 * 60 * 60_000);
    await t.mutation(
      internal.accountOwnedStorage.sweepAccountOwnedStorageOrphans,
      { continuation: false },
    );
    expect(
      await t.run((ctx) => ctx.storage.getUrl(ready!.storageId!)),
    ).toBeTruthy();
  });

  it("protects shared clips and another export’s download from stale cleanup", async () => {
    const { t, start, process } = await setup();
    const job = await start(guest);
    await process(job.exportId);
    const member = await start(owner);
    const files = await t.run((ctx) =>
      ctx.db.system.query("_storage").collect(),
    );
    for (const file of files) {
      await expect(
        t.mutation(internal.articleExports.discardArticleAudioExportUpload, {
          exportId: member.exportId,
          storageId: file._id,
        }),
      ).resolves.toMatchObject({ discarded: false, referenced: true });
    }
    expect(
      await t.run((ctx) => ctx.db.system.query("_storage").collect()),
    ).toHaveLength(4);
  });

  it.each(["personal_playlist_episode", "article_audio_export"] as const)(
    "preserves the same account’s upload for another %s job",
    async (kind) => {
      const { t, start } = await setup();
      const { exportId } = await start(owner);
      const storageId = await t.run((ctx) =>
        ctx.storage.store(
          new Blob(["audio"], {
            type: "application/vnd.curiogarden.account-audio",
          }),
        ),
      );
      await t.mutation(internal.accountDeletion.registerAccountOwnedStorage, {
        kind,
        viewerTokenIdentifier: "issuer|owner",
        storageId,
        parentId: "other-job",
      });
      await expect(
        t.mutation(internal.articleExports.discardArticleAudioExportUpload, {
          exportId,
          storageId,
          expectedViewerTokenIdentifier: "issuer|owner",
        }),
      ).resolves.toEqual({ discarded: false, referenced: true });
      expect(await t.run((ctx) => ctx.storage.getUrl(storageId))).toBeTruthy();
    },
  );
});
