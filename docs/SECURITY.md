# Security

What Muse protects, how, and what is knowingly left open. Written after a review of the 1.0 server: streaming and
playback, ffmpeg, sign-in and tokens, the network features, migration and collections, and resource limits. Route
details are in [API.md](API.md); this page is the summary a person running a server needs.

To report a problem, open a private security advisory on the repository rather than a public issue.

## Who can do what

- **An admin can run code on the server.** Hooks, restoring a backup and choosing folders all amount to that. Give the
  admin role only to people you would give a shell.
- **Before the first account exists the server is open** (setup mode). Finish setup before the server is reachable from
  anywhere but your own network.
- Everyone else needs a session, an app token or an API key. A non-admin may write only to a fixed list of routes:
  their own account, requests, problems, watch state, playlists, playback, and the shared household features (players,
  listening together, movie night, notifications).
- **An admin's API key is very nearly the admin.** It can make accounts and invitations, set passwords and change
  every setting. What it cannot do is listed under Signing in: the few steps that need the person's own browser
  session, such as making another key or linking a Plex account.
- **Anyone the connected Plex server is shared with, or who has an account on the connected Jellyfin or Emby server,
  can sign in** and is given an account, with the libraries and rules chosen for such accounts. A Plex sign-in is
  matched to an existing account by email address.

## What a person may see

Limits are libraries, tags and ratings, set per person or per managed profile, and they are applied in one place
(`access.ts`): lists, search, counts and home rows leave out what is hidden, and a hidden title or file answers 404
exactly as an id that does not exist.

- Someone limited to chosen libraries or tags may call only an allowlist of routes, each of which applies the limits.
- Someone with only a rating limit is kept off the routes that apply none (statistics, franchises, smart collections,
  tags, what is playing now, season packs, quality targets).
- A person brought in from Jellyfin or Emby who was limited to chosen libraries there starts with none here until an
  admin chooses theirs. When Move from another app adds them, its Library access part can set the matching ones, unless
  new accounts are set to start with chosen libraries. A Muse
  account is linked to a Jellyfin account by name only when both are administrators.

## Streams, subtitles, previews and converted video

- Every file is found through one check (`playableFile`) that applies the caller's limits and playback rules. It runs
  again on every segment of a converted stream, so a limit set mid-film takes effect.
- A converted stream belongs to the person who started it. Its id is random and another person's answers 404.
- A signed stream address is an HMAC over the file, the person, a per-person reset time and an expiry, valid six
  hours. Changing a password, signing out of a browser, removing a device, signing out everywhere, switching profile
  and removing the person all end the addresses already made. The person is looked up on every use.
- Playback sessions belong to their owner. Stream limits are counted under a database lock.
- A person with a limit on streams at once gets a title's bytes (the file, or a converted stream of it) for five
  minutes without a playback session, since a player fills its buffer before the viewer presses play. After that
  they flow only while a session of theirs is playing the file: a new request is refused, and a response already
  being sent is cut within a minute. The five minutes are counted for the household and the title, so another
  profile, another version of the film, or one converted stream after another does not start them again; they start
  again after half an hour in which nothing of the title was read.
- Requests are not logged, and a file is sent with `Referrer-Policy: no-referrer`, so stream addresses do not end up
  in Muse's logs or other sites' referrers. The in-memory log an admin can read redacts secrets.

## Offline downloads and the client event stream

- A download kept on a TV or phone is a row the server holds for one person, one device and one file, with an expiry
  (30 days unless the admin changes it). It holds no key: there is no DRM.
- Only a device signed in with its own token can ask for one, list them or fetch their bytes. An API key or a browser
  session is refused, so a leaked key cannot be used to pull files down as "a device".
- Every request for the bytes checks again, as things are at that moment: the device's sign-in, the grant, that the
  person may see the file (`playableFile`), and their playback rules (downloads and playing allowed, their hours, at
  home only, the bitrate limit away from home). The original file is sent by the same function as every stream. A
  converted copy is an ordinary converted stream, started by the same route and counted in the same slots, served
  under the grant instead of under a playback session.
- A download ends, and stops at once, when its device is signed out or removed, the account is signed out everywhere
  or removed, the device is moved to another profile, the title is hidden from the person or removed, downloads are
  turned off for them, or it expires. Another person's or another device's download id answers 404, like an unknown one.
- Ending is immediate for what is in flight too: a file response being sent is cut, and converting for the download
  stops. The grant rows of a signed-out device are deleted with its sign-in.
