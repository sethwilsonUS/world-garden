import { afterEach, describe, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import {
  PICTURE_OF_DAY_AUDIO_SCRIPT_VERSION,
  buildPictureOfDayAudioTitle,
  buildPictureOfDaySpeechScript,
  getPictureOfDayAudioState,
  syncPictureOfDayAudio,
} from "./picture-of-day-audio";
import type { WikipediaPictureOfDay } from "./featured-article";
import { getTtsMetadata, getTtsProfile } from "./tts-profile";
import { edgeMp3, edgeSpeechResponse } from "../test-utils/edge-tts-audio";
import {
  verifyPublicAudioWriteAttestation,
  type PublicAudioWriteOperation,
} from "./public-audio-write-attestation";
import type { ServerAttestation } from "./server-attestation";
import * as audioCacheLedger from "./audio-cache-ledger";
import { TTS_AI_COST_SOURCE_HEADER } from "./tts-source-attestation";

vi.mock("convex/nextjs", () => ({
  fetchMutation: vi.fn(),
  fetchQuery: vi.fn(),
}));

const picture = {
  title: "File:Hoverfly May 2008-8.jpg",
  pictureKey: "File:Hoverfly May 2008-8.jpg",
  altText: "A Marmelade fly on flight.",
  description: "A Marmelade fly on flight.",
  artist: "Alvesgaspar",
  credit: "Own work",
  filePage: "https://commons.wikimedia.org/wiki/File:Hoverfly_May_2008-8.jpg",
  license: {
    type: "CC BY-SA 3.0",
    url: "https://creativecommons.org/licenses/by-sa/3.0",
  },
} satisfies WikipediaPictureOfDay;

const PUBLICATION_SECRET = "picture-publication-secret";

const expectValidPictureWrite = async (
  operation: PublicAudioWriteOperation,
  args: unknown,
): Promise<Record<string, unknown>> => {
  const { attestation, ...writeArgs } = (args ?? {}) as Record<string, unknown>;
  await expect(
    verifyPublicAudioWriteAttestation({
      pipeline: "picture-of-day",
      operation,
      args: writeArgs,
      attestation: attestation as ServerAttestation | undefined,
      secret: PUBLICATION_SECRET,
    }),
  ).resolves.toBe(true);
  return writeArgs;
};

describe("picture of day audio", () => {
  afterEach(async () => {
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchMutation).mockReset();
    vi.mocked(fetchQuery).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("uses a stable script version", () => {
    expect(PICTURE_OF_DAY_AUDIO_SCRIPT_VERSION).toBe(1);
  });

  it("builds a descriptive title for the daily picture", () => {
    expect(buildPictureOfDayAudioTitle("2026-05-08")).toBe(
      "Picture of the Day: May 8, 2026",
    );
  });

  it("builds speech from description, artist, credit, source, and license", () => {
    const script = buildPictureOfDaySpeechScript({
      feedDateIso: "2026-05-08",
      picture,
    });

    expect(script).toContain(
      "Curio Garden. Picture of the Day for May 8, 2026.",
    );
    expect(script).toContain("A Marmelade fly on flight.");
    expect(script).toContain("Artist: Alvesgaspar.");
    expect(script).toContain("Credit: Own work.");
    expect(script).toContain(
      "Source file: File:Hoverfly May 2008-8.jpg on Wikimedia Commons.",
    );
    expect(script).toContain("License: CC BY-SA 3.0.");
  });

  it("uses useful fallbacks when optional Commons metadata is missing", () => {
    const script = buildPictureOfDaySpeechScript({
      feedDateIso: "2026-05-08",
      picture: {
        title: "File:Quiet garden.jpg",
        pictureKey: "File:Quiet garden.jpg",
        altText: "Wikipedia picture of the day",
        description: "",
      },
    });

    expect(script).toContain("The picture is titled File:Quiet garden.jpg.");
    expect(script).toContain(
      "Creator and license details were not included in the feed metadata.",
    );
  });

  it.each([false, true])(
    "leaves the same spoken script in its published voice (published during handoff = %s)",
    async (handoff) => {
      const { fetchMutation, fetchQuery } = await import("convex/nextjs");
      vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", PUBLICATION_SECRET);
      const feedDateIso = "2026-05-08";
      const existing = {
        _id: "picture-audio-1",
        feedDate: feedDateIso,
        pictureKey: picture.pictureKey,
        scriptVersion: 1,
        status: "ready",
        audioUrl: "https://cdn.example.com/marin.mp3",
        storageId: "historical",
        spokenText: buildPictureOfDaySpeechScript({ feedDateIso, picture }),
        voiceId: "marin",
        provider: "openai",
        updatedAt: 123,
      };
      vi.mocked(fetchQuery).mockResolvedValue(existing);
      if (handoff) vi.mocked(fetchQuery).mockResolvedValueOnce(null);
      const operations: string[] = [];
      vi.mocked(fetchMutation).mockImplementation(async (...[ref]) => {
        operations.push(getFunctionName(ref));
        return { claimed: true, updated: true };
      });
      const requests: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        requests.push(url);
        return new Response(edgeMp3());
      });

      await expect(
        syncPictureOfDayAudio({
          baseUrl: "https://curiogarden.org",
          feedDateIso,
          picture,
        }),
      ).resolves.toMatchObject({ status: "already_exists", audio: existing });
      expect(operations).toEqual(
        handoff
          ? [
              "pictureOfDay:claimPictureOfDayAudioJob",
              "pictureOfDay:finalizePictureOfDayAudioJob",
            ]
          : [],
      );
      expect(requests).toEqual([existing.audioUrl]);
    },
  );

  it("keeps the old recording available when replacement speech stops mid-stream", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", PUBLICATION_SECRET);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let persisted: Record<string, unknown> & {
      status: string;
      storageId: string;
      ttsCacheKey: string;
      audioUrl: string | null;
    } = {
      _id: "picture-audio-1",
      feedDate: "2026-05-08",
      pictureKey: picture.pictureKey,
      scriptVersion: PICTURE_OF_DAY_AUDIO_SCRIPT_VERSION,
      status: "ready",
      title: "Picture of the Day: May 8, 2026",
      spokenText: "Existing speech",
      storageId: "openai-storage",
      ttsCacheKey: "historical-marin",
      audioUrl: "https://cdn.example.com/openai.mp3",
      createdAt: 1,
      updatedAt: 1,
    };
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    const publicationOperations: PublicAudioWriteOperation[] = [];
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, args] = callArgs;
      const functionName = getFunctionName(reference);
      if (functionName === "pictureOfDay:claimPictureOfDayAudioJob") {
        await expectValidPictureWrite("claim-job", args);
        publicationOperations.push("claim-job");
        return { claimed: true } as never;
      }
      if (functionName === "pictureOfDay:finalizePictureOfDayAudioJob") {
        await expectValidPictureWrite("finalize-job", args);
        publicationOperations.push("finalize-job");
        return { updated: true } as never;
      }
      if (functionName === "pictureOfDay:savePictureOfDayAudio") {
        const writeArgs = await expectValidPictureWrite("save-record", args);
        publicationOperations.push("save-record");
        persisted = {
          ...persisted,
          ...writeArgs,
          audioUrl: (writeArgs as { storageId?: string }).storageId
            ? "https://cdn.example.com/replacement.mp3"
            : null,
          updatedAt: Date.now(),
        };
      }
      return undefined as never;
    });
    const ttsRequests: Array<{ provider?: string; source: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        ttsRequests.push({
          ...(JSON.parse(String(init?.body)) as { provider?: string }),
          source: new Headers(init?.headers).get(TTS_AI_COST_SOURCE_HEADER),
        });
        return edgeSpeechResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(edgeMp3().slice(0, 144));
            },
            pull(controller) {
              controller.error(new Error("connection lost"));
            },
          }),
        );
      }),
    );

    await expect(
      syncPictureOfDayAudio({
        baseUrl: "https://curiogarden.org",
        feedDateIso: "2026-05-08",
        picture,
      }),
    ).rejects.toThrow("connection lost");

    expect(ttsRequests).toEqual([
      expect.objectContaining({
        provider: "edge",
        source: "picture_of_day",
      }),
    ]);
    expect(persisted).toMatchObject({
      status: "ready",
      audioUrl: "https://cdn.example.com/openai.mp3",
      storageId: "openai-storage",
      ttsCacheKey: "historical-marin",
    });
    expect(publicationOperations).toEqual(["claim-job", "finalize-job"]);
    await expect(
      getPictureOfDayAudioState({
        feedDateIso: "2026-05-08",
        picture,
      }),
    ).resolves.toMatchObject({
      status: "ready",
      audioUrl: "https://cdn.example.com/openai.mp3",
    });
  });

  it("signs both failure writes when no prior audio can be preserved", async () => {
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", PUBLICATION_SECRET);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let persisted: Record<string, unknown> | null = null;
    const publicationOperations: PublicAudioWriteOperation[] = [];
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, args] = callArgs;
      const functionName = getFunctionName(reference);

      if (functionName === "pictureOfDay:claimPictureOfDayAudioJob") {
        await expectValidPictureWrite("claim-job", args);
        publicationOperations.push("claim-job");
        return { claimed: true } as never;
      }
      if (functionName === "pictureOfDay:savePictureOfDayAudio") {
        const writeArgs = await expectValidPictureWrite("save-record", args);
        publicationOperations.push("save-record");
        persisted = { ...writeArgs, audioUrl: null };
        return "picture-audio-1" as never;
      }
      if (functionName === "pictureOfDay:finalizePictureOfDayAudioJob") {
        await expectValidPictureWrite("finalize-job", args);
        publicationOperations.push("finalize-job");
        return { updated: true } as never;
      }

      throw new Error(`Unexpected mutation: ${functionName}`);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: "speech unavailable" }, { status: 503 }),
      ),
    );

    await expect(
      syncPictureOfDayAudio({
        baseUrl: "https://curiogarden.org",
        feedDateIso: "2026-05-08",
        picture,
      }),
    ).rejects.toThrow("speech unavailable");

    expect(publicationOperations).toEqual([
      "claim-job",
      "save-record",
      "save-record",
      "finalize-job",
    ]);
    expect(persisted).toMatchObject({
      status: "failed",
      lastError: expect.stringContaining("speech unavailable"),
      audioUrl: null,
    });
  });

  it("signs the exact payload for every successful publication write", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", PUBLICATION_SECRET);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const edgeMetadata = getTtsMetadata(getTtsProfile("edge"));
    let persisted: Record<string, unknown> | null = null;
    const publicationOperations: PublicAudioWriteOperation[] = [];
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockImplementation(async () => persisted as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, args] = callArgs;
      const functionName = getFunctionName(reference);

      if (functionName === "pictureOfDay:claimPictureOfDayAudioJob") {
        await expectValidPictureWrite("claim-job", args);
        publicationOperations.push("claim-job");
        return { claimed: true } as never;
      }
      if (functionName === "pictureOfDay:generateUploadUrl") {
        await expectValidPictureWrite("generate-upload-url", args);
        publicationOperations.push("generate-upload-url");
        return "https://uploads.example.com/picture" as never;
      }
      if (functionName === "pictureOfDay:savePictureOfDayAudio") {
        const writeArgs = await expectValidPictureWrite("save-record", args);
        publicationOperations.push("save-record");
        persisted = {
          _id: "picture-audio-1",
          ...writeArgs,
          audioUrl:
            writeArgs.status === "ready"
              ? "https://cdn.example.com/edge.mp3"
              : null,
          createdAt: 1,
          updatedAt: 2,
        };
        return "picture-audio-1" as never;
      }
      if (functionName === "pictureOfDay:finalizePictureOfDayAudioJob") {
        await expectValidPictureWrite("finalize-job", args);
        publicationOperations.push("finalize-job");
        return { updated: true } as never;
      }

      throw new Error(`Unexpected mutation: ${functionName}`);
    });

    const ttsRequests: Array<{ provider?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "https://uploads.example.com/picture") {
          return Response.json({ storageId: "edge-storage" });
        }

        ttsRequests.push(
          JSON.parse(String(init?.body)) as { provider?: string },
        );
        return edgeSpeechResponse();
      }),
    );

    await expect(
      syncPictureOfDayAudio({
        baseUrl: "https://curiogarden.org",
        feedDateIso: "2026-05-08",
        picture,
      }),
    ).resolves.toMatchObject({
      status: "created",
      audio: {
        status: "ready",
        provider: "edge",
        storageId: "edge-storage",
        ttsCacheKey: edgeMetadata.ttsCacheKey,
      },
    });

    expect(ttsRequests).toEqual([
      expect.objectContaining({ provider: "edge" }),
    ]);
    expect(publicationOperations).toEqual([
      "claim-job",
      "save-record",
      "generate-upload-url",
      "save-record",
      "finalize-job",
    ]);
    const readySaveArgs = vi
      .mocked(fetchMutation)
      .mock.calls.find(
        ([reference, args]) =>
          getFunctionName(reference) === "pictureOfDay:savePictureOfDayAudio" &&
          (args as { status?: string }).status === "ready",
      )?.[1] as Record<string, unknown> | undefined;
    expect(readySaveArgs).toMatchObject({
      ledgerAssetKey: expect.any(String),
      ledgerGeneratedAt: expect.any(Number),
    });
  });

  it("records a cache-write failure when generated narration cannot be saved", async () => {
    vi.stubEnv("AI_COST_LEDGER_MODE", "observe");
    vi.stubEnv("TTS_QUOTA_BYPASS_SECRET", PUBLICATION_SECRET);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recordWriteFailure = vi
      .spyOn(audioCacheLedger, "recordAudioCacheWriteFailureBestEffort")
      .mockResolvedValue(undefined);
    const { fetchMutation, fetchQuery } = await import("convex/nextjs");
    vi.mocked(fetchQuery).mockResolvedValue(null as never);
    vi.mocked(fetchMutation).mockImplementation(async (...callArgs) => {
      const [reference, args] = callArgs;
      const functionName = getFunctionName(reference);
      if (functionName === "pictureOfDay:claimPictureOfDayAudioJob") {
        return { claimed: true } as never;
      }
      if (functionName === "pictureOfDay:generateUploadUrl") {
        return "https://uploads.example.com/picture" as never;
      }
      if (functionName === "pictureOfDay:savePictureOfDayAudio") {
        const writeArgs = await expectValidPictureWrite("save-record", args);
        if (writeArgs.status === "ready") {
          throw new Error("ready save unavailable");
        }
        return "picture-audio-1" as never;
      }
      if (functionName === "pictureOfDay:finalizePictureOfDayAudioJob") {
        return { updated: true } as never;
      }
      throw new Error(`Unexpected mutation: ${functionName}`);
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === "https://uploads.example.com/picture") {
          return Response.json({ storageId: "edge-storage" });
        }
        return edgeSpeechResponse();
      }),
    );

    await expect(
      syncPictureOfDayAudio({
        baseUrl: "https://curiogarden.org",
        feedDateIso: "2026-05-08",
        picture,
      }),
    ).rejects.toThrow("ready save unavailable");

    expect(recordWriteFailure).toHaveBeenCalledOnce();
    expect(recordWriteFailure).toHaveBeenCalledWith({
      ledgerAssetKey: expect.any(String),
      source: "picture_of_day",
      provider: "edge",
    });
  });
});
