# Running a demo locally

There are two local demos. Both use their own throwaway database next to your dev database (`muse`), which they never touch.

| | Preview (design prototype) | Demo from Sonarr/Radarr |
|---|---|---|
| What it shows | A small, fully populated library: files at different qualities, seasons, history, requests, things needing attention, searches and downloads in progress, and a year of watching by five people | Your real library, imported from copies of `sonarr.db` and `radarr.db` |
| Database | `muse_preview` | `muse_demo` |
| Files | `.preview/` in the repo (git-ignored, empty sparse files) | None; read-only, nothing is searched or downloaded |
| Web | http://localhost:5176 | http://localhost:5174 |
| API server | 4110 | 4100 (`MUSE_WORKER=off`) |
| Extra | Fake indexer, download clients and Plex server on 4180 | None |

Use the preview for design and UI work. It is the one to reach for unless you need the real library.

## Before you start

- Postgres running, and `.env` in the repo root (copy `.env.example`). The demos read `DATABASE_URL` and swap the database name.
- `pnpm install` done.
- The preview also needs TMDB data: the shared metadata cache (default, `MUSE_AGGREGATOR_URL`) or `TMDB_API_KEY`. It creates a sign-in from `MUSE_DEV_USERNAME` and `MUSE_DEV_PASSWORD` in `.env`. Never print, paste or commit those values.

Start each server below in its own terminal (or background process when running as an agent).

## Preview

1. Build the data (drops and recreates `muse_preview` and `.preview/`, takes about a minute):
   ```bash
   node --env-file=.env scripts/preview/seed.ts
   ```
2. Start the preview processes (`preview-fakes` on 4180, `preview-server` on 4110, and `preview-web` on 5176):
   ```bash
   # Terminal 1 — preview-fakes (port 4180)
   node scripts/preview/fakes.ts

   # Terminal 2 — preview-server (port 4110)
   set -a; . ./.env; set +a
   DATABASE_URL="${DATABASE_URL%/*}/muse_preview" MUSE_SECRET_KEY=muse-preview-throwaway-secret-key MUSE_PLEX_TV_URL=http://127.0.0.1:4180/plextv PORT=4110 node apps/server/src/main.ts

   # Terminal 3 — preview-web (port 5176)
   MUSE_API=http://127.0.0.1:4110 pnpm --filter @muse/web exec vite --port 5176 --strictPort --bypass-lock
   ```
3. Open http://localhost:5176 and sign in with the dev account from `.env`.

