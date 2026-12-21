// @vitest-environment jsdom

import { ConvexError } from "convex/values";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: true, userId: "user-1" as string | null },
  query: vi.fn(),
  feedState: {
    status: "active" as const,
    feedToken: "a".repeat(64),
    updatedAt: 1,
  },
  revokeFeed: vi.fn(),
  rotateFeed: vi.fn(),
  retryEpisode: vi.fn(),
  addEpisode: vi.fn(),
}));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => mocks.auth,
}));

vi.mock("@/convex/_generated/api", () => ({
  api: {
    personalPlaylist: {
      addViewerPlaylistEpisodeBySlug: "add",
      getViewerFeedState: "feed-state",
      listViewerPlaylistEpisodes: "list",
      moveViewerPlaylistEpisode: "move",
      removeViewerPlaylistEpisode: "remove",
      revokeViewerFeedToken: "revoke-feed",
      retryViewerPlaylistEpisode: "retry",
      rotateViewerFeedToken: "rotate-feed",
    },
  },
}));

vi.mock("convex/react", () => ({
  useAction: () => mocks.addEpisode,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useMutation: (reference: string) => {
    if (reference === "retry") return mocks.retryEpisode;
    if (reference === "rotate-feed") return mocks.rotateFeed;
    if (reference === "revoke-feed") return mocks.revokeFeed;
    return vi.fn();
  },
  useQuery: (reference: string, args: unknown) => {
    mocks.query(reference, args);
    if (args === "skip") return undefined;
    return reference === "list" ? [] : mocks.feedState;
  },
}));

import {
  PersonalPlaylistProvider,
  usePersonalPlaylist,
} from "./usePersonalPlaylist";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let addFromContext:
  ReturnType<typeof usePersonalPlaylist>["addBySlug"] | undefined;
let retryFromContext:
  ((episodeId: string, title: string) => Promise<void>) | undefined;
let rotateFeedFromContext: (() => Promise<void>) | undefined;
let revokeFeedFromContext: (() => Promise<void>) | undefined;
let currentFeedStatus: string | undefined;
let currentFeedUrl: string | null | undefined;

const Probe = () => {
  const { addBySlug, feedStatus, feedUrl, retry, revokeFeed, rotateFeed } =
    usePersonalPlaylist();
  useEffect(() => {
    addFromContext = addBySlug;
    retryFromContext = retry;
    rotateFeedFromContext = rotateFeed;
    revokeFeedFromContext = revokeFeed;
    currentFeedStatus = feedStatus;
    currentFeedUrl = feedUrl;
  }, [addBySlug, feedStatus, feedUrl, retry, revokeFeed, rotateFeed]);
  return <button type="button">Playlist</button>;
};

