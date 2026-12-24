<div align="center">

<a href="https://muse360.tv">
  <img src="https://muse360.tv/assets/og-card.jpg?v=2" alt="Muse 360: a media server and library manager for films, shows and music." width="100%" />
</a>

<br />
<br />

# Muse 360

**A media server and library manager for your films, shows and music.**

*Muse 360 plays your own files in the browser, converts them for the device that asks, and keeps the library organised. It runs on its own, or alongside Plex and Jellyfin.*

<p>
  <a href="https://muse360.tv"><img src="https://img.shields.io/badge/Website-muse360.tv-64d2ff?style=flat-square&labelColor=0b0b12" alt="Website" /></a>
  <a href="https://github.com/adamtaylor152/muse/releases/latest"><img src="https://img.shields.io/github/v/release/adamtaylor152/muse?style=flat-square&labelColor=0b0b12&color=30d158" alt="Latest Release" /></a>
  <a href="https://github.com/adamtaylor152/muse/pkgs/container/muse"><img src="https://img.shields.io/badge/GHCR-ghcr.io%2Fadamtaylor152%2Fmuse-64d2ff?style=flat-square&labelColor=0b0b12&logo=docker&logoColor=white" alt="Docker Image" /></a>
  <a href="https://github.com/adamtaylor152/unraid-templates"><img src="https://img.shields.io/badge/Unraid-Community%20App-f15a2c?style=flat-square&labelColor=0b0b12&logo=unraid&logoColor=white" alt="Unraid Community App" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-bf5af2?style=flat-square&labelColor=0b0b12" alt="License: PolyForm Noncommercial 1.0.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-7d7aff?style=flat-square&labelColor=0b0b12" alt="Node.js >= 22.18" />
  <img src="https://img.shields.io/badge/React-19-64d2ff?style=flat-square&labelColor=0b0b12" alt="React 19" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-bf5af2?style=flat-square&labelColor=0b0b12" alt="PostgreSQL 17" />
</p>

<p>
  <a href="#what-muse-360-does">What it does</a> ·
  <a href="#a-look-around">A look around</a> ·
  <a href="#alongside-plex-and-jellyfin">Plex and Jellyfin</a> ·
  <a href="#quick-start-docker-compose">Quick start</a> ·
  <a href="docs/GETTING_STARTED.md">Getting started</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="#local-development">Development</a>
</p>

</div>

---

## What Muse 360 does

Point Muse 360 at the folders that hold your films, shows and music. It reads them, matches each title to its artwork and details, and plays them. One container and one PostgreSQL database; written from scratch in TypeScript (Node, React 19, PostgreSQL 17).

**It plays your files.**

- A player in the browser, on a phone as an installable web app, and through a documented [client API](docs/API.md) for other apps.
- Files a device can play are sent as they are. Anything else is converted while it plays, in software, or with hardware acceleration where the machine has it. Apple VideoToolbox is tested on a Mac running Muse 360 outside Docker; the Intel, AMD and NVIDIA encoders are built in but not yet proven on real hardware, and AMD needs a driver added to the image. See [docs/FFMPEG.md](docs/FFMPEG.md).
- Audio and subtitle tracks to choose from, subtitles drawn into the picture when a device cannot show them, HDR converted for ordinary screens, previews over the seek bar, and resume where you left off.
- Each title page says which file will play and whether it has to be converted before you press Play.

**It is a home for a household.**

- Accounts for each person, and profiles under an account with an optional PIN.
- Per person: which libraries they see, an age-rating limit, how many streams at once, whether they may play away from home and at what bitrate.
- Watched state, Continue watching and a watchlist for each profile.
- Collections, made by hand or by rules, and playlists.

**It can be reached from outside your home.**

- Muse 360 can ask the router to open a port, can test from outside whether it is reachable, and tells you plainly when it is not.
- Works behind a reverse proxy, under a subpath if you want one.
- No relay: your streams go from your server to your device and nowhere else.

**It manages the library.**

- Folders are watched and scanned; you see the scan as it runs.
- Matching against TMDB, TheTVDB, TVmaze, MusicBrainz and others, with one stable identity per title so that changes upstream do not create duplicates.
- Naming and folder rules, subtitle fetching, duplicate and health checks, disk space per folder, and a clean-up queue that keeps anything someone starts watching.
- Requests from the household, with approval rules and quotas.
- Watch statistics, a dashboard of what the server is doing now, and notifications.

---

## Alongside Plex and Jellyfin

You do not need another media server to use Muse 360. If you already run one, connect it as a peer:

- Sign in with a Plex or Jellyfin account, and bring people, watch history, collections and playlists across (**Settings → Move from another app**), with a preview of what will change before anything does.
- Watch history and now-playing from Plex, Jellyfin and Emby feed the same statistics as Muse 360's own player.
- Collections made in Muse 360 can be shown on the other server's home screen.
- The Play button offers every place a title can be played, with your preferred one first.

Details and setup: [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md).

---

## A look around

### Home and the library

