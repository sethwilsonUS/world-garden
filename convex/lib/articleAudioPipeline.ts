import { signTtsRequest } from "../../lib/tts-request-attestation";
import { type Id } from "../_generated/dataModel";
import { titleToSlug } from "./wikipedia";
import { readStoredEdgeSectionAudio } from "../../lib/edge-tts-audio";
import { addMp3Metadata } from "../../lib/audio-metadata";
import { generateTtsAudioWithMetadata } from "../../lib/tts-client";
import {
  MAX_ARTWORK_IMAGE_BYTES,
  readBoundedImageBytes,
} from "../../lib/artwork-image";
import {
  createRequestDeadline,
  runWithAbortSignal,
} from "../../lib/request-deadline";
import {
  getEdgeTtsGenerationHeaders,
  getTrustedTtsGenerationHeaders,
} from "../../lib/audio-server-headers";
import type { TtsAiCostSource } from "../../lib/tts-source-attestation";
import {
  buildArticleNarrationHash,
  buildArticleNarrationTracks,
  type SectionNarration,
} from "../../lib/section-narration";
import {
  DEFAULT_EDGE_TTS_VOICE,
  doesTtsMetadataMatch,
  getEdgeTtsProfile,
  getTtsMetadata,
  type TtsMetadata,
} from "../../lib/tts-profile";

const TTS_WORDS_PER_SECOND = 2.5;
export const ARTICLE_AUDIO_TTS_METADATA = getTtsMetadata(
  getEdgeTtsProfile(DEFAULT_EDGE_TTS_VOICE),
);

export type ArticleAudioSource = {
  _id: Id<"articles">;
  title: string;
  slug?: string;
  summary?: string;
  revisionId?: string;
  narrationVersion?: number;
  thumbnailUrl?: string;
  sections?: {
    wikiSectionIndex?: string;
    title: string;
    level: number;
    content: string;
    narration?: SectionNarration;
  }[];
};

export type ArticleAudioSection = {
  sectionKey: string;
  text: string;
  sourceHash: string;
};

export type AssembleArticleAudioArgs<TStorageId = string> = {
  article: ArticleAudioSource;
  albumTitle: string;
  baseUrl: string;
  aiCostSource: TtsAiCostSource;
  saveCombinedAudio: (args: {
    stream: ReadableStream<Uint8Array>;
    contentType: string;
  }) => Promise<{
    storageId: TStorageId;
    byteLength: number;
  }>;
  onProgress?: (args: {
    completedSectionCount: number;
    sectionCount: number;
    stage: "rendering_audio" | "packaging";
  }) => Promise<void> | void;
  getCachedSectionAudio: (args: {
    ttsCacheKey: string;
    sourceHashes: Array<{ sectionKey: string; sourceHash: string }>;
  }) => Promise<{
    urls: Record<string, string>;
    metadata: Record<string, Partial<TtsMetadata>>;
    byteLengths: Record<string, number>;
    storageIds?: Record<string, Id<"_storage">>;
  }>;
  saveSectionAudio: (args: {
    sectionKey: string;
    sourceHash: string;
    blob: Blob;
    durationSeconds: number;
    metadata: TtsMetadata;
    expectedExistingStorageId?: Id<"_storage">;
    signal: AbortSignal;
  }) => Promise<void>;
};

export type AssembleArticleAudioResult<TStorageId = string> = {
  storageId: TStorageId;
  byteLength: number;
  durationSeconds: number;
  sectionCount: number;
  generatedSectionCount: number;
  reusedSectionCount: number;
  narrationHash: string;
  metadata: TtsMetadata;
};

const countWords = (text: string): number =>
  text.split(/\s+/).filter(Boolean).length;

export const estimateDurationSeconds = (text: string | string[]): number => {
  const joined = Array.isArray(text) ? text.join(" ") : text;
  return Math.round(countWords(joined) / TTS_WORDS_PER_SECOND);
};

export const getArticleAudioSections = (
  article: ArticleAudioSource,
): ArticleAudioSection[] =>
  buildArticleNarrationTracks(article).map((track) => ({
    sectionKey: track.sectionKey,
    text: track.text,
    sourceHash: track.sourceHash,
  }));

