# Plex integration and analytics: plan

> **Design note, kept for its reasoning.** This is a plan written before the work it describes; it is not a guide to Muse 360 as it is today. For that, start at [the documentation index](README.md).

Research done 2026-12-08. Full reports:
- [research/tautulli.md](research/tautulli.md): how Tautulli records plays, its schema, its stats, and what to avoid.
- [research/plex-api-and-seerr.md](research/plex-api-and-seerr.md): plex.tv sign-in, servers, Seerr's user model, library sync, partial scans, sources of play history.
- [research/analytics.md](research/analytics.md): stats worth showing, chart choices, page layout, Postgres performance, chart libraries.

## What already exists

- plex.tv PIN sign-in, server list, friends list: `packages/mediaserver/src/plex.ts`.
- Plex sign-in limited to the owner and people they share with; the first user becomes admin: `apps/server/src/auth.ts:151`.
- Library sync every 6 hours, matched to our titles by guid: `syncMediaServers` in `apps/server/src/routes-mediaserver.ts`.
- Partial scan after every import: `refreshHook` → `refreshMediaServers` → `refreshPath` (`apps/server/src/acquire.ts:724`, `folder-import.ts:129`).
- Webhook: `library.new` queues a sync; `media.scrobble` adds 1 to `work.metadata.watch`.
- Already in `PlexServer` but nothing calls them: `sessions()`, `allEpisodes()`, `watchState()`, `users()`.

## Gaps

- No invites; no way to link a Plex account to an existing local user.
- Play counts are one number per title (`work.metadata.watch`), with no per-user history.
- Unmatched Plex items are only counted, never stored. Episodes are never synced.
- No path mapping, so the partial scan only works when Plex sees the same folder paths we do.
- No charts or chart library in the web app.

## Plan

### 1. Users and invites (Seerr-style)
Built: invite links, accepting with a password or Plex, linking and unlinking Plex on your own account, setting your own password, importing Plex friends and Home users, linking by matching email, and Plex sign-in no longer taking over a local account with the same username. Also built: emailing invites through the email channel, an `identity` table (Plex, Jellyfin and single sign-on accounts per person, kept in step with `app_user.plex_id`/`jellyfin_id`/`oidc_sub`, which stay the join keys), Plex tokens (and the keys and passwords in media server, indexer, download client and notification settings) encrypted with a key kept outside the database, Plex JWT tokens (per-person Ed25519 key, 7-day tokens renewed automatically) with the legacy token pinged daily as the fallback, and Plex avatars served from MUSE's image cache.

- Invites: a single-use invite link or email. Someone without a Plex account gets a local account with a password.
- An identity table: user, provider, Plex id/uuid, encrypted token, token kind, expiry. A signed-in user can link their Plex account later. A Plex account already linked to someone else is refused.
- Import Plex friends and Home users with their avatars, including managed Home users with no email (Seerr drops them). Serve avatars through our own cache.
- Optional: Plex's newer JWT device sign-in (7-day tokens that refresh themselves), with a daily `/api/v2/ping` keep-alive for legacy tokens.

### 2. Servers and new-download scans
Built: Plex servers are added by machine ID with every address kept, failover to the best address that answers (fetching the current list from plex.tv), folder mappings per server with suggestions and a Folders panel, scans collected for 5 s with repeats dropped, and a whole-library scan plus a Needs attention note when a folder is outside every Plex library. Jellyfin and Emby library folders are listed in the Folders panel too.

- Store every connection from `/api/v2/resources`, test them in parallel against `/identity`, and fall back to the next one when one fails (local plex.direct HTTPS, then local, then remote, then relay). Allow a manual URL override.
- **Path mappings** (MUSE path → Plex path), suggested from files we already know about. Match the mapped path to a library location by longest prefix.
- Combine and slightly delay `refresh?path=` calls per server. If no library location matches, refresh the whole section.

