#!/usr/bin/env node
// Stand in for the local Python executable so the route exercises real pipes,
// process exit status and cancellation without a network dependency.
import { readFileSync } from "node:fs";

const { text } = JSON.parse(readFileSync(0, "utf8"));
const frame = Buffer.alloc(144);
frame.set([0xff, 0xf3, 0x64, 0xc4]);
const headers = {
  "Content-Type": "audio/mpeg",
  "Content-Length": "288",
  "X-Curio-TTS-Audio-Bytes": "288",
  "Cache-Control": "no-store",
  "X-Curio-Edge-TTS-Version": "7.4.2",
  "X-Curio-TTS-Voice": "en-US-AriaNeural",
  "X-Curio-TTS-Provider": "edge",
  "X-Curio-TTS-Model": "edge-tts",
  "X-Curio-TTS-Prompt-Version": "edge-default",
  "X-Curio-TTS-Norm-Version": "ttsNorm:3",
  "X-Curio-TTS-Cache-Key":
    "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
};
if (text === "empty") process.exit(0);
if (text === "wrong voice") headers["X-Curio-TTS-Voice"] = "en-US-GuyNeural";
if (text === "missing identity") delete headers["X-Curio-TTS-Cache-Key"];
if (text === "invalid") frame[0] = 0;
if (text === "incomplete") headers["Content-Length"] = "432";
if (text === "failed") {
  process.stderr.write("Private request info");
  process.exitCode = 1;
}
process.stdout.write(JSON.stringify(headers) + "\n");
process.stdout.write(frame);
process.stdout.write(frame);
if (text === "hang") {
  // Hold the process open after writing a valid-looking payload.
  setTimeout(() => {}, 1200);
}
