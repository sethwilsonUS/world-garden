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

/**
 * Only a scheduled check downloads the whole recording. Never apply Aria's
 * frame layout to a historical voice. An interrupted check must leave the
 * published recording alone, even when the last received frame was valid.
 */
export const isPublishedAudioIntact = async (
  recording: PublicEdgeAudioMetadata & {
    audioUrl: string | null;
    byteLength?: number;
  },
): Promise<boolean> => {
  if (!recording.audioUrl?.trim()) return false;
  const response = await fetch(recording.audioUrl, {
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404 || response.status === 410) return false;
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
    return false;
  }
  return (
    !isExactCurrentEdgeAudioMetadata(recording) ||
    isEdgeMp3(stripLeadingId3Tag(bytes))
  );
};