- A device and a person may hold a limited number of downloads (100 and 300 unless the admin changes them).
- Converting for downloads is held back so it cannot crowd out people watching: one converted copy at a time for a
  household (an account and its managed profiles), one start at a time for a download, and never the server's last
  free converting slot (a server with a single slot converts a download only while nothing else is converting).
- The client event stream (`/api/playback/events`) carries ids only: no titles, tokens or addresses. A title is named
  to a person only after the same visibility check as everywhere else, made when the event is sent with the person's
  limits as they are then. Sessions, progress and downloads are told only to the person they belong to. The stream
  ends with the sign-in it was opened on, and when an admin changes the person's limits or playback rules. Each person
  may hold ten; one that is not being read is closed at about 1 MiB waiting, and a burst past 500 events becomes one
  "look again". `session.ended` carries the sentence shown to the viewer, which an admin may have written.

## ffmpeg

- ffmpeg and ffprobe are always started with an argument list, never through a shell.
- Inputs are absolute paths taken from the database, inside library folders. Stream numbers, heights and bitrates from
  a request are integers checked against what the file was found to hold. Filter graphs are built from numbers only.
- Every run that reads a library file is limited to the `file` protocol, so a crafted file cannot make it fetch from
  the network: reading a file when it is scanned (its streams, tags, keyframes, intro and credits), conversion, scrub
  previews, subtitles (shown or extracted to a file), the optimizer, and music (loudness, conversion, tags and cover
  art). So is drawing badges on a poster. The music fingerprinter and the subtitle aligners open media themselves, so
  a file is first checked to be media, not a playlist. External subtitle files are also size-limited and given a fixed format.
- Converted video is written under a folder only the server's user can read, in a subfolder with a random name. The
  default folder, in the shared temporary folder, is used only when it is a real folder of the server's own; otherwise
  a private one is. At start the server removes, from the converting folder, every entry named like its own
  (a process number, as `1234` or `1234.0`) whose process is no longer running, and any under its own process number
  from before it started. Without `MUSE_TRANSCODE_DIR` it does the same in the default folder and in every private
  folder made in its place at an earlier start, whichever it uses now, each only when it is a real folder of the
  server's own. An ffmpeg such a server left running or paused is ended too, where `ps` can say for certain that it
  is one. It does not check who made the entries, so a folder named in `MUSE_TRANSCODE_DIR` must be for one
  Muse server and nothing else.
- A backup file written during a restore is readable by the server's user only.

## Signing in

| Credential | Strength and life |
| --- | --- |
| Password | scrypt. Tries are limited per address (20 in 15 minutes in a browser; apps and Jellyfin sign-in have limits of their own), not per account. |
| Browser session | 32 random bytes, stored hashed, 30 days. |
| App token | Access token for 15 days with a rotating refresh token for 180; reusing an old refresh token signs the device out, and ends what it paired and the person's stream addresses. |
| TV code | 8 characters, 10 minutes, approved only from a browser session. The device collects with a separate 32-byte secret. |
| Pairing code (QR) | 8 characters, 5 minutes, single use. Made only from a browser session or a signed-in app, never with an API key. |
| Invitation | 24 random bytes, single use, 1 to 90 days. The link carries it in the part a browser does not send; accepting it sends it to Muse in the address of one request. |
| Profile PIN | 4 to 8 digits, scrypt. A wait after 5 wrong tries, locked after 10. |
| API key | 24 random bytes, stored hashed. Can be replaced or removed. |

- Limits count the connection's own address. A forwarding header is believed only from a reverse proxy named in
  `MUSE_TRUSTED_PROXIES`.
- These need the person's own browser session, so an API key or an app's token cannot be turned into another way in
  that outlives it: approving a TV, moving a session to the local HTTPS name, setting a first password, linking a Plex
  or Jellyfin account, switching Plex Home profile, and making an API key, an OpenSubsonic app password or a calendar
  link. What is left is under "Knowingly left open".
- A device removed on the Devices page is signed out at once; its tokens and its event stream stop. So does every
  device paired from it (and from those), and any pairing code it made that nobody has used. The same happens when an
  app signs itself out, when an old refresh token is used again, when the device is signed in again, and (within a
  day) when its sign-in runs out. A code an app made pairs only while that app is signed in, and cannot be used to
  sign that same app in again.
- A password change, and "sign out everywhere", end every browser and app of the account and its profiles except the
  one used to do it, and also their API keys, calendar links and OpenSubsonic app passwords, all together or not at
  all. Make those again afterwards.
