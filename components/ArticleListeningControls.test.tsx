// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createIdleAudioPlayback } from "@/lib/article-audio-playback";
import { ARTICLE_SECTION_NARRATION_VERSION } from "@/lib/section-narration";
import { createTestSection } from "@/lib/test-section-narration";
import { ArticleAudioExportFallbackProvider } from "./ArticleAudioExportProvider";
import { ArticleListeningControls } from "./ArticleListeningControls";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Props = ComponentProps<typeof ArticleListeningControls>;

const playing: Props["playback"] = {
  status: "playing",
  mode: "play_all",
  sectionKey: "section-0",
  sectionIdx: 0,
  label: "History",
  slowLoading: false,
};

describe("Article listening controls keyboard focus", () => {
  let container: HTMLDivElement;
  let root: Root;
  let props: Props;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    props = {
      playAllButtonRef: { current: null },
      identity: {
        title: "Bree",
        revisionId: "1",
        narrationVersion: ARTICLE_SECTION_NARRATION_VERSION,
      },
      summaryText: "Bree is a village.",
      sections: [
        createTestSection({
          title: "History",
          content: "The village has long been home to both hobbits and men.",
        }),
      ],
      playback: playing,
      onPlayAll: vi.fn(),
      onStopPlayAll: vi.fn(),
      onSkipSection: vi.fn(),
      onDownloadAll: vi.fn(),
    };
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const render = (overrides: Partial<Props> = {}) =>
    act(() => {
      root.render(
        <ArticleAudioExportFallbackProvider>
          <button>Elsewhere</button>
          <ArticleListeningControls {...props} {...overrides} />
        </ArticleAudioExportFallbackProvider>,
      );
    });

  const control = (label: string) =>
    container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

  it.each(["Skip section", "Stop playing all sections"])(
    "announces the updated Play all label when %s ends playback",
    (label) => {
      render();
      const primary = props.playAllButtonRef!.current!;
      const labels: (string | null)[] = [];
      primary.addEventListener("focus", () =>
        labels.push(primary.getAttribute("aria-label")),
      );
      const action = control(label);
      action.focus();
      act(() => action.click());
      render({ playback: createIdleAudioPlayback() });
      expect(document.activeElement).toBe(primary);
      expect(labels).toEqual([expect.stringMatching(/^Play all 2 audio items/)]);
    },
  );

  it("focuses the newly named primary only after leaving a failed section", () => {
    render({
      playback: {
        ...playing,
        status: "error",
        sectionKey: "summary",
        sectionIdx: null,
        label: "Summary",
      },
    });
    const primary = control("Retry Summary");
    const labels: (string | null)[] = [];
    primary.addEventListener("focus", () =>
      labels.push(primary.getAttribute("aria-label")),
    );
    const skip = control("Skip Summary");
    skip.focus();
    act(() => skip.click());
    render({ playback: { ...playing, status: "loading" } });
    expect(document.activeElement).toBe(primary);
    expect(labels).toEqual(["Stop playing all sections"]);
  });

  it("leaves Skip focused through ordinary section changes", () => {
    render({
      playback: {
        ...playing,
        sectionKey: "summary",
        sectionIdx: null,
        label: "Summary",
      },
    });
    const skip = control("Skip section");
    skip.focus();
    act(() => skip.click());
    render();
    expect(document.activeElement).toBe(skip);
  });

  it("focuses Retry when skipping directly into another failed section", () => {
    render({
      playback: {
        ...playing,
        status: "error",
        sectionKey: "summary",
        sectionIdx: null,
        label: "Summary",
      },
    });
    const skip = control("Skip Summary");
    skip.focus();
    act(() => skip.click());
    render({ playback: { ...playing, status: "error" } });
    expect(document.activeElement).toBe(control("Retry History"));
  });

  it("hands focus from the pending download to its ready link", () => {
    render({ downloading: true, downloadStatus: "queued" });
    const pending = control("Queued article download");
    pending.focus();
    render({ downloading: true, downloadStatus: "running" });
    expect(document.activeElement).toBe(pending);
    render({ downloadHref: "/bree.mp3", downloadStatus: "ready" });
    expect(document.activeElement).toBe(container.querySelector("a[download]"));
  });

  it("leaves focus alone if the reader has already left the pending download", () => {
    render({ downloading: true, downloadStatus: "queued" });
    control("Queued article download").focus();
    const outside = container.querySelector("button")!;
    outside.focus();
    render({ downloadHref: "/bree.mp3", downloadStatus: "ready" });
    expect(document.activeElement).toBe(outside);
  });
});
