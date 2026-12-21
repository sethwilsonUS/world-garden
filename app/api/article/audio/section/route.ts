import { auth } from "@clerk/nextjs/server";
import { anyApi } from "convex/server";
import { fetchMutation, fetchQuery } from "convex/nextjs";
import { after, NextRequest, NextResponse } from "next/server";
import type { Id } from "@/convex/_generated/dataModel";
import { isCompleteEdgeMp3 } from "@/lib/edge-tts-audio";
import { estimateAudioDurationSeconds } from "@/lib/article-audio-duration";
import { resolveCanonicalArticleNarrationTrack } from "@/lib/article-section-audio";
import { fetchArticleByTitle, slugToTitle } from "@/convex/lib/wikipedia";
import {
  createAudioCacheReadAttestation,
  getTrustedTtsGenerationHeaders,
  createAudioCacheSaveAttestation,
  createAudioCacheUploadAttestation,
} from "@/lib/tts-quota-bypass";
import { getRequestAudioGenerationBaseUrl } from "@/lib/audio-generation-url";
import { enforceRouteQuota } from "@/lib/route-rate-limit";
import { isLocalSpeechMode } from "@/lib/runtime-mode";
import { signTtsRequest } from "@/lib/tts-request-attestation";
import { TtsTimeoutError } from "@/lib/tts-contract";
import { generateTtsAudioWithMetadata } from "@/lib/tts-client";
import { resolveTtsProviderAccess } from "@/lib/tts-access-policy";
import {
  createAudioCacheLedgerAssetKey,
  recordAudioCacheReadResultBestEffort,
  recordAudioCacheWriteFailureBestEffort,
  type AudioCacheReadResultInput,
} from "@/lib/audio-cache-ledger";
import {
  buildTtsMetadataHeaders,
  doesTtsMetadataMatch,
  getTtsMetadata,
  getTtsProfile,
  normalizeTtsProvider,
  type TtsFallbackReason,
  type TtsMetadata,
} from "@/lib/tts-profile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;
const MAX_SLUG_LENGTH = 500;
const MAX_SECTION_KEY_LENGTH = 500;
const MAX_SOURCE_HASH_LENGTH = 500;
const CACHE_READ_TIMEOUT_MS = 5_000;
const CACHE_UPLOAD_TIMEOUT_MS = 15_000;

type StoredArticle = {
  _id?: Id<"articles">;
  title: string;
  summary?: string;
  sections?: Parameters<
    typeof resolveCanonicalArticleNarrationTrack
  >[0]["sections"];
};

type CachedSectionAudio = {
  urls: Record<string, string>;
  durations?: Record<string, number>;
  metadata: Record<string, Record<string, string>>;
  ledgerAssetKeys?: Record<string, string>;
};

const recordInteractiveCacheReadAfterResponse = (
  result: Omit<AudioCacheReadResultInput, "source">,
): void => {
  try {
    after(async () => {
      await recordAudioCacheReadResultBestEffort({
        source: "interactive_article",
        ...result,
      });
    });
  } catch {
    console.warn("[ai-cost-ledger] Audio cache read result was not scheduled.");
  }
};

const getCanonicalArticle = async (
  slug: string,
): Promise<StoredArticle | null> => {
  if (isLocalSpeechMode()) {
    return await fetchArticleByTitle(slugToTitle(slug));
  }
  return (await fetchQuery(anyApi.articles.getBySlug, {
    slug,
  })) as StoredArticle | null;
};

const getSession = async (): Promise<{
  userId: string | null;
  convexToken?: string;
}> => {
  if (isLocalSpeechMode()) return { userId: null };

  try {
    const session = await auth();
    if (!session.userId) return { userId: null };
    const convexToken = await session
      .getToken({ template: "convex" })
      .catch(() => null);
    return {
      userId: session.userId,
      ...(convexToken ? { convexToken } : {}),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    console.warn(
      "[/api/article/audio/section] authentication unavailable; using Edge",
    );
    return { userId: null };
  }
};

const fetchWithTimeout = async (
  input: RequestInfo | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init.signal
    ? AbortSignal.any([init.signal, timeoutSignal])
    : timeoutSignal;
  return await fetch(input, { ...init, signal });
};

const audioResponse = (
  blob: Blob,
  metadata: TtsMetadata,
  fallbackReason?: TtsFallbackReason,
): NextResponse =>
  new NextResponse(blob, {
    status: 200,
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": blob.type || "audio/mpeg",
      "Content-Length": String(blob.size),
      "X-Curio-TTS-Audio-Bytes": String(blob.size),
      ...buildTtsMetadataHeaders(metadata, {
        fallback: fallbackReason != null,
        fallbackReason,
      }),
    },
  });

