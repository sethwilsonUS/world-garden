/** Local subprocess adapter. Vercel maps /api/tts/edge to _python/tts.py. */
import { execFile } from "node:child_process";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import {
  validateEdgeTtsAudio,
  MAX_EDGE_TTS_RESPONSE_BYTES,
} from "@/lib/edge-tts-audio";
import { readTtsRequest } from "@/lib/tts-request-attestation";
import { createRequestDeadline } from "@/lib/request-deadline";
import {
  DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST,
  getServerTtsMaxWordsPerRequest,
} from "@/lib/tts-contract";
import {
  buildTtsMetadataHeaders,
  DEFAULT_EDGE_TTS_VOICE,
} from "@/lib/tts-profile";

const PYTHON_PATH =
  process.env.EDGE_TTS_PYTHON_PATH ??
  path.join(
    process.env.EDGE_TTS_VENV_DIR ?? path.join(process.cwd(), ".edge-tts-venv"),
    "bin",
    "python3",
  );

const timeoutMs = (value: string | undefined, defaultMs: number) => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultMs;
};

const edgeDeadlineMs = () =>
  Math.floor(
    0.95 *
      Math.min(
        timeoutMs(process.env.EDGE_TTS_TIMEOUT_MS, 40_000),
        timeoutMs(process.env.TTS_UPSTREAM_TIMEOUT_MS, 45_000),
        timeoutMs(process.env.NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS, 65_000),
      ),
  );

const generateWithEdgeTts = (
  text: string,
  signal: AbortSignal,
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    // execFile only reports success once the pipes close and the child exits 0.
    const proc = execFile(
      PYTHON_PATH,
      ["-m", "_python.tts"],
      {
        encoding: "buffer",
        maxBuffer: MAX_EDGE_TTS_RESPONSE_BYTES + 4096,
        signal,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    proc.stdin?.on("error", reject);
    proc.stdin?.end(JSON.stringify({ text }));
  });

export const POST = async (req: NextRequest) => {
  const request = await readTtsRequest(req, "/api/tts/edge");
  if ("response" in request) return request.response;
  const { body } = request;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  if (
    !text ||
    text.length > DEFAULT_TTS_MAX_CHARACTERS_PER_REQUEST ||
    text.split(/\s+/).length > getServerTtsMaxWordsPerRequest()
  ) {
    return NextResponse.json({ error: "Invalid speech text" }, { status: 400 });
  }

  if (body.voiceId !== undefined && body.voiceId !== DEFAULT_EDGE_TTS_VOICE) {
    return NextResponse.json(
      { error: "The narrator changed. Refresh the page to listen." },
      { status: 409 },
    );
  }

  const deadline = createRequestDeadline(
    edgeDeadlineMs(),
    "Edge TTS generation timed out",
    req.signal,
  );
  try {
    deadline.signal.throwIfAborted();
    const output = await generateWithEdgeTts(text, deadline.signal);
    deadline.signal.throwIfAborted();
    const line = output.indexOf(0x0a);
    if (line <= 0 || line > 4096) throw new Error("Missing audio headers");
    const headers = new Headers(JSON.parse(output.toString("utf8", 0, line)));
    const audio = output.subarray(line + 1);
    const metadata = validateEdgeTtsAudio(headers, audio);
    const version = headers.get("X-Curio-Edge-TTS-Version");
    if (!version) throw new Error("Missing Edge release");

    return new NextResponse(new Uint8Array(audio), {
      headers: {
        ...buildTtsMetadataHeaders(metadata),
        "X-Curio-Edge-TTS-Version": version,
        "Content-Type": "audio/mpeg",
        "Content-Length": String(audio.length),
        "X-Curio-TTS-Audio-Bytes": String(audio.length),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (req.signal.aborted) return new NextResponse(null, { status: 499 });
    if (
      deadline.signal.aborted ||
      (error instanceof Error && "code" in error && error.code === 124)
    ) {
      return NextResponse.json(
        { error: "Edge TTS generation timed out" },
        { status: 504 },
      );
    }
    return NextResponse.json(
      { error: "Edge TTS generation failed" },
      { status: 502 },
    );
  } finally {
    deadline.dispose();
  }
};
