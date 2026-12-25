# Running a Muse server

Health, backups, restoring and upgrading. Security is in [SECURITY.md](SECURITY.md); settings are in
[INTEGRATIONS.md](INTEGRATIONS.md) and environment variables in the [README](../README.md).

## Health

`GET /api/health` needs no sign-in:

```json
{ "ok": true, "db": true, "tmdb": true, "ffmpeg": true, "disk": "ok" }
```

| Field | Meaning | What to do |
| --- | --- | --- |
| `db` | The database answered. | `false` comes with HTTP 503: check the database container and `DATABASE_URL`. |
| `ffmpeg` | ffmpeg can be run. A yes is kept until the next start; a no is checked again after a minute. | `false`: nothing can be converted, so only files a device plays as they are will play. Install ffmpeg or set its path ([FFMPEG.md](FFMPEG.md)), then restart. |
| `disk` | `ok`, `low` or `unknown`. `low` is under 2 GiB free where converted video is written. Read at most twice a minute; `unknown` when the folder cannot be read or does not answer within two seconds. | Free space, or point `MUSE_TRANSCODE_DIR` at a larger disk. |
| `tmdb` | A metadata source is configured. | |

Only the database changes `ok` and the status code. The container's own health check uses this address, and a restart
fixes neither a missing ffmpeg nor a full disk. An admin sees more in Settings (the transcoder page shows the folder and the space it uses).

## What to back up

1. **The database.** Everything Muse knows: people, libraries, watch state, settings.
2. **The secret key file**, `secret.key` in the config folder (`/config` in the container), or the value of
   `MUSE_SECRET_KEY` if you set one. Tokens for Plex, Jellyfin, indexers and download clients are stored encrypted
   with it. A database restored without it works, but those connections have to be entered again.
3. Your media is not in either: back it up your own way.

The cache folder can be thrown away; it is rebuilt.

## Backing up the database

**From Muse.** In Settings, Backup, a folder and how many to keep makes one a day. `GET /api/backup` (admin) downloads
one now:

```bash
curl -fsS -H "X-Api-Key: $MUSE_API_KEY" http://localhost:4000/api/backup -o muse-$(date +%F).dump
```

**From the database container** (Docker Compose, the names in `compose.yaml`):

```bash
docker compose exec -T db pg_dump -U muse --format=custom --no-owner muse > muse-$(date +%F).dump
```

Both make the same kind of file (PostgreSQL custom format). A backup holds password hashes and session records: keep
it where only you can read it.

## Restoring

A backup goes into an **empty** database. Stop the app first, so nothing writes while the database is replaced:

```bash
docker compose --profile app stop app
```

Empty the database (this removes everything in it: be sure of the backup first):

```bash
docker compose exec -T db psql -U muse -d muse -c "drop schema public cascade; create schema public;"
```

```bash
docker compose exec -T db pg_restore -U muse --no-owner --single-transaction --dbname muse < muse-2026-12-24.dump
```

```bash
docker compose --profile app start app
```

`--single-transaction` means a restore that fails puts nothing in. On start Muse applies the migrations the backup is
missing, so a backup from an older version restores into a newer server this way. Restoring over a database that is
not empty works only when the backup and the database are at the same version: a newer database has tables the backup
does not know, and they stop the restore. A backup from a newer version into an older server is not supported.

Muse can also restore from Settings, Backup (`POST /api/backup/restore`), with the same limit: the backup must be
from the version that is running. It first writes a safety copy of the current database, named
`muse-before-restore-<time>.dump`, into the backup folder, or into the system temporary folder when no backup folder
is set. In a container the temporary folder is lost when the container is replaced, so set a backup folder on a
mounted volume first.

After restoring onto a new machine, put `secret.key` back in the config folder before the first start.

## Upgrading

1. Back up the database (above).
2. Pull the new image and start it: `docker compose --profile app pull` then `docker compose --profile app up -d`.
3. Migrations run by themselves at start, each in its own transaction, and only one server at a time runs them. If
   one fails the server exits with the error and the database is as it was before that migration. Under Compose the
   container is started again and tries the same migration again, so look at `docker compose logs app` rather than
   waiting.

There is no downgrade: a database that a newer version has migrated should not be opened with an older version.
To go back, stop the app, start the old version's image and restore the backup from step 1 into an empty database
(Restoring, above).

### From 0.10 to 1.0

