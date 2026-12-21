import { describe, it, expect } from "vitest";
import { createElement, Fragment, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  TableOfContents,
  formatDuration,
  formatDurationAccessible,
  estimateDuration,
  durationLabel,
  TTS_WORDS_PER_SECOND,
  type AudioPlaybackState,
} from "./TableOfContents";
import { ArticleListeningControls } from "./ArticleListeningControls";
import { DataContext, type DataContextValue } from "@/lib/data-context";
import type { ContextBlock } from "@/lib/article-context-types";
import { createTestSection } from "@/lib/test-section-narration";
import { ARTICLE_SECTION_NARRATION_VERSION } from "@/lib/section-narration";

const dataContextValue: DataContextValue = {
  search: async () => [],
  suggestTitles: async () => [],
  fetchArticle: async () => {
    throw new Error("not implemented in test");
  },
  getSectionLinkCounts: async () => [],
  getCitationCounts: async () => [],
  getSectionLinks: async () => [],
  getSectionCitations: async () => [],
  getArticleImages: async () => [],
  getRelatedArticles: async () => [],
};

const playback = (
  overrides: Partial<AudioPlaybackState> = {},
): AudioPlaybackState => ({
  status: "idle",
  sectionKey: null,
  sectionIdx: null,
  label: null,
  mode: "single",
  slowLoading: false,
  ...overrides,
});

const articleIdentity = {
  wikiPageId: "123",
  revisionId: "456",
  title: "Example article",
  language: "en",
  narrationVersion: ARTICLE_SECTION_NARRATION_VERSION,
};

const historySection = createTestSection({
  title: "History",
  level: 2,
  content:
    "The town expanded after the railway arrived. It later rebuilt the market square after a flood.",
});

const adaptedResultsSection = createTestSection({
  title: "Election results",
  level: 2,
  content: [
    "Year  Candidate  Vote",
    "2020  Rivera     51.2%",
    "2022  Patel      49.8%",
  ].join("\n"),
  narration: {
    mode: "structured",
    sourceFormat: "table",
    adapted: true,
    remainingSourceItems: 4,
    text: "Election results. Table. Columns: Year; Candidate; Vote. Row 1: Year: 2020; Candidate: Rivera; Vote: 51.2%. Row 2: Year: 2022; Candidate: Patel; Vote: 49.8%.",
  },
});

const contextBlock: ContextBlock = {
  id: "timeline-context",
  kind: "timeline",
  title: "A short chronology",
  caption: "The milestone happened in 1969.",
  longDescription: "The chronology contains one milestone in 1969.",
  section: { index: "__summary__", title: "Summary" },
  order: 0,
  sources: [
    {
      label: "Wikipedia revision",
      url: "https://en.wikipedia.org/w/index.php?oldid=123",
      revisionId: "123",
      accessedAt: "2026-07-13T00:00:00.000Z",
    },
  ],
  provenance: {
    articleUrl: "https://en.wikipedia.org/wiki/Example",
    articleRevisionUrl: "https://en.wikipedia.org/w/index.php?oldid=123",
    sourceHash: "context-source-hash",
    extractorVersion: "test",
    descriptionMethod: "deterministic",
  },
  timeline: {
    chronological: true,
    events: [
      {
        id: "milestone",
        label: "Milestone",
        start: {
          display: "1969",
          iso: "1969",
          sortKey: 1969,
          precision: "year",
        },
      },
    ],
  },
};

describe("formatDuration", () => {
  it("formats seconds only", () => {
    expect(formatDuration(45, false)).toBe("45s");
  });

  it("formats minutes and seconds", () => {
    expect(formatDuration(125, false)).toBe("2m 5s");
  });

  it("formats exact minutes without trailing seconds", () => {
    expect(formatDuration(120, false)).toBe("2m");
  });

  it("formats hours, minutes, and seconds", () => {
    expect(formatDuration(3661, false)).toBe("1h 1m 1s");
  });

  it("formats hours and minutes without trailing seconds", () => {
    expect(formatDuration(3660, false)).toBe("1h 1m");
  });

  it("formats exact hours", () => {
    expect(formatDuration(3600, false)).toBe("1h");
  });

  it("formats zero seconds", () => {
    expect(formatDuration(0, false)).toBe("0s");
  });

  it("prepends ~ for estimated durations", () => {
    expect(formatDuration(45, true)).toBe("~45s");
    expect(formatDuration(125, true)).toBe("~2m 5s");
    expect(formatDuration(3661, true)).toBe("~1h 1m 1s");
  });

  it("does not prepend ~ for exact durations", () => {
    expect(formatDuration(45, false)).toBe("45s");
    expect(formatDuration(125, false)).toBe("2m 5s");
  });

  it("handles large values (multi-hour)", () => {
    expect(formatDuration(7261, false)).toBe("2h 1m 1s");
  });

  it("handles hours with seconds but no minutes", () => {
    expect(formatDuration(3601, false)).toBe("1h 0m 1s");
  });
});

