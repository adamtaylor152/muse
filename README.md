<div align="center">

<a href="https://muse360.tv">
  <img src="https://muse360.tv/assets/og-card.jpg?v=2" alt="Muse 360 — Movies, TV, and Music. One living-room home." width="100%" />
</a>

<br />
<br />

# Muse 360

**Movies, TV, and Music. One living-room home.**

*One stunning self-hosted home for your movies, TV shows, and lossless music — effortless automation, household requests, watch analytics, and Smart Collections in a single PostgreSQL app.*

<p>
  <a href="https://muse360.tv"><img src="https://img.shields.io/badge/Website-muse360.tv-64d2ff?style=flat-square&labelColor=0b0b12" alt="Website" /></a>
  <a href="https://github.com/adamtaylor152/muse/releases/latest"><img src="https://img.shields.io/github/v/release/adamtaylor152/muse?style=flat-square&labelColor=0b0b12&color=30d158" alt="Latest Release" /></a>
  <a href="https://github.com/adamtaylor152/muse/pkgs/container/muse"><img src="https://img.shields.io/badge/GHCR-ghcr.io%2Fadamtaylor152%2Fmuse-64d2ff?style=flat-square&labelColor=0b0b12&logo=docker&logoColor=white" alt="Docker Image" /></a>
  <a href="https://github.com/adamtaylor152/unraid-templates"><img src="https://img.shields.io/badge/Unraid-Community%20App-f15a2c?style=flat-square&labelColor=0b0b12&logo=unraid&logoColor=white" alt="Unraid Community App" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-bf5af2?style=flat-square&labelColor=0b0b12" alt="License: PolyForm Noncommercial 1.0.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-7d7aff?style=flat-square&labelColor=0b0b12" alt="Node.js >= 22.18" />
  <img src="https://img.shields.io/badge/React-19-64d2ff?style=flat-square&labelColor=0b0b12" alt="React 19" />
  <img src="https://img.shields.io/badge/PostgreSQL-17-bf5af2?style=flat-square&labelColor=0b0b12" alt="PostgreSQL 17" />
  <img src="https://img.shields.io/badge/Plex%20%7C%20Jellyfin%20%7C%20Emby-Native-30d158?style=flat-square&labelColor=0b0b12" alt="Plex Jellyfin Emby" />
</p>

<p>
  <a href="#visual-tour">Visual Tour</a> ·
  <a href="#music-lossless-discographies--plexamp-sync">Music</a> ·
  <a href="#metadata-identity--platform-ratings">Metadata &amp; Ratings</a> ·
  <a href="#why-households-switch">Compare</a> ·
  <a href="#quick-start-docker-compose">Quick Start</a> ·
  <a href="#local-development">Development</a> ·
  <a href="#architecture">Architecture</a>
</p>

</div>

---

## One Clean-Room Platform Instead of Seven Separate Apps

Muse 360 is built from scratch in TypeScript (**Node + React 19 + PostgreSQL 17**) to unify personal media library management, plain-language quality rules, household requests, watch analytics, Smart Collections, and automated space cleanup into **one container + PostgreSQL**.

No SQLite lock stalls. No 2,800-line regex spreadsheets. No juggling separate databases, auth portals, or YAML sync scripts.

---

## Visual Tour

### 1. Living-Room Cinema UI & Full-Parity Mobile PWA

Browse Movies, TV, and Music under one obsidian interface. Switch between poster-first living-room shelves and dense sortable tables, or hit `⌘K` to search your library, external catalogs, indexers, and settings in a single keystroke.

<table>
  <tr>
    <td width="76%" valign="top">
      <a href="https://muse360.tv/assets/screenshots/01-home-cinema.png">
        <img src="https://muse360.tv/assets/screenshots/01-home-cinema.png" alt="Muse 360 Home Cinema UI" />
      </a>
    </td>
    <td width="24%" valign="top">
      <a href="https://muse360.tv/assets/screenshots/07-mobile-pwa.png">
        <img src="https://muse360.tv/assets/screenshots/07-mobile-pwa.png" alt="Muse 360 Mobile PWA" />
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><sub><strong>Desktop Cinema UI</strong> — Full-bleed hero, continue watching, live queue progress &amp; universal <code>⌘K</code> search</sub></td>
    <td align="center"><sub><strong>Mobile PWA</strong> — Installable on iOS &amp; Android with full parity</sub></td>
  </tr>
</table>

- **Server-side everything:** PostgreSQL full-text + trigram search keeps 100,000-episode libraries fast and virtualized at 60 fps.
- **Live SSE updates:** Downloads, imports, and now-playing streams update in real time with zero manual refreshes.
- **Accessible by design:** WCAG AA contrast, keyboard navigation, undoable destructive actions, and an Okabe-Ito color-blind palette.

