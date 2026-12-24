# MUSE API reference

The HTTP API the MUSE server (`apps/server`) exposes. The web app uses exactly this API, so anything the UI does, a script can do.

**Keep this file current.** A change that adds, removes or renames a route, changes its body or query, or changes who may call it updates this file in the same commit. Integrations live in [INTEGRATIONS.md](INTEGRATIONS.md).

The machine-readable version is generated from the routes' own validation schemas at `GET /api/openapi.json` (OpenAPI 3.1). This file adds what that can't say: who may call what, and what a route is for.

## Basics

- Base path `/api`; `/api/v1` is the same routes under a version. TV and mobile apps use `/api/v1` and the [Muse Playback API](#muse-playback-api-version-1-client-apits-device-sign-ints), which is the part with a compatibility promise. JSON in and out. Responses over 2 KB are gzipped when the client asks.
- Errors are `{ "error": "<plain-language message>" }` with a 4xx/5xx status.
- IDs are UUIDs unless noted. TMDB IDs are numbers; `kind`/`type` is `movie` or `tv`.

### Signing in

| How | Use |
|---|---|
| `muse_session` cookie | Set by `POST /api/auth/login` (or Plex, Jellyfin, OIDC sign-in). HttpOnly, 30 days. `Secure` when `COOKIE_SECURE=true`. |
| `X-Api-Key: <key>` header | Scripts and other apps. A user makes their key with `POST /api/me/api-key`; it acts as that user. |
| `?key=<key>` | Only on `GET /api/calendar.ics`, because calendar apps can't send headers. |

Until the first account exists MUSE runs open (setup mode); after that every call needs a session or key, except the public paths: `/api/auth/*`, `/api/health`, `/api/webhooks/media` (which checks its own secret).

### Who may call what

- **Reads (`GET`)**: any signed-in user. Some routes return less, or refuse, for non-admins.
- **Writes**: admins only, except these, which every user may write: `/api/requests*`, `/api/issues*`, `/api/me*`, `/api/profiles*`, `/api/devices/:id`, `/api/devices/sign-in/*`, `/api/playlists*`, `/api/watchlist*`, `/api/lists/subscriptions*`, `/api/push/*`.
- Roles live on the user (`roles: string[]`). `admin` can do everything.
- **Library access**: an admin can limit a user to chosen libraries (`PATCH /api/users/:id` with `libraryAccess: "selected"` and `libraryIds`). That user then sees only titles in those libraries, everywhere: lists, search and counts leave the rest out, and a title or file outside them answers 404 exactly as an id that does not exist would. A title that is in no library is hidden from them. They may call only the routes that apply this rule: `/api/auth/*`, `/api/me`, `/api/profiles*`, `/api/me/logins`, `/api/me/views`, `/api/me/password`, `/api/me/api-key`, `/api/health`, `/api/push/key`, `/api/img`, `/api/libraries*` (read), `/api/playback/home`, `/api/playback/continue`, `/api/playback/next-up`, `/api/playback/libraries*`, `/api/playback/search`, `/api/playback/titles/*`, `/api/playback/episodes/:id`, `/api/playback/plan`, `/api/devices*`, `/api/library*`, `/api/works/:id` with its `streams`, `watch-state`, `watched` and `rating`, `/api/files/:id/streams` and `keyframes`, `/api/playback/sessions*`, `/api/playback/decision`, `/api/video/files/:id/stream` with `stream-url`, `/api/video/transcodes*`, `/api/collections` and `/api/collections/:id` (read), `/api/works/:id/collections` and `/api/playlists*`. A signed video link is checked against the person's access each time it is used, so it stops working when access is taken away. Every other route answers 403 `{ error }` until it is taught the rule. Music is all or nothing for now: `/api/music/*` and the OpenSubsonic API (`/rest/*`, error code 50) are open to them only when there is a music library and they may see every one. The newsletter they receive is limited to their libraries too. A rating cap (`ratingCap`) goes through the same check, so both limits always apply together: for anyone with either limit, every `/api/works/:id…` and `/api/files/:id…` route answers 404 for a title outside it, before the handler runs. Admins, and users left on `libraryAccess: "all"`, are unaffected.
- **Playback rules**: an admin can set, per user, `playback: { play, remote, transcode, download, maxStreams, maxRemoteBitrateKbps, schedule }` (`PATCH /api/users/:id`). Nothing set means everything is allowed. `play: false` turns playback off; `remote: false` allows playing only from the home network (see below); `transcode: false` refuses video that would need converting, and sends music as the file is, whatever format or bitrate was asked for; `download: false` refuses downloads (today: music offline manifests and OpenSubsonic `download`; a direct-play video stream is the file itself); `maxStreams` (1 to 10) limits streams at once, counted from open playback sessions, and an account's limit counts its managed profiles too; `maxRemoteBitrateKbps` refuses video files above that average bitrate away from home, and files Muse has not measured yet (it does not apply to music, which has its own stream profiles). Unknown rule names and wrong types are refused with 400, never dropped; `null` puts a rule back to its default. The rules are checked in the sign-in guard for every play route (video stream, signed stream links, subtitles, the playback decision, starting a session, `/api/music/stream/:fileId`, playing on a hardware player; stopping, pausing and volume always work), for cookies, API keys and app tokens alike, and by OpenSubsonic `stream`/`download`: 403 `{ error, code: "playback-policy" }` with a message for the viewer. Admins are never limited. A managed profile gets the stricter of its own rules and its account's. A person with playback rules cannot switch to a Plex Home profile (`/api/me/plex-home/:id`, 403).
- **Parental controls**: a person's limits are `ratingCap`, `parental: { allowUnrated, blockedTags, allowedTags }` and the hours in `playback.schedule`. An admin sets them on any user (`PATCH /api/users/:id`); an account holder sets them on their managed profiles (`PATCH /api/profiles/:id`, with `schedule` at the top level). `ratingCap` is a US rating (`PG-13`, `TV-14`) or a rating in another country's system written `GB:12` (country, colon, rating; `GET /api/ratings` lists them; anything else is refused). With a limit in another country's system, a film or show is judged by its rating in that country, or by its US rating at the same age when that country has not rated it. Titles with no rating are hidden under any limit unless `allowUnrated` is true. A title carrying a tag in `blockedTags` is hidden; with `allowedTags`, only titles carrying one of them show (tags are compared without case). `schedule` is up to 14 entries `{ days: [0-6], from: "HH:MM", to: "HH:MM" }` (0 = Sunday, `to` up to `24:00`, in the server's time zone, `TZ`); outside them every play route answers 403 with the reason; a player that fetches in ranges or segments stops at its next request (a window cannot cross midnight: use two entries). In these objects `null` removes a setting. A managed profile is also held to its account's settings: a title must be within both rating limits (whatever system each is in), blocked tags add up, and allowed tags, unrated titles and hours need both. The account holder sees and changes the limits on their profiles (`parental` and `schedule` are left out of `GET /api/profiles` for a managed profile); settings on the account itself are an admin's. Someone with tags set is held to the same short list of routes as someone limited to chosen libraries (the others answer 403), because only those apply tags; music is not filtered by tag, and with `allowedTags` set the music routes are closed. The newsletter uses the same check. Hidden titles answer 404 on every route, the same as titles outside someone's libraries. Titles from discovery (not in the library) are still judged by US rating only.
- **At home or away**: when unsure, away. A connection from a public address is away. A connection from a private address (10/8, 172.16/12, 192.168/16, loopback, link-local, IPv6 unique-local) with no forwarding header is at home; carrier and overlay ranges (100.64.0.0/10, so Tailscale) are away. A forwarded request (`X-Forwarded-For`, `Forwarded`, `X-Real-IP`, `CF-Connecting-IP`, `True-Client-IP`) is away unless it comes from a reverse proxy named in the `MUSE_TRUSTED_PROXIES` environment variable (addresses or CIDR ranges, comma-separated); then the viewer is the last address in `X-Forwarded-For` that is not one of those proxies, so the proxy must set that header itself. A NAT that hides the viewer's address without a header (Docker Desktop's port forwarding) cannot be told apart from a direct connection: name its address in `MUSE_TRUSTED_PROXIES` and its requests count as away.
- **Removing titles**: the `delete` role lets a member call `DELETE /api/library/:id` for titles they may see (404 otherwise). Without it, only admins.

## Routes

### Health and API description
| Method | Path | What it does |
|---|---|---|
| GET | `/api/health` | Liveness & DB readiness (`SELECT 1`), public. Returns `200 { ok: true, db: true, tmdb }` or `503 { ok: false, db: false, error: 'database_unavailable' }`. |
| GET | `/api/openapi.json` | OpenAPI 3.1 description of every route. |
| GET | `/api/events` | Live updates as Server-Sent Events. Event names: `activity`, `queue`, `attention`. The web app reloads the matching data when one arrives. |

