// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardPlaylistCard } from "./DashboardHubPresentation";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("Dashboard playlist retry", () => {
  let root: Root;
  let container: HTMLDivElement;
  const retry = vi.fn(async () => {});
  const noop = async () => {};
  const render = (
    status: ComponentProps<
      typeof DashboardPlaylistCard
    >["entries"][number]["status"],
  ) => {
    act(() => {
      root.render(
        <DashboardPlaylistCard
          entries={[
            {
              _id: "first",
              slug: "bree",
              title: "Bree",
              position: 0,
              publishedAt: 1,
              status: "failed",
            },
            {
              _id: "second",
              slug: "shire",
              title: "The Shire",
              position: 1,
              publishedAt: 2,
              status,
            },
          ]}
          isAvailable
          isLoaded
          isFeedUpdating={false}
          feedStatus="not_created"
          feedUrl={null}
          moveDown={noop}
          moveUp={noop}
          remove={noop}
          retry={retry}
          rotateFeed={async () => true}
          revokeFeed={async () => true}
        />,
      );
    });
  };

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    retry.mockClear();
    render("failed");
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const retrySecond = () => {
    const button = [...container.querySelectorAll("button")].filter(
      (item) => item.textContent === "Retry",
    )[1];
    button.focus();
    act(() => button.click());
    expect(retry).toHaveBeenCalledWith("second", "The Shire");
    return button;
  };

  it.each(["queued", "running", "ready"] as const)(
    "returns focus to the same episode title when Retry disappears on %s",
    (status) => {
      const button = retrySecond();
      render("failed");
      expect(document.activeElement).toBe(button);
      render(status);
      expect(document.activeElement).toBe(
        container.querySelector('a[href="/article/shire"]'),
      );
    },
  );

  it("leaves focus alone when the reader has moved on", () => {
    retrySecond();
    const first = container.querySelector<HTMLAnchorElement>(
      'a[href="/article/bree"]',
    )!;
    first.focus();
    render("queued");
    expect(document.activeElement).toBe(first);
  });

  it.each([false, true])(
    "does not reclaim focus after a blur to the page (activated=%s)",
    (activated) => {
      const button = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Retry generation for The Shire"]',
      )!;
      button.focus();
      if (activated) act(() => button.click());
      button.blur();
      expect(document.activeElement).toBe(document.body);
      render("queued");
      expect(document.activeElement).toBe(document.body);
    },
  );
});
