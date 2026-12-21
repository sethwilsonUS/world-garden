import { invokeRegistered } from "@/convex/testing/registeredFunctions";
import type { RegisteredQuery, RegisteredMutation } from "convex/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as audio from "@/convex/audio";
import * as podcast from "@/convex/podcast";
import { POST as syncFeatured } from "../podcast/featured/sync/route";
import { GET as featured } from "../podcast/featured/cron/route";
import { GET as feed } from "../podcast/featured.xml/route";
import { GET as media } from "../podcast/media/[episodeId]/route";
import * as pictureOfDay from "@/convex/pictureOfDay";
import { GET as picture } from "../picture-of-day/audio/cron/route";
import { buildArticleNarrationTracks } from "@/lib/section-narration";
import { readTtsRequest } from "@/lib/tts-request-attestation";
import { resolveTtsAiCostSource } from "@/lib/tts-source-attestation";
import { edgeMp3, edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import { POST as listen } from "../article/audio/section/route";
import { GET as warm } from "./audio-warm/cron/route";

const auth = vi.hoisted(() => vi.fn());
vi.mock("next/og", () => ({
  ImageResponse: class extends Response {
    constructor() {
      super(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
          "base64",
        ),
      );
    }
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => task(),
}));

const origin = "https://curiogarden.org";
const deployment = "https://test.convex.cloud";
const article = {
  _id: "article-1",
  title: "Gondolin",
  wikiPageId: "123",
  revisionId: "456",
  narrationVersion: 1,
  summary: "The hidden city lay within a ring of mountains.",
  sections: [
    {
      title: "History",
      level: 2,
      content:
        "The builders raised seven gates to guard the only road into the valley.",
    },
  ],
};
const snapshot = {
  feedDate: "2026-12-21",
  data: {
    tfa: { title: article.title, wikiPageId: article.wikiPageId },
    pictureOfDay: {
      pictureKey: "File:Hoverfly.jpg",
      title: "File:Hoverfly.jpg",
      description: "A hoverfly feeding on wildflowers.",
      artist: "Alvesgaspar",
      credit: "Own work",
      license: { type: "CC BY-SA 3.0" },
    },
    trending: [],
    didYouKnow: [],
    inTheNews: [],
    onThisDay: [],
  },
};

const interruptedSpeech = () =>
  edgeSpeechResponse(
    new ReadableStream({
      start(controller) {
        controller.enqueue(edgeMp3().slice(0, 144));
      },
      pull(controller) {
        controller.error(new Error("lost audio stream"));
      },
    }),
  );

const runWarm = async () =>
  (
    await warm(
      new NextRequest(origin + "/api/featured/audio-warm/cron", {
        headers: { authorization: "Bearer test-cron" },
      }),
    )
  ).json();

const runPicture = async () =>
  picture(
    new NextRequest(origin + "/api/picture-of-day/audio/cron", {
      headers: { authorization: "Bearer test-cron" },
    }),
  );

const runFeatured = async () =>
  featured(
    new NextRequest(origin + "/api/podcast/featured/cron", {
      headers: { authorization: "Bearer test-cron" },
    }),
  );

const getFeed = async () =>
  (await feed(new NextRequest(origin + "/api/podcast/featured.xml"))).text();

const modules: Record<string, Record<string, unknown>> = {
  audio,
  pictureOfDay,
  podcast,
};

// Exercise real Convex cache handlers, signatures, HTTP clients and speech
// validation. The fixture has one article and in-memory file storage.
const serveDailyAudio = () => {
  type Row = Record<string, unknown>;
  const tables = new Map<string, Row[]>();
  const currentArticle = structuredClone(article);
  const files = new Map<string, Blob>();
  let nextFile = 1;
  const quotas: string[] = [];
  const speech = vi.fn<(text: string) => Promise<Response>>(async () =>
    edgeSpeechResponse(),
  );
  const sources: string[] = [];
  const readFile = vi.fn(async (id: string) => {
    const file = files.get(id);
    return file ? new Response(file) : new Response(null, { status: 404 });
  });
  const ctx = {
    db: {
      get: async (id: string, articleId?: string) =>
        (articleId ?? id) === article._id
          ? currentArticle
          : ([...tables.values()].flat().find((row) => row._id === id) ?? null),
      system: {
        get: async (_table: string, id: string) => {
          const file = files.get(id);
          return file && { size: file.size, contentType: file.type };
        },
      },
      query: (table: string) => ({
        collect: async () => tables.get(table) ?? [],
        withIndex: () => ({
          collect: async () => tables.get(table) ?? [],
          first: async () => tables.get(table)?.[0] ?? null,
        }),
      }),
      insert: async (table: string, row: Row) => {
        const rows = tables.get(table) ?? [];
        const _id = table + "-" + rows.length;
        rows.push({ ...row, _id });
        tables.set(table, rows);
        return _id;
      },
      patch: async (id: string, patch: Row) => {
        const row = [...tables.values()].flat().find((row) => row._id === id);
        if (!row) throw new Error("Unknown record " + id);
        Object.assign(row, patch);
      },
    },
    storage: {
      generateUploadUrl: async () => deployment + "/upload",
      getUrl: async (id: string) =>
        files.has(id) ? deployment + "/files/" + id : null,
    },
  };
  const convex = async (path: string, args: Record<string, unknown>) => {
    switch (path) {
      case "rateLimits:consumeRouteQuota": {
        const key = String(args.key);
        quotas.push(key);
        return {
          allowed: !key.includes("article-section-audio"),
          resetAt: Date.now() + 600_000,
        };
      }
      case "today:getTodaySnapshotByDate":
        return snapshot;
      case "podcast:getPodcastShowAsset":
        return { version: 1, artworkUrl: "https://cdn.test/show.jpg" };
      case "articles:fetchAndCacheBySlug":
      case "articles:fetchAndCache":
      case "articles:getBySlug":
        return currentArticle;
    }
    const [module, name] = path.split(":");
    const operation = modules[module]?.[name] as
      | RegisteredQuery<"public", Row, unknown>
      | RegisteredMutation<"public", Row, unknown>;
    return invokeRegistered(operation, ctx, args);
  };
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(deployment + "/api/")) {
        const { path, args } = JSON.parse(String(init?.body));
        return Response.json({
          status: "success",
          value: await convex(path, args[0]),
        });
      }
      if (url === origin + "/api/tts") {
        const request = new Request(url, init);
        const result = await readTtsRequest(request, "/api/tts");
        if ("response" in result) return result.response;
        sources.push(await resolveTtsAiCostSource(request.headers));
        return speech(result.body.text);
      }
      if (url === deployment + "/upload" && init?.body instanceof Blob) {
        const storageId = "file-" + nextFile++;
        files.set(storageId, init.body);
        return Response.json({ storageId });
      }
      if (url.startsWith(deployment + "/files/")) {
        return readFile(url.slice((deployment + "/files/").length));
      }
      throw new Error("Unexpected fetch to " + url);
    },
  );
  return { quotas, speech, sources, files, currentArticle, readFile };
};

