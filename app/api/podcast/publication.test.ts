import { readFileSync } from "node:fs";
import { getFunctionName } from "convex/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getFeaturedEpisodes,
  getTrendingEpisodes,
} from "@/lib/podcast-directory";
import { buildArticleNarrationHash } from "@/lib/section-narration";
import { getDailyTrendingBriefState } from "@/lib/trending-brief";
import { GET as getTrendingFeed } from "./trending.xml/route";
import { GET as getTrendingMedia } from "./media/trending/[briefId]/route";
import { GET as retryTrending } from "./trending/cron/route";
import { POST as syncTrending } from "./trending/sync/route";
import { GET as getFeaturedFeed } from "./featured.xml/route";
import { GET as getFeaturedMedia } from "./media/[episodeId]/route";
import { GET as retryFeatured } from "./featured/cron/route";
import { POST as syncFeatured } from "./featured/sync/route";

const { fetchQuery, fetchMutation } = vi.hoisted(() => ({
  fetchQuery: vi.fn(),
  fetchMutation: vi.fn(),
}));

vi.mock("convex/nextjs", () => ({
  fetchQuery,
  fetchMutation,
  fetchAction: async () => article,
}));
vi.mock("@/lib/today-snapshot", () => ({
  getTodayWikipediaData: async () => ({
    feedDate: "2026-03-12",
    tfa: { title: article.title, extract: article.summary },
    trendingDate: "2026-03-11",
    trending: [{ title: "Example Trend", extract: "A trend.", views: 123 }],
  }),
}));

// Use a valid local MP3 as the storage fixture. The historical identity belongs to the row.
const recordedBytes = readFileSync(
  "public/audio/curio-garden-listening-sample-edge-v1.mp3",
);
const site = "https://curio.example.test";
const article = {
  _id: "article-1",
  title: "Featured article",
  wikiPageId: "123",
  revisionId: "456",
  summary: "A concise featured article summary for the podcast.",
  sections: [],
};
const featured = {
  _id: "episode-1",
  status: "ready",
  featuredDate: "2026-03-12",
  title: article.title,
  wikiPageId: article.wikiPageId,
  narrationHash: buildArticleNarrationHash(article),
  slug: "Featured_article",
  audioUrl: "https://cdn.example.test/featured.mp3",
  storageId: "featured-audio",
  artworkStorageId: "featured-art",
  artworkUrl: "https://cdn.example.test/featured.png",
  publishedAt: Date.UTC(2026, 2, 12),
  updatedAt: Date.UTC(2026, 2, 12, 0, 10),
  byteLength: recordedBytes.length,
  ttsNormVersion: "ttsNorm:1",
};
const media = "https://cdn.example.test/marin.mp3";
const published = {
  _id: "brief-1",
  status: "ready",
  trendingDate: "2026-03-11",
  headline: "Daily brief",
  articleTitles: ["Example Trend"],
  storageId: "original-audio",
  artworkStorageId: "original-artwork",
  artworkUrl: "https://cdn.example.test/cover.png",
  audioUrl: media,
  updatedAt: Date.UTC(2026, 2, 12, 4, 45),
  byteLength: recordedBytes.length,
  model: "gpt-6-luna",
  briefPromptVersion: "trending-brief-deep-research-v1",
  provider: "openai",
  ttsModel: "gpt-4o-mini-tts",
  voiceId: "marin",
  promptVersion: "curio-warm-narrator-v1",
  ttsNormVersion: "ttsNorm:2",
  ttsCacheKey:
    "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:2:trending-script:ai-disclosure-v1",
};

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://example.convex.cloud");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", site);
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "server-secret");
  vi.stubEnv("CRON_SECRET", "cron-secret");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (input !== media && input !== featured.audioUrl)
        throw new Error("Unexpected network request");
      return new Response(recordedBytes, {
        headers: { "Content-Type": "audio/mpeg" },
      });
    }),
  );
  fetchMutation.mockImplementation(async (ref) => {
    if (getFunctionName(ref) === "rateLimits:consumeRouteQuota") {
      return { allowed: true };
    }
    throw new Error(`Unexpected write: ${getFunctionName(ref)}`);
  });
  fetchQuery.mockImplementation(async (ref, args) => {
    switch (getFunctionName(ref)) {
      case "podcast:getPodcastShowAsset":
        return {
          artworkUrl: "https://cdn.example.test/show.png",
          version: args.slug === "featured" ? 1 : 2,
        };
      case "podcast:getRecentFeaturedEpisodes":
        return [featured];
      case "podcast:getFeaturedEpisodeByDate":
      case "podcast:getFeaturedEpisodeById":
        return featured;
      case "trending:getRecentTrendingBriefs":
        return [published];
      case "trending:getTrendingBriefByDate":
      case "trending:getTrendingBriefById":
        return published;
      default:
        throw new Error(`Unexpected read: ${getFunctionName(ref)}`);
    }
  });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const request = (path: string, method = "GET") =>
  new NextRequest(`${site}/api/podcast/${path}`, {
    method,
    headers: { authorization: "Bearer cron-secret" },
  });

