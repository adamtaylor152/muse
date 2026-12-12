# MUSE integrations reference

Every outside system MUSE talks to, or that talks to MUSE: what it's for, where the code is, what it needs, and the rules for using it. The HTTP API is in [API.md](API.md).

**Keep this file current.** Adding, removing or changing an integration (a new client, provider, channel or importer, a new setting or env var, a changed rate or licence rule) updates this file in the same commit.

Clean room: every integration is written from public API docs and observed behaviour, never from Sonarr/Radarr/Lidarr/Prowlarr/Seerr code (GPL). Secrets are never logged or put in URLs or error messages.

## Metadata

### MUSE aggregator
MUSE's shared cloud cache. Every install asks it before TMDB, TVDB, OMDb, music providers (MusicBrainz, ListenBrainz, LRCLIB, Wikipedia/Wikidata, iTunes previews) and the image hosts, so each title, artist, album, chart, score and picture is fetched from the provider once for everyone. With it, an install needs no TMDB key of its own. The aggregator and change-feed services live in a separate private repository; this is what MUSE needs to know as their client.

- Default `https://api.ajtaylor.net`. `MUSE_AGGREGATOR_URL=off` talks to the providers directly. `MUSE_AGGREGATOR_TOKEN` is a fixed token to send instead of registering.
- **Install tokens.** On its first call each install does `POST /v1/register` and keeps the token it gets in the `aggregator.token` setting, then sends it as `Authorization: Bearer`. A refused token (401) is dropped and the install registers again. While it has none it asks anonymously.
- **Limits.** Over a limit the answer is `429` with `Retry-After`, and MUSE goes to the provider itself for a minute. A revoked install gets `403` and MUSE stays off the aggregator for an hour.
- **Popularity.** Title reads by registered installs are counted once per install per day, stored only as a hash keyed by the day. MUSE shows the result on Discover as "Popular on MUSE this week" (`/api/popular`).
- Endpoints MUSE uses: `POST /v1/register`, `GET /v1/popular`, `GET /v1/lists`, `GET /v1/lists/search?q=`, `GET /v1/lists/resolve?url=`, `GET /v1/lists/:id` (sends an `ETag`), `GET /v1/trakt/client`, `POST /v1/trakt/pkce/start`, `POST /v1/trakt/pkce/poll`, `GET /trakt/callback` (browser redirect target from Trakt), plus legacy device-flow endpoints (`POST /v1/trakt/device/code`, `POST /v1/trakt/device/token`, `POST /v1/trakt/token`, `POST /v1/trakt/revoke`), `GET /v1/tmdb/*`, `GET /v1/title/:kind/:id`, `GET /v1/img?u=`, plus the change feed under `/v1`.
- **Music endpoints (`/v1/music/*`):**
  - Assembled feeds & hero pages (preferred when available): `GET /v1/music/discover`, `GET /v1/music/lists`, `GET /v1/music/lists/:id`, `GET /v1/music/artist/:mbid`, `GET /v1/music/album/:mbid`, `GET /v1/music/track/:mbid`, `GET /v1/music/genre/:genre`, `GET /v1/music/decades/:decade`, `POST /v1/music/artist-art`, `POST /v1/music/acoustid`, and `GET /v1/popular?kind=album|artist|track`.
  - Additional shared feeds: `GET /v1/tvdb/series/:id/episodes/:order` (zero-config DVD/absolute TVDB episode orderings), `GET /v1/anime/map/:provider/:id` (AniDB/TVDB/TMDB/MAL/AniList/Kitsu/IMDb crosswalk), `GET /v1/img?u=&w=&fallback=&direct=1` (width bucketing, CAA fallback, and optional Cloudflare R2 edge tiering), plus operator telemetry (`GET /v1/admin/stats`, `POST /v1/admin/refresh` behind `MUSE_AGGREGATOR_ADMIN_TOKEN`).
  - Cached public provider proxies (via `agg.musicFetch(direct)`): `GET /v1/music/mb/*` (MusicBrainz `/ws/2/*`), `GET /v1/music/lb/*` (public ListenBrainz `/1/*`), `GET /v1/music/lb-labs/*` (ListenBrainz Labs), `GET /v1/music/lrclib/*` (LRCLIB `/api/*`), `GET /v1/music/wiki/*` (Wikipedia REST `/api/rest_v1/*`), `GET /v1/music/wikidata/*` (Wikidata `EntityData/*`), `GET /v1/music/preview?...` (iTunes 30s preview search). Private/authenticated requests (such as ListenBrainz scrobble `POST` or requests carrying a user `Authorization` header) stay direct.
  - Rollout-safe fallback: if `/v1/music/*` returns an unimplemented route 404 or 501, MUSE backs off for 5 minutes without tripping the main aggregator circuit breaker and falls back to paced direct provider requests (`PROVIDER_RATES`) + local Postgres `api_cache`.
