import { useCallback, useContext } from "react";
import { useConvex } from "convex/react";
import { DataContext } from "@/lib/data-context";
import { warmSummaryAudio, warmArticleImage } from "@/lib/audio-prefetch";
import { ARTICLE_AUDIO_PROFILE } from "@/lib/article-audio-playback";

/**
 * Returns a stable callback that pre-fetches summary audio and the hero
 * image for an article, given its title.  Idempotent — safe to call
 * multiple times for the same title.
 */
export const usePrefetch = () => {
  const data = useContext(DataContext);
  const convex = useConvex();
  const fetchArticle = data?.fetchArticle;

  return useCallback(
    (title: string) => {
      if (!fetchArticle) return;
      const slug = title.replace(/ /g, "_");
      void warmSummaryAudio(slug, fetchArticle, ARTICLE_AUDIO_PROFILE, convex);
      warmArticleImage(slug, fetchArticle);
    },
    [convex, fetchArticle],
  );
};
