"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";

export type TrayJob = {
  _id: string;
  title: string;
  status: "queued" | "running" | "ready" | "failed";
  stage?: "queued" | "rendering_audio" | "packaging";
  sectionCount: number;
  completedSectionCount: number;
  createdAt: number;
  updatedAt: number;
  articleId?: string;
  matchesCurrentRequest?: boolean;
  lastError?: string;
  downloadHref?: string;
  producedTtsCacheKey?: string;
  statusLabelOverride?: string;
  progressLabelOverride?: string;
  kind: "export" | "download";
};

const statusLabel = (job: TrayJob): string => {
  if (job.statusLabelOverride) return job.statusLabelOverride;
  if (job.status === "ready") return "Ready to download";
  if (job.status === "failed") return "Export failed";
  if (job.stage === "packaging") return "Packaging MP3";
  if (job.status === "queued") return "Queued";
  if (job.status === "running") return "Preparing article audio";
  return "Preparing article audio";
};

// A historical request for Marin may actually have produced Aria.
const recordedVoice = (job: TrayJob): string | undefined => {
  if (job.status !== "ready") return undefined;
  const key = job.producedTtsCacheKey;
  if (key?.startsWith("tts:edge:edge-tts:en-US-AriaNeural:")) return "Aria";
  if (key?.startsWith("tts:openai:gpt-4o-mini-tts:marin:")) return "Marin";
  return undefined;
};

const describeRecording = (job: TrayJob, jobs: TrayJob[]) => {
  const title = job.title;
  if (job.kind !== "export" || job.status !== "ready") return { title };
  const voice = recordedVoice(job);
  if (voice) {
    return {
      title: `${title}, narrated by ${voice}`,
      detail: `Narrated by ${voice}.`,
    };
  }

  // Reusing a file can change its position in the tray, but not its creation order.
  const recordings = jobs
    .filter(
      (other) =>
        other.kind === "export" &&
        other.status === "ready" &&
        other.title === title,
    )
    .toSorted(
      (a, b) => a.createdAt - b.createdAt || a._id.localeCompare(b._id),
    );
  if (recordings.length < 2) return { title };
  const position = `${recordings.indexOf(job) + 1} of ${recordings.length}`;
  return {
    title: `${title}, recording ${position}`,
    detail: `Recording ${position}.`,
  };
};

const progressLabel = (job: TrayJob, detail?: string): string => {
  if (job.progressLabelOverride) return job.progressLabelOverride;
  if (detail) return detail;
  if (job.status === "ready") return "Your article audio file is ready.";
  if (job.status === "failed") {
    return (
      job.lastError || "Something went wrong while exporting this article."
    );
  }
  if (job.status === "queued") {
    return "Waiting for the current download to finish before this one starts.";
  }
  if (job.stage === "packaging") return "Finalizing the download package.";
  if (job.sectionCount <= 0) return "Preparing your export.";
  return `${Math.min(job.completedSectionCount, job.sectionCount)} of ${job.sectionCount} sections ready`;
};

const ExportIcon = ({ status }: { status: TrayJob["status"] }) => {
  if (status === "queued") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        width={18}
        height={18}
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
      </svg>
    );
  }

  if (status === "ready") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        width={18}
        height={18}
        aria-hidden="true"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }

  if (status === "failed") {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        width={18}
        height={18}
        aria-hidden="true"
      >
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
        <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      </svg>
    );
  }

  return (
    <svg
      className="animate-spin"
      fill="none"
      viewBox="0 0 24 24"
      width={18}
      height={18}
      aria-hidden="true"
    >
      <circle
        className="opacity-25"
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeWidth="4"
      />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
      />
    </svg>
  );
};