const fetchCachedAudioBlob = async (
  url: string,
  provider: TtsMetadata["provider"],
): Promise<Blob | null> => {
  try {
    const response = await fetchWithTimeout(
      url,
      { cache: "no-store" },
      CACHE_READ_TIMEOUT_MS,
    );
    if (response.status !== 200) return null;
    if (provider === "edge") {
      const audio = new Uint8Array(await response.arrayBuffer());
      return isCompleteEdgeMp3(response.headers, audio)
        ? new Blob([audio], { type: "audio/mpeg" })
        : null;
    }
    const blob = await response.blob();
    return blob.size > 0 ? blob : null;
  } catch {
    return null;
  }
};

type PersistGeneratedAudioArgs = {
  articleId: Id<"articles">;
  sectionKey: string;
  sourceHash: string;
  blob: Blob;
  text: string;
  metadata: TtsMetadata;
  expectedExistingLedgerAssetKey?: string;
};

const persistGeneratedAudioAttempt = async ({
  articleId,
  sectionKey,
  sourceHash,
  blob,
  text,
  metadata,
  ledgerAssetKey,
  expectedExistingLedgerAssetKey,
}: PersistGeneratedAudioArgs & { ledgerAssetKey?: string }): Promise<void> => {
  const uploadAttestation = await createAudioCacheUploadAttestation();
  const uploadUrl = (await fetchMutation(anyApi.audio.generateUploadUrl, {
    attestation: uploadAttestation,
  })) as string;
  const uploadResponse = await fetchWithTimeout(
    uploadUrl,
    {
      method: "POST",
      headers: { "Content-Type": blob.type || "audio/mpeg" },
      body: blob,
    },
    CACHE_UPLOAD_TIMEOUT_MS,
  );
  if (!uploadResponse.ok) {
    throw new Error(`Audio cache upload failed with ${uploadResponse.status}`);
  }
  const uploadResult = (await uploadResponse.json()) as {
    storageId?: Id<"_storage">;
  };
  if (!uploadResult.storageId) {
    throw new Error("Audio cache upload did not return a storage ID.");
  }

  const ledgerArgs = ledgerAssetKey
    ? {
        byteLength: blob.size,
        ledgerAssetKey,
        expectedExistingLedgerAssetKey,
        ledgerSource: "interactive_article" as const,
      }
    : {};
  const saveArgs = {
    articleId,
    sectionKey,
    sourceHash,
    storageId: uploadResult.storageId,
    ttsNormVersion: metadata.ttsNormVersion,
    ttsCacheKey: metadata.ttsCacheKey,
    provider: metadata.provider,
    model: metadata.model,
    voiceId: metadata.voiceId,
    promptVersion: metadata.promptVersion,
    durationSeconds: estimateAudioDurationSeconds(text),
    ...ledgerArgs,
  };
  const saveAttestation = await createAudioCacheSaveAttestation(saveArgs);
  await fetchMutation(anyApi.audio.saveSectionAudioRecord, {
    ...saveArgs,
    attestation: saveAttestation,
  });
};

const persistGeneratedAudio = async (
  args: PersistGeneratedAudioArgs,
): Promise<void> => {
  const ledgerAssetKey = createAudioCacheLedgerAssetKey();
  try {
    await persistGeneratedAudioAttempt({ ...args, ledgerAssetKey });
  } catch (error) {
    if (ledgerAssetKey) {
      await recordAudioCacheWriteFailureBestEffort({
        ledgerAssetKey,
        source: "interactive_article",
        provider: args.metadata.provider,
      });
    }
    throw error;
  }
};

const isBoundedString = (value: unknown, maxLength: number): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.length <= maxLength;

