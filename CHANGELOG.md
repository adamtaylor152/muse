# Changelog

What changed for people who run or use Muse 360. How to upgrade, and what to expect while it happens, is in
[docs/OPERATIONS.md](docs/OPERATIONS.md#from-010-to-10).

## Unreleased (since 0.10.0)

Muse 360 is a library manager: it keeps your collection in order, and the media server you run plays it.

### Films and shows no longer play in Muse 360

Builds of the `main` image made between releases had a video player. It has been taken out, with everything that served it:
converting video, seek pictures, intro and credits detection, casting, offline video downloads, signing a TV in by code,
and the Playback API. No numbered release had them.

- The Play button opens a title in Plex, Jellyfin or Emby, whichever has it.
- What was watched, and where people stopped, is kept.
- API: every route under `/api/video` and `/api/playback` is gone, and the playback rules `maxStreams` and
  `maxRemoteBitrateKbps` are refused. See [docs/API.md](docs/API.md).

### Music pages

- Pages that play your music no longer start searches or downloads. **Manage music** holds adding, playlist and Spotify
  imports, bulk editing and health; **Manage files** and **Manage albums** open a page for one title's files and rules.
- Music you do not have plays as a 30-second preview, with a link to buy it. It can still be requested.
- API: `POST /api/music/likes/acquire-missing` and `POST /api/music/playlists/:id/acquire-missing` are gone.

### Library

- Libraries: each has its own folders, and each person can be given some or all of them.
- First run works for someone with only folders of files. Scans can be watched as they run.
- Collections and playlists of Muse 360's own.
- Watched, resume and next up are kept by Muse 360, with Plex and Jellyfin kept in step.
- Moving in from Plex, Jellyfin or Emby, with a dry run that says what would happen: folders, people and the libraries they see, watched marks, ratings, collections and playlists.
- Home can be built from the titles in your library, and each person chooses which rows it shows and in what order.
- An admin can fix a wrong match, edit a title's details and choose its artwork, and move a misfiled file, from its page.
  What was typed stays through refreshes.

### Taking your data with you

- Settings, **Your account** downloads your playlists, history, ratings and watchlist, with those of the profiles on your
  account. Settings, **Backup** exports everyone's. The file is described in [docs/EXPORT.md](docs/EXPORT.md), so any app can read it.

### People, profiles and limits

- Profiles for a household, with PINs.
- Limits by age rating (in the country's own ratings), by tag, for unrated titles, and by hours of the day.
- Rules for each person's listening: away from home, converting, downloads, and hours.
- Devices are listed and can be signed out.
- An admin chooses which libraries and rules an account starts with when it is made by signing in (Settings, Sign-in).
- Menus leave out the pages a person's limits close.
- People newly brought over from Jellyfin or Emby keep their tag limits; those already here do not get them. An import from a request manager makes nobody an admin.

### Away from home

- Muse 360 can ask the router to open a port, tests whether it can be reached, and says what it found.
- The server has a certificate of its own, which apps can check when they pair.

### Running it

- The container image includes Muse 360's own build of ffmpeg.
- A Dashboard shows streams on your media servers, scans, disk space and recent sign-ins. `/api/health` reports ffmpeg and disk.
- A guide to backing up, restoring and upgrading, and a page on how the server protects itself
  ([docs/SECURITY.md](docs/SECURITY.md)).

### Security

These may change what you are used to:

- Changing a password, or signing out everywhere, also ends that person's API keys, calendar links and music app
  passwords. An app that signed in another device takes that device with it when it is signed out.
- Passwords, PINs and pairing codes are refused over plain HTTP from the internet. Use HTTPS. Music app passwords
  (OpenSubsonic) are the exception.
  `MUSE_PLAIN_HTTP_SIGN_IN=allow` turns the check off.
- Until the first account exists, the server refuses internet names it was not told about. Anyone who can reach it by its
  address can still set it up, so make the first account before opening it to the internet.
- Playback rules also apply to radio stations passed on by Muse 360, and to starting music from a Jam or a room preset.
  A preset's webhook address belongs to nobody and is not covered, so share it with care.
- A change to the server sent from another website's page is refused when the server is opened over HTTPS or as `localhost`. On a
  plain `http://` home address the browser's cookie rule is the only protection.
- Only an admin sets the address behind the server's local HTTPS name. On a new server, or after its home address
  changes, others use plain HTTP at home until an admin has opened Muse 360 once at that address.
- The image cache is limited to 5 GB (`MUSE_IMAGE_CACHE_MAX_MB`).
