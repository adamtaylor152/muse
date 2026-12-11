# Muse 360 Desktop (macOS, Windows & Linux)

Muse 360 Desktop packages the full Muse 360 experience into a 1-click native desktop application with zero Docker or manual PostgreSQL setup required.

## What's Inside

- **Electron desktop window + menu bar / system tray daemon:** Closing the main window frees renderer RAM while keeping scheduled RSS syncs, download imports, Plex activity tracking, and optional Mobile PWA LAN access running in the background.
- **Zero-config managed PostgreSQL 17:** Automatically initializes and supervises a local PostgreSQL 17 cluster (`pg_trgm`, `pg_dump`, `pg_restore`, 36 SQL migrations) on localhost with clean shutdown on quit. Set `externalDatabaseUrl` in `desktop.json` (or `DATABASE_URL`) to connect to an external Postgres instance instead.
- **Bundled standalone toolchain:** Node.js 24 LTS, PostgreSQL 17, LGPL `ffmpeg` & `ffprobe`, Chromaprint `fpcalc`, and `7zz`/`7z` console extractor.
- **Native OS conveniences:** OS-native folder picker (`Choose folder…` in Settings → Library folders and Library Import), "Show folder" in Finder/Explorer/Files, system-browser OAuth for Plex/OIDC/Trakt, launch-at-login toggle, and GitHub Releases auto-updates.

## OS Data Locations

| Platform | Config & Secret Key | Embedded PostgreSQL (`pgdata`) | Image Cache | Logs |
| :--- | :--- | :--- | :--- | :--- |
| **macOS** | `~/Library/Application Support/Muse 360` | `~/Library/Application Support/Muse 360/pgdata` | `~/Library/Caches/Muse 360` | `~/Library/Logs/Muse 360` |
| **Windows** | `%APPDATA%\Muse360` | `%LOCALAPPDATA%\Muse360\pgdata` | `%LOCALAPPDATA%\Muse360\cache` | `%LOCALAPPDATA%\Muse360\logs` |
| **Linux** | `~/.config/muse` | `~/.local/share/muse/pgdata` | `~/.cache/muse` | `~/.local/state/muse/logs` |

## Local Development

```bash
# 1. Build the React web SPA and bundled server
pnpm build
pnpm build:server

# 2. Stage native sidecar binaries into apps/desktop/resources/
#    Fast local mode (uses locally installed Node, Postgres 17, ffmpeg, fpcalc, 7zz):
node scripts/fetch-bins.ts --from-system
#    Or fetch official release archives for the current platform:
pnpm desktop:bins

# 3. Install Electron dependencies & run the desktop app
pnpm --dir apps/desktop install
pnpm --dir apps/desktop dev
```

### Building Native Installers

Stage sidecar binaries separately for **each** target architecture before running `electron-builder` so every installer bundles matching CPU-architecture binaries (Node 24, PostgreSQL 17, `ffmpeg`, `fpcalc`, `7z`):

```bash
pnpm desktop:build

# macOS (Apple Silicon, then Intel)
node scripts/fetch-bins.ts --target darwin-arm64 && pnpm --dir apps/desktop dist:mac:arm64
node scripts/fetch-bins.ts --target darwin-x64   && pnpm --dir apps/desktop dist:mac:x64

# Windows (x64)
node scripts/fetch-bins.ts --target win32-x64    && pnpm --dir apps/desktop dist:win:x64

# Linux (x64, then arm64)
node scripts/fetch-bins.ts --target linux-x64    && pnpm --dir apps/desktop dist:linux:x64
node scripts/fetch-bins.ts --target linux-arm64  && pnpm --dir apps/desktop dist:linux:arm64
```

## Release Signing & Auto-Updates

Tagging a release (`vX.Y.Z`) triggers `.github/workflows/desktop.yml`, which builds installers across macOS, Windows, and Linux, runs the automated `--smoke-test` (embedded Postgres 17 init → SQL migrations → `/api/health` → verified clean server and PostgreSQL fast shutdown, failing if shutdown is forced or errors), and publishes artifacts to GitHub Releases.

Optional signing repository secrets:
- **macOS:** `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`
- **Windows:** `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`
