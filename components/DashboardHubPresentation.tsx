"use client";

import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { SignInButton } from "@clerk/nextjs";
import { ArticleLink } from "@/components/ArticleLink";
import { PrivateFeedAccessControls } from "@/components/PrivateFeedAccessControls";
import { usePersonalPlaylist } from "@/hooks/usePersonalPlaylist";

const SignInCta = ({
  label,
  className,
}: {
  label: string;
  className: string;
}) => {
  return (
    <SignInButton>
      <button className={className}>{label}</button>
    </SignInButton>
  );
};

export const SectionShell = ({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow: string;
  title: string;
  description: string;
  children: ReactNode;
}) => {
  return (
    <section aria-labelledby="dashboard-heading" className="mb-8">
      <p className="text-sm font-medium text-muted">{eyebrow}</p>
      <h1
        id="dashboard-heading"
        className="type-page-title mt-1 font-display text-[1.75rem] font-bold text-foreground"
      >
        {title}
      </h1>
      <p className="mt-1 max-w-3xl text-base leading-[1.6] text-foreground-2">
        {description}
      </p>
      <div className="mt-8">{children}</div>
    </section>
  );
};

export const DashboardSummaryCard = ({
  eyebrow,
  title,
  description,
  detail,
  action,
  accent = false,
}: {
  eyebrow: string;
  title: string;
  description: string;
  detail: ReactNode;
  action: ReactNode;
  accent?: boolean;
}) => {
  return (
    <article
      className={`garden-bed flex h-full flex-col p-6 ${
        accent ? "border-accent-border bg-accent-bg" : ""
      }`}
    >
      <div className="min-w-0">
        <p className="text-[0.8125rem] font-semibold tracking-[0.01em] text-muted">
          {eyebrow}
        </p>
        <h2 className="type-section-title mt-2 font-display text-[1.35rem] font-semibold leading-[1.2] text-foreground">
          {title}
        </h2>
      </div>
      <p className="mt-4 text-sm leading-[1.8] text-foreground-2">
        {description}
      </p>
      <div className="mt-4 text-sm leading-[1.7] text-muted">{detail}</div>
      <div className="mt-auto pt-6">{action}</div>
    </article>
  );
};

const FeatureCard = ({
  title,
  status,
  availability,
  description,
  detail,
  action,
  accent = false,
}: {
  title: string;
  status: string;
  availability: string;
  description: string;
  detail: string;
  action?: ReactNode;
  accent?: boolean;
}) => {
  return (
    <article
      className={`garden-bed h-full p-6 ${
        accent ? "border-accent-border bg-accent-bg" : ""
      }`}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_220px]">
          <p className="text-[0.8125rem] font-semibold tracking-[0.01em] text-muted">
            {status}
          </p>
          <h2 className="type-section-title mt-2 font-display text-[1.35rem] font-semibold leading-[1.2] text-foreground">
            {title}
          </h2>
        </div>
        <span
          className={`inline-flex max-w-full flex-wrap rounded-full border px-2.5 py-1 text-xs font-semibold leading-snug ${
            accent
              ? "border-accent-border bg-accent-bg text-accent"
              : "border-border bg-surface text-muted"
          }`}
        >
          {availability}
        </span>
      </div>

      <p className="mt-4 text-sm leading-[1.8] text-foreground-2">
        {description}
      </p>
      <p className="mt-4 text-sm leading-[1.7] text-muted">{detail}</p>
      {action ? <div className="mt-6">{action}</div> : null}
    </article>
  );
};

const QueueActionButton = ({
  label,
  ariaLabel,
  onClick,
  disabled = false,
  children,
}: {
  label: string;
  ariaLabel: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) => {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={ariaLabel}
      title={label}
      className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-border bg-surface px-3 text-sm font-medium text-foreground transition-colors duration-200 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-45"
    >
      {children}
    </button>
  );
};

const playlistStatusLabel = (status: string): string => {
  switch (status) {
    case "queued":
      return "Queued";
    case "running":
      return "Generating";
    case "ready":
      return "Ready";
    case "failed":
      return "Needs retry";
    default:
      return "Pending";
  }
};

const playlistStageLabel = (entry: {
  status: string;
  stage?: "queued" | "rendering_audio" | "packaging";
}): string => {
  if (entry.status === "ready") return "Ready";
  if (entry.status === "failed") return "Needs retry";
  if (entry.stage === "packaging") return "Packaging MP3";
  if (entry.status === "queued") return "Queued";
  if (entry.stage === "rendering_audio") return "Rendering audio";
  if (entry.status === "running") return "Generating";
  return playlistStatusLabel(entry.status);
};

