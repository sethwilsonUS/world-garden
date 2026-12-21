import { getFunctionName } from "convex/server";
import { NextRequest } from "next/server";
import { afterEach, expect, it, vi } from "vitest";
import { buildArticleNarrationTracks } from "@/lib/section-narration";
import { getEdgeTtsProfile } from "@/lib/tts-profile";
import { edgeMp3, edgeSpeechResponse } from "@/test-utils/edge-tts-audio";
import { POST } from "./route";

const fetchMutation = vi.hoisted(() => vi.fn());
const fetchQuery = vi.hoisted(() => vi.fn());
const tasks = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock("convex/nextjs", () => ({ fetchQuery, fetchMutation }));
vi.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    mutation = fetchMutation;
  },
}));
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ userId: null }),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => tasks.push(Promise.resolve().then(task)),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  tasks.length = 0;
});

const requestSectionWithBadMiddle = async (
  middle: () => Response | Promise<Response>,
) => {
  vi.stubEnv("LOCAL_MODE", "false");
  vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
  vi.stubEnv("AI_COST_LEDGER_MODE", "off");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://test.convex.cloud");
  vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", "test-only");
  vi.stubEnv("TTS_MAX_WORDS_PER_REQUEST", "1");
  vi.stubEnv("NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY", "1");
  vi.stubEnv("AUDIO_GENERATION_BASE_URL", "https://speech.example");
  vi.spyOn(console, "error").mockImplementation(() => {});

  const article = {
    _id: "article-1",
    slug: "Eriador",
    title: "Eriador",
    summary: "First. Middle. Last.",
    sections: [{ title: "History", level: 2, content: "Old roads." }],
  };
  const [summary, history] = buildArticleNarrationTracks(article);
  const request = ({ sectionKey, sourceHash }: typeof summary) =>
    new NextRequest("https://public.example/api/article/audio/section", {
      method: "POST",
      body: JSON.stringify({
        slug: article.slug,
        sectionKey,
        sourceHash,
        provider: "edge",
      }),
    });

  const writes: string[] = [];
  fetchQuery.mockResolvedValue(article);
  fetchMutation.mockImplementation(async (reference) => {
    const operation = getFunctionName(reference);
    if (operation === "rateLimits:consumeRouteQuota") return { allowed: true };
    if (operation === "audio:getAllSectionAudioForServer") {
      return {
        urls: {
          summary: "https://storage.example/unidentified.mp3",
          [history.sectionKey]: "https://storage.example/history.mp3",
        },
        metadata: {
          summary: { provider: "edge" },
          [history.sectionKey]: getEdgeTtsProfile(),
        },
      };
    }
    writes.push(operation);
    throw new Error("No audio should be stored");
  });

  const spoken: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input, init) => {
      if (String(input) !== "https://speech.example/api/tts") {
        return new Response(edgeMp3());
      }
      const { text } = JSON.parse(init.body);
      spoken.push(text);
      return text === "Middle." ? middle() : edgeSpeechResponse();
    }),
  );

  const failed = await POST(request(summary));
  const reusable = await POST(request(history));
  await Promise.all(tasks);
  expect(failed.headers.get("Cache-Control")).toBe("no-store");
  expect(failed.headers.has("X-Curio-TTS-Audio-Bytes")).toBe(false);
  expect(reusable.status).toBe(200);
  expect(new Uint8Array(await reusable.arrayBuffer())).toEqual(edgeMp3());
  expect(spoken).toEqual(["First.", "Middle."]);
  expect(writes).toEqual([]);
  return failed;
};

it("keeps other sections playable and never stores a partial replacement for an unidentified clip", async () => {
  const failed = await requestSectionWithBadMiddle(() =>
    edgeSpeechResponse(new Uint8Array(288)),
  );
  expect(failed.status).toBe(500);
});

it("returns a safe retry message when an upstream request times out", async () => {
  const failed = await requestSectionWithBadMiddle(() =>
    Response.json({ error: "Private provider details" }, { status: 504 }),
  );
  expect(failed.status).toBe(504);
  expect(await failed.json()).toEqual({
    error: "Audio took too long to load. Please try again.",
  });
});

it("returns the same retry message when the raw audio client times out", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS", undefined);
  const stalled = vi.fn(() => new Promise<Response>(() => {}));
  const pending = requestSectionWithBadMiddle(stalled);
  await vi.waitFor(() => expect(stalled).toHaveBeenCalledOnce());
  await vi.advanceTimersByTimeAsync(65_000);
  const failed = await pending;
  expect(failed.status).toBe(504);
  expect(await failed.json()).toEqual({
    error: "Audio took too long to load. Please try again.",
  });
});

it("preserves a refresh instruction across deployments without caching a partial section", async () => {
  const failed = await requestSectionWithBadMiddle(() =>
    Response.json({ error: "Private provider details" }, { status: 409 }),
  );
  expect(failed.status).toBe(409);
  expect(await failed.json()).toEqual({
    error: "The narrator changed. Refresh the page to listen.",
  });
});
