"use client";

import { useAuth } from "@clerk/nextjs";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useAction, useConvexAuth, useMutation, useQuery } from "convex/react";
import {
  PLAYLIST_FEED_FAILURES,
  playlistErrorMessage,
} from "@/lib/personal-playlist-messages";
import { api } from "@/convex/_generated/api";
import { type Id } from "@/convex/_generated/dataModel";

const isLocal = process.env.NEXT_PUBLIC_LOCAL_MODE === "true";

type PlaylistEntry = {
  _id: string;
  slug: string;
  title: string;
  description?: string;
  imageUrl?: string;
  position: number;
  publishedAt: number;
  status: "queued" | "running" | "ready" | "failed";
  stage?: "queued" | "rendering_audio" | "packaging";
  sectionCount?: number;
  completedSectionCount?: number;
  durationSeconds?: number;
  byteLength?: number;
  lastError?: string;
};

type PersonalFeedStatus = "not_created" | "active" | "revoked";

type PersonalFeedState = {
  status: PersonalFeedStatus;
  feedToken: string | null;
  updatedAt: number | null;
};

type PersonalPlaylistContextValue = {
  entries: PlaylistEntry[];
  feedStatus: PersonalFeedStatus;
  feedUrl: string | null;
  isAvailable: boolean;
  isFeedUpdating: boolean;
  isLoaded: boolean;
  addBySlug: (args: { slug: string; title: string }) => Promise<void>;
  rotateFeed: () => Promise<boolean>;
  revokeFeed: () => Promise<boolean>;
  remove: (episodeId: string, title: string) => Promise<void>;
  moveUp: (episodeId: string, title: string) => Promise<void>;
  moveDown: (episodeId: string, title: string) => Promise<void>;
  retry: (episodeId: string, title: string) => Promise<void>;
  isAdding: (slug: string) => boolean;
  isInPlaylist: (slug: string) => boolean;
};

const PersonalPlaylistContext =
  createContext<PersonalPlaylistContextValue | null>(null);

const buildFeedUrl = (feedToken: string | null): string | null => {
  if (!feedToken || typeof window === "undefined") {
    return null;
  }

  const url = new URL("/api/podcast/personal.xml", window.location.origin);
  url.searchParams.set("token", feedToken);
  return url.toString();
};

type PlaylistSession = {
  userId: string | null | undefined;
  sessionId: string | null | undefined;
  canUseAccountApi: boolean;
};

type PlaylistActivity = {
  addingSlugs: Set<string>;
  isFeedUpdating: boolean;
  politeMessage: string;
  alert:
    | string
    | {
        message: string;
        trigger: Element | null;
        fallbackFocus?: HTMLElement | null;
      }
    | null;
};

const initialActivity = (
  session: PlaylistSession,
): PlaylistActivity & { session: PlaylistSession } => ({
  session,
  addingSlugs: new Set<string>(),
  isFeedUpdating: false,
  politeMessage: "",
  alert: null,
});

const usePlaylistActivity = (account: PlaylistSession) => {
  const [activity, setActivity] = useState(() => initialActivity(account));
  const { session } = activity;
  if (
    session.userId !== account.userId ||
    session.sessionId !== account.sessionId ||
    session.canUseAccountApi !== account.canUseAccountApi
  ) {
    setActivity(initialActivity(account));
  }

  // Capture this session so late replies cannot update a later sign-in,
  // even when the same reader returns without remounting the player.
  const updateActivity = useCallback(
    (
      changes:
        | Partial<PlaylistActivity>
        | ((current: PlaylistActivity) => Partial<PlaylistActivity>),
    ) =>
      setActivity((current) => {
        if (current.session !== session) return current;
        const update =
          typeof changes === "function" ? changes(current) : changes;
        return { ...current, ...update };
      }),
    [session],
  );
  return { ...activity, updateActivity };
};

