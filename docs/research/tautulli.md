# Tautulli research: Plex play history and analytics

Source: shallow clone of github.com/Tautulli/Tautulli at v2.19.2 (2026-12-07). All paths are relative to the repo root. Statements marked **[Plex API, not in Tautulli]** come from Plex API knowledge, not from Tautulli's code.

## 1. How it collects play data

**Websocket first, polling only to bootstrap.** `plexpy/web_socket.py` connects to `ws(s)://PMS/:/websockets/notifications` (lines 153-189). Before it can JSON-parse a frame it byte-filters for `"playing"`, `"timeline"` and `"reachability"` (line 268). Events are routed like this:
- `playing` -> `PlaySessionStateNotification[0]` -> `ActivityHandler.process()`
- `timeline` -> `TimelineHandler`, which only drives the "recently added" queue
- `reachability` -> server up/down

There is no longer a periodic `/status/sessions` poll. `activity_pinger.check_active_sessions()` reads `/status/sessions` (`pmsconnect.py:106`). It runs once when the websocket starts (`web_socket.start_thread`) so it can close sessions that ended while Tautulli was offline. `MONITORING_INTERVAL` survives in config as a legacy setting. When the socket disconnects, `set_temp_stopped()` stamps every open session.

**State machine** (`plexpy/activity_handler.py`, `process()` lines 300-389):
- **New session.** An unknown `sessionKey` whose state is not `buffering` triggers `on_start`. That re-fetches `/status/sessions`, skipping cache, to get the full user, player and stream detail. DLNA starts are re-checked after one second because DLNA browsing creates phantom sessions. The handler then writes a row to the temp `sessions` table and arms a 5-minute `force_stop_stream` watchdog. Every later event re-arms it.
- **Transitions** are detected by comparing the websocket `state` with the stored `sessions.state`:
  - `paused` -> `on_pause`, which sets `last_paused`.
  - `playing` with `last_paused` set -> `on_resume`.
  - `stopped` -> `on_stop`.
  - `error` -> `on_error`.
  - `buffering` -> `on_buffer`, which increments `buffer_count` and notifies after `BUFFER_THRESHOLD` with a `BUFFER_WAIT` cooldown.
  - Plex flips between paused and buffering, so a pause that already has `last_paused` set does not fire again.
- **Pause accounting.** `activity_processor.set_session_last_paused` (lines 637-649) adds `now - last_paused` into `paused_counter` in one UPDATE.
- **Throttling.** While playing or paused, the full session row is rewritten at most every 60 seconds. The `stopped` column doubles as "last updated".
- **Item change without a stop** (old PHT clients). If `ratingKey` or `guid` changes on the same sessionKey, the handler force-stops and restarts the session.
- **Transcode change.** A change in `transcodeSession` triggers `on_change`.
- **Near-end snap.** In `on_stop`, if the remaining time is 10 s or less, `view_offset` is set to `duration`.
- **Markers.** `check_markers` fires intro, credits and commercial events from Plex markers, scheduling exactly at the marker offset because events arrive about every 10 s.

**Watched decision** (`helpers.check_watched`, `helpers.py:1734`):
- Default thresholds are `MOVIE_WATCHED_PERCENT`, `TV_WATCHED_PERCENT` and `MUSIC_WATCHED_PERCENT`, each 85% (`config.py:156-198`). Clips use the TV threshold.
- `WATCHED_MARKER` modes: 1 = final credits marker, 2 = first credits marker, 3 (default) = `min(percent threshold, first credits marker)`, 0 = percentage only.
- Watched is a live flag (`sessions.watched`) used for notifications. In history it is recomputed at read time: `datafactory.get_datatables_history` (about lines 340 and 535-556) derives `percent_complete = view_offset / duration` and buckets `watched_status` into 0, 0.25, 0.5, 0.75 or 1.