- Tokens other services give Muse (Plex, Jellyfin, indexers, download clients) are stored encrypted with AES-256-GCM;
  the key is kept outside the database, in `secret.key` in the config folder or in `MUSE_SECRET_KEY` when that is
  set, so a database backup alone does not reveal them. Keep whichever you use: without it those tokens cannot be
  read again.

## Network

- Port mapping asks the router for one TCP port to this machine and nothing else. The router's description is read
  only from the gateway, with a time and size limit.
- The reachability test is asked of Muse's cloud with a one-time value; it tests this server's own port, and cannot be
  pointed at another host.
- A connection from outside is served with the server's own certificate. Apps trust it by the fingerprint they learned
  when paired at home, not by a certificate authority.
- A viewer is "at home" from a private address that did not come through a proxy, or, through a reverse proxy named
  in `MUSE_TRUSTED_PROXIES`, when the address that proxy reports for them is private. The carrier range
  (100.64.0.0/10, which Tailscale uses) and Tailscale's IPv6 range count as away.
- No route allows other sites to call the API from a browser (no CORS), except one that only answers "ok".
- A request that changes something and that the browser says came from a page on another site (`Sec-Fetch-Site` of
  `cross-site` or `same-site`) is refused, unless it carries its own API key or token: a cookie alone is not enough.
- A password, PIN, refresh token or pairing code is not accepted over plain HTTP from the internet (sign-in,
  first-run setup, accepting an invitation, changing a password, an admin adding or changing a person, adding or
  changing a profile, switching to a profile, an app refreshing its token or redeeming a pairing code): 403
  `needs-https`. A private network such as Tailscale is not the internet for this rule. `MUSE_PLAIN_HTTP_SIGN_IN=allow`
  turns the rule off for a server whose proxy ends TLS without saying so.
- Until the first account exists the API is open, so it answers only to a name the home network would use for the
  server: an address, `localhost`, a name with no dot, a name ending `.local`, `.lan`, `.home`, `.internal`,
  `.home.arpa`, `.localhost`, `.test` or `.ts.net`, or the host of `MUSE_PUBLIC_URL` or `MUSE_LAN_URL`. Any other
  name gets 403 `setup-host`, which stops a web page from aiming a name of its own at the server (DNS rebinding).

## Limits on load

- Converted streams: a server-wide number of slots, and one person holds at most three, and at most one fewer than
  the server has when it has more than one.
  ffmpeg is stopped 45 seconds after the last segment was asked for, and the stream removed after 15 minutes.
- Subtitle conversion, keyframe reading and scrub previews each run a small fixed number at a time.
- Sign-in, TV codes, pairing, sign-in starts with other services, and wrong passwords on `/rest` are rate limited, and
  the sign-in limiter itself holds a bounded number of keys. Limits are kept in memory and start again with the server.
- Request bodies are limited to 1 MiB unless a route says otherwise. Each person may hold 20 live event streams, and ten of the Playback API's.
- A request must arrive in full within an hour (`MUSE_REQUEST_TIMEOUT_MINUTES`), and the server holds at most 2000 connections
  (`MUSE_MAX_CONNECTIONS`). A slow reader of a response is not timed out, since a film can take hours to send.
- The image cache is cut back to its limit once a day, least recently used first (`MUSE_IMAGE_CACHE_MAX_MB`,
  5000 by default, 0 for no limit).

## Knowingly left open

- **Keys in addresses.** The calendar feed (`?key=`), `?apikey=`, OpenSubsonic (`u`, `p`, `t`, `s`) and webhook secrets
  travel in the address because their clients require it. A reverse proxy in front of Muse will log them. Use HTTPS
  and treat proxy logs as sensitive.
- **A signed-in app can pair another device** (the QR code). Someone holding a stolen app token can do the same until
  that app is signed out; what it paired is signed out with it. Devices paired from an app before this was added
  (0.11) are not tied to it: remove them on the Devices page.
- **Linked sign-ins survive a password change.** A Plex, Jellyfin or single sign-on account linked to a person, and a
  profile's PIN, are not ended by a password change or "sign out everywhere". Someone who had the password could
  have linked an account of their own: check Settings, Account after changing a leaked password.
- **Addresses given to speakers** (Sonos, DLNA, AirPlay and the like) carry a token for one track for six hours and
  are not tied to a person, so they do not end when the person is signed out or their hours are over: the track that is
  playing finishes. The next one is refused, since each is started by a command held to the person's playback rules. A radio station has
  no end: on a speaker, or already playing in a browser, it goes on until someone stops it.