export const ArticleAudioExportTray = ({
  jobs,
  onDismiss,
  onRetry,
  politeAnnouncement,
  assertiveAnnouncement,
}: {
  jobs: TrayJob[];
  onDismiss: (exportId: string) => void | Promise<void>;
  onRetry: (
    articleId: string,
    title: string,
    exportId: string,
  ) => void | Promise<unknown>;
  politeAnnouncement: string;
  assertiveAnnouncement: string;
}) => {
  const [actionError, setActionError] = useState<{
    exportId: string;
    message: string;
  } | null>(null);
  const trayRef = useRef<HTMLElement>(null);
  const pendingDismissFocus = useRef<{
    dismiss: HTMLButtonElement;
    retryArticleId?: string;
  } | null>(null);
  const retainTrayFocus = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    return () => {
      if (document.activeElement === button) {
        const dismiss = button
          .closest("article")
          ?.querySelector<HTMLButtonElement>("[data-dismiss-export]");
        if (dismiss) {
          pendingDismissFocus.current = {
            dismiss,
            retryArticleId: button.dataset.retryArticleId,
          };
        }
      }
    };
  }, []);

  useLayoutEffect(() => {
    const pending = pendingDismissFocus.current;
    pendingDismissFocus.current = null;
    if (!pending || document.activeElement !== document.body) return;
    const { dismiss, retryArticleId } = pending;
    // Retry usually keeps the same card. Reusing another export removes it.
    if (dismiss.isConnected) {
      dismiss.focus();
      return;
    }
    const sameArticle = retryArticleId
      ? jobs.findIndex(
          (job) =>
            job.articleId === retryArticleId &&
            job.matchesCurrentRequest &&
            job.status !== "failed",
        )
      : -1;
    const index =
      sameArticle >= 0 ? sameArticle : Number(dismiss.dataset.dismissExport);
    const buttons = trayRef.current?.querySelectorAll<HTMLButtonElement>(
      "[data-dismiss-export]",
    );
    const adjacent = buttons?.[Math.min(index, buttons.length - 1)];
    (
      adjacent ??
      document.querySelector<HTMLElement>(
        "[data-article-listening-controls] a[download]",
      ) ??
      document.getElementById("main-content")
    )?.focus();
  }, [jobs]);

  const runAction = async (
    exportId: string,
    action: () => void | Promise<unknown>,
  ) => {
    setActionError(null);
    try {
      await action();
    } catch (error) {
      setActionError({
        exportId,
        message:
          error instanceof Error
            ? error.message
            : "Could not update this download. Refresh the page and try again.",
      });
    }
  };

  if (jobs.length === 0) {
    return (
      <>
        <div className="sr-only" aria-live="polite" role="status">
          {politeAnnouncement}
        </div>
        <div
          className="sr-only"
          aria-live="assertive"
          aria-atomic="true"
          role="alert"
        >
          {assertiveAnnouncement}
        </div>
      </>
    );
  }

  return (
    <>
      <div className="sr-only" aria-live="polite" role="status">
        {politeAnnouncement}
      </div>
      <div
        className="sr-only"
        aria-live="assertive"
        aria-atomic="true"
        role="alert"
      >
        {assertiveAnnouncement}
      </div>

      <section
        ref={trayRef}
        aria-label="Audio downloads"
        className="pointer-events-none fixed inset-x-[16px] bottom-[calc(16px+var(--now-playing-height,0px))] z-[70] flex justify-end"
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        <div className="pointer-events-auto flex max-h-[calc(100dvh_-_32px_-_var(--now-playing-height,0px)_-_env(safe-area-inset-bottom))] w-full max-w-[26rem] flex-col gap-[12px] overflow-y-auto overscroll-contain pr-[2px]">
          {jobs.map((job, index) => {
            const recording = describeRecording(job, jobs);
            const downloadLabel =
              job.kind === "download" ? "Download again" : "Download MP3";
            const progressPercent =
              job.sectionCount > 0
                ? Math.max(
                    0,
                    Math.min(
                      100,
                      Math.round(
                        (job.completedSectionCount / job.sectionCount) * 100,
                      ),
                    ),
                  )
                : 12;

            const accentClasses =
              job.status === "failed"
                ? "text-serious bg-[color:var(--color-surface)] border-[color:var(--color-serious)]/25"
                : job.status === "ready"
                  ? "text-accent bg-accent-bg border-accent-border"
                  : "text-accent bg-accent-bg border-accent-border";

            return (
              <article
                key={job._id}
                className="garden-bed w-full shrink-0 overflow-hidden shadow-[0_20px_50px_rgba(0,0,0,0.16)] [overflow-wrap:anywhere]"
              >
                <div className="p-[16px] sm:p-[18px]">
                  <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-[12px]">
                    <div
                      className={`mt-[2px] inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-2xl border ${accentClasses}`}
                    >
                      <ExportIcon status={job.status} />
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="text-[0.8125rem] font-semibold tracking-[0.01em] text-muted">
                        {statusLabel(job)}
                      </p>
                      <h2 className="mt-1 break-words font-display text-[1.02rem] leading-[1.2] text-foreground [overflow-wrap:anywhere]">
                        {job.title}
                      </h2>
                      <p className="mt-2 text-sm leading-[1.6] text-foreground-2">
                        {progressLabel(job, recording.detail)}
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        void runAction(job._id, () => onDismiss(job._id))
                      }
                      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-surface-2 text-muted transition-colors duration-200 hover:bg-surface-3 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                      ref={retainTrayFocus}
                      data-dismiss-export={index}
                      aria-label={`Dismiss audio download status for ${recording.title}`}
                    >
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={2}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        width={16}
                        height={16}
                        aria-hidden="true"
                      >
                        <path d="M18 6 6 18" />
                        <path d="m6 6 12 12" />
                      </svg>
                    </button>
                  </div>

                  {actionError?.exportId === job._id && (
                    <p className="mt-2 text-sm text-serious" role="alert">
                      {actionError.message}
                    </p>
                  )}

                  {job.status === "running" && (
                    <div
                      className="mt-4 rounded-full bg-surface-3 p-1"
                      aria-hidden="true"
                    >
                      <div
                        className="h-2 rounded-full bg-accent transition-[width] duration-300"
                        style={{
                          width:
                            job.stage === "packaging"
                              ? "100%"
                              : `${progressPercent}%`,
                        }}
                      />
                    </div>
                  )}

                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    {job.status === "ready" ? (
                      <a
                        href={
                          job.downloadHref ??
                          `/api/article/audio-export/${job._id}?download=1`
                        }
                        className="btn-primary min-h-[44px] max-w-full flex-wrap px-[16px] py-[8px] text-center text-sm no-underline"
                        aria-label={`${downloadLabel} for ${recording.title}`}
                        download
                      >
                        {downloadLabel}
                      </a>
                    ) : job.status === "failed" && job.articleId ? (
                      <button
                        ref={retainTrayFocus}
                        data-retry-article-id={job.articleId}
                        type="button"
                        onClick={() =>
                          void runAction(job._id, () =>
                            onRetry(job.articleId!, job.title, job._id),
                          )
                        }
                        className="btn-primary min-h-[44px] max-w-full flex-wrap px-[16px] py-[8px] text-center text-sm"
                      >
                        Retry export
                      </button>
                    ) : job.status === "queued" ? (
                      <span className="inline-flex min-h-[44px] max-w-full flex-wrap items-center rounded-xl border border-border bg-surface-2 px-[16px] py-[8px] text-sm font-semibold leading-snug text-foreground-2">
                        {job.statusLabelOverride ?? "Queued"}
                      </span>
                    ) : (
                      <span className="inline-flex min-h-[44px] max-w-full flex-wrap items-center rounded-xl border border-accent-border bg-accent-bg px-[16px] py-[8px] text-sm font-semibold leading-snug text-accent">
                        Working in the background
                      </span>
                    )}

                    <span className="text-xs text-muted">
                      {new Date(job.updatedAt).toLocaleTimeString([], {
                        hour: "numeric",
                        minute: "2-digit",
                      })}
                    </span>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      </section>
    </>
  );
};
