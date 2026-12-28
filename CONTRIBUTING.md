# Contributing to Curio Garden

Thanks for your interest in contributing! Curio Garden is an accessibility-first Wikipedia audio reader, and we take that "accessibility-first" part seriously. Every contribution should maintain or improve the experience for all users, including those using screen readers, keyboard navigation, or other assistive technologies.

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before participating.

## Getting Started

1. Fork the repository and clone your fork:

```bash
git clone https://github.com/<your-username>/world-garden.git
cd world-garden
npm ci
```

2. Run in local mode (no accounts or API keys needed):

```bash
npm run local
```

3. Or run with Convex for full functionality:

```bash
npx convex dev   # first-time setup — creates a project and writes .env.local
npm run dev       # starts Next.js + Convex in parallel
```

4. Audio setup happens automatically. The first time you run `npm run dev:python`, the edge-tts Python venv is created at `.edge-tts-venv/` in the project root. See the [Local Audio Setup](README.md#local-audio-setup) section in the README for details.

## Development Workflow

1. Create a branch from `main`:

```bash
git checkout -b feat/your-feature
```

2. Make your changes, then run the canonical repository checks:

```bash
npm run check
npm run docs:check
LOCAL_MODE=true NEXT_PUBLIC_LOCAL_MODE=true npm run build
```

For rendered UI changes, also run `npm run test:e2e`. For changes under
`_python/`, run the Python import and Ruff checks documented under
[Testing](#testing).

### TTS worktree workflow

For larger audio/TTS changes, use a separate worktree so generated assets,
local caches, and branch changes stay isolated from your primary checkout:

```bash
git fetch origin
git worktree add ../world-garden-audio -b codex/article-audio origin/main
cd ../world-garden-audio
```

3. Commit with a clear message describing _what_ and _why_:

```bash
git commit -m "Keep the last heard section when Play All pauses for a retry"
```

4. Push your branch and open a pull request against `main`.

### Branch Naming

| Prefix     | Use for                        |
|------------|--------------------------------|
| `feat/`    | New features                   |
| `fix/`     | Bug fixes                      |
| `a11y/`    | Accessibility improvements     |
| `refactor/`| Code restructuring             |
| `docs/`    | Documentation changes          |
| `test/`    | Adding or updating tests       |

## Code Style

- **TypeScript** everywhere — no `any` unless absolutely necessary and documented.
- **Linting** uses ESLint for the established Next.js and TypeScript policy,
  plus Oxlint for the selected vendored anti-slop rules. Run `npm run lint`
  before committing; its canary also verifies that the JavaScript plugin
  loaded through the repository's Node 24 runtime.
- **Tailwind CSS 4** for styling. Use the existing design tokens in `app/globals.css` rather than hardcoded values.
- **Semantic HTML** over ARIA when possible (`<button>` not `<div role="button">`).
- Keep components focused. If a file grows past ~300 lines, consider splitting it.

## Accessibility Requirements

All contributions must maintain WCAG 2.2 AA compliance. Before submitting a PR, verify:

- [ ] **Keyboard navigation** — every interactive element is reachable and operable with the keyboard alone.
- [ ] **Focus management** — focus moves logically after actions (e.g., opening a modal, navigating to a new view). Focus is never lost.
- [ ] **Screen reader testing** — test with at least one screen reader (VoiceOver on macOS, NVDA on Windows). Announcements should be clear and timely.
- [ ] **ARIA attributes** — labels, live regions, and roles are correct and present where needed.
- [ ] **Color contrast** — all text meets AA contrast ratios (4.5:1 for normal text, 3:1 for large text) in both light and dark modes.
- [ ] **Color independence** — information is never conveyed by color alone.
- [ ] **Motion** — respect `prefers-reduced-motion`. No essential information is conveyed only through animation.

If your change adds a new interactive component, include a brief note in the PR describing how it behaves for keyboard and screen reader users.

For search, use the
[search accessibility test matrix](docs/search-accessibility-test-matrix.md)
to keep automated evidence separate from genuine browser, screen-reader,
zoom, and magnifier results.

## Testing

`npm run check` is the baseline before every pull request. It validates the
Node toolchain, runs ESLint plus anti-slop and both supported TypeScript compiler paths, and
executes the complete [Vitest](https://vitest.dev/) unit suite:

```bash
npm run check       # toolchain + lint + typecheck + architecture + Vitest
npm run typecheck   # TypeScript 7 and 6 on the app, then TypeScript 6 on Convex
npm run test        # Vitest once
npm run test:watch  # Vitest watch mode
npm run docs:check  # validate local Markdown links and anchors
```

The [Playwright](https://playwright.dev/) suite runs Chromium and WebKit journeys and
[axe](https://github.com/dequelabs/axe-core-npm) accessibility scans against
the keyless local-mode app:

```bash
npx playwright install chromium webkit # one-time local browser install
npm run test:e2e
```

When adding new functionality, include tests that cover:

- Core logic and edge cases
- Error states and loading states
- Accessibility-relevant behavior (e.g., ARIA attribute values, keyboard interactions)

Test files live alongside the code they test (for example,
`components/TableOfContents.test.ts`).

CI also validates the Edge TTS serverless function and lints it with Ruff. Run
the same checks for Python changes:

```bash
python -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt ruff
python -c "from _python.tts import handler, _generate, EDGE_TTS_VERSION; print('Edge TTS', EDGE_TTS_VERSION)"
python -m unittest discover _python -p 'test_*.py'
python -m ruff check _python/
```

### Checking the Edge speech release

Follow the [audio release guide](docs/audio-release.md) for local fault tests,
isolated Preview checks and recovery during a speech outage.

On December 21, 2026, we tested [edge-tts 7.4.2](https://pypi.org/project/edge-tts/7.4.2/)
with Python 3.12. [7.4.1](https://github.com/rany2/edge-tts/releases/tag/7.4.1)
made a missing end-of-turn signal an error even after audio arrives.
[7.4.2](https://github.com/rany2/edge-tts/releases/tag/7.4.2) fixed connector
reuse. The December [frame parser](https://github.com/rany2/edge-tts/pull/544)
and [text splitter](https://github.com/rany2/edge-tts/pull/557) changes merged
after that release. We use the published wheel.

Before changing the pin, test a fresh environment and upgrade a stale one.
Generate a short Aria clip with a distinctive final phrase through both
`npm run local` and `npm run dev:python`. Decode the entire MP3 and listen
to the ending. On both paths and on a signed Preview request, check
`X-Curio-Edge-TTS-Version` from `/api/tts/edge` against the pin and
`X-Curio-TTS-Audio-Bytes` against the received file size. Next.js may use
chunked transfer encoding in place of `Content-Length`.

## Wikipedia Content

Article content displayed by Curio Garden is licensed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). If your change touches how article content is displayed, make sure:

- Attribution to Wikipedia remains visible.
- Links to the original article and license are preserved.
- The license footer in `ArticleHeader.tsx` is not removed or obscured.

## Reporting Issues

When opening an issue, please include:

- Steps to reproduce the problem
- Expected vs. actual behavior
- Browser, OS, and any assistive technology in use
- Screenshots or screen recordings if applicable

For accessibility issues, please tag the issue with `a11y`.

## Questions?

Open a [discussion](https://github.com/sethwilsonUS/world-garden/discussions) or reach out in an issue. We're happy to help you get started.
