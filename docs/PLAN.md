# MUSE — Product & Technical Plan

> **Design note, kept for its reasoning.** This is a plan written before the work it describes; it is not a guide to Muse 360 as it is today. For that, start at [the documentation index](README.md).

_Product name: **MUSE** (trademark search still to do). Audit date: 2026-12-07._

## 1. Context

Sonarr (TV), Radarr (movies), Lidarr (music) and Seerr (requests, successor of the archived Overseerr) are four separate apps with four UIs, four databases, and four copies of the same settings. They're powerful but slow to use, and their quality system requires users to paste thousands of community-maintained regexes (TRaSH Guides ships ~2,800 regex conditions, and three separate sync tools — Recyclarr, Profilarr, Notifiarr — exist just to manage them).

**Decision:** build a new app from scratch — not a fork — that replaces all four, imports their libraries and settings, defaults to PostgreSQL, uses our own TheTVDB-based metadata feed (with attribution), and makes the UI the headline feature.

**Clean-room rule:** Sonarr/Radarr/Lidarr are GPL-3.0. Nobody copies their code, SQL, or UI. The audit below records *behaviour and data shapes* only (needed for importers). Seerr is MIT but we still write fresh code. Avoid packages that are ports of *arr code (e.g. `@ctrl/video-filename-parser` is a port of the *arr parser).

---

## 2. Audit summary — what the incumbents do

### 2.1 Feature inventory (union of all four apps)