The library holds works released under Creative Commons licences, in place of studio films and shows: the Blender open movies (Sintel, Big Buck Bunny, Elephants Dream, Tears of Steel, Cosmos Laundromat, Sprite Fright), Sita Sings the Blues, the series Pioneer One, and music by Chris Zabriskie, Josh Woodward and Brad Sucks. Two more shows, Lantern Quay and The Night Bakery, are made up for the demo: they have episodes and files but no artwork, because no metadata provider knows them. Licences differ (Pioneer One's is non-commercial, for example), and posters come from TMDB, so check each work's terms before using demo footage in paid promotion.

Good pages to check: a movie with a 4K file (Sintel, `/#/title/movie-45745`), a 1080p movie (Sita Sings the Blues, `/#/title/movie-20529`), a complete show (Pioneer One, `/#/title/tv-33050`), a partly downloaded show (Lantern Quay, from the TV page), something not downloaded yet (Cosmos Laundromat, `/#/title/movie-358332`) and a title outside the library (Coffee Run, `/#/title/movie-717986`).

Things to know:

- **The preview has its own encryption key.** The seed script and `preview-server` both set `MUSE_SECRET_KEY=muse-preview-throwaway-secret-key`, so the stand-in tokens in `muse_preview` open on any checkout. Start the server without it and the indexer, download client, media server and watchlist requests fail with "Internal error".
- **Reseeding recreates the database**, so restart `preview-server` afterwards and sign in again (every session is gone).
- **Server code changes need a `preview-server` restart.** Web changes reload on their own (Vite).
- Files sit where an import would put them, named by the naming format (e.g. `Sita Sings the Blues (2008) [1080p Blu-ray].mkv`). The release name and its facts (codec, audio, group) are kept in the database, as a real import does.
- **Clips that really play.** With ffmpeg installed, the seed replaces a few empty files with short generated clips (a test pattern with a running clock, and a tone; nothing from the films themselves) so Muse's own player has something to play: Big Buck Bunny (H.264 and AAC in MP4), Pioneer One S01E01–03 (MKV with two audio tracks, English subtitles inside and Spanish ones in a file beside it, and chapters: the one named Intro brings up Skip intro six seconds in, End Credits brings up Skip credits, and the chapters are marked on the seek bar and listed in the player's menu, where an admin can also move or clear the intro and credits), Elephants Dream (10-bit HEVC, which only some browsers play: elsewhere Muse converts the picture as it plays) and Sita Sings the Blues (Dolby Digital sound, which most browsers cannot play, so Muse converts the sound and copies the picture). Pioneer One S01E04 has subtitles that are pictures (PGS, as on a disc): choose them in the player's menu and Muse draws them into the video, converting it as it plays. The player's menu has a Quality section: pick a lower one on Big Buck Bunny to watch a conversion start mid-play. A browser built without H.264 and AAC cannot play converted streams and gets a page saying so. Your own sound, subtitle, quality and skip choices are in Settings → Audio and subtitles. Open one at `/#/play/<work id>` or with its Play button.
- **In the player's menu:** subtitle timing (Earlier, Later) under a chosen subtitle track, and Playback information (or the I key) for what is playing and how. Pick Spanish subtitles on a Pioneer One episode and the next one starts with them, in any browser signed in as you. The Chapters list in the menu shows a picture for each chapter once the scrub previews are made; a file of twenty minutes or more with no chapters gets a Jump to list of eight equal parts instead. On a phone-sized screen (the browser's device toolbar) the time sits above the buttons, the menu is a sheet across the bottom, a tap shows or hides the controls and two taps on a side of the picture skip. To see it carry on after the stream breaks, stop and start the preview's server while something plays: the player says it is trying again and picks up at the same place.
- **Other browsers.** `pnpm e2e` runs the player's tests in Firefox and WebKit as well as Chromium (once: `pnpm exec playwright install firefox webkit`); `pnpm e2e --project=firefox` runs one. Safari plays a converted stream itself, so the script other browsers use for that (hls.js) is never fetched there. Playwright's WebKit stands in for Safari but is not Safari: check there by hand before saying something works on an iPhone.
- **Casting.** The player's "Play on another screen" button lists Chromecast in Chrome (and AirPlay in Safari). The preview listens on this computer only, so choosing a device ends with "Muse is only listening on this computer": start the server with `HOST=0.0.0.0` to hand a device a link on your home network.
- **Two previews at once.** `MUSE_PREVIEW_DB=muse_preview_two node --env-file=.env scripts/preview/seed.ts` builds the preview in another database (the name must start with `muse_preview`); start its server with that database and its own `PORT`, and the web with a matching `MUSE_API` and port. Files still go to `.preview/` of the checkout you run it from.
- The fakes never touch the internet: releases are made up from the search words, and finished downloads are empty files in `.preview/downloads`. State is in `.preview/fakes.json`.
- **Watching is made up:** five people with faces (the owner, sam, jordan, riley, alex), about 700 plays over the past year on a stand-in Plex server, titles in the library and some only on Plex, and a year of nightly library snapshots. A few are part-watched (Sintel by the owner, Sita Sings the Blues by riley, the latest Lantern Quay episode by sam), so titles show someone mid-watch. Good pages: Stats (`/#/stats`), History (`/#/history`) and the faces under a title (Sintel).
- **Play on Plex:** the stand-in Plex has the library's films and shows, so a title page offers "Play on Plex" (the link goes to a made-up server). It takes the place of "Ready to watch" on a finished title, as on a real install.
- **What will play:** a title with a clip that really plays (Big Buck Bunny) says under its Play button whether this browser plays the file as it is, which file that is, and its audio and subtitle languages. A show says which episode Play starts, and each episode row with a file lists its languages.
- **Dashboard:** Settings → Dashboard lists the stream on the stand-in Plex, anything Muse is converting (start Big Buck Bunny in a second tab and lower the quality in the player to see a row), scans and tasks, disk space for each folder, and the latest sign-ins.
- **Collections and playlists:** More → Collections has one made by hand (Blender open films, in release order) beside the two filled by rules, and the owner has a playlist (Friday night) under its Playlists tab. Play starts the first title with the rest queued behind it; the queue is in the player's menu. "Add to" on a film, show or episode puts it on a playlist, or, for an admin, into a collection.
- **Home from the library:** Settings → Libraries → Home screen is on in the seed, so the featured titles and the rows on Home are the demo's own open films and made-up titles, not what is trending this week. Turn it off there to see the trending, popular and coming-soon rows.
- **Watchlists:** the owner has five titles on their watchlist (one came from Seerr) and Sam has two. See them on Home ("Your watchlist"), the Watchlist tab, and the Watchlist button on any film or show. The stand-in Plex has no watchlist, so Plex sync isn't shown here.
- **Plex sharing:** `preview-server` sends plex.tv calls to the stand-in (`MUSE_PLEX_TV_URL`), which shares the server's Movies, TV Shows and Kids libraries with sam, jordan and riley; alex has none. Change them on each person's card under Settings → People, or invite someone with Plex libraries. Changes last until `preview-fakes` restarts.
- **Someone is watching:** the stand-in Plex has sam watching Sita Sings the Blues in the living room, so History shows it under Playing now with a Stop button. Stopping it ends the stream; it starts again 5 minutes later (or when `preview-fakes` restarts).
- **Ratings:** a title page (Sintel) has five stars next to Mark watched; click a star's left half for a half star, click your rating again to clear it. The stand-in Plex remembers ratings it's sent.
- **Plex Home profiles:** the stand-in plex.tv has a Plex Home with the owner (PIN 1234), Kids (little kid, no PIN) and Teen (teen, PIN 2222). Settings → Your account → Plex Home profiles switches the browser to one: Kids and Teen become their own people with their own watchlist and history, capped at G and PG-13 for requests. Switch back to the owner with 1234. Settings → People → Add everyone from Plex brings them in too.
- **Plex has films MUSE doesn't:** the stand-in Plex lists 8 short films (Coffee Run, Glass Half, …) that aren't in the library, so Settings → Plex and Jellyfin and the note on Home offer to add them. Adding them brings them in as not wanted (filter Movies by "Not wanted"). A reseed puts them back outside the library.
- **Duplicate copies to clean up:** an older 720p Sita Sings the Blues, a second Lantern Quay S01E01 and an old copy of Sintel that only the stand-in Plex lists. They show under Needs attention → Library health → Duplicate copies (`/#/attention`). Cleaning moves them to `.recycle`; undo from Activity.
- **Leaving Soon, stream policies, routing rules & music plays:** the preview seeds a Leaving Soon retention queue (Big Buck Bunny and Elephants Dream), safe dry-run playback policies, a sample Request Override Rule (`Anime → 1080p TV`), and Plexamp track plays for History → Music and Stats.