- Client: `aggregator()` in `packages/cache/src/index.ts`, 8 s timeout for JSON, 15 s timeout for `/v1/img` (image timeouts do not trip the main circuit breaker). When it's away, MUSE falls back to the paced provider.
- **Lists** come only from the aggregator: its own charts and copies of public Trakt and TMDB lists. Without it, Home falls back to TMDB's trending and upcoming shelves and the Lists page is empty. Trakt is credited on the Credits page.
- **Trakt for each person.** Sign-in uses OAuth 2.0 Authorization Code + PKCE (`S256`, no `client_secret`) through `https://auth.trakt.tv/oauth/authorize`, with the aggregator's callback URL (e.g. `https://api.ajtaylor.net/trakt/callback`, advertised by `GET /v1/trakt/client` as `{ clientId, redirectUri, pkce: true }`) acting strictly as a short-lived `state` → `code` relay (`POST /v1/trakt/pkce/start`, `GET /trakt/callback`, `POST /v1/trakt/pkce/poll`). The PKCE `code_verifier` stays sealed in the local MUSE install, and MUSE exchanges codes, refreshes tokens (`POST https://auth.trakt.tv/oauth/token`), and revokes tokens (`POST https://auth.trakt.tv/oauth/revoke`) directly with Trakt so user tokens never touch the aggregator. If an older aggregator does not advertise PKCE (or returns `404` on `/v1/trakt/pkce/start`), MUSE falls back automatically to the legacy device-code flow. MUSE calls `api.trakt.tv` itself with the app's client ID and the user's token. Tokens are sealed in `identity` (provider `trakt`), refreshed when under an hour is left, and an invalid/revoked refresh (`400`/`401`) asks the user to connect again (transient `5xx` errors keep the token). The watchlist syncs both ways with each sync (Plex first, then Trakt); a title leaves MUSE when both Plex and Trakt have dropped it. Watch history goes to Trakt only for people who turn it on: the `trakt-history` job (every 15 minutes) posts finished plays to `/sync/history` in batches of 500 and remembers each one sent (`trakt_history_sent`). Client: `apps/server/src/trakt.ts`.
- **List subscriptions** run as the `sync-lists` job every 3 hours (`apps/server/src/lists.ts`).
- Licence rule: provider data and images are **kept for good, never pruned**, and every upstream call goes through one pacer.

### Change feed
Upstream edits, merged IDs and deletions, so every install follows them from one place. Served by the aggregator at `/v1` unless `FEED_URL` points elsewhere.

- `GET /changes?cursor&limit`: the stream (`feedSync` in `apps/server/src/changes.ts`). A merge is a redirect, never a delete.
- `POST /reports/tags`: opt-in (`shareRuleTags` setting). Sends only the patterns of custom rules, once each, nothing about the library.

### Providers (`packages/metadata`)
Calls are paced per host (`PROVIDER_RATES` in `packages/cache/src/index.ts`, requests a second).

| Provider | Used for | Key | Pace | Licence / notes |
|---|---|---|---|---|
| TMDB | Titles, people, art, discovery | `TMDB_API_KEY` or settings, optional with the aggregator | 10/s API, 20/s images | Keep for good, don't hammer. Show the TMDB notice. Merged IDs come back as a different `id`. |
| TheTVDB v4 | Episode orderings (aired, DVD, absolute), updates | `TVDB_API_KEY` or settings | 5/s API, 10/s art | Key stays server-side. A delete with `mergeToId` is a merge. |
| OMDb | IMDb, Rotten Tomatoes and Metacritic scores | `OMDB_API_KEY` or settings | 2/s | |
| TVmaze | Schedules | none | 2/s (~20 per 10 s) | CC BY-SA: credit TVmaze where shown. |
| Wikidata | ID links between IMDb, TMDB, TVDB, MusicBrainz, AniDB | none | 1/s | CC0. Needs a descriptive User-Agent. |
| MusicBrainz | Artists, albums, editions, tracks, genres, ratings, series & collections | none | 1/s, serialised | CC0. Needs a meaningful User-Agent. The feed uses a mirror. |
| ListenBrainz | Sitewide music charts, fresh releases, similar artists (Labs), personal playlists & Weekly Exploration/Jams | none (optional user token for private playlists) | 2/s | MetaBrainz open data. Public endpoints require no key; user lists use the user's ListenBrainz username. |
| Wikipedia | Artist/album summaries and Wikimedia portraits (`upload.wikimedia.org`) | none | 5/s API, 10/s images | CC BY-SA 4.0: credit Wikipedia where shown. |
| Cover Art Archive | Album art | none | 5/s | |
| AcoustID | Match audio files by fingerprint | `fpcalc` on PATH or at `FPCALC`, plus either the MUSE aggregator (`/v1/music/acoustid`, used by the manual `POST /api/music/health/fingerprint/:id` action without a key) or `ACOUSTID_KEY` | 3/s (direct) | Background scans fall back to track-number matching unless `ACOUSTID_KEY` and `fpcalc` are set; the manual album fingerprint action also works through the aggregator with `fpcalc` alone. |
| anime-offline-database | Anime ID mapping | none | file | ODbL: attribute and share alike. |
| OpenSubtitles | Clean SRT subtitle search, post-import auto-fetch, and scheduled 6-hour sync (`apps/server/src/subtitles.ts`) | `OPENSUBTITLES_API_KEY` or Settings → Metadata keys | on demand & 6h job | Clean-room REST v1 (`api.opensubtitles.com/api/v1`). Saves `<stem>.<lang>.srt` beside the video file and triggers a media server folder refresh. |
| JustWatch (via TMDB) | Where to watch | none | | Credit "Streaming data from JustWatch". |