describe("PersonalPlaylistProvider", () => {
  let container: HTMLDivElement;
  let root: Root;

  const signInAs = async (userId: string | null) => {
    mocks.auth.userId = userId;
    mocks.auth.isSignedIn = userId !== null;
    await act(async () => {
      root.render(
        <PersonalPlaylistProvider>
          <Probe />
        </PersonalPlaylistProvider>,
      );
    });
  };

  beforeEach(async () => {
    mocks.query.mockClear();
    mocks.addEpisode.mockReset();
    mocks.retryEpisode.mockReset();
    mocks.rotateFeed.mockReset();
    mocks.revokeFeed.mockReset();
    mocks.rotateFeed.mockResolvedValue({
      status: "active",
      feedToken: "b".repeat(64),
      updatedAt: 2,
    });
    mocks.revokeFeed.mockResolvedValue({
      status: "revoked",
      feedToken: null,
      updatedAt: 2,
    });
    addFromContext = undefined;
    retryFromContext = undefined;
    rotateFeedFromContext = undefined;
    revokeFeedFromContext = undefined;
    currentFeedStatus = undefined;
    currentFeedUrl = undefined;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await signInAs("user-1");
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllEnvs();
    container.remove();
  });

  it("keeps Add to Playlist focused during a declined request and returns focus there on dismissal", async () => {
    vi.stubEnv("NEXT_PUBLIC_LOCAL_MODE", "false");
    const { PlaylistActionButton } =
      await import("@/components/PlaylistActionButton");
    const pending = Promise.withResolvers<never>();
    mocks.addEpisode.mockReturnValueOnce(pending.promise);
    await act(async () => {
      root.render(
        <PersonalPlaylistProvider>
          <PlaylistActionButton slug="mars" title="Mars" variant="labeled" />
        </PersonalPlaylistProvider>,
      );
    });
    const add = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Add to Playlist"]',
    )!;
    add.focus();
    await act(async () => add.click());
    expect(add.disabled).toBe(false);
    expect(add.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(add);
    await act(async () => add.click());
    expect(mocks.addEpisode).toHaveBeenCalledOnce();

    const message = "Your Personal Playlist queue is full.";
    await act(async () => {
      pending.reject(new ConvexError(message));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      message,
    );
    expect(add.hasAttribute("aria-disabled")).toBe(false);
    expect(document.activeElement).toBe(add);

    const dismiss = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss playlist message"]',
    )!;
    dismiss.focus();
    act(() => dismiss.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("");
    expect(document.activeElement).toBe(add);
  });

  it.each(["add", "retry"])(
    "shows and announces a safe queue message on %s without a server trace",
    async (intent) => {
      const trigger = container.querySelector("button");
      trigger?.focus();
      const message =
        "Your Personal Playlist queue is full. Up to 5 episodes can be queued or running. Try again when one finishes.";
      const error = new ConvexError(message);
      error.message = "[CONVEX] Request failed with a server trace";
      if (intent === "add") mocks.addEpisode.mockRejectedValueOnce(error);
      else mocks.retryEpisode.mockRejectedValueOnce(error);

      await act(async () => {
        if (intent === "add")
          await addFromContext?.({ slug: "mars", title: "Mars" });
        else await retryFromContext?.("episode-1", "Mars");
      });

      const alert = container.querySelector('[role="alert"]');
      expect(alert?.textContent).toBe(message);
      expect(alert?.classList.contains("sr-only")).toBe(false);
      const dismiss = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss playlist message"]',
      );
      expect(document.activeElement).toBe(trigger);
      expect(dismiss).not.toBeNull();
      dismiss?.focus();
      act(() => dismiss?.click());
      expect(alert?.textContent).toBe("");
      expect(document.activeElement).toBe(trigger);
    },
  );

  it("does not re-announce an earlier feed error after dismissing a queue alert", async () => {
    mocks.rotateFeed.mockRejectedValueOnce(new Error("Feed update failed."));
    await act(async () => {
      await expect(rotateFeedFromContext?.()).rejects.toThrow(
        "Feed update failed.",
      );
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Feed update failed.");

    mocks.retryEpisode.mockRejectedValueOnce(
      new ConvexError("The playlist queue is full."),
    );
    await act(async () => retryFromContext?.("episode-1", "Mars"));
    expect(alert?.textContent).toBe("The playlist queue is full.");
    const dismiss = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss playlist message"]',
    );
    act(() => dismiss?.click());
    expect(alert?.textContent).toBe("");
  });

  it("forgets a queue alert across sign-out even when the same reader returns", async () => {
    mocks.addEpisode.mockRejectedValueOnce(
      new ConvexError("The playlist queue is full."),
    );
    await act(async () => addFromContext?.({ slug: "mars", title: "Mars" }));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("The playlist queue is full.");
    await signInAs(null);
    expect(alert?.textContent).toBe("");
    await signInAs("user-1");
    expect(alert?.textContent).toBe("");
    expect(
      container.querySelector('button[aria-label="Dismiss playlist message"]'),
    ).toBeNull();
  });

  it.each(["add", "retry"])(
    "ignores a late %s rejection from a previous session without replacing the current error",
    async (intent) => {
      const pending = Promise.withResolvers<never>();
      const mutation = intent === "add" ? mocks.addEpisode : mocks.retryEpisode;
      mutation.mockReturnValueOnce(pending.promise);
      let previousRequest: Promise<void> | undefined;
      await act(async () => {
        previousRequest =
          intent === "add"
            ? addFromContext?.({ slug: "mars", title: "Mars" })
            : retryFromContext?.("episode-1", "Mars");
      });
      await signInAs(null);
      await signInAs("user-1");
      mocks.retryEpisode.mockRejectedValueOnce(
        new ConvexError("Current alert."),
      );
      await act(async () => retryFromContext?.("episode-2", "Venus"));
      await act(async () => {
        pending.reject(new ConvexError("Old alert."));
        await previousRequest;
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        "Current alert.",
      );
    },
  );

  it("keeps a capacity alert visible when a polite announcement expires", async () => {
    vi.useFakeTimers();
    mocks.retryEpisode.mockResolvedValueOnce({ queued: true });
    await act(async () => retryFromContext?.("episode-1", "Mars"));
    mocks.retryEpisode.mockRejectedValueOnce(
      new ConvexError("The playlist queue is full."),
    );
    await act(async () => retryFromContext?.("episode-2", "Venus"));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The playlist queue is full.",
    );
  });

  it("clears announcements on an account switch and ignores a late success", async () => {
    const pending = Promise.withResolvers<{ added: boolean }>();
    mocks.addEpisode.mockReturnValueOnce(pending.promise);
    let request: Promise<void> | undefined;
    await act(async () => {
      request = addFromContext?.({ slug: "mars", title: "Mars" });
    });
    mocks.retryEpisode.mockRejectedValueOnce(new ConvexError("Old alert."));
    await act(async () => retryFromContext?.("episode-2", "Venus"));
    await signInAs("user-2");
    await act(async () => {
      pending.resolve({ added: true });
      await request;
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");
  });

  it("does not let an earlier queue alert hide a private feed error", async () => {
    mocks.retryEpisode.mockRejectedValueOnce(
      new ConvexError("The playlist queue is full."),
    );
    await act(async () => retryFromContext?.("episode-1", "Mars"));
    mocks.rotateFeed.mockRejectedValueOnce(
      new Error("Could not replace your private feed URL."),
    );
    await act(async () => {
      await expect(rotateFeedFromContext?.()).rejects.toThrow(
        "Could not replace",
      );
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not replace your private feed URL.",
    );
  });

  it("changes both private query keys with the active account and clears the token at sign-out", async () => {
    await signInAs("user-2");
    expect(mocks.query).toHaveBeenCalledWith("list", {
      expectedUserId: "user-2",
    });
    expect(mocks.query).toHaveBeenCalledWith("feed-state", {
      expectedUserId: "user-2",
    });
    await signInAs(null);
    expect(currentFeedUrl).toBeNull();
  });

  it("leaves narration selection to the server on add and retry", async () => {
    mocks.addEpisode.mockResolvedValueOnce({ added: true });
    mocks.retryEpisode.mockResolvedValueOnce({ queued: true });
    await act(async () => {
      await addFromContext?.({ slug: "mars", title: "Mars" });
      await retryFromContext?.("episode-1", "Mars");
    });
    expect(mocks.addEpisode).toHaveBeenCalledWith({
      slug: "mars",
      expectedUserId: "user-1",
    });
    expect(mocks.retryEpisode).toHaveBeenCalledWith({
      episodeId: "episode-1",
      expectedUserId: "user-1",
    });
  });

  it("keeps successful retries in the polite live region", async () => {
    mocks.retryEpisode.mockResolvedValueOnce({ queued: true });

    await act(async () => {
      await retryFromContext?.("episode-1", "Mars");
    });

    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Mars is queued for regeneration.",
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("");
  });

  it("exposes active feed state and rotates with an identity-scoped mutation", async () => {
    expect(currentFeedStatus).toBe("active");
    expect(currentFeedUrl).toBe(
      `http://localhost:3000/api/podcast/personal.xml?token=${"a".repeat(64)}`,
    );

    await act(async () => {
      await rotateFeedFromContext?.();
    });

    expect(mocks.rotateFeed).toHaveBeenCalledWith({ expectedUserId: "user-1" });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Your private feed URL was replaced. The old address no longer works. Copy the new address into your podcast app.",
    );
  });

  it("revokes with an identity-scoped mutation and announces that the playlist remains", async () => {
    await act(async () => {
      await revokeFeedFromContext?.();
    });

    expect(mocks.revokeFeed).toHaveBeenCalledWith({ expectedUserId: "user-1" });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Your private feed is off. Your playlist is still here.",
    );
  });

  it("announces feed lifecycle failures assertively", async () => {
    mocks.rotateFeed.mockRejectedValueOnce(
      new Error("Could not replace your private feed URL."),
    );

    let rejection: unknown;
    await act(async () => {
      try {
        await rotateFeedFromContext?.();
      } catch (error) {
        rejection = error;
      }
    });

    expect(rejection).toEqual(
      new Error("Could not replace your private feed URL."),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not replace your private feed URL.",
    );
  });
});
