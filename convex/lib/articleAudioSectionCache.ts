import { createAudioCacheLedgerAssetKey } from "../../lib/audio-cache-ledger-key";
import { TTS_NORM_VERSION } from "../../lib/tts-normalize";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { recordCacheWriteFailureBestEffort } from "./aiCostPipelineInstrumentation";
import type { AssembleArticleAudioArgs } from "./articleAudioPipeline";
import { uploadBlobToConvexStorage } from "./storageUpload";

// Section Audio belongs to the public article. Combined uploads and worker
// leases stay with the requesting export or playlist.
export const articleAudioSectionCache = (
  ctx: Pick<ActionCtx, "runQuery" | "runMutation">,
  articleId: Id<"articles">,
  aiCostSource: "article_audio_export" | "personal_playlist",
): Pick<
  AssembleArticleAudioArgs,
  "aiCostSource" | "getCachedSectionAudio" | "saveSectionAudio"
> => ({
  aiCostSource,
  getCachedSectionAudio: ({ ttsCacheKey, sourceHashes }) =>
    ctx.runQuery(internal.audio.getAllSectionAudioInternal, {
      articleId,
      ttsNormVersion: TTS_NORM_VERSION,
      ttsCacheKey,
      sourceHashes,
    }),
  async saveSectionAudio({ blob, metadata, signal, ...section }) {
    const ledgerAssetKey = createAudioCacheLedgerAssetKey();
    try {
      const uploadUrl = await ctx.runMutation(
        internal.audio.generateUploadUrlInternal,
        {},
      );
      const storageId = await uploadBlobToConvexStorage(
        uploadUrl,
        blob,
        signal,
      );
      await ctx.runMutation(internal.audio.saveSectionAudioRecordInternal, {
        articleId,
        ...section,
        ...metadata,
        storageId,
        byteLength: blob.size,
        ...(ledgerAssetKey
          ? { ledgerAssetKey, ledgerSource: aiCostSource }
          : {}),
      });
    } catch (error) {
      if (ledgerAssetKey) {
        await recordCacheWriteFailureBestEffort(ctx, {
          eventKey: `cache-write-failure:${ledgerAssetKey}`,
          source: aiCostSource,
          provider: metadata.provider,
        });
      }
      throw error;
    }
  },
});