const playlistProgressLabel = (entry: {
  status: string;
  stage?: "queued" | "rendering_audio" | "packaging";
  sectionCount?: number;
  completedSectionCount?: number;
  lastError?: string;
}): string => {
  if (entry.status === "failed") {
    return entry.lastError || "Episode generation failed. Retry when ready.";
  }
  if (entry.status === "ready") {
    return "Episode is ready for your feed and podcast app.";
  }
  if (entry.status === "queued") {
    return "Waiting for earlier playlist items to finish generating.";
  }
  if (entry.stage === "packaging") {
    return "Stitching sections into one podcast-ready MP3.";
  }
  if ((entry.sectionCount ?? 0) > 0) {
    return `${Math.min(entry.completedSectionCount ?? 0, entry.sectionCount ?? 0)} of ${entry.sectionCount} sections ready`;
  }
  return "Preparing article audio in the background.";
};

const playlistProgressPercent = (entry: {
  status: string;
  stage?: "queued" | "rendering_audio" | "packaging";
  sectionCount?: number;
  completedSectionCount?: number;
}): number | null => {
  if (entry.status !== "running") return null;
  if (entry.stage === "packaging") return 100;
  if (!entry.sectionCount || entry.sectionCount <= 0) return null;
  return Math.max(
    0,
    Math.min(
      100,
      Math.round(
        ((entry.completedSectionCount ?? 0) / entry.sectionCount) * 100,
      ),
    ),
  );
};

type DashboardPlaylistCardProps = Pick<
  ReturnType<typeof usePersonalPlaylist>,
  | "entries"
  | "feedStatus"
  | "feedUrl"
  | "isAvailable"
  | "isFeedUpdating"
  | "isLoaded"
  | "moveDown"
  | "moveUp"
  | "remove"
  | "retry"
  | "revokeFeed"
  | "rotateFeed"
> & {
  headingId?: string;
};