<table>
  <tr>
    <td width="76%" valign="top">
      <a href="https://muse360.tv/assets/screenshots/01-home-cinema.png">
        <img src="https://muse360.tv/assets/screenshots/01-home-cinema.png" alt="Muse 360 home page" />
      </a>
    </td>
    <td width="24%" valign="top">
      <a href="https://muse360.tv/assets/screenshots/07-mobile-pwa.png">
        <img src="https://muse360.tv/assets/screenshots/07-mobile-pwa.png" alt="Muse 360 on a phone" />
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><sub>Home on a desktop: continue watching, recently added, and search with <code>⌘K</code></sub></td>
    <td align="center"><sub>The same app on a phone, installable on iOS and Android</sub></td>
  </tr>
</table>

- Poster shelves or dense sortable tables, and one search across the library and settings.
- Pages update live while scans, conversions and streams run.
- Keyboard reachable throughout, with undo for destructive actions.

### A title page

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/02-title-detail.png">
    <img src="https://muse360.tv/assets/screenshots/02-title-detail.png" alt="A title page in Muse 360" width="100%" />
  </a>
</p>

- Artwork, ratings from several sources, cast, seasons and episodes.
- Every version of the title on disk, the one that will play, and its audio and subtitle languages.
- Who in the household has watched it, and how far.

### People, requests and statistics

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/05-requests-household.png">
    <img src="https://muse360.tv/assets/screenshots/05-requests-household.png" alt="Household requests and profiles in Muse 360" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/06-stats-analytics.png">
    <img src="https://muse360.tv/assets/screenshots/06-stats-analytics.png" alt="Watch statistics in Muse 360" width="100%" />
  </a>
</p>

- Sign-in with a local account, OIDC (Authentik, Authelia, Pocket ID, Keycloak), Plex or Jellyfin.
- Requests are part of browsing: someone asks for a film, a season or an album from its page, and an admin approves it or a rule does.
- Statistics show what played directly and what was converted, when the household watches, and a yearly look back.
- Stream rules: limits on streams at once, paused streams that end by themselves, and alerts.

### Music

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/08-music-library.png">
    <img src="https://muse360.tv/assets/screenshots/08-music-library.png" alt="The music library in Muse 360" width="100%" />
  </a>
</p>

- Artists, albums and tracks from MusicBrainz and the Cover Art Archive, with AcoustID fingerprints to identify files that carry no tags.
- A player with a queue, a mini player, and an OpenSubsonic API for music apps.

---

## Optional: automation for media you have the rights to

Muse 360 can also keep a wanted list and work with download software you already run. This is off until you connect something, and nothing in Muse 360 supplies content or a source of it. It is for media you own, record yourself, or that is free to share.

- Quality rules in plain language (must, prefer, avoid, never) with a tester that explains each decision.
- One queue for the download clients you connect, with imports that link files instead of copying them when they share a disk.
- Importers that bring an existing library, its rules and its history across from Sonarr, Radarr, Lidarr, Seerr or Overseerr, and Tautulli, with a dry run first.

---

## Where details come from

| What | Providers |
| :--- | :--- |
| Films, shows and episodes | TMDB, TheTVDB, TVmaze, Wikidata |
| People, artists and albums | TMDB, MusicBrainz, Cover Art Archive, AcoustID |
| Ratings | IMDb, Rotten Tomatoes, Metacritic, OMDb, Trakt |

Every title has one internal identity linked to these catalogues, so a merged or removed entry upstream is followed rather than duplicated, and nothing is deleted from disk because a catalogue changed.

---

## Quick start (Docker Compose)

1. **Clone and configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` to set the folder on this machine that holds your films, shows and music (`MEDIA_DIR`; it appears inside the container as `/media`, and defaults to `./media`), your timezone (`TZ`), file ownership (`PUID`, `PGID`, `UMASK` — defaults `1000:1000` / `002`; Unraid typically uses `PUID=99`, `PGID=100`, `UMASK=002`), database password (`POSTGRES_PASSWORD`, before the first start), and optional metadata API keys (`TMDB_API_KEY`, `TVDB_API_KEY`, `OMDB_API_KEY`, `ACOUSTID_KEY`, `OPENSUBTITLES_API_KEY`).

2. **Start PostgreSQL 17 and Muse 360 (prebuilt multi-arch `amd64`/`arm64` image from GHCR):**
   ```bash
   docker compose --profile app up -d
   ```
   Pulls `ghcr.io/adamtaylor152/muse:latest` automatically. Set `MUSE_IMAGE_TAG=0.1.255` to pin a specific release, or append `--build` to build locally from source.

3. **Open Muse 360:**
   Visit **`http://localhost:4000`** (migrations run automatically). Setup asks for an owner account and your media folders, scans them while you watch, and you can press Play as soon as the first titles appear. Connecting Plex, Jellyfin or anything else is optional. Next: [Getting started](docs/GETTING_STARTED.md).

