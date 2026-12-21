import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

/** Check both uploads in the transaction that makes them public. */
export const assertPodcastAssets = async (
  ctx: MutationCtx,
  assets: {
    storageId?: Id<"_storage">;
    artworkStorageId?: Id<"_storage">;
    byteLength?: number;
  },
) => {
  const [audio, artwork] = await Promise.all([
    assets.storageId && ctx.db.system.get("_storage", assets.storageId),
    assets.artworkStorageId &&
      ctx.db.system.get("_storage", assets.artworkStorageId),
  ]);
  if (
    !audio ||
    audio.size <= 0 ||
    audio.size !== assets.byteLength ||
    audio.contentType !== "audio/mpeg" ||
    !artwork ||
    artwork.size <= 0 ||
    (artwork.contentType !== "image/jpeg" &&
      artwork.contentType !== "image/png")
  ) {
    throw new Error("Podcast publication requires complete audio and artwork.");
  }
};
