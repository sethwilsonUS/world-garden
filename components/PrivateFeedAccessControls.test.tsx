// @vitest-environment jsdom

import { act } from "react";
import { ConvexError } from "convex/values";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PrivateFeedAccessControls } from "./PrivateFeedAccessControls";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const findButton = (container: HTMLElement, label: string) => {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  expect(button).toBeInstanceOf(HTMLButtonElement);
  return button as HTMLButtonElement;
};

describe("PrivateFeedAccessControls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const renderControls = async ({
    feedStatus = "active",
    feedUrl = "https://curiogarden.org/api/podcast/personal.xml?token=private-token",
    isUpdating = false,
    onRotate = vi.fn().mockResolvedValue(true),
    onRevoke = vi.fn().mockResolvedValue(true),
  }: Partial<Parameters<typeof PrivateFeedAccessControls>[0]> = {}) => {
    await act(async () => {
      root.render(
        <PrivateFeedAccessControls
          feedStatus={feedStatus}
          feedUrl={feedUrl}
          isUpdating={isUpdating}
          onRotate={onRotate}
          onRevoke={onRevoke}
        />,
      );
    });
  };

  it("shows an active private URL with subscription and lifecycle actions", async () => {
    await renderControls();

    expect(container.textContent).toContain(
      "Anyone with this URL can listen to your playlist",
    );
    expect(container.textContent).toContain("private-token");
    const copyButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy feed URL for Personal Playlist"]',
    );
    expect(copyButton).toBeInstanceOf(HTMLButtonElement);
    // Visible text is part of the accessible name (WCAG 2.5.3).
    expect(copyButton?.textContent?.trim()).toBe("Copy feed URL");
    expect(copyButton?.className).toContain("min-h-[44px]");
    // The feed URL wraps rather than scrolling horizontally (WCAG 2.1.1).
    expect(container.innerHTML).not.toContain("overflow-x-auto");
    expect(findButton(container, "Apple Podcasts")).toBeTruthy();
    expect(findButton(container, "Replace URL").className).toContain(
      "min-h-11",
    );
    expect(findButton(container, "Turn off feed").className).toContain(
      "min-h-11",
    );
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe(
      "false",
    );
    const status = Array.from(
      container.querySelectorAll<HTMLParagraphElement>('p[role="status"]'),
    ).at(-1);
    expect(status).toBeInstanceOf(HTMLParagraphElement);
    expect(status?.textContent).toBe("");
  });

  it.each([
    ["not_created", "Create your private feed"],
    ["revoked", "Your private feed is off"],
  ] as const)(
    "hides the raw URL in the %s state and offers creation",
    async (feedStatus, expectedTitle) => {
      await renderControls({ feedStatus });

      expect(container.textContent).toContain(expectedTitle);
      expect(container.textContent).not.toContain("private-token");
      expect(container.querySelector("code")).toBeNull();
      expect(
        findButton(container, "Create private feed URL").className,
      ).toContain("min-h-11");
    },
  );

  it("focuses the replace confirmation and returns focus on cancel", async () => {
    await renderControls();
    const opener = findButton(container, "Replace URL");

    await act(async () => opener.click());

    const confirm = findButton(container, "Yes, replace URL");
    expect(document.activeElement).toBe(confirm);
    expect(container.textContent).toContain(
      "The old subscription stops working when the URL is replaced",
    );
    expect(container.textContent).toContain("already downloaded or cached");

    await act(async () => findButton(container, "Keep current feed").click());

    expect(document.activeElement).toBe(opener);
    expect(container.textContent).not.toContain(
      "Replace this private feed URL?",
    );
  });

  it("marks replacement busy, disables actions, and restores focus after completion", async () => {
    let resolveRotation: (() => void) | undefined;
    const onRotate = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveRotation = () => resolve(true);
        }),
    );
    await renderControls({ onRotate });
    const opener = findButton(container, "Replace URL");
    const updateStatus = Array.from(
      container.querySelectorAll<HTMLParagraphElement>('p[role="status"]'),
    ).at(-1);

    await act(async () => opener.click());
    const confirm = findButton(container, "Yes, replace URL");
    await act(async () => {
      confirm.click();
      await Promise.resolve();
    });

    expect(onRotate).toHaveBeenCalledTimes(1);
    expect(container.querySelector("section")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(findButton(container, "Replacing URL…").disabled).toBe(true);
    expect(findButton(container, "Keep current feed").disabled).toBe(true);
    expect(
      Array.from(
        container.querySelectorAll<HTMLParagraphElement>('p[role="status"]'),
      ).at(-1),
    ).toBe(updateStatus);
    expect(updateStatus?.textContent).toBe("Updating private feed…");

    await act(async () => {
      resolveRotation?.();
      await Promise.resolve();
    });

    expect(document.activeElement).toBe(opener);
    expect(container.textContent).not.toContain(
      "Replace this private feed URL?",
    );
  });

  it("explains revocation, invokes it, and restores focus on completion", async () => {
    const onRevoke = vi.fn().mockResolvedValue(true);
    await renderControls({ onRevoke });
    const opener = findButton(container, "Turn off feed");

    await act(async () => opener.click());

    const confirm = findButton(container, "Yes, turn off feed");
    expect(document.activeElement).toBe(confirm);
    expect(container.textContent).toContain(
      "downloaded, cached, or previously accessed copies cannot be recalled",
    );

    await act(async () => confirm.click());

    expect(onRevoke).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
  });

  it("keeps the refresh instruction visible for a failed account check", async () => {
    const refresh =
      "Your playlist account has changed. Refresh the page and try again.";
    const error = new ConvexError(refresh);
    error.message = "[CONVEX] Server Error";
    await renderControls({ onRevoke: vi.fn().mockRejectedValue(error) });
    await act(async () => findButton(container, "Turn off feed").click());
    await act(async () => findButton(container, "Yes, turn off feed").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      refresh,
    );
  });

  it("creates a new feed directly and reports failures accessibly", async () => {
    const onRotate = vi.fn().mockRejectedValue(new Error("network details"));
    await renderControls({ feedStatus: "revoked", onRotate });

    await act(async () =>
      findButton(container, "Create private feed URL").click(),
    );

    expect(onRotate).toHaveBeenCalledTimes(1);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(
      "The private feed URL could not be created. Try again.",
    );
    expect(alert?.textContent).not.toContain("network details");
  });
});
