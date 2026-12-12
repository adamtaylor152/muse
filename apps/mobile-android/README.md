# Muse Music — Native Android, Tablet, Android Auto & Wear OS App (`apps/mobile-android`)

Pure-native Kotlin / Jetpack Compose / AndroidX Media3 audiophile client for Muse 360 (`com.muse360.music`, Wear OS `com.muse360.music.wear`, URL scheme `musemusic://`).

## Architecture
- **`:core:model`**: Pure Kotlin Protocol v1 `kotlinx.serialization` DTOs (contract-tested against `packages/music-protocol/fixtures/*.json`), `PairingURIParser`, word-by-word eLRC `LyricsParser`, 10-band EQ presets, EBU R128 loudness math, Sweet Fades math, and queue controller.
- **`:core:network`**: OkHttp `MuseApiClient` with single-flight rotating refresh tokens, dual LAN/WAN `ServerRouter`, and real-time `MuseEventStream` SSE client.
- **`:core:database`**: Pure Android `SQLiteOpenHelper` + FTS4 local library replica (`SQLiteLibraryStore`), paginated `DeltaSyncEngine`, idempotent offline scrobble outbox, and storage-quota `OfflineDownloadManager`.
- **`:core:audio`**: AndroidX Media3 `ExoPlayer` + `OkHttpDataSource` player (`MuseAudioPlayer`), hardware 10-band `Equalizer`, EBU R128 loudness normalization, Sweet Fades crossfade transitions, Sleep Timer, Live Signal Path telemetry, and TTS/Chime audio ducking.
- **`:app`**: Jetpack Compose Material 3 dark-first app with Android Keystore AES-256-GCM `AndroidSessionStore`, `NsdManager` `_muse._tcp.` LAN discovery, adaptive 3-column `TabletStudioLayout` (`>= 840dp`), Canvas `WaveformScrubber`, eLRC karaoke lyrics, Multi-Room Speaker Picker & Muse Jam (`DevicesAndJamDialog`), Android Auto `MuseMediaLibraryService`, Home Screen `MuseWidgetProvider`, and WorkManager `MuseSyncWorker`.
- **`:wear`**: Standalone Wear OS companion (`com.muse360.music.wear`) with Android Keystore AES-256-GCM `WearSessionStore`, OLED dark remote transport, volume controls, Multi-Room Speaker switcher, and 1-tap Chime announcement.

## Local Commands

```bash
cd apps/mobile-android

# 1. Run Kotlin unit, SQLite/offline & golden JSON protocol contract tests
./gradlew :core:model:test :core:network:test :core:database:testDebugUnitTest

# 2. Assemble Phone/Tablet/Auto & Wear OS Debug APKs
./gradlew :app:assembleDebug :wear:assembleDebug
```

See [docs/MOBILE_RELEASE.md](../../docs/MOBILE_RELEASE.md) for release signing, Google Play / Android Auto / Wear OS submission, and GitHub Releases APK distribution.