## Demo from Sonarr/Radarr

1. Put copies of `sonarr.db` and/or `radarr.db` in a folder (they're opened read-only, but use copies anyway).
2. Build `muse_demo`:
   ```bash
   node --env-file=.env scripts/demo-from-arr.ts ~/muse-demo
   ```
3. Start `demo-server` (4100) and `demo-web` (5174), then open http://localhost:5174:
   ```bash
   # Terminal 1 — demo-server (port 4100)
   set -a; . ./.env; set +a
   DATABASE_URL="${DATABASE_URL%/*}/muse_demo" PORT=4100 MUSE_WORKER=off node apps/server/src/main.ts

   # Terminal 2 — demo-web (port 5174)
   MUSE_API=http://127.0.0.1:4100 pnpm --filter @muse/web exec vite --port 5174 --strictPort --bypass-lock
   ```

Indexers and download clients are never imported (the copies hold real keys), and the server runs with `MUSE_WORKER=off`: no scheduled jobs, searches, downloads or folder watching.

## Checking a page as an agent

- Open your own browser tab for checks and close it when done; don't drive a tab the user is looking at.
- Check desktop (1440 wide) and phone (the `mobile` preset, 375 wide), then reset the viewport to `desktop`.
- On phones the emulator zooms out when anything overflows, so `innerWidth` can read wider than 375. Measure with `document.documentElement.clientWidth` against `scrollWidth`, and look for elements whose `getBoundingClientRect().right` passes it.
- To sign in from a script after a reseed, `POST /api/auth/login` with `{ username, password }` from `.env`, then reload.
