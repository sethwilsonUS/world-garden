# Verify an audio release

[New narration uses Aria](adr/0004-edge-for-new-narration.md). Record the commit,
UTC window, versions, results, fixes and unverified checks for each environment.
Omit credentials, account details, signed headers and private URLs.

## Local checks

Use Node 24 and Python 3.12.

```sh
npm ci
npm run check
npm run docs:check
LOCAL_MODE=true NEXT_PUBLIC_LOCAL_MODE=true npm run build
npx playwright install chromium webkit
npm run test:e2e
```

Run the [Python import, tests and Ruff](../CONTRIBUTING.md#testing) and
[verify the Edge pin](../CONTRIBUTING.md#checking-the-edge-speech-release).
Compare client APIs with the [browser floor](../AGENTS.md#browser-support-policy)
and record the browsers tested. Local mode skips Clerk and Convex. Run
`npm run test:e2e:auth` separately with [Clerk test keys and a test user](../playwright.auth.config.ts)
on an isolated backend. It exercises sign-in and text scaling on localhost.

To repeat a fault test, run `npm test --` followed by the relevant paths.

- `scripts/speech-dispatch.test.mjs` scans runtime code.
  `app/api/tts/route-protection.test.ts` records speech attempts before throwing and
  asserts an empty list after each test, so a caught error still fails the test.
- `app/api/article/audio/section/route-burst.test.ts` checks 120 misses per IP
  in ten minutes, 429 with the remaining wait on request 121, and 503 with a
  60-second retry during counter failure. Cached audio remains available.
- `convex/audioQueues.test.ts` checks five active jobs per queue, duplicate
  reuse, rejection of a sixth distinct job, expired leases and work beyond
  the old daily caps.
- `app/api/featured/daily-audio.test.ts`, `app/api/podcast/publication.test.ts`
  and `app/api/podcast/trending/publication.test.ts` cover interrupted streams,
  invalid metadata, older episodes and retry from saved writing.

With `npm run local` running, use `node scripts/play-all-stress.mjs --fixture`
for simulated playback. Step through
`npm run test:e2e -- --grep 'Play all pauses' --debug` with a keyboard and
screen reader. On first, middle and final failures check for one announcement,
focus on Retry, optional Skip and progress limited to heard audio.

## Isolated Vercel Preview

1. Turn both local flags off. Use [test Clerk and branch-specific Convex](../README.md#3-connect-clerk-to-nextjs-and-convex).
   Confirm dynamic rendering on the article and dashboard. Verify the Preview
   origin for worker calls, Next.js self-calls and private feed links.
2. On a disposable build, intercept fetch before SDK initialization in Next.js,
   before browser hydration and at the Convex workers' speech transport.
   Log `BLOCKED_OPENAI_SPEECH` before rejecting `/audio/speech` requests.
   Verify section, worker, Edge and text markers in browser, Convex and Vercel
   logs. Fail on any blocked marker, even when playback succeeds.
3. Verify unsigned POSTs to `/api/tts` and `/api/tts/edge` reach the application
   and return 403. Compare a signed Python response's `X-Curio-Edge-TTS-Version`
   with [the pin](../requirements.txt) and confirm `en-US-AriaNeural`.
4. Start cold with distinct articles for guest and signed-in Play All, both
   export scopes and a Personal Playlist. Compare time to first sound with
   replay. Browsing alone should generate nothing. Repeat one article across
   scopes to check shared Section Audio and separate exports.
5. Switch one browser from guest to account A, then B, then sign out. Check
   old and new links, history and direct Convex reads. Other viewers should get
   404 on A's Private Export and see no job details. Guest links still play.
6. Test GET, HEAD and `download=1` on an owner's export and a valid playlist
   enclosure. Expect `private, no-store`. Request `Range: bytes=0-15` and
   `Range: bytes=-20`. Check 206, the exact `Content-Range` and matching first
   16 or last 20 bytes of the full file. Seeking past the end should give an
   empty 416. After token rotation and revocation, retry the old feed and
   suffix request. Both should return 404. Verify deletion of a disposable
   account also ends access.
7. Decode a long section, a multi-section export and a podcast with
   `ffmpeg -v error -xerror -i recording.mp3 -map 0:a -f null -`. Listen for
   names, numbers, a quotation, joins, the Trending disclosure and final words.
   Check seeking and artwork separately.

Seed a ready Marin episode for the current pageview date. Repeat the authorized
[scheduled GETs](../vercel.json) for Featured, Picture of the Day, homepage
warming and Trending. Compare the GUID, publication date, enclosure URL and
file hash before and after the second sync. POST `{"regenArt":true,"force":true}`
to `/api/podcast/trending/sync` on Preview. Verify `publication.regeneratedArtwork`
and compare audio streams with `ffmpeg -v error -i recording.mp3 -map 0:a -c copy -f hash -`.

On a fresh date, interrupt speech after writing, then retry. Expect
[one new episode](trending-podcast-generation.md) in the feed and player without
repeated research. Speech chunks use the bare Aria key. Verify the saved episode's
`ttsCacheKey` is exactly
`tts:edge:edge-tts:en-US-AriaNeural:edge-default:ttsNorm:3:trending-script:ai-disclosure-v2`.
Play a warmed summary and check that the retry reused it.

## Release and recovery

**Refresh open tabs once before using Play All across this deployment.** Let
loaded audio finish first. Older guest tabs send `provider: "edge"` even when
browsing. They may read matching cached Aria clips. A miss returns 409 with
a refresh instruction before generation or charging. Old Play All scripts can
swallow that response and advance the local position past unheard sections.
Check the position after refreshing. On shared devices the app intentionally
leaves historical anonymous positions unassigned to any signed-in account.

Rehearse the transition on Preview. Verify that stale requests cannot start
new work, private downloads stay private and a refreshed tab can request a
cold section. Deploy between scheduled runs. **Require zero live audio work
from before the Convex update until Next.js and Python both serve the same
new build.** Check active leases, queued jobs, scheduled retries and in-flight
requests first. Let work drain and defer the release if the window is busy.
Keep checking through the cutover. A new worker can otherwise reach the old
speech route. Never accept a response missing `X-Curio-TTS-Audio-Bytes`.
Verify a signed response with the correct byte count and Edge pin before
resuming work.

Check [retired settings](ai-cost-ledger-runbook.md#retired-speech-settings),
historical reports and the first full UTC cycle including retries. Verify zero
new OpenAI speech attempts.

If Edge fails, keep completed files online, hold new publication and preserve
saved prose. After a successful signed test, retry unfinished publication.
Let active leases finish or expire. Verify stranded jobs resume once under
their original IDs and owners. Failed jobs await explicit Retry. Roll back
only to a verified build that preserves private access and works without
OpenAI speech. Otherwise fix forward.