- **Other overlay networks look like home.** ZeroTier, WireGuard, a Tailscale subnet router and any VPN or NAT that
  gives the viewer a private address are treated as the home network.
- **ffmpeg runs that read no library file** are not limited to the `file` protocol: speech made for a speaker
  announcement (a file Muse wrote itself) and a network music player reading Muse's own stream address.
- **Servers sharing one converting folder** (or one temporary folder, with none named) remove each other's
  leftovers by process id; give each its own `MUSE_TRANSCODE_DIR`.
- **Signing out ends the person's stream addresses on all their devices**, not only the one signed out. Players ask
  for a new plan.
- **A download already on a device cannot be recalled.** The server stops sending and tells the app the download is
  over; deleting the copy is the app's job (Muse's own apps do it whenever they are online). A device that stays
  offline, a modified app, or a file copied off the device keeps the film. The expiry is likewise honoured by the
  app, not enforced on the file. Give `download` only to people you would hand the file to.
- **A download is not counted as a stream.** Someone allowed downloads can fetch a file, or a converted copy, and
  watch it as it arrives without a playback session and without taking one of their streams at once. The download
  routes are exempt from stream limits on purpose; a converted copy still takes a converting slot.
- **The client event stream reports title changes that Muse writes to its activity log** (added, imported, upgraded,
  removed). A change that logs nothing, such as a metadata refresh, sends no event.
- **"No downloads" does not stop saving.** A player that can direct play can save what it plays.
- **Five minutes of a title without a session,** then again after half an hour without reading it, for a household
  with a stream limit. The time is kept in memory and starts again with the server.
- **One session covers every device reading the same file.** Two devices of one person playing the same file count
  as one stream when only one of them reports. A session that has gone quiet still counts for up to four minutes.
- **A hidden reverse proxy looks like home.** Behind a proxy that is not named in `MUSE_TRUSTED_PROXIES`, every viewer
  appears to be at the proxy's address: remote rules do not apply and everyone shares one sign-in limit.
- **Music** is all or nothing per person; it is not filtered by tag or rating.
- **A collection's name** is shown when at least one of its titles is visible to the person.
- **Playback hours** use the server's time zone.
- **Growth without a cap:** the cache of metadata lookups, which is kept on purpose (the catalogue's data is stored
  for good; copies of lists are pruned). Music transcodes are bounded by a 500 MB cache and pictures by the image
  cache limit.
- **Plain HTTP at home, and behind a proxy that does not say.** A password is refused over plain HTTP only when the
  connection comes from a public address, or a proxy named in `MUSE_TRUSTED_PROXIES` says the viewer reached it over
  `http`. On the home network, and behind a proxy that sends no `X-Forwarded-Proto`, plain HTTP is accepted. Session
  cookies, API keys and stream addresses still travel over plain HTTP from outside when someone uses it: only the
  password and PIN routes are refused.
- **Cross-site requests over plain HTTP.** The cross-site rule reads the `Sec-Fetch-Site` header, which browsers send
  only to `https://` addresses and to `localhost`. On a plain `http://` address, the usual one at home, changes sent
  by another site's page are held back by `SameSite=Lax` cookies alone.
- **OpenSubsonic over plain HTTP.** `/rest` accepts its app password (or a token made from it) over plain HTTP from
  anywhere, as music apps expect. The app password is not the account password and opens only music.
- **A home computer on a public IPv6 address** looks like the internet to the plain-HTTP rule, so its password
  sign-in over `http://` is refused; use `https://`.
- **Rebinding after setup.** The Host check applies until the first account exists. After that a page using DNS
  rebinding reaches only the public routes, without the person's cookie.
- **Shared temporary folder on a multi-user machine:** set `MUSE_TRANSCODE_DIR` and the backup folder to folders of
  the server's own.
- **Imports** set which libraries a person sees only through the Library access part of Move from another app, once,
  and only for someone that move has just added or who still sees every library. Importing people under Settings, People does not bring
  Plex's per-friend library shares. Plex label filters never come over. A person new to Muse comes from
  Jellyfin or Emby with their blocked and allowed tags (the dry run says so); one already in Muse keeps the limits
  they have here. "Block unrated" has an effect only under a rating limit, where Muse hides unrated titles anyway:
  someone with that rule and no rating limit sees unrated titles here. At most 100 tags of 60 letters are kept. Check each
  imported person's limits.
- An ffmpeg left paused by a server that crashed is not ended where `ps` cannot say for certain what it is: on
  Windows, when `MUSE_TRANSCODE_DIR` is a relative path or was changed since, or while its server's process number is
  in use again.