> **Finding your other apps during setup (optional):** start once with `docker compose -f compose.yaml -f compose.autodiscover.yaml --profile app up -d` and the setup wizard can find other media apps running beside it (Plex, Jellyfin, Emby, and library managers or download clients you already use), read their connection details on the server, and work out the path mappings for you. This gives the container the Docker socket, which is full control of Docker on that machine, so when setup is done go back to `docker compose --profile app up -d`, or point `MUSE_DOCKER_HOST` at a read-only `docker-socket-proxy` instead. The plain `compose.yaml` does not mount it.
>
> **One mount for everything:** mount your media under one container path (for example `/media`). Files that are moved or imported within it are linked rather than copied, so they take no extra space.
>
> **Reverse proxy and "at home only" playback:** if you limit someone to playing at home, or cap their bitrate away from home, and Muse sits behind a reverse proxy, set `MUSE_TRUSTED_PROXIES` to the proxy's address (or a CIDR range, comma-separated) and have the proxy set `X-Forwarded-For`. Until the proxy is named there: a request that carries a forwarding header counts as away from home, and a proxy on a private address that adds no such header makes everyone look at home. Once it is named, a request from it without `X-Forwarded-For` counts as away. So name the proxy either way. The same setting decides whose address the limits on sign-in attempts count: without it every request through the proxy counts as coming from the proxy, so wrong passwords from anywhere share one count; with it the address the proxy reports is used (or Cloudflare's `CF-Connecting-IP` when `MUSE_TRUST_CLOUDFLARE=1` is also set). A forwarding header from anything that is not a named proxy is ignored.
>
> **Reverse proxy subpath support:** Muse 360 uses hash-based client routing and relative API paths, so hosting under a subpath like `/muse` works cleanly behind Caddy, Nginx, Traefik, or Cloudflare Tunnel.

### Unraid

Install **Muse360** from the official Unraid Community Applications template repository ([`adamtaylor152/unraid-templates`](https://github.com/adamtaylor152/unraid-templates)). Point `DATABASE_URL` at a PostgreSQL 17 container and map your media share (for example `/mnt/user/data`) to `/media`.

---

## Local development

**Requirements:** Node.js `>= 22.18`, `pnpm` (`11.x`), and Docker (for local PostgreSQL 17).

```bash
# Install dependencies
pnpm install

# Start PostgreSQL 17 on localhost:54329 and apply migrations
pnpm db:up
pnpm db:migrate

# Run API server + Vite web dev server in parallel
pnpm dev
```

### Useful scripts

| Command | Description |
| :--- | :--- |
| `pnpm dev` | Start `@muse/server` and `@muse/web` in watch mode |
| `pnpm build` | Build the production React 19 web bundle |
| `pnpm typecheck` | Type-check all server, package, and web TypeScript projects |
| `pnpm test` | Run unit & integration test suites across `packages/*` and `apps/*` |
| `pnpm e2e` | Run Playwright end-to-end tests (`e2e/`) |
| `pnpm verify:importers` | Verify the importers against real Sonarr, Radarr, Lidarr, Overseerr and Seerr containers (needs Docker and pulls their images) |
| `pnpm perf` / `pnpm perf:scan` | Run API latency and filesystem scanner benchmarks |

---

## Architecture

```text
.
├── apps/
│   ├── server/          # Node TypeScript API, playback and transcoding, live events, background jobs, migrations
│   └── web/             # React 19 + Vite web app: library, player, settings; installable on phones
├── packages/
│   ├── acquire/         # Optional download client integrations and their queue
│   ├── cache/           # Metadata & artwork caching layer
│   ├── importers/       # Dry-run & side-by-side sync importers (Sonarr, Radarr, Lidarr, Seerr, Tautulli)
│   ├── mediaserver/     # Native Plex (SSO/Home/Scans/Collections), Jellyfin & Emby integrations
│   ├── metadata/        # TMDB, TheTVDB, TVmaze, Wikidata, OMDb, Trakt, MusicBrainz, ListenBrainz & AcoustID
│   ├── notify/          # Household & operator notifications
│   ├── parser/          # Reads titles, years and technical facts out of file names
│   └── quality/         # Plain-language quality rules and the decisions they explain
├── docs/                # Getting started, API reference, integrations, ffmpeg and demo guides
├── e2e/                 # Playwright end-to-end test suite
├── Dockerfile           # Single-container production build
└── compose.yaml         # PostgreSQL 17 + Muse 360 Docker Compose stack
```

### Documentation

- [Getting started: playback, remote access and profiles](docs/GETTING_STARTED.md)
- [Running it day to day: health, backups, upgrades](docs/OPERATIONS.md)
- [All documentation](docs/README.md)
- [API reference](docs/API.md) and [integrations](docs/INTEGRATIONS.md)

---

## Responsible use and attributions

Muse 360 is strictly self-hosted library organization, metadata, request, and analytics software for media you legally own, record, archive from the public domain, or manage on your personal server. Muse 360 is not intended to infringe upon any copyright holders’ rights. Please use it responsibly.

Metadata and ratings integrations are supported for TMDB, IMDb, Rotten Tomatoes, Metacritic, TheTVDB, TVmaze, Wikidata, OMDb, Trakt, MusicBrainz, Cover Art Archive, and AcoustID. Muse 360 is not endorsed or certified by any third-party metadata provider or media server vendor.

## License

Muse 360 is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE) — free to use, modify, and self-host for personal and non-commercial purposes.