### 3. Copy of each Plex library
Built: `media_item` with every movie, show and Plex episode, matched or not; episodes matched through their show; full sync every 6 h, quick sync of changed Plex libraries every 15 min and after `library.new`; an Unmatched panel per server to match by hand or ignore. Websocket `timeline` events (an item finished processing or deleted) trigger a quick sync a minute later.

- A `plex_item` table per server: rating key, type, parent, guids → tmdb/tvdb/imdb, `match_status`. Unmatched rows are kept so they can be matched by hand.
- Sync episodes.
- A nightly full pass (skip sections whose `updatedAt` hasn't changed), `addedAt`/`updatedAt` checks every few minutes, and live `timeline` events from the websocket.

### 4. Play history
Built: live recording from the websocket plus a 30 s poll, plays worked out by views (merge within 6 h, 90% finished, skips don't count), Plex history import, watcher faces and Watch history on each title, a History page with what's playing now, opt-in sharing, and clean-up rules reading real plays. Also built: Jellyfin and Emby plays (their `/Sessions`, polled every 30 s and on webhooks), and the end credits as the finish line (Plex credits markers, Jellyfin outro segments; 90% when there are none).

- Listen to `/:/websockets/notifications` (`playing`, `timeline`, `activity`). Poll `/status/sessions` every 30–60 s as a backup, and on reconnect.
- Store each state change (state, position, time, transcode details), keyed on **our** title/episode IDs, with `server_id` and user. Work out plays from these at query time with window functions, so changing the merge rules or the watched threshold (default 90%, or the credits marker) needs no rewrite.
- Close sessions with the last time and position we saw, not the reconnect time.
- **Day-one import** of `/status/sessions/history/all`, mapping `accountID` through `/accounts`, marked `source = 'plex_history'` with durations as estimates.
- Watcher profile icons on every title. Replace `work.metadata.watch` in the cleanup rules with real history.
- Webhooks stay optional (they need Plex Pass) and are deduplicated against the live feed.

### 5. Analytics page
Built: a nightly library snapshot, `/api/stats`, and a Stats page (in the top bar) with period-over-period totals, hours per day, weekday × hour heatmap, a year calendar with streaks, a poster wall of the most watched with watcher faces, people, movies vs TV, biggest binge, download-to-first-watch, playback (direct play/stream/transcode, players, peak streams), library composition, resolutions and growth, disk space by last watched with clean-up lists, requested-but-unwatched titles, filters by range and person, and a Rewind story for your year. Charts are hand-built SVG and HTML, so no chart library. Also built: the request → download → watch flow, whose tastes match (titles in common), per-person profiles (pick a person: their face, all-time numbers and every chart for them), and breakdowns by person hidden from non-admins when fewer than 3 people are visible.

- **Start a nightly library snapshot early.** Library growth history can't be rebuilt after files are deleted.
- Daily totals updated as each play ends. Heavy stats (streaks, binges, how similar users' tastes are, Rewind) run nightly. Bucket by day and hour in each viewer's timezone.
- **Stats only we can show**, because we hold requests, downloads, files and plays:
  - a disk usage chart coloured by when each item was last watched, with "reclaim N GB"
  - lists of never-watched and stale titles that go straight to a cleanup rule
  - download-to-first-watch time
  - titles requested but never watched by the person who asked
  - a request → download → watch flow chart
- **Then:** hours watched over time with comparison to the previous period, watching by hour × weekday, a calendar with streaks, a poster wall of top titles with watcher icons, per-user profiles, playback health (transcodes, devices, peak streams), and a Rewind story mode.
- **Privacy:** admins see everything; users see their own history plus server totals. Showing your history to others is opt-in. Breakdowns covering fewer than 3 people are hidden.

## Open decisions
- Chart library: decided against one. The Stats page draws its charts in SVG and HTML (a few hundred lines), keeping to the no-new-dependencies rule.
- Whether viewing history is visible to other users by default: decided no. Each person opts in under Settings, Your account.