describe("formatDurationAccessible", () => {
  it("formats seconds only", () => {
    expect(formatDurationAccessible(45, false)).toBe("45 seconds");
  });

  it("formats minutes and seconds", () => {
    expect(formatDurationAccessible(125, false)).toBe("2 minutes 5 seconds");
  });

  it("formats exact minutes without trailing seconds", () => {
    expect(formatDurationAccessible(120, false)).toBe("2 minutes");
  });

  it("formats hours, minutes, and seconds", () => {
    expect(formatDurationAccessible(3661, false)).toBe(
      "1 hour 1 minute 1 second",
    );
  });

  it("formats zero seconds", () => {
    expect(formatDurationAccessible(0, false)).toBe("0 seconds");
  });

  it("prepends approximately for estimated durations", () => {
    expect(formatDurationAccessible(45, true)).toBe("approximately 45 seconds");
    expect(formatDurationAccessible(125, true)).toBe(
      "approximately 2 minutes 5 seconds",
    );
  });

  it("uses singular for 1 unit", () => {
    expect(formatDurationAccessible(3661, false)).toBe(
      "1 hour 1 minute 1 second",
    );
  });

  it("uses plural for multiple units", () => {
    expect(formatDurationAccessible(7322, false)).toBe(
      "2 hours 2 minutes 2 seconds",
    );
  });
});

describe("estimateDuration", () => {
  it("estimates duration based on word count and rate", () => {
    const tenWords = "one two three four five six seven eight nine ten";
    const expectedSeconds = Math.round(10 / TTS_WORDS_PER_SECOND / 1);
    expect(estimateDuration(tenWords, 1)).toBe(`~${expectedSeconds}s`);
  });

  it("accounts for playback rate", () => {
    const tenWords = "one two three four five six seven eight nine ten";
    const at1x = Math.round(10 / TTS_WORDS_PER_SECOND / 1);
    const at2x = Math.round(10 / TTS_WORDS_PER_SECOND / 2);
    expect(at2x).toBeLessThan(at1x);
    expect(estimateDuration(tenWords, 2)).toBe(`~${at2x}s`);
  });

  it("handles empty text", () => {
    expect(estimateDuration("", 1)).toBe("~0s");
  });

  it("ignores extra whitespace when counting words", () => {
    expect(estimateDuration("  one   two   three  ", 1)).toBe(
      estimateDuration("one two three", 1),
    );
  });
});

describe("durationLabel", () => {
  it("returns actual duration when available in durations map", () => {
    const durations = { summary: 90 };
    expect(durationLabel("summary", "some text", durations)).toBe("1m 30s");
  });

  it("adjusts actual duration by playback rate", () => {
    const durations = { summary: 120 };
    expect(durationLabel("summary", "some text", durations, 2)).toBe("1m");
  });

  it("falls back to estimated duration when key not in map", () => {
    const result = durationLabel("section-0", "one two three", {});
    expect(result).toMatch(/^~/);
  });

  it("falls back to estimated duration when durations is undefined", () => {
    const result = durationLabel("section-0", "one two three", undefined);
    expect(result).toMatch(/^~/);
  });

  it("uses rate=1 when rate is not provided", () => {
    const durations = { summary: 60 };
    expect(durationLabel("summary", "text", durations)).toBe("1m");
  });

  it("stretches actual duration with rate < 1", () => {
    const durations = { summary: 60 };
    expect(durationLabel("summary", "text", durations, 0.5)).toBe("2m");
  });

  it("returns estimate for empty durations map with rate > 1", () => {
    const result = durationLabel("section-0", "one two three four five", {}, 2);
    expect(result).toMatch(/^~/);
  });
});

type ArticleAudioProps = ComponentProps<typeof TableOfContents> &
  ComponentProps<typeof ArticleListeningControls>;