export const DashboardPlaylistCard = ({
  entries,
  feedStatus,
  feedUrl,
  isAvailable,
  isFeedUpdating,
  isLoaded,
  moveDown,
  moveUp,
  remove,
  retry,
  revokeFeed,
  rotateFeed,
  headingId,
}: DashboardPlaylistCardProps) => {
  const readyCount = entries.filter((entry) => entry.status === "ready").length;
  const playlistId = useId();
  const focusedRetry = useRef<string | null>(null);

  // Wait for the subscribed episode to change. A rejected retry leaves its
  // button in place, and a reader who moved on keeps their new focus.
  useLayoutEffect(() => {
    const id = focusedRetry.current;
    if (!id) return;
    const entry = entries.find((item) => item._id === id);
    if (entry?.status === "failed") return;
    focusedRetry.current = null;
    if (entry && document.activeElement === document.body) {
      document.getElementById(`${playlistId}-${id}`)?.focus();
    }
  }, [entries, playlistId]);

  return (
    <article className="garden-bed h-full p-6 sm:p-7">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-[1_1_220px]">
          <p className="text-[0.8125rem] font-semibold tracking-[0.01em] text-muted">
            Personalized queue
          </p>
          <h2
            id={headingId}
            className="type-section-title-lg mt-2 font-display text-[1.5rem] font-semibold leading-[1.15] text-foreground"
          >
            Playlist
          </h2>
        </div>
        <span className="inline-flex max-w-full flex-wrap rounded-full border border-accent-border bg-accent-bg px-2.5 py-1 text-[0.8125rem] font-semibold leading-snug tracking-[0.01em] text-accent">
          {entries.length === 0
            ? "Ready to plant"
            : `${entries.length} in queue`}
        </span>
      </div>

      <p className="mt-4 text-sm leading-[1.8] text-foreground-2">
        Playlist is separate from Library. Save something to Library when you
        want to keep it around; add it here when you want it generated as a
        listen-next podcast episode in your personal feed.
      </p>

      {!isLoaded ? (
        <div
          className="mt-6 rounded-2xl border border-border bg-surface p-5"
          role="status"
        >
          <div className="skeleton h-4 w-28" />
          <div className="skeleton mt-3 h-4 w-full" />
          <div className="skeleton mt-2 h-4 w-[82%]" />
        </div>
      ) : !isAvailable ? (
        <div className="mt-6 rounded-2xl border border-amber-400/30 bg-surface px-5 py-6">
          <p className="font-display text-lg font-semibold text-foreground">
            Playlist is waiting on account sync
          </p>
          <p className="mt-2 text-sm leading-[1.7] text-muted">
            You&apos;re signed in, but this session has not finished connecting
            to your Curio Garden data yet. Refresh in a moment. If it keeps
            happening, try signing out and back in.
          </p>
        </div>
      ) : entries.length === 0 ? (
        <div className="mt-6 rounded-2xl border border-dashed border-border bg-surface px-5 py-6">
          <p className="font-display text-lg font-semibold text-foreground">
            Your queue is empty
          </p>
          <p className="mt-2 text-sm leading-[1.7] text-muted">
            Add articles while browsing and they&apos;ll show up here in order.
            Private podcast access is managed below.
          </p>
        </div>
      ) : (
        <ul className="mt-6 space-y-3" role="list">
          {entries.map((entry, index) => (
            <li key={entry._id}>
              <div className="rounded-2xl border border-border bg-surface px-4 py-4">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 flex-[1_1_240px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex min-h-7 items-center rounded-full border border-border bg-surface-2 px-2.5 text-[0.8125rem] font-semibold tracking-[0.01em] text-muted">
                        #{index + 1}
                      </span>
                      <span className="inline-flex min-h-7 items-center rounded-full border border-accent-border bg-accent-bg px-2.5 text-[0.8125rem] font-semibold tracking-[0.01em] text-accent">
                        {playlistStageLabel(entry)}
                      </span>
                    </div>
                    <ArticleLink
                      id={`${playlistId}-${entry._id}`}
                      articleTitle={entry.title}
                      href={`/article/${encodeURIComponent(entry.slug)}`}
                      className="mt-3 block font-display text-[1.05rem] font-semibold leading-[1.3] text-foreground no-underline"
                    >
                      {entry.title}
                    </ArticleLink>
                    <p className="mt-2 text-sm leading-[1.6] text-muted">
                      {playlistProgressLabel(entry)}
                    </p>
                    {playlistProgressPercent(entry) != null ? (
                      <div className="mt-3 max-w-sm">
                        <div
                          aria-label={`Generation progress for ${entry.title}`}
                          aria-valuemax={100}
                          aria-valuemin={0}
                          aria-valuenow={playlistProgressPercent(entry) ?? 0}
                          role="progressbar"
                          className="h-2 overflow-hidden rounded-full bg-surface-2"
                        >
                          <div
                            className="h-full rounded-full bg-accent transition-[width] duration-300"
                            style={{
                              width: `${playlistProgressPercent(entry)}%`,
                            }}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
                    <QueueActionButton
                      label="Move earlier"
                      ariaLabel={`Move ${entry.title} earlier in the playlist`}
                      onClick={() => void moveUp(entry._id, entry.title)}
                      disabled={index === 0}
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
                        <path d="m18 15-6-6-6 6" />
                      </svg>
                    </QueueActionButton>
                    <QueueActionButton
                      label="Move later"
                      ariaLabel={`Move ${entry.title} later in the playlist`}
                      onClick={() => void moveDown(entry._id, entry.title)}
                      disabled={index === entries.length - 1}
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
                        <path d="m6 9 6 6 6-6" />
                      </svg>
                    </QueueActionButton>
                    {entry.status === "failed" ? (
                      <button
                        type="button"
                        aria-label={`Retry generation for ${entry.title}`}
                        onBlur={() => {
                          focusedRetry.current = null;
                        }}
                        onClick={(event) => {
                          if (document.activeElement === event.currentTarget) {
                            focusedRetry.current = entry._id;
                          }
                          void retry(entry._id, entry.title);
                        }}
                        className="btn-secondary inline-flex min-h-[44px] max-w-full flex-wrap items-center justify-center px-4 py-2 text-center text-sm"
                      >
                        Retry
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void remove(entry._id, entry.title)}
                      className="inline-flex min-h-[44px] max-w-full flex-wrap items-center justify-center rounded-xl border border-border bg-surface px-4 py-2 text-center text-sm font-medium text-foreground transition-colors duration-200 hover:bg-surface-2"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      {isLoaded && isAvailable ? (
        <div className="mt-6 border-t border-border pt-6">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="inline-flex items-center rounded-full border border-border bg-surface px-3 py-1.5 text-muted">
              {readyCount} ready episode{readyCount === 1 ? "" : "s"}
            </span>
            <span className="inline-flex items-center rounded-full border border-border bg-surface px-3 py-1.5 text-muted">
              {feedStatus === "active"
                ? "Private RSS stays in sync with your current queue"
                : feedStatus === "revoked"
                  ? "Private RSS feed is off"
                  : "Private RSS feed is not created"}
            </span>
          </div>

          <div className="mt-4">
            <PrivateFeedAccessControls
              feedStatus={feedStatus}
              feedUrl={feedUrl}
              isUpdating={isFeedUpdating}
              onRotate={rotateFeed}
              onRevoke={revokeFeed}
            />
          </div>
        </div>
      ) : null}
    </article>
  );
};

export const SignedOutDashboardTeaser = () => {
  return (
    <>
      <SectionShell
        eyebrow="Account hub"
        title="Sign in to open your dashboard"
        description="Use one sign-in flow for everything: returning users can pick Google or email, and new users can create an account from that same sign-in screen."
      >
        <div className="garden-bed pattern-leaves p-6 sm:p-7">
          <p className="text-sm leading-[1.8] text-foreground-2">
            New here? Continue with Google or create an email account in the
            sign-in flow. Your guest library still works without an account, but
            signing in adds cross-device Library sync, a personal podcast
            Playlist, and listening progress with topic badges.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <SignInCta
              label="Sign in"
              className="btn-primary inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm"
            />
            <Link
              href="/library"
              className="btn-secondary inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm no-underline"
            >
              Open Library
            </Link>
          </div>
        </div>
      </SectionShell>

      <section
        aria-label="Dashboard feature preview"
        className="grid gap-5 md:grid-cols-2 xl:grid-cols-3"
      >
        <FeatureCard
          title="Library"
          status="Available without an account"
          availability="Ready now"
          description="Save articles as you browse. Guests keep bookmarks on this device, and signed-in readers get a synced library across sessions."
          detail="Use Library for articles you want to keep and return to."
          action={
            <Link
              href="/library"
              className="btn-secondary inline-flex min-h-[44px] max-w-full flex-wrap items-center justify-center px-5 py-2.5 text-center text-sm no-underline"
            >
              View Library
            </Link>
          }
          accent
        />
        <FeatureCard
          title="Playlist"
          status="Available when signed in"
          availability="Ready now"
          description="Build an ordered listen-next queue and generate one podcast episode per article in your private RSS feed."
          detail="Use Playlist when you want an article turned into podcast-ready audio."
          action={
            <SignInCta
              label="Sign in for Playlist"
              className="btn-secondary inline-flex min-h-[44px] max-w-full flex-wrap items-center justify-center px-5 py-2.5 text-center text-sm"
            />
          }
        />
        <FeatureCard
          title="Topic badges"
          status="Available when signed in"
          availability="Ready now"
          description="Listening progress earns EXP across topic badges such as history, science, nature, and the arts."
          detail="Badge credit comes from qualifying article listening in the browser; podcast-app plays do not count yet."
          action={
            <SignInCta
              label="Sign in for Badges"
              className="btn-secondary inline-flex min-h-[44px] max-w-full flex-wrap items-center justify-center px-5 py-2.5 text-center text-sm"
            />
          }
        />
      </section>
    </>
  );
};

export const LoadingDashboard = () => {
  return (
    <>
      <SectionShell
        eyebrow="Dashboard"
        title="Checking your account"
        description="Clerk and Convex are sorting out your session so we can show the right dashboard state."
      >
        <div className="garden-bed p-6" role="status" aria-busy="true">
          <div className="skeleton h-4 w-32" />
          <div className="skeleton mt-4 h-6 w-56" />
          <div className="skeleton mt-4 h-4 w-full max-w-2xl" />
        </div>
      </SectionShell>
    </>
  );
};

export const LocalModeDashboard = () => {
  return (
    <>
      <SectionShell
        eyebrow="Local mode"
        title="Dashboard is only available with accounts enabled"
        description="This local browser-only mode keeps Curio Garden public and lightweight, so the account dashboard stays dormant here."
      >
        <div className="garden-bed p-6">
          <p className="text-sm leading-[1.8] text-foreground-2">
            You can still use the Library route for local bookmarks while
            working without Clerk or Convex auth.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Link
              href="/library"
              className="btn-secondary inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm no-underline"
            >
              Open Library
            </Link>
            <Link
              href="/"
              className="btn-primary inline-flex min-h-11 items-center justify-center px-6 py-3 text-sm no-underline"
            >
              Back home
            </Link>
          </div>
        </div>
      </SectionShell>
    </>
  );
};

export const DashboardHubFrame = ({ children }: { children: ReactNode }) => {
  return (
    <div className="container mx-auto px-4 pt-10 pb-20">
      <div className="mx-auto max-w-[1408px]">{children}</div>
    </div>
  );
};