**Write and filter at stop** (`activity_processor.write_session_history`, line 175):
- Only `movie`, `episode` and `track` items with numeric ratingKeys are logged.
- `real_play_time = stopped - started - paused_counter`.
- Movies and episodes under `LOGGING_IGNORE_INTERVAL` (default 120 s) are dropped. Tracks under 15 s are treated as skipped.
- Per-user and per-library `keep_history` switches apply.
- Metadata is re-fetched from PMS at stop. If that fetch fails, nothing is written and the write is retried every 30 s up to `SESSION_DB_WRITE_ATTEMPTS`.
- The history, media_info and metadata inserts run in one transaction.

**Grouping and resume merging** (`activity_processor.group_history`, lines 485-571):
- Every row gets a `reference_id`. For a new play, Tautulli looks at the previous row for the same user and ratingKey. It sets the new row's `reference_id` to the previous row's `reference_id` when:
  1. the previous play was **not** watched (judged with its own duration and markers), and
  2. the new `view_offset` is at least the previous one, and
  3. the guids match.
- There is **no time window**: a resume days later still merges.
- Live TV merges by guid within 24 h.
- Reports use `GROUP BY reference_id` when `GROUP_HISTORY_TABLES=1` (the default) and `GROUP BY id` otherwise. `regroup_history()` rewrites every row after setting changes.
- A separate `sessions_continued` table (`user_id`, `machine_id`, `media_type`, `stopped`) only flags "continued session" for notifications (`NOTIFY_CONTINUED_SESSION_THRESHOLD`).

**Transcode capture** (`pmsconnect.get_session_each`, lines 1930-2410):
- The source file fields (`video_*`, `audio_*`), the stream fields (`stream_*_decision/codec/bitrate/resolution`) and the TranscodeSession fields (`transcode_*`, including HW decode and encode) are flattened onto the session.
- Combined `transcode_decision` (lines 2398-2404): `transcode` if video or audio is transcoding, else `copy` (direct stream) if either is copying, else `direct play`.
- Also captured: `location` (lan/wan), `relayed`, `secure`, `bandwidth` and `quality_profile`.

## 2. Database schema (SQLite; DDL in `plexpy/__init__.py:620-750`, indexes at 2804-2962)

| Table | Purpose | Key columns |
|---|---|---|
| `sessions` | Temp table of live streams, about 130 columns | `session_key`, `rating_key`, `state`, `started`, `stopped` (last update), `paused_counter`, `last_paused`, `view_offset`, `buffer_count`, `watched`, `marker`, `write_attempts`, `raw_stream_info` (JSON blob of the full session), plus every source, stream and transcode field |
| `session_history` | One row per play segment | `id`, `reference_id` (group), `started`, `stopped`, `paused_counter`, `view_offset`, `rating_key`/`parent_`/`grandparent_rating_key`, `user_id`, `user` (denormalized name), `ip_address`, `player`, `product`, `platform` (+versions), `machine_id`, `bandwidth`, `location`, `quality_profile`, `secure`, `relayed`, `media_type`, `section_id`, `live`, `transcode_decision` |
| `session_history_metadata` | 1:1 with history (same `id`); metadata snapshot at play time | titles, `full_title`, `media_index`, `thumb`/`art`, `year`, `duration`, `guid`, `directors`/`writers`/`actors`/`genres`/`labels` (semicolon-joined TEXT), `summary`, `content_rating`, live channel fields, `marker_credits_first/final` |
| `session_history_media_info` | 1:1 with history; technical stream facts | source, stream and transcode codec, bitrate, resolution, HDR, audio, subtitle and HW-transcode columns (about 70) |
| `users` | Plex accounts | `user_id` (plex.tv id; 0 = "Local"), `username`, `friendly_name` (override), `thumb`, `custom_avatar_url`, `email`, `is_admin`, `is_home_user`, `is_allow_sync`, `is_restricted`, `keep_history`, `do_notify`, `deleted_user`, `is_archived`, `server_token`, `shared_libraries`, `filter_*` |
| `library_sections` | Libraries | `server_id`, `section_id` (unique pair), `section_name`, `section_type`, `count`/`parent_count`/`child_count`, `keep_history`, `deleted_section`, `is_archived`, custom art |
| `sessions_continued` | Last stop per user, device and type | for "continued" notifications |
| others | `notify_log`, `recently_added`, `user_login`, `exports`, `newsletters`, lookup caches (`themoviedb_lookup`, `tvmaze_lookup`, ...) | |

