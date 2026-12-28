import { describe, expect, it } from "vitest";
import { edgeMp3 } from "../test-utils/edge-tts-audio";
import { readStoredEdgeSectionAudio } from "./edge-tts-audio";

describe("reading stored Section Audio", () => {
  it("reuses verified legacy bytes but rejects a frame-aligned short recording with a known size", async () => {
    const stored = () =>
      new Response(edgeMp3(), { headers: { "Content-Length": "288" } });
    const legacy = await readStoredEdgeSectionAudio(stored());
    expect(legacy?.type).toBe("audio/mpeg");
    expect(new Uint8Array(await legacy!.arrayBuffer())).toEqual(edgeMp3());
    expect(await readStoredEdgeSectionAudio(stored(), 432)).toBeNull();
  });

  it("distinguishes missing objects and malformed frames from incomplete transfers", async () => {
    for (const status of [404, 410]) {
      expect(
        await readStoredEdgeSectionAudio(new Response(null, { status })),
      ).toBeNull();
    }
    const bad = edgeMp3();
    bad[144] = 0;
    expect(await readStoredEdgeSectionAudio(new Response(bad))).toBeNull();
    for (const response of [
      new Response(null, { status: 503 }),
      new Response(edgeMp3(), { status: 206 }),
      new Response(edgeMp3(), { headers: { "Content-Length": "432" } }),
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(edgeMp3());
          },
          pull(controller) {
            controller.error(new Error("late close"));
          },
        }),
      ),
    ]) {
      await expect(readStoredEdgeSectionAudio(response)).rejects.toThrow();
    }
  });

  it("allows a full multi-chunk section larger than one synthesis response", async () => {
    const section = new Blob(Array(15_000).fill(edgeMp3()));
    const response = new Response(section, {
      headers: { "Content-Encoding": "gzip", "Content-Length": "123" },
    });
    expect((await readStoredEdgeSectionAudio(response, 4_320_000))?.size).toBe(
      4_320_000,
    );
  });
});
