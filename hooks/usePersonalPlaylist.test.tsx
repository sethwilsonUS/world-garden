// @vitest-environment jsdom

import { ConvexError } from "convex/values";
import { PrivateFeedAccessControls } from "@/components/PrivateFeedAccessControls";
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: { isLoaded: true, isSignedIn: true, userId: "user-1" as string | null },
  query: vi.fn(),
  feedState: {
    status: "active" as "active" | "not_created",
    feedToken: "a".repeat(64),
    updatedAt: 1,
  },
  revokeFeed: vi.fn(),
  rotateFeed: vi.fn(),
  retryEpisode: vi.fn(),
  removeEpisode: vi.fn(),
  moveEpisode: vi.fn(),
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
    if (reference === "remove") return mocks.removeEpisode;
    if (reference === "move") return mocks.moveEpisode;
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

const queueFull =
  "Your Personal Playlist queue is full. Up to 5 episodes can be queued or running. Try again when one finishes.";
const refresh =
  "Your playlist account has changed. Refresh the page and try again.";
const accountError = () => {
  const error = new ConvexError(refresh);
  error.message =
    "[CONVEX] Server Error https://example.test/storage?token=secret";
  return error;
};
let playlist: ReturnType<typeof usePersonalPlaylist>;
const Probe = ({ withFeed }: { withFeed: boolean }) => {
  const value = usePersonalPlaylist();
  useEffect(() => {
    playlist = value;
  }, [value]);
  return withFeed ? (
    <PrivateFeedAccessControls
      feedStatus={value.feedStatus}
      feedUrl={value.feedUrl}
      isUpdating={value.isFeedUpdating}
      onRotate={value.rotateFeed}
      onRevoke={value.revokeFeed}
    />
  ) : (
    <button type="button">Playlist</button>
  );
};

