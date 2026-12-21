import type { ConvexReactClient } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { buildArticleNarrationTracks } from "@/lib/section-narration";
import type { TtsAudioUrlResult } from "@/lib/tts-client";
import {
  ARTICLE_AUDIO_PROFILE,
  buildCachedTtsResult,
  isReusableArticleAudio,
  rejectArticleAudio,
} from "./article-audio-playback";
import type { WikipediaArticle } from "@/lib/wikipedia-contracts";

type PrefetchArticle = WikipediaArticle & { _id?: Id<"articles"> };
type FetchArticleFn = (args: { slug: string }) => Promise<PrefetchArticle>;

/* ── Shared article fetch cache ── */

const articleFetchCache = new Map<string, Promise<PrefetchArticle>>();

const fetchArticleCached = (slug: string, fetchArticle: FetchArticleFn) => {
  if (!articleFetchCache.has(slug)) {
    articleFetchCache.set(
      slug,
      fetchArticle({ slug }).catch((err) => {
        articleFetchCache.delete(slug);
        throw err;
      }),
    );
  }
  return articleFetchCache.get(slug)!;
};

/* ── Image prefetch ── */

const imagePrefetched = new Set<string>();

export const warmArticleImage = (
  slug: string,
  fetchArticle: FetchArticleFn,
): void => {
  if (imagePrefetched.has(slug)) return;
  imagePrefetched.add(slug);

  fetchArticleCached(slug, fetchArticle)
    .then((article) => {
      if (article.thumbnailUrl) {
        const img = new Image();
        img.src = article.thumbnailUrl;
      }
    })
    .catch(() => {});
};

/* ── Audio prefetch ── */

type CacheEntry = {
  promise: Promise<TtsAudioUrlResult | null>;
  result: TtsAudioUrlResult | null;
};

const cache = new Map<string, CacheEntry>();
const preloadedAudioUrls = new Set<string>();

const summaryCacheKey = (slug: string, sourceHash: string): string =>
  `${ARTICLE_AUDIO_PROFILE.ttsCacheKey}::${slug}::${sourceHash}`;

const startSummaryWarm = (
  slug: string,
  sourceHash: string | undefined,
  work: () => Promise<TtsAudioUrlResult | null>,
): Promise<TtsAudioUrlResult | null> => {
  if (!sourceHash) return Promise.resolve(null);

  const key = summaryCacheKey(slug, sourceHash);
  const existing = cache.get(key);
  if (existing) return existing.promise;

  const entry: CacheEntry = {
    promise: Promise.resolve(null),
    result: null,
  };

  const promise = work()
    .then((result) => {
      if (cache.get(key) !== entry) return cache.get(key)?.result ?? null;
      if (!isReusableArticleAudio(result)) {
        cache.delete(key);
        return null;
      }
      entry.result = result;
      preloadAudioUrl(result.url);
      return result;
    })
    .catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
      return null;
    });

  entry.promise = promise;
  cache.set(key, entry);
  return promise;
};

export const primeSummaryAudio = (
  slug: string,
  result: TtsAudioUrlResult,
  sourceHash?: string,
): void => {
  if (!sourceHash || !isReusableArticleAudio(result)) return;
  cache.set(summaryCacheKey(slug, sourceHash), {
    promise: Promise.resolve(result),
    result,
  });
};

export const evictArticleAudio = (
  slug: string,
  result: TtsAudioUrlResult,
  summarySourceHash?: string,
) => {
  rejectArticleAudio(result);
  preloadedAudioUrls.delete(result.url);
  if (!summarySourceHash) return;
  const key = summaryCacheKey(slug, summarySourceHash);
  if (cache.get(key)?.result === result) cache.delete(key);
};

export const preloadAudioUrl = (url: string): void => {
  if (typeof Audio === "undefined" || preloadedAudioUrls.has(url)) return;
  preloadedAudioUrls.add(url);

  const audio = new Audio();
  audio.preload = "auto";
  audio.src = url;
  audio.load?.();
};

/** Link hints can read public Section Audio, even if article data arrives later. */
export const warmSummaryAudio = async (
  slug: string,
  fetchArticle: FetchArticleFn,
  convex: Pick<ConvexReactClient, "query">,
): Promise<TtsAudioUrlResult | null> => {
  try {
    const article = await fetchArticleCached(slug, fetchArticle);
    const articleId = article._id;
    if (!articleId) return null;
    const summaryTrack = buildArticleNarrationTracks(article).find(
      (track) => track.sectionKey === "summary",
    );
    if (!summaryTrack) return null;
    const { sectionKey, sourceHash } = summaryTrack;
    return await startSummaryWarm(slug, sourceHash, async () => {
      const cached = await convex.query(api.audio.getAllSectionAudio, {
        articleId,
        ttsNormVersion: ARTICLE_AUDIO_PROFILE.ttsNormVersion,
        ttsCacheKey: ARTICLE_AUDIO_PROFILE.ttsCacheKey,
        sourceHashes: [{ sectionKey, sourceHash }],
      });
      return await buildCachedTtsResult(
        cached.urls[sectionKey],
        cached.metadata[sectionKey],
        sourceHash,
        cached.byteLengths?.[sectionKey],
      );
    });
  } catch {
    return null;
  }
};

/** Returns the cached blob URL if the audio is ready, or `null`. */
export const getCachedSummaryUrl = (
  slug: string,
  sourceHash?: string,
): string | null =>
  sourceHash
    ? (cache.get(summaryCacheKey(slug, sourceHash))?.result?.url ?? null)
    : null;

/** Returns the cached audio result if it is ready, or `null`. */
export const getCachedSummaryAudio = (
  slug: string,
  sourceHash?: string,
): TtsAudioUrlResult | null =>
  sourceHash
    ? (cache.get(summaryCacheKey(slug, sourceHash))?.result ?? null)
    : null;

/** Returns a promise that resolves when the audio is ready (or `null` on failure). */
export const awaitSummaryAudio = (
  slug: string,
  sourceHash?: string,
): Promise<string | null> | null =>
  sourceHash
    ? (cache
        .get(summaryCacheKey(slug, sourceHash))
        ?.promise.then((result) => result?.url ?? null) ?? null)
    : null;