Users' own keys are set at `PUT /api/settings/metadata-keys` and override the env vars.

## Indexers (`packages/acquire/src/indexers`)

| Kind | Notes |
|---|---|
| Newznab | Usenet indexers. `settings: { url, apiKey, ... }`. 2-step auth test (`t=caps` + lightweight search probe), HTML/Cloudflare challenge detection, typed XML error codes (`100`–`102`, `429`, `500`, `501`, `910`), `usenetdate`, and automatic rejection of password-protected archives (`password=1`). |
| Torznab | Torrent indexers, same protocol. Parses seeders, leechers, peers, freeleech/halfleech/doubleupload flags, and per-release Hit-and-Run rules (`minimumratio`, `minimumseedtime`). |
| Prowlarr | `POST /api/indexers/prowlarr` and scheduled `sync-prowlarr` (`/api/indexers/prowlarr/sync`) inspect `/api/v1/indexer`, `/api/v1/appprofile`, `/api/v1/indexerstatus`, `/api/v1/health`, and `/api/v1/system/status` to import per-indexer endpoints (`{base}/{id}/api`), priorities, H&R seed ratios/times, daily API/grab limits, and Prowlarr health warnings. |
| Jackett | `POST /api/indexers/jackett` and scheduled `sync-jackett` (`/api/indexers/jackett/sync`) discover all configured trackers using Jackett's API-key-only Torznab endpoint (`t=indexers&configured=true`, no cookie login needed) and import each tracker individually (`{base}/api/v2.0/indexers/{id}/results/torznab/api`). Pasting Jackett's slow `/all/` aggregate URL triggers a clear configuration warning. |
| `slskd` | Soulseek music indexer & peer transfer client (`/api/v0/*`). |

Built by `factory()` in `packages/acquire/src/factory.ts` (`indexerImplementations`).

## Download clients (`packages/acquire/src/clients`)

| Implementation | Protocol | Deep support & configuration checks |
|---|---|---|
| `qbittorrent` | Torrent (Web API v2, v4.x & v5.x) | `content_path` resolution, v4/v5 `paused`/`stopped` compatibility, tracker inspection, speed throttling, `QBT_SID_*` cookie & Host/CSRF/IP-ban diagnostics, auto-remove share-limit (`max_ratio_act` 1/3) hazard detection, category & free-space checks. |
| `transmission` | Torrent (RPC v15–17+) | RPC version-gated `labels`, `trackerStats` inspection, `free-space` check, speed throttling, per-grab share limits, and `torrent-duplicate` handling. |
| `deluge` | Torrent (JSON-RPC) | Auto-connects online daemon, Deluge 1.x/2.x `download_location`/`save_path`, Label plugin & label-character validation, `remove_seed_at_ratio` hazard detection, speed throttling, and tracker status inspection. |
| `rtorrent` | Torrent (XML-RPC) | HTTP Basic & Digest auth, `d.base_path`/`d.is_multi_file` path resolution (no multi-file folder doubling), `t.multicall` tracker inspection, `throttle.global_down.max_rate.set_kb`, and `/plugins/httprpc/action.php` warning. |
| `sabnzbd` | Usenet | `storage` path resolution (no folder doubling), `nzb_key` vs `api_key` detection (`mode=auth`), `history_retention` auto-delete/archive hazard detection, category/trailing-`*`/server/paused/warning/diskspace checks, and safe absolute speed-limit release (`value=0`). |
| `nzbget` | Usenet (JSON-RPC) | `FinalDir`/`DestDir` path resolution (no folder doubling), `AddUsername` access-denied diagnostics, `KeepHistory=0` hazard detection, category/unpack/PAR/HealthCheck/server/paused/diskspace checks, and password/fetch failure mapping. |
| `slskd` | Soulseek (REST v0) | Derives local completed paths from `/api/v0/options` (`directories.downloads` + `subdirectory` template), bitmask `Succeeded` vs failed transfer states, and Soulseek network login/connection checks. |

