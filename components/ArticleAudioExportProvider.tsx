"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useAuth } from "@clerk/nextjs";
import { useConvexAuth, useMutation, useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { type Id } from "@/convex/_generated/dataModel";
import { ConvexError } from "convex/values";
import { AUDIO_QUEUE_CAPACITY } from "@/lib/audio-queue";
import {
  ArticleAudioExportTray,
  type TrayJob,
} from "@/components/ArticleAudioExportTray";

const ACCESS_CHANGED =
  "We couldn't verify the account for this export. Refresh the page and try again.";
const CLIENT_ID_STORAGE_KEY = "cg-article-audio-export-client-id";

type ArticleAudioExportJob = {
  _id: string;
  articleId: string;
  title: string;
  status: "queued" | "running" | "ready" | "failed";
  stage?: "queued" | "rendering_audio" | "packaging";
  sectionCount: number;
  completedSectionCount: number;
  narrationHash?: string;
  ttsCacheKey?: string;
  ttsProvider?: string;
  producedTtsCacheKey?: string;
  matchesCurrentRequest: boolean;
  createdAt: number;
  updatedAt: number;
};

type StartingJob = {
  articleId: string;
  retryExportId?: string;
  title: string;
  startedAt: number;
};

type DirectDownloadToast = {
  _id: string;
  title: string;
  href: string;
  createdAt: number;
  updatedAt: number;
};

type ArticleAudioExportContextValue = {
  exportSession: number;
  jobs: ArticleAudioExportJob[];
  queueExport: (args: {
    articleId: string;
    title: string;
  }) => Promise<{ exportId: string; status: ArticleAudioExportJob["status"] }>;
  dismissExport: (exportId: string) => Promise<void>;
  isStartingArticle: (articleId: string) => boolean;
  registerDirectDownload: (args: { title: string; href: string }) => void;
};

const ArticleAudioExportContext =
  createContext<ArticleAudioExportContextValue | null>(null);

const emptySubscribe = () => () => {};

let fallbackClientId: string | null = null;

const createClientId = (): string => {
  if (
    typeof window !== "undefined" &&
    typeof window.crypto?.randomUUID === "function"
  ) {
    return window.crypto.randomUUID();
  }

  return `client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
};

const readClientIdSnapshot = (): string | null => {
  if (typeof window === "undefined") return null;

  try {
    return (
      window.localStorage.getItem(CLIENT_ID_STORAGE_KEY) ?? fallbackClientId
    );
  } catch {
    return fallbackClientId;
  }
};

const ensureClientId = (): string => {
  const existing = readClientIdSnapshot();
  if (existing) return existing;

  const created = createClientId();
  fallbackClientId = created;
  try {
    window.localStorage.setItem(CLIENT_ID_STORAGE_KEY, created);
  } catch {
    // Restricted storage contexts can still use the in-memory ID for this tab.
  }
  return created;
};

export const ArticleAudioExportProvider = ({
  children,
}: {
  children: ReactNode;
}) => {
  const { isLoaded, isSignedIn, userId, sessionId } = useAuth();
  const { isLoading, isAuthenticated } = useConvexAuth();
  const isAuthBridgePending = !isLoaded || isLoading;
  const expectedAccess = useMemo(() => {
    if (isAuthBridgePending || isSignedIn !== isAuthenticated) return null;
    if (isSignedIn && userId) return { kind: "owner", userId } as const;
    if (isSignedIn === false && !userId) return { kind: "guest" } as const;
    return null;
  }, [isAuthBridgePending, isSignedIn, isAuthenticated, userId]);
  const hasMounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  const [clientId, setClientId] = useState<string | null>(readClientIdSnapshot);
  const [startingJobs, setStartingJobs] = useState<StartingJob[]>([]);
  const [directDownloads, setDirectDownloads] = useState<DirectDownloadToast[]>(
    [],
  );
  const [announcements, setAnnouncements] = useState({
    sessionVersion: 0,
    polite: "",
    failedId: "",
  });
  const previousTrayRef = useRef<TrayJob[]>([]);
  const access = expectedAccess?.kind;
  const [session, setSession] = useState({
    access,
    userId,
    sessionId,
    version: 0,
  });
  // Only the tray remounts. The controller uses this local version to discard
  // late replies, including after the same reader signs back in.
  if (
    session.access !== access ||
    session.userId !== userId ||
    session.sessionId !== sessionId
  ) {
    const version = session.version + 1;
    setSession({ access, userId, sessionId, version });
    setStartingJobs([]);
    setDirectDownloads([]);
    setAnnouncements({ sessionVersion: version, polite: "", failedId: "" });
  }
  useEffect(() => {
    previousTrayRef.current = [];
  }, [session]);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setClientId((current) => current ?? ensureClientId());
    });

    return () => {
      cancelled = true;
    };
  }, []);

  const queriedJobs = useQuery(
    api.articleExports.getRecentArticleAudioExports,
    clientId && expectedAccess
      ? { clientId, limit: AUDIO_QUEUE_CAPACITY, expectedAccess }
      : "skip",
  );
  const mergedJobs = useMemo<ArticleAudioExportJob[]>(() => {
    if (!expectedAccess) return [];
    const jobs = (queriedJobs ?? []).filter(
      (job) =>
        job.access === expectedAccess.kind &&
        (expectedAccess.kind === "guest" ||
          job.ownerUserId === expectedAccess.userId),
    );
    const activeArticleIds = new Set<string>(
      jobs
        .filter((job) => job.matchesCurrentRequest && job.status !== "failed")
        .map((job) => job.articleId),
    );
    const activeCount = jobs.filter(
      (job) => job.status === "running" || job.status === "queued",
    ).length;
    // A second pending card could push the focused Retry control out of a
    // full tray before the reply.
    const optimisticJobs = startingJobs
      .filter(
        (job) => !job.retryExportId && !activeArticleIds.has(job.articleId),
      )
      .slice(0, Math.max(0, AUDIO_QUEUE_CAPACITY - activeCount))
      .map(
        (job) =>
          ({
            _id: `pending-${job.articleId}`,
            articleId: job.articleId,
            title: job.title,
            status: "queued",
            stage: "queued",
            sectionCount: 0,
            completedSectionCount: 0,
            matchesCurrentRequest: true,
            createdAt: job.startedAt,
            updatedAt: job.startedAt,
          }) satisfies ArticleAudioExportJob,
      );

    return [...optimisticJobs, ...jobs]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, AUDIO_QUEUE_CAPACITY);
  }, [expectedAccess, queriedJobs, startingJobs]);
  const trayJobs = useMemo<TrayJob[]>(() => {
    const exportJobs = mergedJobs.map(
      (job) =>
        ({
          ...job,
          kind: "export",
          ...(job._id.startsWith("pending-")
            ? {
                statusLabelOverride: "Requesting export",
                progressLabelOverride: "Checking for an existing download.",
              }
            : {}),
          downloadHref:
            job.status === "ready"
              ? `/api/article/audio-export/${job._id}?download=1`
              : undefined,
        }) satisfies TrayJob,
    );
    const downloadJobs = directDownloads.map(
      (job) =>
        ({
          _id: job._id,
          title: job.title,
          status: "ready",
          sectionCount: 0,
          completedSectionCount: 0,
          createdAt: job.createdAt,
          updatedAt: job.updatedAt,
          downloadHref: job.href,
          kind: "download",
          statusLabelOverride: "Download started",
          progressLabelOverride:
            "Your browser should start the download. If it does not, download it again here.",
        }) satisfies TrayJob,
    );

    return [...downloadJobs, ...exportJobs]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, AUDIO_QUEUE_CAPACITY);
  }, [directDownloads, mergedJobs]);

  const startExport = useMutation(api.articleExports.startArticleAudioExport);
  const dismissExportMutation = useMutation(
    api.articleExports.dismissArticleAudioExport,
  );
  const announcedFailure = trayJobs.find(
    (job) => job._id === announcements.failedId && job.status === "failed",
  );

  useEffect(() => {
    let nextPolite = "";
    let failedId = "";
    const previous = previousTrayRef.current;
    const oldest =
      previous.length === AUDIO_QUEUE_CAPACITY
        ? previous.at(-1)?.updatedAt
        : undefined;
    let retained = false;

    for (const job of trayJobs) {
      const previousStatus = previous.find(
        (item) => item._id === job._id,
      )?.status;
      // Removing a card from a full tray reveals older history below the
      // retained cards. It hasn't just queued, finished or failed.
      if (previousStatus) retained = true;
      else if (retained && oldest !== undefined && job.updatedAt <= oldest)
        continue;

      if (!previousStatus && job.kind === "download") {
        nextPolite = `Download started for ${job.title}.`;
        continue;
      }

      if (job._id.startsWith("pending-") || previousStatus === job.status)
        continue;

      if (job.status === "queued") {
        nextPolite = `Article audio queued for ${job.title}.`;
      } else if (
        job.status === "running" &&
        (previousStatus === "failed" ||
          (!previousStatus && oldest !== undefined))
      ) {
        nextPolite = `Preparing article audio for ${job.title}.`;
      } else if (job.status === "ready") {
        nextPolite = `Article audio for ${job.title} is ready to download.`;
      } else if (job.status === "failed") {
        failedId = job._id;
      }
    }

    const emptied = !trayJobs.length && previous.length > 0;
    previousTrayRef.current = trayJobs;

    if (!emptied && !nextPolite && !failedId) return;

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      // Clear the opposite region so repeated failures and retries always
      // change its text, even when the same job fails twice in a row.
      setAnnouncements((current) => ({
        ...current,
        polite: nextPolite,
        failedId,
      }));
    });

    return () => {
      cancelled = true;
    };
  }, [trayJobs]);

  const queueExport = useCallback(
    async ({
      articleId,
      title,
      retryExportId,
    }: {
      articleId: string;
      title: string;
      retryExportId?: string;
    }) => {
      if (isAuthBridgePending) {
        throw new Error(
          "Article audio exports are still connecting to your account. Try again in a moment.",
        );
      }

      if (!expectedAccess) throw new Error(ACCESS_CHANGED);
      const resolvedClientId =
        clientId ?? (typeof window === "undefined" ? "" : ensureClientId());

      if (!resolvedClientId) {
        throw new Error("Article export client is not ready yet.");
      }

      if (!clientId) {
        setClientId((current) => current ?? resolvedClientId);
      }

      const pending = {
        articleId,
        title,
        retryExportId,
        startedAt: Date.now(),
      };
      setStartingJobs((current) =>
        current.some((job) => job.articleId === articleId)
          ? current
          : [...current, pending],
      );

      try {
        const result = await startExport({
          clientId: resolvedClientId,
          articleId: articleId as Id<"articles">,
          ...(retryExportId
            ? { retryExportId: retryExportId as Id<"articleAudioExports"> }
            : {}),
          expectedAccess,
        });
        if (result.access !== expectedAccess.kind) {
          throw new ConvexError(ACCESS_CHANGED);
        }
        return {
          exportId: result.exportId as string,
          status: result.status as ArticleAudioExportJob["status"],
        };
      } catch (error) {
        if (error instanceof ConvexError && typeof error.data === "string") {
          throw new Error(error.data, { cause: error });
        }
        throw new Error(
          "Could not start the export. Refresh the page and try again.",
          {
            cause: error,
          },
        );
      } finally {
        setStartingJobs((current) => current.filter((job) => job !== pending));
      }
    },
    [clientId, isAuthBridgePending, expectedAccess, startExport],
  );

  const dismissExport = useCallback(
    async (exportId: string) => {
      if (!clientId || !expectedAccess) return;
      const result = await dismissExportMutation({
        exportId: exportId as Id<"articleAudioExports">,
        clientId,
        expectedAccess,
      }).catch((error: unknown) => {
        throw new Error(ACCESS_CHANGED, { cause: error });
      });
      if (!result.dismissed) throw new Error(ACCESS_CHANGED);
    },
    [clientId, dismissExportMutation, expectedAccess],
  );

  const isStartingArticle = useCallback(
    (articleId: string) =>
      startingJobs.some((job) => job.articleId === articleId),
    [startingJobs],
  );

  const registerDirectDownload = useCallback(
    ({ title, href }: { title: string; href: string }) => {
      setDirectDownloads((current) => {
        const next = [
          {
            _id: `download-${title}-${href}`,
            title,
            href,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          ...current.filter((job) => job.href !== href),
        ];
        return next.slice(0, AUDIO_QUEUE_CAPACITY);
      });
    },
    [],
  );

  const value = useMemo<ArticleAudioExportContextValue>(
    () => ({
      exportSession: session.version,
      jobs: mergedJobs,
      queueExport,
      dismissExport,
      isStartingArticle,
      registerDirectDownload,
    }),
    [
      session.version,
      mergedJobs,
      queueExport,
      dismissExport,
      isStartingArticle,
      registerDirectDownload,
    ],
  );

  return (
    <ArticleAudioExportContext.Provider value={value}>
      {children}
      {hasMounted ? (
        <ArticleAudioExportTray
          key={session.version}
          jobs={trayJobs}
          onDismiss={(exportId) => {
            if (exportId.startsWith("download-")) {
              setDirectDownloads((current) =>
                current.filter((job) => job._id !== exportId),
              );
              return;
            }
            if (exportId.startsWith("pending-")) {
              const articleId = exportId.slice("pending-".length);
              setStartingJobs((current) =>
                current.filter((job) => job.articleId !== articleId),
              );
              return;
            }
            return dismissExport(exportId);
          }}
          onRetry={async (articleId, title, retryExportId) => {
            // Two failed requests can resolve to exactly the same recording.
            setAnnouncements((current) => ({ ...current, polite: "" }));
            const { exportId, status } = await queueExport({
              articleId,
              title,
              retryExportId,
            });
            // An unchanged visible job won't trigger a new status announcement.
            // Ignore a stale job or session, even if the same reader returns.
            const matches = (job: TrayJob) =>
              job._id === exportId && job.status === status;
            if (
              status !== "failed" &&
              previousTrayRef.current.some(matches) &&
              trayJobs.some(matches)
            ) {
              const polite = {
                ready: `The existing download for ${title} is ready.`,
                queued: `Article audio for ${title} is already queued.`,
                running: `Article audio for ${title} is already in progress.`,
              }[status];
              setAnnouncements((current) =>
                current.sessionVersion === session.version
                  ? { ...current, polite }
                  : current,
              );
            }
          }}
          politeAnnouncement={announcements.polite}
          assertiveAnnouncement={
            announcedFailure
              ? `Article audio export failed for ${announcedFailure.title}.`
              : ""
          }
        />
      ) : null}
    </ArticleAudioExportContext.Provider>
  );
};

export const ArticleAudioExportFallbackProvider = ({
  children,
}: {
  children: ReactNode;
}) => {
  const value = useMemo<ArticleAudioExportContextValue>(
    () => ({
      exportSession: 0,
      jobs: [],
      queueExport: async () => {
        throw new Error("Article audio exports are unavailable in local mode.");
      },
      dismissExport: async () => {},
      isStartingArticle: () => false,
      registerDirectDownload: () => {},
    }),
    [],
  );

  return (
    <ArticleAudioExportContext.Provider value={value}>
      {children}
    </ArticleAudioExportContext.Provider>
  );
};

export const useArticleAudioExports = () => {
  const value = useContext(ArticleAudioExportContext);
  if (!value) {
    throw new Error(
      "useArticleAudioExports() must be used within ArticleAudioExportProvider.",
    );
  }
  return value;
};
