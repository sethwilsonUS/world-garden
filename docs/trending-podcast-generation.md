# Trending Podcast Generation

The daily Trending podcast is pinned to `gpt-6-luna` with high reasoning for research, writing, and script repair. Its prompt identity is `trending-brief-deep-research-v1`. Optional article-context accessibility descriptions use the same model and reasoning level. The retired `TRENDING_BRIEF_MODEL` and `CONTEXT_DESCRIPTION_MODEL` environment overrides are ignored.

## Research and writing

The generator takes up to ten articles from the daily Wikimedia trending snapshot. Each topic receives one Responses API research pass with high web-search context, with at most four topics running concurrently. Research identifies the likely trigger, timeline, background, confidence, and uncertainty for that topic.

The writer receives every research note and up to 15 representative sources. Sources are interleaved across topics and deduplicated without tracking-only URL differences. The script covers all included topics, gives more space to well-supported leaders, and states uncertainty when the research cannot establish a cause.

The `spokenSummary` must contain 300–420 words. A script outside that band gets one writing-only repair using the same research, without adding claims. Completed research is saved under the active job lease before repair so a later attempt can retry writing without repeating successful searches. A second miss fails before narration or publication.

## Runtime limits

- Each research, writing, or repair request allows 12,000 output tokens, including hidden reasoning tokens.
- Each OpenAI request has a two-minute timeout and no SDK retries. The first failed topic cancels its in-flight peers.
- Text generation has an 11-minute overall deadline.
- The cron and manual sync routes allow 800 seconds; the Convex job lease lasts 15 minutes, leaving time for artwork, speech, uploads, and finalization after text generation.

## Narration and publication

New episodes use Microsoft Edge TTS with `en-US-AriaNeural`. Each signed speech request and response must match the bare Aria profile. The generator checks every chunk before assembling the MP3. Reusing an unpublished recording and publishing a new episode both require the Aria cache key with the suffix `:trending-script:ai-disclosure-v2`.

Each new recording opens with this disclosure.

> Curio Garden used OpenAI to write this briefing from Wikimedia pageviews and linked reporting. The voice is synthetic, and the briefing may contain errors.

The job saves validated prose before rendering artwork or generating speech. If artwork, narration or upload fails, the next attempt can reuse the same writing and research. A changed voice or spoken disclosure does not trigger a replacement of an already published episode. Earlier recordings, including Marin episodes, keep their original media links and publication dates.

Scheduled and manual sync check the stored MP3 before reusing a published episode. A missing file, a confirmed size mismatch or a damaged current Aria frame triggers repair under the publication lease. Repair reuses matching saved prose and preserves the original RSS date. A storage outage or interrupted transfer leaves the episode untouched until the next sync. Artwork-only requests require an intact recording and never start narration. Normal player and feed reads skip the storage check.

The protected `GET /api/podcast/trending/cron` runs at 04:45 UTC and retries at 05:15 UTC. `POST /api/podcast/trending/sync` provides a manual trigger. Both require `CRON_SECRET`; trusted speech also requires matching `TTS_QUOTA_BYPASS_SECRET` values in the app and Convex. Episodes publish to `/api/podcast/trending.xml` after audio and artwork complete.

Monitor failures by stage, writing repairs, web-search usage and estimated text cost, strict TTS failures, and successful reuse on retries. Listener feedback helps assess depth and pacing.

### Checking an apparently late episode

Compare the latest RSS item's `pubDate` with the scheduled run in UTC. The archive also labels the Wikimedia pageview date, which can be earlier than publication. The featured snapshot refreshes at 00:05 UTC, several hours before the 04:45 UTC narration run. During that interval, `/api/trending/brief` can report `missing` for fresh pageviews even when the preceding brief published on schedule.

If the feed still lacks an episode after the 05:15 UTC retry has had time to finish, compare the API's `trendingDate` with the matching `trendingBriefJobs` record and the production cron logs before triggering a manual sync.
