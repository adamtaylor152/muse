# Muse Music — Product & Engineering Plan (First-Class Local Music Service)

> **Design note, kept for its reasoning.** This is a plan written before the work it describes; it is not a guide to Muse 360 as it is today. For that, start at [the documentation index](README.md).

_Vision: Transform Muse 360’s music stack into a first-class, Spotify-rivaling local music service and full Music Assistant replacement — starting on Web / Desktop / PWA (Phase 1) and designed cleanly for a Native iOS / Android / CarPlay / Android Auto app (Phase 2)._

---

## 1. Existing v0.2.1 Baseline

Muse 360 already ships a substantial music foundation that Phase 1 builds directly upon:

- **Library & Acquisition**: Unified Postgres model (`work`, `unit`, `file`, `external_id`, `play_history`), MusicBrainz/ListenBrainz/Cover Art Archive/Wikipedia/AcoustID/Concerts metadata, `slskd` (Soulseek) + indexers, single→album folding, Quality Targets, and bundled `ffmpeg`/`ffprobe` auto-tagging & cover art post-processing.
- **Playlists, Discovery & Scrobbling**: Shared & collaborative playlists (`music_playlist`, `music_playlist_member`, `music_playlist_track`), live household `ListeningNowStrip`, Smart Mixes, Daily Mixes, Release Radar, Music Health Audit & Duplicate Deduplicator, ListenBrainz & Last.fm two-way scrobbling.
- **OpenSubsonic Server (`/rest/*.view`)**: Already implemented for Day-1 third-party mobile apps (Symfonium, Amperfy, Arpeggi, Substreamer, CarPlay, Android Auto) — expandable with ReplayGain & adaptive transcode offset.
- **Initial Web Audio Engine**: HTTP Range streaming (`/api/music/stream/:fileId`), 5-band Web Audio EQ + loudness normalization, gapless preload & crossfade, color-adaptive player glow, resumable queue session, MediaSession API, and local `.lrc` sidecar reading/editing + LRCLIB karaoke sync.

---

## 2. Confirmed Architectural Decisions

1. **Spotify-Style 3-Column Layout (Option B Default + Standalone PWA Option A):**
   - Inside Muse 360, `/music` keeps the consistent Muse 360 top navigation bar above a full-width 3-column Studio (`Left Library Rail | Center Stage | Right Contextual Panel for Lyrics / Queue / Signal Path`) + persistent Spotify-grade bottom player bar.
   - Launching Muse Music via its standalone installable PWA manifest (`music.webmanifest`, `?standalone=1`) or toggling Studio Focus Mode automatically hides the Movies/TV top nav for a pure, distraction-free music app.
2. **Maximum Multi-Room Speaker Protocol Breadth (Replacing Music Assistant):**
   - Server-orchestrated queues & continuous `ffmpeg` audio pipelines (applying ReplayGain, Sweet Fades, and EQ centrally), with **automatic physical device merging** across protocols so duplicate speakers never clutter the UI.
   - Full protocol matrix: **Muse Connect (Web/Desktop/Mobile)**, **Google Cast**, **Sonos S1/S2 (+ native grouping)**, **AirPlay 1 & 2**, **Sendspin (Open Home Foundation / ESPHome)**, **DLNA / UPnP AVTransport**, **Snapcast**, **Squeezelite / Slimproto**, **WiiM / HEOS / BluOS / MusicCast / MPD**, **Local Server DAC (Jukebox)**, **Home Assistant `media_player` + TTS Ducking/Resume**, and **Live Internet Radio (Radio Browser)**.
3. **OpenSubsonic + Native Mobile Ready:**
   - Enhance the existing OpenSubsonic server with ReplayGain tags, transcoding profiles, and starred/likes sync, while building a clean `/api/v1/music/*` delta-sync and offline-manifest contract for Phase 2 Native Mobile.

---

## 3. Phased Delivery Roadmap

### Milestone 1: Muse Music 3-Column Studio, Liked Songs, Focus Library & Playlist Superpowers *(Shipped)*
- **Database (`0039_music_studio_core.sql`)**:
  - `music_like`: per-user Hearts + optional 1–5 star ratings for tracks, albums, artists, and playlists (works in both multi-user and auth-off setups).
  - `music_playlist` Studio fields: `pinned`, `folder_name`, `smart_rules`.
