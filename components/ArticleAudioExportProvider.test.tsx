// @vitest-environment jsdom

import { act, useEffect } from "react";
import { ConvexError } from "convex/values";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ArticleAudioExportProvider,
  useArticleAudioExports,
} from "./ArticleAudioExportProvider";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mocks = vi.hoisted(() => ({
  auth: {
    isLoaded: true,
    isSignedIn: false as boolean | undefined,
    userId: null as string | null,
    sessionId: null as string | null,
  },
  convexAuth: {
    isLoading: false,
    isAuthenticated: false,
  },
  startExport: vi.fn(),
  recent: vi.fn(),
}));

vi.mock("@clerk/nextjs", () => ({
  useAuth: () => mocks.auth,
}));

vi.mock("convex/react", () => ({
  useConvexAuth: () => mocks.convexAuth,
  useMutation: () => mocks.startExport,
  useQuery: mocks.recent,
}));

type ExportContext = ReturnType<typeof useArticleAudioExports>;
let latest: ExportContext | null = null;

const ContextProbe = () => {
  const value = useArticleAudioExports();

  useEffect(() => {
    latest = value;
  }, [value]);

  return null;
};

const Harness = () => (
  <ArticleAudioExportProvider>
    <ContextProbe />
  </ArticleAudioExportProvider>
);

const context = (): ExportContext => {
  if (!latest) throw new Error("Export context has not rendered.");
  return latest;
};

const ownerJob = (title: string, status: string, updatedAt: number) => ({
  _id: `${title}-${status}`,
  articleId: title,
  title,
  status,
  access: "owner",
  ownerUserId: "alice",
  matchesCurrentRequest: true,
  sectionCount: 1,
  completedSectionCount: status === "ready" ? 1 : 0,
  createdAt: updatedAt,
  updatedAt,
});

