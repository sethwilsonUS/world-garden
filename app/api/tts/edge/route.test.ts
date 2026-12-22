import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const request = (text: string, signal?: AbortSignal, voiceId?: string) =>
  new NextRequest("https://curiogarden.org/api/tts/edge", {
    method: "POST",
    body: JSON.stringify({ text, voiceId }),
    signal,
  });

describe("POST /api/tts/edge", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("LOCAL_MODE", "true");
    vi.stubEnv("EDGE_TTS_PYTHON_PATH", resolve("test-utils/fake-edge-tts.mjs"));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("returns only the complete MP3 and verified Aria identity from the child", async () => {
    const { POST } = await import("./route");
    const response = await POST(request("Silver lanterns."));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("audio/mpeg");
    expect(response.headers.get("Content-Length")).toBe("288");
    expect(response.headers.get("X-Curio-TTS-Audio-Bytes")).toBe("288");
    expect(response.headers.get("X-Curio-TTS-Voice")).toBe("en-US-AriaNeural");
    expect(response.headers.get("X-Curio-Edge-TTS-Version")).toBe("7.4.2");
    const data = new Uint8Array(await response.arrayBuffer());
    expect(data.length).toBe(288);
    expect(data.slice(0, 4)).toEqual(Uint8Array.of(0xff, 0xf3, 0x64, 0xc4));
  });

  it.each([
    "empty",
    "invalid",
    "incomplete",
    "failed",
    "wrong voice",
    "missing identity",
  ])(
    "rejects %s child output without exposing private error text",
    async (text) => {
      const { POST } = await import("./route");
      const response = await POST(request(text));
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({
        error: "Edge TTS generation failed",
      });
    },
  );

  it.each([
    [50_000, 499],
    [53_000, 504],
  ])(
    "keeps the local deadline between Python and its caller at %i ms",
    async (elapsed, status) => {
      vi.stubEnv("EDGE_TTS_TIMEOUT_MS", undefined);
      vi.stubEnv("TTS_UPSTREAM_TIMEOUT_MS", undefined);
      vi.stubEnv("NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS", undefined);
      const { POST } = await import("./route");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const caller = new AbortController();
      const pending = POST(request("hang", caller.signal));
      await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(elapsed);
      caller.abort();
      expect((await pending).status).toBe(status);
    },
  );

  it("cuts off a hung subprocess within the upstream deadline", async () => {
    vi.stubEnv("TTS_UPSTREAM_TIMEOUT_MS", "120");
    const { POST } = await import("./route");
    const response = await POST(request("hang"));
    expect(response.status).toBe(504);
    expect(await response.json()).toEqual({
      error: "Edge TTS generation timed out",
    });
  });

  it("cancels a running child when its caller disconnects", async () => {
    const { POST } = await import("./route");
    const controller = new AbortController();
    const pending = POST(request("hang", controller.signal));
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    expect((await pending).status).toBe(499);
  });

  it("declines a stale narrator with a single refresh instruction", async () => {
    const { POST } = await import("./route");
    const response = await POST(request("Read.", undefined, "en-US-GuyNeural"));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/refresh/i);
  });

  it.each([
    ["words", "word ".repeat(799) + "word", " word"],
    ["UTF-16 code units", "🌿".repeat(2048), "a"],
  ])(
    "accepts exactly the limit in %s and rejects one over",
    async (_, text, extra) => {
      const { POST } = await import("./route");
      expect((await POST(request(text))).status).toBe(200);
      expect((await POST(request(text + extra))).status).toBe(400);
    },
  );
});