export const fetchArticleArtwork = async ({
  baseUrl,
  slug,
  title,
  signal,
}: {
  baseUrl: string;
  slug?: string;
  title: string;
  signal?: AbortSignal;
}) => {
  const resolvedSlug = slug?.trim() || titleToSlug(title);
  if (!resolvedSlug) {
    return undefined;
  }

  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(cancel, 35_000);
  try {
    return await runWithAbortSignal(controller.signal, async () => {
      const response = await fetch(
        `${baseUrl}/api/article/${encodeURIComponent(resolvedSlug)}/artwork`,
        {
          cache: "no-store",
          headers: getEdgeTtsGenerationHeaders(baseUrl),
          redirect: "error",
          signal: controller.signal,
        },
      );
      const mimeType = response.headers
        .get("Content-Type")
        ?.split(";")[0]
        ?.trim();
      if (
        response.status !== 200 ||
        !mimeType?.startsWith("image/") ||
        Number(response.headers.get("Content-Length")) > MAX_ARTWORK_IMAGE_BYTES
      ) {
        void response.body?.cancel().catch(() => {});
        return undefined;
      }
      const data = await readBoundedImageBytes(
        response,
        MAX_ARTWORK_IMAGE_BYTES,
        controller,
      );
      return data ? { data, mimeType, description: title } : undefined;
    });
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
};

const readStoredClip = async (
  url: string,
  byteLength: number | undefined,
  signal: AbortSignal,
) => {
  const read = createRequestDeadline(
    30_000,
    "Section Audio read timed out.",
    signal,
  );
  try {
    return await runWithAbortSignal(read.signal, async () => {
      const response = await fetch(url, {
        cache: "no-store",
        signal: read.signal,
      });
      return readStoredEdgeSectionAudio(response, byteLength);
    });
  } finally {
    read.dispose();
  }
};

// Finish slow synthesis and any repairs before opening the combined upload.
// Keep only references between passes, then validate each actual transfer.
export const assembleArticleAudio = async <TStorageId = string>({
  article,
  albumTitle,
  baseUrl,
  aiCostSource,
  getCachedSectionAudio,
  saveSectionAudio,
  saveCombinedAudio,
  onProgress,
}: AssembleArticleAudioArgs<TStorageId>): Promise<
  AssembleArticleAudioResult<TStorageId>
> => {
  const sections = getArticleAudioSections(article);
  if (!sections.length) {
    throw new Error("Article does not contain any narratable source tracks.");
  }
  const metadata = ARTICLE_AUDIO_TTS_METADATA;
  const loadCache = () =>
    getCachedSectionAudio({
      ttsCacheKey: metadata.ttsCacheKey,
      sourceHashes: sections.map(({ sectionKey, sourceHash }) => ({
        sectionKey,
        sourceHash,
      })),
    });
  const cached = await loadCache();
  // Reserve the end of the ten-minute action for packaging and publication.
  const preparation = createRequestDeadline(
    8 * 60_000,
    "Article audio preparation timed out.",
  );
  const { signal } = preparation;
  const abort = new AbortController();
  const cover = fetchArticleArtwork({
    baseUrl,
    slug: article.slug,
    title: article.title,
    signal: abort.signal,
  });
  let generatedSectionCount = 0;
  const prepare = async ({
    sectionKey,
    text,
    sourceHash,
  }: ArticleAudioSection) => {
    const url = cached.urls[sectionKey];
    const matches = doesTtsMetadataMatch(cached.metadata[sectionKey], metadata);
    if (
      url &&
      matches &&
      (await readStoredClip(url, cached.byteLengths[sectionKey], signal))
    )
      return;
    const generated = await generateTtsAudioWithMetadata(
      {
        text,
        provider: metadata.provider,
        voiceId: metadata.voiceId,
        expectedTtsCacheKey: metadata.ttsCacheKey,
      },
      {
        apiBaseUrl: baseUrl,
        signRequest: signTtsRequest,
        headers: await getTrustedTtsGenerationHeaders(baseUrl, aiCostSource),
        signal,
      },
    );
    if (!doesTtsMetadataMatch(generated.metadata, metadata)) {
      throw new Error("The narrator changed during article assembly.");
    }
    const write = createRequestDeadline(
      30_000,
      "Section Audio upload timed out.",
      signal,
    );
    try {
      await runWithAbortSignal(write.signal, () =>
        saveSectionAudio({
          sectionKey,
          sourceHash,
          blob: generated.blob,
          durationSeconds: estimateDurationSeconds(text),
          metadata,
          expectedExistingStorageId:
            !url || matches ? cached.storageIds?.[sectionKey] : undefined,
          signal: write.signal,
        }),
      );
    } finally {
      write.dispose();
    }
    generatedSectionCount++;
  };

  try {
    for (const [index, section] of sections.entries()) {
      signal.throwIfAborted();
      await prepare(section);
      await onProgress?.({
        completedSectionCount: index + 1,
        sectionCount: sections.length,
        stage: "rendering_audio",
      });
    }
    // A competing save may have won and deleted our upload. Read the
    // committed winners for the same source hashes and voice in one query.
    const ready = generatedSectionCount ? await loadCache() : cached;
    const clips = sections.map(({ sectionKey }) => {
      const url = ready.urls[sectionKey];
      if (!url || !doesTtsMetadataMatch(ready.metadata[sectionKey], metadata))
        throw new Error("Missing or incompatible Section Audio.");
      return { url, byteLength: ready.byteLengths[sectionKey] };
    });
    const tag = addMp3Metadata(new Uint8Array(), {
      title: article.title,
      artist: "Curio Garden",
      album: albumTitle,
      artwork: await cover,
    });
    signal.throwIfAborted();
    await onProgress?.({
      completedSectionCount: sections.length,
      sectionCount: sections.length,
      stage: "packaging",
    });

    let index = 0;
    let byteLength = tag.byteLength;
    let finished = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(tag);
        },
        async pull(controller) {
          if (index === clips.length) {
            finished = true;
            controller.close();
            return;
          }
          const clip = clips[index++];
          const audio = await readStoredClip(
            clip.url,
            clip.byteLength,
            abort.signal,
          );
          if (!audio)
            throw new Error("Section Audio was damaged during packaging.");
          byteLength += audio.size;
          controller.enqueue(new Uint8Array(await audio.arrayBuffer()));
        },
        cancel(reason) {
          abort.abort(reason);
        },
      },
      { highWaterMark: 0 },
    );
    const upload = await saveCombinedAudio({
      stream,
      contentType: "audio/mpeg",
    });
    if (!finished || upload.byteLength !== byteLength) {
      throw new Error("The article audio upload was incomplete.");
    }
    return {
      ...upload,
      durationSeconds: estimateDurationSeconds(sections.map((s) => s.text)),
      sectionCount: sections.length,
      generatedSectionCount,
      reusedSectionCount: sections.length - generatedSectionCount,
      narrationHash: buildArticleNarrationHash(article),
      metadata,
    };
  } finally {
    preparation.dispose();
    abort.abort();
  }
};
