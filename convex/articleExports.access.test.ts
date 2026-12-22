import { afterEach, describe, expect, it, vi } from "vitest";
import type { Doc, Id } from "./_generated/dataModel";
import { createAccountDeletionQueryChain } from "../test-utils/account-deletion-stubs";
import { registeredInvoker } from "./testing/registeredFunctions";
import { buildArticleNarrationHash } from "../lib/section-narration";
import {
  dismissArticleAudioExport,
  getArticleAudioExportById,
  getArticleAudioExportDownloadIdentity,
  getArticleAudioExportForServer,
  getRecentArticleAudioExports,
  startArticleAudioExport,
} from "./articleExports";

import {
  createServerAttestation,
  type ServerAttestation,
} from "../lib/server-attestation";
import { createArticleAudioExportReadAttestation } from "../lib/article-audio-export-attestation";

afterEach(() => {
  vi.unstubAllEnvs();
});

const article = {
  _id: "article-1" as Id<"articles">,
  title: "The Westfarthing",
  slug: "the-westfarthing",
  summary: "An account of the old boundaries of the Shire.",
  sections: [],
};
const browser = "shared-browser";
const guest = { kind: "guest" } as const;
const alice = { kind: "owner", userId: "alice" } as const;
const bob = { kind: "owner", userId: "bob" } as const;
type Viewer = typeof guest | typeof alice | typeof bob;
type Export = Doc<"articleAudioExports">;

const aria = "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3";
const marin =
  "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3";
