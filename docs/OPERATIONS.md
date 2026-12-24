# Running a Muse server

Health, backups, restoring and upgrading. Security is in [SECURITY.md](SECURITY.md); settings and environment
variables are in [INTEGRATIONS.md](INTEGRATIONS.md).

## Health

`GET /api/health` needs no sign-in:

```json
{ "ok": true, "db": true, "tmdb": true, "ffmpeg": true, "disk": "ok" }
```

| Field | Meaning | What to do |
| --- | --- | --- |
| `db` | The database answered. | `false` comes with HTTP 503: check the database container and `DATABASE_URL`. |
| `ffmpeg` | ffmpeg can be run. Checked once when first asked after a start. | `false`: nothing can be converted, so only files a device plays as they are will play. Install ffmpeg or set its path ([FFMPEG.md](FFMPEG.md)), then restart. |
| `disk` | `ok`, `low` or `unknown`. `low` is under 2 GiB free where converted video is written. | Free space, or point `MUSE_TRANSCODE_DIR` at a larger disk. |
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

Stop the app first, so nothing writes while the database is replaced, then start it again:

```bash
docker compose --profile app stop app
```

```bash
docker compose exec -T db pg_restore -U muse --clean --if-exists --no-owner --single-transaction --dbname muse < muse-2026-12-24.dump
```

```bash
docker compose --profile app start app
```

`--single-transaction` means a restore that fails leaves the database as it was. On start Muse applies any migrations
the backup is missing, so a backup from an older version restores into a newer server. The other way round (a backup
from a newer version into an older server) is not supported.

Muse can also restore from Settings, Backup (`POST /api/backup/restore`). It first writes a safety copy of the
current database into the backup folder, named `muse-before-restore-<time>.dump`.

After restoring onto a new machine, put `secret.key` back in the config folder before the first start.

## Upgrading

1. Back up the database (above).
2. Pull the new image and start it: `docker compose --profile app pull` then `docker compose --profile app up -d`.
3. Migrations run by themselves at start, each in its own transaction, and only one server at a time runs them. If
   one fails the server stops with the error and the database is as it was before that migration.

There is no downgrade: a database that a newer version has migrated should not be opened with an older version.
To go back, restore the backup from step 1 into the old version.

### From 0.10 to 1.0

Migrations 0056 to 0071 are added. None removes anything you had. They take seconds on a library of tens of thousands
of titles; nothing rewrites the big tables.

| Migration | What changes | What you will notice |
| --- | --- | --- |
| 0056 | Libraries become a thing of their own. | Each kind of folder you had (films, series, music) is put in a default library of that kind. Rename or split them under Settings. |
| 0057 | Tables for each file's video, audio and subtitle streams, and keyframes. | Empty at first. Files are read in the background after the upgrade (ffprobe on every file, once), so the server is busier for a while and the first plays of a file may take longer to start. |
| 0058, 0059 | Playback sessions and Muse's own watch state. | Watch state kept in Plex or Jellyfin is folded in as before. |
| 0060 | Per-person library access. | Everyone starts with every library, as before. |
| 0061 | Managed profiles. | None exist until you add one. |
| 0062, 0065, 0066 | Playback rules, parental limits and playback preferences. | Nobody is limited until you set a limit. |
| 0063, 0068 | Signed-in browsers and apps listed as devices, and signing a TV in by code. | Existing sessions keep working and show on the Devices page from now on. |
| 0064 | Playback sessions under the playback rules; watch state that keeps up with plays that arrive late. | |
| 0067 | Muse's own collections and playlists. | Collections kept in Plex or Jellyfin are untouched. |
| 0069 | Where a collection or playlist was brought in from. | Moving in from Plex or Jellyfin a second time finds what it brought before. |
| 0070 | Why a file was converted, kept with the play. | |
| 0071 | Intro and credits markers. | Found in the background, a season at a time. |

Other things that change with 1.0:

- **ffmpeg is needed** for anything a device cannot play as it is. The container image includes it. Check `ffmpeg` in
  `/api/health` after the upgrade.
- **Converted video needs disk space** while it plays, in the system temporary folder unless `MUSE_TRANSCODE_DIR`
  says otherwise. Allow a few GiB.
- **Behind a reverse proxy,** set `MUSE_TRUSTED_PROXIES` to its address. Without it everyone appears to come from the
  proxy: "at home only" rules treat everyone as at home, and everyone shares one sign-in limit.

## Logs

The server writes to standard output (`docker compose logs app`). Requests are not logged. An admin can read recent
log lines in the app (`GET /api/system/logs`); tokens, API keys, passwords, signed stream addresses and the sign-in values in
OpenSubsonic addresses are replaced with `[REDACTED]` before a line is kept. A reverse proxy in front of Muse keeps
its own logs, and those do hold whatever was in the address: see "Knowingly left open" in
[SECURITY.md](SECURITY.md).