Back up first ([above](#backing-up-the-database)): there is no way back to 0.10 on an upgraded database other than
restoring the backup. A database from 0.9 is the same as one from 0.10 and upgrades the same way.

Migrations 0056 to 0076 are added. None removes anything you had. The migrations themselves take seconds on a library of tens
of thousands of titles and rewrite none of the big tables (0057 and 0064 each build an index, over files and over
play history). The work that follows them in the background is what you will notice: see the table.

| Migration | What changes | What you will notice |
| --- | --- | --- |
| 0056 | Libraries become a thing of their own. | Each kind of folder you had (films, series, music) is put in a default library of that kind. Rename or split them under Settings. |
| 0057 | Tables for each file's video, audio and subtitle streams, and keyframes. | Empty at first. Files are read in the background after the upgrade, every file once for its streams (ffprobe) and every video once more for its keyframes (`MUSE_KEYFRAME_INDEX=off` skips that), so the disks and the server are busier for a while and the first plays of a file may take longer to start. |
| (none) | Small pictures over the seek bar. | Made in the background for every video, newest first. That reads every file once more, can take days on a large library, and uses a few MB for a film in the cache folder. `MUSE_TRICKPLAY=off` makes none. |
| 0058, 0059 | Playback sessions and Muse's own watch state. | Muse keeps its own watch state from now on. The first run after the upgrade builds it from the whole play history, which takes a while on a long one. |
| 0060 | Per-person library access. | Everyone starts with every library, as before. |
| 0061 | Managed profiles. | None exist until you add one. |
| 0062, 0065, 0066 | Playback rules, parental limits and playback preferences. | Rating limits set in 0.10 stay, and now also close pages that cannot apply them, such as Stats. Nobody gets a new limit until you set one. |
| 0063, 0068 | Signed-in browsers and apps listed as devices, and signing a TV in by code. | Existing sessions keep working and show on the Devices page from now on. Sign-ins are also recorded, with the address they came from, and kept 90 days. |
| 0064 | Playback sessions under the playback rules; watch state that keeps up with plays that arrive late. | |
| 0067 | Muse's own collections and playlists. | Collections kept in Plex or Jellyfin are untouched. |
| 0069 | Where a collection or playlist was brought in from. | Moving in from Plex or Jellyfin a second time finds what it brought before. |
| 0070 | Why a file was converted, kept with the play. | |
| 0071 | Intro and credits markers. | Found in the background, a season at a time, by listening to the first ten and last seven minutes of each episode: steady processor and disk work until the library is done (`MUSE_MARKERS=off` turns it off; the `analyze-video` task has its own hours, and each library its own choice). |
| 0072 | Sound and subtitle choices remembered for each show. | |
| 0073 | Which app signed a device in. | A device signed in from another app from now on ends when that app is signed out. Devices from before are not tied to anything. |
| 0074 | Extras kept with a title. | Trailers and featurettes beside your films appear on their pages after the next scan. |
| 0075 | Details an admin typed for a title, kept through every refresh. | Nothing until you edit a title. |
| 0076 | Downloads to a device. | None exist until an app asks for one. |

Other things that change with 1.0:

- **Check who is an admin.** 0.10 made anyone who was an admin in your request manager an admin here, and the upgrade
  keeps that. Limits do not apply to admins.
- **Check who can see what.** Everyone already here starts with every library, including people an earlier version
  brought in from Plex, Jellyfin, Emby or a request manager, whatever they were limited to there. Set each person's
  libraries and tags under Settings, People, or let Move from another app set the libraries from the old server. Someone given only some libraries can no longer use Requests, Watchlist, Calendar,
  Lists, Movie night, History, Stats or Downloads, and has music only with every music library.
- **What new accounts start with** is under Settings, Sign-in, for people who sign in uninvited or are imported. Someone you
  add by hand, or invite without choosing libraries, starts with every library.
- **ffmpeg is needed** for anything a device cannot play as it is. The container image includes it. Check `ffmpeg` in
  `/api/health` after the upgrade.
- **Converted video needs disk space** while it plays, in the system temporary folder unless `MUSE_TRANSCODE_DIR`
  says otherwise. Allow a few GiB.
- **Behind a reverse proxy,** set `MUSE_TRUSTED_PROXIES` to its address. Without it Muse cannot tell who is
  at home: a request that a proxy passed on is treated as coming from away, so "at home only" rules refuse people at
  home too, and everyone shares one sign-in limit. Behind Cloudflare, also set `MUSE_TRUST_CLOUDFLARE=1`, only when that proxy
  takes traffic from Cloudflare alone. 0.10 did both without being told.
- **Signing in from the internet needs HTTPS.** A password, PIN or pairing code sent over plain HTTP from outside is
  refused (`needs-https`). At home and over Tailscale plain HTTP still works. `MUSE_PLAIN_HTTP_SIGN_IN=allow` turns the
  check off, for a set-up where something else protects the connection. A phone app that reaches the server from the internet
  over `http://` stops working within 15 days: change its address to `https://`.
- **A changed password ends more.** API keys, calendar links and music app passwords of that person stop working, as do
  the ones of anyone signed out everywhere. Make new ones for scripts and music apps.
- **First run refuses internet names it was not told about.** On a new server with no account yet, open it by its address,
  `localhost` or a local name, or set `MUSE_PUBLIC_URL` first. Anyone who can reach it by its address can still set it up, so
  make the first account before opening it to the internet.
- **A limit on streams at once needs apps to report.** For someone with such a limit, an app that plays a file without
  a playback session is refused after five minutes.
- **New settings,** all optional: `MUSE_IMAGE_CACHE_MAX_MB` (5000), `MUSE_REQUEST_TIMEOUT_MINUTES` (60; raise it if a
  large backup takes longer to upload) and `MUSE_MAX_CONNECTIONS` (2000).
- **Settings under Docker Compose.** A line in `.env` does nothing unless `compose.yaml` lists that setting under the app's
  `environment`. Take the new `compose.yaml` for `MUSE_TRUSTED_PROXIES` and `MUSE_TRUST_CLOUDFLARE`, and add a line
  yourself for any other setting named here.
- **Making keys needs a browser.** A new API key, calendar link or music app password can only be made by someone signed
  in with a browser, no longer by a script holding a key.
- **The image is built on Debian**, no longer Alpine. Hook scripts or images of your own that use `apk` need changing.

After the upgrade, check `/api/health`, sign in, play something, and look at the Dashboard for the background work.
What is and is not proven for 1.0 is in [READINESS.md](READINESS.md), and everything that is new is in the
[changelog](../CHANGELOG.md).

## Logs

Requests are not logged. An admin can read recent log lines in the app (`GET /api/system/logs`); tokens, API keys, passwords, signed stream addresses and the sign-in values in
OpenSubsonic addresses are replaced with `[REDACTED]` before a line is kept. Standard output (`docker compose logs app`) carries a few start-up and failure lines that do
not go through that step: none prints a request's address, token or cookie, but an error message from another service
is printed as it arrived. A reverse proxy in front of Muse keeps
its own logs, and those do hold whatever was in the address: see "Knowingly left open" in
[SECURITY.md](SECURITY.md).
