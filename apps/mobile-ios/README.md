# Muse Music — Native iOS & iPadOS App (`apps/mobile-ios`)

Pure-native Swift 6 / SwiftUI audiophile client for Muse 360 (`com.muse360.music`, URL scheme `musemusic://`).

## Architecture
- **`Sources/MuseCore`**: Protocol v1 `Codable` DTOs (contract-tested against `packages/music-protocol/fixtures/*.json`), `PairingURIParser`, Keychain credential storage, dual LAN/WAN `ServerRouter` + Bonjour `_muse._tcp` scanner, `MuseAPIClient` with single-flight rotating refresh tokens, and ELRC word-by-word `LyricsParser`.
- **`Sources/MuseSync`**: Pure-SQLite3 + FTS5 local library replica (`SQLiteLibraryStore`) and paginated `DeltaSyncEngine` + idempotent offline scrobble outbox.
- **`Sources/MuseAudio`**: Audiophile `AVFoundation` + `AVAudioUnitEQ` player (`MuseAudioPlayer`), 10-band ISO graphic EQ, EBU R128 loudness normalization (`-14 LUFS` + `-1 dBFS` true-peak safety headroom), Plexamp-style `SweetFadesEngine` dual-deck equal-power crossfades, Lock Screen / Control Center integration, AirPlay 2 route detection, and Live Signal Path telemetry.
- **`MuseApp`**: Native SwiftUI iPhone/iPad app (QR camera scanner + Bonjour onboarding, 5-tab navigation, adaptive 3-column iPadOS Studio, swipeable Mini-Player, full-screen Now Playing with Canvas Waveform Scrubber, eLRC karaoke lyrics, 10-band EQ, Live Internet Radio, Offline Downloads, Muse Connect / Multi-Room / Muse Jam, CarPlay `CarPlaySceneDelegate`, and Siri `AppIntents`).
- **`MuseWidgets`**: WidgetKit Home/Lock Screen widgets and Dynamic Island Live Activities sharing state via App Group `group.com.muse360.music`.
- **`MuseWatch`**: Standalone watchOS 10+ companion (`com.muse360.music.watchkitapp`) for wrist transport, volume, multi-room speaker switching, and 1-tap Chime announcements.

## Local Commands

```bash
cd apps/mobile-ios

# 1. Run all Swift 6 unit & golden JSON contract tests (~3 seconds)
swift test

# 2. Generate the Xcode project and compile for iOS & watchOS Simulators
xcodegen generate
xcodebuild -project MuseMusic.xcodeproj -scheme MuseMusic \
  -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
xcodebuild -project MuseMusic.xcodeproj -scheme MuseWatch \
  -destination 'generic/platform=watchOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

See [docs/MOBILE_RELEASE.md](../../docs/MOBILE_RELEASE.md) for signing, App Groups, CarPlay Audio entitlement setup, and TestFlight / App Store submission.
