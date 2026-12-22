import { stripLeadingId3Tag } from "./audio-metadata";
import {
  hasExpectedTransportLength,
  InvalidEdgeAudioError,
  isEdgeMp3,
} from "./edge-tts-audio";
import {
  isExactCurrentEdgeAudioMetadata,
  type PublicEdgeAudioMetadata,
} from "./public-edge-audio-metadata";
import {
  getTrendingEpisodeAudioMetadata,
  isExactCurrentTrendingAudioMetadata,
} from "./trending-audio-profile";

export type PublishedAudio = PublicEdgeAudioMetadata & {
  audioUrl: string | null;
  byteLength?: number;
  ttsModel?: string;
};

/** Sync checks the entire recording without adding a download on page reads.
 * Only a confirmed missing or damaged recording can trigger generation.
 * Errors during transfer must leave the published recording alone. */
export const readPublishedAudio = async (recording: PublishedAudio) => {
  if (!recording.audioUrl?.trim()) return null;
  const response = await fetch(recording.audioUrl, {
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404 || response.status === 410) return null;
    throw new Error(`Fetching published audio failed: ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!hasExpectedTransportLength(response.headers, bytes.length)) {
    throw new InvalidEdgeAudioError();
  }
  if (
    !bytes.length ||
    (recording.byteLength != null && recording.byteLength !== bytes.length)
  ) {
    return null;
  }

  // A validated frame may itself contain "ID3". Replace only the leading tag.
  // Historical recordings can have other codecs and embedded section tags.
  const frames = stripLeadingId3Tag(bytes);
  if (isEdgeMp3(frames)) {
    return { bytes: frames, sourceByteLength: bytes.length, rawEdge: true };
  }
  if (
    isExactCurrentEdgeAudioMetadata(recording) ||
    isExactCurrentTrendingAudioMetadata(
      getTrendingEpisodeAudioMetadata(recording),
      "episode",
    )
  ) {
    return null;
  }
  return { bytes, sourceByteLength: bytes.length, rawEdge: false };
};

export const isPublishedAudioIntact = async (recording: PublishedAudio) =>
  (await readPublishedAudio(recording)) !== null;