| Area | Sonarr (TV) | Radarr (Movies) | Lidarr (Music) | Seerr (Requests) |
|---|---|---|---|---|
| Library entity | Series → Seasons → Episodes (keyed by TVDB; episodes matched by S/E number) | Movie + separate MovieMetadata (keyed by TMDB), Collections | Artist(+Metadata) → Album (release group) → Release → Medium → Track (MBIDs, keeps `Old*Ids`) | Media (keyed by TMDB) + Season availability |
| Monitoring | All/Future/Missing/Existing/FirstSeason/LastSeason/Pilot/Recent/Specials/None, Season Pass | Monitored + Minimum Availability, collection monitoring | All/Future/Missing/Existing/Latest/First/None, new-item monitoring, one monitored release per album | — |
| Series types / numbering | Standard / Daily / Anime, scene numbering, absolute numbering | Editions | Metadata profiles (primary/secondary types, release status) | — |
| Search | RSS sync, auto search, interactive search, release push, wanted (missing/cutoff unmet) | same | same + AcoustID fingerprinting | — |
| Decision engine | ranking: Quality → CF score → protocol → episode count → indexer priority → peers/age → size | same minus TV parts | same + album distance scoring | — |
| Quality | global quality definitions (size min/max/preferred), quality profiles w/ cutoff, custom formats with scores, min/cutoff/min-upgrade format score | same + profile language | MP3/AAC/FLAC/ALAC/etc. (no DSD) | 4K vs standard tiers only |
| Custom format conditions | ReleaseTitle (regex), ReleaseGroup (regex), Language, IndexerFlag, Source, Resolution, Size, ReleaseType | + Edition (regex), QualityModifier, Year | ReleaseTitle, ReleaseGroup, Size, IndexerFlag | — |
| Other profiles | Delay profiles (protocol delays, bypass rules), Release profiles (must/must-not contain, `/regex/`) | same | + Metadata profiles | Override rules (user/genre/language/keyword → profile/folder/tags) |
| Indexers | Newznab, Torznab, TorrentRSS and site-specific indexers | same | same | — |
| Download clients | qBittorrent, Transmission, Deluge, rTorrent, Flood, Aria2, uTorrent, Vuze, Hadouken, DownloadStation, Freebox, SABnzbd, NZBGet, NzbVortex, Blackhole, Pneumatic, (rqbit in dev) | same | same | (via Sonarr/Radarr) live progress |
| Import & rename | manual import, rename preview, recycle bin, naming tokens (title/season/episode/air date/quality/MediaInfo/CF/IDs) | movie tokens, editions, collection | AcoustID, tag writing, retag, Hungarian-algorithm track matching | — |
| Import lists | AniList, IMDb, MAL, Plex Watchlist/RSS, Simkl, Trakt, RSS, other instance | + TMDb lists/company/keyword/person, StevenLu, CouchPotato | Last.fm, Spotify, MusicBrainz series, Headphones | Plex watchlist → auto-request |
| Notifications | ~25 agents (Discord, Telegram, Apprise, ntfy, Gotify, Pushover, Email, Webhook, Plex/Emby/Jellyfin/Kodi library update, Trakt…) | same | same + Subsonic | ~10 agents + web push, per-user targets |
| Media server | Plex library partial scan, Plex metadata files | same | Plex partial scan only | Plex/Jellyfin/Emby login, library scan, GUID matching (plex://, tmdb, tvdb, imdb, HAMA/anidb), availability sync, watchlist |
| Users | single admin (OIDC in dev) | same | same | Plex/Jellyfin/Emby/local users, 28-bit permission bitmask, quotas, auto-approve tiers |
| Discovery | — | — | — | Trending/popular/upcoming sliders, genres, studios, networks, keywords, streaming services, custom sliders |
| Requests | — | — | — | per-season TV, 4K tier, quotas, approval, anime routing, blocklist by tag |
| Issues | — | — | — | video/audio/subtitle/other issues with comments |
| Ops | calendar + ICS feed, queue, history, blocklist, health checks, backups, ~30 housekeeping jobs, API v3 | same | API v1 | job scheduler, OpenAPI |

### 2.2 Top pain points (evidence from issue trackers)

- **Quality/CF:** existing file score recomputed from renamed filename → download loops (Sonarr #5598); no score breakdown (Sonarr #4693); size limits global not per profile (Sonarr #613); no indexer condition (Radarr #6697); confusing grouping rule (OR within a condition type, AND across types unless "Required"); quality always outranks score.
- **Library:** no multiple versions of same item (Sonarr #4551 +115, Radarr #1910 +72); anime ordering/season search (Sonarr #6495 +176); stalled downloads undetected (Sonarr #958); delete doesn't remove torrent (Radarr #3918); slow, opaque library import (Radarr #5579); no retention rules (Sonarr #314).
- **Metadata:** "series removed from TheTVDB" fixed manually in the proxy; Sonarr hard-deletes episodes missing upstream by S/E number; Seerr's unique `tvdbId` column breaks requests when TMDB merges a show (Seerr #3745, fix PR still open); Lidarr metadata proxy outages (#5498).
- **Requests/auth:** OIDC is Seerr's #1 request (#183, 225 👍); music requests (#96); single-episode requests; parental controls; calendar; subpath hosting; watchlist sync needs each user's Plex token.
- **Music:** single-file+cue albums (#515), track-level wanting (#3047), aliases, multiple editions of an album.

---

## 3. Language & stack decision

**Recommendation: TypeScript end-to-end** (Node 24 LTS backend, React frontend, shared types), with a Rust escape hatch via `napi-rs` only if profiling proves a hot path needs it.

| Criterion | TypeScript | Rust | (plain JS) |
|---|---|---|---|
| UI is the standout feature | Same language & types as the UI; one team ships features end-to-end | UI still TS; two languages, two toolchains | No types — rejected |
| Where *arr slowness actually comes from | SQLite locks, loading whole library into the browser, timed full rescans — all fixed by design, not by CPU speed | Faster CPU we don't need for an IO-bound daemon | — |
| Release-name parser | Must be written from scratch in any language (no mature non-Python parser except *arr's own GPL one) | same | — |
| Self-hosted precedent | Immich (121k★, TS/NestJS), Seerr, Maintainerr, cross-seed | rqbit; few apps of this shape | — |
| Contributor pool / velocity | Largest | Smaller, slower iteration | — |
| Download-client libs | `@ctrl/qbittorrent` etc. (thin; we'll write our own thin clients anyway, SABnzbd has none in any language) | `qbit-rs` | — |

**Stack**
- **Server:** Node 24, Fastify (HTTP + WebSocket/SSE), Kysely (typed SQL, raw-SQL friendly), PostgreSQL 17, `pg-boss` (job queue in Postgres — no Redis), `zod` for API contracts → generated OpenAPI.
- **Web:** React 19 + Vite SPA with hash routing (works under any subpath — a Seerr pain point), TanStack Router (Query/Virtual added with the API), plain CSS custom-property tokens in `apps/web/src/app.css`, system font stack (SF Pro / Google Sans), living-room TV look (Apple TV / Google TV) with Seerr request flow, PWA + web push later.
- **Packaging:** one Docker image (server serves the SPA) + `compose.yaml` with Postgres; optional all-in-one image with embedded Postgres for NAS users.
- **Monorepo:** `apps/server`, `apps/web`, `apps/feed` (metadata service, now in the private muse-aggregator repo), `packages/parser`, `packages/importers`, `packages/shared` (types/schemas).

---

## 4. Architecture

```
            ┌───────────── project-hosted ─────────────┐
TheTVDB ───▶│  Metadata Feed (apps/feed)               │
TMDB* ─────▶│  ingest → identity resolution → change   │──▶ /lookup, /changes?cursor=
MusicBrainz▶│  stream (Postgres)                       │
            └──────────────────────────────────────────┘
                              │
          ┌──────────── user's server (one container) ───────────┐
          │ API + SSE │ Jobs (pg-boss) │ Scanner (fs watch)       │
          │ Parser │ Decision engine │ Indexer & client adapters  │
          │ Plex/Jellyfin/Emby │ Requests & users │ Importers     │
          │                  PostgreSQL                           │
          └───────────────────────────────────────────────────────┘
                              │
                        React SPA / PWA
```

**One media model for everything:** `work` (movie | series | artist | album) with child `unit`s (season/episode, track) and `file`s. Requests, monitoring, quality, history, issues all hang off `work`, so TV, movies and music share every screen and setting — the user configures indexers, clients, quality, notifications **once**.

**Identity:** every `work`/`unit` gets our own stable UUID. External IDs live in `external_id(provider, value, status: current|redirected|deleted, redirect_to, seen_at)` — never as unique columns. This is the core fix for the duplicate problem (see §6).

---

## 5. Problem 1 — Quality without confusion or regex

**Replace** "quality definitions + quality profile + custom formats + scores + cutoff + min-upgrade score + delay profiles + release profiles" **with one concept: a Quality Target.**

1. **Parser produces structured facts.** `packages/parser` turns any release/file name (+ MediaInfo after download) into typed attributes: resolution, source (WEB-DL/WEBRip/Bluray/Remux/HDTV/…), video codec, HDR format (HDR10/HDR10+/DV profile), audio codec/channels/Atmos, languages, streaming service, edition, release group, repack/proper, season pack, 3D, hardcoded subs, etc. Backed by a large fixture corpus (thousands of real names → expected attributes) as the test suite.
2. **Targets are built from plain controls, not regex.**
   - Pick a preset: *Best 4K HDR*, *1080p Balanced*, *Small & Fast*, *Archive (Remux)*, *Anime*, *Lossless Music*, *Portable Music*.
   - Adjust with chips/sliders: acceptable resolutions, preferred sources, HDR/DV must/prefer/avoid, audio prefs, codec prefs, **size budget per hour of runtime (per target, not global)**, languages (incl. "original language"), release-group trust (Trusted / Neutral / Blocked lists, autocompleted from parsed groups), indexers (allow/prefer/avoid).
   - Every control is **Must / Prefer / Avoid / Never** — no numeric scores exposed by default.
   - Upgrade policy in words: "Keep upgrading until **1080p WEB-DL from a trusted group**, stop after **30 days**".
   - Usenet/torrent delay is a toggle inside the target ("Wait up to 2h for a better release"), not a separate profile type.
3. **Explainability everywhere.** Each release in search results shows a one-line verdict + expandable breakdown ("Chosen because: 2160p ✓, DV ✓, trusted group ✓; lost 1 point: larger than budget"). Each library file shows what it scored and what would beat it. A **"Test this target"** panel replays it against the last N releases seen and the current library before saving.
4. **Fixes baked in:** parsed attributes are stored at import time (never re-derived from a renamed file → no loops); ordering of criteria is a drag-sortable list (quality-first or preference-first is the user's choice); indexer is a first-class condition; multiple versions per item allowed (e.g. 4K + 1080p) by assigning more than one target.
5. **Escape hatch:** Advanced → "Custom rule" accepts a pattern (with a live tester) for the rare case the parser lacks a tag. Unknown tags users write rules for are reported (opt-in) so the parser can learn them.
6. **Curated knowledge ships as data:** attribute dictionaries (streaming-service tags, HDR naming variants) are versioned data packs delivered through the feed, updated without app releases. Written by us. MUSE ships no named release groups; admins add their own.
7. **Import:** Sonarr/Radarr custom formats are fingerprinted — recognisable ones (resolution, source, HDR, x265, streaming services, group lists) map to target controls; anything unrecognised becomes a flagged Custom rule for review. Quality IDs are translated per source app (Sonarr and Radarr reuse IDs 13/20/21/22 for different qualities).

---

## 6. Problem 2 — Metadata churn and duplicate listings

**Feed service (project-hosted) does the hard work once, for everyone.**

**Two source tiers (both built):**

| Tier | Sources | License | Role |
|---|---|---|---|
| Open baseline (always on) | Wikidata (CC0) for ID spine + movies; TVmaze (CC BY-SA 4.0, ~92k shows) for TV episodes; Wikipedia (CC BY-SA) for overviews; MusicBrainz (CC0); anime-offline-database (ODbL) for anime ID mapping | Redistributable; feed's open layer published CC BY-SA with attribution | Works with no commercial licenses; fallback if a licensed source is down or revoked |
| Licensed (applied for, expected) | TheTVDB v4 (project license), TMDB (agreement) | Per agreement terms | Primary TV/movie metadata and artwork once approved; open tier fills gaps and cross-checks IDs |

Every record stores which source supplied each field, so licensed fields can be withheld from the open export and switched off if terms change. IMDb datasets (non-commercial, no redistribution) are never put in the feed. The aggregator can import them (`IMDB=on`, apps/aggregator/src/imdb.ts) but stays off until IMDb grants permission to serve them to MUSE installs.

- **Ingest**
  - TheTVDB v4 `/updates?since=` every 5–10 min, checkpointed per entity type. Must never fall >90 days behind (API limit) — alert at 7 days; full re-crawl tool exists for recovery.
  - TMDB `/changes` (movie/tv/person, 14-day max window) daily + the daily ID export files diffed day-over-day: an ID missing from the export is a *deletion candidate*.
  - TVmaze `/updates/shows` (hourly), Wikidata weekly dump + recent-changes stream (merges appear as redirects).
  - MusicBrainz via a self-hosted mirror on the Live Data Feed (hourly), including MBID redirect tables.
- **Identity resolution**
  - TVDB deletes with `mergeToId` → recorded as **redirect**, not delete. TMDB/MusicBrainz redirects detected by "requested ID ≠ returned ID".
  - Duplicate clustering: cross-provider IDs (IMDb ↔ TMDB ↔ TVDB), normalised title + year + network/studio + episode-count similarity. Clusters pick a canonical record; the client only ever shows one card.
  - Episodes are identified by provider episode ID with multiple orderings (aired, DVD, absolute, scene) as first-class data — never by "S01E05" alone.
- **Churn damping**
  - Deletions enter **quarantine for 7 days** (configurable) before clients are told; TVDB often deletes and recreates. Re-appearance cancels the delete.
  - Edits are batched and only user-visible fields trigger client events.
- **Client protocol:** `/changes?cursor=` returns typed events — `updated`, `redirected(old→new)`, `merged(dupe→canonical)`, `deleted`, `reordered`. Clients apply incrementally; no more 30-day blind full refreshes.
- **Client behaviour:**
  - Redirect/merge → re-point automatically; if both records are in the library, merge them (files, history, requests, issues) and log it in an activity feed the user can undo.
  - Delete → never touches files; item moves to a **"Needs attention"** inbox with suggested re-matches (by IMDb ID, title/year) and one-click fix.
  - Episodes gone upstream are marked *orphaned*, not deleted.
- **Licensing:**
  - TheTVDB and TMDB API access granted (Dec 2026). Before the feed redistributes TVDB/TMDB content, confirm the grant terms cover redistribution through our feed (TVDB: project license vs user-supported key; TMDB: commercial/redistribution clause). Until confirmed, installs call the providers directly with the project keys and the feed shares only ID mappings and change signals.
  - Attribution in the UI: "Metadata provided by TheTVDB" + link; TMDB logo + "not endorsed or certified by TMDB"; TVmaze, Wikidata/Wikipedia, MusicBrainz credits on an About/Credits page.
  - If TMDB terms don't allow feed redistribution: each install calls TMDB directly with the project key, caches ≤6 months; feed shares only ID mappings and change signals.
  - MusicBrainz core data is CC0; replication access token required; respect 1 req/s for any live API calls.
  - Artwork: no open poster source exists — artwork comes from the licensed tier (or per-install TMDB/Fanart.tv) only.

---

## 7. Problem 3 — Better UI and function, feature by feature

**Design principles:** one app, one search box (⌘K) for library + discover + indexers + settings; poster-first browsing like Seerr, dense table mode for power users; everything virtualised (100k episodes scroll at 60fps); server-side pagination/filtering only; live updates over SSE (no refresh buttons); every destructive action undoable; plain-language copy, no jargon ("Cutoff unmet" → "Can be upgraded"); keyboard-first; mobile PWA with full feature parity; WCAG AA, real colour-blind palettes.

| Feature | Today | MUSE — UI | MUSE — function |
|---|---|---|---|
| Library browse | Separate apps; whole library loaded into browser | Unified Movies / TV / Music tabs, poster grid ↔ table, saved views, faceted filters | Server-side pagination, Postgres full-text + trigram search |
| Item detail | Dense forms | Seerr-style hero page: availability, files, quality verdict, requests, issues, history on one page | Multiple versions per item (4K + 1080p) |
| Monitoring | 12 presets, Season Pass page | Visual season/episode timeline: click to toggle, "monitor future only" chip | Per-episode/track monitoring; single-episode requests |
| Add / discover | Seerr for discovery, *arr for adding | Discovery *is* the add flow; one click = request or add depending on role | Same pipeline for admins and requesters |
| Requests | Separate app | Built-in, with inline quota and status timeline | Roles + scopes instead of 28-bit mask; parental controls (rating caps per user) |
| Search (interactive) | Long release table | Ranked cards with verdict line, grouped duplicates, filters by attribute | Explains rejections in plain language |
| Search (automatic/RSS) | Opaque | "Activity" stream showing what was considered and why | Backoff per indexer; stall detection and auto-retry with alternative release |
| Queue / downloads | Separate pages per app | One queue across TV/movies/music with progress, ETA, stall warnings | Remove torrent + data on delete (optional); hardlink-only mode |
| Import / rename | Manual import modal | Drag-to-match UI, rename preview diff before applying | Filesystem watcher instead of timed rescans; import only changed paths |
| Quality | CF + scores + regex | Quality Targets (§5) | Stored attributes, per-target size budgets |
| Indexers | Per app, or Prowlarr | One place; Prowlarr supported as a source | Health/latency stats per indexer |
| Download clients | Per app | One place, connection test with exact error | Thin native clients incl. SABnzbd, NZBGet, qBittorrent, Transmission, Deluge, rTorrent |
| Calendar | Per app + ICS | Unified week/month/agenda across all media | ICS per user and per filter |
| Plex | Partial scan + Seerr scanning | Plex login, library health page (unmatched items, wrong agent) | Webhooks + partial refresh by path; GUID matching incl. plex://, imdb, tmdb, tvdb, HAMA; watchlist sync without per-user tokens where Plex allows |
| Jellyfin / Emby | Seerr only | Same as Plex (phase 5) | Same model |
| Notifications | ~25 agents per app | One page, per-user routing, message templates with preview | Apprise + webhook + native top 6 (Discord, Telegram, ntfy, Pushover, email, web push) |
| Music | Lidarr's complex model | Album-first browsing, edition picker, track-level wanting | MBID aliases, cue+single-file albums, AcoustID |
| Anime | Scene numbering pain | Ordering switcher (aired/absolute/DVD) per series | Orderings as first-class feed data |
| Retention | None | "Keep for N days after watched" rules with preview | Uses Plex watch state |
| Issues | Seerr | Same, linked to file and release that caused it | "Replace this file" action |
| Health | Per-app health page | Single "Needs attention" inbox (metadata orphans, failed imports, unhealthy indexers) | Each item has a fix button |
| Auth | Forms/basic; Seerr Plex/Jellyfin | Plex, Jellyfin, local, **OIDC from day one** | Subpath hosting, API keys per user |
| Backups | Zip of SQLite | One-click backup/restore | `pg_dump` + config, scheduled |

---

## 8. Importers (`packages/importers`)

| Source | Method | Notes |
|---|---|---|
| Sonarr v3/v4 | API v3 **plus** backup zip or DB connection | API masks indexer/client secrets (`********`) — read them from backup/DB or prompt; translate quality IDs; keep TvdbId/TvMaze/IMDb as aliases |
| Radarr v4–v7 | same | Movies + collections + exclusions; Radarr quality-ID table differs from Sonarr's |
| Lidarr | API v1 + backup/DB | Preserve `Old*Ids` as aliases; metadata profiles → target filters |
| Seerr / Overseerr | SQLite/Postgres DB + `settings.json` | Users, requests, issues, watchlists, blocklist, override rules; detect Overseerr vs Seerr — status `6` means *deleted* in Overseerr but *blocklisted* in Seerr |

Every import: **dry-run preview** (counts, conflicts, unmapped custom formats) → apply → re-runnable and idempotent. Optional **side-by-side mode**: read-only sync from old apps so users can trust MUSE before switching off the originals.

---

## 9. Roadmap

| Phase | Scope | Exit criteria |
|---|---|---|
| 0 — Foundations (4–6 wks) | Licensing (TVDB, TMDB), name/trademark check, monorepo, Postgres schema, parser + fixture corpus, design system | Parser ≥98% on corpus; license agreements in place |
| 1 — Library (6–8 wks) | TV + movies library, fs scanner, Plex login/sync, Sonarr/Radarr importers, browse + detail UI | Import a real 5k-series / 3k-movie library in <5 min |
| 2 — Acquisition (8 wks) | Indexers, download clients, Quality Targets, decision engine, queue, rename/import, calendar | End-to-end grab → import → Plex refresh |
| 3 — Requests (6 wks) | Discovery, requests, users/roles/OIDC, quotas, notifications, issues, Seerr importer | Seerr feature parity for Plex users |
| 4 — Music (8 wks) | Artist/album/track model, MusicBrainz mirror in feed, AcoustID, Lidarr importer | Lidarr library imported and managed |
| 5 — Breadth | Jellyfin/Emby, retention rules, multi-version polish, public API v1 | — |

Feed service is built alongside Phases 0–2 (TV first, movies second, music in Phase 4).

---

## 10. Verification

- **Parser:** fixture corpus in CI; accuracy reported per attribute; regression gate.
- **Importers:** CI spins up real Sonarr/Radarr/Lidarr/Seerr containers with seeded libraries, imports, and asserts counts, monitoring state, and target mapping.
- **Feed:** replay recorded TVDB/TMDB update streams with known merges/deletes; assert redirects, quarantine and merge outcomes.
- **Performance budgets:** 100k-episode library — first paint <1s, API p95 <100ms, scroll at 60fps (Playwright traces).
- **E2E:** Playwright against the compose stack with mock indexer + qBittorrent + Plex.

### Development keys (project TVDB + TMDB keys granted Dec 2026)

Seerr hard-codes its own project TMDB and TVDB keys in source (`server/api/themoviedb/index.ts`, `server/api/tvdb/index.ts`) and its Cypress CI calls the live APIs. We follow the same *pattern* with **our own keys — never Seerr's** (they're issued to Seerr; reusing them breaks both providers' terms and risks getting Seerr's keys revoked).

- **Keys:** `TMDB_API_KEY` and `TVDB_API_KEY` in a git-ignored `.env` locally and in CI secrets — never in source until release builds.
- **Tests don't hit live APIs:** record real responses once into `fixtures/` (scrubbed of keys) and replay them in unit, integration and e2e tests. One nightly smoke job calls the live APIs with keys from CI secrets to catch upstream changes.
- **Release builds:** after approval, ship the project key compiled in (as Seerr does) with a settings override so users can use their own key.

---

## 11. Open decisions

1. Trademark search for "MUSE" before public launch.
2. Who hosts and pays for the metadata feed. (TVDB and TMDB API access granted Dec 2026; redistribution scope to confirm.)
3. Music in v1 or post-launch (currently Phase 4).
