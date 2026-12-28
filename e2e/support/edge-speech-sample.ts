import { statSync } from "node:fs";
import { edgeSpeechHeaders } from "../../test-utils/edge-tts-audio";

const path = "public/audio/curio-garden-listening-sample-edge-v1.mp3";

export const edgeSpeechSample = {
  path,
  headers: edgeSpeechHeaders(statSync(path).size),
};
