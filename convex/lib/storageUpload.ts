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
  // Keep storage reads paced by the upload even for very long articles.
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

  // Convex upload POSTs time out after two minutes. Leave time to clean up
  // inside the action after the preparation and transfer budgets expire.
  const deadline = createRequestDeadline(
    105_000,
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