---

### 2. Unified Title Detail, Multi-Version & Household Rings

Everything about a movie or series lives on one page: hero artwork, aggregated ratings (**IMDb, Rotten Tomatoes, Metacritic, TMDB**), multi-version files on disk, visual season & episode monitoring, and live household watch progress rings.

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/02-title-detail.png">
    <img src="https://muse360.tv/assets/screenshots/02-title-detail.png" alt="Muse 360 Unified Title Detail Page" width="100%" />
  </a>
</p>

- **Native multi-version copies:** Assign multiple Quality Targets to a single title (e.g., *4K Dolby Vision Archive* + *1080p Travel*) without running duplicate instances.
- **Alternative episode orderings:** Switch cleanly between **Aired**, **DVD**, and **Absolute** numbering per series for anime and special broadcasts.
- **Stored parsed facts:** Quality attributes are persisted at import time, eliminating endless rename-induced upgrade loops.

---

### 3. Plain-Language Quality Targets (Zero Regex)

Describe what good looks like using **Must / Prefer / Avoid / Never** chips, per-target size budgets, trusted/blocked release groups, and release delay windows — then replay live release verdicts before you save.

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/03-quality-targets.png">
    <img src="https://muse360.tv/assets/screenshots/03-quality-targets.png" alt="Muse 360 Plain-Language Quality Targets Editor" width="100%" />
  </a>
</p>

- **Structured release parser:** Resolution, source, HDR/Dolby Vision, Atmos/TrueHD/DTS-X, codec, language, and edition parsing built in.
- **Live verdict tester:** Instantly see which candidate wins, why each alternative ranked lower, and why rejected releases were excluded.

---

### 4. Unified Downloads Queue & Auto-Recovery

Track movies, TV episodes, and hi-res music albums in one transparent queue showing why each release was selected, active delay holds, hardlink-only import status, and automatic stall detection.

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/04-downloads-queue.png">
    <img src="https://muse360.tv/assets/screenshots/04-downloads-queue.png" alt="Muse 360 Unified Downloads Queue" width="100%" />
  </a>
</p>

- **Built-in release delay holds:** Hold grabs while waiting for a preferred 4K edition and swap automatically if one arrives first.
- **Stall detection & one-click recovery:** Flags zero-peer or stalled transfers so you can blocklist and retry cleanly.
- **Hardlink-first imports:** Zero duplicated disk usage when download and library paths share a filesystem mount.

---

### 5. Built-In Household Requests, OIDC & Plex Home Guardrails

Discovery *is* the request flow — no separate request portal to maintain. Household members sign in via **OIDC** (Authentik, Authelia, Pocket ID, Keycloak), **Plex SSO**, **Jellyfin**, or local accounts and request movies, individual TV seasons, episodes, or albums right from the title page.

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/05-requests-household.png">
    <img src="https://muse360.tv/assets/screenshots/05-requests-household.png" alt="Muse 360 Household Requests and OIDC Profiles" width="100%" />
  </a>
</p>

- **Plex Home profile switching:** Kids and Teen profiles enforce G / PG / PG-13 rating caps with separate watchlists.
- **Quotas & routing rules:** Configure weekly request limits, auto-approve tiers, and automatic folder/target overrides by genre, language, or era.

---

### 6. Household Analytics, Smart Collections & Leaving Soon

Native watch analytics, seasonal collection pinning, and safe space reclamation — all without extra containers or YAML files.

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/06-stats-analytics.png">
    <img src="https://muse360.tv/assets/screenshots/06-stats-analytics.png" alt="Muse 360 Watch Analytics, Heatmaps and Leaving Soon" width="100%" />
  </a>
</p>

- **Deep playback insights:** Direct Play vs. Transcode visibility, 7×24 household viewing heatmaps, top watchers, and **Year in Rewind**.
- **Smart Collections & seasonal pinning:** Visual rule builders (e.g., *4K Dolby Vision*, *Unwatched Gems 7.5+*, *Holiday Classics*) auto-pinned directly to Plex, Jellyfin, and Emby Home screens.
- **Rescue-on-play retention (*Leaving Soon*):** Queue unwatched space for cleanup with a grace period — if anyone hits Play, the title is rescued automatically.
- **Stream guardrails:** Dry-run or enforce 4K transcode alerts, paused-stream auto-stop, and concurrent stream caps.

---

## Music: Lossless Discographies & Plexamp Sync

First-class album and artist management lives right alongside Movies & TV — no separate music container needed.

