# Plex API and Seerr's Plex integration: research for an *arr replacement (TS/Postgres)

Sources read (Dec 2026): seerr-team/seerr `develop` (server/api/plextv.ts, server/api/plexapi.ts, server/routes/auth.ts, server/routes/user/index.ts, server/routes/user/usersettings.ts, server/routes/settings/index.ts, server/entity/User.ts, server/constants/user.ts, server/lib/permissions.ts, server/lib/scanners/plex/index.ts, server/lib/refreshToken.ts, server/job/schedule.ts, server/lib/settings/index.ts, src/utils/plex.ts); Sonarr `v5-develop` src/NzbDrone.Core/Notifications/Plex/{Server,PlexTv}/*; pkkid/python-plexapi `master` (myplex.py, server.py, library.py, alert.py); Tautulli plexpy/web_socket.py; developer.plex.tv/pms. The Plex webhooks support page returned 403, so the webhook details in F come from memory and should be checked against a live payload.

## A. Plex sign-in

**Legacy PIN/OAuth flow (what Seerr, Sonarr and Tautulli use):**
1. `POST https://plex.tv/api/v2/pins?strong=true` with `Accept: application/json` and the X-Plex headers. The response is `{id, code, expiresAt, authToken:null, ...}`. `strong=true` gives a long code meant for the OAuth URL and a longer-lived PIN. Without it you get a 4-character code for plex.tv/link.
2. Open `https://app.plex.tv/auth/#!?clientID=<cid>&code=<code>&context[device][product]=...&context[device][version]=...&context[device][platform]=...&context[device][platformVersion]=...&context[device][device]=...&context[device][deviceName]=...&context[device][model]=...&context[device][screenResolution]=...&context[device][layout]=desktop`. You can add `forwardUrl=<callback>` to get a redirect instead of polling (Sonarr PlexTvService.cs uses the `app.plex.tv/auth/hashBang` variant with `forwardUrl`).
3. Poll `GET https://plex.tv/api/v2/pins/{id}` about once a second until `authToken` is non-null or `expiresAt` passes.
4. Validate the token with `GET https://plex.tv/api/v2/user` (200 means valid, 401 means invalid). Seerr calls the older `GET /users/account.json` (plextv.ts `getUser`), which returns `{user:{id, uuid, email, username, title, thumb, authToken, subscription, ...}}`.

**Headers:** developer.plex.tv says `X-Plex-Client-Identifier` is "typically required" and `X-Plex-Token` is used for auth. `X-Plex-Product`, `-Version`, `-Platform`, `-Platform-Version`, `-Device`, `-Device-Name`, `-Model` and `-Language` are optional. They show up as the device name in the user's "Authorized Devices" list. All of them can also be sent as query parameters (Sonarr does this). Newer PMS builds read `X-Plex-Pms-Api-Version`.

**Seerr frontend** (`src/utils/plex.ts`, class `PlexOAuth`):
- It opens the popup synchronously on the user's click, at `/login/plex/loading`, so the popup blocker doesn't stop it.
- It then POSTs the pin from the browser, sets `popup.location` to the app.plex.tv URL, and polls `pins/{id}` every second.
- Polling stops at `expiresAt`, or after a 15-minute fallback, because `popup.closed` is unreliable under COOP.
- A 404 during polling is retried.
- The headers use `X-Plex-Product: 'Seerr'`, with the platform taken from Bowser.
- The client identifier comes from the server: `settings.clientId` is a `randomUUID()` persisted in settings.json (server/lib/settings/index.ts:406 and 862) and exposed as `plexClientIdentifier`.

**Seerr backend** (`POST /api/v1/auth/plex` in routes/auth.ts:69): it takes `{authToken}`, calls `getUser()`, and stores `plexToken`. It never sees a password.

**Token lifetime:**
- Legacy tokens have no documented expiry, but Plex can revoke inactive device tokens.
- Seerr's `plex-refresh-token` job (lib/refreshToken.ts) calls `GET https://plex.tv/api/v2/ping` for every stored user token. The response is `{pong:true}`.
- Sonarr pings at most once every 24 hours per token. Its comment says this tells plex.tv "we're still active and tokens should not be expired".

**JWT / device-key auth (new, documented on developer.plex.tv, implemented in python-plexapi `MyPlexJWTLogin`, myplex.py:1970):**
- Generate an Ed25519 keypair (EdDSA; RS256 also works).
- Register the public JWK in one of two ways:
  - New login: `POST https://clients.plex.tv/api/v2/pins` with body `{jwk, strong:true}`.
  - Existing legacy token: `POST https://clients.plex.tv/api/v2/auth/jwk` with `X-Plex-Token` and body `{jwk}`.
- Get a nonce: `GET /api/v2/auth/nonce`. It is valid for 5 minutes and is rate-limited (429).
- Sign a device JWT with claims `{nonce, scope:"username,email,friendly_name,restricted,anonymous,joinedAt", aud:"plex.tv", iss:<clientIdentifier>, iat, exp}` and header `kid`.
- Exchange it for a Plex token in one of two ways:
  - `POST /api/v2/auth/token` with `{jwt}`, which returns `{auth_token}`.
  - For the PIN flow: `GET /api/v2/pins/{id}?deviceJWT=<jwt>`, which returns `authToken`.
- The Plex JWT lasts **7 days** and is sent as `X-Plex-Token`. It can be refreshed at any time, even after it expires, by signing a new device JWT.
- Errors: 498 means expired, 422 means a bad signature or the thumbprint is already taken.
- Plex's public JWK for verification: `GET /api/v2/auth/keys`.

## B. Listing servers and choosing a connection

- `GET https://plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1` returns JSON. The newer host is `clients.plex.tv`. Each resource has:
  - `name`, `product`, `clientIdentifier` (= the PMS `machineIdentifier`), `provides` ("server", "client,player", ...), `owned`, `home`, `ownerId`, `sourceTitle`, `accessToken`, `publicAddress`, `httpsRequired`, `relay`, `presence`
  - `connections[]`, each with `{protocol, address, port, uri, local, relay, IPv6}`.
- `uri` is usually `https://<ip-dashed>.<hash>.plex.direct:32400`, a wildcard certificate Plex issues per server.
- `accessToken` is the token for **that server**. For owned servers it is the owner's token. For shared servers it is a per-server token for the friend.
- **Seerr:**
  - `getDevices()` uses the older XML endpoint `/api/resources?includeHttps=1` (plextv.ts) and filters to `provides` including `server` and `owned` (routes/settings/index.ts:160).
  - For every connection whose `uri` hostname differs from `address`, it adds a plex.direct (https) copy and downgrades the raw-IP one to http.
  - It then calls `GET /` on every candidate in parallel with a 5-second timeout and marks each connection 200 or 500.
  - The admin picks one in the UI, and Seerr stores `ip`, `port`, `useSsl` and `machineId`. There is no automatic failover after that.
- **python-plexapi** `MyPlexResource.connect()` tries every connection in parallel, ordered `local → remote → relay` and `https → http`, and keeps the first that answers.
- Relay connections are bandwidth-capped (about 1–2 Mbps). Use them only as a last resort for API calls, never for sync.

## C. Seerr multi-user model

**Entity** (`server/entity/User.ts`):
- Columns: `id`, `email` (unique, lowercased), `username`, `plexUsername`, `plexId`, `plexToken` (select:false), `userType`, `password` (bcrypt, select:false), `permissions` (int bitmask), `avatar`, quota columns, `jellyfinUserId`/`jellyfinAuthToken`, `resetPasswordGuid`.
- `filter()` removes email, plexId, tokens and password from API responses.
- `UserType` (server/constants/user.ts): `PLEX=1, LOCAL=2, JELLYFIN=3, EMBY=4`.
- User id 1 is the owner/admin, and everything that needs Plex uses that user's `plexToken`.

**First sign-in** (auth.ts): if there are no users, the Plex account becomes the admin with `permissions: ADMIN`, and Seerr sets `mediaServerType=PLEX`.

**Later Plex sign-ins:**
- Seerr looks up the user by `plexId` OR `email`.
- Access is granted if any of these is true:
  - `account.id === mainUser.plexId`
  - the email matches an admin who has no Plex link
  - `mainPlexTv.checkUserAccess(account.id)`
- `checkUserAccess` uses the admin token to call `GET https://plex.tv/api/users` (XML: `<User id title username email thumb><Server machineIdentifier .../></User>`). It finds the user and requires a `<Server>` child whose `machineIdentifier` equals the configured `settings.plex.machineId`.
- If the user exists, Seerr updates the Plex fields and sets `userType=PLEX`.
- Otherwise it creates the user only if `settings.main.newPlexLogin` is on (with `defaultPermissions`). If not, it returns 403.
- `/api/users` covers friends and Home members that the server is shared with. python-plexapi also uses `https://plex.tv/api/home/users` (Home members, including managed users who have no email) and `https://plex.tv/api/servers/{machineId}/shared_servers` (per-share records that include the friend's `accessToken`, `userID` and library section IDs).

**Local users** (`POST /api/v1/user`, routes/user/index.ts:170): admin-only (`MANAGE_USERS`). The user gets `userType: LOCAL`, a gravatar avatar, and either an explicit password or a generated one that is emailed (this requires the email agent). There is no Plex dependency.

**Import from Plex** (`POST /user/import-from-plex`, index.ts:683):
- It iterates `getUsers()`, skipping entries without an email (managed users are lost).
- It matches existing users by plexId or email and refreshes their avatar and username. A `LOCAL` user is converted to `PLEX` with `plexId` set.
- It creates new users only for selected `plexIds` that pass `checkUserAccess`, with `plexToken: ''`. A user's token is filled in at their first sign-in.
- `GET /settings/plex/users` lists the users who haven't been imported yet.

**Linking a local account to Plex** (`POST /user/:id/settings/linked-accounts/plex`, usersettings.ts:273):
- The user does the OAuth flow from their profile.
- It is rejected if that `plexId` is already linked, or if the Plex email differs from the local email.
- Unlinking requires that the user already has a local email and password, and is not allowed for user 1.

**Permissions** (`server/lib/permissions.ts`): a power-of-two bitmask, for example ADMIN=2, MANAGE_SETTINGS=4, MANAGE_USERS=8, MANAGE_REQUESTS=16, REQUEST=32, AUTO_APPROVE=128, REQUEST_4K=1024, REQUEST_MOVIE=262144, REQUEST_TV=524288, ..., MANAGE_BLOCKLIST=268435456. `hasPermission` returns true for ADMIN on everything and supports `and`/`or` arrays.

## D. Library sync

**Endpoints (Seerr server/api/plexapi.ts):**
- `GET /library/sections` returns `Directory[]` with `key, title, type (movie|show|artist|photo), agent, scanner, Location[{id,path}], updatedAt, scannedAt`. Seerr drops `agent=com.plexapp.agents.none`.
- `GET /library/sections/{id}/all?includeGuids=1` with `X-Plex-Container-Start` / `X-Plex-Container-Size` headers (query parameters also work). The response is `MediaContainer{totalSize, size, offset, Metadata[]}` with `ratingKey, guid, Guid[{id:"tmdb://…"|"tvdb://…"|"imdb://tt…"}], type, title, year, addedAt, updatedAt, Media[{videoResolution, Part[{file,size}]}]`.
  - Seerr pages with `protectedBundleSize` and sleeps `protectedUpdateRate` between pages, which is a self-imposed throttle.
- `GET /library/metadata/{ratingKey}?includeChildren=1` and `/library/metadata/{key}/children` (show → seasons → episodes). `/library/metadata/{key}/allLeaves` returns every episode in one call.
- **Recently added** (Seerr's 5-minute job): `/library/sections/{id}/all?type=1|4&sort=addedAt:desc&addedAt>>=<unix>` with size 500.
  - It uses the library's `lastScan` minus 10 minutes.
  - For shows it queries episodes (type=4) and rolls them up via `grandparentRatingKey`.
  - Filter operators: `>>=` (greater than or equal), `<<=`, `>>`, `<<`. They work on `addedAt`, `updatedAt` and `viewedAt`.
- There is also `/library/recentlyAdded` and `/hubs/home/recentlyAdded`.

**Matching** (`getMediaIds`, scanners/plex/index.ts:385):
- New agents (`plex://movie/…`, or the custom provider `tv.plex.agents.custom.*://`): read `Guid[]` (fetching the metadata if it's missing). Then IMDb → TMDB through TMDB `/find`, and TVDB → TMDB.
- Legacy agents encode the ID in `guid`:
  - `com.plexapp.agents.imdb://tt123?lang=en`
  - `com.plexapp.agents.themoviedb://123`
  - `com.plexapp.agents.thetvdb://123/1/2`
  - The regexes match `imdb://`, `tmdb://`, `tvdb://` and `themoviedb://` as substrings.
- HAMA: `hama://tvdb-123` and `hama://anidb-456`, resolved through the anime-list XML.
- Items with no ID throw and are only logged. Seerr does not keep unmatched items; it creates `Media` rows only for matched TMDB IDs and stores `ratingKey`/`ratingKey4k`.

**Incremental sync:**
- Recently-added scans every 5 minutes plus a full scan every 24 hours.
- A separate `availabilitySync` job checks whether each Media still exists, by probing ratingKeys.
- Section-level `updatedAt`/`scannedAt` from `/library/sections` lets you skip unchanged libraries.
- `updatedAt>>=` catches re-matched or edited metadata.
- Deletions can only be detected by a full pass or by `timeline` websocket events (state 9 = deleted).

## E. Telling Plex about new content (partial scans)

- `GET /library/sections/{id}/refresh?path=<url-encoded folder>` (python-plexapi library.py:851 uses `quote_plus`). It returns 200 straight away and Plex scans only that folder. `DELETE` on the same path cancels the scan.
- **Sonarr** (Notifications/Plex/Server/PlexServerService.cs):
  - It caches `GET /identity` (the version) for 2 hours and gets sections from `GET /library/sections`.
  - It computes the series path relative to its root folder, maps the root through `MapFrom`→`MapTo` (settings fields 8 and 9), and compares the result with each section's `Location.path`.
  - On a match it calls `refresh?path=<location>/<relative>`. It picks the separator from the location (`\` or `/`) and trims trailing separators.
  - With no match, it refreshes the path under *every* location of every TV section.
- Updates are batched per host through `MediaServerUpdateQueue` (PlexServer.cs: `OnDownload`/`OnRename` → `ProcessQueue`).
- Auth is via query parameters `X-Plex-Token` and `X-Plex-Client-Identifier`, the latter a persisted `PlexClientIdentifier` config value.
- Plex has its own "Scan my library automatically" and "Run a partial scan when changes are detected" settings, which use inotify/FSEvents. These don't work reliably on NFS/SMB mounts or in Docker on some hosts, which is why the explicit call matters.
- To learn when the new item exists, watch for the websocket `timeline` event, or re-query `addedAt>>=now-…` after the scan.

## F. Watch history and activity

- **`GET /status/sessions`** (admin token) lists live sessions across all users. Each `Metadata` item has `User{id,title,thumb}`, `Player{state,machineIdentifier,local}`, `Session{id,bandwidth,location}`, `TranscodeSession` and `viewOffset`.
- **WebSocket `ws(s)://pms:32400/:/websockets/notifications?X-Plex-Token=…`** (`filters=playing,timeline,activity,...` is optional). There is also an SSE variant at `/:/eventsource/notifications`. Messages arrive as `{NotificationContainer:{type, size, ...}}`:
  - `playing`: `PlaySessionStateNotification[{sessionKey, ratingKey, state:'playing'|'paused'|'stopped'|'buffering', viewOffset}]` (Tautulli web_socket.py:297)
  - `timeline`: `TimelineEntry[{identifier, sectionID, itemID, type, state, metadataState, mediaState}]`. State 0 means created and 5 means finished processing; state 9 means deleted. Use these for "new item appeared".
  - `activity`: `ActivityNotification` for scan and refresh progress (`library.update.section`, `library.refresh.items`)
  - `status`: `StatusNotification` (for example a library scan finished)
  - also `reachability`, `backgroundProcessingQueue`, `transcodeSession.*`, `preference`, `update.statechange`
- **Server-side history:** `GET /status/sessions/history/all?sort=viewedAt:desc&accountID=&viewedAt>=&librarySectionID=&metadataItemID=` (python-plexapi server.py:651). With the admin token it covers *all* accounts on the server. Rows have `historyKey, ratingKey, accountID, deviceID, viewedAt, type, title, grandparentTitle, index, parentIndex`. It is paged with the container headers.
  - `accountID` is a **server-local** account ID. Map it via `GET /accounts` (python-plexapi `systemAccounts`, server.py:272) to `{id, name, thumb}`.
  - The local owner is id 1, and other accounts generally use their plex.tv user ID. Join to plex.tv users by that ID.
  - History only records completed or scrobbled plays, and users can remove entries.
- **Webhooks** (Plex Pass on the *server owner*'s account; configured at `https://plex.tv/api/v2/user/webhooks`):
  - Format: multipart POST with a `payload` JSON field plus an optional `thumb` JPEG.
  - Events: `media.play/pause/resume/stop/scrobble/rate`, `library.on.deck`, `library.new`, `admin.database.backup/corrupted`, `device.new`, `playback.started`.
  - Payload: `{event, user, owner, Account{id,thumb,title}, Server{title,uuid}, Player{local,publicAddress,title,uuid}, Metadata{...}}`.
  - Delivery is fire-and-forget with no retry, so treat webhooks as optional.
- **Per-user watched state** (`viewCount`, `viewOffset`, `lastViewedAt` on items, and `viewedLeafCount`) depends on the token. The admin token shows only the admin's own state.
  - To get a friend's state you need their **server** token: the owner can read `accessToken` from `https://plex.tv/api/servers/{machineId}/shared_servers` (python-plexapi `MyPlexUser.get_token`, myplex.py:1254). `PlexServer.switchUser` does exactly this.
  - For Home users: `POST https://plex.tv/api/home/users/{id}/switch`, which returns their token (a PIN may be needed).
  - A user who signed in through your app gives you their plex.tv token, and their resources list gives the server `accessToken` directly.
  - Seerr doesn't do this itself. It reads watch data from **Tautulli** (`/user/:id/watch_data` → TautulliAPI, matched on `plexId`).
  - Tautulli builds its own history from websocket and session polling under the admin token, so it never needs user tokens.
- **Avatars:** the plex.tv `thumb` is a public URL such as `https://plex.tv/users/<uuid>/avatar?c=<cachebuster>`. Seerr stores it directly in `avatar`, and Plex-imported users refresh it on import.

## G. Rate limits, gotchas, ToS

- **Rate limits.** No published limits for PMS. plex.tv returns 429, documented for nonce requests and seen in practice on hot polling of `/api/users` and `/resources`.
  - Cache plex.tv responses (Seerr uses a node-cache `plextv` store).
  - Watchlist calls use ETag/`If-None-Match` with concurrency 5 (plextv.ts).
  - Ping tokens at most once a day.
  - PMS can return 503 with `Retry-After` during startup or maintenance.
- **JSON vs XML.** PMS returns XML unless you send `Accept: application/json`. Some plex.tv v1 endpoints (`/api/users`, `/api/resources`, `/api/home/users`, `shared_servers`) are XML only, which is why Seerr uses xml2js. Single-element arrays may collapse in JSON, so normalize them. IDs are strings in XML, and timestamps are Unix seconds.
- **Client identifier.** Generate one UUID per installation and persist it in the DB (Seerr: `settings.clientId`; Sonarr: `PlexClientIdentifier`). Changing it creates new "devices" on the user's account and invalidates JWT device keys (`iss` = client ID).
- **Tokens are secrets with full account power.** Store them encrypted, never log them (python-plexapi `logfilter.add_secret`), and scrub them from URLs when they're passed as query parameters.
- **Paths.** Plex returns `Location.path` and `Part.file` in *its* filesystem namespace (often a Docker path), so path mapping is required. Windows paths use `\`.
- **Rating keys and matching.** ratingKeys change after delete and re-add, or after a database rebuild, so always match on GUIDs and store the ratingKey only as a cache. Legacy-agent libraries may lack `Guid[]` until the user runs "Refresh Metadata".
- **Shared servers.** A friend's `accessToken` only sees the libraries shared with them. Tokens for Home or managed users may require a PIN.
- **ToS and branding.** Plex's terms forbid implying endorsement. Use "Sign in with Plex" with Plex's trademark used factually, and don't use the Plex logo as your app identity. Setting `X-Plex-Product` to your own name is expected. The "Plex Pass" features (webhooks) should be optional. The terms also forbid scraping or redistributing Plex's metadata provider (`metadata.provider.plex.tv`); use TMDB/TVDB IDs instead.

## Recommended architecture for us

- **Identity.**
  - Keep our own `users` table, authoritative for local accounts: email+password, invited by email. Add a `user_identities(provider='plex', external_id=plexId, uuid, username, email, thumb, token_enc, token_kind legacy|jwt, jwt_expires_at)` table instead of Seerr's flat columns, so Plex and Jellyfin links are additive.
  - Linking requires a signed-in session plus a successful OAuth flow, and refuses a plexId that is already linked. Don't require matching emails; record the Plex email separately.
- **Sign-in.**
  - Use the PIN flow with `strong=true`, the popup opened on click, and server-side polling.
  - Implement the JWT path (Ed25519 key per install, stored encrypted, plus a 6-day refresh job), with the legacy token plus a daily `/api/v2/ping` as fallback.
- **Access rule.** A Plex sign-in is allowed if the user is the owner, or appears in the owner's `/api/users` with a `<Server machineIdentifier=ours>`, or in `/api/home/users`. Auto-provision behind a setting (Seerr's `newPlexLogin`). Cache the share list for about 10 minutes.
- **Server connection.**
  - Store `machineIdentifier` plus *all* connections from `/api/v2/resources`.
  - Probe them in parallel (`GET /identity`, 5-second timeout) in the order local https (plex.direct) → local http → remote → relay. Persist the winner, and re-probe on failure (failover, which Seerr lacks).
  - Allow a manual URL override.
- **Library mirror in Postgres.**
  - Tables: `plex_items(server_id, rating_key, type, parent_rk, grandparent_rk, guid, tmdb_id, tvdb_id, imdb_id, title, year, added_at, updated_at, files jsonb, match_status)`.
  - Keep unmatched rows with `match_status='unmatched'` and surface them in the UI for manual matching. Don't drop them like Seerr does.
  - Resolve IMDb/TVDB → TMDB through our own licensed TMDB/TVDB mirror, not live calls.
- **Sync.**
  - Full paged scan (`includeGuids=1`, 200 per page, small delay) nightly, or when the section's `updatedAt`/`scannedAt` changes.
  - Incremental `addedAt>>=`/`updatedAt>>=` queries every few minutes.
  - A persistent websocket (`timeline` for new and deleted items, `activity` for scan completion, `playing` for live sessions) to react in seconds.
- **Notifying Plex.** After import or rename, map our path to a Plex section by longest-prefix match on `Location.path`, with configurable path mappings auto-suggested by comparing known file paths. Then call `refresh?path=` for the item's folder, debounced and batched per server as Sonarr does. Fall back to refreshing the section.
- **Watch data.**
  - Ingest `/status/sessions/history/all` incrementally (`viewedAt>`) under the owner token, and map `accountID` via `/accounts` to linked users.
  - Optionally fetch per-user `viewCount`/`viewOffset` with each friend's server token from `shared_servers`.
  - Accept webhooks when configured, deduplicated against websocket and history data. Don't require Tautulli.
- **Operational hygiene.**
  - One persisted client identifier per install.
  - Tokens encrypted at rest and redacted in logs.
  - plex.tv calls cached with backoff on 429.
  - Avatars proxied and cached rather than hot-linked.
