#!/usr/bin/env node

import { createRequire } from "node:module";
import { chromium, expect } from "@playwright/test";

const { edgeMp3, edgeSpeechHeaders } = createRequire(import.meta.url)(
  "../test-utils/edge-tts-audio.ts",
);

const DEFAULT_BASE_URL = "http://localhost:3000";
const DEFAULT_ARTICLES = ["Sparidentex_hasta", "Éric_Bernard_(actor)"];
const STRESS_ARTICLE = "Sparidentex_hasta";
const FAKE_AUDIO_MS = 90;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Keep failure cases reproducible without depending on a changing live article.
const fixtureArticle = {
  wikiPageId: "1",
  revisionId: "123456789",
  language: "en",
  narrationVersion: 2,
  title: "Sparidentex hasta",
  lastEdited: "2026-07-10T12:00:00Z",
  summary: "The summary starts here.",
  sections: ["Habitat", "Description"].map((title, index) => ({
    wikiSectionIndex: String(index + 1),
    level: 2,
    title,
    content: `This is section ${index + 1}.`,
    narration: {
      mode: "verbatim",
      text: `${title}. This is section ${index + 1}.`,
      sourceFormat: "prose",
      adapted: false,
      usedRawFallback: false,
      sourceHash: `section-${index}`,
    },
  })),
};
const serveLocalFixture = async (route) => {
  const { operation } = route.request().postDataJSON();
  const data =
    operation === "article"
      ? fixtureArticle
      : operation === "metadata"
        ? {
            linkCounts: [],
            citations: [],
            sectionCitations: [],
            images: [],
            sectionIndexMap: [],
          }
        : [];
  await route.fulfill({ json: { data } });
};

const parseArgs = (argv) => {
  const args = {
    baseUrl: DEFAULT_BASE_URL,
    articles: [...DEFAULT_ARTICLES],
    scenarios: null,
    headed: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-url") {
      args.baseUrl = argv[++i] ?? args.baseUrl;
    } else if (arg === "--article") {
      args.articles = [argv[++i]].filter(Boolean);
    } else if (arg === "--scenario") {
      args.scenarios = (argv[++i] ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
    } else if (arg === "--fixture") {
      args.fixture = true;
    } else if (arg === "--headed") {
      args.headed = true;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
};

const printHelp = () => {
  console.log(`Usage: node scripts/play-all-stress.mjs [options]

Options:
  --base-url URL        Local app URL. Default: ${DEFAULT_BASE_URL}
  --article TITLE      Run DYK regression against one article title/slug.
  --fixture            Use three fixed tracks in local mode. Skip live DYK articles.
  --scenario LIST      Comma-separated scenario names to run.
  --headed             Show the browser window.

Scenarios:
  success-fast, success-slow, hung-prefetch, failed-prefetch, hung-active,
  rapid-toggle, route-timeout, mobile-viewport-warm, play-all-section-sync,
  pause-resume-sync, sustained-failure, dyk-regression
`);
};

const audio = Buffer.from(edgeMp3());
const metadataHeaders = edgeSpeechHeaders(audio.length);

const fakeAudioScript = ({ fakeAudioMs }) => {
  const state = new WeakMap();

  const getState = (audio) => {
    let current = state.get(audio);
    if (!current) {
      current = {
        currentTime: 0,
        duration: fakeAudioMs / 1000,
        playing: false,
        timer: null,
      };
      state.set(audio, current);
    }
    return current;
  };

  Object.defineProperty(HTMLMediaElement.prototype, "duration", {
    configurable: true,
    get() {
      return getState(this).duration;
    },
  });

  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
    configurable: true,
    get() {
      return getState(this).currentTime;
    },
    set(value) {
      getState(this).currentTime = Number(value) || 0;
    },
  });

  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get() {
      return !getState(this).playing;
    },
  });

  Object.defineProperty(HTMLMediaElement.prototype, "playbackRate", {
    configurable: true,
    get() {
      return getState(this).playbackRate ?? 1;
    },
    set(value) {
      getState(this).playbackRate = Number(value) || 1;
    },
  });

  HTMLMediaElement.prototype.play = function play() {
    const current = getState(this);
    if (current.timer) clearTimeout(current.timer);
    current.playing = true;
    this.dispatchEvent(new Event("loadedmetadata"));
    this.dispatchEvent(new Event("durationchange"));
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));

    current.timer = setTimeout(() => {
      current.currentTime = current.duration;
      current.playing = false;
      this.dispatchEvent(new Event("timeupdate"));
      this.dispatchEvent(new Event("ended"));
    }, fakeAudioMs);

    return Promise.resolve();
  };

  HTMLMediaElement.prototype.pause = function pause() {
    const current = getState(this);
    if (current.timer) clearTimeout(current.timer);
    current.timer = null;
    current.playing = false;
    this.dispatchEvent(new Event("pause"));
  };
};