<p align="center">
  <a href="https://muse360.tv/assets/screenshots/08-music-library.png">
    <img src="https://muse360.tv/assets/screenshots/08-music-library.png" alt="Muse 360 Lossless Music Library" width="100%" />
  </a>
</p>

- **MusicBrainz & Cover Art Archive:** Follow complete artist discographies, monitor upcoming album drops, and choose preferred editions (Studio LP, 24-bit Deluxe Master, Live Sessions) with high-res square artwork.
- **AcoustID audio fingerprinting:** Uses Chromaprint (`fpcalc`) to verify raw audio waveforms before writing clean tags and organizing `/Artist/Album (Year)/` folders.
- **Lossless-first Quality Targets:** Require FLAC 24-bit/96kHz, FLAC 16-bit, or ALAC while automatically rejecting lossy transcodes.
- **Floating Mini Player & Chrome Auto Picture-in-Picture:** Automatically pops out an interactive Document Picture-in-Picture mini player when you switch away from the Muse Music tab in Chrome (with canvas Video PiP fallback and `P` shortcut), and floats an always-on-top native mini player when Muse 360 Desktop is minimized.
- **Plexamp & Jellyfin Music:** Household members can request albums next to movies, with listening plays rolled into analytics and Year in Rewind.

---

## Metadata, Identity & Platform Ratings

Rather than relying on a single brittle upstream ID, Muse 360 assigns every work a **canonical internal UUID** bridged across authoritative catalogs via **Wikidata** — with automatic ID-merge redirects and a **7-day deletion quarantine** so upstream churn never duplicates cards or deletes files.

| Domain | Providers | What Muse 360 Pulls |
| :--- | :--- | :--- |
| **Movies, TV & Episodes** | **TMDB**, **TheTVDB**, **TVmaze**, **Wikidata** | Core catalogs, posters & backdrops, regional release dates/certifications, Aired/DVD/Absolute episode orders, broadcast schedules, and cross-provider ID bridging. |
| **Actors, Crew & Artists** | **TMDB**, **MusicBrainz**, **Cover Art Archive**, **AcoustID** | Full actor/director/writer person pages (biographies, combined credits, *Known For*, and *In Your Library* badges), artist discographies, album art, and acoustic track fingerprints. |
| **Ratings & Platform Stats** | **IMDb**, **Rotten Tomatoes**, **Metacritic**, **OMDb**, **Trakt** | Unified critic & audience scores displayed on every title hero and filterable in Smart Collections, plus Trakt trending charts and curated list sync. |

---

## Why Households Switch

| Capability | Legacy Multi-App Stack | Muse 360 |
| :--- | :--- | :--- |
| **Containers & Databases** | 5–8 containers, separate SQLite DBs, repeated settings | **1 app container + PostgreSQL 17**, configured once |
| **Quality Management** | Custom format score spreadsheets + thousands of regexes + sync tools | **Plain-language Quality Targets** + live verdict replay tester |
| **Multi-Version (4K + 1080p)** | Run duplicate instances of the same app | **Native multi-target assignment** per title |
| **Household Requests & Auth** | Separate request app; limited OIDC & no music requests | **Built-in Movies/TV/Music requests** + OIDC + Plex Home caps |
| **Analytics, Collections & Cleanup** | 3 additional apps + YAML configs | **Built-in Stats, Heatmaps, Smart Collections & Leaving Soon** |
| **Metadata Churn** | Broken duplicate cards or hard-deleted episodes | **Canonical UUID identity**, 7-day quarantine & automatic redirects |
| **Safe Migration** | Manual exports & fragile scripts | **Dry-run importers + 30-minute read-only side-by-side sync** for Sonarr, Radarr, Lidarr, Seerr/Overseerr & Tautulli |

---

## Quick Start (Docker Compose)

1. **Clone and configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` to set your timezone (`TZ`), file ownership (`PUID`, `PGID`, `UMASK` — defaults `1000:1000` / `002`; Unraid typically uses `PUID=99`, `PGID=100`, `UMASK=002`), database password (`POSTGRES_PASSWORD`, before the first start), and optional metadata API keys (`TMDB_API_KEY`, `TVDB_API_KEY`, `OMDB_API_KEY`, `ACOUSTID_KEY`, `OPENSUBTITLES_API_KEY`).

2. **Start PostgreSQL 17 and Muse 360 (prebuilt multi-arch `amd64`/`arm64` image from GHCR):**
   ```bash
   docker compose --profile app up -d
   ```
   Pulls `ghcr.io/adamtaylor152/muse:latest` automatically. Set `MUSE_IMAGE_TAG=0.1.255` to pin a specific release, or append `--build` to build locally from source.

3. **Open Muse 360:**
   Visit **`http://localhost:4000`** (migrations run automatically).