export const POST = async (req: NextRequest) => {
  try {
    const body = (await req.json().catch(() => null)) as {
      slug?: unknown;
      sectionKey?: unknown;
      sourceHash?: unknown;
      provider?: unknown;
    } | null;
    if (
      !body ||
      !isBoundedString(body.slug, MAX_SLUG_LENGTH) ||
      !isBoundedString(body.sectionKey, MAX_SECTION_KEY_LENGTH) ||
      !isBoundedString(body.sourceHash, MAX_SOURCE_HASH_LENGTH)
    ) {
      return NextResponse.json(
        { error: "A valid article audio request is required." },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const requestedProvider = normalizeTtsProvider(
      typeof body.provider === "string" ? body.provider : undefined,
    );
    if (!requestedProvider) {
      return NextResponse.json(
        { error: "A supported TTS provider is required." },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const [article, session] = await Promise.all([
      getCanonicalArticle(body.slug),
      getSession(),
    ]);
    if (!article) {
      return NextResponse.json(
        { error: "Article not found." },
        { status: 404, headers: NO_STORE_HEADERS },
      );
    }

    const track = resolveCanonicalArticleNarrationTrack(
      article,
      body.sectionKey,
      body.sourceHash,
    );
    if (!track) {
      return NextResponse.json(
        { error: "Article narration changed; refresh and try again." },
        { status: 409, headers: NO_STORE_HEADERS },
      );
    }

    const providerAccess = resolveTtsProviderAccess({
      audience: session.userId ? "authenticated" : "public",
      requestedProvider,
      localMode: isLocalSpeechMode(),
    });
    const expectedMetadata = getTtsMetadata(
      getTtsProfile(providerAccess.provider),
    );
    const cacheArgs = article._id
      ? {
          articleId: article._id,
          ttsNormVersion: expectedMetadata.ttsNormVersion,
          ttsCacheKey: expectedMetadata.ttsCacheKey,
          sourceHashes: [
            { sectionKey: track.sectionKey, sourceHash: track.sourceHash },
          ],
        }
      : null;

    let expectedExistingLedgerAssetKey: string | undefined;
    if (cacheArgs) {
      try {
        const readAttestation =
          await createAudioCacheReadAttestation(cacheArgs);
        const cached = (await fetchMutation(
          anyApi.audio.getAllSectionAudioForServer,
          { ...cacheArgs, attestation: readAttestation },
          session.convexToken ? { token: session.convexToken } : {},
        )) as CachedSectionAudio;
        expectedExistingLedgerAssetKey =
          cached.ledgerAssetKeys?.[track.sectionKey];
        const url = cached.urls[track.sectionKey];
        if (
          url &&
          doesTtsMetadataMatch(
            cached.metadata[track.sectionKey],
            expectedMetadata,
          )
        ) {
          const cachedBlob = await fetchCachedAudioBlob(
            url,
            expectedMetadata.provider,
          );
          if (cachedBlob) {
            const cachedDurationSeconds = cached.durations?.[track.sectionKey];
            recordInteractiveCacheReadAfterResponse({
              provider: expectedMetadata.provider,
              hit: true,
              byteLength: cachedBlob.size,
              durationSeconds:
                typeof cachedDurationSeconds === "number" &&
                Number.isFinite(cachedDurationSeconds) &&
                cachedDurationSeconds > 0
                  ? cachedDurationSeconds
                  : estimateAudioDurationSeconds(track.text),
            });
            return audioResponse(
              cachedBlob,
              expectedMetadata,
              providerAccess.fallbackReason,
            );
          }
        }
      } catch (error) {
        if (req.signal.aborted) throw error;
        console.warn(
          "[article-audio-cache] Failed to read canonical section audio.",
        );
      }
      recordInteractiveCacheReadAfterResponse({
        provider: expectedMetadata.provider,
        hit: false,
        byteLength: 0,
        durationSeconds: 0,
      });
    }

    req.signal.throwIfAborted();
    if (!isLocalSpeechMode()) {
      const limited = await enforceRouteQuota({
        req,
        scope: "article-section-audio",
        label: "New section audio",
        limit: 120,
        windowMs: 10 * 60_000,
        signal: req.signal,
        timeoutMs: 5_000,
      });
      if (limited) return limited;
    }

    const apiBaseUrl = getRequestAudioGenerationBaseUrl(req.url);
    const generated = await generateTtsAudioWithMetadata(
      { text: track.text, provider: providerAccess.provider },
      {
        apiBaseUrl,
        signRequest: signTtsRequest,
        signal: req.signal,
        headers: isLocalSpeechMode()
          ? undefined
          : await getTrustedTtsGenerationHeaders(
              apiBaseUrl,
              "interactive_article",
            ),
      },
    );
    req.signal.throwIfAborted();
    const fallbackReason =
      providerAccess.fallbackReason ?? generated.fallbackReason;

    if (article._id) {
      after(async () => {
        try {
          await persistGeneratedAudio({
            articleId: article._id!,
            sectionKey: track.sectionKey,
            sourceHash: track.sourceHash,
            blob: generated.blob,
            text: track.text,
            metadata: generated.metadata,
            expectedExistingLedgerAssetKey,
          });
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError")
            return;
          console.warn(
            "[article-audio-cache] Failed to persist canonical section audio.",
          );
        }
      });
    }

    return audioResponse(generated.blob, generated.metadata, fallbackReason);
  } catch (error) {
    if (
      req.signal.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    ) {
      return new NextResponse(null, { status: 499 });
    }
    if (error instanceof TtsTimeoutError) {
      return NextResponse.json(
        { error: error.message },
        { status: 504, headers: NO_STORE_HEADERS },
      );
    }
    console.error("[/api/article/audio/section] request failed");
    return NextResponse.json(
      { error: "Article audio generation failed." },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
};