const controls = (page) => page.locator("[data-article-listening-controls]");
const button = (page, name) => controls(page).getByRole("button", { name });
const playAll = (page) => button(page, /^(Play all|Play summary)/);
const retry = (page) => button(page, /^Retry /);
const stop = (page) => button(page, /^Stop (playing all sections|summary)$/);
const idle = (page, timeout = 25_000) =>
  expect(playAll(page)).toBeVisible({ timeout });

const savedSection = (page) =>
  page.evaluate((slug) => {
    const history = JSON.parse(
      localStorage.getItem("curio-garden-history") ?? "[]",
    );
    return history.find((entry) => entry.slug === slug)?.lastSectionKey;
  }, STRESS_ARTICLE);

const checkPlayer = async (page, status, section) => {
  await expect(
    page
      .getByRole("navigation", { name: "Article sections" })
      .getByText(status, { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Now playing" })
      .getByRole("slider", { name: /^Position in / }),
  ).toBeVisible();
  await expect.poll(() => savedSection(page)).toBe(section);
};

const stressRun = async (browser, args, options, exercise) => {
  const {
    article = STRESS_ARTICLE,
    fakeAudioMs = FAKE_AUDIO_MS,
    delayMs = 25,
    mobile,
    hang,
    fail,
    timeout,
    clock,
  } = options;
  const context = await browser.newContext({
    reducedMotion: "reduce",
    serviceWorkers: "block",
    ...(mobile
      ? {
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
        }
      : {}),
  });
  try {
    await context.addInitScript(fakeAudioScript, { fakeAudioMs });
    const page = await context.newPage();
    if (clock) await page.clock.install();
    const errors = [];
    const tracks = new Map();
    const calls = [];
    const hangs = [];
    const failures = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (msg) => {
      if (!["error", "warning"].includes(msg.type())) return;
      // Next preloads unused font subsets even on the three-track fixture.
      if (/\.woff2\S* was preloaded using link preload/.test(msg.text()))
        return;
      if (msg.text().includes("Clerk has been loaded with development keys"))
        return;
      if (
        (fail || timeout) &&
        /Failed to load resource.*50[04]/.test(msg.text()) &&
        /\/api\/(tts|article\/audio\/section)$/.test(msg.location().url)
      )
        return;
      errors.push(msg.text());
    });
    if (args.fixture) {
      await page.route("**/api/local-wikipedia", serveLocalFixture);
      await page.route("**/api/trending/brief", (route) =>
        route.fulfill({ json: { brief: null } }),
      );
      const {
        ARTICLE_CONTEXT_SCHEMA_VERSION,
        ARTICLE_CONTEXT_EXTRACTOR_VERSION,
      } = createRequire(import.meta.url)("../lib/article-context-types.ts");
      await page.route("**/api/article-context", (route) =>
        route.fulfill({
          json: {
            cacheStatus: "hit",
            context: {
              ...route.request().postDataJSON(),
              schemaVersion: ARTICLE_CONTEXT_SCHEMA_VERSION,
              extractorVersion: ARTICLE_CONTEXT_EXTRACTOR_VERSION,
              generatedAt: fixtureArticle.lastEdited,
              sourceHash: "fixture",
              blocks: [],
            },
          },
        }),
      );
    }

    // Local mode sends raw chunks. Deployed clients can only ask for a
    // canonical section. Neither route should reach a real speech service.
    await page.route(/\/api\/(tts|article\/audio\/section)$/, async (route) => {
      const request = route.request();
      const body = request.postDataJSON();
      const raw = request.url().endsWith("/api/tts");
      if (
        request.method() !== "POST" ||
        (raw
          ? !body.text ||
            body.provider !== "edge" ||
            body.voiceId !== metadataHeaders["X-Curio-TTS-Voice"] ||
            body.expectedTtsCacheKey !==
              metadataHeaders["X-Curio-TTS-Cache-Key"]
          : !body.sectionKey ||
            !body.slug ||
            !body.sourceHash ||
            "text" in body)
      ) {
        errors.push("Unexpected speech request");
        return route.abort();
      }
      // Retain only an opaque index, so duplicate requests are observable.
      const track = raw ? body.text : body.sectionKey;
      if (!tracks.has(track)) tracks.set(track, tracks.size);
      calls.push(tracks.get(track));
      const n = calls.length;
      if (n === hang) {
        hangs.push(n);
        // Leave the intercepted request pending until the client cancels it.
        return;
      }
      await sleep(typeof delayMs === "function" ? delayMs(n) : delayMs);
      if (n === timeout || fail?.(n)) {
        failures.push(n);
        return route.fulfill({
          status: n === timeout ? 504 : 500,
          json: { error: "Audio unavailable." },
        });
      }
      return route.fulfill({ headers: metadataHeaders, body: audio });
    });

    const url = new URL(
      `/article/${encodeURIComponent(article)}`,
      args.baseUrl,
    );
    url.searchParams.set("ttsStress", "1");
    await page.goto(url.href, {
      waitUntil: "domcontentloaded",
      timeout: 45_000,
    });
    await expect(playAll(page)).toBeVisible({ timeout: 45_000 });
    if (mobile) {
      await page
        .getByRole("heading", { name: "Sections", exact: true })
        .scrollIntoViewIfNeeded();
    }
    await page.waitForTimeout(mobile ? 1_000 : 500);
    expect(calls.length, "Speech before user intent").toBe(0);
    if (!mobile) {
      const label = await playAll(page).getAttribute("aria-label");
      const count = Number(label.match(/^Play all (\d+)/)?.[1] ?? 1);
      await playAll(page).press("Enter");
      await exercise({ page, calls, count });
      expect(calls.length).toBeGreaterThan(0);
    }
    if (hang) expect(hangs).toEqual([hang]);
    if (timeout) expect(failures).toContain(timeout);
    if (fail) expect(failures.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    return calls.length;
  } finally {
    await context.close();
  }
};

const complete = async ({ page, count, calls }) => {
  await idle(page, 60_000);
  expect(calls.length).toBeGreaterThanOrEqual(count);
  if (count > 1) expect(await savedSection(page)).toBe(`section-${count - 2}`);
};

const scenarios = {
  "success-fast": (browser, args) => stressRun(browser, args, {}, complete),

  "success-slow": (browser, args) =>
    stressRun(browser, args, { delayMs: 5_000 }, complete),

  "hung-prefetch": (browser, args) =>
    stressRun(browser, args, { hang: 2, clock: true }, async (run) => {
      const { page, calls } = run;
      await expect.poll(() => savedSection(page)).toBe("summary");
      // Join the in-flight lookahead instead of starting a duplicate request.
      // Advance simulated time beyond both default deadlines (65 s and 180 s).
      await page.clock.fastForward(10_000);
      await expect(stop(page)).toBeVisible();
      expect(calls.filter((track) => track === calls[1])).toHaveLength(1);
      await page.clock.fastForward(180_000);
      await complete(run);
      expect(calls.filter((track) => track === calls[1])).toHaveLength(2);
    }),

  "failed-prefetch": (browser, args) =>
    stressRun(browser, args, { fail: (n) => n === 2 }, async (run) => {
      await complete(run);
      expect(run.calls.filter((track) => track === run.calls[1])).toHaveLength(
        2,
      );
    }),

  "hung-active": async (browser, args) => {
    const stopped = await stressRun(
      browser,
      args,
      { hang: 1 },
      async ({ page }) => {
        await stop(page).press("Enter");
        await idle(page);
        expect(await savedSection(page)).toBeUndefined();
      },
    );
    const skipped = await stressRun(browser, args, { hang: 1 }, async (run) => {
      await button(run.page, "Skip section").press("Enter");
      await complete(run);
    });
    return stopped + skipped;
  },

  "rapid-toggle": (browser, args) =>
    stressRun(
      browser,
      args,
      { delayMs: (n) => (n === 1 ? 2_000 : 25) },
      async (run) => {
        await stop(run.page).press("Enter");
        await idle(run.page);
        await playAll(run.page).press("Enter");
        await complete(run);
      },
    ),

  "route-timeout": (browser, args) =>
    stressRun(browser, args, { timeout: 1 }, async (run) => {
      const { page } = run;
      await expect(button(page, "Retry Summary")).toBeFocused();
      await expect(
        page
          .locator('[aria-live="assertive"]')
          .filter({ hasText: "Play all paused at Summary." }),
      ).toContainText("Audio took too long");
      expect(await savedSection(page)).toBeUndefined();
      await page.keyboard.press("Enter");
      await complete(run);
    }),

  "sustained-failure": (browser, args) =>
    stressRun(
      browser,
      args,
      { fail: (n) => n > 1 },
      async ({ page, count }) => {
        expect(count).toBeGreaterThanOrEqual(3);
        for (let i = 1; i < count; i++) {
          await expect(retry(page)).toBeFocused();
          const section = (await retry(page).getAttribute("aria-label")).slice(
            "Retry ".length,
          );
          expect(await savedSection(page)).toBe("summary");
          await page.keyboard.press("Tab");
          await expect(button(page, `Skip ${section}`)).toBeFocused();
          await page.keyboard.press("Space");
          await expect(button(page, `Retry ${section}`)).toHaveCount(0);
        }
        await idle(page);
        await expect(playAll(page)).toBeFocused();
        expect(await savedSection(page)).toBe("summary");
      },
    ),

  "mobile-viewport-warm": (browser, args) =>
    stressRun(browser, args, { mobile: true }),

  "play-all-section-sync": (browser, args) =>
    stressRun(browser, args, { fakeAudioMs: 2_000 }, async ({ page }) => {
      await checkPlayer(page, "Playing", "summary");
      await button(page, "Skip section").press("Enter");
      await checkPlayer(page, "Playing", "section-0");
    }),

  "pause-resume-sync": (browser, args) =>
    stressRun(browser, args, { fakeAudioMs: 3_000 }, async ({ page }) => {
      await checkPlayer(page, "Playing", "summary");
      await button(page, "Pause playing all sections").press("Enter");
      await checkPlayer(page, "Paused", "summary");
      await button(page, "Resume playing all sections").press("Enter");
      await checkPlayer(page, "Playing", "summary");
    }),

  "dyk-regression": async (browser, args) => {
    let total = 0;
    for (const article of args.articles) {
      total += await stressRun(browser, args, { article }, async ({ page }) =>
        idle(page),
      );
    }
    return total;
  },
};

const run = async () => {
  const args = parseArgs(process.argv.slice(2));
  const names =
    args.scenarios ??
    Object.keys(scenarios).filter(
      (name) => !args.fixture || name !== "dyk-regression",
    );
  for (const name of names) {
    if (!Object.hasOwn(scenarios, name))
      throw new Error(`Unknown scenario: ${name}`);
    if (args.fixture && name === "dyk-regression")
      throw new Error("DYK requires live articles. Omit --fixture.");
  }
  const browser = await chromium.launch({ headless: !args.headed });
  let total = 0;
  try {
    for (const name of names) {
      const startedAt = Date.now();
      const count = await scenarios[name](browser, args);
      total += count;
      console.log(
        `[pass] ${name}: ${count} TTS calls in ${Date.now() - startedAt}ms`,
      );
    }
  } finally {
    await browser.close();
  }
  console.log(`[done] ${names.length} scenario(s), ${total} TTS calls`);
};

run().catch((error) => {
  console.error(`[fail] ${error instanceof Error ? error.stack : error}`);
  process.exitCode = 1;
});