### Accounts and sign-in (`auth.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/auth/status` | Whether setup is needed and which sign-in methods are on. |
| POST | `/api/auth/setup` | `{ username, password }`: creates the first admin. Only works before any account exists. |
| POST | `/api/auth/login` | `{ username, password }`: starts a session. |
| POST | `/api/auth/logout` | Ends the session. |
| POST | `/api/auth/plex` | Starts Plex PIN sign-in; returns the PIN and the URL to send the user to. |
| POST | `/api/auth/plex/:id` | `?invite=` optional. Polls the PIN; signs in once approved. A new Plex account gets in if it's the first account, has a valid invite, or the owner shares Plex with it (friends and Plex Home). A shared account whose email matches an existing account is linked to it. A clashing username gets a number added. |
| GET | `/api/auth/invite/:token` | Public. `{ email, expiresAt }` for a valid invite; 410 if expired or used. |
| POST | `/api/auth/invite/:token` | Public. `{ username, password }`: accepts the invite with a new account and signs in. 409 if the username is taken, 410 if the invite is gone. |
| POST | `/api/auth/jellyfin` | `{ username, password }`: sign in with a Jellyfin/Emby account. |
| GET, POST | `/api/auth/jellyfin/quick-connect` | Public. `GET` reports `{ enabled, serverName? }`; `POST` starts a Jellyfin Quick Connect code `{ secret, code, serverName }`. |
| POST | `/api/auth/jellyfin/quick-connect/check` | Public. `{ secret, invite? }`: polls Quick Connect approval; signs in and returns `{ done: true }` once approved (else `{ done: false }`). |
| GET | `/api/auth/oidc/start` | Redirects to the OpenID Connect provider (authorization code + PKCE). |
| GET | `/api/auth/oidc/callback` | Where the provider sends the user back. |
| GET, PATCH | `/api/me/playback-preferences` | The signed-in person's own playback choices, kept on the server so every client follows them. GET → `{ preferences, account, device, defaults }`: `preferences` is what applies, `account` what they have set, `defaults` the built-in values. With `?device=<id>` (the id the client sends with playback sessions, up to 80 printable characters) `device` holds what that device overrides and `preferences` includes it. PATCH takes any of the choices and answers the same shape; with `?device=` it changes that device only; `null` removes a choice (back to the account's value, or the default). Unknown keys and wrong types are refused, never dropped. Choices: `audioLanguage`, `subtitleLanguage` (a two or three letter language code, or null), `subtitleMode` (`off`, `forced`, `always`), `subtitleBurnIn` (`auto`, `never`), `subtitleSize` (`small`, `medium`, `large`), `subtitleColor` (`white`, `yellow`), `subtitleBackground` (`none`, `shadow`, `box`), `homeQualityKbps`, `remoteQualityKbps` (whole kbps from 200 to 1000000, null = original), `autoPlayNext`, `skipBackSeconds`, `skipForwardSeconds` (5 to 120), and `skipIntro`, `skipCredits`, `skipRecap`, `skipPreview` (`off`, `ask`, `auto`). Overrides are kept for up to 50 devices. These are preferences; an admin's playback rules always win. |
| GET | `/api/me` | The signed-in user. `playback` is what applies to them now: `{ play, remote, transcode, download, maxStreams, maxRemoteBitrateKbps, schedules }` (`schedules`: the hours that apply, one list per rule holder; now must fall inside each) (for a managed profile, already the stricter of its own and its account's). |
| GET | `/api/ratings` | The ratings a limit can be set to: `{ us: ["G", …], systems: [{ country: "GB", name: "United Kingdom", ratings: ["U", "PG", "12A", …] }] }`. A limit in another country's system is written `GB:12`. |
| GET | `/api/profiles` | The profiles this device can switch between: the account and the managed profiles under it. `[{ id, name, avatar, hasPin, managed, ratingCap, parental, schedule, current }]`. Someone with no managed profiles gets just themselves. |
| POST | `/api/profiles/:id/switch` | Switches this browser or signed-in app to that profile. Body `{ pin }` (4 to 8 digits) when the profile has one. Going from a managed profile to the account's own profile always needs proof: its PIN, or `{ password }` (the account password) when it has no PIN. 400 `{ error, needs: "pin" \| "password" }` without it, 403 when wrong. Wrong tries are counted on the profile: after 5 in a row, 429 for 15 minutes; after 10, 429 until the profile is reset (that person signs in again, or the account holder sets a new PIN). A browser gets a new session cookie and the old session ends; an app keeps its token, which now belongs to the profile. 404 for a profile outside the caller's household; 400 with an API key. |
| POST | `/api/profiles` | The account holder (not a managed profile) adds a managed profile: `{ name, avatar?, ratingCap?, pin?, parental?, schedule? }` → 201 `{ id }` (`avatar` is an uploaded picture as a `data:` URL). A managed profile has no email or password, is never an admin, never sees more libraries than its account, and has its own watch state, ratings and watchlist. It cannot set a password or link a Plex or Jellyfin account; its requests count against its account's quota. `ratingCap` is a US rating (`G`, `PG`, `PG-13`, `R`, `NC-17`, `TV-Y`, `TV-Y7`, `TV-G`, `TV-PG`, `TV-14`, `TV-MA`), a rating in another country's system such as `GB:12` (`GET /api/ratings`), or null; a holder who has a limit must give one no looser than their own. Up to 12 profiles per household; 409 when the name is taken. |
| PATCH, DELETE | `/api/profiles/:id` | The account holder changes a managed profile (`{ name?, avatar?, ratingCap?, pin?, parental?, schedule? }`; see Parental controls above; `pin: null` removes it) or removes it (its devices are signed out). Changing the account's password signs out its profiles' browsers and apps too, and an admin tightening the account's `ratingCap` tightens its profiles. On the holder's own id, PATCH takes only `pin`. A PIN guards switching to that profile, so set one on adult profiles. PINs are stored hashed and never returned. |
| POST | `/api/me/api-key` | Makes a new API key for the signed-in user (shown once). |
| GET, PUT | `/api/me/views` | The user's saved library views. |
| GET, PUT | `/api/me/play-target` | Any signed-in user. Which player your Play button opens first: `{ target: muse/plex/jellyfin/emby }`, `muse` until you choose. It only orders `/api/works/:id/play`; a title that player does not have still plays wherever it can. |
| GET | `/api/me/quota` | The user's request allowance and what's left. |
| GET, PUT | `/api/me/watchlist` | `{ available, plex, enabled }`: whether what the user adds to their watchlist becomes requests (`enabled`, the only field PUT takes) and whether Plex is linked (`plex`). |
| GET | `/api/watchlist` | The signed-in user's watchlist, newest first: `type`, `tmdbId`, `title`, `year`, `addedAt`, `source` (`muse`, `plex`, `seerr`, `trakt` or `list`), `onPlex`, `onTrakt`, `posterPath`, `backdropPath`, `overview`. With Plex linked, opening it also pulls in Plex changes (at most every 5 minutes). |
| PUT | `/api/watchlist/:type/:tmdbId` | Adds a `movie` or `tv` title. Optional `{ title, year }` for titles TMDB can't be asked about. Also adds it to the user's Plex and Trakt watchlists when they're linked. Returns `{ type, tmdbId, title, onPlex }`; 404 if the title isn't known. |
| DELETE | `/api/watchlist/:type/:tmdbId` | Takes it off (and off Plex and Trakt). 404 if it isn't on the list. If Plex doesn't answer, it's gone from MUSE at once and the next sync takes it off Plex. |
| GET | `/api/me/logins` | `{ plex, password, jellyfin, sso }`: how the signed-in user can sign in. |
| POST | `/api/me/password` | `{ password, current? }`: sets or changes the user's password. `current` is required once one is set. |
| POST | `/api/me/plex` | Starts Plex PIN sign-in to link a Plex account to the signed-in user. |
| POST | `/api/me/plex/:id` | Polls the PIN; links once approved. 409 if that Plex account belongs to someone else. |
| DELETE | `/api/me/plex` | Unlinks Plex. 400 unless the user has another way to sign in. |
| POST, DELETE | `/api/me/jellyfin` | Self-service Jellyfin/Emby linking: `POST { username, password }` or `{ quickConnectSecret }` links the account (syncing stricter parental cap & avatar; 409 if linked elsewhere); `DELETE` unlinks (400 if last sign-in method). |
| GET | `/api/me/plex-home` | The profiles in the signed-in person's Plex Home (`[{ id, name, thumb, pin, managed, admin, ratingCap, current }]`; empty without Plex or a Home). |
| POST | `/api/me/plex-home/:id` | Switches this browser to that Plex Home profile. Body `{ pin }` (4 digits) when the profile has one: 400 without it, 403 when plex.tv says it's wrong, 404 if the profile isn't in the Home. Makes the profile's MUSE account on first use, applies its Plex restriction as its highest rating, ends the current session and starts one for the profile. |
| GET, POST | `/api/invites` | Admin. List invites; make one `{ email?, note?, roles?, days?, send?, baseUrl?, plexLibraries? }` (default 7 days, request and report roles). The token comes back once, in the POST response; the link is `<MUSE address>/#/invite/<token>`. With `send: true` the link is emailed to `email` through the first shared email channel instead (the address is the Public URL setting, else `baseUrl`) and no token is returned: 400 without an email channel, 502 if sending fails (no invite is kept). `plexLibraries` (section keys from `/api/plex/sharing`) also shares the owner's Plex server with `email`, which plex.tv invites to accept: 400 without an email, 502 if Plex says no (no invite is kept). `libraryIds` (Muse libraries; left out = every library, `[]` = none) and `playback` (playback rules, as on `PATCH /api/users/:id`) are what the new account starts with. They apply only to an account the invitation creates, never to one that already existed; a library deleted before the invitation is used is skipped. 400 for a library that does not exist, or `libraryIds` with the `admin` role. An invitation works once and until it expires; DELETE cancels it. |
| DELETE | `/api/invites/:id` | Admin. Cancels an invite. |
| POST | `/api/users/import-plex` | Admin. Adds everyone the owner shares Plex with (friends and Plex Home, managed users included); links by matching email. Returns `{ added, linked }`. |
| POST | `/api/users/import-jellyfin` | Admin. Adds everyone with an account on the connected Jellyfin or Emby server; links an unlinked MUSE account with the same username instead. Returns `{ added, linked, kind }`. |
| GET | `/api/users/accounts` | Admin. Accounts a person can be linked to: `{ plex: [{ id, name, thumb }] \| null, jellyfin: [...] \| null, jellyfinKind: 'jellyfin' \| 'emby' \| null }` (null when not connected or unreachable). |
| GET, POST | `/api/users` | List users (with `plexId`, `jellyfinId`, `libraryAccess` and `libraryIds`, null when they may see every library); add one `{ username, email?, password?, roles?, ratingCap?, quota? }`. |
| GET | `/api/plex/sharing` | Admin. `?serverId=` optional. The owner's Plex server (or requested server), read live from plex.tv: `{ available: false }` without a connected server and owner account, else `{ available: true, serverId, server, servers: [{ id, name }], libraries: [{ key, title, type }], shares: [{ userId, plexId, username, email, pending, libraries }] }`. `userId` is the matching MUSE account (by Plex account, else by email), or null; `pending` means the invite isn't accepted yet; `libraries` are section keys. 502 if plex.tv doesn't answer. |
| PUT | `/api/users/:id/plex-libraries` | Admin. `{ libraries: [sectionKey], serverId?, sharingSettings? }`: exactly the libraries (and optional granular `sharingSettings`: `allowSync`, `allowChannels`, `allowSubtitleAdmin`, `allowCameraUpload`, `filterMovies`, `filterTelevision`, `filterMusic`) this person can see on the Plex server. Shares with their linked Plex account, or by email when there's none; an empty list stops sharing. 400 without a Plex account or email, or for a library the server doesn't have; 502 if Plex says no. |
| GET | `/api/jellyfin/sharing` | Admin. `?serverId=` optional. Live libraries and per-user access/policy state on the connected Jellyfin/Emby server. |
| PUT | `/api/users/:id/jellyfin-libraries` | Admin. `{ serverId?, libraries?, enableAll?, isDisabled?, maxParentalRating?, maxActiveSessions?, enableVideoPlaybackTranscoding?, remoteClientBitrateLimit? }`: updates a linked Jellyfin/Emby user's libraries & `UserPolicy` safely via full-DTO merge. |
| POST | `/api/users/:id/jellyfin-provision` | Admin. Provisions a new Jellyfin/Emby user for an existing MUSE user, applies initial libraries/policy (including MUSE `ratingCap`), and links `jellyfinId` atomically (rolls back remote account on failure). |
| PATCH, DELETE | `/api/users/:id` | Change or remove a user. PATCH also takes `avatar` (a `data:image/png\|jpeg\|webp;base64,` URL or an `https://` address, or null), `plexId` and `jellyfinId` (the account's ID there, or null to unlink; 409 if someone else has it). You can't remove your own admin role or your last way to sign in. Library access: `libraryAccess` (`all`, the default, or `selected`) and `libraryIds` (the Muse libraries they may see when `selected`; replaces the list, and sending it alone implies `selected`). 400 for a library that does not exist or when the user is an admin (admins always see every library). The change applies to their next request, and a call that fails on any field changes nothing. Making a limited user an admin lifts the limit while they are one; it returns if the role is removed. `DELETE ?plex=unshare` takes away Plex access; `?jellyfin=disable\|delete` disables or removes their Jellyfin/Emby account. Playback rules: `playback: { play?, remote?, transcode?, download?, maxStreams?, maxRemoteBitrateKbps? }` merges into what is stored (see Playback rules under Who may call what); `null` removes a limit. `POST /api/users` takes `playback` too. `parental` and `ratingCap` as under Parental controls. |
| POST | `/api/users/:id/sign-out` | Admin. Signs the person out everywhere: their browsers and apps, and those on their managed profiles. Signing yourself out this way keeps the browser you are using. What they were playing ends. API keys, calendar links and OpenSubsonic passwords are separate credentials and are not touched. |
| GET | `/api/devices` | Any signed-in user. Every browser and app signed in as you: `[{ id, kind: "browser"\|"app", name, platform, version, userId, username, address, createdAt, lastSeenAt, current }]`, most recently seen first. An account holder also gets their managed profiles' devices; `?all=true` gives an admin everyone's. A browser is named from its user agent ("Chrome on Mac") until someone renames it. No tokens are ever returned. |
| PATCH, DELETE | `/api/devices/:id` | Your own device, one on a managed profile of yours, or any device for an admin; 404 otherwise. PATCH `{ name }` renames it. DELETE signs it out: the browser session is removed or the app's tokens are revoked, anything it has open ends, and it must sign in again. Its person's unused app pairing codes and signed stream links end with it (links are tied to the person, so a player elsewhere asks for a new one). Names take no control characters. |
| POST | `/api/auth/device/start` | Public (10 per address in 10 minutes). A TV or other app with no keyboard asks to be signed in: `{ clientDeviceId, deviceName, platform: tvos\|androidtv\|firetv\|ios\|ipados\|android\|other, appVersion? }` → 201 `{ userCode: "ABCD-2345", deviceCode, approvePath, expiresAt, pollSeconds }`. The device shows `userCode` (and, if it can, a QR code of the server's address followed by `approvePath`) and keeps `deviceCode` to itself. Codes last ten minutes and are stored hashed. An address keeps its three newest undecided codes and the server 200 in all: asking for more drops the oldest. The name is shown to the person approving, so invisible and direction-changing characters are removed from it. 409 when the server has no accounts yet; 429 past the limit. |
| POST | `/api/auth/device/poll` | Public. `{ deviceCode }`, asked every `pollSeconds`. 202 `{ status: "pending" }` until someone decides; then once 200 `{ status: "approved", deviceId, accessToken, accessExpiresAt, refreshToken, refreshExpiresAt, user: { id, username, avatar } }`. 410 `code: "device-code-gone"` for a code that was refused, has expired, has been used or is unknown: start again; 429 when asked far more often than `pollSeconds`. The token is sent as `Authorization: Bearer`, acts as the person who approved it (their libraries, limits and playback rules), and is renewed with `POST /api/auth/mobile/refresh`. |
| POST | `/api/devices/sign-in/check`, `/api/devices/sign-in/approve`, `/api/devices/sign-in/refuse` | Any user signed in with a browser session (403 for an API key or another device's token). `{ userCode }` (any case, dash optional). `check` answers `{ deviceName, platform, address, expiresAt }` so the person sees which device is asking, and changes nothing. `approve` signs that device in as the caller, on the profile they are using; `refuse` turns it away, and also takes back the caller's own approval until the device has collected its token. A code is approved once. 404 for a code that is not waiting; 429 after ten wrong codes in 15 minutes from one person or address. The device then shows under `/api/devices` and is signed out there. |
| GET | `/api/activity/sign-ins` | Admin. The sign-in log, newest first: `[{ id, at, kind: "sign-in"\|"sign-in-failed"\|"sign-out"\|"signed-out", device, address, userId, username }]`. `?limit=` (default 100, up to 500), `?userId=`. `signed-out` is a device signed out by someone else or by an admin. A failed sign-in for a name that matches no account is logged without the name that was typed. Kept 90 days; removing a person removes their lines. Past 30 failed sign-ins a minute, further ones are not written down. Playback history is under Play history (`/api/history`). |
| GET, PUT | `/api/settings/auth` | `{ publicUrl?, oidc? }`. |

### Local HTTPS (`local-tls.ts`)
Gives the server its own HTTPS name on the LAN (`<id>.lan.muse360.tv`, same port as HTTP) through the aggregator. The web app calls these by itself when opened at `http://<private IPv4>:<port>`.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/me/local-https` | Signed in. `{ enabled, host, ready }`: the name (or null) and whether a certificate is loaded. |
| POST | `/api/me/local-https` | Signed in. `{ ip }` (private IPv4 the browser reached us on): points the name at it, gets a name the first time, fetches the certificate if missing or due. `{ host, ready }`. 400 for a public address, 501 when off (no aggregator or `MUSE_LOCAL_HTTPS=off`). |
| POST | `/api/me/local-https/handoff` | Signed in. `{ code }`: one-time code (60 s) to carry this session to the HTTPS name. |
| GET | `/api/auth/local-https/ping` | Public, `Access-Control-Allow-Origin: *`. `{ ok: true }`: the web app checks the HTTPS name reaches us before moving over. |
| POST | `/api/auth/local-https/claim` | Public, HTTPS only. `{ code }`: trades a hand-off code for a session cookie. 400 over plain HTTP or for a used/expired code. |

### Server certificate (`server-cert.ts`)
The server makes one long-lived key and a self-signed certificate (20 years; renewed around the same key a year before it ends), keeps the key sealed, and shows the certificate to TLS clients that connect by address on the usual port. Clients that name the local HTTPS host get that certificate instead. If the secret key that sealed it changes (a restore onto another machine), the stored key is kept, the server says so in its log and runs with a temporary certificate that paired apps refuse; putting the old secret key back restores the pinned one. Apps pin it at pairing: see "Connecting from outside" under the Muse Playback API.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/auth/server-certificate` | Public. `{ sha256, spkiSha256, notAfter, pem }`: the certificate's SHA-256 (hex), its public key's SHA-256 (base64), when it ends, and the certificate itself. |

### Network and remote access (`remote-access.ts`, `port-mapping.ts`)

Muse can be reached from outside the home by a direct connection: it asks the router for a port (PCP, then NAT-PMP, then UPnP; standard library only, no dependency), renews it every 30 minutes, notices a public IPv6 address and asks a UPnP router to let connections in on it, and can be tested from outside. What it holds at the router is noted in the database, so a port is given back when the switch goes off, when another port is asked for, when Muse stops, and after a restart that found the switch off. A router is believed only at the default route's own address: an answer from any other device on the network is ignored. Nothing is relayed. Both switches are off until an admin turns them on: opening a port puts the sign-in page on the internet. Shown on Settings, Network.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/network/remote-access` | Admin. `{ settings: { portMapping, externalPort, register }, cloud, state, message, help, port, lan, localOnly, checkedAt, mapping, ipv6: { addresses, firewallOpened }, test, tests: { tests, failed, lastFailure }, registered }`. `state`: `off`; `open` (the router passes the port, or one was forwarded by hand, but nothing outside has tried it); `reachable` (the last test from outside got through); `no-public-address` (the router's outside address is private or shared by the provider, 100.64.0.0/10: a direct connection cannot work; `help` points to Tailscale or a reverse proxy); `no-router` (nothing answered PCP, NAT-PMP or UPnP); `local-only` (`HOST` is this computer only and no port was entered by hand; `localOnly` says the same whatever the state). A test that got through outranks the rest, and stops counting when the port or the outside address changes. `message` and `help` are sentences to show as they are. `mapping` is `{ protocol: "pcp" | "nat-pmp" | "upnp", externalPort, externalAddress }` or null. `tests` counts tests from outside and how many failed, kept on this server only. `cloud` is false when the aggregator is off. |
| PUT | `/api/network/remote-access` | Admin. Any of `{ portMapping, externalPort, register }`. `portMapping`: ask the router for the port and keep it (turning it off gives the port back; the router is asked once, and one that misses it drops the port itself within two hours). `externalPort` (1 to 65535, or null): the outside port when it was forwarded by hand. `register`: send this server's address to Muse's cloud so paired apps can find it away from home (turning it off removes it; if the cloud is away then, `registered.error` says so and Muse tries again). Answers the new status. |
| POST | `/api/network/remote-access/test` | Admin. Asks Muse's cloud to connect back to this server on its outside port, and answers the new status with `test: { at, reachable, address, reason }`. `reachable: null` means the test could not be run (cloud off, or it does not offer the test yet) and is not counted as a failure. The router is asked first, then the cloud gets 20 seconds, so allow half a minute. A second request while one runs waits for it and gets the same answer. |
| GET | `/api/auth/reachability/:nonce` | Public. `{ muse: true }` only while a test is waiting and only for that test's value; otherwise 404. What the cloud asks for to prove it reached this server and not something else on the port. |

**What Muse's cloud is asked** (the receiving side is not in this repository): `POST /v1/remote/reachability` `{ port, nonce, ipv6: [addresses] }` → `{ reachable, address?, reason? }`; `POST /v1/remote/address` `{ serverId, port, ipv6, reachable }` (when the switch goes on, every six hours, and when the port or a test's verdict changes) or `{ serverId, remove: true }`. The IPv4 address is never sent: the cloud uses the address the request comes from. Only addresses are stored; no media passes through it.

**Docker.** A router is found by multicast and maps a port to the address that asked, so automatic port opening needs the container on the host's network (`network_mode: host`). With the default bridge network, publish the port (`ports: ["4000:4000"]`), forward the same port on the router by hand, and enter it as `externalPort`; the test from outside then works the same way. `MUSE_GATEWAY` names the router when it is not the default route.

### Library (`app.ts`, `routes-core.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/library` | Every library entry (movies, shows, artists, albums). For someone with a rating cap, this and the other library reads (`index`, `search`, `page` and its `total`, `/api/works/:id` (404), `/api/calendar`) leave out films and shows whose US rating isn't within it, unrated ones included; music always shows. |
| GET | `/api/library/index` | Compact index of the whole library, for big libraries (includes `museId` when linked). |
| POST | `/api/library/lookup` | `{ keys: string[] }`: which of these titles (`movie-<tmdbId>`, `tv-<tmdbId>`, `artist-<mbid>`, `album-<mbid>`, `track-<mbid>`, `ms_<type>_<ulid>`, `muse-<museId>`, or work UUIDs) are in the library. |
| GET | `/api/library/search` | `?q&limit`: search the library by title or exact pasted MuseID (`ms_*`). |
| GET | `/api/library/page` | One page of the library with filters and sorting: `type`, `kind` (`artist\|album\|track` for music), `q`, `status`, `decade`, `genre`, `tag`, `monitored`, `targetId` (UUID or `default`), `rootFolderId` (UUID or `none`), `sort`, `dir`, `offset`, `limit`. `status`: `available` (on disk), `wanted` (missing, downloading) or `skipped` (missing, not downloading); each entry carries the same `status`, `rootFolderId`, `targetId`, plus optional `museId`, `rating`, `contentRating`, and `scores` (`imdb`, `rottenTomatoes`, `metacritic`) when available. Returns `{ total, items, decades, genres, tags }`; genres come from canonical MuseID / TMDB, MusicBrainz, or imported metadata, kept in the indexed `work.genres` column. |
| GET | `/api/library/ids` | Admin. Same filter query parameters as `/api/library/page` (plus optional `limit` up to 5000). Returns `{ total, ids, truncated }` for Mass Editor "Select all matching". |
| GET | `/api/library/health` | Library problems (missing folders, duplicates and so on). |
| GET | `/api/library/duplicates` | Cleanup: `{ groups, freeableBytes }`. Each group is one movie or episode (same version and edition) held more than once, in MUSE's files or in Plex/Jellyfin's (mapped back through folder mappings, only files MUSE can reach): `{ id, workId, title, year, label, keep, remove[] }`, each copy `{ path, size, quality, servers, inLibrary }`, removals with `why`. The title's Quality Target picks the kept copy; ties keep the one in the title's folder, then the larger. Files holding different episodes are never grouped. |
| POST | `/api/library/duplicates/clean` | `{ paths? }` (admin): moves the extra copies (all, or just these paths; kept copies are never moved) to the recycle folder and rescans the media servers. Returns `{ removed, freedBytes }`. One undoable Activity entry (`cleanup`) per title. |
| POST | `/api/library/export-nfo` | `{ kind?, limit? }` (admin): atomically writes Kodi/Jellyfin `.nfo` sidecar files (`movie.nfo`, `tvshow.nfo`, `<ep>.nfo`, `artist.nfo`, `album.nfo`) with `<uniqueid type="muse" default="true">` alongside TMDB/TVDB/IMDb/MusicBrainz IDs across active library works on disk. |
| GET | `/api/tmdb/*` | TMDB passthrough (through the cache and aggregator). Read-only areas only. For someone with a rating cap (a kid's Plex Home profile, or set by an admin), lists of titles keep only those with a US rating within the cap; unrated titles are left out. A single title above the cap (`movie/<id>`, `tv/<id>` and anything under them) is 403. |
| GET | `/api/title/:kind/:id` | A whole title page: TMDB plus ratings, links, where to watch. With the shared aggregator, `muse.credits` (cast with TMDB person IDs, key crew, creators) and `muse.production` (studios, networks, countries, budget, box office, tagline, homepage, season and episode counts) carry the MuseID record's version, which the page shows over TMDB's own; trailers stay TMDB's, in the viewer's language. 403 when it's rated above the viewer's cap. |
| GET | `/api/artwork/:kind/:id` | Transparent ClearLogos, Fanart.tv backdrops/banners, and HD artist portraits (`kind`: `movie \| tv \| artist \| album`, optional `?tmdb=` fallback for TV), cached locally from the shared aggregator. |
| GET | `/api/anime/relations/:provider/:id` | AniList community score, studios, live next-episode countdown, and franchise watch order (`Prequel → Sequel → Movie → OVA`), annotated with TMDB links and local library status. |
| GET | `/api/releases/dates/:tmdbId` | `?region=US`: normalized Theatrical, Digital, and Physical (Blu-ray) street dates plus streaming providers for a movie (also used by movie release-date availability automation). |
| POST | `/api/aggregator/batch` | `{ kind: 'titles' \| 'music', items, cacheOnly?, language? }`: 1-call batch hydration for up to 50 movie/TV titles or music artists/albums through the aggregator. |
| GET | `/api/popular?kind=movie\|tv` | The 20 titles most MUSE installs read this week, from the aggregator: `{ titles: [{ id, installs, title or name, poster_path, … }] }`. Empty without an aggregator. Filtered by the viewer's rating cap, like `/api/tmdb/*`. |
| GET | `/api/lists` | MUSE's featured lists, from the aggregator: its own charts first (trending, top 250, coming soon, popular on MUSE, best of the year; IDs `muse-…`), then featured copies of Trakt lists (`trakt-…`). `{ lists: [{ id, source (muse, trakt or tmdb), title, description, url, owner, count, etag, builtAt, items }] }`, each with its first 20 titles. A title is `{ media_type, id (TMDB), rank, title or name, overview, release_date or first_air_date, vote_average, poster_path, backdrop_path }`. Empty without an aggregator. |
| GET | `/api/lists/search?q=` | Lists whose title matches (`q` 2–100 characters): ours first, then public Trakt lists not copied yet (opening one copies it). `{ lists: [...] }` without `items`. |
| GET | `/api/lists/resolve?url=` | A pasted Trakt (`trakt.tv/users/<user>/lists/<slug>`, `trakt.tv/lists/<id>`) or TMDB (`themoviedb.org/list/<id>`) link as `{ id }`. 404 for anything else, with its own message for IMDb links (IMDb's pages turn away servers). |
| GET | `/api/lists/:id` | One list with every title (also the signed-in user's Trakt lists: `me-watchlist`, `me-recs-movie`, `me-recs-tv`, `me-list-<id>`, 401 for others), plus `count` and `builtAt` (when its titles last changed). A Trakt or TMDB list nobody has opened yet is copied first. 404 if there's no such list; 503 without an aggregator. For someone with a rating cap, its titles (like `/api/lists` and the Home shelves of `/api/lists/subscriptions?items=1`) are only those rated within it. |
| GET | `/api/lists/subscriptions` | The user's subscriptions: `{ id, listId, title, mode, options, syncedAt, result, acted, createdAt }`. With `?items=1` each also has its list's first 20 titles (for Home). |
| POST | `/api/lists/subscriptions/preview` | `{ listId, mode, options? }` → what subscribing would do, without doing it: `{ total, matching, owned, excluded, onWatchlist, toAct, firstSync, perSync, sample }`. |
| POST | `/api/lists/subscriptions` | Subscribe `{ listId, mode, options? }` (subscribing again replaces it). `mode`: `shelf` (shown on Home), `watchlist` (new titles go on the user's watchlist) or `add` (added, or asked for under the user's own permissions, quota and rating cap). `options`: `types` (`movie`, `tv`), `minRating`, `yearFrom`, `yearTo`, `perSync` (default 25 a check), `onLeave` (`keep` or `unmonitor`: stop searching for a title once it leaves the list), `plexCollection` (admins only, else 403: keep the list's titles that each Plex library has as a collection there, promoted to Home; works with any mode). Checked every 3 hours. A check's `result` has `plex` when a Plex server couldn't be updated. |
| PATCH, DELETE | `/api/lists/subscriptions/:id` | Change `{ mode?, options? }`, or unsubscribe (what it added stays; the Plex collections it made are deleted, and if Plex can't be reached it's a 502 and you stay subscribed). 404 for someone else's. |
| POST | `/api/lists/subscriptions/:id/sync` | Check it now; returns `{ added, requested, watchlisted, owned, excluded, filtered, waiting, refused, left }`. |
| GET | `/api/lists/exclusions` | Titles no list adds again: `{ type, tmdbId, title, reason, createdAt }`. A title lands here when it's removed from the library after a list added or asked for it. |
| PUT, DELETE | `/api/lists/exclusions/:type/:tmdbId` | Exclude one (`{ title }`), or allow it again. Admin only. |
| GET | `/api/me/trakt` | `{ available, connected, username, expired, history }`. `available` is false when the aggregator has no Trakt app. |
| POST | `/api/me/trakt/auth` | Starts Trakt OAuth 2.0 + PKCE sign-in (`{ mode: 'pkce', authUrl, expiresIn, interval }`, redirecting back through the aggregator's `/trakt/callback` relay), falling back automatically to device code (`{ mode: 'device', userCode, verificationUrl, expiresIn, interval }`) on older aggregators. |
| POST | `/api/me/trakt/auth/poll` | `{ state }`: `pending`, `slow_down`, `connected` (with `username`; exchanges the PKCE code directly with `auth.trakt.tv/oauth/token` and syncs the watchlist right away), `expired`, `denied` or `failed`. |
| DELETE | `/api/me/trakt/auth` | Cancels an in-progress Trakt sign-in (`204`). |
| POST | `/api/me/trakt/device` | Legacy device-code sign-in start: `{ mode: 'device', userCode, verificationUrl, expiresIn, interval }`. |
| POST | `/api/me/trakt/device/poll` | Legacy poll alias for `/api/me/trakt/auth/poll`. |
| PUT | `/api/me/trakt/history` | `{ enabled, past? }`: send the user's finished plays (in Muse's own player, on Plex or on Jellyfin, matched to a TMDB title) to their Trakt history, from now on, or with `past` everything already recorded too. Each play is sent once, every 15 minutes. 409 when Trakt isn't connected. Returns `{ history }`. |
| DELETE | `/api/me/trakt` | Disconnects Trakt and revokes the token. |
| GET | `/api/me/trakt/lists` | The user's Trakt watchlist, recommendations, own lists and liked lists as list summaries (`{ lists }`; public liked lists use MUSE's `trakt-<id>` copy). Empty when not connected. |
| GET, PATCH | `/api/works/:id` | One library title with its files, seasons, history, `tags`, and live `upgradeStatus` (`{ wanted, summary }`) for movies and albums. Each unit carries `poster` (season art), `still` (episode image), `overview` and `runtime` once episodes have synced from TMDB. PATCH `{ monitored?, targetId?, ordering?: aired/dvd/absolute, versions?, tags? }`. |
| GET | `/api/tags` | All library tags in use with title counts (`[{ tag, count }]`). |
| POST | `/api/works/bulk` | Admin. `{ workIds, action: edit \| monitor \| unmonitor \| monitor-preset \| set-target \| set-root \| set-ordering \| rename \| search \| refresh-metadata \| notify-servers \| keep \| add-collection \| add-tag \| remove-tag \| remove, monitored?, preset?, targetId?, rootFolderId?, moveFiles?, ordering?, collectionId?, tag?, addTags?, removeTags?, notifyMediaServers?, deleteFiles? }`: Sonarr/Radarr-grade bulk operations across up to 500 library works per call. `edit` applies multiple field changes in one shot; `set-root` with `moveFiles: true` atomically moves media files plus subtitle/NFO/artwork sidecars with per-item error isolation and notifies media servers (unless `notifyMediaServers: false`); `rename` notifies media servers automatically; `notify-servers` triggers targeted path refreshes on configured Plex/Jellyfin/Emby/Subsonic servers; `remove` supports optional `deleteFiles: true` (recycles files and notifies media servers). Returns `{ ok, action, updated, movedFiles?, notifiedServers?, errors? }`. |
| PATCH | `/api/units/:id` | `{ monitored }`: one season or episode. |
| POST | `/api/works/:id/monitor-future` | Only download new episodes from now on. |
| POST | `/api/works/:id/monitor-preset` | Admin. `{ preset: all \| future \| missing \| first-season \| latest-season \| none }`: apply a Sonarr-style monitoring preset across a series' seasons and episodes. |
| POST | `/api/works/:id/search` | Search indexers for this title now. |
| POST | `/api/works/:id/probe` | Admin. Run `ffprobe` across all files for a work, persist real codec, HDR, audio, bitrate, and subtitle MediaInfo into `file.facts`, and refresh each file's stream rows. |
| GET | `/api/files/:id/streams` | One file's tracks, read from `ffprobe` at scan time: `{ fileId, workId, unitIds, durationMs, probedAt, streams, keyframes }`. Each stream is `{ idx, kind: video/audio/subtitle, codec, profile, level, language, title, isDefault, isForced, bitRate, width, height, bitDepth, frameRate, pixFmt, colorTransfer, colorPrimaries, hdr: [dv/hdr10plus/hdr10/hlg], dvProfile, channels, channelLayout, sampleRate, atmos, isText, isHearingImpaired }` where `idx` is the stream's index in the container; cover art and attachments are left out. `keyframes` is `{ streamIndex, count, indexedAt }` or `null` until the background `index-streams` job has indexed the file. `probedAt: null` with no streams means the file is still waiting for that job (new, or replaced on disk since it was read). 404 for a title above the caller's rating cap. |
| GET | `/api/works/:id/streams` | The same, for every file of a title (one entry per file, ordered by path). 404 for a title the caller may not see. |
| GET | `/api/files/:id/keyframes` | `{ fileId, streamIndex, ptsMs, indexedAt }`: presentation times of the main video stream's keyframes, in milliseconds from the start of the file, ascending (where segments can be cut without re-encoding). 404 until indexed. |
| GET, DELETE | `/api/works/:id/subtitles` | List embedded & sidecar subtitle tracks per video file; DELETE (admin) `{ path }` removes a sidecar subtitle inside the work's folder. |
| GET | `/api/works/:id/subtitles/search` | Admin. `?language&season&episode`: search OpenSubtitles candidates for interactive download. |
| POST | `/api/works/:id/subtitles/download` | Admin. `{ targetFileId, fileId, language? }`: download a chosen OpenSubtitles `.srt` next to a video file. |
| POST | `/api/works/:id/merge` | `{ from }`: fold another entry into this one. |
| POST | `/api/works/:id/match` | `{ type, tmdbId?, mbid?, museId? }`: identify or re-match a title by TMDB ID, MusicBrainz ID, or canonical MuseID (atomically clears stale `muse_id` and replaced provider aliases before refreshing). |
| POST | `/api/works/:id/refresh` | Admin. Force-refresh a work's metadata directly from canonical MuseID / TMDB / MusicBrainz. |
| POST | `/api/works/:id/nfo` | Admin. Write Kodi/Jellyfin `.nfo` sidecar file(s) (`movie.nfo`, `tvshow.nfo` + episode `.nfo`s, `artist.nfo`, or `album.nfo`) with canonical MuseID and crosswalk IDs for a single work. |
| PATCH | `/api/files/:id` | `{ unitIds }`: match a file to episodes by hand. |
| GET, PUT | `/api/settings/home` | `{ libraryOnly }`. When true, the web app builds the featured titles and the rows on Home from titles in the library and asks nothing of the trending catalogue. Anyone signed in reads it; an admin sets it. Off by default. |
| GET, POST | `/api/libraries` | A library is a named group of root folders of one kind. List: `{ id, name, kind: movie/series/music, isDefault, works, createdAt, updatedAt }`, plus `options` and `folders: [{ id, path }]` for admins only. POST (admin) `{ name, kind, options? }` creates an empty library; names are unique ignoring case (409). Each kind has one default library (`isDefault`), where folders added without a library land; existing installs get it automatically (`Movies`, `TV shows`, `Music`) and it is recreated on demand if deleted. Someone limited to chosen libraries sees only those here (404 for the others by id). |
| GET, PATCH, DELETE | `/api/libraries/:id` | Read one; PATCH (admin) `{ name?, options? }` where `options` is a free-form JSON object (16 KB at most) that replaces the stored one (a library's `kind` is fixed); DELETE (admin) removes an empty library, 409 while it still has root folders. |
| GET, POST | `/api/root-folders` | List (with `libraryId` and live `exists`, `readable`, `writable`, `status`, `error`, and `suggestedPath` diagnostics for unmounted/unwritable folders); add `{ path, kind: movie/series/music, libraryId? }` (without `libraryId` the folder joins the default library of its kind, created on first use; a library of another kind is a 400, an unknown one a 404; validates readability with permission, broken-symlink, and case-mismatch diagnostics). |
| POST | `/api/root-folders/:id/remap` | Admin. `{ path }`: atomically remap a root folder (e.g. from Radarr/Sonarr `/media/media/movies` to Muse `/data/media/movies`), rewriting `work.path`, `work.root_folder_id`, and `file.path` prefixes (merging cleanly if the destination root already exists), unblocking stuck `EACCES`/`library-path-error` downloads, and returning `{ id, path, kind, writable, worksUpdated, filesUpdated, retriedDownloads, merged }`. 409 when the new path is already a folder in another library (move one of them first). |
| PATCH | `/api/root-folders/:id` | Admin. `{ libraryId }`: move a root folder to another library of the same kind (400 for another kind, 404 for an unknown library). |
| DELETE | `/api/root-folders/:id` | Remove a root folder. |
| POST | `/api/root-folders/:id/scan` | Rescan it. |
| GET | `/api/activity` | `?before&limit&kind&q`: history, newest first, with optional event-kind and search filtering. |
| POST | `/api/activity/:id/undo` | Undo an action that can be undone (rename, delete and so on). |
| GET | `/api/attention` | `?kind&limit&offset`: open items needing attention (paginated, admin-only). |
| GET | `/api/attention/summary` | Lightweight open attention counts grouped by `kind`, `suggestedCount` of ready `Use <Title>` folder suggestions, plus top preview titles (admin-only). |
| GET | `/api/attention/bulk-status` | Live progress snapshot of the background bulk auto-match / accept-suggestions runner (admin-only). |
| POST | `/api/attention/bulk-rematch` | `{ kind?, onUnmatched? }`: start a background bulk auto-match across open `metadata-deleted` and/or `unmatched-folder` items (admin-only). |
| POST | `/api/attention/bulk-accept-suggestions` | Accept all open `unmatched-folder` items that already have a `Use <Title>` (`match-folder`) suggestion in the background with zero extra TMDB lookups (admin-only). |
| POST | `/api/attention/bulk-cancel` | Stop an in-flight bulk auto-match or accept-suggestions run (admin-only). |
| POST | `/api/attention/bulk-dismiss` | `{ kind? }`: bulk-resolve open attention items ("Keep as is", files untouched; admin-only). |
| POST | `/api/attention/:id/actions/:index` | Run one of an item's suggested fixes (admin-only). |

### Music (`music.ts`, `music-discover.ts`, `music-lists.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/music/search` | `?q&type=artist\|album`: find artists or albums (release groups, with Cover Art Archive URLs & library status) on MusicBrainz. |
| GET | `/api/music/discover` | Trending albums & artists (ListenBrainz sitewide), fresh & upcoming releases, and browsable music genres, annotated with library status. |
| GET | `/api/music/recommended` | Personalized music suggestions (`forYou`, `similarGroups`, `rediscover`, `topGenres`) from library genres, ratings, track plays, and ListenBrainz. |
| GET | `/api/music/genre/:genre` | Top MusicBrainz artists & albums for a genre/tag, annotated with library status. |
| GET | `/api/music/artist/:mbid` | Full discovery + library artist profile by MusicBrainz ID: Wikipedia bio & portrait, Fanart.tv ClearLogo & 16:9 backdrop, genres, rating, ListenBrainz top songs (`topTracks`), categorized discography (albums, EPs, singles, other), similar artists, and local library/play info. |
| GET | `/api/music/artist/:mbid/events` | Upcoming and recent live concerts & tours for an artist (cached from the shared aggregator). |
| GET | `/api/music/concerts` | `?limit=20`: upcoming non-cancelled concerts across followed artists in the local music library, sorted soonest first. |
| GET | `/api/music/album/:mbid` | Full discovery + library album profile by MusicBrainz ID: cover art, artist link, tracklist (from library or earliest official pressing, annotated with standalone song status), edition details, more by artist, similar artists, and local library/play info. |
| GET | `/api/music/track/:mbid` | Rich individual song (MusicBrainz recording) profile: album cover art, artist & album links, duration, genres, rating, MusicBrainz production/writing credits, releases it appears on, more by artist, and local standalone or album-track library info. |
| GET | `/api/music/lyrics` | `?artist&title&album?&duration?&fileId?`: keyless synced LRC / word-synced ELRC & plain-text lyrics via local `.lrc` sidecar or LRCLIB (cached), including saved per-track `offsetMs` (`number \| null`), `offsetUnavailable`, and `hasWordSync`. |
| PUT | `/api/music/lyrics/offset/:fileId` | `{ offsetMs: -15000..15000 }`: save an explicit per-track lyric timing offset in milliseconds (including explicit `0` to override embedded LRC offsets) for synced LRC / ELRC playback. |
| GET | `/api/music/preview` | `?artist?&title`: keyless 30-second audio preview URL (cached). |
| GET | `/api/music/stream/:fileId` | `?profile=original\|high\|medium\|low&format=opus\|aac\|mp3\|flac&bitrate=64..320&offset=<sec>`: Stream an owned music audio file directly with full HTTP `Range` (`206 Partial Content`) support, or adaptively transcoded via cached `ffmpeg` (Opus/AAC/MP3/FLAC) with live offset seeking. |
| GET | `/api/music/offline/manifest` | `?kind=playlist\|album\|liked&id=<uuid>&mbid=<mbid>&profile=original\|high\|medium\|low`: Return an offline PWA download bundle manifest (audio stream URLs, audio-meta, lyrics, cover art, and estimated bytes) for Cache Storage pinning. |
| POST | `/api/v1/music/offline/manifest/batch` | `{ items: [{ kind: liked\|playlist\|album, id?, mbid? }], profile?, format?: aac\|opus\|mp3\|flac }`: Multi-collection mobile offline download planner returning per-bundle track IDs, deduplicated track download assets with deterministic `etag`s, and total byte estimates. |
| GET | `/api/v1/music/mobile/discovery` | Public. Server discovery payload (`protocolVersion`, `serverId`, `serverName`, `lanUrl`, `publicUrl`, `authRequired`, `authMethods`) used by native mobile clients for LAN/WAN auto-routing. |
| POST | `/api/v1/auth/mobile/login` | Public (rate-limited). `{ username, password, clientDeviceId, deviceName, platform, appVersion? }`: authenticate a native mobile device and issue revocable Bearer access + rotating refresh tokens. |
| POST | `/api/v1/music/mobile/pair` | Authenticated. `{ serverName?, lanUrl?, publicUrl? }`: generate a 5-minute single-use QR pairing code and `musemusic://pair?...` URI (which carries `pin`, the server certificate's fingerprint; the answer has it as `certificate: { sha256, spkiSha256 }`) for the signed-in user. |
| POST | `/api/v1/auth/mobile/pair/redeem` | Public (rate-limited). `{ code, clientDeviceId, deviceName, platform, appVersion? }`: atomically redeem a single-use QR pairing code for scoped mobile Bearer + refresh tokens. |
| POST | `/api/v1/auth/mobile/refresh` | Public. `{ refreshToken, deviceName?, appVersion? }`: rotate mobile access and refresh tokens with replay/theft detection (reusing an already-rotated token revokes the device family). |
| GET, DELETE | `/api/v1/music/mobile/devices`, `/api/v1/music/mobile/devices/:id` | List connected native mobile devices (`?all=1` for admins) or revoke a device immediately (invalidating its Bearer token and terminating active SSE streams). |
| GET | `/api/v1/music/sync` | `?cursor=&limit=10..500`: cursor-based full cold-start & incremental delta sync across streamable tracks (with EBU R128 analysis & waveform peaks), albums, artists, playlists, likes, saved radio stations, lyric offsets, and deletion tombstones. |
| GET | `/api/v1/music/automotive/tree`, `/api/v1/music/automotive/search` | Apple CarPlay & Android Auto compact browse hierarchy (`?parentId=root\|tab:home\|tab:liked\|tab:playlists\|tab:albums\|tab:radio\|playlist:<id>\|album:<id>\|artist:<id>`) and voice search (`?q=&kind=&limit=`). |
| GET, PUT | `/api/music/remote/status`, `/api/music/remote/config` | Admin (LAN-only in Music-Only Remote Mode). Inspect Tailscale/Cloudflare Tunnel detection & Remote Access config (`{ mode: none\|custom\|tailscale\|cloudflare, publicUrl, musicOnly }`), or save `publicUrl` and Music-Only Remote Mode guard. |
| POST | `/api/music/remote/test` | Admin (LAN-only). `{ url? }`: SSRF-safe DNS-pinned reachability test against the server's own `/api/v1/music/mobile/discovery` endpoint over HTTPS. |
| GET, PUT | `/api/music/alexa/config` | Admin (LAN-only). Read or update self-hosted Amazon Alexa Custom Skill (`AudioPlayer`) settings (`enabled`, `invocationName`, `skillId`, `verifySignatures`, `linkedUserId`, `audioFormat: mp3\|aac`, `bitrateKbps: 128\|192\|256\|320`, `scrobblePlays`), auto-computed HTTPS `webhookUrl`, library readiness, and active Echo sessions. |
| POST | `/api/music/alexa/rotate-token` | Admin (LAN-only). Rotate the Alexa webhook secret token and HMAC stream signing secret immediately. |
| GET | `/api/music/alexa/model` | Admin (LAN-only). `?download=0\|1`: export the dynamically library-seeded Alexa Skills Kit Interaction Model JSON (artists, albums, songs, playlists, genres, radio stations) ready to paste into the Alexa Developer Console. |
| GET | `/api/music/alexa/activity` | Admin (LAN-only). Return the recent Alexa voice command & `AudioPlayer` event log. |
| POST | `/api/music/alexa/test-utterance` | Admin (LAN-only). `{ utterance, deviceId? }`: run a natural-language phrase through the built-in Voice Command Simulator against your real library and preview the matched intent, speech, and signed HTTPS stream URL. |
| POST | `/api/music/alexa/webhook/:webhookToken` | Public (rate-limited, allowed in Music-Only Remote Mode). Amazon Alexa Custom Skill HTTPS webhook verifying `webhookToken`, optional `skillId`, `SignatureCertChainUrl` (`s3.amazonaws.com/echo.api/`) X.509 SAN + RSA signature, and ±150s replay window; handles 19 custom voice intents, built-in transport intents, `PlaybackController` buttons, and `AudioPlayer` lifecycle events (`ENQUEUE`, resume offset, listening presence, scrobbling). |
| GET, HEAD | `/api/music/alexa/stream/:signedToken` | Public (allowed in Music-Only Remote Mode). Compact HMAC-SHA256 signed HTTPS audio stream endpoint (supports `.mp3`/`.m4a` suffix and HTTP `206` Range) serving direct or disk-cached FFmpeg-transcoded MP3/AAC for Echo devices, or SSRF-safe live radio relay. |
| GET | `/api/music/tracks/:fileId/audio-meta` | `?analyze=0\|1`: Return EBU R128 loudness (`trackLufs`, `albumLufs`, `trackGainDb`, `albumGainDb`, `loudnessRange`), BPM/musical key, Sweet Fades intro/outro cues, 200-bar `waveformPeaks`, and entity navigation/track context (`artistMbid`, `albumMbid`, `recordingMbid`, `artistName`, `albumTitle`, `year`, `trackNumber`, `discNumber`, `trackCount`) for an owned track (auto-enqueues background analysis or runs inline when `analyze=1`). |
| GET | `/api/music/audio-analysis/status` | Progress summary of background audio analysis across the music library (`totalFiles`, `analyzedFiles`, `pendingFiles`, `inFlight`). |
| POST | `/api/music/audio-analysis/scan` | Admin. `?sync=0\|1&limit=1..50`: Trigger background (or synchronous batch) FFmpeg EBU R128 loudness, Sweet Fades, and waveform analysis for unanalyzed music files. |
| POST | `/api/music/scrobble-play` | `{ fileId, listenedMs, durationMs?, title?, artistName?, albumTitle?, playId? }`: idempotently records a completed full-track in-app playback into local `play_event`/`play_history`, feeding Music Stats, Smart Mixes, and ListenBrainz scrobbling. |
| POST | `/api/music/scrobble-play/batch` | `{ plays: [{ playId?, fileId, listenedMs, durationMs?, title?, artistName?, albumTitle?, playedAt? }] }`: idempotently batch-flush up to 100 queued offline PWA plays into `play_event`/`play_history` and ListenBrainz scrobbling on reconnect. |
| POST | `/api/music/connect/register` | `{ clientId, name, deviceType?, state?, volume?, muted?, currentTrack?, positionSec?, durationSec?, queue?, queueIndex? }`: register or heartbeat a Web/Desktop/Mobile Muse Connect playback endpoint. |
| DELETE | `/api/music/connect/:clientId` | Unregister a Muse Connect endpoint when the tab or app closes. |
| GET | `/api/music/players` | List all merged multi-room speakers (Muse Connect, Sonos S1/S2, AirPlay 1/2, Google Cast, Sendspin, Snapcast, Squeezelite/LMS, WiiM/LinkPlay, HEOS, BluOS, MusicCast, DLNA/UPnP, MPD, Local Server DAC / Jukebox) with automatic physical device deduplication and active playback state. |
| POST | `/api/music/players/discover` | `{ timeoutMs? }`: run live LAN SSDP + mDNS + Slimproto + Jukebox discovery across all registered player providers and return merged speakers. |
| POST, DELETE | `/api/music/players/static`, `/api/music/players/static/:id` | Admin. Add (`{ protocol: sonos\|cast\|dlna\|airplay\|sendspin\|snapcast\|squeezelite\|wiim\|heos\|bluos\|musiccast\|mpd, name, host, port? }`) or remove a manually configured cross-VLAN hardware speaker. |
| PATCH | `/api/music/players/:id/config` | Admin. `{ customName?, preferredProtocol?, enabled? }`: customize a merged speaker's room name, preferred protocol, or visibility. |
| POST | `/api/music/players/:id/command` | `{ action: play\|pause\|resume\|stop\|next\|prev\|seek\|volume\|mute\|group-volume\|group-mute\|transfer\|group\|ungroup, volumeMode?: proportional\|absolute, ... }`: send unified remote playback, session handoff, per-room or master group volume/mute, or multi-room grouping commands to a Connect or hardware speaker. |
| POST | `/api/music/players/group` | `{ action: set\|whole-house\|ungroup-all, coordinatorId?, memberIds?, protocol? }`: declaratively reconcile multi-room speaker groups (join newly selected rooms and ungroup deselected ones), activate one-click Whole House grouping across all compatible rooms in an ecosystem, or ungroup all rooms cleanly. |
| POST | `/api/music/players/:id/announce` | `{ audioUrl?, text?, title?, volume?, durationSec?, chime? }`: play a TTS, chime, or audio announcement on a hardware speaker (or Muse Connect browser) with automatic volume ducking and seamless playback resume. |
| GET, PUT | `/api/music/players/homeassistant` | Admin. Read (`{ enabled, url, ttsEntityId, hasToken }`) or save (`{ enabled, url, token?, ttsEntityId? }`) Home Assistant `media_player` bridge settings (access token stored encrypted at rest). |
| POST | `/api/music/players/homeassistant/test` | Admin. Verify connectivity to Home Assistant and return discovered `media_player.*` entity count. |
| GET | `/api/music/players/stream/:token` | Cookie-free, capability-token-scoped audio stream endpoint (with HTTP `206` Range support and `Cache-Control: no-store`) minted for active LAN hardware speakers (Sonos/Cast/DLNA/Jukebox/announcements) and revoked automatically on stop or replacement. |
| GET | `/api/music/radio/search`, `/api/music/radio/top` | Search 40,000+ worldwide Live Internet Radio stations via Radio Browser (`?q=&tag=&country=&limit=`) or fetch top stations. |
| GET, POST, DELETE | `/api/music/radio/stations`, `/api/music/radio/stations/:id` | List saved radio stations, save a Radio Browser or custom stream URL (`{ name, streamUrl, tags?, ... }`, SSRF-validated), or remove a saved station. |
| GET | `/api/music/radio/proxy/:id`, `/api/music/radio/relay` | SSRF-safe server-side live audio/HLS relay (`Cache-Control: no-store`, strict audio/HLS `Content-Type` allowlist, sandboxed CSP, and HLS `.m3u8` URI rewriting) for saved stations (`:id`) and authenticated directory/HLS sub-resource playback (`?url=`). |
| GET | `/api/music/radio/art`, `/api/music/radio/art/:id` | Authenticated SSRF-safe raster artwork proxy & disk cache (`sandbox` CSP, `nosniff`, binary JPEG/PNG/WebP/GIF/AVIF/ICO/BMP magic-byte validation, 4 MiB cap) for directory (`?url=`) and saved (`:id`) radio station favicons. |
| GET, POST | `/api/music/jam` | List active Muse Jam sessions you host or participate in (admins see all), or start a new Jam session (`{ title?, targetPlayerId?, queue?, queueIndex?, playing?, allowGuestControl? }`) returning a 6-character join code. |
| GET, DELETE | `/api/music/jam/:code` | Fetch a live Muse Jam room by 6-character code (read-only), or (host/admin) end the Jam session. |
| POST | `/api/music/jam/:code/join` | Join a live Muse Jam room by 6-character code (serialized per session) and broadcast the updated participant list over SSE. |
| POST | `/api/music/jam/:code/queue` | `{ op: add\|playNext\|remove\|jump, track?, index? }`: collaboratively update a Muse Jam live queue (serialized per session, max 250 tracks) and broadcast ordered updates over SSE. |
| POST | `/api/music/jam/:code/control` | `{ action: play\|pause\|next\|prev\|seek\|sync, positionSec?, queueIndex?, playing?, opId? }`: control or sync playback in a Muse Jam room (honoring `allowGuestControl`) and report bound hardware speaker `targetDelivery` status. |
| GET | `/api/music/mixes` | Dynamic Smart Music Auto-Mixes (`forgotten-favorites`, `unplayed-albums`, `new-arrivals`, `lossless-showcase`) built from owned files and listening history. |
| POST | `/api/music/mixes/:slug/sync` | Admin. Sync a Smart Music Auto-Mix as a playable audio playlist on all connected Plex, Jellyfin, Emby, and Navidrome/Subsonic servers. |
| POST | `/api/music/mixes/sync-all` | Admin. Sync all configured Smart Mixes to connected media servers immediately. |
| GET, PUT | `/api/settings/music-mixes` | Admin (PUT). Configure auto-scheduled Smart Mix playlist sync (`{ enabled, slugs, everyHours }`) for the background `sync-smart-mixes` job. |
| GET | `/api/music/radar` | New Release Radar: recent and upcoming releases from artists followed in the library. |
| GET | `/api/music/fold-suggestions` | Albums where standalone songs exist in the library that can be upgraded and folded into the full album. |
| POST | `/api/music/albums/:mbid/complete` | Admin. Add the full album, sync tracks, and fold any standalone song files into it without duplicates. |
| GET | `/api/music/health` | Music Health Audit: incomplete albums, lossy → FLAC upgrade candidates, albums missing local `cover.jpg`, unmatched audio files, and foldable singles. |
| POST | `/api/music/health/fetch-covers` | Admin. Download `cover.jpg` from Cover Art Archive into album folders missing local cover art. |
| POST | `/api/music/health/fingerprint/:id` | Admin. Run AcoustID fingerprinting & track mapping on an album's unmatched audio files. |
| GET, PUT | `/api/settings/music-postprocess` | Admin. Configure automatic `cover.jpg`, synced `.lrc` lyrics, and `ffmpeg` MusicBrainz metadata tag writing on audio import. |
| POST | `/api/music/playlists/import` | `{ text? \| url? }`: parse M3U, `"Artist - Song"` lines, or a public playlist URL and match individual songs against MusicBrainz. |
| GET, PUT | `/api/music/likes` | List (`?kind=track\|album\|artist\|playlist`, automatically resolving newly downloaded audio files for unowned liked tracks) or save (`{ kind, targetId, title, artistName?, albumTitle?, coverUrl?, fileId?, workId?, mbid?, albumMbid?, durationMs?, rating? }`) the user's liked songs & music favorites. |
| GET | `/api/music/likes/keys` | Lightweight list of liked keys (`kind:targetId`) and liked track count for instant heart-state hydration across the UI. |
| DELETE | `/api/music/likes/:kind/:targetId` | Remove a liked song, album, artist, or playlist. |
| POST | `/api/music/likes/acquire-missing` | Admin/Request. Queue downloads (or submit approval requests for non-admin requesters) for up to 25 unowned acquirable Liked Songs (such as imported Spotify Liked Songs). |
| GET | `/api/music/spotify/status` | Spotify importer status: OAuth app config (`configured`, `source`, `redirectUri`, `recommendedRedirectUri`), current user's Spotify connection, and recent import jobs. |
| PUT | `/api/music/spotify/config` | Admin. `{ clientId, redirectUri? }`: save or clear the BYO Spotify OAuth PKCE Client ID and optional Redirect URI (rejects `http://localhost`; requires `https://` or explicit loopback `127.0.0.1` / `[::1]`). |
| POST | `/api/music/spotify/auth/start` | Start Spotify OAuth 2.0 + PKCE sign-in for the current user (`user-library-read`, `playlist-read-private`, `playlist-read-collaborative`, `user-follow-read`); returns `{ mode: 'redirect' \| 'pkce_relay', authUrl, redirectUri, expiresIn, interval? }`. Uses zero-knowledge aggregator callback relay when configured via Muse Aggregator, or direct local callback for BYO Client IDs. |
| POST | `/api/music/spotify/auth/poll` | Poll an active aggregator PKCE relay sign-in session (`{ state: 'pending' \| 'connected' \| 'denied' \| 'expired' \| 'failed', displayName? }`); exchanges the one-time authorization `code` + local PKCE `code_verifier` directly with Spotify so tokens never touch the aggregator. |
| GET | `/api/music/spotify/callback` | Public OAuth callback verified by single-use atomic `state`; exchanges authorization code with PKCE `code_verifier`, stores sealed tokens in `identity` (`provider = 'spotify'`), and redirects to `/#/music?tab=spotify` (hash router). |
| DELETE | `/api/music/spotify/account` | Disconnect the current user's Spotify account and delete stored OAuth tokens. |
| GET | `/api/music/spotify/preview` | Preview the connected Spotify account's Liked Songs, Saved Albums, Followed Artists, and selectable playlists (with `alreadyImported`, `changedSinceSync`, `ownerName`, unmodified live `coverUrl`, and canonical `spotifyUrl` link-backs to `open.spotify.com`). |
| POST | `/api/music/spotify/import/oauth` | `{ policy?: match_only\|wantlist\|acquire, options?, runInline? }`: enqueue (or run inline) a background Spotify import from the user's connected OAuth account. |
| POST | `/api/music/spotify/import/files` | `{ files: [{ name, content, encoding?: utf8\|base64 }], dryRun?, policy?, options?, runInline? }`: parse Spotify Privacy Data Export (`.zip`, `YourLibrary.json`, `Playlist*.json`, `StreamingHistory*.json`) or Exportify/Soundiiz `.csv` files; returns parsed preview when `dryRun: true` or enqueues a background import job. |
| GET | `/api/music/spotify/imports` | List the current user's Spotify import runs and summary stats. |
| GET | `/api/music/spotify/imports/:id` | Detailed stage, match counts, acquisition totals, and unmatched items list for a Spotify import job. |
| POST | `/api/music/spotify/playlists/:id/sync` | `{ force?, policy?, runInline? }`: incrementally re-sync a single Spotify-linked playlist (skips when `snapshot_id` is unchanged unless `force: true`). |
| GET | `/api/music/tracks` | `?q&workId&genre&decade&quality=all\|hires\|lossless\|lossy&liked&unplayed&sort&dir&offset&limit`: Focus Library track browser across all owned streamable tracks with live facet counts. |
| GET | `/api/music/studio/home` | Studio Home summary: library fidelity stats (`losslessPct`, `hiresCount`, totals) and 6-tile Quick-Access items (Liked Songs, pinned/recent playlists, recent albums). |
| PATCH | `/api/music/playlists/:id/studio` | `{ pinned?, folderName?, smartRules? }`: pin a playlist to the Left Library Rail, assign a folder, or store smart-playlist rules. |
| POST | `/api/music/playlists/:id/acquire-missing` | Admin/Request. Queue downloads (or submit approval requests for non-admin requesters) for up to 25 unowned acquirable tracks in a playlist using the configured music quality target. |
| GET | `/api/music/playlists/:id/export.m3u8` | Download a playlist as standard Extended M3U8 (`#EXTM3U`). |
| POST | `/api/me/listenbrainz/scrobble` | Submit finished Plexamp / Jellyfin track plays to the signed-in user's ListenBrainz account immediately. |
| GET | `/api/stats/music` | `?days=365`: music library totals, lossless vs. lossy quality breakdown, top artists/albums/tracks, and largest unplayed albums. |
| POST | `/api/music/artists` | `{ mbid, monitor? }`: add an artist (with genres, bio, portrait, links) and their studio albums/EPs. |
| POST | `/api/music/albums` | `{ mbid, search? }`: add and monitor a single album (release group) from MusicBrainz (`search: false` suppresses the automatic search job, e.g. before a manual grab). |
| POST | `/api/music/tracks` | `{ mbid, title?, artistName?, artistMbid?, albumTitle?, albumMbid?, year?, lengthMs?, search? }`: add and monitor an individual song (MusicBrainz recording) as a standalone `track` work without adding its full album (`search: false` suppresses the automatic search job). |
| GET | `/api/music/artists/:id` | An artist's library albums with track progress. |
| PATCH | `/api/music/artists/:id/monitor` | Admin. `{ monitorAlbums: all \| future \| latest \| missing \| none, applyToExisting? }`: change an artist's album monitoring strategy. |
| POST | `/api/music/artists/:id/refresh` | Admin. Refresh an artist's MusicBrainz metadata, bio, genres, portrait, and discography. |
| POST | `/api/music/artists/:id/search-missing` | Admin. Queue searches for all monitored albums of an artist missing files. |
| GET | `/api/music/albums/:id/editions` | An album's editions (releases), including per-pressing Cover Art Archive URLs (`coverUrl`, `fallbackCoverUrl`, `currentCover`). |
| PUT | `/api/music/albums/:id/edition` | `{ mbid \| null, coverUrl? }`: follow this edition's track list (optionally switching cover art after validating the Cover Art Archive image), or let MUSE choose. Returns `204` when `coverUrl` is omitted, or `200` `{ coverUrl, customCover, writtenToDisk }` when `coverUrl` is provided (best-effort local `cover.jpg` rewrite). |
| PUT | `/api/music/albums/:id/cover` | Admin. `{ coverUrl \| null }`: switch an album's Cover Art Archive sleeve (validating image availability first) or reset to default (`null`). Returns `200` `{ coverUrl, customCover, writtenToDisk }`; rewriting local `cover.jpg` is best-effort (`writtenToDisk` reports whether `cover.jpg` changed, and the route still returns `200` after updating metadata if the album has no local folder or the disk write fails). |
| GET | `/api/music/lists` | Featured music charts (ListenBrainz weekly/monthly/all-time & fresh releases) and curated MusicBrainz Series. |
| GET | `/api/music/lists/search` | `?q`: search built-in music charts and MusicBrainz Series. |
| GET | `/api/music/lists/resolve` | `?url`: resolve a MusicBrainz Series/Collection or ListenBrainz Playlist link to a music list ID. |
| GET | `/api/music/lists/:id` | Full music list with ranked artists/albums and library status. |
| GET, POST | `/api/music/lists/subscriptions` | Signed-in user's music list subscriptions (`?items=1` includes preview items); POST `{ listId, mode: shelf\|watchlist\|add, options? }`. |
| POST | `/api/music/lists/subscriptions/preview` | Dry-run preview of what subscribing to a music list would add/save. |
| PATCH, DELETE | `/api/music/lists/subscriptions/:id` | Update or unsubscribe from a music list. |
| POST | `/api/music/lists/subscriptions/:id/sync` | Sync a music list subscription immediately. |
| GET | `/api/music/lists/exclusions` | Artists and albums excluded from music list re-adds. |
| PUT, DELETE | `/api/music/lists/exclusions/:kind/:mbid` | Exclude a music artist/album, or (admin) allow it again. |
| GET, PUT, DELETE | `/api/me/listenbrainz` | Connect (`{ username, token? }`), inspect, or disconnect the signed-in user's ListenBrainz account. |
| GET | `/api/me/listenbrainz/lists` | Signed-in user's ListenBrainz Weekly Exploration, Weekly Jams, top charts, and playlists as subscribable music lists. |
| GET | `/api/music/watchlist` | Signed-in user's saved music wantlist (artists, albums & songs) with library status. |
| PUT, DELETE | `/api/music/watchlist/:kind/:mbid` | Save (`{ title, artistName?, year?, coverUrl? }`) or remove an artist, album, or song (`track`) on the user's music wantlist. |

### Searching and downloading (`routes-acquire.ts`, `routes-wanted.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, POST | `/api/indexers` | List; add `{ name, implementation, settings, enabled?, priority? }`. |
| PATCH, DELETE | `/api/indexers/:id` | Change (pass `allowOffline: true` to save settings even when the indexer cannot be reached; updating indexer `settings` resets stale RSS cursors and cooldown state) or remove. |
| POST | `/api/indexers/:id/test` | Check it works. |
| POST | `/api/indexers/prowlarr` | `{ url, apiKey }`: add every enabled Prowlarr indexer. |
| GET, POST | `/api/download-clients` | List; add `{ name, implementation, settings, options?: { priority?, addPaused?, removeCompleted?, categories?: { movie?, series?, music? } }, enabled?, category? }`. When a new client has unreadable or pending directories, a post-create audit attempts file-verified path self-healing (saving a client-specific mapping, resolving alerts, retrying stuck imports, and returning `autoHealedMapping` when healed). |
| PATCH, DELETE | `/api/download-clients/:id` | Change (including per-media `options.categories`, fallback `category`, or `allowOffline: true` to save changes while the client is unreachable) or remove. When changes trigger a live test on an enabled client, verified mismatched paths may self-heal and return `autoHealedMapping`. |
| POST | `/api/download-clients/:id/test` | Check it works, audit all configured categories & download folders, and self-heal verified mismatched paths (saving a client-specific mapping, resolving alerts, retrying eligible stuck imports, and returning `autoHealedMapping` when healed). |
| POST | `/api/download-clients/inspect` | Admin. `{ id?, implementation?, settings? }`: probe a download client's live categories, per-category save dirs, and auto-matched Movies/TV/Music category suggestions. |
| GET | `/api/quality/presets` | Starting points for Quality Targets. |
| GET, POST | `/api/quality/targets` | List (each entry includes `isDefault` for Movies & TV and `isMusicDefault` for Music); add `{ name, config, isDefault? }` (returns `409` on duplicate name; setting `isDefault` on a music target updates `quality.defaultMusicTargetId` without changing the video default). |
| PUT, DELETE | `/api/quality/targets/:id` | Change (returns `409` on duplicate name) or remove (blocks deleting the active default video target, or the active default music target while another music target exists). |
| POST | `/api/quality/targets/:id/make-default` | Admin. Set an existing target as the default for its media kind (`video` or `music`) independently without overwriting its saved config. |
| POST | `/api/quality/test` | `{ config, sampleTitles? }`: try a target against default or custom pasted release names. |
| GET | `/api/works/:id/releases` | `?season&episode&scope=all&version&q&fresh`: interactive release search across connected indexers, ranked against the work's Quality Target with acceptance/rejection reasons (returns both matches and non-matching releases; `scope=all` searches across all seasons of a TV show; plus parsed `music` metadata for audio releases). |
| GET | `/api/releases/search` | Admin. `?type=movie\|tv\|album\|track&tmdbId?&mbid?&artist?&title?&year?&imdbId?&tvdbId?&season?&episode?&q?&fresh?`: interactive release search for any movie, TV show, music album, or song (including items not yet added to the library, without mutating the library until a release is grabbed). `movie`/`tv` require `tmdbId`; `album`/`track` require a nonblank `title` or `q` (even when `mbid` is provided). |
| POST | `/api/works/:id/grab` | `{ release, unitIds? \| season+episodes?, verdict?, version? }`: download a release. |
| POST | `/api/works/:id/blocklist` | Admin. `{ title, indexer? }`: blocklist a release directly from Interactive Search without grabbing it. |
| POST | `/api/works/:id/season/:season/search` | Admin. Queue an automatic search and grab for a single TV season. |
| GET | `/api/queue` | Downloads in progress (respects viewer rating cap; admins see plain-English `verdict`, `release`, `error`, and `client` details while non-admins receive progress state with internal fields redacted). |
| DELETE | `/api/queue/:id` | `?deleteData&blocklist`: cancel a download. |
| POST | `/api/queue/:id/import` | Import a finished download now. |
| POST | `/api/queue/:id/retry` | Admin. Blocklist a download's release, remove it from the queue, and immediately search for another release. |
| POST | `/api/queue/retry-failed` | Admin. Blocklist all failed downloads and queue fresh searches for their works. |
| DELETE | `/api/queue/failed` | Admin. Clear failed downloads from the queue without retrying. |
| GET | `/api/queue/pending` | Releases currently held by a Quality Target's release delay ("waiting for a better release"). |
| POST | `/api/queue/pending/:id/grab` | Admin. Bypass the release delay and grab a pending release immediately. |
| DELETE | `/api/queue/pending/:id` | Admin. Cancel a pending delayed release. |
| GET, POST | `/api/downloads/throttle` | Streaming-aware QoS status; POST (admin) `{ limited, limitKbps? }` manually engages or releases download throttling across enabled clients. |
| GET | `/api/downloads/overview` | Unified real-time Downloads overview: live client telemetry (`speed`, `freeSpaceBytes`, `paused`, `reachable`), tracked Muse grabs + external/untracked category downloads with artwork, episode labels, structured `statusMessages`, and aggregate summary counts. |
| POST | `/api/downloads/poll` | Admin. Immediately run a single-writer Tracked Download poll across all enabled download clients. |
| GET | `/api/downloads/:id/inspect` | Admin. Inspect a tracked download's local folder (`?path&workId`), archive count, detected media files, and episode unit mappings for the Manual Import Inspector. |
| POST | `/api/downloads/:id/import` | Admin. Import a tracked download (Muse grab or external client item) with optional `{ workId?, localPath?, force? }`; runs pre-import quality/sample gatekeeper unless `force: true`. |
| DELETE | `/api/downloads/:id` | Admin. Remove or ignore a tracked download (`?deleteData&blocklist&search&ignore`) with library-overlap deletion protection. |
| POST | `/api/downloads/bulk` | Admin. Run bulk `{ action: 'import' \| 'remove' \| 'ignore', ids, deleteData?, blocklist?, search?, force? }` over tracked downloads. |
| GET | `/api/naming/presets` | Built-in naming format presets (`standard`, `plex`, `jellyfin`, `mediainfo`) and supported filename/folder tokens. |
| POST | `/api/naming/preview` | `{ naming, colonReplacement? }`: render live Movie, TV, and Music sample paths for a naming format. |
| GET, POST | `/api/rename/library` | Admin. Dry-run preview (`?limit`) or apply bulk renames (`{ workIds? }`) across the library to match the configured naming format. |
| GET, POST | `/api/works/:id/rename` | Preview / apply renames to the naming format. |
| POST | `/api/release/push` | Admin. `{ title, downloadUrl, protocol, indexer?, sizeBytes?, seeders?, publishDate?, infoHash?, dryRun? }`: evaluate an externally pushed release (e.g. `autobrr` or `cross-seed`) against monitored titles and grab or hold via delay rules immediately. |
| GET | `/api/wanted` | `?tab=missing\|upgrades&type=all\|movie\|tv\|music&q&limit&offset`. |
| GET | `/api/audit` | Admin. Unified Quality & Media Audit (`belowTarget`, `missingSrt4k`, `duplicates`, `unidentified`, and `summary`). |
| POST | `/api/search/missing` | Search for everything missing. |
| GET, POST, DELETE | `/api/search/bulk` | Admin. Status / start `{ workIds? \| tab+type+q }` / stop a bulk search. |
| GET | `/api/blocklist` | `?limit&offset&q`. |
| POST | `/api/blocklist/remove` | `{ ids? \| all?, search? }`. |
| GET, POST | `/api/path-mappings` | Download client path → local path `{ clientId?, remote, local }` (trims whitespace, normalizes trailing slashes, detects swapped client/local fields, case mismatches, broken symlinks, and permission errors; client-specific rules override global rules of equal prefix length, and saving a client-specific mapping retries eligible stuck path-mismatch downloads). |
| POST | `/api/path-mappings/auto-detect` | Admin. Scans enabled reachable download clients' reported files against Muse's visible non-library mounts/folders to automatically discover, verify, and save client-specific path mappings, resolve eligible `path-mismatch` alerts, and retry stuck imports across reachable clients (`{ checkedClients, unreachableClients, unresolvedClients, healed, retriedGrabs, mappings }`). |
| DELETE | `/api/path-mappings/:id` | Remove one. |
| GET | `/api/import-files/roots` | Suggested quick-pick folders (root folders and local path-mapping targets) for manual folder import. |
| POST | `/api/import-files/scan` | `{ path }`: what's in a folder (video and audio files) and what it matches, including `downgradeWarning` if a video file is lower resolution than the existing library file. |
| POST | `/api/import-files` | `{ mode: keep\|move, items }`: import video or audio files by hand. |

### Library Import (from disk, `routes-library-import.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/library-import/browse` | Admin. `?path`: list subdirectories on disk (plus configured root folders and detected mounts, filtering NAS/OS system junk). |
| GET | `/api/library-import/detect` | Admin. `?path`: inspect child folders of a parent mount (e.g. `/media`) and auto-detect Movies, TV shows, and Music library subfolders with item counts. |
| GET | `/api/library-import/sessions` | Admin. List recent persisted scan sessions in Postgres so large reviews can be resumed across reloads (old sessions pruned automatically). |
| POST | `/api/library-import/scan` | Admin. `{ path, kind: movie\|series\|music }`: start an async discover + multi-signal match scan (IDs, `.nfo`, connected Plex/Jellyfin/Emby match rescue, container/audio tags, `ffprobe` runtime tie-breaking, TVDB fallback, MusicBrainz discography disambiguation, flat `Artist - Album` music grouping & `Various Artists`/compilations, Blu-ray `BDMV`/DVD `VIDEO_TS` disc rips, loose movies & grouped TV episodes, episode-pattern analysis, wrong media-type hint, and duplicate detection). Streams progress via SSE `library-import`. |
| GET | `/api/library-import/:id` | Admin. `?filter=all\|ready\|review\|unmatched\|duplicates\|existing&q&offset&limit`: server-side paginated scan items (with `selected`, `perItem`, `episodeAnalysis`, `discRip`, `isCompilation`, `flatAlbumDirs`), live `stats`, `confirmQueueIds`, and optional `kindHint`. |
| GET | `/api/library-import/:id/inspect/:itemId` | Admin. On-demand file list, `ffprobe` MediaInfo, container/audio tags, and `.nfo` clues for a scanned item inside the confirmation popup. |
| GET | `/api/library-import/:id/export` | Admin. `?format=csv\|json&filter&q`: download filtered scan items (matches, duplicates, unmatched reasons) as RFC-4180 CSV or JSON. |
| PATCH | `/api/library-import/:id/edits` | Admin. `{ overrides?, removeOverrides?, selected?, perItem?, bulkAction?: select-matched\|keep-best-duplicates\|deselect-all, replace? }`: persist delta edits or bulk selection actions on a session and return refreshed `{ stats, confirmQueueIds }`. |
| DELETE | `/api/library-import/:id` | Admin. Cancel a running Library Import scan. |
| GET | `/api/library-import/search` | Admin. `?kind&q`: live manual match search supporting title, title + year, `tmdb:ID`, `tt…` IMDb IDs, `tvdb:ID`, and MusicBrainz artist names/MBIDs. Reuses local `api_cache` and surfaces upstream `429`/`403`/`502`/`503` errors cleanly. |
| GET, DELETE | `/api/library-import/ignored` | Admin. List or remove (`?path`) persistently ignored folders skipped by Library Import and background scans. |
| POST | `/api/library-import/ignore` | Admin. `{ path }`: permanently ignore a folder from Library Import and background root scans. |
| GET, PUT | `/api/library-import/ignore-patterns` | Admin. List or replace (`{ patterns }`) custom glob ignore patterns (e.g. `*_sample.*`, `Trailers`, `Unsorted*`) skipped by Library Import and background root scans. |
| POST | `/api/library-import/organize-preview` | Admin. `{ rootPath, kind, items, limit? }`: dry-run Naming Studio rename preview showing before/after paths and collision checks (keeps `BDMV`/`VIDEO_TS` disc rips intact). |
| POST | `/api/library-import/:id/organize-preview` | Admin. `{ limit? }`: server-side Naming Studio rename preview built directly from the session's selected items. |
| POST | `/api/library-import/:id/apply-session` | Admin. `{ addRootFolder?, organizeLooseFiles?, organizeWithNaming?, monitored?, monitorPreset?, targetId?, tags?, probeMediaInfo?, async? }`: server-side bulk import from a persisted session's selected items (supports 25k+ libraries, cross-drive `EXDEV`-safe moves, local extras preservation (`Featurettes`, `Trailers`, `Subs`, root artwork), empty-folder cleanup, bulk `tags`, anime/DVD episode `ordering`, and background `probe-work` MediaInfo jobs). |
| GET | `/api/library-import/:id/enrichment` | Admin. Live background enrichment progress (`{ total, done, running, queued, failed, pct, breakdown: { metadata, episodes, probe } }`) for an imported session. |
| GET | `/api/library-import/:id/unmapped` | Admin. Imported TV files still missing episode mappings (`unit_ids = '{}'`), grouped by show with candidate episodes for inline mapping via `PATCH /api/files/:id`. |
| POST | `/api/library-import/apply` | Admin. `{ sessionId?, rootPath, kind, addRootFolder?, organizeLooseFiles?, organizeWithNaming?, monitored?, monitorPreset?, targetId?, tags?, probeMediaInfo?, async?, items }`: bulk-import an explicit list of confirmed titles (same safety, extras preservation, tags, ordering, and MediaInfo probe options as `apply-session`). |

### Calendar
| Method | Path | What it does |
|---|---|---|
| GET | `/api/calendar` | `?from&to&mine=true` (`YYYY-MM-DD`, default a week back to 30 days ahead): episodes and film releases in the range, each with `monitored`, `hasFile`, `downloadedAt` and `downloading`. `mine=true` scopes to the user's watchlist & watched shows. |
| GET | `/api/calendar.ics` | `?type&monitored&mine&key`: iCalendar feed (`mine=true` scopes to the user's watchlist & watched shows). |
| GET | `/api/release-radar` | `?daysAhead=120&daysBehind=14&mine=true`: upcoming & newly dropped movies from the library and watchlist with parsed TMDB `theatrical`, `digital`, and `physical` dates. |

### Requests, issues, notifications (`routes-people.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, POST | `/api/requests` | `?status&mine`; ask for `{ type, tmdbId, seasons?, episodes?, is4k?, note? }` (`episodes` maps season numbers to episode arrays for single-episode TV requests). Includes `voteCount`, `votedByMe`, `voters`, `autoApproveVotes`, and (`playUrl`, `playServer`, `playKind` when available). Non-managers see their own requests plus household pending requests within their rating cap. |
| POST | `/api/requests/music` | Ask for a MusicBrainz artist or album: `{ type: artist \| album, mbid, title?, artistName?, year?, note? }`. |
| POST | `/api/requests/:id/vote` | Signed-in household member. Toggle a "+1" upvote on a pending request; automatically approves and searches when `voteCount >= autoApproveVotes`. |
| GET, PUT | `/api/settings/requests` | Admin. `{ autoApproveVotes }`: configure household upvote auto-approval threshold (`0` = off). |
| GET | `/api/me/quota` | Signed-in user's remaining `movie` and `tv` request quotas plus household `autoApproveVotes`. |
| POST | `/api/requests/:id/approve`, `/decline` | `{ note? }` (admin). Applies matching request routing rules and single-episode / music monitoring on approval. |
| DELETE | `/api/requests/:id` | Withdraw or remove a request. |
| GET, POST, PUT, DELETE | `/api/request-rules`, `/api/request-rules/:id` | Admin (writes). Request override routing rules: match `mediaType`, `is4k`, `genres`, `languages`, `userIds` → assign `targetId`, `rootFolderId`, and/or `autoApprove`. |
| GET, POST | `/api/issues` | `?status`; report `{ workId, unitId?, kind: video/audio/subtitles/wrong/other, message }`. |
| GET, POST | `/api/issues/:id/comments` | Read / add `{ message }`. |
| POST | `/api/issues/:id/resolve` | Close it. |
| POST | `/api/issues/:id/replace` | Blocklist the file's release and find another. |
| GET, POST | `/api/notifications` | List channels; add `{ name, config, eventTypes, personal? }`. |
| DELETE | `/api/notifications/:id` | Remove a channel. |
| GET | `/api/notifications/events` | The event types (see INTEGRATIONS.md). |
| POST | `/api/notifications/test` | `{ config }`: send a test. |
| POST | `/api/notifications/preview` | `{ type, template }`: render a message. |
| GET, PUT | `/api/notifications/templates` | Message templates per event type. |
| GET | `/api/push/key` | The VAPID public key for browser push. |
| POST | `/api/push/subscribe` | `{ subscription }`: this browser gets push notifications. |

### Media servers (`routes-mediaserver.ts`)
| Method | Path | What it does |
|---|---|---|
| POST | `/api/plex/pin`, `/api/plex/pin/:id` | Admin. Connect your Plex account (PIN flow, bound to the requesting admin session & `HttpOnly` PIN cookie): keeps the token server-side and lists your servers (`name, machineId, owned, connections`). Separate from Plex sign-in. |
| GET, POST | `/api/media-servers` | Admin. List, each with `unmatched: { movie, show }` (its titles not in the library yet); add `{ kind: plex/jellyfin/emby/subsonic, name, settings }`. For Plex, `settings: { machineId }` keeps every address the account lists for that server and uses the best one that answers now; it switches automatically when that address stops answering. `settings: { url }` uses only that address. 400 if nothing answers. |
| GET | `/api/media-servers/:id/folders` | Admin. `{ libraries, mappings, suggestions, roots }`: the server's library folders (Plex/Jellyfin/Emby/Subsonic), the folder mappings, suggested mappings, and where the server sees each MUSE library folder. |
| GET | `/api/media-servers/:id/unmatched` | Admin. `?ignored=1` for ignored ones. Movies, shows, artists and albums on the server that aren't matched to the library (up to 500). |
| POST | `/api/media-servers/:id/items/:key` | `{ workId }` matches a server title to a library title by hand (a show's episodes and an album's tracks follow); `{ ignore: true }` hides it; `{}` undoes either. Survives syncs. |
| PUT | `/api/media-servers/:id/folders` | `[{ from, to }]`: folder mappings, MUSE path → server path. Scans of new files use them. |
| DELETE | `/api/media-servers/:id` | Remove. |
| POST | `/api/media-servers/sync` | `{ importMissing? }`: read everything on the servers (movies, shows, episodes, and Plex music artists/albums/tracks), confirm available requests, and update watched state. `importMissing` also adds missing movies/shows as not wanted. |
| POST | `/api/media-servers/:id/import-history` | Plex: bring in Plex's own play history (movies, episodes and tracks) from before MUSE started recording (queued, 202). Runs once per view; safe to repeat. |
| POST | `/api/media-servers/:id/sessions/terminate` | Admin. `{ sessionId, reason? }`: stop an active Plex, Jellyfin, or Emby stream directly by `sessionId` and display `reason` on the player. |
| GET | `/api/media-servers/:id/health` | Admin. Live server version, update availability, CPU/RAM, active background `activities`, 24h LAN/WAN bandwidth & unavailable items (Plex) or OS & scheduled tasks (Jellyfin/Emby). |
| POST | `/api/media-servers/:id/maintenance` | Admin. `{ action: empty-trash \| clean-bundles \| optimize-db \| scan-library \| clean-cache, sectionKey?, taskId? }`: run Plex, Jellyfin, or Emby maintenance actions. |
| GET | `/api/media-servers/:id/items/:key/matches` | Admin (Plex). `?title=&year=&agent=&language=`: searches Plex metadata agent candidates for Fix Match. |
| POST | `/api/media-servers/:id/items/:key/fix-match` | Admin (Plex). `{ guid, name? }`: applies a metadata match GUID on Plex and triggers a forced delta sync. |
| GET | `/api/media-servers/:id/duplicates` | Admin (Plex). `?sectionKey=`: lists merged multi-file duplicate movies/episodes on the server. |
| POST | `/api/media-servers/:id/items/:key/split` | Admin (Plex). Splits a merged multi-file item into separate Plex library entries. |
| POST | `/api/media-servers/:id/items/:key/merge` | Admin (Plex). `{ ids: [ratingKey] }`: merges secondary Plex items into `:key` and cleans up merged-away rows. |
| POST | `/api/works/:id/plex-labels` | Admin (Plex). `{ serverId?, labels?, replace? }`: syncs MUSE work tags (or explicit `labels`) to Plex item labels and locks them. |
| POST | `/api/plex/webhooks/register` | Admin (Plex Pass). `{ baseUrl? }`: one-click registration of MUSE's `/api/webhooks/media` URL on `plex.tv`, preserving unrelated webhooks. |
| GET | `/api/works/:id/play` | Where the title can be played: `[{ server, kind, url }]`. `kind: muse` is Muse's own player, present when Muse has a file for the title that you may play (`url` is the web app's player route; other clients go by `kind` and play it themselves through `/api/video/play/:id`). The rest are links into each connected server's own app (`plex`, `jellyfin`, `emby`). Your preferred player (`/api/me/play-target`) comes first. |
| GET | `/api/works/:id/media-info` | Live analyzed video/audio/subtitle tracks from Plex, Jellyfin, or Emby (HDR, burn-in subtitle risk, missing subtitles, intro/credits `markers`, custom Plex `labels`, accessibility) and `subtitlesConfigured`. |
| POST | `/api/works/:id/plex-action` | Admin. `{ serverId, key, action: analyze \| refresh }`: ask Plex to analyze/refresh or Jellyfin/Emby to refresh metadata for a title. |
| GET, POST | `/api/works/:id/plex-artwork` | List TMDB & Plex/Jellyfin/Emby posters/backdrops (`GET`); push & lock a poster or backdrop URL on Plex, Jellyfin, or Emby (`POST { serverId, key, kind: poster \| art, url }`, admin). |
| PATCH | `/api/works/:id/plex-metadata` | Admin. `{ serverId, key, titleSort?, editionTitle?, summary? }`: update and lock sort title, edition, or summary on Plex, Jellyfin, or Emby. |
| POST | `/api/collections/:serverId/:key/artwork` | Admin. `{ kind: poster \| art, url }`: push custom artwork onto a Plex, Jellyfin, or Emby collection. |

### Play history (`plays.ts`)
Admins see everyone's plays. Everyone else sees their own, plus people who turned on sharing. Plex or Jellyfin accounts not linked to a MUSE user are visible to admins only; `account` is the Plex account ID or the Jellyfin user ID.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/history` | Plays, newest first. `?workId`, `?userId`, `?account` (Plex account ID), `?type` (`movie`/`episode`/`track`), `?before` (ISO time, for paging), `?limit` (1–200, default 50). Each: who, what (including `albumTitle` for tracks), `startedAt`, `stoppedAt`, `watchedMs`, `positionMs`, `durationMs`, `complete`, `decision`, `player`, `stream`, `source` (`live`, `plex_history` or `tautulli`), `sessions`. |
| GET | `/api/works/:id/watchers` | Everyone who watched a title: `account, name, avatar, userId, plays, finished, watchedMs, lastAt`. One row per person, whichever of Muse, Plex and Jellyfin they played it on (`account` is one of theirs); a media server account with no Muse user stays a row of its own. |
| GET | `/api/works/:id/episode-watchers` | Who watched which episode (same privacy as history): `unitId, account, userId, name, avatar, finished, lastAt`. One row per person and episode. For a Muse user `finished` is their watch state (so an episode marked unwatched is not finished, though its plays stay in history); for a media server account with no Muse user it is whether a play finished. |
| PUT | `/api/works/:id/watched` | Any signed-in person, for themselves; no Plex or Jellyfin account needed. `{ watched, season?, unitId? }`: mark a movie, one season (`season`) or one episode (`unitId`), or the whole show (its regular episodes that have aired or are in the library), watched or not. MUSE keeps the state itself (see `watch-state` below) and, for people who linked a Plex or Jellyfin/Emby account, sends the mark there too. Watched adds a finished play with no watch time (marking again changes nothing); unwatched removes only those marks, never real viewing history, and clears the resume point. Answers `{ marked, onPlex, onJellyfin?, note? }`; `note` says why a server wasn't changed (no Plex sign-in yet, server not shared with them, the server refused or was away, in which case MUSE tries again later with whatever the state is by then), or, after unwatched, that the real plays stay in history. What people mark or watch on Plex and Jellyfin/Emby comes back in (see INTEGRATIONS.md). 404 when the title has nothing to mark. |
| GET | `/api/works/:id/watch-state` | Your own watched state and resume point for a title, as MUSE keeps it: `{ workId, watched, watchedAt, positionMs, durationMs, units: [{ unitId, season, episode, watched, watchedAt, positionMs, durationMs, updatedAt }] }`. The top level is the film; `units` lists the episodes you have touched. `positionMs: 0` means from the start. Written by Mark watched, by native playback sessions (watched at 90%, or the household's own line: `/api/settings/watching`), and from plays and marks on a linked Plex or Jellyfin/Emby account; the newest change wins. |
| GET, PUT | `/api/works/:id/rating` | Your own rating of a film or show, `{ rating }`: 1–10 like Plex (5 stars, halves allowed), `null` for none. PUT sets or clears it in MUSE, on each Plex server that has it (as you), and on Jellyfin/Emby via Favorites (`>= 8`) and Likes (`>= 5` vs `< 5`, `null` clears); answers `{ rating, onPlex, onJellyfin?, note? }`. What you rate on Plex or favorite on Jellyfin/Emby comes in every 30 minutes if you turned that on (below). Any signed-in person. |
| GET, PUT | `/api/me/plex-ratings` | `{ in, plex, jellyfin }`: whether your ratings on Plex and Favorites on Jellyfin/Emby come into MUSE. Off by default, because tools like Kometa fill Plex's rating with IMDb or critic scores in bulk. Only whole numbers (what stars give) come in from Plex; Jellyfin Favorites seed 9/10 for unrated items; turning it on reads straight away. |
| GET | `/api/now-playing` | What's streaming now (seen in the last 2 minutes), on Plex, Jellyfin, Emby or Muse itself (native playback sessions have `serverId: null`, `serverKind: muse`): `id`, `serverId`, `serverName`, `serverKind`, `sessionId`, who, what (`albumTitle` for tracks), `workKind`, `versions`, state, position, player, decision, `stream` (bandwidth, LAN/WAN, codecs, resolution, HW transcode, subtitle burn-in). |
| GET | `/api/video/play/:workId?unit=` | Any signed-in user. What pressing Play on a title plays for the caller: `{ workId, kind, title, year, unit: { id, season, episode, title } \| null, file: { id, durationMs } \| null, positionMs, watched, next: { unitId, season, episode, title } \| null }`. For a series without `unit`: the episode they are partway through, else the first they have not seen (specials last). `file` is null when Muse has no file for it; `positionMs` is where they left off; `next` is the following episode that has a file. With several versions the largest file plays. 404 for a title above their rating cap. |
| GET | `/api/video/files/:id/stream` | Any signed-in user (cookie, API key or Bearer). The video file as it is, with HTTP Range (`206`, `Accept-Ranges: bytes`, `416` for a range past the end) and the container's content type, so a player can seek in a large file. For film and episode files of titles the caller may see (rating cap); 404 otherwise, and when the file is missing on disk. Like the rest of the API it is open before the first account exists (setup mode). 403 `{ error, code: "playback-policy" }` when the caller's playback rules do not allow it from where they are; the message is written for the viewer. |
| POST | `/api/video/files/:id/stream-url` | Any signed-in user. A signed URL for the same stream, for a player that cannot send a cookie or key with its media requests: `{ url, expiresAt }` (`url` is a path on this server, valid for 6 hours; ask again for a new one). |
| GET | `/api/video/signed/:id?u=…&e=…&s=…` | No sign-in: the stream by signed URL, with Range. 403 when the signature is wrong, the link has expired, the person it was made for may no longer play the file (their rating cap is checked on every use), or they changed their password since. 400 when unsigned. `HEAD` answers with the headers only, as on the stream route. |
| GET | `/api/video/files/:id/subtitles` | Any signed-in user who may play the file. Its subtitle tracks, the subtitle files next to it first (`Film.en.srt`, `Film.fr.forced.ass`, …), then the tracks inside it: `[{ id, source: file \| embedded, language, title, codec, isDefault, isForced, isHearingImpaired, isText, url }]`. `url` is the track as WebVTT; it is null for image subtitles (PGS, VobSub), which cannot be shown until Muse transcodes. A subtitle file belongs to a video when only language and flag words (`forced`, `sdh`, `cc`, `hi`, `default`) sit between the video's name and the extension; its `language` is as written in the file name (`en`, `pt-br`), an embedded track's is as the file says (`eng`). A file not analysed yet is read on the spot. 404 as for the stream. |
| GET | `/api/video/files/:id/subtitles/:track.vtt` | The track as WebVTT (`text/vtt`), for a `<track>` element. SRT, ASS/SSA and MP4 text are converted by ffmpeg on first use and cached; ASS styling and positioning are dropped; a subtitle file is read as the format its extension names, and one that is not UTF-8 as Windows-1252. `:track` is an `id` from the list. 404 for a track or file that is not there, 415 for an image track, 502 when the subtitles cannot be read. |
| POST | `/api/playback/plan` and `GET /api/playback/home`, `libraries`, `titles`, `episodes`, `search`, `continue`, `next-up` | The Muse Playback API for TV and mobile apps: see its own section below. |
| POST | `/api/video/transcodes` | Any signed-in user. Start converting a file for this client while it plays: `{ fileId, profile, audioStreamIndex?, maxKbps?, startMs? }` (`profile` as for the decision below). What it does is the decision's `convert`, from the same function: streams the client can play are copied, the rest re-encoded (picture to H.264 at 1080p or less, sound to stereo AAC). `maxKbps` is a quality the viewer chose; with it, or with a bitrate limit on the caller's account while away from home, a file above it has its picture re-encoded to fit. `startMs` is where playback will start, so the first segments made are the ones the player asks for. 201 `{ id, playlist, fileId, durationMs, decision: remux \| transcode audio \| transcode, reasons, video: copy \| h264, audio: copy \| aac \| null, height, videoKbps, audioStreamIndex }`; `playlist` is an HLS playlist on this server. 403 `{ error, code: "playback-policy" }` when converting is turned off for the caller (or their rules refuse playback); 409 when the file has not been read yet; 503 `{ error, code: "transcode-busy" }` when the server is converting as many streams as it allows (3 unless set). 404 when the file is missing on disk. A person has at most 3 streams: starting another ends their least recently used. A stream nobody asks for stops converting after 45 seconds and is deleted after 15 minutes. Name the stream when the playback session starts (`transcodeId`, below): a stream no session is playing gives out its first 12 segments and then answers 409 `{ code: "no-session" }`, so the limit on streams at once covers converted streams too. A session plays one stream: naming another ends the one it had. |
| GET | `/api/video/transcodes/:id/index.m3u8`, `init.mp4`, `:n.m4s` | The caller's own stream: an HLS VOD playlist with fragmented MP4 segments. The whole playlist exists from the start (cut on the file's keyframes when the picture is copied, every 6 seconds when it is re-encoded), so a player can seek anywhere; asking for a segment that is not made yet starts the converter there, and the request waits for it (up to a minute). Segment timestamps are the file's own, so position in the stream is position in the file. 404 `{ code: "transcode-gone" }` when the stream has ended, was removed after going unused, its playback session has ended (stopped, ended by an admin or a rule, or gone quiet), the caller may no longer play the file or have it converted, or it plays above their bitrate limit for watching away from home: start a new one. 503 with `transcode-busy` (retry) or 500/503 `transcode-failed`. Subtitles stay on the subtitle routes above. |
| DELETE | `/api/video/transcodes/:id` | Stop converting and delete what was made. 204. Call it when playback stops or moves to another stream. |
| POST | `/api/playback/decision` | Any signed-in user. `{ fileId, profile, audioStreamIndex?, deviceId? }`: how does this file reach this client? `profile` is the client capability profile, the same for every Muse client: `{ containers: [mp4, mkv, …], video: [{ codec, maxWidth?, maxHeight?, maxBitDepth?, hdr?: [hdr10, hdr10plus, hlg, dv] }], audio: [{ codec, maxChannels? }], audioTrackSwitching? }` (ffmpeg codec names: h264, hevc, av1, vp9, aac, ac3, eac3, opus, …; no `maxBitDepth` means 8-bit; HDR10+ counts as playable on an HDR10 client, and Dolby Vision through its HDR10 or HLG base layer when it has one). Answers `{ fileId, workId, durationMs, decision: direct play \| remux \| transcode audio \| transcode, reasons: [{ code, needs, streamIndex?, message }], needs: remux \| audio \| video \| null, convert: { video: copy \| h264, audio: copy \| aac \| null, height, videoKbps } \| null, bitrateKbps, canEncode, mayConvert, container, videoStreamIndex, videoHeight, audioStreamIndex, audio: [{ index, codec, language, title, channels, isDefault, playable, selectable }], subtitles: [{ index, codec, language, title, isDefault, isForced, isHearingImpaired, isText }] }`. Reason codes: `unreadable`, `container`, `video-codec`, `video-resolution`, `video-bit-depth`, `hdr`, `audio-codec`, `audio-channels`, `audio-track`, `video-copy`, `audio-copy` (a stream this client plays, in a file that is converted anyway, that the converted stream cannot carry as it is), `client` (converting this file would mean H.264 video or AAC sound, which is all Muse converts to, and this client does not play it), `bitrate-limit`, `quality`; `message` is written for the viewer. `decision` is `direct play` (the file as it is, from the stream route), `remux` (a new container, every stream copied), `transcode audio` (the picture copied, the sound re-encoded) or `transcode` (the picture re-encoded); anything but direct play is played from a converted stream (`POST /api/video/transcodes`, which does what `convert` says: `height` and `videoKbps` are set when the picture is re-encoded). `needs` is the most that converting it takes, and agrees with `decision`. A client that cannot play converted streams may still play the file as it is when every reason is `quality`. A file with no keyframe index (and indexing turned off) cannot have its picture copied, so its remux becomes a transcode. `convert` is null for a file Muse cannot read and for a client that cannot play what Muse converts to: such a file plays only if it direct plays. `bitrateKbps` is the file's overall bitrate, for a quality menu. `canEncode` says whether the client plays H.264 (without it a quality cannot be chosen, and a bitrate limit the file is over leaves nothing to play). `mayConvert` says whether the caller's rules allow converting at all. A file not analysed yet is read on the spot. 400 for an `audioStreamIndex` the file does not have. The caller's playback rules are laid over the answer: a file over their bitrate limit away from home gets the reason `bitrate-limit` (needs `video`), and `refusal` is null when they may play it this way, or says why not (converting is turned off for them and the file needs converting of any kind, a remux included). The answer also carries the person's playback choices (`preferences`, with `deviceId` including that device's overrides; see `/api/me/playback-preferences`) and `selected: { audioStreamIndex, subtitleStreamIndex }`, the audio track that will play and the subtitle track those choices pick in this file (null = no subtitles). Without `audioStreamIndex`, the preferred audio language is used when the file has a track in it that this client can play as it is and switch to; a preference never changes `decision`. Subtitles are picked for the audio that will play, text tracks first, from the tracks inside the file (subtitle files beside it are listed by the subtitles route). `quality: { maxKbps, over }` is the quality they chose for where they are (`homeQualityKbps` at home, `remoteQualityKbps` away) and whether this file is above it. A file above it is converted to fit (reason `quality`, needs `video`), unless converting is turned off for the person, in which case it plays as it is; a lower bitrate limit on their account comes first. |
| POST | `/api/playback/sessions` | Any signed-in user. Start a native playback session (a client playing a file through Muse itself; no Plex or Jellyfin involved): `{ fileId, unitId?, positionMs?, durationMs?, state?: playing/paused/buffering, transcodeId?, decision?: direct play/direct stream/transcode, audioStreamIndex?, subtitleStreamIndex?, device?: { id, name, platform, app, version } }`. `transcodeId` is the converted stream this session plays (the caller's own, of this file; 404 `{ code: "transcode-gone" }` otherwise): the session then records how and why the file is converted from the stream itself, whatever `decision` says (`decision` is `direct stream` for a remux or an audio transcode, `transcode` when the picture is re-encoded, and `decisionReasons` holds the decision's reason codes), and the stream ends when the session does. `unitId` picks the episode of a multi-episode file (default: its first); `durationMs` is only used when the scanned length is unknown. Starting again from the same `device.id` ends that device's earlier session; 429 once a user has 10 open. 201 with the session `{ id, userId, fileId, workId, unitId, state, positionMs, durationMs, decision, decisionReasons, audioStreamIndex, subtitleStreamIndex, device, startedAt, updatedAt, stoppedAt }`. 404 for a file above the caller's rating cap. Sessions write `play_event` rows (account `muse:<user id>`), so they appear in `/api/now-playing`, `/api/history`, `/api/me/continue`, watchers and stats. 429 `{ error, code: "stream-limit" }` when the person (or their account, across its managed profiles) is already playing their `maxStreams`; a player that starts again (same `device.id`) replaces its own session and does not count twice. Ending: `POST /api/playback/sessions/:id/stop`; an admin may end anyone's and add `{ message }` (up to 200 characters) for the viewer. The session's `endMessage` holds it (a playback rule that ends a session sets it too), and the player's next report on that session answers 409 `{ error: <the message>, code: "session-ended", session }`. |
| GET | `/api/playback/sessions` | Your sessions that are playing now; `?all=true` lists everyone's for an admin. |
| GET | `/api/playback/sessions/:id` | One session (your own; any for an admin), including ended ones. |
| POST | `/api/playback/sessions/:id/progress` | `{ positionMs, state?: playing/paused/buffering, durationMs?, transcodeId?, decision?, audioStreamIndex?, subtitleStreamIndex? }`: where playback is now; `transcodeId` moves the session to that converted stream (a change of quality or audio track), and `decision: direct play` back to the file itself (resuming is a progress report with `state: playing`; `subtitleStreamIndex: null` turns subtitles off). Report as often as you like, every 10 seconds is plenty; each report also saves your resume point, and at 90% (or the household's own line: `/api/settings/watching`) the film or episode becomes watched (and is marked on your linked Plex or Jellyfin/Emby account); a session drops out of `/api/now-playing` after 2 minutes without a report or heartbeat. Answers with the session; 409 `{ error, code: "session-ended", session }` once it has ended. When `session.endMessage` is set (an admin's message, or a playback rule's such as "paused too long"), Muse ended it on purpose: pause, show the reason, and start a new session only when the person plays again; without one (the player went quiet for 3 minutes), start a new session and carry on. |
| POST | `/api/playback/sessions/:id/pause` | Optional body as for progress. Sets `state: paused`. |
| POST | `/api/playback/sessions/:id/stop` | Optional body as for progress (send the final `positionMs`). Ends the session; repeating it is harmless. An admin may stop anyone's session, with an optional `{ message }` for the viewer (see the start row). |
| POST | `/api/playback/sessions/:id/heartbeat` | No body. Keeps a session alive when nothing changed (paused on a menu). A session with no report for 3 minutes is ended as of its last report. |
| POST | `/api/now-playing/:serverId/stop` | Admin. `{ session, reason? }` (`session` is the `id` above): end a Plex, Jellyfin, or Emby stream (for `serverKind: muse` use `POST /api/playback/sessions/:id/stop`); the player shows `reason` (a default when blank). 404 for a stream that has already ended; 502 when the server refuses (Plex requires Plex Pass). |
| GET, PUT | `/api/settings/playback` | `{ concurrentLimit, enforceConcurrent, autoStopPausedMinutes, pausedMessage, guard4kTranscode: off \| alert \| grab1080p \| stop, transcode4kMessage, exemptUserIds, dryRun }`: automated stream policies and alerts, for Plex, Jellyfin and Emby streams and for Muse's own playback sessions. On Muse's own sessions: a session paused longer than `autoStopPausedMinutes` is ended with `pausedMessage` as its `endMessage`; the limit on Muse's own streams is each person's `maxStreams` rule, not `concurrentLimit`; `exemptUserIds` and `dryRun` apply as for the media servers (dry run writes what it would have done to the activity log); the 4K transcode guard does not apply until Muse transcodes. |
| GET | `/api/stats/bandwidth` | Admin. `?timespan` (`4`=24h, `3`=7d, `2`=30d): aggregated LAN vs WAN Plex bandwidth series across connected servers. |
| GET | `/api/plex/lifecycle` | Admin. `?inactiveDays` (default 90): expiring Plex guest shares and inactive Plex users. |
| PUT | `/api/users/:id/plex-expiry` | Admin. `{ expiresAt: ISO \| null, note? }`: set, extend, or clear a user's Plex share expiration date. |
| POST | `/api/plex/lifecycle/enforce` | Admin. Immediately unshare expired Plex guest shares. |
| GET | `/api/me/onboarding` | Whether to show the guided Plex Direct Play setup wizard (`{ needed, completedAt, serverName }`). |
| POST | `/api/me/onboarding/complete` | Mark the Direct Play onboarding guide completed for the signed-in user. |
| GET | `/api/me/continue` | Continue watching, for you (Home's shelf), from your native watch state (so it works with no Plex or Jellyfin account, and includes what you played there if you linked one): one row per title from the last 60 days, newest first, at most 20. `kind` is `resume` (stopped more than a minute in and not finished; the days and the minute are the household's, see `/api/settings/watching`: `positionMs`, `durationMs`) or `next` (the first episode after your last watched one that's in the library or on a media server and you haven't watched). Also `workId, unitId, season, episode, episodeTitle, at`. `playable` says Muse has a file for that film or episode, so a client can start its own player from the shelf. |
| GET, PUT | `/api/me/sharing` | `{ share }`: whether other people can see what you watch. GET also gives `plex` (whether Plex is linked) and `account` (your Plex account ID, for your own stats). |

### Muse Playback API, version 1 (`client-api.ts`, `device-sign-in.ts`)

The API that Muse's own TV and mobile apps are built against. Everything an app needs is on this page: no part of it requires reading the server's source. It is Muse's own design and is not compatible with any other media server's API.

**Versioning.** Send every request to `/api/v1/...`. Within version 1, changes only add: new routes, new optional request fields, new fields in answers, new values where this page says a list may grow. A client must ignore fields and values it does not know. Removing or renaming a field, changing its type or meaning, or making an optional request field required needs a new version (`/api/v2`), and version 1 keeps answering alongside it. `apps/server/test/playback-api-contract.test.ts` pins every field named here and runs on every change. (`/api/...` without a version is the web app's own path to the same routes, with no such promise for routes outside this section.)

**Conventions.** JSON in and out, UTF-8. Ids are UUIDs. Times are ISO 8601 in UTC; durations and positions are whole milliseconds. Errors are `{ "error": "<sentence a person can read>" }`, some with a `code`. 400 the request is malformed, 401 sign in (or the token has ended: refresh it), 403 not allowed for this person, 404 not there or not theirs to see (the two are deliberately the same), 409 not possible in the current state, 429 slow down (`Retry-After` in seconds). A person only ever sees the titles their libraries, rating limit and tags allow; everything else is absent from lists and answers 404 by id.

**1. Sign in.** The device needs no keyboard.

| Step | Request | Answer |
|---|---|---|
| Ask for a code | `POST /api/v1/auth/device/start` `{ clientDeviceId, deviceName, platform, appVersion? }`. `clientDeviceId`: an id the app makes once and keeps (1 to 120 characters). `platform`: `tvos`, `androidtv`, `firetv`, `ios`, `ipados`, `android`, `other`. | 201 `{ userCode, deviceCode, approvePath, expiresAt, pollSeconds }`. Show `userCode` (like `ABCD-2345`) and tell the person to open Muse in a browser, Settings, Devices. `approvePath` added to the server's address makes a link or QR code that opens that page with the code filled in. Keep `deviceCode` secret. |
| Wait | `POST /api/v1/auth/device/poll` `{ deviceCode }` every `pollSeconds`. | 202 `{ status: "pending", pollSeconds }` until decided. 200 once: `{ status: "approved", deviceId, accessToken, accessExpiresAt, refreshToken, refreshExpiresAt, user: { id, username, avatar }, server: { certificate: { sha256, spkiSha256 } } }`. Keep `server.certificate`: it is how the device recognises this server from outside the home (see "Connecting from outside" below). 410 `{ code: "device-code-gone" }`: refused, expired (ten minutes) or already collected; start again. |
| Use | Send `Authorization: Bearer <accessToken>` on every request. | |
| Renew | `POST /api/v1/auth/mobile/refresh` `{ refreshToken }` before `accessExpiresAt` or after a 401. | `{ accessToken, accessExpiresAt, refreshToken, refreshExpiresAt }`. Each refresh token works once: store the new pair. A 401 here means the device was signed out; go back to asking for a code. |
| Profiles | `GET /api/v1/profiles`, `POST /api/v1/profiles/:id/switch` `{ pin? }` | The household's profiles, and moving this device to one of them. |

The person can rename the device or sign it out on the Devices page (`/api/devices`); a signed-out device's tokens and signed addresses stop working at once.

**Connecting from outside.** The server answers TLS on its usual port with its own self-signed certificate when a client connects by address. Nothing vouches for that certificate except pairing: an app that learned `server.certificate` at home connects with `https://<address>:<port>`, turns off the usual certificate checks for that connection only, and accepts it only if the certificate shown has that fingerprint. `sha256` is the SHA-256 of the certificate (lower-case hex); `spkiSha256` is the SHA-256 of its public key (base64) and stays the same when the certificate is renewed, so pin that one. On a mismatch, do not connect and do not send the token. A phone pairing by QR code gets the same value as `pin` in the code (base64url of `spkiSha256`) and as `certificate` in the answers of `POST /api/music/mobile/pair` and `POST /api/auth/mobile/pair/redeem`. `GET /api/v1/auth/server-certificate` (public) gives `{ sha256, spkiSha256, notAfter, pem }` for showing or checking, but take the fingerprint to trust from pairing, done on the home network, never from this route over a network you do not trust. A browser cannot do this, so the web app away from home still needs a domain or Tailscale.

Rules for an app that holds a pin:
- Check it yourself: in the TLS library's own trust callback, with host name checking off, compare the SHA-256 of the public key the server shows with `spkiSha256`. The certificate is self-signed, has no name in it and lasts 20 years, so the platform's usual validation always fails; pinning helpers that run after that validation (Android's network security configuration, OkHttp's `CertificatePinner` on its own) never get a say.
- Never fall back to plain HTTP outside the home. The port answers plain HTTP too, for the home network; someone in the path can make TLS fail to push an app there. With a pin held, a connection that is not on the home network is TLS with the pin or nothing, and the token is sent over nothing else.
- The pin from the QR code wins over `certificate` in a pairing answer: the answer came over the home network, the code came off the screen. Redeem the pairing code over the pinned connection when the code has a `pin`.
- A sign-in answer with no `server.certificate` (an older server, or one whose certificate could not be read) means no connection from outside by address: do not treat a missing pin as "no check needed".
- Pairing by a code typed on a TV happens over the home network in the clear, so it trusts that network at that moment: someone already in the home network then could hand the device another fingerprint (and could take its token besides). The QR code does not have that weakness.
- The server shows this certificate to a client that names no host or any host but the local HTTPS one, so the pin holds whether the app connects by address or by the owner's own domain name pointed at the port.

**2. Browse.**

A **card** is `{ id, kind: "movie" | "series", title, year, rating, images: { poster, backdrop } }`; a film's card also has `progress`. `rating` is the certificate (`PG`, `TV-14`) or null. **Images** are addresses on the server, or null: add `&w=<64 to 1200>` for the width needed and fetch with the token. **Progress** is `{ positionMs, durationMs, watched }` (`durationMs` may be null before anything has been played). An **episode** is `{ id, season, episode, title, overview, airDate, runtimeMinutes, images: { still }, playable, progress }`; `playable: false` means Muse has no file for it yet. Only titles with at least one file appear in lists.

| Method | Path | Answer |
|---|---|---|
| GET | `/api/v1/playback/home?limit=` | `{ rows: [{ id, title, items }] }`, in the order to draw them; rows with nothing in them are left out. Row ids today: `continue`, `next-up`, `recent-movies`, `recent-shows`; more may be added, so draw rows you do not know as plain rows of cards. Items are cards; on `continue` and `next-up` a show's card also has `episode: { id, season, episode, title }`, and on `continue` `progress` is where to resume. `limit` 1 to 50, default 20. |
| GET | `/api/v1/playback/continue`, `/api/v1/playback/next-up` | `{ items }`: those two rows on their own. |
| GET | `/api/v1/playback/libraries` | `{ libraries: [{ id, name, kind: "movie" | "series", titles }] }`: the film and show libraries this person may see. |
| GET | `/api/v1/playback/libraries/:id/titles?limit=&cursor=&sort=` | `{ items, next }`. `sort`: `title` (default), `added` (newest first), `year` (newest first). `limit` 1 to 100, default 50. `next` is null on the last page; otherwise send it back as `cursor`. |
| GET | `/api/v1/playback/search?q=&limit=` | `{ items }`: cards whose name contains `q` (1 to 100 characters), names that start with it first. |
| GET | `/api/v1/playback/titles/:id` | A card plus `{ overview, genres, runtimeMinutes, addedAt, seasons, play }`. `seasons`: `[{ season, episodes, playable, watched }]` (counts; empty for a film; season 0 is specials, listed last). `play` is what the Play button starts: `{ episodeId, season, episode, positionMs }` (the episode fields are null for a film), or null when nothing can be played. |
| GET | `/api/v1/playback/titles/:id/seasons/:season` | `{ title: card, season, episodes: [episode] }` in order. |
| GET | `/api/v1/playback/episodes/:id` | `{ title: card, episode, next }`: `next` is the following episode that has a file, or null. |

**3. Play.**

| Method | Path | Answer |
|---|---|---|
| POST | `/api/v1/playback/plan` | Body `{ titleId, episodeId?, profile, audioStreamIndex?, deviceId? }`. Without `episodeId` a show plays what `play` named. `profile` says what the device can play: `{ containers: ["mkv", "mp4"], video: [{ codec, maxWidth?, maxHeight?, maxBitDepth?, hdr? }], audio: [{ codec, maxChannels? }], audioTrackSwitching? }`. `deviceId` is the `clientDeviceId`, so the person's saved audio and subtitle choices for this device apply. |

The plan always has `{ titleId, kind, title, episode, next, playable }`. `episode` is `{ id, season, episode, title }` or null; `next` is `{ episodeId, season, episode, title }` (what to offer when this ends) or null.

- `playable: true` adds `{ fileId, durationMs, startPositionMs, decision, stream: { url, signedUrl, signedUrlExpiresAt }, subtitlesUrl, session: { startUrl, fileId, unitId? } }`. Play `stream.url` with the token, or `stream.signedUrl` in a player that cannot send headers (it needs no token and lasts until `signedUrlExpiresAt`; ask for a new plan after that). Both serve the file with HTTP `Range`. Start at `startPositionMs`. `GET subtitlesUrl` lists the subtitle tracks, each with the address of its WebVTT.
- `playable: false` adds `{ reason, message }` and no addresses. `reason`: `no-file`, `needs-converting` (the device cannot play the file as it is; Muse cannot convert yet), `refused` (a rule on this person; `message` says which). More reasons may be added; show `message`.
- `decision` is the server's reasoning, for choosing tracks: `{ decision, reasons, audio, subtitles, selected: { audioStreamIndex, subtitleStreamIndex }, quality, preferences, ... }`. Rely only on `selected` (the audio and subtitle tracks to start with, by the person's preferences), and on `audio` and `subtitles` as the lists of tracks; other parts will grow as converting arrives.
- 403 with `code: "playback-policy"` when the person may not play now (playing turned off, outside their hours, away from home when that is off); `error` says why. 404 when the title or episode is not theirs to see. The limit on streams at once is checked when the session starts (below), not here.

**4. Report.** So that Continue watching, Next up and resume work on every device, and the owner sees what is playing.

| Method | Path | Notes |
|---|---|---|
| POST | `/api/v1/playback/sessions` | When playback starts: `{ fileId, unitId?, positionMs? }` from the plan's `session`. The device's name and platform come from its sign-in (the session's `device.id` is the `deviceId` from sign-in, not the `clientDeviceId`). 201 with the session; keep its `id`. 429 with `code: "stream-limit"` when the person is already playing on as many devices as they may: show `error` and do not play. |
| POST | `/api/v1/playback/sessions/:id/progress` | `{ positionMs, state?: "playing" | "paused" | "buffering" }` every ten seconds or so while playing, and after a seek. |
| POST | `/api/v1/playback/sessions/:id/pause` | `{ positionMs }`. |
| POST | `/api/v1/playback/sessions/:id/heartbeat` | No body; at least once a minute while paused. A session with no report of any kind for three minutes is ended as of its last report. |
| POST | `/api/v1/playback/sessions/:id/stop` | `{ positionMs }` when playback ends or the app goes to the background. Afterwards the session takes no more reports (409). Stopping within the last few percent marks the film or episode watched. |

A 404 or 409 on a report means the session has ended (the owner may have stopped it): stop playing and say so. The person's audio, subtitle and quality preferences are at `GET` and `PATCH /api/v1/me/playback-preferences?device=<clientDeviceId>`.

### Stats (`stats.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/stats` | `?from&to` (ISO times, default the last 30 days), `?account` (one person), `?tz` (IANA time zone for days and hours, default UTC). Plays follow the same privacy as history. Returns `totals` and `previous` (the same length of time before), `daily`, `heatmap` (weekday × hour), `calendar` (the last year) and `streaks`, `titles` (top 12 with posters and watcher faces), `people`, `players`, `decisions`, `peak` (most streams at once), `binge`, `library` (by kind, by resolution, growth from snapshots and file dates), `firstWatch` (median time from download to first watch), `unwatchedRequests` (your own unless admin), `flow` (requests made in the range: asked, approved, downloaded, watched by whoever asked), `taste` (pairs of people by titles in common over titles either watched), and `profile` (with `?account`: name, avatar, all-time plays and hours, first and last play). For non-admins, when fewer than 3 people are visible, `people` and `taste` are empty, titles have no watcher faces, and `hidden` is true. Admins also get `disk` (space by when last watched) and `cleanup` (biggest never-watched and not-watched-in-a-year titles); others get `null`. |
| GET | `/api/stats/wrapped` | `?year&account&tz`: personal (with `account`) or household Year in Review ("Muse Wrapped") with hours, Direct Play %, top movies/shows/artists/albums/genres, streaks, binge, taste twin, and top watchers. |
| GET | `/api/me/recommended` | Personalized "Picked for you" unwatched library recommendations scored from the user's ratings, watch history, and watchlist with per-title reason tags. |
| GET, POST, PUT, DELETE | `/api/smart-collections`, `/api/smart-collections/:id` | Rule-based smart collections (genres, resolution, HDR/DV, rating, years, unwatched, manual `workIds`, optional `seasonStart`/`seasonEnd` MM-DD seasonal pinning) synced to Plex Collections & Jellyfin/Emby BoxSets. |
| GET, POST | `/api/smart-collections/:id/items`, `/preview`, `/sync` | Live rule evaluation preview and cross-server sync to Plex Collections, Jellyfin BoxSets, and Emby Collections (admin). |
| GET | `/api/smart-collections/:id/poster.svg` | Auto-generated dynamic 600×900 dark-cinema SVG collection cover poster seeded from the collection name, item count, and seasonal window. |
| GET | `/api/webhooks/url` | The webhook path to paste into Plex/Jellyfin/Emby, secret included. |
| POST | `/api/webhooks/media` | `?secret`: inbound play/watched events (public; checks the secret). |

### Moving from Sonarr, Radarr, Lidarr, Seerr and Tautulli (`routes-import.ts`, `import-queue.ts`)
| Method | Path | What it does |
|---|---|---|
| POST | `/api/import/probe` | Admin. `{ app: sonarr/radarr/lidarr/seerr/tautulli, url+apiKey \| configDir \| databaseUrl \| dbPath, serverId?, label? }`: fast connection verification and lightweight library counts (~1 s even for 300k+ episode libraries, never pulls per-series/per-artist file lists). For Sonarr/Radarr/Lidarr also returns `rootFolders`, `rootFolderAudit` (checking each *arr path against Muse's container filesystem with auto-suggested Muse equivalents), `downloadClients`, and `remotePathMappings`. |
| GET, POST | `/api/import/staged` | Admin. Read or persist verified staged import services in PostgreSQL (credentials sealed at rest, never returned in plaintext; `GET` re-evaluates `rootFolderAudit` against current container mounts so users can safely restart Docker at any step). |
| PATCH, DELETE | `/api/import/staged/:id` | Admin. Update `rootFolderMap`, `keepSyncing`, or `label` on a persisted staged service, or remove it (cleaning up any staged `tautulli.db`). |
| POST | `/api/import/staged/reorder`, `/enqueue` | Admin. Reorder persisted staged services (`{ ids }`) or atomically move them into the sequential `import_queue` (`{ startImmediately?, ids? }`) using their server-side sealed credentials. |
| POST | `/api/import/tautulli/stage` | Admin. `?serverId&filename`: upload a raw `tautulli.db` (`application/octet-stream`), stage it on persistent storage, and return a fast SQLite probe + `stageId` ready for the sequential import queue. |
| DELETE | `/api/import/tautulli/stage/:stageId` | Admin. Dispose an unclaimed staged `tautulli.db` upload if the user cancels before queuing. |
| GET | `/api/import/queue` | Admin. Current sequential background import queue snapshot (`{ revision, paused, activeId, celebration, connectedServers, summary, items }`), updated live via SSE `import-queue` (credentials are never returned). |
| POST | `/api/import/queue` | Admin. Queue one service or a batch (`{ items: [...], startImmediately? }`) in PostgreSQL `import_queue` (credentials encrypted at rest; optional `rootFolderMap` rewrites *arr root, work, and file paths during import and 30-minute side-by-side sync). Services stream in bounded chunks strictly one after another in a dedicated background runner that never blocks the main job worker. |
| POST | `/api/import/queue/pause`, `/resume` | Admin. Pause the sequential import queue at the next safe batch checkpoint or resume it. |
| POST | `/api/import/queue/reorder` | Admin. `{ ids: uuid[] }`: reorder queued services so smaller or priority libraries import first. |
| DELETE | `/api/import/queue/completed` | Admin. Clear finished (`completed`, `failed`, `cancelled`) entries from the queue view. |
| POST | `/api/import/queue/:id/pause`, `/resume`, `/retry`, `/cancel` | Admin. Pause, resume, retry (preserving batch checkpoints after transient failures unless `{ resetProgress: true }`), or cancel an individual queued/running import. |
| DELETE | `/api/import/queue/:id` | Admin. Remove an item from the import queue (aborts if running and deletes any staged Tautulli file). |
| GET | `/api/import/celebration` | Admin. Returns `{ celebration }` — the undismissed next-login import completion summary (services imported, library totals, files, storage size, elapsed time), or `null` if none is pending. |
| POST | `/api/import/celebration/dismiss` | Admin. `{ id? }`: marks the persisted import completion celebration as dismissed and broadcasts an updated `import-queue` snapshot. |
| POST | `/api/import/preview` | Admin. `{ app: sonarr/radarr/lidarr/seerr/tautulli, url+apiKey \| configDir \| databaseUrl \| dbPath, serverId? }`: legacy full dry run, changes nothing. |
| POST | `/api/import/tautulli/upload` | Admin. `?serverId`: upload a raw `tautulli.db` (`application/octet-stream`) for legacy dry-run preview. |
| POST | `/api/import/:id/secrets` | Admin. `{ indexers?, downloadClients? }`: fill secrets the API hid. |
| POST | `/api/import/:id/apply` | Admin. `{ keepSyncing?, userMap? }`: apply a legacy preview (`userMap` maps Tautulli user IDs to Plex account IDs). |
| GET | `/api/import/sync` | Admin. Apps MUSE keeps syncing from. |
| DELETE | `/api/import/sync/:id` | Admin. Stop syncing one. |

### Settings, retention and backups
| Method | Path | What it does |
|---|---|---|
| GET, PUT | `/api/settings/media` | Admin. `{ naming?, hardlinkOnly?, shareRuleTags? }`. |
| GET, PUT | `/api/settings/config/:section` | Admin. One config section (see `config.ts` for sections and defaults). |
| GET, PUT | `/api/settings/metadata-keys` | `{ tmdb?, tvdb?, omdb?, opensubtitles? }`: your own provider keys. GET only says which are set, never the values. |
| GET, PUT | `/api/settings/watching` | Admin. `{ watchedPercent, resumeAfterSeconds, continueDays }`, for what Muse plays itself: how far through a film or episode counts as watched (50 to 99, default 90), how far in before `/api/me/continue` lists it to resume (0 to 600 seconds, default 60; the player itself resumes from any saved point), and how long a title stays in Continue watching (1 to 365 days, default 60). PUT takes any of the three. |
| GET, PUT | `/api/settings/retention` | `{ keepDaysAfterWatched, graceDays, collectionName, pinToHome, rescueOnPlay, autoRecycle }`. |
| GET | `/api/retention/queue` | Current retention config plus queued (`Leaving Soon`) and `kept` titles with reclaimable bytes and days left. |
| POST | `/api/retention/:workId/keep`, `/unkeep`, `/recycle` | Protect a title from clean-up, allow clean-up again, or recycle immediately and sync Plex collections. |
| POST | `/api/retention/sync` | Run the retention pass and sync the `Leaving Soon` Plex collection now. |
| GET, PUT | `/api/settings/backup` | `{ dir, keep }`. |
| GET | `/api/backup` | Download a backup now. |
| POST | `/api/backup/restore` | Restore from an uploaded backup. |

### System health, tasks, hardlinks and recycle bin (`routes-system.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/system/status` | Admin. Unified system diagnostics: Node runtime, `ffprobe` availability, root folder disk usage (`statfs`), indexer/client health, and scheduled task statuses. |
| POST | `/api/system/tasks/:kind/run` | Admin. Manually queue any scheduled background task immediately (`202`), including `backfill-metadata` (Cover art & ratings backfill). |
| GET | `/api/system/hardlinks` | Admin. Check filesystem device parity across download client path mappings and library root folders to verify instant hardlink & atomic-move readiness. |
| POST | `/api/system/hardlinks/check` | Admin. `{ sourcePath, targetPath }`: test whether any two local folders live on the same filesystem. |
| GET | `/api/system/recycle-bin` | Admin. List recycled files across configured recycle bin(s) with size, original path, and deletion timestamp. |
| POST | `/api/system/recycle-bin/restore` | Admin. `{ path, destination? }`: restore a recycled file back to its original library path and trigger a folder scan. |
| DELETE | `/api/system/recycle-bin` | Admin. `{ path? }`: permanently delete one recycled file, or empty all recycle bins when omitted. |
| GET | `/api/system/storage-audit` | Admin. Comprehensive storage, root folder reachability, live download client API audit (including flagging masked/paused imported clients), path mapping & hardlink check, detected Linux container mounts, and copy-ready Docker Compose / Unraid volume recommendations. |
| GET | `/api/system/docker-discover` | Admin. Read-only Docker Engine sibling container discovery via `/var/run/docker.sock` or `MUSE_DOCKER_HOST` / `DOCKER_HOST` (discovers Sonarr, Radarr, Lidarr, Prowlarr, Jackett, Plex, Jellyfin, Emby, Navidrome, qBittorrent, SABnzbd, NZBGet, Transmission, Deluge, rTorrent, slskd, Seerr, and Tautulli; inspects config files server-side without ever returning raw API keys or passwords to the browser; mathematically computes exact host-to-container mount mappings and real-host-path Docker Compose / Unraid fixes). |
| POST | `/api/system/docker-autoconfig` | Admin. `{ containerIds?, overrides?, enqueueImports? }`: 1-click Docker auto-setup using server-side secret extraction and exact Docker mount math to import Prowlarr/Jackett indexers, connect download clients + per-media categories + auto-save computed path mappings, connect Plex/Jellyfin/Emby + folder mappings, and stage/enqueue `*arr` imports with computed `rootFolderMap`s. |
| POST | `/api/system/verify-stack` | Admin. Cross-app live directory, file-signature & Read/Write verification across connected Plex/Jellyfin/Emby (including custom libraries like `/cartoons` and `/documentaries`), staged Sonarr/Radarr/Lidarr apps, and download clients (completed, per-category, and temporary/incomplete folders). |
| POST | `/api/system/verify-stack/apply` | Admin. `{ addRootFolders?, mediaServerMappings?, arrRootFolderMaps?, downloadPathMappings?, startStagedImports? }`: atomically applies verified cross-app root folders, media server folder maps, `*arr` `rootFolderMap`s, and download path mappings, optionally launching staged imports afterward. |
| GET | `/api/system/onboarding` | Admin. Live first-run setup checklist (`dismissed`, `complete`, `doneCount`, `totalRequired`, `steps`), persisted `wizard` state (`status`, `path`, `step`, `media`, `openInteractiveImport`, `revision`), environment context (including `dockerSocketMounted`, `dockerViaProxy`, and `dockerAvailable`), and folder reachability + download client auth summaries. |
| PUT | `/api/system/onboarding/wizard` | Admin. Persist setup wizard progress (`status`, `path`, `step`, `media`, `openInteractiveImport`, optimistic `expectedRevision`, `reopen`) at every step so users can safely restart Docker and resume where they left off. |
| POST | `/api/system/onboarding/dismiss` | Admin. `{ dismissed }`: hide or re-show the first-run setup checklist on Home. |
| GET | `/api/system/logs` | Admin. `?level&q&limit`: live in-memory log ring buffer (newest first, secrets automatically redacted). Live entries also stream over `/api/events` as `log` events. |
| GET | `/api/system/diagnostics` | Admin. Download a strictly secret-free `muse-diagnostics.json` support bundle (version, runtime, tool status, applied migrations, counts, anonymized integration health, recent failed jobs, recent redacted logs). |
| GET | `/api/system/update` | Admin. `?fresh=1`: check GitHub Releases for a newer Muse 360 version (cached 24h). |

### Moving in from Plex, Jellyfin or Emby (`migration.ts`)
Brings a connected server's libraries and folders, people, watched state, collections and playlists into Muse. Admin only. It reads the other server with the same calls Muse's sync already makes and never adds, changes or removes anything there (a Jellyfin or Emby server connected with a username and password is signed in to once per pass, as for every sync). The plan is a dry run: it writes nothing and answers with what a run would do. A run can be repeated: what was brought in before is found again and left as it is, including what was changed in Muse since.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/migration/sources` | The servers Muse can move in from: `[{ id, kind, name, lastRun }]`. `lastRun` is when a run last finished for that server, or null. |
| GET | `/api/migration/:id/plan` | The dry run for one server: `{ server: { id, kind, name }, ran: false, parts: [{ key, title, changes, error?, lines: [{ action, text }] }] }`. `key` is `libraries`, `people`, `watched`, `collections` or `playlists`. `action` is `add` or `update` (Muse would change), `keep` (already there), `skip` (left out, with the reason) or `note`. `changes` counts the `add` and `update` lines. A part that could not be read at all has `error` and no lines; the other parts still answer. One collection or playlist that fails is a `skip` line and the rest of its part carries on. |
| POST | `/api/migration/:id/run` | `{ parts? }`: does it, for every part or only the keys given, and answers with the same shape with `ran: true`. Libraries: a folder Muse can read (after the server's folder mappings) becomes a root folder in a library of the server library's name and kind; folders Muse already has stay where they are. People: the same as `/api/users/import-plex` and `/api/users/import-jellyfin`. Watched: queues the server's history import and the watched sync. Collections: one Muse collection per server collection, holding the titles Muse has matched, in the server's order; names Muse itself keeps on servers (smart collections, list collections, the leaving-soon collection) are left out. A collection brought in from this server before is left exactly as it is; one with the same name that was not (made by hand, or from another server) gets the titles it is missing, once. A collection or playlist deleted in Muse is brought in again by the next run that includes its part. Playlists: Jellyfin and Emby only, for each linked person, as their own playlist; one already brought in is left as it is. Libraries: a server library whose name is taken by a Muse library of another kind is left out. 409 while another run for the same server is going. `lastRun` is only set when at least one part could be read. |

### Collections and playlists (`native-collections.ts`)
Collections are shared by the household; playlists are each person's own. Every title either returns is checked against the caller's library access and parental limits first, so a title they may not see is missing from the items, the count and the posters. A collection with no title the caller may see answers 404 and is left out of the list; an admin still sees an empty collection made by hand, to fill it. A list that cannot be read right now shows the titles last read, or is left out. A collection made by hand, and a playlist, holds up to 2,000 titles. When two titles are merged, the survivor takes the other's place in collections and playlists.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/collections` | Every collection: `[{ id, source, name, description, count, posters, editable, sort }]`. `source` is `manual` (made here), `rules` (a smart collection, edited at `/api/smart-collections`) or `list` (a subscribed list that is also kept as a collection on the media servers, with the subscription's filters applied). `posters` holds the poster paths of the first four titles. Rule-based collections show while enabled and in season. |
| GET | `/api/collections/:id` | The same, plus `items: [{ id, kind, title, year, posterPath, tmdbId, playable }]` in the collection's order. `playable` is true when Muse has a file for the title. |
| POST | `/api/collections` | Admin. `{ name, description?, workIds? }`: makes a collection, with its titles in the order given. 201 with the collection. |
| PATCH, DELETE | `/api/collections/:id` | Admin, `manual` collections only (404 for the others). PATCH `{ name?, description?, sort? }`; `sort` is `manual` (the order set), `title`, `year` or `added`. |
| PUT | `/api/collections/:id/items` | Admin. `{ workIds }`: the collection's titles, in this order. A title left out is removed; ids that are not films or shows in the library are ignored. |
| POST | `/api/collections/:id/items` | Admin. `{ workId }`: adds one title at the end; one that is already there stays where it is. 404 `Title not found` when it is not a film or show in the library. |
| DELETE | `/api/collections/:id/items/:workId` | Admin. Takes one title out. |
| GET | `/api/works/:id/collections` | The `manual` collections the caller sees this title in: `[{ id, name }]`. |
| GET | `/api/playlists` | Your playlists, most recently changed first: `[{ id, name, updatedAt, count, posters }]`. Playlists made before the first account existed belong to nobody and are not listed once accounts exist. |
| POST | `/api/playlists` | `{ name, items?: [{ workId, unitId? }] }`. `unitId` is an episode of that show; without it a show plays whatever is next for you. 404 if a title is not one you may see. 201 with the playlist. |
| GET | `/api/playlists/:id` | `{ id, name, updatedAt, count, posters, items }`; each item is `{ itemId, id, kind, title, year, posterPath, tmdbId, playable, unit: { id, season, episode, title } \| null }`. Someone else's playlist is 404. |
| PATCH, DELETE | `/api/playlists/:id` | Rename (`{ name }`) or remove your playlist. |
| POST | `/api/playlists/:id/items` | `{ workId, unitId? }`: adds an item at the end. The same title can be added more than once. |
| PUT | `/api/playlists/:id/items` | `{ itemIds }`: the new order. An item left out is removed. Ids that are not this playlist's are ignored, and an item you can no longer see keeps its place after the ones sent. |

### Movie franchises (`franchises.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/franchises` | Groups library movies by TMDB collection/franchise with completion counts and missing sequels. |
| POST | `/api/franchises/:collectionId/monitor` | Admin. `{ monitored, addMissing?, name?, targetId?, rootFolderId? }`: monitor a movie franchise and optionally add and search all missing sequels. |

### Sonarr & Radarr v3 compatibility bridge (`compat-arr.ts`)
Authenticates via `X-Api-Key` header or `?apikey=` query parameter (admin key). Enables nzb360, LunaSea, Ruddarr, Homepage/Homarr widgets, and autobrr native *arr actions.
| Method | Path | What it does |
|---|---|---|
| GET | `/api/compat/{radarr\|sonarr}/api/v3/system/status` | Radarr / Sonarr v3 system status handshake (`appName`, `version`, `instanceName: "Muse 360"`). |
| GET | `/api/compat/{radarr\|sonarr}/api/v3/health` | Open Needs Attention items mapped to *arr health checks. |
| GET | `/api/compat/{radarr\|sonarr}/api/v3/rootfolder` | Movie or TV root folders with stable integer IDs and `freeSpace`. |
| GET | `/api/compat/{radarr\|sonarr}/api/v3/qualityprofile` | Quality targets mapped to *arr quality profiles. |
| GET, POST | `/api/compat/radarr/api/v3/movie` | List library movies (`?tmdbId`) or add a movie (`{ tmdbId, monitored?, rootFolderPath?, addOptions? }`). |
| GET, POST | `/api/compat/sonarr/api/v3/series` | List library shows (`?tvdbId&tmdbId`) or add a show (`{ tvdbId?, tmdbId?, monitored?, rootFolderPath?, addOptions? }`). |
| GET | `/api/compat/{radarr\|sonarr}/api/v3/queue` | Paginated active download queue (`?page&pageSize`). |
| GET | `/api/compat/{radarr\|sonarr}/api/v3/calendar` | Upcoming movies or episodes (`?start&end`). |
| GET | `/api/compat/{radarr\|sonarr}/api/v3/wanted/missing` | Paginated monitored missing movies or aired episodes (`?page&pageSize`). |
| POST | `/api/compat/{radarr\|sonarr}/api/v3/release/push` | Push a release directly from autobrr through Muse 360's Quality Target scorer. |
| POST | `/api/compat/{radarr\|sonarr}/api/v3/command` | Queue `MoviesSearch`, `SeriesSearch`, `MissingMoviesSearch`, `MissingEpisodeSearch`, `RssSync`, `RefreshMovie`, or `RefreshSeries`. |

### Visual poster overlays (`overlays.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, PUT | `/api/overlays/config` | Admin. Read or update overlay settings (`enabled`, `show4k`, `showHdr`, `showAtmos`, `showRating`, `showLeavingSoon`, `corner`, `style`, `autoSync`) plus `ffmpegAvailable` and `backedUpCount`. |
| GET | `/api/overlays/preview` | Admin. Live badge preview for sample library titles. |
| POST | `/api/overlays/apply` | Admin. `{ workIds? }`: back up original Plex/Jellyfin/Emby posters and upload composited badge overlays via `ffmpeg`. |
| POST | `/api/overlays/restore` | Admin. `{ workIds? }`: restore clean original posters back to Plex, Jellyfin, or Emby and clear backups. |

### Seeding, ratio, H&R protection & cross-seed manager (`seeding.ts`, `indexer-health.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/seeding/audit` | Admin. Audit all enabled torrent clients for orphaned torrents, unregistered/failing trackers, and Hit-and-Run (H&R) protected seeds (`hnrProtected`, `hnrRemainingMinutes`, `hnrRemainingRatio`). |
| POST | `/api/seeding/enforce` | Admin. Remove completed/imported torrents that have reached their indexer's `seedRatioLimit` or `seedTimeMinutes` goal while respecting H&R minimums (`minSeedRatio`, `minSeedTimeMinutes`) and preserving hardlinked library files (returns `removedItems`, non-fatal `warnings`, and `errors`). |
| DELETE | `/api/seeding/torrents/:clientId/:hash` | Admin. `?deleteData=true\|false`: remove a specific torrent from a client (`409` if `deleteData=true` would delete files overlapping the media library). |
| POST | `/api/seeding/cross-seed/search` | Admin. `{ workId }`: search other enabled Torznab indexers for exact/near file-size or release-name cross-seed matches. |
| POST | `/api/seeding/cross-seed/add` | Admin. `{ downloadUrl, title, clientId?, savePath? }`: add a matching cross-seed torrent paused for data verification. |
| GET | `/api/indexers/health` | Admin. Per-indexer daily API/grab budget usage, rolling latency, consecutive failures, and exponential cooldown status. |
| POST | `/api/indexers/:id/reset-health` | Admin. Clear an indexer's failure counter and cooldown timer immediately. |

### Direct-Play media optimizer (`media-optimizer.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, PUT | `/api/settings/optimizer` | Admin. Read or update Direct-Play optimizer policy (`enabled`, `autoOptimizeOnImport`, `remuxLegacyContainers`, `addCompatAudio`, `faststartMp4`, `keepAudioLanguages`, `keepSubtitleLanguages`). |
| GET | `/api/optimizer/audit` | Admin. Scan library video files for Direct-Play transcode traps (legacy containers, lossless-only audio without AAC/AC3, PGS-only subs, non-preferred subtitle languages, MP4 faststart). |
| GET | `/api/optimizer/jobs` | Admin. Recent media optimization and file integrity check history. |
| POST | `/api/optimizer/run` | Admin. `{ fileId, action }`: execute a lossless stream-copy optimization (`remux-mkv`, `remux-mp4-faststart`, `add-compat-audio`, `strip-streams`) using atomic temp-file replacement. |
| POST | `/api/optimizer/integrity/:fileId` | Admin. Run a fast `ffmpeg` container/stream decode integrity check on a library file. |

### Subtitle Studio (`subtitles.ts`)
Searches and downloads multi-provider subtitles (`OpenSubtitles`, `Subdl`, `Podnapisi`, `AnimeTosho`) through the MUSE Aggregator API first (zero local keys required). Direct OpenSubtitles fallback requires a local `OPENSUBTITLES_API_KEY` and applies to searches and `opensubtitles:<fileId>` downloads (non-OpenSubtitles candidates return `502` if the Aggregator download fails).
| Method | Path | What it does |
|---|---|---|
| GET, PUT | `/api/settings/subtitles` | Admin. Read or update subtitle policy (`enabled`, `languages`, `fix4kBurnIn`, `hearingImpaired`, `autoClean`) plus configured provider source (`aggregator` \| `direct` \| `none`). |
| POST | `/api/subtitles/sync` | Admin. `{ workId?, limit? }`: scan library video files for missing preferred-language SRT sidecars and download them now. |
| GET, POST | `/api/works/:id/subtitles/search` | Admin. Search multi-provider subtitles (`?language=&providers=&season=&episode=` on `GET`, or `{ language? }` on `POST`). |
| POST | `/api/works/:id/subtitles/download` | Admin. `{ candidateId? \| fileId?, targetFileId, language?, format?, force? }`: download a subtitle from the Aggregator cache (or direct OpenSubtitles `srt`/`vtt` fallback for `opensubtitles:<fileId>` when a local key is configured) next to a video file (`409` if file exists unless `force: true`). |
| POST | `/api/works/:id/subtitles/shift` | Admin. `{ path, offsetMs }`: shift all cue timestamps in a sidecar `.srt`/`.vtt` by `offsetMs` atomically. |
| POST | `/api/works/:id/subtitles/clean` | Admin. `{ path }`: strip hearing-impaired `[sound]`/`(cue)` tags, speaker prefixes, and watermark/ad lines from a sidecar `.srt` (`400` for non-`.srt`). |
| POST | `/api/works/:id/subtitles/extract` | Admin. `{ targetFileId, language?, streamIndex? }`: probe embedded subtitle tracks via `ffprobe` (matching `language` when `streamIndex` is omitted) and extract the text track into a sidecar `.srt` via `ffmpeg`. |
| POST | `/api/works/:id/subtitles/sync-audio` | Admin. `{ targetFileId, path }`: auto-align a sidecar subtitle to the video's audio track using `ffsubsync` or `alass` when installed. |

### Custom automation hooks (`hooks.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, POST | `/api/hooks` | Admin. List or create custom webhook (templated JSON) or executable script (`execFile`, `shell: false`) hooks triggered by `grab`, `import`, `upgrade`, `rename`, `delete`, `request`, or `health` events. |
| PUT, DELETE | `/api/hooks/:id` | Admin. Update or delete an automation hook. |
| POST | `/api/hooks/:id/test` | Admin. `{ event? }`: execute a hook immediately with a sample event payload and record the result. |
| GET | `/api/hooks/:id/runs` | Admin. Recent execution logs (`status`, `statusCode`, `durationMs`, `output`) for a hook. |

### TRaSH Guides quality packs & release debugger (`quality-packs.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/quality-packs` | List versioned TRaSH-aligned community quality packs (synced from the MUSE Aggregator with built-in fallback; packs carry no release groups, and any sent by the Aggregator are dropped; for a pack id Muse ships, `name`, `tagline`, `description`, `highlights`, `target.name` and the labels of rules Muse also ships are always Muse's own plain wording, and only rules and version come from the Aggregator) and any linked local Quality Targets. |
| POST | `/api/quality-packs/:id/preview` | Admin. Preview field-level diff and `configHash` before creating or updating a Quality Target from a pack. |
| POST | `/api/quality-packs/:id/apply` | Admin. Create or sync a Quality Target from a TRaSH pack (verifying optional `expectedHash`, returning `409` on drift or duplicate name) and record its synced version. |
| POST | `/api/quality-targets/:id/test-release` | Interactive release debugger: parse and score any release title against a Quality Target (with optional upgrade comparison and indexer seeders). |

### Queue rescue & manual import studio (`queue-rescue.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/queue/rescue` | Admin. List failed, stuck, or active grabs available for manual rescue. |
| GET | `/api/queue/rescue/:grabId` | Admin. Inspect a grab's local download folder (`?path=` optional, `?unpack=1` stages archive contents with a `stagingId`) with guessed file-to-episode/work mappings. |
| POST | `/api/queue/rescue/:grabId/import` | Admin. Manually import confirmed file-to-unit mappings (supports `stagingId` and `force` for active client downloads), mark the grab imported, finalize requests, and resolve attention items. |
| POST | `/api/queue/rescue/:grabId/retry-next` | Admin. Blocklist the bad release, optionally remove it from the download client (its data is deleted only when it can't be a library file imported in place), and queue a fresh search for the next best release. 409 for a grab that was already imported. |

### Storage intelligence & disk runway (`storage-intel.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/storage/overview` | Admin. Live per-root disk capacity (`statfs`, deduplicated by filesystem device), growth-velocity runway forecast from `library_snapshot`, space hogs, unwatched 4K remuxes, extra versions, and untracked orphan files (`orphansTruncated`). |
| POST | `/api/storage/reclaim/plan` | Admin. Build a deduplicated, safe space reclamation preview (up to 100 items) across `extra-versions`, `unwatched-4k`, `old-unwatched`, and `orphan-files` while respecting H&R and keep-forever protection. |
| POST | `/api/storage/reclaim/execute` | Admin. Move selected reclaim candidates to the recycle bin safely (rechecking H&R, keep-forever, and unwatched status) and return `recycledBytes` (also `reclaimedBytes`). |

### Anime & scene numbering / XEM (`xem.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/works/:id/scene-mappings` | List active XEM and custom manual scene-to-TVDB season/episode mapping rules for a series. |
| POST | `/api/works/:id/scene-mappings/sync` | Admin. Pull XEM scene numbering rules via the Aggregator API (with direct `thexem.info` fallback) and re-map files. |
| POST, DELETE | `/api/works/:id/scene-mappings`, `/api/works/:id/scene-mappings/:mapId` | Admin. Add or delete custom scene-to-canonical season/episode/absolute mapping rules. |

### Personalized "For You" discovery & Movie Night (`discovery-personal.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/discover/for-you` | Personalized unwatched library picks and "Because you watched" recommendations derived from real play history, respecting viewer rating caps (including TMDB recommendations). |
| GET | `/api/movie-night/participants` | List household users and rating caps for Watch-Together selection. |
| POST | `/api/movie-night/pick` | Household Movie Night picker: enforces strictest participant rating cap (MPAA and TV), filters unwatched-by-all, ranks by shared taste, and includes direct Plex/Jellyfin Play URLs. Optional `genres` (any match), `maxRuntimeMinutes`, and `excludeWorkIds` (titles already passed on tonight, up to 200). |
| GET, POST | `/api/movie-night/sessions`, `/api/movie-night/sessions/:id/vote` | Create a shareable household Movie Night ballot (enforcing participant & viewer rating caps) and cast serialized live votes to pick tonight's winner. Ballot candidates carry `posterPath`. |

### Smart Backlog Hunter (`backlog-hunter.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/hunter/status` | Admin. Backlog counts (movies, TV, music), ETA days to clear, active guard state (remote streams, indexer API budget, quiet hours), and recent hunt runs. |
| PUT | `/api/hunter/config` | Admin. Configure interval, per-run missing/upgrade batch limits, recheck cooldown days, priority (`newest-first` \| `oldest-missing` \| `most-requested` \| `near-complete`), remote-stream pause, budget cap %, and quiet hours. |
| POST | `/api/hunter/run` | Admin. `{ dryRun?, force? }`: preview the next batch or run a paced hunt cycle immediately. |
| POST | `/api/hunter/reset-cooldowns` | Admin. Clear per-title hunt cooldowns so the backlog can be re-swept immediately. |

### Dual-Version 4K + 1080p Companion Manager (`companion-4k.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/companion-4k/overview` | Admin. Lists 4K/Remux titles, remote 4K transcode hotspots (from `play_history`), and active 1080p companions. |
| PUT | `/api/companion-4k/config` | Admin. Configure automatic 1080p companion target, auto-sync tag, remote transcode threshold, and optional idle prune days. |
| POST | `/api/companion-4k/works/:workId/enable`, `/prune` | Admin. Add a 1080p companion version & queue search, or safely prune/recycle the secondary 1080p file (respecting H&R). |
| POST | `/api/companion-4k/sync` | Admin. `{ dryRun? }`: evaluate 4K companion rules and optional idle pruning now. |

### Rich Household Newsletter & Digest Studio (`newsletter.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, PUT | `/api/newsletter/config` | Admin. Read or update weekly newsletter settings (title, lookback/frequency days, sections, Leaving Soon warnings, accent color, recipient rating-cap filtering) plus delivery log. |
| GET | `/api/newsletter/preview` | Admin. `?ratingCap=` optional: live dark-mode HTML and plain-text digest preview with posters, ratings, and direct Play links. |
| POST | `/api/newsletter/send` | Admin. `{ force? }`: deliver multipart HTML emails and rich chat digests to enabled `media.digest` channels (enforcing per-user rating caps). |

### Actionable Media Issue Auto-Fix Studio (`issue-remediation.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/issues/:id/remediations` | Issue manager. Contextual 1-click remediation recommendations (`fetch-subtitles`, `optimize-direct-play`, `check-integrity`, `replace-release`) and recent grab ID. |
| POST | `/api/issues/:id/remediate` | Issue manager. `{ action, resolveNow? }`: execute the chosen auto-fix, post a summary comment, notify reporter when resolved, and auto-resolve queued replacements upon import. |

### Prowlarr & Jackett Live Auto-Sync & Diagnostic Search (`indexer-ops.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, PUT, DELETE | `/api/indexers/prowlarr/sync` | Admin. Read, configure, or disconnect scheduled Prowlarr auto-sync (URL, sealed API key, interval hours, disable-removed toggle; `DELETE ?removeIndexers=true` also removes Prowlarr-managed indexers). |
| POST | `/api/indexers/prowlarr/sync/run` | Admin. Run a live Prowlarr indexer sync immediately (add new, update changed keys/names, optionally disable removed). |
| GET, PUT, DELETE | `/api/indexers/jackett/sync` | Admin. Read, configure, or disconnect scheduled Jackett auto-sync (URL, sealed API key, interval hours, disable-removed toggle; `DELETE ?removeIndexers=true` also removes Jackett-managed trackers). |
| POST | `/api/indexers/jackett/sync/run` | Admin. Run a live Jackett tracker sync immediately. |
| POST | `/api/indexers/test-search` | Admin. `{ query, kind?, targetId?, indexerIds? }`: query enabled indexers in parallel and compare latency, hit counts, and Quality Target verdicts side-by-side. |
| GET | `/api/indexers/overview` | Admin. Unified Indexers overview combining redacted config, live daily API/grab budgets and health status, cached `<caps>` summary, and RSS cursor state. |
| POST | `/api/indexers/test-all` | Admin. Test all enabled indexers in parallel, persisting refreshed `<caps>` and unified health state. |
| POST | `/api/indexers/:id/refresh-caps` | Admin. Force-refresh `<caps>` XML for an indexer and persist it to PostgreSQL (24h cache). |

### Music Studio Cache, Local `.lrc` Lyrics & Sonic Intelligence (`music-discover.ts`, `music-power.ts`, `music-audio.ts`, `music-intelligence.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/music/lyrics` | `?artist&title&album?&duration?&fileId?`: resolves synced `.lrc` / plain lyrics in cascade order: local `.lrc` sidecar next to the audio file → MUSE Aggregator cloud cache → direct LRCLIB fallback. |
| GET, PUT | `/api/music/lyrics/local/:fileId` | Read or save an editable local `.lrc` sidecar file directly next to an audio track (`{ text }`). |
| PUT | `/api/music/lyrics/offset/:fileId` | `{ offsetMs }`: save per-track synced lyrics timing offset. |
| GET | `/api/music/features/:mbid` | Fetch cached AcousticBrainz/Essentia audio features (BPM, musical key, energy, danceability, valence) for a recording MBID via the Aggregator API. |
| GET | `/api/music/banners/:mbid` | Fetch Fanart.tv HD artist banners, clearlogos, and album CD art for an artist MBID via the Aggregator API. |
| POST | `/api/music/radio/seed` | Build an infinite Smart Radio queue seeded from a track, artist, or album using sonic similarity and library taste. |
| GET | `/api/music/mixes/expanded` | Extended personalized Smart Mixes and mood stations. |
| GET | `/api/music/wrapped`, `/api/music/wrapped/card.svg` | `?period=month\|year\|all&year?`: listening Wrapped stats and shareable SVG summary card. |
| GET | `/api/music/surgery/audit` | Admin. `?limit`: probes library audio files via `ffprobe` for tag drift, missing embedded cover art, and missing ReplayGain tags (`music-surgery.ts`). |
| POST | `/api/music/surgery/fix` | Admin. `{ action: 'normalize-tags' \| 'embed-cover' \| 'write-replaygain', fileIds }`: applies lossless `ffmpeg -c copy` fixes atomically (`music-surgery.ts`). |

### OpenSubsonic Mobile Streaming, Two-Way Scrobbling & Daily Mixes (`opensubsonic.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, POST | `/rest/:op` | OpenSubsonic 1.16.1 API (`.view` suffix optional, XML/JSON/JSONP, salted MD5 token `t`/`s` + password `p` auth) for Symfonium, Amperfy, Substreamer, DSub, and Feishin (`ping`, `getOpenSubsonicExtensions`, `getArtists`, `getAlbumList2`, `search3`, `stream`, `download`, `getCoverArt`, `getLyricsBySongId`, `getPlaylists`, `star`/`unstar`, `scrobble`, and more). |
| GET, POST, DELETE | `/api/me/subsonic-credentials` | View status, generate/set a dedicated Subsonic client app password (leaving your main login untouched), or revoke Subsonic access. |
| GET, PUT | `/api/me/scrobble-services` | Read or configure per-user two-way ListenBrainz and Last.fm scrobbling tokens/sessions and auto-sync preferences. |
| POST | `/api/music/scrobble/now-playing`, `/api/music/scrobble/submit` | Push "Now Playing" status or a completed track scrobble to enabled ListenBrainz and Last.fm accounts. |
| POST | `/api/me/scrobble-services/sync-loved` | Two-way sync between Muse 360 liked tracks and ListenBrainz/Last.fm loved tracks. |
| GET | `/api/music/daily-mixes` | Auto-generated personalized Daily Mix playlists refreshed from listening history and taste clusters. |
| POST | `/api/music/daily-mixes/:mixId/save` | Snapshot a generated Daily Mix into a permanent editable user playlist. |

### Home Assistant MQTT Auto-Discovery & Smart Home Room Presets (`smart-home.ts`)
| Method | Path | What it does |
|---|---|---|
| GET, PUT | `/api/smart-home/config` | Admin. Read or update Home Assistant MQTT broker connection (`brokerUrl`, `username`, sealed `password`, `discoveryPrefix`, `topicPrefix`, `enabled`) and publish status. |
| POST | `/api/smart-home/mqtt/publish` | Admin. Immediately publish Home Assistant MQTT Auto-Discovery config payloads and current state for every speaker zone and household sensor. |
| GET | `/api/smart-home/ha-export` | Admin. Download ready-to-paste Home Assistant `configuration.yaml` REST command & webhook snippets for configured Room Presets. |
| GET, POST, DELETE | `/api/smart-home/presets`, `/api/smart-home/presets/:id` | List, create, or delete one-tap Room Presets (target speaker/group, volume, playlist/radio/station action, optional quiet-hours guard) with a unique webhook token. |
| POST | `/api/smart-home/presets/:id/run` | Trigger a Room Preset immediately from the UI or API. |
| GET, POST | `/api/smart-home/webhook/:token` | Token-authenticated trigger endpoint for Siri Shortcuts, Stream Deck, NFC tags, and Home Assistant automations. |

### Household Request Rules, Activity Feed, Season Packs, Autopilot & `.ics` Feeds (`movies-tv-power.ts`, `household-notify.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/household/activity` | `?limit`: unified household activity timeline (requests, approvals, grabs, imports, upgrades, and watch milestones). |
| GET, PUT | `/api/settings/request-rules` | Admin. Configure automated Request Rules Engine (auto-approve thresholds by IMDb/TMDB rating, release age, genre, role, and monthly per-user request budgets). |
| GET | `/api/me/request-budget` | Current user's remaining monthly request allowance and active rule summary. |
| POST | `/api/requests/evaluate-rule` | Admin. Dry-run evaluate a candidate movie/TV request against the Request Rules Engine to preview approve/hold/deny verdicts. |
| GET | `/api/tv/season-pack-candidates` | Admin. List completed TV seasons currently stored as individual episode releases that are eligible for a cleaner Season-Pack upgrade. |
| POST | `/api/tv/season-pack-upgrade/:workId/:season` | Admin. Queue an automated Season-Pack search and upgrade for a completed TV season. |
| POST | `/api/franchises/:collectionId/request-missing` | Request all missing sequels/prequels in a TMDB movie franchise collection in one click (subject to user request rules/quotas). |
| GET, PUT | `/api/storage/autopilot` | Admin. Read or configure Storage Reclaim Autopilot policy (disk low-water threshold %, auto-downgrade unwatched 4K remuxes to 1080p, idle window days, H&R and keep-forever guards). |
| POST | `/api/storage/autopilot/run` | Admin. `{ dryRun? }`: preview or execute a Storage Reclaim Autopilot pass immediately. |
| GET, PUT | `/api/settings/household-notifications` | Admin. Configure Household Webhooks for Discord, Telegram, ntfy, and custom JSON endpoints across request, import, upgrade, and health events. |
| POST | `/api/settings/household-notifications/test` | Admin. Send a live test payload to configured Household Webhook channels. |
| GET | `/api/household/dropping-today` | `?date=YYYY-MM-DD`: list monitored movies hitting digital/theatrical release, TV episodes/premieres airing today, and tracked music albums dropping today. |
| POST | `/api/household/dropping-today/notify` | Admin. `{ date?, force? }`: dispatch a formatted "Dropping Today" alert to enabled Household Webhooks (deduplicated per date unless `force: true`). |
| POST | `/api/calendar/subscribe-key` | Generate or rotate a dedicated least-privilege `.ics` / `webcal://` release calendar subscription token (scoped exclusively to `GET /api/calendar.ics`; never replaces your personal `X-Api-Key`). |

### Cloud Metadata Cache & Direct Edge CDN Ops (`app.ts`)
| Method | Path | What it does |
|---|---|---|
| GET | `/api/system/muse-id/stats` | Admin. Canonical MuseID linkage counts, coverage percentages across Movies, Series, Episodes, Artists, Albums, and Overall, plus persisted `linkJob` sweep status and progress. |
| POST | `/api/system/muse-id/backfill` | Admin. Two modes (zero upstream API quota): (1) empty body `{}` starts a full cursor-paginated sweep across all library works and episodes, enqueuing a sweep-scoped background `link-muse-ids` job when more remain, and returns `{ checked, linked, episodesLinked, remaining, byKind, backgroundQueued, linkJob, stats }`; (2) bounded body `{ maxBatches?, kinds? }` (when `maxBatches` is provided or `kinds` is non-empty) runs a synchronous works-only pass without episode linking or background queuing and returns `{ checked, linked, remaining, byKind, done, aborted?, nextCursor, stats }`. |
| GET | `/api/system/aggregator` | Admin. Live MUSE Aggregator health, cache coverage, upstream quota telemetry, Cloudflare R2 mirrored image count, and `directImages` toggle status. |
| PUT | `/api/system/aggregator/settings` | Admin. `{ directImages: boolean }`: enable or disable direct browser delivery of Cloudflare R2 edge artwork URLs (`img.ajtaylor.net` / `api.ajtaylor.net/v1/img`). |
| POST | `/api/system/aggregator/refresh` | Admin (requires `MUSE_AGGREGATOR_ADMIN_TOKEN`). `{ target }`: trigger an Aggregator maintenance/refresh job (`all`, `music`, `lists`, `anime`, `imdb`, `packs`, `hygiene`, `r2`, `art`, `evict`, `digest`). |
| GET | `/api/system/aggregator/installs` | Admin (requires `MUSE_AGGREGATOR_ADMIN_TOKEN`). List registered MUSE installs seen by the Aggregator, including daily/7-day active counts and flag/revocation status. |
| POST | `/api/system/aggregator/installs/:id/unflag`, `/revoke` | Admin (requires `MUSE_AGGREGATOR_ADMIN_TOKEN`). Clear an abusive-rate flag or revoke an install token (`{ reason? }`). |
| POST | `/api/system/aggregator/digest` | Admin (requires `MUSE_AGGREGATOR_ADMIN_TOKEN`). `?dryRun=1`: preview or send the Aggregator daily health digest webhook. |

Everything outside `/api` serves the web app (`web.ts`).
