import { fetchMutation, fetchQuery } from "convex/nextjs";
import { auth } from "@clerk/nextjs/server";
import { NextRequest, NextResponse } from "next/server";
import { api } from "@/convex/_generated/api";
import { createArticleAudioExportReadAttestation } from "@/lib/article-audio-export-attestation";
import {
  createPodcastAttachmentResponse,
  createPodcastInlineResponse,
  isPodcastDownloadRequest,
} from "@/lib/podcast-media-response";

const GUEST_MEDIA_CACHE_CONTROL =
  "public, max-age=300, s-maxage=300, stale-while-revalidate=900";
const PRIVATE_MEDIA_CACHE_CONTROL = "private, no-store";

const notFoundResponse = () =>
  NextResponse.json(
    { error: "Article audio export not found" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  );

const getExportViewer = async () => {
  try {
    const session = await auth();
    if (!session.userId) return null;
    const token = await session.getToken({ template: "convex" });
    return token ? { userId: session.userId, token } : null;
  } catch (error) {
    console.warn(
      "[article-audio-export] Convex auth token unavailable",
      error instanceof Error ? error.name : "Unknown authentication error",
    );
    return null;
  }
};

export const GET = async (
  req: NextRequest,
  { params }: { params: Promise<{ exportId: string }> },
) => {
  const { exportId } = await params;

  try {
    const viewer = await getExportViewer();
    const convexAuthOptions = viewer ? { token: viewer.token } : {};
    const storedIdentity = await fetchQuery(
      api.articleExports.getArticleAudioExportDownloadIdentity,
      { exportId },
      convexAuthOptions,
    );
    if (!storedIdentity || storedIdentity.exportId !== exportId) {
      return notFoundResponse();
    }

    const read = {
      exportId: storedIdentity.exportId,
      ttsCacheKey: storedIdentity.ttsCacheKey,
    };
    let articleExport;
    if (storedIdentity.access === "guest") {
      articleExport = await fetchQuery(
        api.articleExports.getArticleAudioExportById,
        read,
        convexAuthOptions,
      );
    } else if (
      storedIdentity.access === "owner" &&
      viewer &&
      storedIdentity.ownerUserId === viewer.userId
    ) {
      const attestation = await createArticleAudioExportReadAttestation(read);
      articleExport = await fetchMutation(
        api.articleExports.getArticleAudioExportForServer,
        { ...read, attestation },
        convexAuthOptions,
      );
    } else {
      // Includes an older Convex deployment that can't vouch for access.
      return notFoundResponse();
    }

    if (
      !articleExport ||
      articleExport._id !== storedIdentity.exportId ||
      articleExport.status !== "ready" ||
      !articleExport.audioUrl ||
      articleExport.access !== storedIdentity.access ||
      articleExport.ttsProvider !== storedIdentity.ttsProvider
    ) {
      return notFoundResponse();
    }

    const cacheControl =
      articleExport.access === "guest"
        ? GUEST_MEDIA_CACHE_CONTROL
        : PRIVATE_MEDIA_CACHE_CONTROL;

    if (isPodcastDownloadRequest(req)) {
      return await createPodcastAttachmentResponse({
        audioUrl: articleExport.audioUrl,
        byteLength: articleExport.byteLength,
        title: articleExport.title,
        fallbackFilename: "article-audio-export.mp3",
        cacheControl,
        request: req,
      });
    }

    if (articleExport.access === "owner") {
      return await createPodcastInlineResponse({
        audioUrl: articleExport.audioUrl,
        byteLength: articleExport.byteLength,
        cacheControl,
        request: req,
      });
    }

    return NextResponse.redirect(articleExport.audioUrl, {
      status: 307,
      headers: {
        "Cache-Control": cacheControl,
      },
    });
  } catch (error) {
    console.warn(
      "[article-audio-export] Unable to resolve a download",
      error instanceof Error ? error.name : "Unknown error",
    );
    return NextResponse.json(
      { error: "Failed to resolve article audio export" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
};

export const HEAD = GET;
