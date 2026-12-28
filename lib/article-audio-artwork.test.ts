import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import {
  ARTWORK_IMAGE_USER_AGENT,
  MAX_ARTWORK_IMAGE_BYTES,
} from "./artwork-image";
import { renderArticleAudioArtworkResponse } from "./article-audio-artwork";

const SAMPLE_PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const expectFullCover = async (response: Response) => {
  // ImageResponse does its rendering as the body is consumed.
  const bytes = Buffer.from(await response.arrayBuffer());
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("image/png");
  expect(bytes.byteLength).toBeLessThanOrEqual(MAX_ARTWORK_IMAGE_BYTES);
  expect(Array.from(bytes.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  expect(bytes.readUInt32BE(16)).toBe(3000);
  expect(bytes.readUInt32BE(20)).toBe(3000);
  return bytes;
};

const mockHttpFetch = (reply: () => Response) => {
  const realFetch = globalThis.fetch;
  const httpCalls: Array<{ url: string; init?: RequestInit }> = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (url.startsWith("data:")) {
      return await realFetch(input, init);
    }
    httpCalls.push({ url, init });
    return reply();
  });

  return httpCalls;
};

describe("renderArticleAudioArtworkResponse", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders three concurrent full-size covers within the worker deadline and identifies thumbnail requests", async () => {
    const httpCalls = mockHttpFetch(
      () =>
        new Response(SAMPLE_PNG_BYTES, {
          status: 200,
          headers: { "content-type": "image/png" },
        }),
    );

    const imageUrl =
      "https://upload.wikimedia.org/wikipedia/commons/4/4c/Ada_Lovelace.png";
    const [, , longTitle] = await Promise.all(
      [
        {
          title: "Ada Lovelace",
          summary: "English mathematician and writer.",
          imageUrl,
        },
        { title: "The Grey Havens" },
        {
          title: "Llanfairpwllgwyngyllgogerychwyrndrobwllllantysiliogogogoch",
          summary: "A village in Wales.",
        },
      ].map(async (input) =>
        expectFullCover(await renderArticleAudioArtworkResponse(input)),
      ),
    );
    // Long names must wrap before bright lettering reaches the outer margin.
    const margin = await sharp(longTitle)
      .extract({ left: 2850, top: 2000, width: 150, height: 800 })
      .greyscale()
      .raw()
      .toBuffer();
    expect(margin.some((pixel) => pixel > 200)).toBe(false);
    expect(httpCalls).toHaveLength(1);
    expect(httpCalls[0]?.url).toBe(imageUrl);
    expect(httpCalls[0]?.init).toEqual(
      expect.objectContaining({
        cache: "no-store",
        signal: expect.any(AbortSignal),
        headers: expect.objectContaining({
          "User-Agent": ARTWORK_IMAGE_USER_AGENT,
        }),
      }),
    );
  }, 35_000);

  it("falls back cleanly to a rendered PNG when the Wikimedia image fetch returns HTTP 429", async () => {
    const httpCalls = mockHttpFetch(
      () => new Response("Too many requests", { status: 429 }),
    );

    const response = await renderArticleAudioArtworkResponse({
      title: "Ada Lovelace",
      imageUrl:
        "https://upload.wikimedia.org/wikipedia/commons/4/4c/Ada_Lovelace.png",
    });
    await expectFullCover(response);
    expect(httpCalls).toHaveLength(1);
  }, 35_000);
});