- **Backend (`apps/server/src/music-studio.ts`)**:
  - Likes CRUD & fast lookup keys (`GET/PUT /api/music/likes`, `DELETE /api/music/likes/:kind/:targetId`, `GET /api/music/likes/keys`).
  - Focus Track Browser (`GET /api/music/tracks`) with server-side search, quality (`hires`, `lossless`, `lossy`), liked, unplayed, genre, decade, sorting, and live facet counts.
  - Studio Home Summary (`GET /api/music/studio/home`) for the 6-tile Quick-Access Grid and fidelity overview.
  - Playlist upgrades: pin/folder/smart-rules (`PATCH /api/music/playlists/:id/studio`), one-click **Acquire Missing Tracks** (`POST /api/music/playlists/:id/acquire-missing`, honoring request approval policies and the configured music quality target), and Extended M3U8 export (`GET /api/music/playlists/:id/export.m3u8`).
- **Frontend (`apps/web/src/music-studio.tsx` + `music-extras.tsx` + `music.webmanifest`)**:
  - 3-column Spotify-style Muse Music Studio (Option B integrated nav + standalone PWA Option A / Studio Focus toggle).
  - Left Library Rail (navigation, pinned Liked Songs, folder-grouped/pinned playlists with hover-play, Smart/Daily Mixes, quick playlist creator).
  - Center Stage: Quick-Access Home, Focus Track Table with composable filter chips, Liked Songs view, inline Playlist Detail view (with Acquire Missing & M3U8 export), and seamless hosting of Discover, Artists, Albums, Lists, and Health.
  - Right Contextual Panel (`Lyrics | Queue | Info & Signal Path`) + upgraded Player Bar (Heart button, Quality/Signal Path trigger, Full-Screen Immersive Stage `⤢` with dynamic cover-art ambient wash and giant click-to-seek synced lyrics).

### Milestone 2: Audiophile Analysis Worker, Sweet Fades, Waveform Scrubber & Adaptive Transcoding *(Shipped)*
- **Database (`0040_audio_analysis.sql`)**: `audio_analysis` table storing EBU R128 Track & Album LUFS/Gain/True Peak/LRA, BPM, Musical Key, intro/outro Sweet Fade cue timestamps, and 200-bar `waveform_peaks`.
- **Backend (`apps/server/src/music-audio.ts`, `music-power.ts`, `opensubsonic.ts`, `worker.ts`)**:
  - Background FFmpeg `ebur128` + 4kHz mono PCM envelope analysis worker with energy-domain album loudness rollup and single-flight deduplication (`analyze-audio` scheduled job + `analyze-audio-file` on-demand job).
  - Adaptive streaming & bounded 500 MB LRU-cached transcoding (`/api/music/stream/:fileId?profile=original|high|medium|low&format=opus|aac|mp3|flac&bitrate=...&offset=...`) with full HTTP `206 Partial Content` seeking and live `-ss` offset piping.
  - OpenSubsonic integration: `replayGain` (`trackGain`, `albumGain`, `trackPeak`, `albumPeak`) + `bpm` on songs, `transcodeOffset` extension advertisement, and adaptive transcode/timeOffset streaming on `stream.view`.
  - Audio analysis APIs: `GET /api/music/tracks/:fileId/audio-meta`, `GET /api/music/audio-analysis/status`, `POST /api/music/audio-analysis/scan`.
- **Frontend (`apps/web/src/music-extras.tsx`, `music-studio.tsx`, `app.css`)**:
  - High-DPI Canvas **Waveform Scrubber** (`WaveformScrubber`) in the bottom player bar and Full-Screen Stage with hover timestamp preview, Sweet Fades cyan cue markers, and full keyboard slider accessibility.
  - Upgraded **10-Band Web Audio EQ** (`32 Hz – 16 kHz`) with smooth 5-band→10-band migration, **EBU R128 Loudness Normalization** (`Off | Auto | Track | Album` toward `-14 LUFS` + `-1 dBFS` true-peak safety limiter), and **Stream Quality** selector (`Original`, `Opus 256k/160k/96k`).
  - **Sweet Fades** transition mode reading measured outgoing `outroStartSec` & incoming `introEndSec`, upgraded live **Signal Path** telemetry in the Studio right panel, and library analysis coverage card in Music Health.