Each takes `{ url, apiKey? / username? / password?, ... }` and a `category`. When a client sees paths differently from MUSE (Docker or remote host), add a path mapping (`/api/path-mappings`). `GET /api/system/integrations/health`, `POST /api/system/integrations/health/run`, and the 30-minute `check-integrations` task proactively verify every client's configuration, download directory readability/permissions, library-folder overlap, and hardlink readiness, raising and auto-resolving Needs Attention alerts (with one-click suggested path mappings when MUSE finds the matching local folder). `checkQueue` also detects downloads that disappear before import or land in the wrong category. Imports hardlink when they can, otherwise copy, and rename to the naming format.

## Media servers (`packages/mediaserver`)

| Server | What MUSE does |
|---|---|
| Plex | Sign-in with a Plex account (PIN flow; the owner becomes admin; people they share with, friends and Plex Home, can sign in; anyone else needs an invite link). Link a Plex account to an existing MUSE account. Import shared users (plex.tv `/api/v2/friends` JSON and `/api/home/users`, which only returns XML). Reads libraries and watched state. Watchlists are kept in step both ways for each person who signed in with or linked Plex (discover.provider.plex.tv: `library/sections/watchlist/all`, `library/metadata/matches` to find a title's Plex key from its TMDB ID, `actions/addToWatchlist` and `actions/removeFromWatchlist`), every 30 minutes, after a Plex sign-in and straight away when someone adds or removes in MUSE. Titles without a TMDB ID stay on Plex only. Mark watched or unwatched in MUSE (a movie, a season, an episode) is sent to each Plex server that has it as that person (`GET /:/scrobble` or `/:/unscrobble?identifier=com.plexapp.plugins.library&key={ratingKey}`, with their own server token for that machine from plex.tv `/api/v2/resources`), so it lands on their Plex account, not the owner's. The other way, every 30 minutes and after a Plex sign-in, MUSE reads what each of those people has watched on each Plex server shared with them (`/library/sections/{id}/all?type=1\|4&unwatched=0` with their own token, movie and TV libraries only): anything watched there with no finished play in MUSE gets the same mark, dated Plex's `lastViewedAt`, and marks for things Plex now says are unwatched are removed. Real plays are never removed. A mark MUSE couldn't send to Plex is removed by the next read. Star ratings work the same way: rating a film or show in MUSE sends it to each Plex server that has it, as that person (`PUT /:/rate?key={ratingKey}&identifier=com.plexapp.plugins.library&rating=1–10`, `-1` to clear), and, for people who turned on "Bring my ratings from Plex into MUSE" (off by default: Kometa and similar tools write IMDb or critic scores into the same field in bulk), the same 30-minute read takes their `userRating` from every film and show (`/library/sections/{id}/all?type=1\|2`). Only whole numbers count, since stars always give one; a title with a decimal rating is left out entirely. Plex's ratings replace theirs in MUSE, and a MUSE rating of a title Plex returned unrated (with no rated copy elsewhere) is cleared; a rating changed in MUSE while the read ran is left alone, and when any server can't be read, nothing is changed that run. Rating in MUSE tries every server that has the title even if one fails, and says which didn't take it. "Play on Plex" links. Inbound webhook. Admins can stop a stream from Playing now (`/status/sessions` for the stream's `Session.id`, then `GET /status/sessions/terminate?sessionId=&reason=` with the owner's token; Plex allows this only on Plex Pass servers). Lists kept as Plex collections (an admin's subscription option): one collection per Plex library holding the list's titles it has (`POST /library/collections?type=&title=&smart=0&sectionId=&uri=server://{machineId}/com.plexapp.plugins.library/library/metadata/{keys}`), kept in step at each check (`GET /library/collections/{key}/children`, `PUT …/items?uri=`, `DELETE …/items/{key}`), promoted to the library's Recommended and Home (`/hubs/sections/{id}/manage`), made again if deleted in Plex, and deleted (`DELETE /library/metadata/{key}`) when nothing from the list is left in that library or the subscription ends. MUSE only touches collections it made (the `plex_collection` table). Sharing the owner's server from the People screen and invites (plex.tv's undocumented `/api/servers/{machineId}` for library IDs, and `/api/servers/{machineId}/shared_servers` to list, share by Plex account or email, change libraries and unshare; friendships are never touched). |
| Plex Home | Each profile in the signed-in person's Plex Home (`/api/home/users`, XML: `admin`, `protected` for a PIN, `restrictionProfile`) can be switched to from Settings → Your account, as in Plex's own apps: `POST /api/home/users/{id}/switch?pin=` with the current person's Plex token returns that profile's own token (XML `authenticationToken`); plex.tv checks the PIN. The profile becomes its own MUSE person (matched by Plex ID, so a profile imported from People is the same person), its token is sealed and kept like any Plex sign-in, and the browser's session moves to it, so watchlist, history, Continue watching and marks are that profile's. A managed profile's Plex restriction sets its highest rating for requests and for browsing: TMDB lists, title pages and the library (from the US rating in each title's TMDB record; shows' `content_ratings` are saved since this change, and shows already in the library are read again once): little kid → G, older kid → PG, teen → PG-13 (on import and at every switch; Plex's custom per-server rating filters aren't read, and a managed profile with no preset has no cap). A Home owner without a PIN can be switched to by anyone in the Home, as in Plex. |
| Jellyfin | Sign-in with a Jellyfin account (including first-run admin setup, invite redemption, parental rating cap sync, and sealed user token in `identity`). Real-time WebSocket client (`/socket`, `SessionsStart`, `LibraryChanged`, `UserDataChanged`, `KeepAlive`) plus 30 s backup poll. Reads libraries (movies, shows, episodes, music artists/albums/tracks with MusicBrainz `ProviderIds` and durations), analyzed MediaStreams (HDR & burn-in subtitle warnings), and two-way watched state (`/Users/{id}/PlayedItems/{itemId}` + 30 min `IsPlayed=true` sync) plus day-one watch history import (`/api/media-servers/:id/import-history`). Rich session telemetry, stop-stream with viewer message (`/Sessions/{id}/Message` + `/Playing/Stop`), automated stream policies, Leaving Soon & subscribed list BoxSet collections (`/Collections`), in-place public audio playlist sync (`/Playlists/{id}/Items`), Kometa-lite Poster Overlays + artwork/metadata curation (`/Items/{id}/Images/Primary`, `/RemoteImages/Download`, `POST /Items/{id}`), server health & scheduled maintenance tasks (`/System/Info`, `/ScheduledTasks`), Play links, and inbound webhook from jellyfin-plugin-webhook ("Generic" template). |
| Emby | Same as Jellyfin; takes `X-Emby-Authorization` and `X-Emby-Token`, connects via `/embywebsocket`, reads end-credits markers from `Fields=Chapters` (`MarkerType: "CreditsStart"`), and parses Emby's native webhook JSON (`{ Event, Server, User, Item }`). |