> **1-Click Docker Auto-Setup:** `compose.yaml` mounts `/var/run/docker.sock:/var/run/docker.sock:ro` by default so the first-time setup wizard can auto-detect sibling Sonarr, Radarr, Lidarr, Prowlarr, Jackett, Plex, Jellyfin, Emby, qBittorrent, SABnzbd, NZBGet, and Transmission containers, extract API keys server-side, and compute exact volume/path mappings automatically. Once setup completes, Muse 360 prompts you to remove that single volume line and run `docker compose --profile app up -d` to harden your container (or point `MUSE_DOCKER_HOST` at a read-only `docker-socket-proxy`).
>
> **Tip for instant hardlinks:** Mount your media library and download paths under the same container path (e.g., `/media`) so imports complete instantaneously with zero extra disk usage.
>
> **Reverse proxy and "at home only" playback:** if you limit someone to playing at home, or cap their bitrate away from home, and Muse sits behind a reverse proxy, set `MUSE_TRUSTED_PROXIES` to the proxy's address (or a CIDR range, comma-separated) and have the proxy set `X-Forwarded-For`. Until the proxy is named there: a request that carries a forwarding header counts as away from home, and a proxy on a private address that adds no such header makes everyone look at home. Once it is named, a request from it without `X-Forwarded-For` counts as away. So name the proxy either way. The same setting decides whose address the limits on sign-in attempts count: without it every request through the proxy counts as coming from the proxy, so wrong passwords from anywhere share one count; with it the address the proxy reports is used (or Cloudflare's `CF-Connecting-IP` when `MUSE_TRUST_CLOUDFLARE=1` is also set). A forwarding header from anything that is not a named proxy is ignored.
>
> **Reverse proxy subpath support:** Muse 360 uses hash-based client routing and relative API paths, so hosting under a subpath like `/muse` works cleanly behind Caddy, Nginx, Traefik, or Cloudflare Tunnel.

### Unraid

Install **Muse360** from the official Unraid Community Applications template repository ([`adamtaylor152/unraid-templates`](https://github.com/adamtaylor152/unraid-templates)). Point `DATABASE_URL` at a PostgreSQL 17 container and map your unified media/downloads share (e.g. `/mnt/user/data`) to `/media` for instant hardlinks.

---

## Local Development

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

### Useful Scripts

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
│   ├── server/          # Node TypeScript API, SSE live events, worker scheduler, PostgreSQL 17 migrations
│   └── web/             # React 19 + Vite living-room cinema SPA & installable Mobile PWA
├── packages/
│   ├── acquire/         # Download client integrations, queue orchestration, delay holds & stall recovery
│   ├── cache/           # Metadata & artwork caching layer
│   ├── importers/       # Dry-run & side-by-side sync importers (Sonarr, Radarr, Lidarr, Seerr, Tautulli)
│   ├── mediaserver/     # Native Plex (SSO/Home/Scans/Collections), Jellyfin & Emby integrations
│   ├── metadata/        # TMDB, TheTVDB, TVmaze, Wikidata, OMDb, Trakt, MusicBrainz, ListenBrainz & AcoustID
│   ├── notify/          # Household & operator notifications
│   ├── parser/          # Structured media & audio release filename parser
│   └── quality/         # Plain-language Quality Targets & explainable verdict engine
├── docs/                # API reference, integrations, Plex setup, demo guide & conventions
├── e2e/                 # Playwright end-to-end test suite
├── Dockerfile           # Single-container production build
└── compose.yaml         # PostgreSQL 17 + Muse 360 Docker Compose stack
```

### Additional Documentation
- [API Reference](docs/API.md)
- [Integrations Guide](docs/INTEGRATIONS.md)
- [Plex Setup & SSO Guide](docs/PLEX.md)
- [Demo Walkthrough](docs/DEMO.md)
- [ffmpeg Build, Codec Licences & Hardware Transcoding](docs/FFMPEG.md)
- [Engineering Conventions](docs/CONVENTIONS.md)

---

## Responsible Use & Attributions

Muse 360 is strictly self-hosted library organization, metadata, request, and analytics software for media you legally own, record, archive from the public domain, or manage on your personal server. Muse 360 is not intended to infringe upon any copyright holders’ rights. Please use it responsibly.

Metadata and ratings integrations are supported for TMDB, IMDb, Rotten Tomatoes, Metacritic, TheTVDB, TVmaze, Wikidata, OMDb, Trakt, MusicBrainz, Cover Art Archive, and AcoustID. Muse 360 is not endorsed or certified by any third-party metadata provider or media server vendor.

## License

Muse 360 is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE) — free to use, modify, and self-host for personal and non-commercial purposes.
