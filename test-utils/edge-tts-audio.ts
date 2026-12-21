/** Two silent frames in the raw 24 kHz mono format returned by Edge. */
export const edgeMp3 = (): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(288);
  bytes.set([0xff, 0xf3, 0x64, 0xc4]);
  bytes.set([0xff, 0xf3, 0x64, 0xc4], 144);
  return bytes;
};

export const edgeSpeechHeaders = (audioBytes: number) => ({
  "Content-Type": "audio/mpeg",
  "X-Curio-Edge-TTS-Version": "7.4.2",
  "X-Curio-TTS-Audio-Bytes": String(audioBytes),
  "X-Curio-TTS-Provider": "edge",
  "X-Curio-TTS-Model": "edge-tts",
  "X-Curio-TTS-Voice": "en-US-AriaNeural",
  "X-Curio-TTS-Prompt-Version": "edge-default",
  "X-Curio-TTS-Norm-Version": "ttsNorm:3",
  "X-Curio-TTS-Cache-Key":
    "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
});

export const edgeSpeechResponse = (body: BodyInit = edgeMp3()) =>
  new Response(body, { headers: edgeSpeechHeaders(288) });