Plex tokens: each person's Plex token is kept in `identity`, encrypted with AES-256-GCM (as is the owner's `plex.token`). The key comes from `MUSE_SECRET_KEY`, or a `secret.key` file (mode 600) resolved in order from `MUSE_CONFIG_DIR`, then `MUSE_DATA_DIR`, then the OS config directory (`~/Library/Application Support/Muse 360`, `%APPDATA%\Muse360`, or `${XDG_CONFIG_HOME:-~/.config}/muse`; upgrades keep reusing an existing `~/.config/muse/secret.key` if present), so a database copy or backup alone doesn't reveal tokens. Tokens from before encryption are sealed at start-up. A daily job (and one after each new token) registers a per-person Ed25519 key with plex.tv (`POST clients.plex.tv/api/v2/auth/jwk`) and swaps the token for a 7-day Plex JWT (`/api/v2/auth/nonce`, then `/api/v2/auth/token` with a signed device JWT), renewed two days before it runs out. If plex.tv refuses the key, or a renewal fails, MUSE keeps (or goes back to) the legacy token and pings it daily (`GET plex.tv/api/v2/ping`). The same key encrypts the keys, tokens and passwords inside media server, indexer, download client and notification channel settings (any field whose name contains token, password, apiKey or secret, at any depth); everything else in those settings stays readable. They are sealed when saved, read back plain, and older plain values are sealed at start-up. **Back up the key file (or keep `MUSE_SECRET_KEY`) with the database: without it the stored keys can't be read and have to be entered again.**

Avatars: plex.tv avatars are fetched once and served from MUSE's image cache (`/api/img`).

