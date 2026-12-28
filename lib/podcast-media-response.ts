import { NextRequest, NextResponse } from "next/server";
import { normalizeStoredAudioContentType } from "@/lib/account-owned-audio-storage";

// An episode keeps its enclosure URL when repair replaces the underlying file.
export const PODCAST_MEDIA_CACHE_CONTROL = "no-store";

const sanitizeFilenamePart = (value: string): string =>
  value
    .normalize("NFKD")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/[^a-zA-Z0-9._ -]/g, "")
    .replace(/\s+/g, " ")
    .trim();

export const isPodcastDownloadRequest = (request: NextRequest): boolean =>
  request.nextUrl.searchParams.get("download") === "1";

export const buildPodcastDownloadFilename = (
  title: string,
  fallback: string,
): string => {
  const sanitized = sanitizeFilenamePart(title);
  const baseName = sanitized || fallback;
  return baseName.toLowerCase().endsWith(".mp3") ? baseName : `${baseName}.mp3`;
};

type MediaRequest = {
  audioUrl: string;
  // Stored alongside the authorized file. Older recordings can lack a size.
  byteLength?: number;
  cacheControl: string;
  request: NextRequest;
  upstreamTimeoutMs?: number;
};

const unsatisfiable = (size?: number) =>
  new NextResponse(null, {
    status: 416,
    headers: {
      "Cache-Control": "private, no-store",
      "Accept-Ranges": "bytes",
      Vary: "Range",
      ...(size !== undefined ? { "Content-Range": `bytes */${size}` } : {}),
    },
  });

const validSize = (value?: number) =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;

const readSize = (value?: string | null) =>
  value && /^\d+$/.test(value) ? validSize(Number(value)) : undefined;

type ByteRange = { start: number; end?: number };

// Convert a single bytes range to offsets Convex storage can serve.
// Clamp oversized suffixes and ends before sending them upstream.
const resolveByteRange = (header: string, size?: number): ByteRange | null => {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!parts) return null;
  const [, first, last] = parts;
  if (!first) {
    const suffix = Number(last);
    if (!size || !suffix) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (!Number.isSafeInteger(start) || (size !== undefined && start >= size)) {
    return null;
  }
  if (!last) return { start };
  const end =
    size === undefined ? Number(last) : Math.min(Number(last), size - 1);
  if (end < start) return null;
  return { start, end: validSize(end) };
};

const createPodcastMediaProxyResponse = async ({
  audioUrl,
  byteLength,
  cacheControl,
  request,
  contentDisposition,
  upstreamTimeoutMs = 15_000,
}: MediaRequest & { contentDisposition?: string }): Promise<NextResponse> => {
  const method = request.method === "HEAD" ? "HEAD" : "GET";
  const headers = new Headers();
  const requested = request.headers.get("Range");
  let size = validSize(byteLength);
  let range: ByteRange | null = null;
  const controller = new AbortController();
  const options = { cache: "no-store", signal: controller.signal } as const;
  const timeout = setTimeout(() => controller.abort(), upstreamTimeoutMs);
  let upstream: Response;
  try {
    // Convex storage expects absolute offsets. Only an older file without
    // a recorded length needs a size probe before a suffix request.
    // We support a single byte range. Ignore a list and serve the complete
    // authorized file rather than forwarding a multipart request to storage.
    if (requested && /^bytes=/i.test(requested) && !requested.includes(",")) {
      if (size === undefined && /^bytes=-\d+$/i.test(requested)) {
        const head = await fetch(audioUrl, { ...options, method: "HEAD" });
        size = readSize(head.headers.get("Content-Length"));
        if (head.status !== 200 || size === undefined) {
          throw new Error("Could not resolve podcast audio length.");
        }
      }
      range = resolveByteRange(requested, size);
      if (!range) return unsatisfiable(size);
      headers.set("Range", `bytes=${range.start}-${range.end ?? ""}`);
    }
    upstream = await fetch(audioUrl, { ...options, method, headers });
  } finally {
    // Bound the handshake, never the lifetime of a streamed audio body.
    clearTimeout(timeout);
  }

  const contentRange = upstream.headers.get("Content-Range");
  if (upstream.status === 416) {
    await upstream.body?.cancel();
    const total = /^bytes \*\/(\d+)$/i.exec(contentRange ?? "")?.[1];
    return unsatisfiable(readSize(total) ?? size);
  }
  if (upstream.status === 206) {
    const parts = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange ?? "");
    const first = Number(parts?.[1]);
    const last = Number(parts?.[2]);
    const total = readSize(parts?.[3]);
    // Legacy storage can return 206 with inverted offsets for a seek past EOF.
    if (range && total !== undefined && range.start >= total) {
      await upstream.body?.cancel();
      return unsatisfiable(total);
    }
    const length = upstream.headers.get("Content-Length");
    if (
      !range ||
      total === undefined ||
      first !== range.start ||
      last < first ||
      last >= total ||
      (range.end !== undefined && last > range.end) ||
      (size !== undefined && size !== total) ||
      (length !== null && readSize(length) !== last - first + 1)
    ) {
      await upstream.body?.cancel();
      throw new Error("Invalid podcast audio range response.");
    }
  }

  if (!upstream.ok || (method !== "HEAD" && !upstream.body)) {
    await upstream.body?.cancel();
    throw new Error(`Podcast audio fetch failed: ${upstream.status}`);
  }

  const responseHeaders = new Headers({
    "Cache-Control": cacheControl,
    "Content-Type": normalizeStoredAudioContentType(
      upstream.headers.get("Content-Type"),
    ),
    Vary: "Range",
  });
  if (contentDisposition) {
    responseHeaders.set("Content-Disposition", contentDisposition);
  }
  for (const name of ["Accept-Ranges", "Content-Length"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (upstream.status === 206 && contentRange) {
    responseHeaders.set("Content-Range", contentRange);
  }
  return new NextResponse(method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
};

export const createPodcastInlineResponse = (args: MediaRequest) =>
  createPodcastMediaProxyResponse(args);

export const createPodcastAttachmentResponse = ({
  title,
  fallbackFilename,
  cacheControl = PODCAST_MEDIA_CACHE_CONTROL,
  ...media
}: Omit<MediaRequest, "cacheControl"> & {
  title: string;
  fallbackFilename: string;
  cacheControl?: string;
}) =>
  createPodcastMediaProxyResponse({
    ...media,
    cacheControl,
    contentDisposition: `attachment; filename="${buildPodcastDownloadFilename(title, fallbackFilename)}"`,
  });
