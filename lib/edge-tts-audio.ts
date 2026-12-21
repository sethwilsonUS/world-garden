import {
  DEFAULT_EDGE_TTS_VOICE,
  doesTtsMetadataMatch,
  getEdgeTtsProfile,
  parseTtsMetadataFromHeaders,
  type TtsMetadata,
} from "./tts-profile";

/**
 * Raw Edge output is MPEG-2 Layer III at 24 kHz mono, 48 kbps.
 * Every 576-sample frame is 144 bytes. Transport completion and the
 * declared length must also be verified, since a drop can align with a frame.
 * Keep this narrow for concatenation. Tags and other encodings belong outside
 * the raw synthesis contract.
 */
export const EDGE_MP3_FRAME_BYTES = 144;
export const MAX_EDGE_TTS_RESPONSE_BYTES = 4 * 1024 * 1024;

export const isEdgeMp3 = (audio: Uint8Array): boolean => {
  if (
    audio.length < 2 * EDGE_MP3_FRAME_BYTES ||
    audio.length % EDGE_MP3_FRAME_BYTES !== 0
  ) {
    return false;
  }

  for (let i = 0; i < audio.length; i += EDGE_MP3_FRAME_BYTES) {
    if (
      audio[i] !== 0xff ||
      audio[i + 1] !== 0xf3 ||
      (audio[i + 2] & 0xfe) !== 0x64 ||
      (audio[i + 3] & 0xc0) !== 0xc0
    ) {
      return false;
    }
  }
  return true;
};

export class InvalidEdgeAudioError extends Error {
  constructor() {
    super("The recording was incomplete. Please try again.");
  }
}

// Stored recordings predate the custom byte count. Check transport length
// when available and verify every frame, including the last one.
export const hasExpectedTransportLength = (headers: Headers, size: number) => {
  // Fetch decodes compressed responses, but Content-Length may still be
  // the size on the wire. Compare only uncompressed lengths.
  const encoding = headers.get("Content-Encoding")?.trim().toLowerCase();
  const contentLength =
    !encoding || encoding === "identity" ? headers.get("Content-Length") : null;
  return contentLength === null || contentLength === String(size);
};

export const isCompleteEdgeMp3 = (
  headers: Headers,
  audio: Uint8Array,
): boolean =>
  hasExpectedTransportLength(headers, audio.length) && isEdgeMp3(audio);

/** A complete section may contain many independently bounded requests. */
export const validateEdgeSectionAudio = (
  headers: Headers,
  audio: Uint8Array,
): TtsMetadata => {
  const metadata = parseTtsMetadataFromHeaders(headers);
  if (
    !metadata ||
    !doesTtsMetadataMatch(
      metadata,
      getEdgeTtsProfile(DEFAULT_EDGE_TTS_VOICE),
    ) ||
    headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !==
      "audio/mpeg" ||
    headers.get("X-Curio-TTS-Audio-Bytes") !== String(audio.length) ||
    !isCompleteEdgeMp3(headers, audio)
  ) {
    throw new InvalidEdgeAudioError();
  }
  return metadata;
};

export const validateEdgeTtsAudio = (
  headers: Headers,
  audio: Uint8Array,
): TtsMetadata => {
  if (audio.length > MAX_EDGE_TTS_RESPONSE_BYTES)
    throw new InvalidEdgeAudioError();
  return validateEdgeSectionAudio(headers, audio);
};

/** Read all the way to EOF, including errors after the advertised byte count. */
export const readEdgeTtsAudio = async (response: Response) => {
  const length = Number(response.headers.get("X-Curio-TTS-Audio-Bytes"));
  if (
    response.status !== 200 ||
    !response.body ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    length > MAX_EDGE_TTS_RESPONSE_BYTES
  ) {
    void response.body?.cancel().catch(() => {});
    throw new InvalidEdgeAudioError();
  }
  const audio = new Uint8Array(length);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.length > length) {
        void reader.cancel().catch(() => {});
        throw new InvalidEdgeAudioError();
      }
      audio.set(value, offset);
      offset += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== length) throw new InvalidEdgeAudioError();
  const metadata = validateEdgeTtsAudio(response.headers, audio);
  return { audio, metadata };
};

/** Missing or demonstrably corrupt storage is repairable. Let read failures
 * propagate so an outage can't cause regeneration of a healthy recording. */
export const readStoredEdgeSectionAudio = async (
  response: Response,
  expectedByteLength?: number,
): Promise<Blob | null> => {
  if (response.status !== 200) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 404 || response.status === 410) return null;
    throw new InvalidEdgeAudioError();
  }
  const audio = new Uint8Array(await response.arrayBuffer());
  if (!hasExpectedTransportLength(response.headers, audio.length)) {
    throw new InvalidEdgeAudioError();
  }
  if (
    (expectedByteLength !== undefined && audio.length !== expectedByteLength) ||
    !isEdgeMp3(audio)
  )
    return null;
  return new Blob([audio], { type: "audio/mpeg" });
};