Library folders: the Folders panel lists Plex library folders (`/library/sections`) and Jellyfin/Emby ones (`/Library/VirtualFolders`).

Library copy: every movie, show, episode, and (on Plex) music artist, album and track on each server is kept in `media_item`, matched to the library by IMDb/TMDB/TVDB/MusicBrainz IDs (or artist/album name for music). Episodes follow their show and tracks follow their album. Plex is read with `/library/sections/{id}/all?type=1|2|4|8|9|10&includeGuids=1`, paged 200 at a time. A full sync runs every 6 hours; a quick one every 15 minutes (and a minute after a `library.new` webhook) reads only Plex libraries whose `updatedAt` changed. Matching a movie or show promotes approved/imported requests to `available` and notifies requesters with a direct Play link. Items gone from a library that was read are removed; matches made by hand and ignores survive. Titles not in the library can be added from it (Settings, an empty library page, or the unmatched note on Home): they come in as not wanted, so MUSE downloads nothing for them, and a film whose folder another title already has comes in without a folder.

New files: after an import MUSE collects the changed folders for 5 seconds, maps them to the server's paths (per-server folder mappings, longest match) and asks for a scan of just those folders (Plex `GET /library/sections/{id}/refresh?path=`, Jellyfin/Emby library refresh by path). On Plex, a folder outside every library folder gets a scan of each movie, TV and music library instead, plus a Needs attention note.

Leaving Soon collections: retention (`apps/server/src/retention.ts`) queues eligible watched titles into `retention_item` for a configurable grace period and mirrors them into a Plex Collection (default `Leaving Soon`, optionally promoted to Plex Home via `promoteCollection`) or a Jellyfin/Emby BoxSet. Playing a queued title or clicking Keep removes it from the collection; when empty, the collection is deleted.

Plex addresses: a server added from the account keeps its machine ID and every address from plex.tv `/api/v2/resources`. When the saved address stops answering (a network error, not an HTTP error), MUSE gets the current list from plex.tv, sends `GET /identity` to every address at once (5 s timeout, the machine ID must match) and keeps the best-ranked one that answers: local, then remote, https before http, relay last.

Play history & live control (Plex): while the worker runs, MUSE listens to each Plex server's websocket (`/:/websockets/notifications`; a `playing` notification makes it look at once, `timeline` states 5 and 9 queue a quick library sync) and reads `/status/sessions` every 30 s as a backup. It records rich stream diagnostics (bandwidth, LAN/WAN, codecs, HW transcode, subtitle burn-in, `Session.id`), fires playback alerts (`playback.started`, `playback.transcode`, `playback.concurrent`), evaluates automated stream policies (`autoStopPausedMinutes`, `guard4kTranscode` auto-grab/stop, `enforceConcurrent`, VIP exemptions, and safe `dryRun` logging), rescues queued Leaving Soon titles on play, and lets admins stop active Plex streams with a viewer message (`GET /status/sessions/terminate`). Plays are worked out from those moments by database views: only time spent playing counts, never more than the clock moved; a stream picked up again within 6 hours, before it was finished, is the same play (tracks are not merged); reaching the end credits is finished (Plex `/library/metadata/{id}?includeMarkers=1` credits markers, Jellyfin `/MediaSegments/{id}` outro segments, asked once per stream), otherwise 90% (80% for tracks). Jellyfin and Emby: `/Sessions?activeWithinSeconds=120` polled every 30 s and whenever a webhook arrives; people are matched by their Jellyfin ID. The owner shows up in sessions as account `1` and is stored under their plex.tv ID. Plex webhook play events make MUSE look straight away. Importing history reads `/status/sessions/history/all` (paged) and `/accounts`, keeps movie, episode and track views from before the first recorded stream, and counts each as a full watch.

Media inspection, curation, maintenance & access lifecycle (Plex): title pages can inspect live analyzed tracks (`GET /library/metadata/{key}`), trigger Plex analysis (`PUT …/analyze`) or refresh (`PUT …/refresh`), search/save OpenSubtitles SRT sidecars, push and lock posters/backdrops (`POST …/posters`, `POST …/arts`), and edit locked sort titles or editions (`PUT /library/sections/{id}/all`). Server health & Stats read `/statistics/resources`, `/statistics/bandwidth`, `/updater/status`, and unavailable parts, and admins can run Empty Trash (`PUT /library/sections/{id}/emptyTrash`), Clean Bundles (`PUT /library/clean/bundles`), and Optimize Database (`PUT /library/optimize?async=1`). Invites support optional time-limited Plex access (`accessDays` → `plex_share_expiry`, enforced every 6 hours by `plex-share-expiry`), inactive user detection, and a guided Direct Play onboarding wizard.

