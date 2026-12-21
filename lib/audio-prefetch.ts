import type { ConvexReactClient } from "convex/react";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { buildArticleNarrationTracks } from "@/lib/section-narration";
import type { TtsAudioUrlResult } from "@/lib/tts-client";
import { isTtsMetadataValid, type TtsProfile } from "@/lib/tts-profile";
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

type SummaryTtsProfile = Pick<TtsProfile, "provider" | "ttsCacheKey">;

const cache = new Map<string, CacheEntry>();
const preloadedAudioUrls = new Set<string>();

const summaryCacheKey = (
  slug: string,
  profile: SummaryTtsProfile,
  sourceHash: string,
): string => `${profile.ttsCacheKey}::${slug}::${sourceHash}`;

const startSummaryWarm = (
  slug: string,
  profile: SummaryTtsProfile,
  sourceHash: string | undefined,
  work: () => Promise<TtsAudioUrlResult | null>,
): Promise<TtsAudioUrlResult | null> => {
  if (!sourceHash) return Promise.resolve(null);

  const key = summaryCacheKey(slug, profile, sourceHash);
  const existing = cache.get(key);
  if (existing) return existing.promise;

  const entry: CacheEntry = {
    promise: Promise.resolve(null),
    result: null,
  };

  const promise = work()
    .then((result) => {
      if (result && result.metadata.ttsCacheKey !== profile.ttsCacheKey) {
        if (cache.get(key) === entry) cache.delete(key);
        return result;
      }
      if (cache.get(key) === entry) {
        if (result) {
          entry.result = result;
          preloadAudioUrl(result.url);
        } else {
          cache.delete(key);
        }
      }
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
  profile: SummaryTtsProfile,
  sourceHash?: string,
): void => {
  if (!sourceHash || result.metadata.ttsCacheKey !== profile.ttsCacheKey)
    return;
  cache.set(summaryCacheKey(slug, profile, sourceHash), {
    promise: Promise.resolve(result),
    result,
  });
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
  profile: TtsProfile,
  convex: Pick<ConvexReactClient, "query">,
): Promise<TtsAudioUrlResult | null> => {
  try {
    const article = await fetchArticleCached(slug, fetchArticle);
    const articleId = article._id;
    if (!articleId || profile.provider !== "edge") return null;
    const summaryTrack = buildArticleNarrationTracks(article).find(
      (track) => track.sectionKey === "summary",
    );
    if (!summaryTrack) return null;
    const { sectionKey, sourceHash } = summaryTrack;
    return await startSummaryWarm(slug, profile, sourceHash, async () => {
      const cached = await convex.query(api.audio.getAllSectionAudio, {
        articleId,
        ttsNormVersion: profile.ttsNormVersion,
        ttsCacheKey: profile.ttsCacheKey,
        sourceHashes: [{ sectionKey, sourceHash }],
      });
      const url = cached.urls[sectionKey];
      const metadata = cached.metadata[sectionKey];
      if (
        !url ||
        !isTtsMetadataValid(metadata) ||
        metadata.ttsCacheKey !== profile.ttsCacheKey
      ) {
        return null;
      }
      return { url, metadata };
    });
  } catch {
    return null;
  }
};

/** Returns the cached blob URL if the audio is ready, or `null`. */
export const getCachedSummaryUrl = (
  slug: string,
  profile: SummaryTtsProfile,
  sourceHash?: string,
): string | null =>
  sourceHash
    ? (cache.get(summaryCacheKey(slug, profile, sourceHash))?.result?.url ??
      null)
    : null;

/** Returns the cached audio result if it is ready, or `null`. */
export const getCachedSummaryAudio = (
  slug: string,
  profile: SummaryTtsProfile,
  sourceHash?: string,
): TtsAudioUrlResult | null =>
  sourceHash
    ? (cache.get(summaryCacheKey(slug, profile, sourceHash))?.result ?? null)
    : null;

/** Returns a promise that resolves when the audio is ready (or `null` on failure). */
export const awaitSummaryAudio = (
  slug: string,
  profile: SummaryTtsProfile,
  sourceHash?: string,
): Promise<string | null> | null =>
  sourceHash
    ? (cache
        .get(summaryCacheKey(slug, profile, sourceHash))
        ?.promise.then((result) => result?.url ?? null) ?? null)
    : null;
