# Curio Garden

![Next.js](https://img.shields.io/badge/Next.js-16.2.7-black?logo=next.js)
![React](https://img.shields.io/badge/React-19.2.7-61DAFB?logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-7.0-3178C6?logo=typescript&logoColor=white)
![Convex](https://img.shields.io/badge/Convex-1.40-F3694C?logo=convex&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?logo=tailwindcss&logoColor=white)
![WCAG 2.2 AA target](https://img.shields.io/badge/WCAG_2.2-AA_target-green?logo=accessibility&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow)

Your Wikipedia listening library and personal podcast queue — an accessibility-first web app that turns Wikipedia articles into structured, navigable audio you can listen to right in your browser or follow in your podcast app.

## Features

**Audio playback** — Listen to any Wikipedia article section by section. Play a single section, or hit Play All for the full lean-back experience with automatic progression. Audio continues while you search or browse other articles. Now Playing shows which section you are on (for example, “Section 4 of 23”) and, during Play All, about how long is left. Previous section and Next section work for single sections and Play All, including from lock-screen, headphone, and car controls. Use “Jump to section” in Now Playing to return to the passage you are hearing. Open “Keyboard shortcuts” in the player to see or disable the playback keys. Turtle (slower) and rabbit (faster) buttons adjust speed in 0.1× steps from 0.5× to 4×, the range where browsers keep audio, and your preference is saved between sessions. Resume from where you left off when you return to an article. Download full articles as MP3 for offline listening.

**Audio** — Public and signed-out article listening uses Microsoft Edge TTS, while signed-in article listening and personal playlists use OpenAI `gpt-4o-mini-tts` with Edge fallback. The daily Trending podcast is a pinned public exception: Mini/Marin narration must succeed or the job retries without publishing. Generated synthetic speech is cached in Convex by provider, model, voice, prompt version, and normalization version so narration changes can regenerate cleanly without breaking existing audio.

**Podcasts** — Curio Garden publishes multiple RSS podcast feeds. The featured-article feed turns Wikipedia's featured article into a full listening session, the trending-brief feed turns the daily AI-generated trend briefing into a podcast episode with episode-specific collage artwork, and signed-in users get a private-by-token personal playlist feed that mirrors their dashboard queue.

**Discovery** — Search Wikipedia, browse today's Featured Article (with thumbnail), or tap "Surprise me" for a random article. A cron-cached "Today on Wikipedia" section gathers the full Did You Know list, editor-curated In the News items, an accessible Picture of the Day with cached spoken description audio, three On This Day highlights, and a compact Trending teaser. The dedicated On This Day page expands the daily edition into accessible timelines for highlights, events, births, deaths, and holidays. The dedicated Trending page keeps the full pageview-driven list and daily audio brief. NSFW category filtering keeps random and trending results safe. After finishing an article, related articles are surfaced as "Listen next" suggestions.

**Trending briefing** — The Trending page can generate a daily AI-written audio briefing that summarizes why those articles are spiking and links out to recent news sources. GPT-6 Luna with high reasoning performs bounded high-context research for each of ten topics, then writes a 300–420-word sourced script with explicit uncertainty. The brief is generated once per trending date, narrated with OpenAI Mini/Marin, and cached in Convex with model and prompt-version provenance.

**Accessible article context** — Articles can add revision-matched maps, timelines, charts, and diagrams when Wikipedia's structured source supports them. Every visual has a useful text equivalent, descriptive caption, keyboard-operable controls, and downloadable source data where appropriate. Visual context stays out of article narration and the Play All queue.

**Article images** — Wikipedia thumbnails are displayed in article views with responsive layouts that adapt to portrait and landscape orientations. Images are prefetched for faster display. A Gallery section below the table of contents shows all images from the article with their captions in a card grid, with a keyboard-navigable lightbox for full-size viewing.

**Accounts and dashboard** — Clerk sign-in unlocks a dashboard with a synced library, a personal playlist queue, copyable RSS feed URLs, and queue management controls for moving, removing, and retrying generated episodes. Guests can still explore freely and keep a device-local library without creating an account.

**Your library** — Recently opened articles appear on the home page, with an "In progress" marker after an audio section has been selected. Save articles to your Library with one tap and find them on the Library page. Guests keep bookmarks on the current device, while signed-in readers get a synced Library across sessions.

**Personal playlist** — Add an article to your playlist while browsing to queue a full-article MP3 for background generation. Playlist is intentionally separate from Library: Library is for keeping things around, Playlist is for sequencing what should play next in your personal podcast feed.

**Accessibility** — Built from the ground up toward WCAG 2.2 AA: skip links, semantic landmarks, visible focus outlines, screen reader support with ARIA labels and live regions, full keyboard navigation, high-contrast text in light and dark modes, and color-independent status indicators.

**Installable** — Progressive Web App support with a manifest and service worker. Install Curio Garden to your home screen on any device for an app-like experience with faster repeat loads.

## Tech Stack

- **Framework:** Next.js (App Router) with TypeScript
- **Backend/Data:** Convex (queries, mutations, actions, file storage) — optional, runs without it in local mode
- **Auth:** Clerk for sign-in and account sessions, bridged into Convex auth for viewer-scoped data
- **TTS:** Edge TTS for general public audio; authenticated OpenAI `gpt-4o-mini-tts` with Edge fallback; strict Mini/Marin for the daily Trending podcast; Convex-backed variant caching
- **AI:** Direct OpenAI Responses API for daily trend brief generation, web search, and optional context-description enhancement
- **Rich context:** MapLibre GL and Apache ECharts as progressive visual enhancements over semantic HTML views
- **Styling:** Tailwind CSS 4 + CSS custom properties
- **Fonts:** Fraunces (display), Atkinson Hyperlegible Next (body), Atkinson Hyperlegible Mono (timestamps and code)
- **Testing:** Vitest unit/integration tests plus Playwright Chromium journeys and axe accessibility scans

## Product Tour

| Home and daily discovery                                                                                         | Article listening                                                                                                          | Wikimedia gallery                                                                                      |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| ![Search-first home with recently opened articles, daily Wikipedia picks, and a listening sample](screenshot-home.png) | ![Ada Lovelace with Play all beneath the title, a short summary beside her portrait, and the first section’s Listen button](screenshot-article.png) | ![Stonehenge Wikimedia gallery showing licensed image cards and captions](gallery-full-screenshot.png) |

The live product stays focused on listening. The [/about](https://curiogarden.org/about) page gives technical reviewers a shorter account of the motivation, architecture, provenance model, and major engineering tradeoffs.

## Architecture at a Glance

1. Wikipedia Action and REST APIs provide revisioned article text, section structure, citations, daily discovery data, and per-file media metadata.
2. The app builds revision-matched narration tracks from prose, lists, and tables while preserving revision links, contributor history, and Wikimedia media licensing.
3. Convex caches articles, parsed page data, generated audio variants, account libraries, personal queues, and podcast publication state. Local mode swaps this layer for browser storage and direct Wikipedia requests.
4. Edge TTS narrates general public and signed-out audio. Signed-in article listening and personal playlists use OpenAI speech with Edge fallback. The Trending podcast uses strict Mini/Marin narration and fails cleanly instead of publishing an Edge fallback; the next cron can reuse already-researched prose. Section audio is cached by provider, model, voice, prompt, and normalization version.
5. The same article/audio model powers accessible browser playback, downloads, public featured-article podcasts, AI-labeled trending briefings, and private playlist feeds.

This design deliberately keeps the app useful without an account, distinguishes Wikipedia text from Curio Garden-generated material, and makes source revision and media provenance part of the data model rather than footer-only copy.

## Audio Architecture

Text is normalized before synthesis — stripping citation markers and expanding abbreviations (St. → Saint, Dr. → Doctor, etc.) for cleaner pronunciation.

**Edge TTS** is the default public provider for `/api/tts`, using Microsoft neural voices through the Python [`edge-tts`](https://pypi.org/project/edge-tts/) package. The default voice is `en-US-AriaNeural`. Newly generated Featured, Picture of the Day, homepage-warmed audio, signed-out playback, and local mode request Edge explicitly. Historical Trending episodes already narrated with Edge remain unchanged.

**OpenAI TTS** is available to authenticated readers and trusted background work. It uses direct `POST https://api.openai.com/v1/audio/speech`, model `gpt-4o-mini-tts`, voice `marin`, and prompt version `curio-warm-narrator-v1`. Interactive playback falls back per request and announces the voice change; assembled article exports and Personal Playlist episodes restart the whole pass with Edge so a single MP3 never mixes voices. Trending is the strict public exception: a signed background request bypasses the interactive quota, uses the full upstream timeout, and forbids Edge fallback so the second daily cron can retry cleanly.

Generated audio is cached per-section in Convex file storage by `tts:${provider}:${model}:${voice}:${promptVersion}:${TTS_NORM_VERSION}`. Changing normalization or narration prompt versions changes the cache key and regenerates audio on demand. Cache rows from before the signed cache contract are quarantined and rebuilt rather than trusted.

Featured podcast episodes use Edge, while authenticated Personal Playlist episodes use OpenAI first and fall back as a whole to Edge. Both reuse the same provider-qualified section cache where possible, then run through the shared full-article assembly pipeline used by Download All before storing a podcast-ready MP3. Trending brief episodes use Luna plus per-topic web research, carry `briefPromptVersion` provenance, are narrated strictly with Mini/Marin, and are tagged with embedded collage artwork before storage. Picture of the Day descriptions are generated once per featured-feed date with Edge and cached in Convex storage so the first listener gets ready audio. Vercel cron routes can generate the public feeds on a schedule.

> **Note:** ElevenLabs integration was previously available but has been removed. It may return in a future update.

## Quick Start (Local Mode)

Try Curio Garden with zero setup for browsing and discovery — no accounts or backend required:

```bash
npm ci
npm run local
```

Open [http://localhost:3000](http://localhost:3000). You can browse, search, and navigate articles immediately. History, bookmarks, playback speed, and theme are persisted in localStorage.

Local mode skips Clerk and Convex entirely, so account-only features such as the synced dashboard, personal playlist, and personal RSS feed are intentionally unavailable there.

Local audio uses Edge TTS and needs the one-time Python setup described in [Local Audio Setup](#local-audio-setup). `OPENAI_API_KEY` is only needed for authenticated OpenAI speech and OpenAI-generated features.

## Full Setup (with Convex)

For article caching, synced accounts, personal playlist feeds, and audio caching:

### Prerequisites

- Node.js 24 (the current LTS line; `nvm use` reads the repository's `.nvmrc`)
- A [Convex](https://convex.dev) account

### 1. Install dependencies

```bash
npm ci
```

### 2. Set up Convex

Run the Convex dev server to create a deployment and generate types:

```bash
npx convex dev
```

This will prompt you to create a new project. Once set up, it writes `NEXT_PUBLIC_CONVEX_URL` to your `.env.local`.

### 3. Connect Clerk to Next.js and Convex

Clerk can boot in keyless mode for a quick local smoke test, so you do not need keys before the first run. After the app opens:

1. Sign up from the header.
2. If Clerk shows a `Configure your application` callout, click it to claim the generated instance.
3. In the Clerk dashboard, open `Convex integration setup` and enable it.
4. If your dashboard shows the older auth flow instead, open `JWT templates`, create a `Convex` template, and use that issuer value instead.
5. Copy the Clerk `Frontend API URL`. Convex uses that value as `CLERK_JWT_ISSUER_DOMAIN`.
6. In `API keys`, copy the publishable key and secret key into `.env.local` and your Vercel project.

This auth bridge powers all signed-in viewer features: the synced Library, the Dashboard, and the per-user Personal Playlist RSS feed.

In the Convex dashboard for your deployment:

1. Open the current deployment.
2. Add `CLERK_JWT_ISSUER_DOMAIN` with the Clerk Frontend API URL.
3. Run `npx convex dev` again so `convex/auth.config.ts` is pushed with the updated issuer.

For production, repeat the same setup with your production Clerk environment and production Convex deployment, then run:

```bash
npx convex deploy
```

For isolated Vercel Previews, generate a **Preview Deploy Key** from the
`seth-wilson/world-garden` Convex project settings and set it as a Preview-only
`CONVEX_DEPLOY_KEY` in Vercel. Its value must start with the exact prefix
`preview:seth-wilson:world-garden|`. The build checks that scope before invoking
the Convex CLI, then uses a non-mutating Convex dry run to authenticate the key
against the project. Development, production, and cross-project keys fail
closed before a Preview deployment can be claimed or updated.

Before creating the first isolated Preview, set `CLERK_JWT_ISSUER_DOMAIN` in
the Convex project's **Preview environment-variable defaults** to the Frontend
API URL for the same Clerk Preview instance configured in Vercel. Convex copies
Preview defaults only when it creates a deployment, so update an existing
Preview directly or recreate it after changing those defaults.

### 4. Configure account deletion reconciliation

Account deletion is deliberately coordinated across Convex and Clerk. The app
first tombstones the account and durably schedules cleanup of account-owned
Convex data, then asks Clerk to delete the identity. A
`202 {"status":"pending"}` response means the durable request exists and the
scheduled retry will continue the Clerk step; it is not a rollback or a failed
confirmation.

Cleanup failures leave the account tombstoned and the technical deletion record
retained while safe hourly retries continue. The record is not eligible for its
final grace-period purge until account-owned cleanup and Clerk deletion both
succeed. After that completion it enters a 24-hour grace period; if the final
safety sweep finds account-linked data, cleanup and the grace period restart.

For every deployed Clerk environment that supports account deletion:

1. In the Clerk dashboard, create a webhook endpoint at
   `https://your-app.example/api/webhooks/clerk`.
2. Subscribe the endpoint to `user.deleted`.
3. Copy its signing secret to `CLERK_WEBHOOK_SIGNING_SECRET` in the matching
   Vercel environment. Preview and Production endpoints have separate secrets.
4. Set `TTS_QUOTA_BYPASS_SECRET` to the same random value in Vercel and the
   matching Convex deployment. Account-deletion retry and reconciliation calls
   use short-lived, domain-separated HMAC attestations derived from this shared
   root secret.
5. Set `CRON_SECRET` in Vercel so the hourly `/api/account/delete/cron` retry
   route can authenticate Vercel Cron.

Vercel supplies one project-wide `CRON_SECRET` authorization header to its
configured cron routes rather than a different credential per job. The account
deletion retry route can only advance bounded requests that are already durable;
it cannot nominate an account for deletion, and every Convex transition it makes
also requires a domain-separated HMAC attestation.

The verified webhook also covers a user deleted directly in Clerk. Convex derives
the account's internal token identifier from its configured
`CLERK_JWT_ISSUER_DOMAIN` and the verified Clerk user ID, creates a deletion
tombstone, and runs the same cleanup and grace-period purge. If the issuer is
missing, reconciliation fails retryably instead of acknowledging incomplete
cleanup.

### 5. Run the development server

```bash
npm run dev
```

This starts both the Next.js frontend and the Convex backend in parallel.

- Frontend: [http://localhost:3000](http://localhost:3000)
- Convex dashboard: [https://dashboard.convex.dev](https://dashboard.convex.dev)

## Local Audio Setup

Edge speech uses Microsoft neural voices via the Python [`edge-tts`](https://pypi.org/project/edge-tts/) package. On Vercel, this runs as a serverless function automatically behind `/api/tts/edge`.

Use Python 3.12 to match CI and Vercel. For `npm run local`, run the following command once to create or update the project’s ignored `.edge-tts-venv/` environment. The subprocess and the standalone server both check the installed release against [requirements.txt](requirements.txt).

```bash
bash scripts/ensure-edge-tts.sh -c "from _python.tts import EDGE_TTS_VERSION; print(EDGE_TTS_VERSION)"
```

`npm run dev:python` prepares that environment automatically. For an external interpreter set with `EDGE_TTS_PYTHON_PATH`, install the same requirements manually with `"$EDGE_TTS_PYTHON_PATH" -m pip install -r requirements.txt`. The setup script leaves external environments alone.

If you want to run the standalone Python TTS server (useful for testing the Vercel function locally):

```bash
npm run dev:python
```

This starts Next.js, Convex, and a dedicated Python TTS server in parallel. Edge speech requests at `/api/tts/edge` are rewritten to the Python server on port 3001.

### Customizing the Python path

If your Python environment is somewhere other than `.edge-tts-venv/`, set the `EDGE_TTS_PYTHON_PATH` environment variable:

```bash
EDGE_TTS_PYTHON_PATH=/path/to/your/python3 npm run local
```

## Environment Variables

| Variable                                       | Required                | Description                                                                                                                                                                                                     |
| ---------------------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_SITE_URL`                         | Production              | Site URL for metadata, OpenGraph images, sitemap, and robots.txt (e.g. `https://curiogarden.org`)                                                                                                               |
| `NEXT_PUBLIC_CONVEX_URL`                       | Convex mode             | Convex deployment URL (auto-generated by `npx convex dev`)                                                                                                                                                      |
| `CONVEX_DEPLOYMENT`                            | Convex mode             | Convex deployment identifier                                                                                                                                                                                    |
| `CONVEX_DEPLOY_KEY`                            | Vercel builds           | Use a production key for Production and a Preview-only key beginning <code>preview:seth-wilson:world-garden&#124;</code> for this project's Previews; other key types and scopes fail closed                    |
| `CLERK_JWT_ISSUER_DOMAIN`                      | Convex mode             | Clerk Frontend API URL configured in Convex for JWT verification; set the matching Clerk Preview issuer as a Convex Preview environment-variable default before creating isolated Previews                      |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`            | No                      | Clerk publishable key for a claimed local/prod app; required for sign-in, dashboard, and playlist features once you move past keyless local boot                                                                |
| `CLERK_SECRET_KEY`                             | Account deletion        | Clerk secret key for a claimed local/prod app; required for sign-in and for the server-side account deletion coordinator                                                                                        |
| `CLERK_WEBHOOK_SIGNING_SECRET`                 | Account deletion        | Signing secret for the matching Clerk `/api/webhooks/clerk` endpoint; subscribe that endpoint to `user.deleted`                                                                                                 |
| `LOCAL_MODE`                                   | No                      | Server-only flag used by `npm run local` to bypass Clerk middleware outside production                                                                                                                          |
| `NEXT_PUBLIC_LOCAL_MODE`                       | No                      | Public client/server-render flag used by `npm run local` to run without Convex or account UI                                                                                                                    |
| `OPENAI_API_KEY`                               | Yes for OpenAI features | Direct OpenAI API key for speech, Trending generation, and optional context-description enhancement                                                                                                             |
| `OPENAI_TTS_MODEL`                             | No                      | General OpenAI speech model; defaults to `gpt-4o-mini-tts`; mirror custom values in Convex and `NEXT_PUBLIC_OPENAI_TTS_MODEL`; Trending remains pinned to Mini                                                  |
| `OPENAI_TTS_VOICE`                             | No                      | General OpenAI voice; defaults to `marin`; mirror custom values in Convex and `NEXT_PUBLIC_OPENAI_TTS_VOICE`; Trending remains pinned to Marin                                                                  |
| `OPENAI_TTS_PROMPT_VERSION`                    | No                      | General cache-busting narration prompt version; defaults to `curio-warm-narrator-v1`; mirror in Convex and `NEXT_PUBLIC_OPENAI_TTS_PROMPT_VERSION`; Trending uses the pinned current default                    |
| `OPENAI_TTS_INSTRUCTIONS`                      | No                      | Optional instructions for general OpenAI speech requests; the Trending publication profile is pinned in code                                                                                                    |
| `TTS_EDGE_FALLBACK`                            | No                      | Set to `"false"` to disable normal OpenAI-to-Edge fallback; trusted Trending narration always forbids fallback regardless of this value                                                                         |
| `EDGE_TTS_VOICE_ID`                            | No                      | Public/default Edge voice; defaults to `en-US-AriaNeural`; mirror custom values in Convex and `NEXT_PUBLIC_EDGE_TTS_VOICE_ID`                                                                                   |
| `TTS_UPSTREAM_TIMEOUT_MS`                      | No                      | Per-provider TTS request timeout; defaults to `45000` ms                                                                                                                                                        |
| `TTS_OPENAI_INTERACTIVE_FALLBACK_MS`           | No                      | Interactive OpenAI request budget before the route stops waiting and falls back sequentially to Edge; defaults to `25000` ms                                                                                    |
| `EDGE_TTS_TIMEOUT_MS`                          | No                      | Edge budget defaults to `40000` ms. Python reserves 10% of the shortest Edge, upstream or client deadline for overhead.                                                                                         |
| `VERCEL_AUTOMATION_BYPASS_SECRET`              | Protected previews      | System environment variable Vercel injects after Protection Bypass for Automation is enabled; trusted self-calls forward it, and the build securely copies it into the exact isolated Convex Preview            |
| `TTS_PUBLIC_OPENAI_BURST_LIMIT`                | No                      | Authenticated OpenAI TTS burst quota per IP (legacy variable name); defaults to `120` requests                                                                                                                  |
| `TTS_PUBLIC_OPENAI_BURST_WINDOW_MS`            | No                      | Authenticated OpenAI TTS burst window (legacy variable name); defaults to `600000` ms                                                                                                                           |
| `TTS_PUBLIC_OPENAI_DAILY_LIMIT`                | No                      | Authenticated OpenAI TTS daily quota per IP (legacy variable name); defaults to `800` requests                                                                                                                  |
| `TTS_PUBLIC_OPENAI_DAILY_WINDOW_MS`            | No                      | Authenticated OpenAI TTS daily window (legacy variable name); defaults to `86400000` ms                                                                                                                         |
| `TTS_QUOTA_BYPASS_SECRET`                      | Audio/account deletion  | Shared root secret for signed quota/cache, private-feed, strict Trending TTS, trusted OpenAI, and account-deletion attestations; never sent as a bearer header                                                  |
| `AUDIO_GENERATION_BASE_URL`                    | Convex audio workers    | Trusted HTTPS app origin used by Convex audio workers; Vercel Preview builds set the exact isolated Preview origin automatically, while other worker deployments default to production                          |
| `ARTICLE_AUDIO_EXPORT_OPENAI_DAILY_LIMIT`      | No                      | New signed-in OpenAI article exports allowed per account window; defaults to `5` (reused exports do not count)                                                                                                  |
| `ARTICLE_AUDIO_EXPORT_OPENAI_DAILY_WINDOW_MS`  | No                      | Rolling account allowance window for new OpenAI article exports; defaults to `86400000` ms                                                                                                                      |
| `PERSONAL_PLAYLIST_OPENAI_DAILY_LIMIT`         | No                      | Metered Personal Playlist OpenAI attempts per account window; defaults to `10` (new episodes count, each episode gets one free retry, and later retries normally count again; exact reuse does not)             |
| `PERSONAL_PLAYLIST_OPENAI_DAILY_WINDOW_MS`     | No                      | Rolling account allowance window for new Personal Playlist OpenAI episodes; defaults to `86400000` ms                                                                                                           |
| `PERSONAL_PLAYLIST_OPENAI_ACTIVE_LIMIT`        | No                      | Queued or running Personal Playlist episodes allowed per account; defaults to `5`                                                                                                                               |
| `HOMEPAGE_AUDIO_WARM_ENABLED`                  | No                      | Pre-generate homepage article summary audio; defaults to enabled in production and disabled elsewhere                                                                                                           |
| `HOMEPAGE_AUDIO_WARM_MAX_ARTICLES`             | No                      | Maximum homepage summaries warmed per run; defaults to and is capped at `30`                                                                                                                                    |
| `HOMEPAGE_AUDIO_WARM_CONCURRENCY`              | No                      | Concurrent homepage summary jobs; defaults to `3` and is capped at `6`                                                                                                                                          |
| `USE_PYTHON_TTS`                               | No                      | Route `/api/tts/edge` to the standalone Python TTS server (used by `npm run dev:python`)                                                                                                                        |
| `TTS_PORT`                                     | No                      | Port for the standalone Python TTS server (default: `3001`)                                                                                                                                                     |
| `NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST`        | No                      | Client-visible override for the per-request TTS chunk size limit, useful for forcing chunking locally                                                                                                           |
| `TTS_MAX_WORDS_PER_REQUEST`                    | No                      | Server-side override for the per-request TTS chunk size limit; falls back to `NEXT_PUBLIC_TTS_MAX_WORDS_PER_REQUEST`                                                                                            |
| `NEXT_PUBLIC_TTS_CLIENT_TIMEOUT_MS`            | No                      | Browser timeout for each TTS request; defaults to `65000` ms                                                                                                                                                    |
| `NEXT_PUBLIC_TTS_CHUNK_CONCURRENCY`            | No                      | Maximum concurrent browser TTS chunks; defaults to `2`                                                                                                                                                          |
| `NEXT_PUBLIC_ARTICLE_SECTION_AUDIO_TIMEOUT_MS` | No                      | Browser timeout for canonical cached article-section requests; defaults to `180000` ms                                                                                                                          |
| `CRON_SECRET`                                  | Scheduled jobs          | Bearer token expected by scheduled routes, including account-deletion retries, and manual podcast sync routes                                                                                                   |
| `ARTICLE_CONTEXT_WRITE_SECRET`                 | Context persistence     | Dedicated production secret for context caches, reports, and moderation; use a value distinct from `CRON_SECRET` and set it identically in Vercel and Convex (development alone may fall back to `CRON_SECRET`) |
| `PRODUCT_FEEDBACK_WRITE_SECRET`                | Outside local mode      | Dedicated random secret for anonymous feedback writes; keep it distinct from every other secret and set the exact same value in the Next.js/Vercel environment and the matching Convex deployment               |
| `ARTICLE_CONTEXT_CACHE_TTL_MS`                 | No                      | In-process article-context cache lifetime; defaults to `86400000` ms                                                                                                                                            |
| `ARTICLE_CONTEXT_RATE_LIMIT`                   | No                      | Article-context requests allowed per IP/window; defaults to `30`                                                                                                                                                |
| `ARTICLE_CONTEXT_RATE_WINDOW_MS`               | No                      | Article-context route window; defaults to `300000` ms                                                                                                                                                           |
| `VERCEL_ANALYTICS_DRAIN_SECRET`                | No                      | Secret used to verify signed Vercel Analytics Drain payloads sent to `/api/analytics/vercel-drain`                                                                                                              |
| `ANALYTICS_REPORT_SECRET`                      | Owner reports           | Bearer token used locally for owner analytics/cost routes; set the same value in Vercel and Convex, where payload-bound attestations protect each report or statement operation                                 |
| `AI_COST_LEDGER_MODE`                          | No                      | Server-only `off` or `observe` switch for best-effort provider/cache/listening accounting; missing or invalid values act as `off`, and the value must match in Vercel and Convex                                |
| `VERCEL_PROJECT`                               | No                      | Optional Vercel project name or ID for `npm run analytics:site` in unlinked worktrees                                                                                                                           |
| `VERCEL_ANALYTICS_CLI`                         | No                      | Optional command override for the Vercel CLI used by `npm run analytics:site`                                                                                                                                   |
| `ARTICLE_CONTEXT_AI_ENABLED`                   | No                      | Explicitly set `true` to enable OpenAI copy editing; otherwise context descriptions stay deterministic                                                                                                          |
| `ARTICLE_CONTEXT_AI_DAILY_LIMIT`               | No                      | Cross-instance OpenAI context-copy allowance per window (default `250`)                                                                                                                                         |
| `ARTICLE_CONTEXT_AI_DAILY_WINDOW_MS`           | No                      | Context-copy allowance window in milliseconds (default 24 hours)                                                                                                                                                |
| `NEXT_PUBLIC_CONTEXT_MAP_STYLE_URL`            | No                      | MapLibre style URL override for article maps; without an override, light mode uses OpenFreeMap Liberty and dark mode uses OpenFreeMap Fiord                                                                     |
| `WIKIMEDIA_OAUTH_ACCESS_TOKEN`                 | No                      | Optional Wikimedia OAuth 2.0 bearer token attached to `https://api.wikimedia.org` requests for higher rate limits (omitted on other hosts)                                                                        |
| `EDGE_TTS_PYTHON_PATH`                         | No                      | Path to Python with `edge-tts` installed (default: `.edge-tts-venv/bin/python3`)                                                                                                                                |

Trending text generation and optional article-context accessibility descriptions are pinned to `gpt-6-luna` with high reasoning. See [Trending Podcast Generation](docs/trending-podcast-generation.md) for the workflow.

See [`.env.example`](.env.example) for a copy-paste template with descriptions.

## Traffic Spike Runbook

Curio Garden keeps public browsing cheap and cacheable by using Edge TTS for guests and most newly generated public-feed narration. Trending is the narrow public exception: its once-daily episode uses strict Mini/Marin and never publishes an Edge fallback. Historical episode files remain untouched. Interactive requests retain per-IP quotas and fall back to Edge when exhausted.

Before a boost or public post:

1. Top up OpenAI credits and confirm project budget alerts.
2. Confirm `OPENAI_API_KEY`, `TTS_EDGE_FALLBACK=true`, and `EDGE_TTS_VOICE_ID` are set in Vercel.
3. Confirm `TTS_QUOTA_BYPASS_SECRET` is set to the same value in Vercel and Convex so strict Trending narration and trusted Personal Playlist/export jobs can request OpenAI speech.
4. Confirm the quota defaults are acceptable: `120` interactive requests per `10` minutes and `800` per `24` hours per IP, plus `5` new OpenAI article exports and `10` metered Personal Playlist attempts per signed-in account per `24` hours. A new Personal Playlist episode counts once, its first retry is free, and later retries normally count again. Personal Playlist also caps queued/running episodes at `5` per account.

During the spike:

1. Watch OpenAI usage and rate-limit dashboards.
2. Watch Vercel logs and Analytics for `TTS Route` events, especially `fallbackReason=openai_quota`.
3. Watch Convex storage, egress, function calls, and quota mutation health.
4. Check user reports for fallback-voice notices near article audio controls.

Emergency OpenAI speech cutoff:

1. Keep `TTS_EDGE_FALLBACK=true` so authenticated speech remains available.
2. Remove `OPENAI_API_KEY` from the serving environment and redeploy; authenticated speech will fall back to Edge, while Trending generation will fail closed and preserve the previous ready episode.
3. Restore the key after spend and rate pressure settle. Trending text generation and strict Mini narration both require this key, so monitor both scheduled attempts during the cutoff.

## Accessible Analytics Reports

For local owner-facing monitoring, run:

```bash
npm run analytics:site
```

The command pulls the last 24 hours of production Vercel logs in hourly chunks, prints a plain-English report to Terminal, and saves the same accessible Markdown to `.reports/analytics/<timestamp>.md`. Queries request at most 50 records, matching the observed CLI page size; larger requests can repeatedly download the same first page. When a query reaches that limit, the command automatically divides its time window and retries both halves. Request IDs are deduplicated because the CLI can repeat records across pages or time boundaries. The `.reports/` folder is gitignored.

Saved Markdown and JSON reports include log coverage: the number of queries, windows split, and any windows that remain capped. Splitting stops at windows of one second or less, or after 100 splits per run; unresolved caps retain their available records and are explicitly marked incomplete. Even a report with no remaining caps covers available runtime logs, not unique visitors or every pageview.

Useful variants:

```bash
npm run analytics:site -- --hours 1
npm run analytics:site -- --project world-garden
npm run analytics:site -- --since 2026-05-09T12:00:00Z --until 2026-05-10T12:00:00Z
npm run analytics:site -- --hours 1 --json
npm run analytics:site -- --output .reports/analytics/linkedin-boost.md
```

The report avoids Markdown tables so screen readers can move cleanly through headings and short bullets. It redacts query strings, podcast feed tokens, bearer tokens, auth-like values, and raw multi-line stack traces. It does not include article text, search terms, user IDs, API keys, session IDs, or device IDs.

What is available immediately from Vercel logs:

- request totals and success/error counts
- status-code groups
- top routes, API routes, and article routes
- cache buckets such as `HIT`, `MISS`, and `PRERENDER` when Vercel includes them
- source type, deployment, and domain coverage
- notable short error summaries, with server errors first and a notice when the 12-entry display omits additional errors
- TTS structured logs, including provider mix, fallback reasons, quota fallback count, word-count buckets, duration buckets, and slow generation buckets

What requires the Vercel Analytics Drain:

- Vercel Web Analytics pageviews
- custom analytics events, such as frontend audio-startup events
- longer-term compact rollups stored in Convex for future local reports

To enable the drain path:

1. Generate a random `VERCEL_ANALYTICS_DRAIN_SECRET` and set it in Vercel.
2. Configure a Vercel Analytics Drain to send events to `https://your-domain/api/analytics/vercel-drain` with that secret.
3. Set `ANALYTICS_REPORT_SECRET` to the same value in Vercel and Convex.
4. Put the same `ANALYTICS_REPORT_SECRET` in local `.env.local` along with `NEXT_PUBLIC_SITE_URL=https://your-domain`.
5. Run `npm run analytics:site` after new traffic arrives.

An included drain section with zero events means the report endpoint returned no rollups. It does not confirm that a drain exists or is delivering events, and it does not mean the site had no traffic. Verify the Web Analytics Drain configuration and delivery status in Vercel separately.

If the local Vercel CLI is too old for `vercel logs --json --environment`, the report command falls back to `npx --yes vercel@latest`. In a fresh worktree without an ignored `.vercel/` link, pass `--project world-garden` or set `VERCEL_PROJECT`. Set `VERCEL_ANALYTICS_CLI` to a custom command if you want to pin the CLI used by the report script.

## AI Cost Ledger

The first-party AI/audio cost ledger is operational accounting, separate from
browser analytics. In `observe` mode it records idempotent provider attempts,
authoritative cache decisions, unique persisted audio, and aggregate signed-in
unique heard time. It does not change quotas, provider selection, fallback,
cache behavior, or playback, and a ledger failure is fail-open.

Run an aggregate owner report over a half-open UTC range of at most 90 days:

```bash
npm run report:costs -- --from 2026-07-01 --to 2026-08-01
npm run report:costs -- --from 2026-07-01 --to 2026-08-01 --csv
npm run report:costs -- --from 2026-07-01 --to 2026-08-01 --json
```

Set `ANALYTICS_REPORT_SECRET` and `NEXT_PUBLIC_SITE_URL` in the shell or local
`.env.local`. Set `AI_COST_LEDGER_MODE=observe` independently in Vercel and the
matching Convex deployment; its default is `off`. Provider-reported statement
cost remains distinct from local estimates, and external podcast/download
listening is reported as unknown rather than unused. See the
[AI cost ledger runbook](docs/ai-cost-ledger-runbook.md) for definitions,
privacy exclusions, statement import, pricing sources, retention, rollout, and
known blind spots.

## Reviewing Product Feedback

After logging in to the Convex CLI with access to the production deployment,
view the newest 50 open feedback items with:

```bash
npm run report:feedback
```

The terminal report uses labeled blocks rather than a table and never prints
the dedicated contact-email field. Feedback message or environment text can
still contain personal information volunteered by a reader, so treat terminal
output and every export as sensitive. Useful views include:

```bash
npm run report:feedback -- --status all
npm run report:feedback -- --status resolved --limit 100
```

Export up to 10,000 feedback items to a timestamped CSV under the gitignored
`.reports/feedback/` directory with:

```bash
npm run report:feedback -- --csv
```

Use `--status` or `--limit` to narrow an export. CSV files are created with
owner-only `0600` permissions, spreadsheet formulas are neutralized, and an
existing file is never overwritten. Active contact email remains excluded
unless both the sensitive flag and an explicit destination are supplied:

```bash
npm run report:feedback -- --csv --include-contact --output .reports/feedback/contact.csv
```

Contact-bearing exports live outside Curio Garden's automatic 180-day contact
cleanup, so delete them when they are no longer needed. The command is pinned
to the `seth-wilson/world-garden` production deployment and uses a narrow
internal read query through your existing Convex CLI production-deployment
access; it does not load or reuse `PRODUCT_FEEDBACK_WRITE_SECRET`. Run
`npm run report:feedback -- --help` for the complete command reference.

## On This Day snapshots

The homepage keeps a lightweight three-highlight preview in the existing Today
on Wikipedia snapshot. The dedicated `/on-this-day` page reads complete daily
editions from the separate `onThisDaySnapshots` collection through
`GET /api/on-this-day`. Category payloads are requested lazily and paginated in
groups of 25.

`GET /api/on-this-day/cron` is the protected, idempotent daily sync. It fetches
the five Wikifeeds categories once, normalizes the results, resolves compact
Wikimedia image attribution in batches, and stores image CDN references rather
than copying image binaries. If the full feed fails, it can persist the curated
homepage highlights as an exact-date fallback. Set `CRON_SECRET` as described
below; after the first deployment, prime the current edition with:

```bash
curl -H "Authorization: Bearer $CRON_SECRET" https://curiogarden.org/api/on-this-day/cron
```

Wikifeeds-specific parsing lives behind `OnThisDayProvider` because Wikimedia
has announced that the service is being deprecated. Run the opt-in external
contract smoke test with `WIKIMEDIA_ON_THIS_DAY_LIVE_TEST=1 npm test --
--run lib/on-this-day-live.test.ts`; ordinary CI uses fixtures and never depends
on the external feed.

## Podcasts

Curio Garden can publish multiple RSS feeds:

- Featured Articles: `/api/podcast/featured.xml`
- Trending Brief: `/api/podcast/trending.xml`
- Personal Playlist: `/api/podcast/personal.xml?token=...`

Featured Articles:

- Feed metadata makes it explicit that the article content comes from Wikipedia and is available under `CC BY-SA 4.0`.
- Each episode points at a stable enclosure URL under `/api/podcast/media/[episodeId]`, which redirects to the stored MP3 in Convex.
- `POST /api/podcast/featured/sync` is a manual trigger for generating the latest featured episode and is protected by `CRON_SECRET`.
- `GET /api/podcast/featured/cron` is the scheduled trigger used by Vercel cron and is protected by `CRON_SECRET`.

Trending Brief:

- The text, speech, and publication workflow is documented in [Trending Podcast Generation](docs/trending-podcast-generation.md).
- Each episode points at a stable enclosure URL under `/api/podcast/media/trending/[briefId]`, which redirects to the stored MP3 in Convex.
- Each episode also gets local collage artwork generated from up to four trending-article thumbnails, with the trending date rendered into the image and embedded into the MP3 metadata.
- The default uses `gpt-6-luna` with high reasoning for research, writing, and script repair, one bounded high-context research pass per topic, and prompt version `trending-brief-deep-research-v1`. Scripts outside 300–420 words get one writing-only repair and otherwise fail before publication. Research is cached under the active job lease before that repair, so a failed length repair can retry writing without repeating the paid search fan-out.
- Narration is pinned to OpenAI `gpt-4o-mini-tts` with the `marin` voice. Trusted requests forbid Edge fallback; provider or timeout failures leave the job failed with validated prose preserved for the second cron attempt.
- Model and brief-prompt versions participate in content reuse. Changing either invalidates old prose and audio eligibility without rewriting historical ready episodes.
- `POST /api/podcast/trending/sync` is a manual trigger for generating the latest trending brief episode and is protected by `CRON_SECRET`.
- `GET /api/podcast/trending/cron` is the scheduled trigger used by Vercel cron and is protected by `CRON_SECRET`.

Personal Playlist:

- The feed is account-scoped and exposed only through an opaque tokenized URL shown in the signed-in dashboard.
- Each queue item becomes one full-article episode once background generation finishes.
- Only `ready` items appear in the RSS feed, and enclosure URLs are served from `/api/podcast/media/personal/[episodeId]?token=...`.
- The feed uses generic Curio Garden show metadata and cached artwork from `/api/podcast/personal/artwork`.
- This feed is meant for `Follow a Show by URL` in podcast apps, not for listing in the public podcast directory.

To enable scheduled generation in production:

1. Set `CRON_SECRET` in Vercel project environment variables.
2. Deploy the app.
3. Set `TTS_QUOTA_BYPASS_SECRET` to the same value in Vercel and production Convex so signed quota checks, shared cache writes, strict Trending Mini narration, and trusted Personal Playlist/export generation work. The Preview build securely copies the Vercel value into only its named Convex Preview.
4. For a protected Preview, enable Vercel's **Protection Bypass for Automation**. Vercel automatically injects the `VERCEL_AUTOMATION_BYPASS_SECRET` system environment variable; do not create a separate ordinary variable with that name. The Preview build copies it into the named Convex Preview and sets that worker deployment's `AUDIO_GENERATION_BASE_URL` to the exact generated Vercel hostname.
5. Vercel will call `/api/featured/cron`, `/api/on-this-day/cron`, `/api/podcast/featured/cron`, `/api/picture-of-day/audio/cron`, `/api/featured/audio-warm/cron`, `/api/podcast/trending/cron`, and `/api/account/delete/cron` using the schedules in `vercel.json`.

The default schedules are:

- `5 0 * * *` and `35 0 * * *` for the Today on Wikipedia snapshot (`00:05 UTC` primary run, `00:35 UTC` retry shortly after Wikipedia's daily UTC rollover)
- `7 0 * * *` and `37 0 * * *` for the complete On This Day snapshot (`00:07 UTC` primary run, `00:37 UTC` retry)
- `10 0 * * *` and `40 0 * * *` for the featured podcast (`00:10 UTC` primary run, `00:40 UTC` retry shortly after Wikipedia's daily UTC rollover)
- `20 0 * * *` and `50 0 * * *` for Picture of the Day audio (`00:20 UTC` primary run, `00:50 UTC` retry)
- `25 0 * * *` and `55 0 * * *` for homepage article summary audio (`00:25 UTC` primary run, `00:55 UTC` retry)
- `45 4 * * *` and `15 5 * * *` for the trending podcast (`04:45 UTC` primary run, `05:15 UTC` retry)
- `17 * * * *` for durable account-deletion retries (`17` minutes past each UTC hour)

Homepage audio warming shares a four-minute budget across quota checks, snapshot lookup, and article processing, leaving time to respond before Vercel's five-minute limit. Expiry aborts outgoing requests and stops subsequent work; completed audio remains cached for the scheduled retry. A partial result reports `deadlineExceeded` and `deadlineSkipped`, and the cron logs completion counts and elapsed time. Remote operations already accepted may still finish after the outgoing request is cancelled.

### Local podcast testing

With `npm run dev` running locally:

1. Generate the latest featured episode:
   `curl -X POST -H "Authorization: Bearer $CRON_SECRET" http://127.0.0.1:3000/api/podcast/featured/sync`
2. Generate the latest trending brief episode:
   `curl -X POST -H "Authorization: Bearer $CRON_SECRET" http://127.0.0.1:3000/api/podcast/trending/sync`
3. Inspect the feeds:
   `http://127.0.0.1:3000/api/podcast/featured.xml`
   `http://127.0.0.1:3000/api/podcast/trending.xml`
4. Inspect the podcast pages:
   `http://127.0.0.1:3000/podcasts`
   `http://127.0.0.1:3000/podcasts/featured`
   `http://127.0.0.1:3000/podcasts/trending`
5. Inspect the trending artwork:
   `http://127.0.0.1:3000/api/podcast/trending/artwork`
6. Test the personal playlist feed:
   sign in locally, add an article to Playlist, then copy the tokenized feed URL from `/dashboard`

For Apple Podcasts and other validators, use a preview or production HTTPS deployment instead of `localhost`; podcast clients generally expect the feed, artwork, and media URLs to be publicly reachable.

## Development Scripts

| Command                                | Description                                                                                               |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `npm run dev`                          | Start Next.js + Convex backend                                                                            |
| `npm run dev:python`                   | Start Next.js + Convex + Python TTS server                                                                |
| `npm run local`                        | Local mode — no Convex, with Edge speech through the canonical TTS route                                  |
| `npm run analytics:site`               | Generate a local accessible analytics report from Vercel logs and optional drain rollups                  |
| `npm run report:costs`                 | Read the owner-only AI cost ledger as accessible text, private CSV, or aggregate JSON                     |
| `npm run report:feedback`              | View production feedback in Terminal or export a private, spreadsheet-safe CSV                            |
| `npm run build`                        | Production build (handles Vercel environments)                                                            |
| `npm run check`                        | Canonical baseline: toolchain alignment, ESLint plus anti-slop, both TypeScript compilers, architecture rules, and all Vitest tests |
| `npm run toolchain:check`              | Verify the runtime, `.nvmrc`, package engine, and Node declarations use the same major                    |
| `npm run typecheck`                    | Run the TypeScript 7 native compiler and TypeScript 6 tooling compiler without emitting files             |
| `npm run arch`                         | Check module boundaries and architecture rules for the app and backend                                    |
| `npm run test`                         | Run all Vitest tests once                                                                                 |
| `npm run test:watch`                   | Watch mode tests                                                                                          |
| `npm run test:e2e`                     | Run Chromium journeys and axe accessibility checks in local mode                                          |
| `npm run lint`                         | ESLint plus the selected vendored anti-slop rules through Oxlint                                          |
| `npm run docs:check`                   | Validate repository-local Markdown links and heading anchors                                              |

`npm run analytics:costs` and `npm run feedback` remain available as
compatibility aliases for existing workflows.

## Validation

The canonical local baseline is:

```bash
npm run check
npm run docs:check
LOCAL_MODE=true NEXT_PUBLIC_LOCAL_MODE=true npm run build
```

`npm run check` validates the toolchain, runs lint and both supported TypeScript
compiler paths, checks architecture rules, and executes every Vitest file. See [Toolchain](docs/toolchain.md)
for the runtime contract and the temporary compiler and lint compatibility
layers. Rendered UI
changes also run `npm run test:e2e`, which starts the keyless local-mode app,
drives Chromium with Playwright, and includes axe accessibility scans.

GitHub Actions runs lint, type checking, architecture, documentation links,
production build, unit tests, browser accessibility tests, and Python checks
for every pull request. The `Required CI` check passes only when all eight
gates succeed.

Changes to the Edge TTS Python function should match CI's import, unit-test,
and Ruff checks:

```bash
python -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt ruff
python -c "from _python.tts import handler, _generate, _VOICE_RE; print('_python/tts.py OK')"
python -m unittest discover _python -p 'test_*.py'
python -m ruff check _python/
```

## Project Structure

```text
app/                     App Router pages, metadata, and HTTP/cron/RSS routes
components/              Accessible view components and presentation models
  ArticleView.tsx        Article-page composer
  ArticleViewPresentation.tsx
  TableOfContents.tsx    Canonical section playback view
  ArticleGallery.tsx     Shared keyboard/focus-managed lightbox gallery
  DashboardHub.tsx       Account dashboard composer
hooks/                   Browser orchestration and account-specific UI state
  useArticleAudioController.ts
  useArticleContext.ts
  useArticleSectionMetadata.ts
  useArticleGalleryImages.ts
  bookmark-controller.ts
lib/                     Wikipedia, TTS, podcast, cache, and presentation logic
  article-context-extractor.ts  Compatibility facade for context extraction
  article-context-*.ts          Focused maps, timelines, diagrams, charts, and assembly
convex/                  Schema plus thin public/internal function registrations
  articleContexts.ts     Article-context compatibility facade
  articleContext*.ts     Validation, cache, report, and moderation boundaries
  personalPlaylist.ts    Playlist compatibility facade
  lib/personalPlaylist*.ts  Typed persistence and worker orchestration
_python/tts.py           Edge TTS serverless function
e2e/                     Playwright journeys and axe accessibility checks
scripts/                 Build, local TTS, analytics, and documentation utilities
public/                  PWA manifest, service worker, icons, and static assets
proxy.ts                 Clerk middleware entry point
```

## Data Model

`convex/schema.ts` is authoritative. Its tables are grouped here by responsibility:

- **Article and reader state:** `articles`, `bookmarks`,
  `viewerArticleListenProgress`, and `badgeArticleCredits` store cached articles,
  signed-in libraries, resumable listening progress, and earned badge credit.
- **Parsing and navigation caches:** `articleParseCache` and
  `sectionLinksCache` store revision-aware parsed article and section-link data.
- **Narration and exports:** `sectionAudio` stores provider/version-specific
  section audio, while `articleAudioExports` tracks assembled downloadable files.
- **Article context:** `articleContextCaches`, `articleContextReports`, and
  `articleContextModerations` store bounded revision-matched manifests, reader
  reports, and owner suppression or accessible-text overrides.
- **Personal podcasts:** `personalPodcastFeeds` stores one opaque token per
  viewer; `personalPlaylistEpisodes` stores ordered queue, lease, progress,
  retry, publication, and media state.
- **Public discovery and podcasts:** `featuredPodcastEpisodes`,
  `featuredPodcastJobs`, `trendingBriefs`, `trendingBriefJobs`,
  `todaySnapshots`, `didYouKnowAudio`, `didYouKnowAudioJobs`,
  `pictureOfDayAudio`, and `pictureOfDayAudioJobs` store dated content, audio,
  media metadata, and worker leases/outcomes.
- **Shared operations:** `routeQuotas`, `analyticsRollups`,
  `analyticsDrainDeliveries`, and `podcastShowAssets` store distributed quota
  windows, privacy-reduced analytics, drain-delivery deduplication, and cached
  show artwork.

## Accessibility

Curio Garden targets WCAG 2.2 AA and treats accessibility as product behavior, not a certification claim. Automated checks are supplemented with keyboard, zoom/reflow, reduced-motion, contrast, and screen-reader review:

- **Skip link** to main content
- **Semantic landmarks:** `<header>`, `<main>`, `<footer>`, `<nav>`, `<article>`, `<time>`
- **Visible focus outlines** on all interactive elements
- **Screen reader support:** ARIA labels, live regions for status updates, state-aware toggle labels, descriptive button and link labels, and "(opens in new tab)" on external links
- **Keyboard navigation:** All flows work without a mouse; dialogs trap focus and restore it on close
- **High contrast:** All text meets AA contrast ratios in both light and dark modes
- **Color independence:** Status indicators use text, not just color
- **Reduced motion:** `prefers-reduced-motion` media query disables decorative animations

Search focus, keyboard, assistive-technology, and reflow evidence is tracked in
the [search accessibility test matrix](docs/search-accessibility-test-matrix.md).

## License

This project's source code is licensed under the [MIT License](LICENSE).

Article content displayed by this app is sourced from Wikipedia and is available under the [Creative Commons Attribution-ShareAlike 4.0 International License (CC BY-SA 4.0)](https://creativecommons.org/licenses/by-sa/4.0/). See [Wikipedia's Terms of Use](https://foundation.wikimedia.org/wiki/Policy:Terms_of_Use) for details.

## Contributing

Contributions are welcome! Please read the [contributing guide](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md) before opening issues or pull requests.
