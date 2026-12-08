# Media-library analytics page: research report

## 0. What the existing products teach

| Product | Strength | Weakness |
|---|---|---|
| **Tautulli** | Clear stat definitions. "Most Watched" ranks by plays or duration (setting `stats_type`). "Most Popular" ranks by **distinct users**, then plays. "Most Concurrent" sweeps start/stop times and splits the peak by direct play, direct stream and transcode. It has an ignore interval, play grouping and a watched-% threshold. Graphs cover plays by date, weekday, hour, top-10 platforms, top-10 users, stream type and concurrent streams per day. | It looks like a 2015 Highcharts admin panel: a wall of same-weight cards, little narrative and no library-side stats. |
| **Jellystat** (React + Recharts + Postgres) | Per-user pages, library pages and an activity view. It is a near-identical stack to yours. | The charts look generic, and it shows stats without insights. |
| **Streamystats** | A modern UI. It added a per-user watch heatmap and "me" page, and does embedding-based recommendations. | Jellyfin-only and young. |
| **Wrapperr** (sits on Tautulli) | Wrapped-style cards: top-10 posters, a "viewing age" from release years, show and server-wide sections. It has Plex-auth so each user sees only their own data, expiring share links, and toggleable stats. | It depends on Tautulli and is a separate app. Its visuals are templated. |
| **Plex Rewind** (Plex Pass) | Narrative, monthly top title, genre ranks. | Built from Plex's global data, not your server's. |
| **Spotify Wrapped** | Surprising, niche, personal facts beat totals. It is a sequence of full-screen story cards, and the user is the subject. Sharing is self-expression (60M+ shares in 2021). | Seasonal only, with no drill-down. |
| **Letterboxd** (Pro stats) | Per-year and all-time pages, with a minimum activity (10 entries) before a year-in-review appears. It shows "rated higher or lower than the community", decades, top countries, languages, genres and directors, and a calendar of the year. Editorial typography with posters as the primary visual. | It has no file or quality dimension. |
| **Trakt** (VIP) | Month-in-review, year-in-review and all-time "career" stats. Shows "time spent" as days, hours and minutes, plus genres, networks and countries. | It is paywalled and dense. |
| **Netflix viewing activity** | A plain chronological list per profile. It shows that a raw history list is still wanted, with export. | No stats. |
| **Kometa overlays** | Puts stats on the posters (resolution, HDR, "new", ratings). | It is metadata overlay, not analytics. Borrow the idea of quality badges on poster walls. |
| **Maintainerr** | Rule builder combining properties from Plex, *arr, Seerr and Tautulli with AND/OR logic ("unwatched, unrequested, gathering dust"). Matches go into collections with a grace period before deletion, and it has storage metrics. | It's a rules tool, not an insight surface. Your page should feed it: "show me reclaimable space" leading to a rule. |
| **Overseerr / Seerr** | Request counts per user and request status. | Doesn't close the loop to "was it watched?". You own all three stages, which is your moat. |
| **Immich / Google Photos memories** | "On this day N years ago" and auto-titled story carousels. Time-anchored nostalgia drives return visits. | Not applicable to raw stats, but "1 year ago you binged *The Bear*" is a great home-page hook. |

**Key insight:** every competitor sees only half of the picture. Tautulli and Jellystat see plays but not files, requests or cost. *arr apps see files but not plays. Seerr sees requests. ArrNext owns **request, grab, file and play**, so the stats nobody else can show are the cross-domain ones: download-to-first-watch latency, request fulfilment-to-watch rate, GB per hour watched, and never-watched-since-download.

## 1. Stat catalogue

Difficulty: **E** = single GROUP BY on one table. **M** = joins or window functions. **H** = sessionisation, gaps-and-islands, or sweeps.
Data sources: **P** = play events (user, item, started, stopped, paused_ms, view_offset, duration, player, platform, decision). **F** = file info (size, codec, resolution, HDR, audio, bitrate). **M** = metadata (genres, year, language, runtime, ratings, people). **R** = requests and grabs (indexer, client, times).

