import { fetchMutation } from "convex/nextjs";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { uploadBlobToConvexStorage } from "@/convex/lib/storageUpload";
import { addMp3MetadataToBlob } from "./audio-metadata";
import { FEATURED_PODCAST_TITLE, TRENDING_PODCAST_TITLE } from "./podcast-feed";
import { createPublicAudioWriteAttestation } from "./public-audio-write-attestation";

/** Retag the published file without selecting a voice or reconstructing the script. */
export const refreshPublishedEpisodeArtwork = async ({
  pipeline,
  date,
  owner,
  episode,
  title,
  artwork,
  artworkVersion,
}: {
  pipeline: "featured" | "trending";
  date: string;
  owner: string;
  episode: { storageId?: string; audioUrl: string | null; byteLength?: number };
  title: string;
  artwork: { data: Uint8Array; mimeType: string };
  artworkVersion: number;
}) => {
  if (!episode.audioUrl || !episode.storageId || !artwork.data.byteLength) {
    throw new Error(
      "Artwork refresh requires a published recording and artwork.",
    );
  }
  const response = await fetch(episode.audioUrl, { cache: "no-store" });
  if (response.status !== 200) {
    throw new Error(`Fetching published audio failed: ${response.status}`);
  }
  const audio = await response.blob();
  if (
    !audio.size ||
    (episode.byteLength != null && audio.size !== episode.byteLength)
  ) {
    throw new Error("Incomplete published recording during artwork refresh.");
  }
  const tagged = await addMp3MetadataToBlob(audio, {
    title,
    artist: "Curio Garden",
    album:
      pipeline === "featured" ? FEATURED_PODCAST_TITLE : TRENDING_PODCAST_TITLE,
    artwork,
  });
  const generateUploadUrl =
    pipeline === "featured"
      ? api.podcast.generateUploadUrl
      : api.trending.generateUploadUrl;
  const upload = async (blob: Blob) => {
    const attestation = await createPublicAudioWriteAttestation({
      pipeline,
      operation: "generate-upload-url",
      args: {},
    });
    const url = await fetchMutation(generateUploadUrl, { attestation });
    return await uploadBlobToConvexStorage(url, blob);
  };
  const [storageId, artworkStorageId] = await Promise.all([
    upload(tagged),
    upload(new Blob([Buffer.from(artwork.data)], { type: artwork.mimeType })),
  ]);
  const args = {
    pipeline,
    date,
    owner,
    sourceStorageId: episode.storageId as Id<"_storage">,
    sourceByteLength: audio.size,
    storageId,
    artworkStorageId,
    artworkVersion,
    byteLength: tagged.size,
  };
  await fetchMutation(api.podcast.refreshPublishedEpisodeArtwork, {
    ...args,
    attestation: await createPublicAudioWriteAttestation({
      pipeline,
      operation: "refresh-artwork",
      args,
    }),
  });
};