describe("scheduled daily audio", () => {
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", deployment);
    vi.stubEnv("AUDIO_GENERATION_BASE_URL", origin);
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", origin);
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
    vi.stubEnv("LOCAL_MODE", "false");
    vi.stubEnv("HOMEPAGE_AUDIO_WARM_ENABLED", "true");
    vi.stubEnv("CRON_SECRET", "test-cron");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "test-server");
    vi.stubEnv("AI_COST_LEDGER_MODE", "off");
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("warms Aria once for guests and signed-in readers at the interactive limit", async () => {
    const { quotas, sources } = serveDailyAudio();
    vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-JennyNeural");
    expect(await runWarm()).toMatchObject({
      generated: 1,
      reused: 0,
      failures: [],
    });
    expect(await runWarm()).toMatchObject({
      generated: 0,
      reused: 1,
      failed: 0,
    });
    vi.stubEnv("EDGE_TTS_VOICE_ID", "");
    const { sectionKey, sourceHash } = buildArticleNarrationTracks(article)[0];
    for (const userId of [null, "reader-1"]) {
      auth.mockResolvedValue({ userId, getToken: async () => "test-token" });
      const response = await listen(
        new NextRequest(origin + "/api/article/audio/section", {
          method: "POST",
          headers: userId ? { cookie: "__session=test-reader" } : undefined,
          body: JSON.stringify({
            slug: article.title,
            sectionKey,
            sourceHash,
            provider: "edge",
          }),
        }),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Curio-TTS-Voice")).toBe(
        "en-US-AriaNeural",
      );
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(edgeMp3());
    }
    expect(sources).toEqual(["featured_audio_warm"]);
    expect(quotas).toEqual(
      Array(2).fill(
        expect.stringContaining("homepage-article-summary-audio-warm"),
      ),
    );
  });

  it("keeps every speech frame and all Commons attribution through both Picture runs", async () => {
    const { sources, speech } = serveDailyAudio();
    vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-JennyNeural");
    const raw = edgeMp3();
    raw.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0], 96);
    speech.mockImplementation(async () => edgeSpeechResponse(raw));
    const created = await runPicture();
    expect(created.status).toBe(201);
    const first = await created.json();
    expect(first.audio).toMatchObject({
      status: "ready",
      voiceId: "en-US-AriaNeural",
    });
    const recording = new Uint8Array(
      await (await fetch(first.audio.audioUrl)).arrayBuffer(),
    );
    expect(recording.length).toBe(first.audio.byteLength);
    expect(recording.slice(-288)).toEqual(raw);
    expect(speech.mock.calls[0][0]).toContain("Artist: Alvesgaspar.");
    expect(speech.mock.calls[0][0]).toContain("License: CC BY-SA 3.0.");
    const repeat = await runPicture();
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({
      status: "already_exists",
      audio: first.audio,
    });
    expect(sources).toEqual(["picture_of_day"]);
  });

  it("repairs a damaged frame in a tagged Picture recording even when the byte count still matches", async () => {
    const { sources, files } = serveDailyAudio();
    const first = await (await runPicture()).json();
    const bytes = new Uint8Array(
      await (await fetch(first.audio.audioUrl)).arrayBuffer(),
    );
    bytes[bytes.length - 144] = 0;
    files.set(first.audio.storageId, new Blob([bytes], { type: "audio/mpeg" }));
    const repair = await runPicture();
    expect(repair.status).toBe(201);
    const { audio } = await repair.json();
    expect(audio._id).toBe(first.audio._id);
    expect(audio.storageId).not.toBe(first.audio.storageId);
    expect(
      new Uint8Array(await (await fetch(audio.audioUrl)).arrayBuffer()).slice(
        -288,
      ),
    ).toEqual(edgeMp3());
    expect(sources).toEqual(["picture_of_day", "picture_of_day"]);
  });

  it("publishes one complete Featured enclosure for both scheduled runs", async () => {
    const { speech, sources } = serveDailyAudio();
    vi.stubEnv("EDGE_TTS_VOICE_ID", "en-US-JennyNeural");
    const summary = edgeMp3();
    const section = edgeMp3();
    section[90] = 4;
    speech
      .mockResolvedValueOnce(edgeSpeechResponse(summary))
      .mockResolvedValueOnce(edgeSpeechResponse(section));
    const created = await runFeatured();
    expect(created.status).toBe(201);
    const { episode } = await created.json();
    expect(episode).toMatchObject({
      status: "ready",
      voiceId: "en-US-AriaNeural",
    });
    const xml = await getFeed();
    expect(xml).toContain("Source: Wikipedia revision 456");
    expect(xml).toContain(episode.artworkUrl);
    const url = origin + "/api/podcast/media/" + episode._id;
    expect(xml).toContain(
      `<enclosure url="${url}" type="audio/mpeg" length="${episode.byteLength}"`,
    );
    const download = await media(new NextRequest(url + "?download=1"), {
      params: Promise.resolve({ episodeId: episode._id }),
    });
    expect(download.status).toBe(200);
    const bytes = new Uint8Array(await download.arrayBuffer());
    expect(bytes.length).toBe(episode.byteLength);
    expect(new TextDecoder().decode(bytes)).toContain("APIC");
    expect(bytes.slice(-576)).toEqual(new Uint8Array([...summary, ...section]));
    const repeat = await runFeatured();
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({
      status: "already_exists",
      episode,
    });
    expect(await getFeed()).toBe(xml);
    expect(sources).toEqual(["featured_podcast", "featured_podcast"]);
  });

  it("preserves frame data that resembles an ID3 tag on artwork-only refresh", async () => {
    const { speech } = serveDailyAudio();
    const raw = edgeMp3();
    raw.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0], 96);
    speech.mockImplementation(async () => edgeSpeechResponse(raw));
    const { episode } = await (await runFeatured()).json();
    const refresh = await syncFeatured(
      new NextRequest(origin + "/api/podcast/featured/sync", {
        method: "POST",
        headers: { authorization: "Bearer test-cron" },
        body: JSON.stringify({ force: true, regenArt: true }),
      }),
    );
    expect(refresh.status).toBe(201);
    const { episode: refreshed } = await refresh.json();
    expect(refreshed._id).toBe(episode._id);
    expect(refreshed.publishedAt).toBe(episode.publishedAt);
    expect(refreshed.artworkStorageId).not.toBe(episode.artworkStorageId);
    expect(refreshed.byteLength).toBe(episode.byteLength);
    const recording = new Uint8Array(
      await (await fetch(refreshed.audioUrl)).arrayBuffer(),
    );
    expect(recording.slice(-576)).toEqual(new Uint8Array([...raw, ...raw]));
    expect((await runFeatured()).status).toBe(200);
    expect(speech).toHaveBeenCalledTimes(2);
  });

  it("repairs a frame-aligned short summary during publication and makes it reusable", async () => {
    const { sources, files, speech } = serveDailyAudio();
    // Store two valid speech chunks as a single summary. Lose exactly one chunk
    // in storage so a frame-only check cannot detect the truncation.
    vi.stubEnv("TTS_MAX_WORDS_PER_REQUEST", "5");
    expect(await runWarm()).toMatchObject({ generated: 1 });
    vi.stubEnv("TTS_MAX_WORDS_PER_REQUEST", "800");
    const [summaryId] = files.keys();
    const first = await (await runFeatured()).json();
    expect(first).toMatchObject({
      generatedSectionCount: 1,
      reusedSectionCount: 1,
    });
    files.delete(first.episode.storageId);
    files.set(summaryId, new Blob([edgeMp3()], { type: "audio/mpeg" }));
    const retry = await runFeatured();
    expect(retry.status).toBe(201);
    expect(await retry.json()).toMatchObject({
      generatedSectionCount: 1,
      reusedSectionCount: 1,
      episode: { _id: first.episode._id, updatedAt: first.episode.updatedAt },
      publication: { repairedExisting: true },
    });
    expect(speech.mock.calls[3][0]).toBe(article.summary);
    expect(await runWarm()).toMatchObject({ reused: 1, generated: 0 });
    expect(sources).toEqual([
      "featured_audio_warm",
      "featured_audio_warm",
      "featured_podcast",
      "featured_podcast",
    ]);
  });

  it("rebuilds a damaged enclosure from intact cached sections without republishing", async () => {
    const { files, sources } = serveDailyAudio();
    const first = await (await runFeatured()).json();
    const bytes = new Uint8Array(
      await (await fetch(first.episode.audioUrl)).arrayBuffer(),
    );
    const broken = bytes.slice();
    broken[broken.length - 144] = 0;
    files.set(
      first.episode.storageId,
      new Blob([broken], { type: "audio/mpeg" }),
    );

    const retry = await runFeatured();
    expect(retry.status).toBe(201);
    const repaired = await retry.json();
    expect(repaired).toMatchObject({
      generatedSectionCount: 0,
      reusedSectionCount: 2,
      episode: {
        _id: first.episode._id,
        publishedAt: first.episode.publishedAt,
        updatedAt: first.episode.updatedAt,
      },
      publication: { repairedExisting: true },
    });
    expect(
      new Uint8Array(
        await (await fetch(repaired.episode.audioUrl)).arrayBuffer(),
      ),
    ).toEqual(bytes);
    expect(sources).toEqual(["featured_podcast", "featured_podcast"]);
  });

  it("does not register interrupted summary speech and retries the cold summary next run", async () => {
    const { files, speech } = serveDailyAudio();
    speech.mockResolvedValueOnce(interruptedSpeech());
    expect(await runWarm()).toMatchObject({
      status: "partial",
      failed: 1,
      generated: 0,
    });
    expect(files.size).toBe(0);
    expect(await runWarm()).toMatchObject({
      status: "completed",
      generated: 1,
    });
  });

  it("keeps a published episode live if speech for a corrected summary fails mid-stream", async () => {
    const { currentArticle, speech, sources } = serveDailyAudio();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await (await runFeatured()).json();
    const xml = await getFeed();
    currentArticle.summary = "The hidden city was guarded by seven gates.";
    speech.mockResolvedValueOnce(interruptedSpeech());
    expect((await runFeatured()).status).toBe(500);
    expect(await getFeed()).toBe(xml);
    const repair = await (await runFeatured()).json();
    expect(repair).toMatchObject({
      generatedSectionCount: 1,
      reusedSectionCount: 1,
      episode: { _id: first.episode._id, updatedAt: first.episode.updatedAt },
      publication: { repairedExisting: true },
    });
    expect(sources).toHaveLength(4);
  });

  it("does not publish a Picture after a mid-stream failure and succeeds on the second run", async () => {
    const { files, speech } = serveDailyAudio();
    vi.spyOn(console, "error").mockImplementation(() => {});
    speech.mockResolvedValueOnce(interruptedSpeech());
    expect((await runPicture()).status).toBe(500);
    expect(files.size).toBe(0);
    expect((await runPicture()).status).toBe(201);
    expect(files.size).toBe(1);
  });

  it.each([
    ["Featured", runFeatured],
    ["Picture", runPicture],
  ] as const)(
    "leaves the published %s recording alone after a failed download",
    async (_, run) => {
      const { readFile, sources, files } = serveDailyAudio();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const first = await (await run()).json();
      const original = first.episode ?? first.audio;
      const count = sources.length;
      const bytes = files.get(original.storageId);
      readFile.mockResolvedValueOnce(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(edgeMp3());
            },
            pull(controller) {
              controller.error(new Error("interrupted"));
            },
          }),
        ),
      );
      expect((await run()).status).toBe(500);
      const repeat = await (await run()).json();
      expect(repeat.status).toBe("already_exists");
      expect(repeat.episode ?? repeat.audio).toEqual(original);
      expect(files.get(original.storageId)).toBe(bytes);
      expect(sources).toHaveLength(count);
    },
  );
});
