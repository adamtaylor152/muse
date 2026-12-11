# Muse 360 — Reusable Product Tour Demo

A permanent, 100% copyright-safe, fully populated Muse 360 demo environment designed for recording product tour videos, taking marketing screenshots, and live demos — without touching your primary `muse` or `muse_preview` databases.

## What's Inside

- **72 Movies** (65 in Library across 4K Remux / 4K WEB-DL / 1080p / 720p / multi-copy + 6 Plex-only unmatched + 1 discover-only pending request) — **72/72 with bespoke photorealistic theatrical posters**, including every original featured on `muse360.tv` (*Solaris Drift*, *The Clockmaker's Daughter*, *Cinder Protocol*, *Verdant*, *Midnight Expressway*, *Night of the Living Dead (1968)*, *Charade (1963)*, plus *The Meridian Heist*, *Aether Station*, *Saffron Rain*, *Whiteout Protocol*, and 61 more).
- **64 TV Shows** (62 in Library + 2 discover-only pending requests) with multi-season episode rosters and upcoming air dates in the Calendar — **64/64 with bespoke photorealistic prestige series posters** (*Glass Harbor*, *Orbital Nine*, *The Last Sommelier*, *Ashes of Valoria*, *Saltwater Crown*, *Signal Nine*, *Emberfall*, *The Quiet Bureau*, and 56 more).
- **36 Fictional Artists & 119 Lossless Music Albums** (~1,126 tracks in 24-bit FLAC, 16-bit FLAC, and ALAC) — **119/119 with bespoke photorealistic audiophile album covers**, featuring all 6 `muse360.tv` albums (*Velvet Meridian — Nocturne in Violet*, *Sable & the Tide — Harbor Lights*, *Kinetic Archive — Static Horizon*, *Clara Voss Quartet — Blue Hour Sessions*, *Solstice Engine — Golden Ratio*, *Nori Takahashi — Glass Gardens*) and 113 additional photographic sleeves.
- **24 Fictional Cast & Crew** — **24/24 with bespoke photorealistic studio headshots** across every movie, TV show, and Person page.
- **6 Household Users with Photorealistic Profile Photos**:
  - `owner` (Admin, Plex Home PIN `1234`)
  - `maya`, `sam`, `jordan`, `riley` (Household request/issue accounts)
  - `noah` (Teen profile, `PG-13` cap, PIN `2222`) + `Kids` Plex Home profile (`G` cap)
- **Living Household Activity**:
  - ~1,500+ play sessions over 365 days across Movies, TV episodes, and 96 Plexamp lossless music tracks
  - **Live "Playing Now"** stream (`sam` watching *Solaris Drift* on Living Room Apple TV)
  - **Continue Watching** items (*Solaris Drift*, *The Clockmaker's Daughter*, *Glass Harbor*, *Verdant*)
  - 4 pending household requests + 14 fulfilled requests + personal star ratings
  - 4 Leaving Soon items, 4 Smart Collections, 2 subscribed Movie/TV lists, 2 subscribed Music charts, Duplicate Copies, Blocklist, active Queue downloads, and Incoming files ready for Import.
- **100% Offline & Safe on Camera**: Discover, Trending, Lists, Search (`⌘K`), Person pages, Music Discover, Artist/Album pages, and Plex stand-ins are served strictly from `scripts/tour-demo/fakes.ts` on port `4185` — zero commercial copyrighted titles can appear anywhere.

## Quick Start

### Option A: One-command script

```bash
# First run (or anytime you want a fresh reset before filming):
./scripts/tour-demo/start.sh --reseed

# Subsequent runs (keeps your existing muse_tour database state):
./scripts/tour-demo/start.sh
```

Then open **http://localhost:5177** and sign in with your `MUSE_DEV_USERNAME` / `MUSE_DEV_PASSWORD` from `.env`.

### Option B: Launch configurations (`.claude/launch.json`)

Start **`tour-fakes`** (port `4185`), **`tour-server`** (port `4115`), and **`tour-web`** (port `5177`). To reset the database at any time while `tour-fakes` is running:

```bash
node --env-file=.env scripts/tour-demo/seed.ts
```

## Ports & Isolation

| Component | Port | Data Location |
|---|---|---|
| Offline Fakes & Aggregator | `4185` | `scripts/tour-demo/assets/` + `.tour-demo/fakes.json` |
| Muse 360 API Server | `4115` | PostgreSQL DB `muse_tour` + `.tour-demo/` |
| Muse 360 Web UI | `5177` | Proxies `/api` to `http://127.0.0.1:4115` |

> Media files live in `/Users/Shared/Media` (Movies, TV, Music, downloads, incoming) so no personal path shows on camera. Override with `TOUR_MEDIA_ROOT` (set it for both `fakes.ts` and `seed.ts`). A reseed wipes that folder, and refuses to if it holds files the tour demo didn't create.
>
> The seed also fills the Downloads queue (five slow, mid-progress items plus a stalled Whiteout Protocol torrent that waits for a manual "Try another release") and four Quality Targets (4K Cinema, 1080p Travel, Anime, Lossless Music).

> Your main `muse` database and `muse_preview` database are never modified. Runtime files in `.tour-demo/` and procedurally rendered artwork in `scripts/tour-demo/assets/generated/` are gitignored and automatically rebuilt in ~5 seconds by `./scripts/tour-demo/start.sh` (or `node scripts/tour-demo/generate-art.mjs`).