**Design mistakes to avoid in Postgres**
1. **Three 1:1 tables sharing a PK** means a three-way join on almost every query. GitHub issue #1962 reports a 20 s history page at 350k rows, because pagination slices after joining everything (`build_history_page_bound` in `datafactory.py` was added to work around it).
2. **Keyed on Plex `rating_key`**, which changes when an item is re-matched or re-added. `datafactory.update_metadata` (line 2393) is a manual remap tool. Key plays to our own media IDs plus guid (tmdb/tvdb/imdb).
3. **No `server_id` on history.** Multiple servers is the top-voted issue (#113, #1871).
4. **Unix-int timestamps bucketed with `'localtime'` in SQL** (`graphs.py`). Day and hour charts follow the server's timezone, not the viewer's. Use `timestamptz` plus `AT TIME ZONE` per request.
5. **`GROUP BY reference_id` with `SELECT *`** relies on SQLite's bare-column behavior and would be rejected by Postgres. Grouping is materialized at write time, so a settings change forces a full `regroup_history`.
6. **Semicolon-joined genres and actors in TEXT** cannot be indexed, which blocks genre stats (#1422 open). Use arrays or join tables.
7. **Denormalized `user` name, plus a metadata snapshot per play row**, bloats the database. Snapshotting is still useful for deleted media, so do it once per item version, not per play.
8. **Duration is wall clock** (`stopped - started - paused_counter`), which counts buffering and seek-forwards. `view_offset` is only the final position, so there is no seek or progress trail.
9. **Movie stats group by `full_title, year`** (`datafactory.py` `_movie_pair`), not by guid.

## 3. Importing existing history

- **Tautulli does not import Plex's server-side history.** No code calls `/status/sessions/history/all` (grep of `plexpy/`). History starts on the day it is installed.
- The PlexWatch and Plexivity importers were removed (CHANGELOG line 105). The only importer left is `database.import_tautulli_db` (`database.py:142`), which `ATTACH`es another Tautulli database to merge or overwrite.

**[Plex API, not in Tautulli]** What Plex's own history can and cannot give us:
- **What it holds.** `/status/sessions/history/all` (filters `accountID`, `librarySectionID`, `viewedAt>=`, `sort=viewedAt:desc`, paged with `X-Plex-Container-Start/Size`) returns one row per **completed view**: `historyKey`, `ratingKey`, parent/grandparent keys and titles, `type`, `viewedAt`, `accountID`, `deviceID`, `librarySectionID`.
- **What it lacks.** No start time, play duration, pause, view offset, IP, player product or transcode decision. Partial or abandoned views are absent. Manual "mark watched" entries may be indistinguishable from real plays.
- **Mapping IDs.** `accountID` 1 is the server owner, and other IDs are plex.tv user IDs. Tautulli does the same remap for live sessions in `pmsconnect.py:1951`, where user id `'1'` is the admin. Map `accountID` through PMS `/accounts` and plex.tv users. `deviceID` maps through PMS `/devices`, which gives a name and platform, not an IP.
- **Deleted media.** Rows survive, but their `ratingKey` no longer resolves.
- **Per-user `viewCount`, `lastViewedAt` and `viewOffset`.** Library metadata reports these for the token's own account only. To backfill per-user watched state, query with each user's server access token. Tautulli already collects these as `users.server_token` from `/api/servers/{id}/shared_servers`; managed home users need the home-switch flow.

**Backfill strategy for us.** Import history/all as synthetic plays flagged `source='plex_history'`, with `watched=true`, `duration` = the item's runtime and `started = viewedAt - runtime`. Exclude them from duration, transcode and platform stats unless the user opts in.

## 4. Users

`plextv.get_full_users_list` (`plextv.py:338-424`) merges three sources:
1. **Owner:** `/users/account` (`get_plextv_user_details`), marked `is_admin=1`.
2. **Friends and home users:** plex.tv `/api/users`, with `home`, `allowSync`, `restricted` and `filter*` attributes.
3. **Library access:** `/api/servers/{machineId}/shared_servers`, which supplies each user's `accessToken` and the `shared_libraries` list.

`users.refresh_users` runs on a schedule:
- It upserts users and marks anyone missing from the list inactive. Inactive users are kept, not deleted, and `deleted_user`/`is_archived` let removed friends' history remain.
- A user id `0`/"Local" row is seeded for unauthenticated local plays (`__init__.py:2793`).

**Names and avatars:**
- `friendly_name` is an admin override. Queries use `CASE WHEN friendly_name IS NULL OR TRIM='' THEN username` (`users.py:177`).
- `thumb` comes from plex.tv. A custom avatar URL is kept unless it equals the old thumb (`users.py:75-85`).

**IP addresses and geolocation:**
- The IP is captured per play in `session_history.ip_address`.
- `users.get_datatables_unique_ips` lists each IP with last seen, play count and last platform.
- Geolocation is an on-demand lookup through **plex.tv `/api/v2/geoip?ip_address=`** (`plextv.py:321,889`), with no local GeoIP database.

## 5. Stats and graphs catalogue

All of these share one measure:
- **Plays** = `COUNT` over the grouped unit (`reference_id`, or `id` when grouping is off).
- **Duration** = `SUM(stopped - started - paused_counter)` computed in an inner `GROUP BY` subquery.

The UI toggles between the two (`stats_type` and `y_axis`).

**Home "Watch statistics"** (`datafactory.get_home_stats`, line 635; default window 30 days on `stopped`):

| Card | SQL idea |
|---|---|
| Most Watched Movies / TV / Music (`top_*`) | group by title (movies), `grandparent_title` (TV), or artist and album (music); order by plays or duration |
| Most Popular Movies / TV / Music (`popular_*`) | same rows ordered by `COUNT(DISTINCT user_id)`; one query is shared by each top/popular pair and sorted in Python |
| Most Active Libraries (`top_libraries`) | `GROUP BY section_id` |
| Most Active Users (`top_users`) | `GROUP BY user_id` joined to `users` for name and avatar |
| Most Active Platforms (`top_platforms`) | `GROUP BY platform` |
| Recently Watched (`last_watched`) | latest movies and episodes per user that passed the watched threshold, computed in SQL with marker-aware CASE expressions |
| Most Concurrent Streams (`most_concurrent`) | pulls (`started`, `stopped`, `transcode_decision`) and runs a sweep-line peak in Python, split into all / transcodes / direct streams / direct plays |

**Library cards** (`get_library_stats`, line 1378): item counts per section plus the last-played item, using the latest `MAX(started)` per section.

**Graphs page** (`plexpy/graphs.py`; 30-day window, 12 months for monthly):

| Graph | Function and SQL idea |
|---|---|
| Daily plays by media type | `get_total_plays_per_day`: `date(started,'unixepoch','localtime')` with SUM(CASE) for TV, movie, music and live |
| Plays by day of week | `get_total_plays_per_dayofweek`: `strftime('%w')` |
| Plays by hour of day | `get_total_plays_per_hourofday`: `strftime('%H')` |
| Plays per month | `get_total_plays_per_month` |
| Top 10 platforms | `get_total_plays_by_top_10_platforms` |
| Top 10 users | `get_total_plays_by_top_10_users` |
| Daily stream type | `get_total_plays_per_stream_type`: counts direct play, copy and transcode per day |
| Daily peak concurrent streams per stream type | `get_total_concurrent_streams_per_stream_type`: sweep-line per day |
| Source resolution | `get_total_plays_by_source_resolution`: `shmi.video_full_resolution` split by decision |
| Stream resolution | `get_total_plays_by_stream_resolution`: `stream_video_full_resolution`, falling back to buckets of `transcode_height` |
| Stream type by top 10 platforms / users | `get_stream_type_by_top_10_platforms`, `get_stream_type_by_top_10_users` |

**User page** (`users.py`):
- `get_watch_time_stats`: plays and duration for the last 1, 7 and 30 days and all time
- `get_player_stats`: per-platform breakdown
- `get_recently_watched`
- unique IPs (see section 4) and the filtered history table

**Library page** (`libraries.py`):
- `get_watch_time_stats` and `get_user_stats` (top users in the library)
- `get_recently_watched`
- `get_datatables_media_info`: every item with file size, `last_played` and `play_count` joined from history; cached to JSON files

**Item page:**
- `datafactory.get_watch_time_stats` (1/7/30/all) and `get_user_stats` (who watched, with plays and duration), by rating_key or guid. Collections and playlists expand to their children.
- The history table is filtered by rating, parent or grandparent key.

**Stream info:** `get_stream_details` shows a per-play modal of source, stream and transcode facts.

## 6. Known weaknesses and user complaints

- **Performance.** The history page slows down on large databases (#720 "extremely slow over time", 50 comments; #1962, open, 20 s queries at 350k rows). Causes: SQLite plus wide 1:1 joins, and pagination after a full join.
- **No PostgreSQL or external database** (#1556, +91 votes): backups are awkward and the database can corrupt on NAS installs.
- **No multiple-server support** (#113, +111 votes, closed as won't fix; #1871 open).
- **No historical import:** every install starts empty, and the PlexWatch/Plexivity importers were removed.
- **Accuracy:**
  - Tautulli's 85% threshold disagrees with Plex's own watched status.
  - Wall-clock duration counts buffering and seeking.
  - Plays under 120 s are silently dropped.
  - Grouping has no time window.
  - Rating-key churn orphans history until someone runs the manual "update metadata" tool.
  - A websocket outage leaves gaps that the startup reconcile only partly closes. The stop time becomes the reconnect time.
- **Missing analytics users ask for:** least-watched and never-watched content (#192), genre stats (#1422), bandwidth and data-transfer totals (#430, #544, #665), a geo map (#94), account-sharing detection (#617), and download-session tracking (#1451).
- **UI:** a dated jQuery/DataTables and Highcharts UI that is not mobile-first. Settings are scattered across many tabs, and graphs only offer fixed windows (30 days or 12 months).
- **Trust:** analytics were on by default without disclosure (#2781).

## Recommendations for our implementation

- Use **one `play_session` table** (Postgres `timestamptz`, `server_id`, our `media_id` plus external guids, `user_id`, `device_id`), plus a small `play_session_stream` table for technical facts. Avoid 1:1 PK-sharing triples. Use JSONB only for the raw payload.
- **Store events, derive sessions.** Append `play_event` rows (state, view_offset, timestamp, transcode snapshot hash) from the websocket. Compute `watched_ms` from view_offset deltas, which excludes seeks and buffering, and keep wall time too.
- **Make grouping a query-time view** (a window function over the user, item, gap under N hours and the not-watched rule). Avoid write-time `reference_id` and full regrouping.
- **Use Plex's own watched signal as well:** record our threshold decision and the Plex scrobble (`viewCount` change) separately. Use marker-aware thresholds per media type, with 90% as the default to match Plex.
- **Reconcile instead of trusting the socket alone:** poll `/status/sessions` every 30-60 s as a heartbeat and on reconnect. Close sessions using the last seen offset and time, not the reconnect time.
- **Offer a backfill on day one:** import `/status/sessions/history/all` per server as `source='plex_history'` completed views, mapped through `/accounts` and plex.tv. Use per-user server tokens for `viewCount` and `lastViewedAt`. Clearly label durations as estimated.
- **Keep identity stable across re-matches:** key on our media IDs and tmdb/tvdb/imdb guids, and store a metadata snapshot once per item version.
- **Precompute rollups:** continuous aggregates or materialized daily rollups by user, item, library, platform and decision, with keyset pagination. Do timezone bucketing per viewer.
- **Beat them on content:** least-watched and never-watched items (we own the library, so this enables "safe to delete" suggestions that tie into the *arr side), genre and person stats, bandwidth and data totals, a geo map from a local GeoLite database, concurrent-stream timelines, and sharing detection (distinct IPs or ASNs per user).
- **Plan for multiple servers and Jellyfin/Emby from the start** by putting `server_id` on everything, behind a source-adapter interface.
