import { describe, expect, it, vi } from "vitest";
import nextConfig from "./next.config";

describe("nextConfig redirects", () => {
  it("permanently consolidates the www host onto the apex domain", async () => {
    expect(nextConfig.redirects).toBeTypeOf("function");

    await expect(nextConfig.redirects?.()).resolves.toContainEqual({
      source: "/:path*",
      has: [{ type: "host", value: "www.curiogarden.org" }],
      destination: "https://curiogarden.org/:path*",
      permanent: true,
    });
  });
});

it("sends dev:python speech to the standalone server before matching the local route", async () => {
  vi.stubEnv("USE_PYTHON_TTS", "true");
  vi.stubEnv("TTS_PORT", "3027");
  vi.resetModules();
  try {
    const { default: config } = await import("./next.config");
    await expect(config.rewrites?.()).resolves.toMatchObject({
      beforeFiles: [
        {
          source: "/api/tts/edge",
          destination: "http://127.0.0.1:3027/api/tts",
        },
      ],
    });
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
