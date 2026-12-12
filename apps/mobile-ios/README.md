# Muse Music — Native iOS & iPadOS App (`apps/mobile-ios`)

Pure-native Swift 6 / SwiftUI audiophile client for Muse 360 (`com.muse360.music`, URL scheme `musemusic://`).

## Architecture
- **`Sources/MuseCore`**: Protocol v1 `Codable` DTOs (contract-tested against `packages/music-protocol/fixtures/*.json`), `PairingURIParser`, Keychain credential storage, dual LAN/WAN `ServerRouter` + Bonjour `_muse._tcp` scanner, `MuseAPIClient` with single-flight rotating refresh tokens, and ELRC word-by-word `LyricsParser`.
- **`Sources/MuseSync`**: Pure-SQLite3 + FTS5 local library replica (`SQLiteLibraryStore`) and paginated `DeltaSyncEngine` + idempotent offline scrobble outbox.
- **`Sources/MuseAudio`**: Audiophile `AVFoundation` + `AVAudioUnitEQ` player (`MuseAudioPlayer`), 10-band ISO graphic EQ, EBU R128 loudness normalization (`-14 LUFS` + `-1 dBFS` true-peak safety headroom), Plexamp-style `SweetFadesEngine` dual-deck equal-power crossfades, Lock Screen / Control Center integration, AirPlay 2 route detection, and Live Signal Path telemetry.
- **`MuseApp`**: Native SwiftUI iPhone/iPad app (QR camera scanner + Bonjour onboarding, 5-tab navigation, swipeable Mini-Player, full-screen Now Playing with Canvas Waveform Scrubber, ELRC karaoke lyrics, 10-band EQ, and Live Internet Radio).

## Local Commands

```bash
cd apps/mobile-ios

# 1. Run all Swift 6 unit & golden JSON contract tests (~3 seconds)
swift test

# 2. Generate the Xcode project and compile for iOS Simulator
xcodegen generate
xcodebuild -project MuseMusic.xcodeproj -scheme MuseMusic \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```