/** The listening bar and the section list, as ArticleView composes them. */
const ArticleAudio = (props: ArticleAudioProps) =>
  createElement(
    Fragment,
    null,
    createElement(ArticleListeningControls, props),
    createElement(TableOfContents, props),
  );

describe("TableOfContents narration", () => {
  it("keeps structured sections playable and discloses their adaptation", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection, adaptedResultsSection],
          playback: playback(),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    expect(markup).toContain(">Play all<");
    expect(markup).toMatch(
      /aria-label="Play all 3 audio items including summary, approximately [^"]+"/,
    );
    expect(markup).toContain("data-play-all-duration");
    expect(markup).not.toContain("opacity-80");
    expect(markup).toContain(">Sections<");
    expect(markup).not.toContain("Explore this article");
    expect(markup).toContain("Adapted for audio");
    expect(markup).toContain("How Election results was adapted for audio");
    expect(markup).toContain("View complete source data");
    expect(markup).toContain("oldid=456");
    expect(markup).toContain("4 items remain");
    expect(markup).toContain("Listen to Election results");
    expect(markup).not.toContain("Not suited for audio");
  });

  it("shows a Listen control for playable sections", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection],
          playback: playback(),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    expect(markup).toContain("Listen to History");
    expect(markup).toContain(">Listen<");
  });

  it("labels empty parents as transitions and empty leaves as having no source text", () => {
    const parent = createTestSection({
      title: "Career",
      content: "",
      narration: {
        mode: "transition",
        sourceFormat: "heading",
        text: "Next section: Career.",
      },
    });
    const leaf = createTestSection({
      title: "Unwritten appendix",
      content: "",
    });
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary.",
          sections: [adaptedResultsSection, parent, leaf],
          playback: playback(),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    expect(markup).toContain("Chapter transition");
    expect(markup).toMatch(
      /<span id="toc-listen-section-1" tabindex="-1"[^>]*>Career<\/span>/,
    );
    expect(markup).toContain("No source text");
    expect(markup).toContain(
      "Wikipedia has no text under this heading, so there is nothing to narrate.",
    );
    expect(markup).not.toContain("About no source text");
    expect(markup).not.toContain("Listen to Career");
    expect(markup).not.toContain("Listen to Unwritten appendix");
    expect(markup).toContain(
      "Tables and lists are adapted from Wikipedia’s source structure for audio.",
    );
    expect(markup).toContain("Headings without source text remain visible.");
  });

  it("makes Play All a stop control while the next section is loading", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection],
          playback: playback({
            status: "loading",
            sectionKey: "section-0",
            sectionIdx: 0,
            label: "History",
            mode: "play_all",
          }),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          onSkipSection: () => {},
          onDownloadAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    const stopButton = markup.match(
      /<button[^>]*aria-label="Stop playing all sections"[^>]*>.*?<\/button>/,
    )?.[0];
    expect(stopButton).toContain(">Stop<");
    expect(stopButton).not.toContain("aria-live");
    expect(markup.match(/>Stop</g)).toHaveLength(1);
  });

  it("allows skipping a section while Play All is loading", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection],
          playback: playback({
            status: "loading",
            sectionKey: "section-0",
            sectionIdx: 0,
            label: "History",
            mode: "play_all",
          }),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          onSkipSection: () => {},
          onDownloadAll: () => {},
          playbackRate: 1,
        }),
      ),
    );
    const skipButton = markup.match(
      /<button[^>]*aria-label="Skip section"[^>]*>/,
    )?.[0];

    expect(skipButton).toBeDefined();
    expect(skipButton).not.toContain("disabled");
  });

  it("keeps download disabled while audio generation is active", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection],
          playback: playback({
            status: "loading",
            sectionKey: "section-0",
            sectionIdx: 0,
            label: "History",
            mode: "play_all",
          }),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          onSkipSection: () => {},
          onDownloadAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    const downloadButton = markup.match(
      /<button[^>]*aria-label="Download all audio as one file"[^>]*>/,
    )?.[0];

    expect(downloadButton).toBeDefined();
    expect(downloadButton).toContain('aria-disabled="true"');
  });

  it("keeps visual context out of Play All while retaining its direct anchor", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "A short summary.",
          sections: [],
          contextBlocks: [contextBlock],
          sectionDurations: {
            summary: 10,
            "context-summary-timeline-context-context-source": 3_600,
          },
          playback: playback(),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          onDownloadAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    expect(markup).toMatch(/aria-label="Play summary, [^"]+"/);
    expect(markup).not.toContain("Play all");
    expect(markup).not.toContain("(2)");
    expect(markup).toContain('aria-hidden="true">10s</span>');
    expect(markup).not.toContain("1h");
    expect(markup).toContain('aria-label="Download summary as audio file"');
    expect(markup).not.toContain(
      'aria-label="Download all audio as one file"',
    );
    expect(markup).toContain(
      'aria-label="1 visual: jump to timeline: A short chronology"',
    );
    expect(markup).not.toContain("context note");
    expect(markup).not.toContain("Generating accessible context");
  });

  it("binds duplicate section titles by their non-contiguous MediaWiki indices", () => {
    const firstHistory = createTestSection({
      wikiSectionIndex: "1",
      title: "History",
      content: "The first history section.",
    });
    const laterHistory = createTestSection({
      wikiSectionIndex: "7",
      title: "History",
      content: "The later history section.",
    });
    const firstVisual: ContextBlock = {
      ...contextBlock,
      id: "first-history-visual",
      title: "First history visual",
      section: { index: "1", title: "History" },
    };
    const laterVisual: ContextBlock = {
      ...contextBlock,
      id: "later-history-visual",
      title: "Later history visual",
      section: { index: "7", title: "History" },
    };
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "A short summary.",
          sections: [firstHistory, laterHistory],
          contextBlocks: [firstVisual, laterVisual],
          playback: playback(),
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    expect(markup).toContain(
      'aria-label="1 visual: jump to timeline: First history visual"',
    );
    expect(markup).toContain(
      'aria-label="1 visual: jump to timeline: Later history visual"',
    );
    expect(markup).not.toContain("2 visuals: jump to");
  });

  it("shows the active Play All section with the same playing state as an individual section", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection],
          playback: {
            status: "playing",
            sectionKey: "section-0",
            sectionIdx: 0,
            label: "History",
            mode: "play_all",
            slowLoading: false,
          },
          audioProgress: { currentTime: 4, duration: 12 },
          onSeek: () => {},
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          onTogglePlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    const stopButton = markup.match(
      /<button[^>]*aria-label="Stop playing all sections"[^>]*>/,
    )?.[0];

    expect(markup).toContain("Pause");
    expect(markup).toContain(">Stop<");
    expect(stopButton).toContain('type="button"');
    expect(markup).toContain(">Playing<");
    expect(markup).toContain("audio-progress-range");
  });

  it("keeps the active section progress visible while Play All is paused", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection],
          playback: {
            status: "paused",
            sectionKey: "section-0",
            sectionIdx: 0,
            label: "History",
            mode: "play_all",
            slowLoading: false,
          },
          audioProgress: { currentTime: 4, duration: 12 },
          onSeek: () => {},
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          onTogglePlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    const stopButton = markup.match(
      /<button[^>]*aria-label="Stop playing all sections"[^>]*>/,
    )?.[0];

    expect(markup).toContain("Resume");
    expect(markup).toContain(">Stop<");
    expect(stopButton).toContain('type="button"');
    expect(markup).toContain(">Paused<");
    expect(markup).toContain("audio-progress-range");
  });

  it("renders the slow-loading nudge for Play All generation", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [historySection],
          playback: {
            status: "loading",
            sectionKey: "section-0",
            sectionIdx: 0,
            label: "History",
            mode: "play_all",
            slowLoading: true,
          },
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain(
      "Still generating audio. This is taking a little longer than usual.",
    );
    expect(markup).not.toContain("OpenAI is taking");
  });

  it("renders the high-demand fallback voice notice as polite status text", () => {
    const markup = renderToStaticMarkup(
      createElement(
        DataContext.Provider,
        { value: dataContextValue },
        createElement(ArticleAudio, {
          identity: articleIdentity,
          summaryText: "Lead summary with enough text to estimate a duration.",
          sections: [],
          playback: playback(),
          fallbackVoiceNotice:
            "High demand is using Curio Garden’s fallback voice for this article. Audio will keep playing.",
          onListenSection: () => {},
          onListenSummary: () => {},
          onPlayAll: () => {},
          onStopPlayAll: () => {},
          playbackRate: 1,
        }),
      ),
    );

    expect(markup).toContain('role="status"');
    expect(markup).toContain('aria-live="polite"');
    expect(markup).toContain(
      "High demand is using Curio Garden’s fallback voice for this article. Audio will keep playing.",
    );
  });
});