Webhook: `POST /api/webhooks/media?secret=…`. Get the full URL from `GET /api/webhooks/url`. Plex posts multipart form data; Jellyfin/Emby post JSON. Watched state drives retention (`keepDaysAfterWatched`).

## Notifications (`packages/notify`)

Channels (`ChannelConfig` in `packages/notify/src/types.ts`):

| Type | Needs |
|---|---|
| `discord` | `webhookUrl` |
| `telegram` | `botToken`, `chatId` |
| `ntfy` | `topic`, optional `serverUrl`, token or username/password |
| `pushover` | `appToken`, `userKey` |
| `webhook` | `url`, optional `method` and `headers` (JSON body) |
| `apprise` | `serverUrl`, optional `urls`/`key`/`tag` |
| `email` | SMTP `host`, `from`, `to`, optional auth and TLS settings (own SMTP client) |
| `webpush` | Browser push with VAPID; set up through `/api/push/*` |

Events: `grabbed`, `imported`, `upgraded`, `failed`, `request.created`, `request.approved`, `request.declined`, `request.available`, `issue.created`, `issue.resolved`, `health`, `playback.started`, `playback.transcode`, `playback.concurrent`, `media.digest`, `test`. Messages come from editable templates (`/api/notifications/templates`).

## Moving from other apps (`packages/importers`)

| App | Reads | How |
|---|---|---|
| Sonarr, Radarr | Library, folders, quality profiles (converted to Quality Targets), tags, indexers, download clients | API (`url` + `apiKey`, sent as `X-Api-Key`), config folder, or database |
| Lidarr | Artists, albums, the same settings | Same |
| Overseerr / Seerr | Users, requests, issues, watchlists, blocklist | Config folder (`settings.json` + database) or `databaseUrl` |
| Tautulli | Play history (movies, episodes, tracks), exact pause-adjusted durations, players, transcode decisions, users | Read-only SQLite (`tautulli.db` path or browser upload), deduplicated against existing plays |

The API hides indexer and client secrets; reading the database or a backup fills them in (`secrets.ts`), or the user supplies them (`/api/import/:id/secrets`). Always a dry run first (`/api/import/preview`). An import can keep syncing. Titles keep the date they were added in the old app, and each file keeps the date the old app got it (`dateAdded`, stored as `file.imported_at`), so the stats growth chart shows the library's real history; a file with no usable date counts from the day of the import.

## Sign-in providers

- **Plex** and **Jellyfin/Emby** accounts (above).
- **OpenID Connect**: authorization code with PKCE. Set `publicUrl` and the provider's issuer, client ID and secret at `PUT /api/settings/auth`.

## Things MUSE serves to other apps

