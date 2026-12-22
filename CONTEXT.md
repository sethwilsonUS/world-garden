# Curio Garden

An accessibility-first reader and listener for Wikipedia content, including daily features such as On This Day.

## Language

### On This Day

**Calendar Day**:
A month and day with no year (e.g. March 5), and the unit a reader picks and pages through on On This Day. Wikipedia's On This Day lists belong to a Calendar Day, not to a dated year.
_Avoid_: date, feed date, edition (when you mean what the reader picks)

**Snapshot**:
Our single stored copy of Wikipedia's On This Day lists for one Calendar Day, replaced whenever it's refreshed. There is never more than one Snapshot per Calendar Day.
_Avoid_: edition, archive, cache entry

**Reader's Today**:
The Calendar Day matching the reader's own local date, and where On This Day opens when no day is chosen. It can differ from the UTC date the site's scheduled refresh runs on.
_Avoid_: today (unqualified), current date

**Refresh**:
Re-fetching a Calendar Day's lists from Wikipedia to replace its Snapshot. A failed or suspicious Refresh leaves the existing Snapshot untouched.
_Avoid_: sync, rebuild

**Degraded Snapshot**:
A stopgap Snapshot holding only the highlights from the daily featured feed, used only when a Calendar Day has no Snapshot at all. It's first in line for the next Refresh.
_Avoid_: fallback edition, archived edition

**Share Card**:
The single 1200×630 social-preview image for a Calendar Day (or the evergreen undated On This Day page), showing a curated gallery of historical plates for link shares on Facebook, X, and messaging apps. Unlike a Snapshot, a Calendar Day's Share Card is generated once and stays fixed until manually re-rendered.
_Avoid_: thumbnail, social banner, preview tile, cover art

### Article audio

**Section Audio**:
The shared narration of a public article summary or individual section. Readers listening to the same text in the same voice can use the same recording.
_Avoid_: export, listening history

**Article Export**:
A downloadable recording of an article assembled for a reader. Its audience depends on who requested it, regardless of the voice.
_Avoid_: section, podcast episode

**Guest Export**:
An Article Export requested while signed out. Anyone with the download link can listen.
_Avoid_: Edge export, private download

**Private Export**:
An Article Export requested while signed in. Only the account that requested it can download it, even on a shared device.
_Avoid_: OpenAI export, premium audio

### Podcasts

**Trending Brief**:
Curio Garden’s written account of why articles drew attention on a particular Wikimedia pageview date. A brief can be ready to narrate before there is an episode to hear.
_Avoid_: episode, recording

**Published Episode**:
A complete recording made available to listeners in its feed. It remains the edition listeners can play while a repair is in progress.
_Avoid_: draft, generation attempt

## Example dialogue

> **Dev:** "If someone picks March 5 in the calendar, which year's list do they get?"
> **Domain expert:** "There's no year. March 5 is a **Calendar Day**, and they always get the freshest list we have for it."

> **Dev:** "If we both download the same article in the same voice, can I use your link?"
> **Domain expert:** "Only if I made a **Guest Export**. If I was signed in, it’s a **Private Export**. We can still listen to the same **Section Audio**."
