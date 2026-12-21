import {
  createRequestDeadline,
  runWithAbortSignal,
} from "../../lib/request-deadline";
import { type Id } from "../_generated/dataModel";

export const uploadBlobToConvexStorage = async (
  uploadUrl: string,
  blob: Blob,
  signal?: AbortSignal,
): Promise<Id<"_storage">> => {
  signal?.throwIfAborted();
  const response = await fetch(uploadUrl, {
    method: "POST",
    headers: { "Content-Type": blob.type || "audio/mpeg" },
    body: blob,
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    throw new Error(`Convex storage upload failed: ${response.status}`);
  }

  const body = (await response.json()) as { storageId?: Id<"_storage"> };
  if (!body.storageId) {
    throw new Error("Convex storage upload did not return a storageId");
  }

  return body.storageId;
};

export const uploadStreamToConvexStorage = async (
  uploadUrl: string,
  stream: ReadableStream<Uint8Array>,
  contentType = "audio/mpeg",
): Promise<{ storageId: Id<"_storage">; byteLength: number }> => {
  let byteLength = 0;
  // Only pull bytes when the upload needs them. A background pump could
  // otherwise hold the entire article or keep synthesizing after a failure.
  const reader = stream.getReader();
  const countingStream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        byteLength += value.byteLength;
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );

  // A cold upload can include synthesizing the entire article. Leave time
  // inside the ten-minute job window to cancel the stream and report failure.
  const deadline = createRequestDeadline(
    9 * 60_000,
    "Article audio upload timed out.",
  );
  try {
    return await runWithAbortSignal(deadline.signal, async () => {
      const response = await fetch(uploadUrl, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: countingStream,
        duplex: "half",
        signal: deadline.signal,
      } as RequestInit & { duplex: "half" });
      if (!response.ok) {
        throw new Error(`Convex storage upload failed: ${response.status}`);
      }

      const body = (await response.json()) as { storageId?: Id<"_storage"> };
      if (!body.storageId) {
        throw new Error("Convex storage upload did not return a storageId");
      }
      return { storageId: body.storageId, byteLength };
    });
  } finally {
    deadline.dispose();
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};