### Library
| Stat | Data | Diff |
|---|---|---|
| Total size, items, episodes, runtime ("watching everything would take 214 days") | F,M | E |
| Growth over time (bytes and items added per month, cumulative) | F (`added_at`) | E (window SUM for the cumulative line) |
| Quality mix: resolution × codec × HDR (DV/HDR10/HDR10+/SDR) × audio (Atmos/TrueHD/DTS) | F | E |
| Size by library, show or season (where the TB lives) | F | E |
| Oldest and newest release, decade histogram, release-year vs added-year | M,F | E |
| Genres, original languages, countries, studios/networks | M | E (unnest arrays) |
| Ratings distribution (TMDB/IMDb) vs what's actually watched | M,P | M |
| Average bitrate per resolution; outliers (a 4K remux at 80 GB) | F | E |
| Completeness: shows with missing episodes, collections partially owned | M,F | M |

### Watching
| Stat | Data | Diff |
|---|---|---|
| Plays and hours over time (day, week, month) | P | E from the daily rollup |
| Hour × weekday heatmap (in the user's timezone) | P | E |
| Calendar heatmap (GitHub style, one cell per day) | P | E |
| Streaks: longest run of consecutive days with ≥1 play | P | H (gaps-and-islands: `date - row_number()`) |
| Binge detection: ≥3 episodes of the same show within a session (gap under 30 min) or in one day | P,M | H (LAG to start a new session when the gap exceeds the threshold, then a running SUM) |
| Show completion rate: episodes watched ÷ aired, "abandoned after S1E3" | P,M | M |
| Rewatches (same user, same item, plays at least 30 days apart) | P | M |
| Most watched (plays/hours) vs most popular (distinct users), per Tautulli's definitions | P | E |
| Peak concurrent streams, and the day it happened | P | H (event sweep: +1 at start, −1 at stop, running SUM ordered by time) |
| Platforms, devices, players; local vs remote | P | E |
| Direct play / direct stream / transcode share, with transcode reasons (codec, subtitle burn-in, bandwidth) | P,F | E |
| "Viewing age": play-weighted median release year | P,M | E |
| First and last play of the year, most-watched day | P | E |

### People
| Stat | Data | Diff |
|---|---|---|
| Per-user leaderboard (hours, plays, titles, streak) | P | E |
| Per-user profile: taste radar or genre bars vs the server average, top people, decades, languages | P,M | M |
| Compatibility between two users: Jaccard over watched titles, or cosine over genre vectors; "you both loved…" | P,M | M (materialise it; pairs grow as n²) |
| "Who watched this": avatar stack on the title page, with progress per user | P | E |
| Taste outlier: "only you watched X" | P | M |

### Value and cleanup
| Stat | Data | Diff |
|---|---|---|
| Never watched by anyone, sorted by size | F,P | E (anti-join) |
| Untouched in N months (last play older than now − N) | F,P | M |
| Largest unwatched files; reclaimable GB if deleted | F,P | E |
| GB per hour watched (and optional $/TB from a user-entered disk price) | F,P | M |
| Watched once, then never again, and large (candidates for re-grab at lower quality) | F,P | M |
| Requested but never watched by the requester | R,P | M |
| Partially watched shows taking the most space | F,P,M | M |

### Acquisition
| Stat | Data | Diff |
|---|---|---|
| Request → available latency (p50/p90) | R | E (`percentile_cont`) |
| Available → first watch latency ("watched within 24 h: 38%") | R,P | M |
| Requests fulfilled, pending, failed per user; fulfilled-then-watched rate | R,P | M |
| Sources: indexer, release group, client share; upgrade count per item | R | E |
| Upgrades over time (720p → 1080p → 4K) | R,F | M |

## 2. Visualization choices

| Stat | Chart | Why |
|---|---|---|
| Hours over time | **Area or bar with a brushable range** (stack by user or library only when there are 5 or fewer series) | Trend first. Stacks beyond 5 series become unreadable. |
| Library growth | **Cumulative area (TB)** with an "added this month" bar underneath | Reads as "growth". |
| Hour × weekday | **7×24 heatmap**, sequential single hue | The classic. Never use a rainbow palette. |
| Daily activity, streaks | **Calendar heatmap** (52×7), streaks highlighted | Instantly personal (GitHub and Letterboxd use it). |
| Disk usage | **Treemap**: library, then show, then season. Size = bytes, colour = last-watched recency (cold = blue/grey, hot = warm) | One picture answers "what's eating my disk, and is it watched?". This is the killer chart. |
| Quality mix | **Horizontal stacked 100% bar** or small **waffle**; resolution × HDR as a small **matrix** | Avoids pies. Bars compare across libraries. |
| Decades, ratings | **Histogram** or **beeswarm** of titles (dot = title, hover shows the poster) | Shows distribution and lets people explore. |
| Genre taste per user | **Diverging bars vs the server average** (or a radar for the share card only) | "You watch 3× more horror than everyone else" is the insight. |
| Request → grab → watch | **Sankey/funnel**: requested → available → watched → finished, with drop-offs | It shows the cross-domain story only ArrNext can tell. |
| Latency | **Box/strip plot** or p50/p90 tiles with a sparkline | Distributions, not averages. |
| Top titles | **Poster wall** with a rank number, hours and avatar stack | Media is visual, and posters beat bar labels. |
| Users | **Avatar leaderboard** with an inline bar | Social, compact. |
| Compatibility | **Matrix of users × users** (heatmap), click a cell for "shared favourites" posters | Scales to about 20 users. |
| Ridgeline | Hour-of-day distribution per user (one ridge per user) | Beautiful, and works for comparing night owls with morning watchers. Optional. |
| KPIs | **Stat tile + sparkline + delta vs the previous period** | Context, not naked numbers. |

**Do not:**
- **Pie-chart soup** (Tautulli and Jellystat style). Use at most one donut, for a 2–3 part split such as direct play vs transcode.
- A grid of 20 equal-weight cards. Establish hierarchy instead: one hero insight, then sections.
- Rainbow categorical palettes over 6 colours, dual axes, 3D, or legends far from the data. Label lines directly.
- Totals without comparison ("1,204 hours" means nothing; "+18% vs last year, about 50 days" does).
- Charts with no click-through. Every mark should link to the filtered list or title.
- Showing empty or low-data years. Gate the year-in-review at 10+ plays, as Letterboxd does.

## 3. Information architecture

```
/stats
  Overview (default; range: 7d / 30d / 12m / year / all; compare-to-previous toggle)
    Hero sentence ("Your server streamed 412 h this month, +12%; Sunday 9pm is peak")
    KPI row (hours, plays, active users, library TB, reclaimable TB)
    Activity: area over time + calendar heatmap
    Top posters (most watched / most popular tabs)
  Library     (treemap, growth, quality mix, decades/genres/languages, completeness)
  Watching    (hour×weekday, streaks, binges, devices, stream decisions, concurrency)
  People      (leaderboard, compatibility matrix) → /stats/users/:id profile
  Cleanup     (never watched, stale, largest unwatched, GB/hour) → "create rule" / bulk action
  Acquisition (funnel, latencies, sources, upgrades)
  Rewind      (/stats/rewind/:year[/:user]; story mode)
```

- **Global filter bar** (sticky): time range, user (admin only), library, media type. Encode it in the URL so views can be shared or bookmarked.
- **Drill-down rule:** every chart mark leads to a filtered table, and every table row leads to the title page. Title pages get a "who watched" avatar stack and a play-history mini chart.
- **Rewind / story mode:** a sequence of full-screen cards with keyboard and swipe navigation:
  1. Total time ("you watched 9.3 days")
  2. Top genre with a poster collage
  3. Top show, plus your binge record
  4. Night-owl hour
  5. Viewing age
  6. "Only you watched…"
  7. Best match with another user
  8. Top 5 poster wall
  9. Share card (PNG export at 1080×1920)

  Pre-generate it on January 1 (or on demand) and freeze the snapshot so it doesn't drift.
- **Privacy:**
  - Roles: admin sees everything. A user sees their own data plus server aggregates.
  - Cross-user visibility (leaderboards, "who watched", compatibility) needs a per-user opt-in setting ("share my activity with other users": off / anonymous / named).
  - Apply k-anonymity on aggregates: hide "most popular" breakdowns that would identify a single viewer when there are fewer than 3 viewers.
  - Exclude items in libraries flagged private, and offer a per-item "hide from history".
  - Share links expire and are opt-in, as in Wrapperr.
  - Allow history export and delete (Netflix offers both).
  - Never expose IP or location to non-admins.

## 4. Performance (Postgres)

- **Raw table:** `play_session` (one row per grouped play). Apply Tautulli's lessons: an ignore-interval under 30–60 s, merging resumed sessions within a short gap (play grouping), and a `watched` boolean at ≥85–90%.
- **Rollups:** a `play_daily(day, user_id, item_id, library_id, platform, decision, plays, seconds)` table, upserted incrementally when a session closes. Also `play_hourly_dow(user_id, dow, hour, seconds)`. Both are tiny, about users × items-touched × days. Plain tables updated by triggers or jobs beat `REFRESH MATERIALIZED VIEW` because they're incremental. If TimescaleDB is acceptable, a continuous aggregate over `time_bucket('1 day', started_at)` gives this for free. Otherwise use `date_trunc('day', started_at AT TIME ZONE tz)`. Store a server timezone, and compute per-user heatmaps in the user's zone.
- **Library snapshot:** `library_snapshot_daily(day, library_id, items, bytes, by_resolution jsonb)` taken nightly. Growth history can't be recomputed after deletions, so start snapshotting on day 1. Backfill from `added_at` where possible.
- **Materialized views** (refreshed nightly with `REFRESH … CONCURRENTLY`, which needs a unique index): `item_watch_summary(item_id, plays, users, last_played_at, total_seconds)`, which powers cleanup and popularity. `user_taste` (genre vector), `user_compat` (pairs), `streaks`, `binges`, and `rewind_snapshot(year, user_id, jsonb)`.
- **Live (no cache):** now playing, current concurrent streams, today's counters, and the "who's watching" title badge.
- **Cached:** everything ≥ day granularity, with a 5–15 min HTTP or in-process cache keyed on the filter tuple. Rewind is frozen once generated.
- **Indexes:** `(user_id, started_at)`, `(item_id, started_at)`, BRIN on `started_at` for the large raw table, and partial `WHERE watched`.
- **Expensive operations:** concurrency sweeps, sessionisation and n² compatibility run as nightly jobs and are never computed per request.

## 5. Charting library (React + Vite)

| Lib | gzip (TanStack comparison, 2026) | Beauty / control | Perf | Notes |
|---|---|---|---|---|
| **visx** | ~49 kB (xychart), modular | Highest: D3 primitives, your own styling | SVG; fine under ~5k marks | More code to write. It has treemap (`@visx/hierarchy`), heatmap, annotations and brush. |
| **Recharts** | ~157–172 kB | Decent defaults, looks generic | SVG; slows with large series | Easiest, and Jellystat uses it. No treemap polish, no calendar, no sankey quality. |
| **ECharts** | ~157–177 kB (tree-shake with `echarts/core`) | Very good, with every chart type (calendar, sankey, treemap with drill, heatmap, themeRiver) | Canvas/WebGL, handles 100k+ points | The most complete. Its non-React API (use `echarts-for-react` or a thin wrapper) is less idiomatic, and theming takes work to look bespoke. |
| **Nivo** | ~143 kB main (much more if you import everything) | Beautiful defaults: calendar, sankey, treemap, swarmplot, heatmap, chord | SVG, with canvas variants for some charts | Per-chart packages; heavy if you import widely. Excellent for the Rewind look. |
| **Observable Plot** | ~85–94 kB | Elegant, concise grammar | SVG | Not React-native (imperative mount). Great for exploration, weaker for interactive drill-down. |

**Recommendation:** use **visx as the core**: area/bar/line, heatmaps, calendar (it's a grid), streak and brush, and tiles with sparklines. This gives a distinctive, on-brand look, a small bundle, and full control of tooltips and click-through. Add **ECharts lazily imported** (`echarts/core` plus only `TreemapChart` and `SankeyChart`) for the two hard interactive charts, the disk treemap with drill and the request→watch sankey. Alternatively, use `@nivo/treemap` and `@nivo/sankey` if you prefer the SVG/React aesthetic. Code-split every stats route so the main app bundle pays nothing.

Avoid Recharts if "beautiful" is the goal. It reproduces the generic Jellystat look.

## Top 15 must-have features, ranked

1. **Disk treemap coloured by last-watched recency.** Library, then show, then season, with click-through and "reclaim N GB". Unique, and it answers the #1 admin question.
2. **Cleanup lists:** never watched, untouched in N months, and largest unwatched, with reclaimable totals and a one-click handoff to a cleanup rule or bulk delete.
3. **Hours-over-time area with range control and compare-to-previous**, plus KPI tiles with sparklines and deltas.
4. **Per-user profile page:** hours, streak, top posters, taste vs server average, calendar heatmap.
5. **Rewind / Wrapped story mode** per user and per server, with a share-card PNG and opt-in expiring links.
6. **Hour × weekday heatmap** (server and per user, timezone-correct).
7. **Calendar heatmap with longest streak.**
8. **Top titles poster wall** with Most Watched vs Most Popular (distinct users) tabs and "who watched" avatar stacks.
9. **Request → available → watched funnel (sankey)** with the per-user "requested but never watched" rate. Only ArrNext can show this.
10. **Download-to-first-watch and request-to-available latency** (p50/p90).
11. **Library composition:** resolution/HDR/codec/audio mix, size and item growth over time (nightly snapshots from day 1), and "N days to watch everything".
12. **Show completion and binge detection:** abandoned shows, binge records, finished-in-N-days.
13. **Playback health:** direct play vs transcode share and reasons, platforms and devices, peak concurrent streams.
14. **User compatibility matrix and "you both loved"** (opt-in).
15. **Privacy model:** admin vs user views, per-user sharing opt-in, k-anonymous aggregates, history export and delete, private libraries excluded.

## Sources
- Tautulli `get_home_stats` source: https://raw.githubusercontent.com/Tautulli/Tautulli/master/plexpy/datafactory.py
- Tautulli FAQ: https://docs.tautulli.com/frequently-asked-questions
- Wrapperr: https://github.com/aunefyren/wrapperr
- Jellystat: https://github.com/CyferShepard/Jellystat (package.json shows recharts)
- Streamystats: https://newreleases.io/project/github/fredrikburmester/streamystats/release/v2.15.0
- Maintainerr: https://github.com/Maintainerr/Maintainerr
- Plex Rewind 2025: https://www.plex.tv/blog/2025-plex-rewind/
- Letterboxd Pro: https://letterboxd.com/about/pro/ , https://letterboxd.com/about/faq/
- Trakt app listing (VIP year/month in review, all-time stats): https://apps.apple.com/us/app/id1514873602
- Spotify Wrapped design: https://fastcompany.com/91650768/spotify-wrapped-2026-inside-the-design , https://uxdesign.cc/why-is-spotify-wrapped-so-popular-5c503e79a3ee
- Bundle sizes: https://tanstack.com/charts/latest/docs/comparison