it.each(["GET", "HEAD"])(
  "does not cache %s redirects or attachments for replaceable episodes",
  async (method) => {
    for (const suffix of ["", "?download=1"]) {
      const responses = [
        await getFeaturedMedia(request(`media/episode-1${suffix}`, method), {
          params: Promise.resolve({ episodeId: "episode-1" }),
        }),
        await getTrendingMedia(
          request(`media/trending/brief-1${suffix}`, method),
          { params: Promise.resolve({ briefId: "brief-1" }) },
        ),
      ];
      for (const response of responses) {
        expect(response.status).toBe(suffix ? 200 : 307);
        expect(response.headers.get("Cache-Control")).toContain("no-store");
      }
    }
  },
);

it("serves the current enclosure lengths without caching the feeds", async () => {
  for (const feed of [
    await getFeaturedFeed(request("featured.xml")),
    await getTrendingFeed(request("trending.xml")),
  ]) {
    expect(feed.headers.get("Cache-Control")).toContain("no-store");
    expect(await feed.text()).toContain(`length="${recordedBytes.length}"`);
  }
});

it("keeps the 04:45 Marin recording through the 05:15 retry and manual sync", async () => {
  const feed = async () =>
    (await getTrendingFeed(request("trending.xml"))).text();
  const original = await feed();
  expect(original).toContain(
    `<guid isPermaLink="false">${site}/podcast/trending/brief-1</guid>`,
  );
  expect(original).toContain(
    "<pubDate>Thu, 12 Mar 2026 04:45:00 GMT</pubDate>",
  );
  expect(original).toContain(
    `<enclosure url="${site}/api/podcast/media/trending/brief-1" type="audio/mpeg" length="${recordedBytes.length}" />`,
  );
  expect(original).toContain(published.artworkUrl);
  const download = async () => {
    const audio = await getTrendingMedia(
      request("media/trending/brief-1?download=1"),
      {
        params: Promise.resolve({ briefId: "brief-1" }),
      },
    );
    return Buffer.from(await audio.arrayBuffer());
  };
  expect((await download()).equals(recordedBytes)).toBe(true);

  for (const run of [
    () => retryTrending(request("trending/cron")),
    () => syncTrending(request("trending/sync", "POST")),
  ]) {
    const response = await run();
    expect(await response.json()).toMatchObject({
      status: "already_exists",
      brief: published,
    });
    await expect(getDailyTrendingBriefState()).resolves.toMatchObject({
      status: "ready",
      brief: published,
    });
    await expect(getTrendingEpisodes(10)).resolves.toEqual([published]);
    await expect(feed()).resolves.toBe(original);
    const audio = await getTrendingMedia(request("media/trending/brief-1"), {
      params: Promise.resolve({ briefId: "brief-1" }),
    });
    expect(audio.headers.get("Location")).toBe(media);
    expect((await download()).equals(recordedBytes)).toBe(true);
  }
  // Each sync checks storage once. Daily player, feed and archive reads don't.
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(
    Array(5).fill(media),
  );
  expect(fetchMutation.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual(
    ["rateLimits:consumeRouteQuota", "rateLimits:consumeRouteQuota"],
  );
});

it("keeps Featured from before voice metadata through both sync routes", async () => {
  const feed = async () =>
    (await getFeaturedFeed(request("featured.xml"))).text();
  const original = await feed();
  expect(original).toContain(
    `<guid isPermaLink="false">${site}/podcast/featured/episode-1</guid>`,
  );
  expect(original).toContain(
    "<pubDate>Thu, 12 Mar 2026 00:10:00 GMT</pubDate>",
  );
  expect(original).toContain(
    `<enclosure url="${site}/api/podcast/media/episode-1" type="audio/mpeg" length="${recordedBytes.length}" />`,
  );
  expect(original).toContain(featured.artworkUrl);
  const download = async () => {
    const audio = await getFeaturedMedia(
      request("media/episode-1?download=1"),
      {
        params: Promise.resolve({ episodeId: "episode-1" }),
      },
    );
    return Buffer.from(await audio.arrayBuffer());
  };
  expect((await download()).equals(recordedBytes)).toBe(true);
  for (const run of [
    () => retryFeatured(request("featured/cron")),
    () => syncFeatured(request("featured/sync", "POST")),
  ]) {
    const response = await run();
    expect(await response.json()).toMatchObject({
      status: "already_exists",
      episode: featured,
    });
    await expect(getFeaturedEpisodes(10)).resolves.toEqual([featured]);
    await expect(feed()).resolves.toBe(original);
    const audio = await getFeaturedMedia(request("media/episode-1"), {
      params: Promise.resolve({ episodeId: "episode-1" }),
    });
    expect(audio.headers.get("Location")).toBe(featured.audioUrl);
    expect((await download()).equals(recordedBytes)).toBe(true);
  }
  // Three downloads and a full storage check on each sync. No speech calls.
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual(
    Array(5).fill(featured.audioUrl),
  );
  expect(fetchMutation.mock.calls.map(([ref]) => getFunctionName(ref))).toEqual(
    ["rateLimits:consumeRouteQuota", "rateLimits:consumeRouteQuota"],
  );
});