- **API keys** for scripts and apps (`X-Api-Key`), see [API.md](API.md).
- **iCalendar feed**: `GET /api/calendar.ics?key=…`.
- **Live events**: `GET /api/events` (Server-Sent Events).
- **OpenAPI**: `GET /api/openapi.json`.
- **OpenSubsonic API (`/rest/*`)** (`apps/server/src/opensubsonic.ts`): Full OpenSubsonic 1.16.1 server supporting Symfonium, Amperfy, Substreamer, DSub, and Feishin with per-user Subsonic app passwords, salted MD5 token auth, direct/transcoded streaming, cover art, synced lyrics, playlists, starring, and scrobbling.
- **Two-Way Scrobbling (ListenBrainz & Last.fm)** (`apps/server/src/opensubsonic.ts`): Per-user "Now Playing" broadcasts, play scrobbling, and two-way Loved/Liked track synchronization with ListenBrainz and Last.fm.
- **Home Assistant MQTT Auto-Discovery & Smart Home Room Presets** (`apps/server/src/smart-home.ts`): Connects to your MQTT broker to publish Home Assistant auto-discovery entities for speakers and household sensors, exports ready-to-paste `configuration.yaml` blocks, and exposes token-secured Room Preset webhooks (`/api/smart-home/webhook/:token`) for Siri Shortcuts, Stream Deck, NFC tags, and Home Assistant automations.
- **Household Webhooks & Personal `.ics` Release Calendars** (`apps/server/src/household-notify.ts`): Push formatted notifications to Discord, Telegram, ntfy, or custom JSON webhooks for requests, imports, upgrades, and system health, plus tokenized `.ics` / `webcal://` calendar feeds for Apple Calendar, Google Calendar, and Outlook.
- **Direct Edge Image Delivery (Cloudflare R2 CDN)** (`apps/server/src/app.ts`, `apps/server/src/auth.ts`): Optional `MUSE_DIRECT_IMAGES=1` (or in-app toggle) lets browsers load cached posters, backdrops, and album art directly from the Aggregator's Cloudflare R2 edge CDN (`img.ajtaylor.net` / `api.ajtaylor.net/v1/img`) for instant zero-origin artwork rendering.
- **Self-Hosted Remote Access & Music-Only Remote Mode** (`apps/server/src/music-remote.ts`): Direct HTTPS streaming over Cloudflare Tunnel (`cloudflared`), Tailscale Funnel, or a custom reverse proxy with zero third-party media relays. Enabling Music-Only Remote Mode restricts external internet requests strictly to music playback, OpenSubsonic, mobile sync, and Alexa audio streaming while keeping admin settings and Movies/TV management LAN-only.
- **Amazon Alexa Custom Skill (`AudioPlayer` & `PlaybackController`)** (`apps/server/src/music-alexa.ts`): Self-hosted Echo voice streaming over your Remote Access HTTPS URL. Supports 19 custom intents (songs, artists, albums, playlists, genres, decades, liked songs, recently added, most played, saved/library radio, similar mixes, queue next, like/unlike, add to playlist, what's playing, library stats), gapless `PlaybackNearlyFinished` queueing, automatic `play_event` / ListenBrainz scrobbling, Echo Show cover art, dynamic library-seeded Interaction Model JSON export, full Amazon RSA signature + cert chain verification, and a built-in Voice Command Simulator.

## Environment variables

| Variable | Used for |
|---|---|
| `DATABASE_URL` | Postgres (required) |
| `PORT` | Server port |
| `TMDB_API_KEY`, `TVDB_API_KEY`, `OMDB_API_KEY`, `OPENSUBTITLES_API_KEY` | Provider keys (optional with the aggregator; settings override) |
| `ACOUSTID_KEY`, `FPCALC` | Audio fingerprinting |
| `MUSE_AGGREGATOR_URL`, `MUSE_AGGREGATOR_TOKEN` | Shared cache (`off` to skip); the token replaces the registered one |
| `MUSE_AGGREGATOR_ADMIN_TOKEN` | Optional operator admin token for triggering Aggregator refreshes, managing installs, and sending digests from System Health |
| `MUSE_DIRECT_IMAGES` | Set to `1` to default Direct Edge CDN image URLs (`img.ajtaylor.net`) on; can also be toggled in System Health settings |
| `FEED_URL` | Change feed, defaults to the aggregator's `/v1` |
| `MUSE_CACHE_DIR` | Downloaded posters and photos (defaults to OS cache dir: `~/Library/Caches/Muse 360`, `%LOCALAPPDATA%\Muse360\cache`, or `~/.cache/muse`) |
| `MUSE_DATA_DIR`, `MUSE_LOG_DIR` | Persistent desktop data/embedded Postgres directory and log directory (OS-standard defaults) |
| `MUSE_APP_DIR`, `MUSE_BIN_DIR` | Packaged server asset root (`migrations/`, `packs/`, `web/`) and bundled sidecar CLI tools directory |
| `MUSE_FFMPEG`, `MUSE_FFPROBE`, `MUSE_7Z`, `MUSE_UNRAR` | Explicit single-executable path overrides (take precedence over `MUSE_BIN_DIR` and `PATH`; `MUSE_FFPROBE=off` disables probing) |
| `PG_BIN` | Directory containing the PostgreSQL client tools `pg_dump` and `pg_restore` (takes precedence over bundled PostgreSQL tools and `PATH`) |
| `MUSE_DESKTOP` | Set to `1` by Muse 360 Desktop to tailor native-host diagnostics and hardlink guidance |
| `MUSE_WORKER` | `off` serves the UI and API only: no jobs, searches, downloads or folder watching |
| `COOKIE_SECURE` | `true` marks the session cookie Secure |
| `MUSE_SECRET_KEY` | Key for encrypting stored tokens, keys and passwords (otherwise a key file is made) |
| `MUSE_PLEX_TV_URL` | Demo only: send plex.tv calls to a stand-in (docs/DEMO.md) |
| `MUSE_CONFIG_DIR` | Directory where `secret.key` lives; resolution order is `MUSE_CONFIG_DIR`, then `MUSE_DATA_DIR`, then the OS config directory (`~/Library/Application Support/Muse 360`, `%APPDATA%\Muse360`, or `${XDG_CONFIG_HOME:-~/.config}/muse`; upgrades reuse an existing `~/.config/muse/secret.key` if present). Keep it with your backups, separately from the database |
| `MUSE_DEV_USERNAME`, `MUSE_DEV_PASSWORD` | Sign-in the local preview creates (see [DEMO.md](DEMO.md)) |