export const PersonalPlaylistProvider = ({
  children,
}: {
  children: ReactNode;
}) => {
  const { isLoaded: isClerkLoaded, isSignedIn, userId, sessionId } = useAuth();
  const { isLoading: isConvexAuthLoading, isAuthenticated } = useConvexAuth();
  const expectedUserId =
    isClerkLoaded &&
    isSignedIn &&
    !isConvexAuthLoading &&
    isAuthenticated &&
    userId
      ? userId
      : undefined;
  const canUseAccountApi = expectedUserId !== undefined;

  const { addingSlugs, isFeedUpdating, politeMessage, alert, updateActivity } =
    usePlaylistActivity({ userId, sessionId, canUseAccountApi });
  const alertMessage = typeof alert === "string" ? alert : "";
  const visibleAlert =
    canUseAccountApi && typeof alert === "object" ? alert : null;

  const entries = useQuery(
    api.personalPlaylist.listViewerPlaylistEpisodes,
    canUseAccountApi ? { expectedUserId } : "skip",
  ) as PlaylistEntry[] | undefined;
  const feedState = useQuery(
    api.personalPlaylist.getViewerFeedState,
    canUseAccountApi ? { expectedUserId } : "skip",
  ) as PersonalFeedState | undefined;

  const addEpisodeBySlug = useAction(
    api.personalPlaylist.addViewerPlaylistEpisodeBySlug,
  );
  const removeEpisode = useMutation(
    api.personalPlaylist.removeViewerPlaylistEpisode,
  );
  const moveEpisode = useMutation(
    api.personalPlaylist.moveViewerPlaylistEpisode,
  );
  const retryEpisode = useMutation(
    api.personalPlaylist.retryViewerPlaylistEpisode,
  );
  const rotateFeedToken = useMutation(
    api.personalPlaylist.rotateViewerFeedToken,
  );
  const revokeFeedToken = useMutation(
    api.personalPlaylist.revokeViewerFeedToken,
  );

  useEffect(() => {
    if (!politeMessage && !alertMessage) return;
    const timeout = window.setTimeout(() => {
      updateActivity((current) => ({
        politeMessage: "",
        alert: typeof current.alert === "string" ? null : current.alert,
      }));
    }, 2400);
    return () => window.clearTimeout(timeout);
  }, [politeMessage, alertMessage, updateActivity]);

  const addBySlug = useCallback(
    async ({ slug, title }: { slug: string; title: string }) => {
      if (!canUseAccountApi) {
        updateActivity({
          alert: isSignedIn
            ? "Playlist sync is still connecting to your account. Try again in a moment."
            : "Playlist is only available for signed-in users.",
        });
        return;
      }

      const trigger = document.activeElement;
      updateActivity((current) => ({
        alert: null,
        addingSlugs: new Set(current.addingSlugs).add(slug),
      }));

      try {
        const result = await addEpisodeBySlug({ slug, expectedUserId });

        updateActivity({
          politeMessage: result.added
            ? `${title} added to your playlist. Episode generation started in the background.`
            : `${title} is already in your playlist.`,
        });
      } catch (error) {
        updateActivity({
          alert: {
            message: playlistErrorMessage(
              error,
              `Could not add ${title} to your playlist.`,
            ),
            trigger,
          },
        });
      } finally {
        updateActivity((current) => {
          const next = new Set(current.addingSlugs);
          next.delete(slug);
          return { addingSlugs: next };
        });
      }
    },
    [
      addEpisodeBySlug,
      canUseAccountApi,
      expectedUserId,
      isSignedIn,
      updateActivity,
    ],
  );

  const changeEpisode = useCallback(
    async (
      action: "remove" | "up" | "down" | "retry",
      episodeId: string,
      title: string,
    ) => {
      if (!expectedUserId) return;
      const trigger = document.activeElement;
      updateActivity({ alert: null, politeMessage: "" });
      const args = {
        expectedUserId,
        episodeId: episodeId as Id<"personalPlaylistEpisodes">,
      };
      const verb = action === "up" || action === "down" ? "move" : action;
      const fallback = `Could not ${verb} ${title} right now.`;
      try {
        if (action === "retry") {
          const result = await retryEpisode(args);
          updateActivity(
            result.queued
              ? { politeMessage: `${title} is queued for regeneration.` }
              : { alert: { message: fallback, trigger } },
          );
        } else if (action === "remove") {
          const result = await removeEpisode(args);
          if (result.removed)
            updateActivity({
              politeMessage: `${title} removed from your playlist.`,
            });
        } else {
          const result = await moveEpisode({ ...args, direction: action });
          if (result.moved) {
            const position = action === "up" ? "earlier" : "later";
            updateActivity({
              politeMessage: `${title} moved ${position} in your playlist.`,
            });
          }
        }
      } catch (error) {
        updateActivity({
          alert: { message: playlistErrorMessage(error, fallback), trigger },
        });
      }
    },
    [expectedUserId, moveEpisode, removeEpisode, retryEpisode, updateActivity],
  );

  // One session-scoped alert handles both the visible error and its announcement.
  // Leave a failed confirmation open so the reader can try again or cancel.
  const changeFeed = useCallback(
    async (action: "rotate" | "revoke") => {
      if (!expectedUserId) return false;
      const trigger = document.activeElement;
      // A reader can close the confirmation before dismissing its error.
      const fallbackFocus = trigger?.closest<HTMLElement>(
        "[data-private-feed-controls]",
      );
      const replacing = feedState?.status === "active";
      updateActivity({ alert: null, politeMessage: "", isFeedUpdating: true });
      try {
        if (action === "revoke") {
          await revokeFeedToken({ expectedUserId });
          updateActivity({
            politeMessage:
              "Your private feed is off. Your playlist is still here.",
          });
        } else {
          await rotateFeedToken({ expectedUserId });
          updateActivity({
            politeMessage: replacing
              ? "Your private feed URL was replaced. The old address no longer works. Copy the new address into your podcast app."
              : "A new private feed URL is ready.",
          });
        }
        return true;
      } catch (error) {
        const fallback =
          PLAYLIST_FEED_FAILURES[
            action === "rotate" && !replacing ? "create" : action
          ];
        updateActivity({
          alert: {
            message: playlistErrorMessage(error, fallback),
            trigger,
            fallbackFocus,
          },
        });
        return false;
      } finally {
        updateActivity({ isFeedUpdating: false });
      }
    },
    [
      expectedUserId,
      feedState?.status,
      revokeFeedToken,
      rotateFeedToken,
      updateActivity,
    ],
  );

  const value = useMemo<PersonalPlaylistContextValue>(
    () => ({
      entries: entries ?? [],
      feedStatus: feedState?.status ?? "not_created",
      feedUrl:
        feedState?.status === "active"
          ? buildFeedUrl(feedState.feedToken)
          : null,
      isAvailable: canUseAccountApi,
      isFeedUpdating,
      isLoaded:
        isLocal ||
        (isClerkLoaded &&
          !isConvexAuthLoading &&
          (!canUseAccountApi ||
            (entries !== undefined && feedState !== undefined))),
      addBySlug,
      rotateFeed: () => changeFeed("rotate"),
      revokeFeed: () => changeFeed("revoke"),
      remove: (id, title) => changeEpisode("remove", id, title),
      moveUp: (id, title) => changeEpisode("up", id, title),
      moveDown: (id, title) => changeEpisode("down", id, title),
      retry: (id, title) => changeEpisode("retry", id, title),
      isAdding: (slug) => addingSlugs.has(slug),
      isInPlaylist: (slug) =>
        (entries ?? []).some((entry) => entry.slug === slug),
    }),
    [
      addBySlug,
      addingSlugs,
      canUseAccountApi,
      entries,
      feedState,
      isClerkLoaded,
      isFeedUpdating,
      isConvexAuthLoading,
      changeEpisode,
      changeFeed,
    ],
  );

  return (
    <PersonalPlaylistContext.Provider value={value}>
      {children}
      <div className="sr-only" aria-live="polite" role="status">
        {politeMessage}
      </div>
      <div
        className={
          visibleAlert
            ? "garden-bed fixed inset-x-4 top-[calc(var(--site-header-height)_+_16px)] z-[75] mx-auto flex max-h-[calc(100dvh_-_var(--site-header-height)_-_32px)] max-w-md flex-col items-start gap-3 overflow-y-auto p-4 shadow-lg sm:flex-row sm:items-center"
            : undefined
        }
      >
        <div
          className={
            visibleAlert
              ? "min-w-0 text-sm text-serious [overflow-wrap:anywhere]"
              : "sr-only"
          }
          role="alert"
          aria-atomic="true"
        >
          {visibleAlert?.message ?? alertMessage}
        </div>
        {visibleAlert && (
          <button
            type="button"
            className="btn-secondary min-h-[44px] px-3 text-sm"
            aria-label="Dismiss playlist message"
            onClick={() => {
              updateActivity({ alert: null });
              const { trigger, fallbackFocus } = visibleAlert;
              if (
                trigger instanceof HTMLElement &&
                trigger !== document.body &&
                trigger.isConnected &&
                !trigger.matches(":disabled")
              ) {
                trigger.focus();
              } else if (fallbackFocus?.isConnected) {
                fallbackFocus.focus();
              } else {
                document.getElementById("main-content")?.focus();
              }
            }}
          >
            Dismiss
          </button>
        )}
      </div>
    </PersonalPlaylistContext.Provider>
  );
};

export const PersonalPlaylistFallbackProvider = ({
  children,
}: {
  children: ReactNode;
}) => {
  const value = useMemo<PersonalPlaylistContextValue>(
    () => ({
      entries: [],
      feedStatus: "not_created",
      feedUrl: null,
      isAvailable: false,
      isFeedUpdating: false,
      isLoaded: true,
      addBySlug: async () => {},
      rotateFeed: async () => false,
      revokeFeed: async () => false,
      remove: async () => {},
      moveUp: async () => {},
      moveDown: async () => {},
      retry: async () => {},
      isAdding: () => false,
      isInPlaylist: () => false,
    }),
    [],
  );

  return (
    <PersonalPlaylistContext.Provider value={value}>
      {children}
    </PersonalPlaylistContext.Provider>
  );
};

export const usePersonalPlaylist = () => {
  const value = useContext(PersonalPlaylistContext);
  if (!value) {
    throw new Error(
      "usePersonalPlaylist() must be used within PersonalPlaylistProvider.",
    );
  }
  return value;
};