describe("ArticleAudioExportProvider auth bridge", () => {
  let container: HTMLDivElement;
  let root: Root;

  const signInAs = async (
    userId: string | null,
    sessionId: string | null = null,
  ) => {
    mocks.auth.userId = userId;
    mocks.auth.sessionId = sessionId;
    mocks.auth.isSignedIn = userId !== null;
    mocks.convexAuth.isAuthenticated = userId !== null;
    await act(async () => {
      root.render(<Harness />);
    });
  };

  beforeEach(async () => {
    vi.resetAllMocks();
    mocks.auth.isLoaded = true;
    mocks.auth.isSignedIn = false;
    mocks.auth.userId = null;
    mocks.auth.sessionId = null;
    mocks.recent.mockReturnValue([]);
    mocks.convexAuth.isLoading = false;
    mocks.convexAuth.isAuthenticated = false;
    mocks.startExport.mockResolvedValue({
      exportId: "export-1",
      status: "queued",
      access: "guest",
    });
    window.localStorage.setItem(
      "cg-article-audio-export-client-id",
      "client-1",
    );

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    latest = null;
    window.localStorage.clear();
    container.remove();
  });

  it("only sends a guest expectation after both connections confirm sign-out", async () => {
    await act(async () => {
      await context().queueExport({
        articleId: "article-1",
        title: "The Shire",
      });
    });

    expect(mocks.startExport).toHaveBeenCalledWith({
      clientId: "client-1",
      articleId: "article-1",
      expectedAccess: { kind: "guest" },
    });
  });

  it("waits for Clerk before deciding whether an export is public", async () => {
    mocks.auth.isLoaded = false;
    mocks.auth.isSignedIn = undefined;
    await act(async () => {
      root.render(<Harness />);
    });

    await expect(
      context().queueExport({ articleId: "article-1", title: "Rivendell" }),
    ).rejects.toThrow("still connecting");
    expect(mocks.startExport).not.toHaveBeenCalled();
  });

  it("waits instead of queuing a guest export during the signed-in auth bridge", async () => {
    mocks.auth.isSignedIn = true;
    mocks.convexAuth.isLoading = true;
    await act(async () => {
      root.render(<Harness />);
    });

    await expect(
      context().queueExport({ articleId: "article-1", title: "Moria" }),
    ).rejects.toThrow("still connecting");
    expect(mocks.startExport).not.toHaveBeenCalled();
  });

  it.each([
    { signedIn: true, authenticated: false, userId: "alice" },
    { signedIn: false, authenticated: true, userId: null },
    { signedIn: true, authenticated: true, userId: null },
  ])(
    "requires a manual retry when Clerk and Convex disagree (%j)",
    async ({ signedIn, authenticated, userId }) => {
      mocks.auth.isSignedIn = signedIn;
      mocks.auth.userId = userId;
      mocks.convexAuth.isAuthenticated = authenticated;
      await act(async () => {
        root.render(<Harness />);
      });

      await expect(
        context().queueExport({
          articleId: "article-1",
          title: "The Prancing Pony",
        }),
      ).rejects.toThrow(/refresh/i);
      expect(mocks.recent.mock.calls.at(-1)?.[1]).toBe("skip");

      mocks.auth.isSignedIn = true;
      mocks.auth.userId = "alice";
      mocks.convexAuth.isAuthenticated = true;
      await act(async () => {
        root.render(<Harness />);
      });
      expect(mocks.startExport).not.toHaveBeenCalled();
    },
  );

  it("sends the expected account, independent of voice", async () => {
    mocks.auth.isSignedIn = true;
    mocks.auth.userId = "alice";
    mocks.convexAuth.isAuthenticated = true;
    mocks.startExport.mockResolvedValue({
      exportId: "export-private",
      status: "queued",
      access: "owner",
      ttsProvider: "edge",
    });
    await act(async () => {
      root.render(<Harness />);
    });

    await act(async () => {
      await context().queueExport({
        articleId: "article-1",
        title: "Lothlórien",
      });
    });

    expect(mocks.startExport).toHaveBeenCalledWith({
      clientId: "client-1",
      articleId: "article-1",
      expectedAccess: { kind: "owner", userId: "alice" },
    });
  });

  it("declines an inconsistent response without resubmitting", async () => {
    mocks.auth.isSignedIn = true;
    mocks.auth.userId = "alice";
    mocks.convexAuth.isAuthenticated = true;
    await act(async () => {
      root.render(<Harness />);
    });
    await act(async () => {
      await expect(
        context().queueExport({
          articleId: "article-1",
          title: "The Two Trees",
        }),
      ).rejects.toThrow(/refresh/i);
    });
    expect(mocks.startExport).toHaveBeenCalledOnce();
  });

  it("clears history, announcements and pending work through guest → Alice → Bob → signed out", async () => {
    const ready = {
      _id: "guest-file",
      articleId: "article-1",
      title: "Guest history",
      access: "guest",
      status: "ready",
      matchesCurrentRequest: true,
      sectionCount: 1,
      completedSectionCount: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    mocks.recent.mockReturnValue([ready]);
    await signInAs(null);
    const guestSession = context().exportSession;
    expect(container.textContent).toContain("Guest history");

    const aliceRecording = {
      ...ready,
      _id: "older-file",
      title: "Alice’s Marin recording",
      access: "owner",
      ownerUserId: "alice",
      matchesCurrentRequest: false,
      ttsCacheKey: "older-marin",
    };
    mocks.recent.mockReturnValue([aliceRecording]);
    await signInAs("alice");
    const aliceSession = context().exportSession;
    expect(aliceSession).not.toBe(guestSession);
    expect(container.textContent).not.toContain("Guest history");
    expect(container.textContent).toContain("Alice’s Marin recording");
    expect(container.querySelector("a")?.getAttribute("href")).toBe(
      "/api/article/audio-export/older-file?download=1",
    );

    const pending = Promise.withResolvers<unknown>();
    mocks.startExport.mockReturnValueOnce(pending.promise);
    let request!: ReturnType<ExportContext["queueExport"]>;
    await act(async () => {
      request = context().queueExport({
        articleId: "article-1",
        title: "Alice’s pending export",
      });
      context().registerDirectDownload({
        title: "Alice’s download",
        href: "/episode",
      });
    });
    expect(context().isStartingArticle("article-1")).toBe(true);
    expect(container.textContent).toContain("Alice’s pending export");
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Alice",
    );

    // Keep returning Alice's cached subscription until the new query resolves.
    await signInAs("bob");
    const bobSession = context().exportSession;
    expect(bobSession).not.toBe(aliceSession);
    expect(context().isStartingArticle("article-1")).toBe(false);
    expect(context().jobs).toEqual([]);
    expect(container.textContent).not.toContain("Alice");
    mocks.recent.mockReturnValue([
      {
        ...aliceRecording,
        _id: "bob-file",
        ownerUserId: "bob",
        title: "Bob’s recording",
      },
    ]);
    await signInAs("bob");
    expect(context().exportSession).toBe(bobSession);
    expect(container.textContent).toContain("Bob’s recording");

    await signInAs(null);
    expect(context().exportSession).not.toBe(guestSession);
    expect(container.textContent).not.toContain("Bob");
    await act(async () => {
      pending.resolve({
        exportId: "alice-job",
        status: "queued",
        access: "owner",
      });
      await request;
    });
    expect(container.textContent).not.toContain("Alice");
    expect(context().jobs).toEqual([]);
    expect(mocks.startExport).toHaveBeenCalledOnce();
    mocks.recent.mockReturnValue([ready]);
    await signInAs(null);
    expect(container.textContent).toContain("Guest history");
  });

  it("keeps five accepted requests visible without announcing a pending sixth as queued", async () => {
    mocks.recent.mockReturnValue(
      Array.from({ length: 5 }, (_, i) => ({
        _id: `job-${i}`,
        articleId: `article-${i}`,
        title: `Article ${i}`,
        status: i ? "queued" : "running",
        access: "guest",
        matchesCurrentRequest: true,
        sectionCount: 1,
        completedSectionCount: 0,
        createdAt: i,
        updatedAt: i,
      })),
    );
    await act(async () => root.render(<Harness />));
    expect(context().jobs).toHaveLength(5);

    const pending = Promise.withResolvers<never>();
    mocks.startExport.mockReturnValueOnce(pending.promise);
    let request!: ReturnType<ExportContext["queueExport"]>;
    await act(async () => {
      request = context().queueExport({
        articleId: "article-5",
        title: "Bree",
      });
    });
    expect(
      container.querySelector('[role="status"]')?.textContent,
    ).not.toContain("queued for Bree");
    const message =
      "Your article export queue is full. Try again when one finishes.";
    await act(async () => {
      pending.reject(new ConvexError(message));
      await expect(request).rejects.toThrow(message);
    });
    expect(context().jobs).toHaveLength(5);
  });

  it.each([
    ["queued", "Article audio queued for Bree."],
    ["running", "Preparing article audio for Bree."],
  ])(
    "announces each same-ID retry into %s and keeps focus in the tray",
    async (next, message) => {
      const show = async (status: string) => {
        mocks.recent.mockReturnValue([
          {
            _id: "export-1",
            articleId: "article-1",
            title: "Bree",
            status,
            access: "guest",
            matchesCurrentRequest: true,
            sectionCount: 2,
            completedSectionCount: 0,
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
        await act(async () => root.render(<Harness />));
      };
      const outside = document.createElement("button");
      container.before(outside);
      await show("queued");
      const polite = container.querySelector('[role="status"]')!;
      const alert = container.querySelector('[role="alert"]')!;
      expect(polite.textContent).toBe("Article audio queued for Bree.");
      for (const moveAway of [false, true]) {
        await show("failed");
        expect(alert.textContent).toBe("Article audio export failed for Bree.");
        expect(polite.textContent).toBe("");
        const retry = Array.from(container.querySelectorAll("button")).find(
          (button) => button.textContent === "Retry export",
        )!;
        const pending = Promise.withResolvers<unknown>();
        mocks.startExport.mockReturnValueOnce(pending.promise);
        retry.focus();
        await act(async () => retry.click());
        expect(document.activeElement).toBe(retry);
        expect(container.querySelectorAll("article")).toHaveLength(1);
        if (moveAway) outside.focus();
        await show(next);
        expect(alert.textContent).toBe("");
        expect(polite.textContent).toBe(message);
        const dismiss = container.querySelector(
          'button[aria-label="Dismiss audio download status for Bree"]',
        );
        expect(document.activeElement).toBe(moveAway ? outside : dismiss);
        await act(async () => {
          pending.resolve({
            exportId: "export-1",
            status: "queued",
            access: "guest",
          });
        });
        expect(document.activeElement).toBe(moveAway ? outside : dismiss);
      }
      outside.remove();
    },
  );

  it.each([
    { status: "ready", action: "stay" },
    { status: "ready", action: "move away" },
    { status: "ready", action: "sign in" },
    { status: "queued", action: "stay" },
    { status: "queued", action: "wait until the job starts" },
    { status: "running", action: "stay" },
  ])(
    "handles Retry reusing another $status export when the reader chooses to $action",
    async ({ status, action }) => {
      const failed = {
        _id: "failed",
        articleId: "article-1",
        title: "Bree",
        status: "failed",
        access: "guest",
        matchesCurrentRequest: true,
        sectionCount: 1,
        completedSectionCount: 0,
        createdAt: 1,
        updatedAt: 1,
      };
      const existing = {
        ...failed,
        _id: "existing",
        status,
        completedSectionCount: status === "ready" ? 1 : 0,
        createdAt: 2,
        updatedAt: 2,
      };
      mocks.recent.mockReturnValue([existing]);
      await act(async () => root.render(<Harness />));
      mocks.recent.mockReturnValue([existing, failed]);
      await act(async () => root.render(<Harness />));
      const alert = container.querySelector('[role="alert"]')!;
      const polite = container.querySelector('[role="status"]')!;
      expect(alert.textContent).toBe("Article audio export failed for Bree.");
      expect(polite.textContent).toBe("");
      const messages: string[] = [];
      const observer = new MutationObserver(() => {
        if (polite.textContent) messages.push(polite.textContent);
      });
      observer.observe(polite, {
        childList: true,
        characterData: true,
        subtree: true,
      });
      const retry = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Retry export",
      )!;
      const dismiss = container.querySelector("button")!;
      const pending = Promise.withResolvers<unknown>();
      mocks.startExport.mockReturnValueOnce(pending.promise);
      retry.focus();
      await act(async () => retry.click());
      const reply = () =>
        act(async () => {
          pending.resolve({
            exportId: "existing",
            status,
            access: "guest",
            reused: true,
          });
        });
      if (action === "sign in") {
        await signInAs("alice");
        await reply();
        observer.disconnect();
        expect(messages).toEqual([]);
        expect(container.textContent).not.toContain("Bree");
        return;
      }
      if (action === "wait until the job starts") {
        mocks.recent.mockReturnValue([{ ...existing, status: "running" }]);
        await act(async () => root.render(<Harness />));
        await reply();
        observer.disconnect();
        expect(messages).toEqual([]);
        expect(container.textContent).toContain("Preparing article audio");
        return;
      }
      const target =
        action === "move away" ? container.querySelector("a")! : dismiss;
      if (action === "move away") target.focus();
      else await reply();
      mocks.recent.mockReturnValue([existing]);
      await act(async () => root.render(<Harness />));
      if (action === "move away") await reply();
      observer.disconnect();
      expect(retry.isConnected).toBe(false);
      expect(document.activeElement).toBe(target);
      expect(alert.textContent).toBe("");
      expect(messages).toEqual([
        status === "ready"
          ? "The existing download for Bree is ready."
          : status === "queued"
            ? "Article audio for Bree is already queued."
            : "Article audio for Bree is already in progress.",
      ]);
    },
  );

  it.each([
    ["Retry", "ready"],
    ["Retry", "queued"],
    ["Retry", "failed"],
    ["Dismiss", "ready"],
    ["Dismiss", "queued"],
    ["Dismiss", "failed"],
  ])(
    "keeps %s feedback when an older %s export fills the tray",
    async (action, status) => {
      const ready = ownerJob("Bree", "ready", 6);
      const failed = ownerJob("Bree", "failed", 5);
      const retained = [
        ownerJob("Dale", "ready", 4),
        ownerJob("Hobbiton", "running", 3),
        ownerJob("Rivendell", "queued", 2),
      ];
      mocks.recent.mockReturnValue([ready, failed, ...retained]);
      await signInAs("alice");
      const polite = container.querySelector('[role="status"]')!;
      const alert = container.querySelector('[role="alert"]')!;
      const before = polite.textContent;
      const cards = container.querySelectorAll("article");
      const [dismiss, retry] = cards[1].querySelectorAll("button");
      const matching = cards[0].querySelector("button");
      const adjacent = cards[2].querySelector("button");
      const control = action === "Retry" ? retry : dismiss;
      mocks.startExport.mockResolvedValueOnce(
        action === "Retry"
          ? {
              exportId: ready._id,
              status: "ready",
              access: "owner",
              reused: true,
            }
          : { dismissed: true },
      );
      control.focus();
      await act(async () => control.click());
      const older = ownerJob("Old Town", status, 1);
      mocks.recent.mockReturnValue([ready, ...retained, older]);
      await act(async () => root.render(<Harness />));
      expect(document.activeElement).toBe(
        action === "Retry" ? matching : adjacent,
      );
      expect(container.textContent).toContain("Old Town");
      expect(alert.textContent).toBe("");
      expect(polite.textContent).toBe(
        action === "Retry"
          ? "The existing download for Bree is ready."
          : before,
      );
    },
  );

  it("announces each Retry when two failures reuse the same download", async () => {
    const ready = ownerJob("Bree", "ready", 3);
    const first = ownerJob("Bree", "failed", 2);
    const second = { ...ownerJob("Bree", "failed", 1), _id: "older-failure" };
    mocks.recent.mockReturnValue([ready, first, second]);
    await signInAs("alice");
    const polite = container.querySelector('[role="status"]')!;
    const messages: string[] = [];
    const observer = new MutationObserver(() => {
      if (polite.textContent) messages.push(polite.textContent);
    });
    observer.observe(polite, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    mocks.startExport.mockResolvedValue({
      exportId: ready._id,
      status: "ready",
      access: "owner",
      reused: true,
    });
    for (const remaining of [[second], []]) {
      const retry = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Retry export",
      )!;
      await act(async () => retry.click());
      mocks.recent.mockReturnValue([ready, ...remaining]);
      await act(async () => root.render(<Harness />));
    }
    observer.disconnect();
    expect(messages).toEqual([
      "The existing download for Bree is ready.",
      "The existing download for Bree is ready.",
    ]);
  });

  it.each([
    ["ready", "Article audio for Bree is ready to download."],
    ["queued", "Article audio queued for Bree."],
    ["running", "Preparing article audio for Bree."],
  ])(
    "announces a %s export brought to the top of a full tray",
    async (status, message) => {
      const recent = Array.from({ length: 5 }, (_, i) =>
        ownerJob(`Town ${i}`, "ready", 6 - i),
      );
      mocks.recent.mockReturnValue(recent);
      await signInAs("alice");
      const polite = container.querySelector('[role="status"]')!;
      const selected = { ...ownerJob("Bree", status, 1), updatedAt: 7 };
      mocks.recent.mockReturnValue([selected, ...recent.slice(0, 4)]);
      await act(async () => root.render(<Harness />));
      expect(polite.textContent).toBe(message);
    },
  );

  it.each([false, true])(
    "confirms reuse after an unrelated job finishes only in the original session (switched: %s)",
    async (switched) => {
      const ready = ownerJob("Bree", "ready", 2);
      const failed = ownerJob("Bree", "failed", 1);
      const other = ownerJob("Dale", "running", 3);
      mocks.recent.mockReturnValue([other, ready, failed]);
      await signInAs("alice");
      const polite = () =>
        container.querySelector('[role="status"]')!.textContent;
      const retry = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Retry export",
      )!;
      const pending = Promise.withResolvers<unknown>();
      mocks.startExport.mockReturnValueOnce(pending.promise);
      await act(async () => retry.click());
      const complete = { ...other, status: "ready", completedSectionCount: 1 };
      mocks.recent.mockReturnValue([complete, ready, failed]);
      await act(async () => root.render(<Harness />));
      expect(polite()).toBe("Article audio for Dale is ready to download.");
      mocks.recent.mockReturnValue([complete, ready]);
      if (switched) await signInAs("alice", "new-session");
      else await act(async () => root.render(<Harness />));
      const beforeReply = polite();
      await act(async () => {
        pending.resolve({
          exportId: ready._id,
          status: "ready",
          access: "owner",
          reused: true,
        });
      });
      expect(polite()).toBe(
        switched ? beforeReply : "The existing download for Bree is ready.",
      );
    },
  );

  it("announces new requests and a retained job finishing as older cards return", async () => {
    const current = Array.from({ length: 5 }, (_, i) =>
      ownerJob(`Town ${i}`, "ready", 6 - i),
    );
    mocks.recent.mockReturnValue(current);
    await signInAs("alice");
    const polite = container.querySelector('[role="status"]')!;
    const queued = ownerJob("Bree", "queued", 7);
    const remaining = current.slice(0, 3);
    mocks.recent.mockReturnValue([queued, ...remaining, current[3]]);
    await act(async () => root.render(<Harness />));
    expect(polite.textContent).toBe("Article audio queued for Bree.");
    mocks.recent.mockReturnValue([
      { ...queued, status: "ready", updatedAt: 8, completedSectionCount: 1 },
      ...remaining,
      current[4],
    ]);
    await act(async () => root.render(<Harness />));
    expect(polite.textContent).toBe(
      "Article audio for Bree is ready to download.",
    );
  });

  it("announces a declined retry and leaves resubmission to the reader", async () => {
    const failed = {
      _id: "failed-job",
      articleId: "article-1",
      title: "Bree",
      status: "failed",
      access: "guest",
      matchesCurrentRequest: true,
      sectionCount: 1,
      completedSectionCount: 0,
      createdAt: 1,
      updatedAt: 1,
    };
    mocks.recent.mockReturnValue([failed]);
    mocks.startExport.mockRejectedValueOnce(
      new ConvexError("Your account changed. Refresh the page and try again."),
    );
    await act(async () => {
      root.render(<Harness />);
    });
    const retry = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Retry export",
    );
    expect(retry).toBeDefined();
    await act(async () => {
      retry?.click();
    });
    expect(
      container.querySelector('article [role="alert"]')?.textContent,
    ).toContain("Refresh the page and try again.");
    expect(mocks.startExport).toHaveBeenCalledWith(
      expect.objectContaining({
        retryExportId: "failed-job",
        expectedAccess: { kind: "guest" },
      }),
    );
    expect(mocks.startExport).toHaveBeenCalledOnce();
    expect(context().isStartingArticle("article-1")).toBe(false);
  });

  it.each([
    { state: "visible", transition: "sign-out" },
    { state: "pending", transition: "sign-out" },
    { state: "visible", transition: "session replacement" },
    { state: "pending", transition: "session replacement" },
  ])(
    "clears a $state tray retry error on $transition for the same reader",
    async ({ state, transition }) => {
      mocks.recent.mockReturnValue([
        {
          _id: "failed-job",
          articleId: "article-1",
          title: "Bree",
          status: "failed",
          access: "owner",
          ownerUserId: "alice",
          matchesCurrentRequest: true,
          sectionCount: 1,
          completedSectionCount: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
      await signInAs("alice", "session-1");
      const previousSession = context().exportSession;
      const retry = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent === "Retry export",
      );
      const pending = Promise.withResolvers<never>();
      mocks.startExport.mockReturnValueOnce(pending.promise);
      await act(async () => retry?.click());
      expect(mocks.startExport).toHaveBeenCalledOnce();
      const reject = () =>
        act(async () => {
          pending.reject(new ConvexError("Old session queue full."));
        });
      if (state === "visible") {
        await reject();
        expect(container.textContent).toContain("Old session queue full.");
      }

      if (transition === "sign-out") {
        await signInAs(null);
        expect(container.textContent).not.toContain("Old session queue full.");
      }
      await signInAs("alice", "session-2");
      expect(context().exportSession).not.toBe(previousSession);
      if (state === "pending") await reject();
      expect(container.textContent).toContain("Retry export");
      expect(container.textContent).not.toContain("Old session queue full.");
      expect(context().isStartingArticle("article-1")).toBe(false);
    },
  );

  it("distinguishes two downloads by the recorded voice, including a fallback", async () => {
    const marin =
      "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3";
    const aria = "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3";
    const recording = {
      _id: "marin",
      articleId: "article-1",
      title: "Bree",
      status: "ready",
      access: "owner",
      ownerUserId: "alice",
      ttsCacheKey: marin,
      producedTtsCacheKey: marin,
      matchesCurrentRequest: true,
      sectionCount: 1,
      completedSectionCount: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    mocks.auth.isSignedIn = true;
    mocks.auth.userId = "alice";
    mocks.convexAuth.isAuthenticated = true;
    mocks.recent.mockReturnValue([
      recording,
      {
        ...recording,
        _id: "fallback",
        producedTtsCacheKey: aria,
        matchesCurrentRequest: false,
      },
    ]);
    await act(async () => {
      root.render(<Harness />);
    });
    expect(
      container
        .querySelector(
          'a[aria-label="Download MP3 for Bree, narrated by Marin"]',
        )
        ?.getAttribute("href"),
    ).toBe("/api/article/audio-export/marin?download=1");
    expect(
      container
        .querySelector(
          'a[aria-label="Download MP3 for Bree, narrated by Aria"]',
        )
        ?.getAttribute("href"),
    ).toBe("/api/article/audio-export/fallback?download=1");
    expect(container.textContent).toContain("Narrated by Aria");
    expect(container.textContent).toContain("Narrated by Marin");
  });

  it("keeps Dismiss focus on the next download, then the previous one, then the page", async () => {
    const main = document.createElement("main");
    main.id = "main-content";
    main.tabIndex = -1;
    container.prepend(main);
    await act(async () => {
      for (const title of ["Bree", "Dale", "Hobbiton"]) {
        context().registerDirectDownload({ title, href: `/${title}.mp3` });
      }
    });
    const [first, middle, last] = container.querySelectorAll<HTMLButtonElement>(
      'button[aria-label^="Dismiss audio download"]',
    );
    middle.focus();
    await act(async () => middle.click());
    expect(document.activeElement).toBe(last);
    await act(async () => last.click());
    expect(document.activeElement).toBe(first);
    await act(async () => first.click());
    expect(document.activeElement).toBe(main);
  });

  it("leaves the reader's new focus alone when an export dismissal arrives late", async () => {
    const outside = document.createElement("button");
    container.prepend(outside);
    mocks.recent.mockReturnValue([
      {
        _id: "export-1",
        articleId: "article-1",
        title: "Bree",
        status: "ready",
        access: "guest",
        matchesCurrentRequest: true,
        sectionCount: 1,
        completedSectionCount: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    await act(async () => root.render(<Harness />));
    const dismiss = container.querySelector<HTMLButtonElement>(
      'button[aria-label^="Dismiss audio download"]',
    )!;
    mocks.startExport.mockResolvedValueOnce({ dismissed: true });
    dismiss.focus();
    await act(async () => dismiss.click());
    outside.focus();
    mocks.recent.mockReturnValue([]);
    await act(async () => root.render(<Harness />));
    expect(dismiss.isConnected).toBe(false);
    expect(document.activeElement).toBe(outside);
  });

  it("includes the visible Download again text and article in the direct download name", async () => {
    await act(async () => {
      context().registerDirectDownload({ title: "Bree", href: "/bree.mp3" });
    });
    const link = container.querySelector("a")!;
    expect(link.textContent).toBe("Download again");
    expect(link.getAttribute("aria-label")).toBe("Download again for Bree");
  });

  it("distinguishes unlabeled recordings by creation order without guessing the voice", async () => {
    const recording = {
      _id: "oldest",
      articleId: "article-1",
      title: "Bree",
      status: "ready",
      access: "owner",
      ownerUserId: "alice",
      ttsCacheKey:
        "tts:openai:gpt-4o-mini-tts:marin:curio-warm-narrator-v1:ttsNorm:3",
      matchesCurrentRequest: false,
      sectionCount: 1,
      completedSectionCount: 1,
      createdAt: 1,
      updatedAt: 6,
    };
    mocks.auth.isSignedIn = true;
    mocks.auth.userId = "alice";
    mocks.convexAuth.isAuthenticated = true;
    mocks.recent.mockReturnValue([
      { ...recording, _id: "second", createdAt: 2, updatedAt: 7 },
      recording,
      {
        ...recording,
        _id: "fallback",
        createdAt: 3,
        updatedAt: 3,
        producedTtsCacheKey:
          "tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3",
      },
    ]);
    await act(async () => {
      root.render(<Harness />);
    });
    expect(container.textContent).not.toContain("Marin");
    expect(container.textContent).toContain("Narrated by Aria");
    for (const [id, ordinal] of [
      ["oldest", 1],
      ["second", 2],
    ]) {
      const label = `Bree, recording ${ordinal} of 3`;
      const link = container.querySelector(
        `a[aria-label="Download MP3 for ${label}"]`,
      );
      expect(link?.getAttribute("href")).toBe(
        `/api/article/audio-export/${id}?download=1`,
      );
      const card = link?.closest("article");
      expect(card?.textContent).toContain(`Recording ${ordinal} of 3`);
      expect(card?.querySelector("button")?.getAttribute("aria-label")).toBe(
        `Dismiss audio download status for ${label}`,
      );
    }
  });
});