describe("PersonalPlaylistProvider", () => {
  let container: HTMLDivElement;
  let root: Root;

  const signInAs = async (userId: string | null, withFeed = false) => {
    mocks.auth.userId = userId;
    mocks.auth.isSignedIn = userId !== null;
    await act(async () => {
      root.render(
        <PersonalPlaylistProvider>
          <Probe withFeed={withFeed} />
        </PersonalPlaylistProvider>,
      );
    });
  };

  beforeEach(async () => {
    mocks.query.mockClear();
    mocks.addEpisode.mockReset();
    mocks.retryEpisode.mockReset();
    mocks.removeEpisode.mockReset();
    mocks.moveEpisode.mockReset();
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
    mocks.feedState.status = "active";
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

    const message = queueFull;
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
          await playlist.addBySlug({ slug: "mars", title: "Mars" });
        else await playlist.retry("episode-1", "Mars");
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

  it.each(["remove", "moveUp", "moveDown"] as const)(
    "shows one refresh instruction on %s and returns focus when dismissed",
    async (action) => {
      const trigger = container.querySelector("button")!;
      trigger.focus();
      const mutation =
        action === "remove" ? mocks.removeEpisode : mocks.moveEpisode;
      mutation.mockRejectedValueOnce(accountError());
      await act(async () => playlist[action]("episode-1", "Mars"));
      expect(mutation).toHaveBeenCalledWith({
        expectedUserId: "user-1",
        episodeId: "episode-1",
        ...(action === "remove"
          ? {}
          : { direction: action === "moveUp" ? "up" : "down" }),
      });
      const alert = container.querySelector('[role="alert"]')!;
      expect(alert.textContent).toBe(refresh);
      expect(alert.closest(".sr-only")).toBeNull();
      expect(container.querySelector('[role="status"]')?.textContent).toBe("");
      const dismiss = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss playlist message"]',
      )!;
      dismiss.focus();
      act(() => dismiss.click());
      expect(alert.textContent).toBe("");
      expect(document.activeElement).toBe(trigger);
    },
  );

  it.each([
    ["Create private feed URL", null, "rotateFeed"],
    ["Replace URL", "Yes, replace URL", "rotateFeed"],
    ["Turn off feed", "Yes, turn off feed", "revokeFeed"],
  ] as const)(
    "shows the account change once for %s, without a trace or a second announcement",
    async (label, confirm, action) => {
      if (!confirm) mocks.feedState.status = "not_created";
      mocks[action].mockRejectedValueOnce(accountError());
      await signInAs("user-1", true);
      const click = async (text: string) => {
        const button = [...container.querySelectorAll("button")].find(
          (button) => button.textContent === text,
        )!;
        button.focus();
        await act(async () => button.click());
        return button;
      };
      const first = await click(label);
      const trigger = confirm ? await click(confirm) : first;
      expect(mocks[action]).toHaveBeenCalledWith({ expectedUserId: "user-1" });
      const alerts = container.querySelectorAll('[role="alert"]');
      expect(alerts).toHaveLength(1);
      expect(alerts[0].textContent).toBe(refresh);
      expect(alerts[0].closest(".sr-only")).toBeNull();
      expect(container.textContent).not.toMatch(/CONVEX|storage|secret/);
      expect(trigger.isConnected).toBe(true);
      const dismiss = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Dismiss playlist message"]',
      )!;
      dismiss.focus();
      act(() => dismiss.click());
      expect(document.activeElement).toBe(trigger);
      expect(container.textContent).not.toContain(refresh);
    },
  );

  it("returns to private feed controls when the failed confirmation was closed before dismissal", async () => {
    mocks.rotateFeed.mockRejectedValueOnce(new Error("Unavailable"));
    await signInAs("user-1", true);
    const click = async (label: string) => {
      const button = [...container.querySelectorAll("button")].find(
        (item) => item.textContent === label,
      )!;
      button.focus();
      await act(async () => button.click());
      return button;
    };
    const opener = await click("Replace URL");
    const confirmation = await click("Yes, replace URL");
    await click("Keep current feed");
    expect(confirmation.isConnected).toBe(false);
    expect(document.activeElement).toBe(opener);
    await click("Dismiss");
    expect(document.activeElement).toBe(opener.closest("section"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("");
  });

  it("does not re-announce an earlier feed error after dismissing a queue alert", async () => {
    mocks.rotateFeed.mockRejectedValueOnce(new Error("Feed update failed."));
    await act(async () => {
      await expect(playlist.rotateFeed()).resolves.toBe(false);
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(
      "The private feed URL could not be replaced. Try again.",
    );

    mocks.retryEpisode.mockRejectedValueOnce(new ConvexError(queueFull));
    await act(async () => playlist.retry("episode-1", "Mars"));
    expect(alert?.textContent).toBe(queueFull);
    const dismiss = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Dismiss playlist message"]',
    );
    act(() => dismiss?.click());
    expect(alert?.textContent).toBe("");
  });

  it("forgets a queue alert across sign-out even when the same reader returns", async () => {
    mocks.addEpisode.mockRejectedValueOnce(new ConvexError(queueFull));
    await act(async () => playlist.addBySlug({ slug: "mars", title: "Mars" }));
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(queueFull);
    await signInAs(null);
    expect(alert?.textContent).toBe("");
    await signInAs("user-1");
    expect(alert?.textContent).toBe("");
    expect(
      container.querySelector('button[aria-label="Dismiss playlist message"]'),
    ).toBeNull();
  });

  it.each([
    ["addBySlug", "addEpisode"],
    ["retry", "retryEpisode"],
    ["remove", "removeEpisode"],
    ["moveUp", "moveEpisode"],
    ["moveDown", "moveEpisode"],
    ["rotateFeed", "rotateFeed"],
    ["revokeFeed", "revokeFeed"],
  ] as const)(
    "ignores a late %s rejection from a previous session without replacing the current error",
    async (intent, mutation) => {
      const pending = Promise.withResolvers<never>();
      mocks[mutation].mockReturnValueOnce(pending.promise);
      let previousRequest: Promise<unknown> | undefined;
      await act(async () => {
        previousRequest =
          intent === "addBySlug"
            ? playlist.addBySlug({ slug: "mars", title: "Mars" })
            : intent === "rotateFeed" || intent === "revokeFeed"
              ? playlist[intent]()
              : playlist[intent]("episode-1", "Mars");
      });
      await signInAs(null);
      await signInAs("user-1");
      mocks.retryEpisode.mockRejectedValueOnce(new ConvexError(queueFull));
      await act(async () => playlist.retry("episode-2", "Venus"));
      await act(async () => {
        pending.reject(accountError());
        await previousRequest;
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        queueFull,
      );
    },
  );

  it("offers a manual retry and the queue limit without guessing why a concurrent add failed", async () => {
    mocks.addEpisode.mockRejectedValueOnce(new Error("Server conflict details"));
    await act(async () => playlist.addBySlug({ slug: "mars", title: "Mars" }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not add Mars to your playlist. Up to 5 episodes can be queued or running. Check your queue and try again.",
    );
    expect(mocks.addEpisode).toHaveBeenCalledOnce();
  });

  it("does not display network or storage details even inside a Convex error payload", async () => {
    const error = new ConvexError(
      "[CONVEX] GET https://example.test/storage?token=secret failed.",
    );
    mocks.addEpisode.mockRejectedValueOnce(error);
    await act(async () => playlist.addBySlug({ slug: "mars", title: "Mars" }));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not add Mars to your playlist. Up to 5 episodes can be queued or running. Check your queue and try again.",
    );
    mocks.retryEpisode.mockRejectedValueOnce(error);
    await act(async () => playlist.retry("episode-1", "Mars"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not retry Mars right now.",
    );
    mocks.revokeFeed.mockRejectedValueOnce(error);
    await act(async () => {
      await playlist.revokeFeed();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The private feed could not be turned off. Try again.",
    );
  });

  it("keeps a capacity alert visible when a polite announcement expires", async () => {
    vi.useFakeTimers();
    mocks.retryEpisode.mockResolvedValueOnce({ queued: true });
    await act(async () => playlist.retry("episode-1", "Mars"));
    mocks.retryEpisode.mockRejectedValueOnce(new ConvexError(queueFull));
    await act(async () => playlist.retry("episode-2", "Venus"));
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      queueFull,
    );
  });

  it("clears announcements on an account switch and ignores a late success", async () => {
    const pending = Promise.withResolvers<{ added: boolean }>();
    mocks.addEpisode.mockReturnValueOnce(pending.promise);
    let request: Promise<void> | undefined;
    await act(async () => {
      request = playlist.addBySlug({ slug: "mars", title: "Mars" });
    });
    mocks.retryEpisode.mockRejectedValueOnce(accountError());
    await act(async () => playlist.retry("episode-2", "Venus"));
    await signInAs("user-2");
    await act(async () => {
      pending.resolve({ added: true });
      await request;
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");
  });

  it("does not let an earlier queue alert hide a private feed error", async () => {
    mocks.retryEpisode.mockRejectedValueOnce(new ConvexError(queueFull));
    await act(async () => playlist.retry("episode-1", "Mars"));
    mocks.rotateFeed.mockRejectedValueOnce(
      new Error("Could not replace your private feed URL."),
    );
    await act(async () => {
      await expect(playlist.rotateFeed()).resolves.toBe(false);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "The private feed URL could not be replaced. Try again.",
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
    expect(playlist.feedUrl).toBeNull();
  });

  it("leaves narration selection to the server on add and retry", async () => {
    mocks.addEpisode.mockResolvedValueOnce({ added: true });
    mocks.retryEpisode.mockResolvedValueOnce({ queued: true });
    await act(async () => {
      await playlist.addBySlug({ slug: "mars", title: "Mars" });
      await playlist.retry("episode-1", "Mars");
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
      await playlist.retry("episode-1", "Mars");
    });

    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Mars is queued for regeneration.",
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("");
  });

  it("exposes active feed state and rotates with an identity-scoped mutation", async () => {
    expect(playlist.feedStatus).toBe("active");
    expect(playlist.feedUrl).toBe(
      `http://localhost:3000/api/podcast/personal.xml?token=${"a".repeat(64)}`,
    );

    await act(async () => {
      await playlist.rotateFeed();
    });

    expect(mocks.rotateFeed).toHaveBeenCalledWith({ expectedUserId: "user-1" });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Your private feed URL was replaced. The old address no longer works. Copy the new address into your podcast app.",
    );
  });

  it("revokes with an identity-scoped mutation and announces that the playlist remains", async () => {
    await act(async () => {
      await playlist.revokeFeed();
    });

    expect(mocks.revokeFeed).toHaveBeenCalledWith({ expectedUserId: "user-1" });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Your private feed is off. Your playlist is still here.",
    );
  });

  it.each(["rotateFeed", "revokeFeed"] as const)(
    "hides transport details on %s failure",
    async (action) => {
      mocks[action].mockRejectedValueOnce(
        new Error("[CONVEX] https://example.test/storage?token=secret"),
      );
      await act(async () => {
        await expect(playlist[action]()).resolves.toBe(false);
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        action === "rotateFeed"
          ? "The private feed URL could not be replaced. Try again."
          : "The private feed could not be turned off. Try again.",
      );
    },
  );
});