const recording = (overrides: Partial<Export> = {}): Export => ({
  _id: "recording" as Export["_id"],
  _creationTime: 1,
  articleId: article._id,
  clientId: browser,
  title: article.title,
  slug: article.slug,
  status: "ready",
  storageId: "storage-secret" as Id<"_storage">,
  ttsProvider: "edge",
  ttsCacheKey: aria,
  narrationHash: buildArticleNarrationHash(article),
  sectionCount: 1,
  completedSectionCount: 1,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

// Keep the same rows across sign-ins. The fake index only evaluates equality
// constraints, leaving visibility decisions to the registered functions.
const sharedBrowser = (seed: Export[] = []) => {
  const rows = new Map(seed.map((row) => [row._id, row]));
  const db = {
    normalizeId: (_table: string, id: string) => id,
    get: async (id: string) =>
      id === article._id ? article : (rows.get(id as Export["_id"]) ?? null),
    query: (table: string) => {
      if (table === "accountDeletionRequests") {
        return createAccountDeletionQueryChain();
      }
      if (table === "routeQuotas") {
        return { withIndex: () => ({ first: async () => null }) };
      }
      if (table !== "articleAudioExports") throw new Error(table);
      let candidates = Array.from(rows.values());
      const index = {
        eq: (key: keyof Export, value: unknown) => {
          candidates = candidates.filter((row) => row[key] === value);
          return index;
        },
      };
      const chain = {
        withIndex: (_name: string, apply: (q: typeof index) => unknown) => {
          apply(index);
          return chain;
        },
        collect: async () => candidates,
        filter: () => chain,
        order: () => chain,
        take: async (limit: number) => candidates.slice(0, limit),
      };
      return chain;
    },
    patch: async (id: Export["_id"], fields: Partial<Export>) => {
      const row = rows.get(id);
      if (row) rows.set(id, { ...row, ...fields });
    },
    insert: async (table: string, row: Export) => {
      if (table === "routeQuotas") return "quota";
      const _id = `export-${rows.size + 1}` as Export["_id"];
      rows.set(_id, { ...row, _id });
      return _id;
    },
  };
  const as = (viewer: Viewer) => {
    const ctx = {
      db,
      auth: {
        getUserIdentity: async () =>
          viewer.kind === "guest"
            ? null
            : {
                subject: viewer.userId,
                tokenIdentifier: `https://clerk.example|${viewer.userId}`,
              },
      },
      scheduler: { runAfter: vi.fn() },
      storage: { getUrl: async () => "https://storage.example/storage-secret" },
    };
    const start = (clientId = browser) =>
      registeredInvoker(startArticleAudioExport)(ctx, {
        clientId,
        articleId: article._id,
        expectedAccess: viewer,
      });
    const lookup = (row: Export) =>
      registeredInvoker(getArticleAudioExportDownloadIdentity)(ctx, {
        exportId: row._id,
      });
    const status = (row: Export) =>
      registeredInvoker(getArticleAudioExportById)(ctx, {
        exportId: row._id,
        ttsCacheKey: row.ttsCacheKey!,
      });
    const recent = (expectedAccess: Viewer = viewer, clientId = browser) =>
      registeredInvoker(getRecentArticleAudioExports)(ctx, {
        clientId,
        expectedAccess,
        limit: 10,
      });
    const dismiss = (
      exportId: Export["_id"],
      clientId = browser,
      expectedAccess: Viewer = viewer,
    ) =>
      registeredInvoker(dismissArticleAudioExport)(ctx, {
        exportId,
        clientId,
        expectedAccess,
      });
    const serverRead = (row: Export, attestation: ServerAttestation) =>
      registeredInvoker(getArticleAudioExportForServer)(ctx, {
        exportId: row._id,
        ttsCacheKey: row.ttsCacheKey!,
        attestation,
      });
    return { start, lookup, status, recent, dismiss, serverRead };
  };
  return { as };
};

describe("Article Exports in a shared browser", () => {
  it("only reuses the requesting account’s work or this guest browser’s work", async () => {
    vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-GuyNeural");
    const { as } = sharedBrowser();
    const guestJob = await as(guest).start();
    const aliceJob = await as(alice).start();
    const bobJob = await as(bob).start();

    for (const viewer of [guest, alice, bob]) {
      expect(await as(viewer).recent()).toMatchObject([
        {
          access: viewer.kind,
          ttsProvider: "edge",
          ttsCacheKey: aria,
          requestedTtsMetadata: { voiceId: "en-US-AriaNeural" },
        },
      ]);
    }
    expect(guestJob).toMatchObject({ access: "guest", reused: false });
    expect(aliceJob).toMatchObject({ access: "owner", reused: false });
    expect(bobJob).toMatchObject({ access: "owner", reused: false });
    expect(
      new Set([guestJob.exportId, aliceJob.exportId, bobJob.exportId]).size,
    ).toBe(3);
    expect(await as(guest).start()).toMatchObject({
      exportId: guestJob.exportId,
      reused: true,
    });
    expect(await as(guest).start("another-browser")).toMatchObject({
      reused: false,
    });
    expect(await as(alice).start("another-browser")).toMatchObject({
      exportId: aliceJob.exportId,
      reused: true,
    });
  });

  it.each([
    { description: "owned Edge", ttsProvider: "edge", ttsCacheKey: aria },
    {
      description: "earlier fallback",
      ttsProvider: "openai",
      ttsCacheKey: marin,
    },
  ])(
    "keeps $description audio private on direct reads",
    async ({ ttsProvider, ttsCacheKey }) => {
      const row = recording({
        ownerTokenIdentifier: "https://clerk.example|alice",
        ttsProvider,
        ttsCacheKey,
        producedTtsCacheKey: aria,
      });
      const { as } = sharedBrowser([row]);
      for (const viewer of [guest, bob]) {
        expect(await as(viewer).lookup(row)).toBeNull();
        expect(await as(viewer).status(row)).toBeNull();
      }
      expect(await as(alice).lookup(row)).toEqual({
        exportId: row._id,
        ttsProvider,
        ttsCacheKey,
        access: "owner",
        ownerUserId: "alice",
      });
      const ownStatus = await as(alice).status(row);
      expect(ownStatus).toMatchObject({
        _id: row._id,
        ttsCacheKey,
        producedTtsCacheKey: aria,
        audioUrl: null,
      });
      expect(JSON.stringify(ownStatus)).not.toContain("storage-secret");
    },
  );

  it.each([
    { ttsProvider: undefined, narrationHash: undefined },
    { ttsProvider: "other" },
    { ttsProvider: "openai", ttsCacheKey: marin, producedTtsCacheKey: aria },
    { access: "owner" as const },
    {
      access: "guest" as const,
      ownerTokenIdentifier: "https://clerk.example|alice",
    },
    { ownerTokenIdentifier: "" },
    { queueKey: "owner:https://clerk.example|alice" },
    { ttsCacheKey: marin },
    { producedTtsCacheKey: marin },
    {
      requestedTtsMetadata: {
        provider: "openai" as const,
        model: "gpt-4o-mini-tts",
        voiceId: "marin",
        promptVersion: "curio-warm-narrator-v1",
        ttsNormVersion: "ttsNorm:3",
        ttsCacheKey: marin,
      },
    },
  ])("denies ambiguous export %j", async (overrides) => {
    const row = recording(overrides);
    const { as } = sharedBrowser([row]);
    for (const viewer of [guest, alice]) {
      expect(await as(viewer).lookup(row)).toBeNull();
      expect(await as(viewer).status(row)).toBeNull();
    }
  });

  it("keeps an ownerless legacy Edge link playable across sign-ins", async () => {
    const row = recording();
    const { as } = sharedBrowser([row]);
    for (const viewer of [guest, alice, bob]) {
      expect(await as(viewer).lookup(row)).toMatchObject({ access: "guest" });
      expect(await as(viewer).status(row)).toMatchObject({
        audioUrl: "https://storage.example/storage-secret",
      });
    }
  });

  it("shows the owner’s fresh recordings across voices but only offers compatible work for reuse", async () => {
    const ownerTokenIdentifier = "https://clerk.example|alice";
    const oldMarin = recording({
      _id: "old-marin" as Export["_id"],
      ownerTokenIdentifier,
      ttsProvider: "openai",
      ttsCacheKey: marin,
      updatedAt: 3,
    });
    const fallback = recording({
      ...oldMarin,
      _id: "fallback" as Export["_id"],
      producedTtsCacheKey: aria,
      updatedAt: 2,
    });
    const edge = recording({
      _id: "owned-edge" as Export["_id"],
      ownerTokenIdentifier,
      access: "owner",
    });
    const guestRow = recording();
    const changed = recording({
      ...oldMarin,
      _id: "changed" as Export["_id"],
      narrationHash: "previous-text",
    });
    const dismissed = recording({
      ...oldMarin,
      _id: "dismissed" as Export["_id"],
      dismissedAt: 10,
    });
    const { as } = sharedBrowser([
      oldMarin,
      fallback,
      edge,
      guestRow,
      changed,
      dismissed,
    ]);
    expect(await as(guest).recent()).toMatchObject([{ _id: guestRow._id }]);
    const history = await as(alice).recent(alice, "another-browser");
    expect(history).toMatchObject([
      {
        _id: oldMarin._id,
        access: "owner",
        ttsCacheKey: marin,
        matchesCurrentRequest: false,
      },
      {
        _id: fallback._id,
        ttsCacheKey: marin,
        producedTtsCacheKey: aria,
        matchesCurrentRequest: true,
      },
      { _id: edge._id, access: "owner", matchesCurrentRequest: true },
    ]);
    expect(await as(alice).start()).toMatchObject({
      exportId: fallback._id,
      reused: true,
      access: "owner",
    });
    expect(JSON.stringify(history)).not.toContain("storage-secret");
    expect(await as(bob).recent()).toEqual([]);
    expect(await as(alice).recent(bob)).toEqual([]);
    expect(await as(guest).recent(alice)).toEqual([]);
    expect(await as(alice).lookup(changed)).toBeNull();
    expect(await as(alice).status(changed)).toBeNull();
    expect(await as(alice).lookup(dismissed)).toMatchObject({
      exportId: dismissed._id,
    });
    expect(await as(alice).lookup(fallback)).toMatchObject({
      ttsCacheKey: marin,
    });
  });

  it("restricts dismissal to the active account or the originating guest browser", async () => {
    const { as } = sharedBrowser();
    const guestJob = await as(guest).start();
    const aliceJob = await as(alice).start();
    expect(await as(guest).dismiss(aliceJob.exportId)).toEqual({
      dismissed: false,
    });
    expect(await as(guest).dismiss(guestJob.exportId, "other")).toEqual({
      dismissed: false,
    });
    expect(await as(bob).dismiss(aliceJob.exportId)).toEqual({
      dismissed: false,
    });
    expect(await as(alice).dismiss(guestJob.exportId)).toEqual({
      dismissed: false,
    });
    await expect(
      as(alice).dismiss(aliceJob.exportId, browser, bob),
    ).rejects.toThrow(/refresh/i);
    expect(await as(alice).recent()).toMatchObject([
      { _id: aliceJob.exportId },
    ]);
    expect(await as(alice).dismiss(aliceJob.exportId, "other")).toEqual({
      dismissed: true,
    });
    expect(await as(alice).recent()).toEqual([]);
    expect(await as(alice).start()).toMatchObject({ reused: false });
    expect(await as(guest).recent()).toMatchObject([
      { _id: guestJob.exportId },
    ]);
    expect(await as(guest).dismiss(guestJob.exportId)).toEqual({
      dismissed: true,
    });
    expect(await as(guest).recent()).toEqual([]);
  });

  it.each([undefined, marin, aria])(
    "allows the earlier server to proxy a legacy OpenAI request for its owner (produced %s)",
    async (producedTtsCacheKey) => {
      const secret = "test-only";
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", secret);
      const row = recording({
        ownerTokenIdentifier: "https://clerk.example|alice",
        ttsProvider: "openai",
        ttsCacheKey: marin,
        producedTtsCacheKey,
      });
      const { as } = sharedBrowser([row]);
      const priorRead = await createServerAttestation({
        secret,
        scope: "article-audio-export:read",
        payload: [row._id, marin],
      });
      expect(await as(guest).serverRead(row, priorRead)).toBeNull();
      expect(await as(bob).serverRead(row, priorRead)).toBeNull();
      expect(await as(alice).serverRead(row, priorRead)).toEqual({
        _id: row._id,
        title: row.title,
        status: "ready",
        access: "owner",
        ttsProvider: "openai",
        audioUrl: "https://storage.example/storage-secret",
      });
      expect(await as(alice).status(row)).toMatchObject({ audioUrl: null });
    },
  );

  it.each([
    { access: "owner" as const },
    { access: "guest" as const },
    { ownerTokenIdentifier: undefined },
    { ttsProvider: "edge" },
    { ttsProvider: undefined },
    { queueKey: "client:shared-browser" },
    { narrationHash: "old-article" },
    { producedTtsCacheKey: "unrecognized" },
  ])(
    "denies legacy server reads for an ineligible record %j",
    async (overrides) => {
      const secret = "test-only";
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", secret);
      const row = recording({
        ownerTokenIdentifier: "https://clerk.example|alice",
        ttsProvider: "openai",
        ttsCacheKey: marin,
        ...overrides,
      });
      const { as } = sharedBrowser([row]);
      const priorRead = await createServerAttestation({
        secret,
        scope: "article-audio-export:read",
        payload: [row._id, marin],
      });
      expect(await as(alice).serverRead(row, priorRead)).toBeNull();
    },
  );

  it("requires both the owner and a current server read attestation for private Edge files", async () => {
    const secret = "test-only";
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", secret);
    const row = recording({
      ownerTokenIdentifier: "https://clerk.example|alice",
    });
    const { as } = sharedBrowser([row]);
    const olderServer = await createServerAttestation({
      secret,
      scope: "article-audio-export:read",
      payload: [row._id, aria],
    });
    await expect(as(alice).serverRead(row, olderServer)).rejects.toThrow(
      /attestation/,
    );
    const current = await createArticleAudioExportReadAttestation({
      exportId: row._id,
      ttsCacheKey: aria,
    });
    expect(await as(guest).serverRead(row, current)).toBeNull();
    expect(await as(bob).serverRead(row, current)).toBeNull();
    expect(await as(alice).serverRead(row, current)).toMatchObject({
      _id: row._id,
      access: "owner",
      audioUrl: "https://storage.example/storage-secret",
    });
  });

  it("keeps private storage details in worker failures out of the browser", async () => {
    const row = recording({
      ownerTokenIdentifier: "https://clerk.example|alice",
      status: "failed",
      storageId: undefined,
      lastError: "Saving https://storage.example/storage-secret failed.",
    });
    const { as } = sharedBrowser([row]);
    const status = await as(alice).status(row);
    const history = await as(alice).recent();
    expect(status).toMatchObject({ status: "failed" });
    expect(history).toMatchObject([{ status: "failed" }]);
    expect(JSON.stringify([status, history])).not.toContain("storage-secret");
  });

  it("does not offer a ready export without a stored recording", async () => {
    const row = recording({ storageId: undefined });
    const { as } = sharedBrowser([row]);
    expect(await as(guest).recent()).toEqual([]);
    expect(await as(guest).lookup(row)).toBeNull();
    expect(await as(guest).status(row)).toBeNull();
    expect(await as(guest).start()).toMatchObject({ reused: false });
  });

  it("brings a reused recording back into recent downloads under the original link", async () => {
    const ready = recording();
    const newer = Array.from({ length: 4 }, (_, i) =>
      recording({
        _id: `later-attempt-${i}` as Export["_id"],
        updatedAt: i + 5,
        status: "failed",
        storageId: undefined,
      }),
    );
    const { as } = sharedBrowser([...newer, ready]);
    expect(
      (await as(guest).recent()).slice(0, 4).map((job) => job._id),
    ).not.toContain(ready._id);
    expect(await as(guest).start()).toMatchObject({
      reused: true,
      exportId: ready._id,
    });
    expect((await as(guest).recent())[0]).toMatchObject({
      _id: ready._id,
      status: "ready",
      createdAt: ready.createdAt,
      ttsCacheKey: aria,
    });
  });
});