### Milestone 3: Offline PWA Audio Caching, Mobile Touch Sheet & Enhanced Lyrics *(Shipped)*
- **Database (`0041_lyrics_offset.sql`)**: `music_lyric_offset` table storing per-track lyric timing offsets (`±15,000 ms`).
- **Backend (`apps/server/src/music-audio.ts`, `music-discover.ts`, `auth.ts`)**:
  - `GET /api/music/offline/manifest` (`?kind=playlist|album|liked&profile=...`) for deterministic Cache Storage bundle pinning.
  - `POST /api/music/scrobble-play/batch` for reconnecting PWA offline play outbox flushing.
  - `PUT /api/music/lyrics/offset/:fileId` + upgraded `GET /api/music/lyrics` returning saved `offsetMs` and `hasWordSync` (ELRC detection).
- **PWA & Frontend (`apps/web/public/sw.js`, `apps/web/src/music-offline.ts`, `music-extras.tsx`, `music-studio.tsx`, `music.tsx`, `main.tsx`, `app.css`)**:
  - Auto-registered service worker with offline-first audio cache (`muse-offline-audio-v1`) and native HTTP `206 Partial Content` Range slicing so offline playback & waveform scrubbing work on desktop and mobile PWAs.
  - Ref-counted offline pinning (`↓ Offline` / `↓ Downloaded`) on Liked Songs, Playlists, and Albums + dedicated **Offline Downloads** view with storage quota, offline quality picker, and automatic offline scrobble outbox flush on reconnect.
  - Mobile-first swipeable mini-player (swipe left/right to skip, swipe up/tap to expand), swipe-down-to-dismiss **Mobile Touch Sheet** (`Playing | Lyrics | Queue | Audio`), and Mobile Bottom Tab Bar.
  - Enhanced word-by-word **ELRC** (`<mm:ss.xx>`) karaoke highlighting + persisted `±250ms` per-track lyric timing sync controls.

### Milestone 4: Muse Connect, Household Jam & Full Multi-Room Hardware Players (`packages/players`)
- **Wave 4A *(Shipped)*:**
  - Zero-dependency `@muse/players` package (`packages/players`) with `PlayerProvider` contract, pure-Node SSDP + mDNS discovery, **Automatic Physical Device Merging** (deduplicating multi-protocol speakers by MAC/IP with protocol priority & user overrides), **Muse Connect** (Web/Desktop/Mobile session handoff & remote control over SSE), **Sonos S1/S2** (+ native `ZoneGroupTopology` room grouping/ungrouping), **Google Cast (CastV2)**, **DLNA/UPnP AVTransport**, and **Local Server DAC / Jukebox** (`ffplay`).
  - Database `0042_music_connect_players.sql` (`music_player_config`, `music_jam_session`), cookie-free capability-token LAN hardware audio stream endpoint (`/api/music/players/stream/:token`), **Muse Jam** collaborative live queues, and Spotify-style **Devices & Jam** drawer in the player bar & Mobile Touch Sheet.
- **Wave 4B *(Shipped)*:**
  - Shared SSRF-safe network layer (`packages/players/src/net.ts`) enforcing loopback/metadata/redirect destination protection across all HTTP, WebSocket, TLS, and TCP providers.
  - Nine new pure-Node hardware providers registered in `@muse/players` and wired into `musicConnectRoutes` & the Devices drawer: **AirPlay 1 & 2** (`_airplay._tcp` + `_raop._tcp`), **Sendspin** (Open Home / ESPHome RFC 6455 WebSocket + synchronized grouping), **Snapcast** (TCP JSON-RPC 2.0 + `Group.SetClients` + optional `ffmpeg` PCM feeder), **Squeezelite / Slimproto** (binary `strm`/`audg` encoders + UDP 3483 discovery + Lyrion/LMS JSON-RPC & `sync` grouping), **WiiM / LinkPlay** (HTTP API + multi-room grouping), **Denon / Marantz HEOS** (TCP port 1255 CLI + native grouping), **BluOS / Bluesound / NAD** (HTTP port 11000 + `AddSlave`/`RemoveSlave` grouping), **Yamaha MusicCast** (YXC HTTP + AVTransport), and **MPD** (TCP port 6600 text protocol).
  - Generalized multi-protocol grouping UI and 12-protocol static cross-VLAN speaker setup in `PlayerConnectDrawer`.
