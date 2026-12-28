import { getFunctionName } from "convex/server";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { stripLeadingId3Tag } from "@/lib/audio-metadata";
import { getTrendingEpisodes } from "@/lib/podcast-directory";
import { readTtsRequest } from "@/lib/tts-request-attestation";
import { edgeMp3, edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import { GET as daily } from "../../trending/brief/route";
import { GET as media } from "../media/trending/[briefId]/route";
import { GET as feed } from "../trending.xml/route";
import { GET as scheduled } from "./cron/route";
import { POST as manual } from "./sync/route";

const { fetchQuery, fetchMutation, renderArtwork } = vi.hoisted(() => ({
  fetchQuery: vi.fn(),
  fetchMutation: vi.fn(),
  renderArtwork: vi.fn(async () => ({
    data: Uint8Array.of(137, 80, 78, 71),
    mimeType: "image/png",
  })),
}));
vi.mock("convex/nextjs", () => ({ fetchQuery, fetchMutation }));
vi.mock("@/lib/today-snapshot", () => ({
  getTodayWikipediaData: async () => ({
    trendingDate: "2026-03-11",
    trending: [{ title: "Example Trend", extract: "A trend.", views: 123 }],
  }),
}));
vi.mock("@/lib/trending-podcast-artwork", () => ({
  TRENDING_EPISODE_ARTWORK_VERSION: 2,
  renderTrendingPodcastArtworkPng: renderArtwork,
}));

const site = "https://curiogarden.org";
const audioUrl = "https://storage.example/brief.mp3";
const artworkUrl = "https://storage.example/cover.png";
const request = (path: string, method = "GET") =>
  new NextRequest(`${site}/api/podcast/${path}`, {
    method,
    headers: { authorization: "Bearer cron-secret" },
  });
const intro =
  "Curio Garden used OpenAI to write this briefing from Wikimedia pageviews and linked reporting. The voice is synthetic, and the briefing may contain errors.";
const spokenSummary =
  "The event drew attention this week. ".repeat(50) +
  "The last report came from Reykjavík.";
const network = vi.fn<typeof fetch>();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  "missing artwork",
  "missing metadata",
  "wrong voice",
  "wrong key",
  "truncated MP3",
  "upload failure",
])(
  "retries after %s from saved prose and publishes one complete Aria episode",
  async (fault) => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://example.convex.cloud");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", site);
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("CRON_SECRET", "cron-secret");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
    vi.stubEnv("TTS_MAX_WORDS_PER_REQUEST", "150");
    vi.stubEnv("NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY", "1");
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    if (fault === "missing artwork") {
      renderArtwork.mockResolvedValueOnce({
        data: new Uint8Array(),
        mimeType: "image/png",
      });
    }

    let row: Record<string, unknown> | null = null;
    let uploads = 0;
    const files = new Map<string, Blob>();
    fetchQuery.mockImplementation(async (ref, args) => {
      switch (getFunctionName(ref)) {
        case "podcast:getPodcastShowAsset":
          return { version: 2, artworkUrl: "https://storage.example/show.png" };
        case "trending:getRecentTrendingBriefs":
          return row?.status === args.status ? [row] : [];
        case "trending:getTrendingBriefById":
        case "trending:getTrendingBriefByDate":
          return row;
        default:
          throw new Error(`Unexpected read: ${getFunctionName(ref)}`);
      }
    });
    fetchMutation.mockImplementation(async (ref, args) => {
      switch (getFunctionName(ref)) {
        case "rateLimits:consumeRouteQuota":
          return { allowed: true };
        case "trending:claimTrendingBriefJob":
          return { claimed: true };
        case "trending:finalizeTrendingBriefJob":
          return { updated: true };
        case "trending:generateUploadUrl":
          return `https://upload.example/${++uploads}`;
        case "trending:saveTrendingBrief":
          row = {
            ...args,
            _id: "brief-1",
            updatedAt: Date.UTC(2026, 2, 12, 5, 15),
            audioUrl: files.has(args.storageId) ? audioUrl : null,
            artworkUrl: files.has(args.artworkStorageId) ? artworkUrl : null,
          };
          return "brief-1";
        default:
          throw new Error(`Unexpected write: ${getFunctionName(ref)}`);
      }
    });

    const textStages: string[] = [];
    const chunks: string[] = [];
    const frames: Uint8Array[] = [];
    let retry = false;
    vi.stubGlobal("fetch", network);
    network.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === "https://api.openai.com/v1/responses") {
        const { metadata } = JSON.parse(String(init?.body));
        textStages.push(metadata.stage);
        const research = metadata.stage === "research-topic";
        const text = research
          ? "The event took place this week."
          : JSON.stringify({
              headline: "Why people are reading",
              summary: "A daily summary.",
              podcastDescription: "The story behind the event.",
              spokenSummary,
              keyPoints: ["One", "Two", "Three"],
            });
        const output: unknown[] = [];
        if (research) {
          output.push({
            type: "web_search_call",
            action: { sources: [{ url: "https://news.example/report" }] },
          });
        }
        output.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        });
        return Response.json({
          object: "response",
          model: "gpt-6-luna",
          output,
        });
      }
      if (url === `${site}/api/tts`) {
        const speech = await readTtsRequest(new Request(url, init), "/api/tts");
        if ("response" in speech) return speech.response;
        expect(row).toMatchObject({ status: "pending", spokenSummary });
        expect(speech.body).toMatchObject({
          provider: "edge",
          voiceId: "en-US-AriaNeural",
          expectedTtsCacheKey:
            "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
        });
        chunks.push(speech.body.text);
        const bytes = edgeMp3();
        bytes[40] = chunks.length;
        // Ancillary MPEG frame data can resemble the start of an ID3 tag.
        bytes.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0], 96);
        frames.push(bytes);
        const response = edgeSpeechResponse(bytes);
        if (!retry && chunks.length === 2) {
          if (fault === "missing metadata")
            response.headers.delete("X-Curio-TTS-Model");
          if (fault === "wrong voice")
            response.headers.set("X-Curio-TTS-Voice", "en-US-GuyNeural");
          if (fault === "wrong key")
            response.headers.set("X-Curio-TTS-Cache-Key", "stale");
          if (fault === "truncated MP3")
            return edgeSpeechResponse(bytes.slice(0, -1));
        }
        return response;
      }
      if (
        url.startsWith("https://upload.example/") &&
        init?.body instanceof Blob
      ) {
        if (
          !retry &&
          fault === "upload failure" &&
          init.body.type === "image/png"
        )
          return new Response(null, { status: 503 });
        files.set(init.body.type, init.body);
        return Response.json({ storageId: init.body.type });
      }
      if (url === audioUrl) return new Response(files.get("audio/mpeg"));
      throw new Error(`Unexpected request: ${url}`);
    });

    expect((await scheduled(request("trending/cron"))).status).toBe(500);
    expect(row).toMatchObject({
      status: "failed",
      spokenSummary,
      audioUrl: null,
    });
    expect(await getTrendingEpisodes(10)).toEqual([]);
    expect(await (await feed(request("trending.xml"))).text()).not.toContain(
      "<enclosure",
    );
    if (fault !== "upload failure") expect(uploads).toBe(0);
    if (fault === "missing artwork") expect(chunks).toHaveLength(0);

    retry = true;
    chunks.length = frames.length = 0;
    expect((await scheduled(request("trending/cron"))).status).toBe(201);
    expect((await manual(request("trending/sync", "POST"))).status).toBe(200);
    expect(textStages).toEqual(["research-topic", "writing"]);
    expect(chunks).toHaveLength(3);
    expect(chunks.join(" ")).toBe(`${intro} ${spokenSummary}`);

    const state = await (
      await daily(new Request(`${site}/api/trending/brief`))
    ).json();
    expect(state).toMatchObject({
      status: "ready",
      brief: {
        audioUrl,
        artworkUrl,
        ttsCacheKey:
          "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3:trending-script:ai-disclosure-v2",
        sources: [{ url: "https://news.example/report" }],
      },
    });
    expect(await getTrendingEpisodes(10)).toEqual([state.brief]);
    const xml = await (await feed(request("trending.xml"))).text();
    const download = await media(request("media/trending/brief-1?download=1"), {
      params: Promise.resolve({ briefId: "brief-1" }),
    });
    const bytes = new Uint8Array(await download.arrayBuffer());
    expect(xml.match(/<enclosure [^>]*\/>/g)).toEqual([
      `<enclosure url="${site}/api/podcast/media/trending/brief-1" type="audio/mpeg" length="${bytes.length}" />`,
    ]);
    expect(xml).toContain(`<itunes:image href="${artworkUrl}" />`);
    expect(Buffer.from(bytes).includes("APIC")).toBe(true);
    expect(stripLeadingId3Tag(bytes)).toEqual(
      new Uint8Array(Buffer.concat(frames)),
    );
  },
);
