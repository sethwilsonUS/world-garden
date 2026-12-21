import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { assembleArticleAudio } from "./articleAudioPipeline";
import { articleAudioSectionCache } from "./articleAudioSectionCache";
import { uploadStreamToConvexStorage } from "./storageUpload";
import { PLAYLIST_ARIA_LEASE_PREFIX } from "./personalPlaylistPersistence";
import { getAudioGenerationBaseUrl } from "../../lib/audio-generation-url";
import { ACCOUNT_OWNED_AUDIO_STORAGE_CONTENT_TYPE } from "../../lib/account-owned-audio-storage";
import { recordOpaquePipelineOutcomeBestEffort } from "./aiCostPipelineInstrumentation";

export type PersonalPlaylistWorkerCtx = Pick<
  ActionCtx,
  "runMutation" | "runQuery"
>;

export const processViewerPlaylistEpisodeForCtx = async (
  ctx: PersonalPlaylistWorkerCtx,
  { episodeId }: { episodeId: Id<"personalPlaylistEpisodes"> },
) => {
  const owner = PLAYLIST_ARIA_LEASE_PREFIX + crypto.randomUUID();
  const claim = await ctx.runMutation(
    internal.personalPlaylist.markViewerPlaylistEpisodeRunningInternal,
    { episodeId, owner },
  );
  if (!claim.claimed) return;

  const { article, viewerTokenIdentifier } = claim;
  let pendingStorageId: Id<"_storage"> | undefined;
  try {
    const result = await assembleArticleAudio({
      ...articleAudioSectionCache(ctx, article._id, "personal_playlist"),
      article,
      albumTitle: "Curio Garden Personal Playlist",
      baseUrl: getAudioGenerationBaseUrl(),
      saveCombinedAudio: async ({ stream }) => {
        const uploadUrl = await ctx.runMutation(
          internal.audio.generateUploadUrlInternal,
          {},
        );
        const upload = await uploadStreamToConvexStorage(
          uploadUrl,
          stream,
          ACCOUNT_OWNED_AUDIO_STORAGE_CONTENT_TYPE,
        );
        pendingStorageId = upload.storageId;
        const registration = await ctx.runMutation(
          internal.personalPlaylist
            .registerViewerPlaylistEpisodeStorageInternal,
          {
            episodeId,
            viewerTokenIdentifier,
            owner,
            storageId: upload.storageId,
          },
        );
        if (!registration.registered) {
          pendingStorageId = undefined;
          throw new Error("Personal playlist episode lease was lost.");
        }
        return upload;
      },
      onProgress: async (progress) => {
        const update = await ctx.runMutation(
          internal.personalPlaylist.updateViewerPlaylistEpisodeProgressInternal,
          { episodeId, owner, ...progress },
        );
        if (!update.updated) {
          throw new Error("Personal playlist episode lease was lost.");
        }
      },
    });

    try {
      const completion = await ctx.runMutation(
        internal.personalPlaylist.completeViewerPlaylistEpisodeInternal,
        {
          episodeId,
          owner,
          viewerTokenIdentifier,
          storageId: result.storageId,
          durationSeconds: result.durationSeconds,
          byteLength: result.byteLength,
          narrationHash: result.narrationHash,
          ...result.metadata,
        },
      );
      if (!completion.completed) {
        throw new Error("Personal playlist episode could not be published.");
      }
      pendingStorageId = undefined;
    } finally {
      await recordOpaquePipelineOutcomeBestEffort(
        ctx,
        {
          namespace: "pipeline-personal-playlist",
          identityParts: [String(episodeId), owner],
        },
        {
          source: "personal_playlist",
          provider: result.metadata.provider,
          operation: "tts",
          generatedSections: result.generatedSectionCount,
          reusedSections: result.reusedSectionCount,
          recordedAt: Date.now(),
        },
      );
    }
  } catch (error) {
    if (pendingStorageId) {
      try {
        const discard = await ctx.runMutation(
          internal.personalPlaylist.discardViewerPlaylistEpisodeStorageInternal,
          {
            episodeId,
            viewerTokenIdentifier,
            owner,
            storageId: pendingStorageId,
          },
        );
        // Completion may have committed before its reply was lost.
        if (discard.referenced) return;
      } catch (discardError) {
        console.warn(
          "[personal-playlist] Upload cleanup deferred to the orphan sweep.",
          discardError instanceof Error
            ? discardError.name
            : typeof discardError,
        );
      }
    }
    await ctx.runMutation(
      internal.personalPlaylist.failViewerPlaylistEpisodeInternal,
      {
        episodeId,
        owner,
        lastError:
          error instanceof Error
            ? error.message
            : "Personal playlist episode generation failed.",
      },
    );
  }
};