- **Wave 4C *(Shipped)*:**
  - **Home Assistant `media_player` Bridge** (`packages/players/src/providers/homeassistant.ts`, `GET/PUT /api/music/players/homeassistant`, `POST /api/music/players/homeassistant/test`): discovers `media_player.*` entities via encrypted Long-Lived Access Token, supports playback/volume/mute/seek/grouping and native HA `announce: true` + `tts.speak`.
  - **TTS / Audio Announcement Ducking & Auto-Resume** (`PlayerManager.announce`, `POST /api/music/players/:id/announce`, plus browser SSE ducking in `music-extras.tsx`): ducks active playback on any hardware speaker or Connect browser, plays an audio URL, OS TTS speech, HA TTS, or built-in two-tone WAV chime, then restores volume and resumes interrupted tracks automatically.
  - **Live Internet Radio** (`0043_music_radio.sql`, `apps/server/src/music-radio.ts`, `apps/web/src/music-radio.tsx`): Radio Browser directory search & genre tags, saved household/user stations, custom Icecast/SHOUTcast stream URLs (SSRF-validated), mixed-content-safe live proxy, and direct browser + multi-room hardware casting.

### Milestone 5: "Own Your Algorithm" — Guest DJs, Sonic Embeddings & Muse Wrapped
- Infinite Autoplay + Smart Shuffle (with optional acquirable discovery injections) + Guest DJs (DJ Stretch, DJ Deep Cuts, DJ Time Machine, DJ Twofer, DJ Contiguous).
- Optional local Sonic AI sidecar (ONNX/CLAP/Essentia or AudioMuse-AI) powering Sonic Similarity, Sonic Adventures (Track A → Track B pathing), and natural-language vibe search.
- Interactive Monthly & Annual **Muse Wrapped** story cards.

### Milestone 6: Phase 2 Native Mobile Launchpad *(Shipped)*
- **Shared Protocol (`packages/music-protocol`)**: Versioned `/api/v1/music/*` TypeScript types, Fastify/AJV JSON Schemas, canonical `musemusic://pair?...` URI parser/builder, pure-TS ISO/IEC 18004 QR Code matrix encoder, and golden JSON contract fixtures shared across Server and native mobile clients.
- **Database (`0044_mobile_launchpad.sql`)**: Revocable `mobile_device` Bearer + rotating refresh sessions, single-use `mobile_pairing_code`, and automatic Postgres `AFTER DELETE` triggers populating `music_sync_tombstone` for lossless cursor-based deletions.
- **Backend (`apps/server/src/auth.ts`, `apps/server/src/music-mobile.ts`)**: `Authorization: Bearer` mobile device authentication with SSE revocation, `/api/v1/music/mobile/discovery`, QR pairing (`/api/v1/music/mobile/pair` + `/api/v1/auth/mobile/pair/redeem`), rotating refresh with replay-theft family revocation (`/api/v1/auth/mobile/refresh`), device revocation (`/api/v1/music/mobile/devices`), paginated cursor Delta Sync (`/api/v1/music/sync`), deduplicated Batch Offline Manifests (`/api/v1/music/offline/manifest/batch`), and Apple CarPlay / Android Auto browse tree + voice search (`/api/v1/music/automotive/*`).
- **Web Pairing UI (`apps/web/src/music-mobile-pair.tsx`)**: Scannable QR pairing card with live expiry countdown, copyable code/URI, and Connected Mobile Devices revocation list under **Health & Mobile** in Muse Music Studio.
