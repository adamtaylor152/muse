# Muse Music — Native Mobile Release & Distribution Guide

Muse Music ships pure-native **Apple** (`apps/mobile-ios`) and **Android** (`apps/mobile-android`) clients backed by the versioned mobile protocol (`packages/music-protocol`, `protocolVersion: 1`) and the Muse 360 server.

---

## 1. Application Identifiers & Deep Links

| Platform / Target | Bundle / Application ID | Min OS | Purpose |
| :--- | :--- | :--- | :--- |
| **iOS & iPadOS App** (`MuseMusic`) | `com.muse360.music` | iOS / iPadOS 17.0 | Main audiophile player, offline downloads, CarPlay, Muse Connect |
| **iOS Widgets & Live Activities** (`MuseWidgets`) | `com.muse360.music.widgets` | iOS 17.0 | Home/Lock Screen WidgetKit + Dynamic Island Live Activity |
| **Apple Watch App** (`MuseWatch`) | `com.muse360.music.watchkitapp` | watchOS 10.0 | Standalone watch remote & multi-room speaker controller |
| **Android Phone, Tablet & Auto** (`:app`) | `com.muse360.music` | Android 8.0 (API 26) | Jetpack Compose / Media3 player, Tablet 3-col studio, Android Auto, Widget |
| **Wear OS Companion** (`:wear`) | `com.muse360.music.wear` | Wear OS 3.0 (API 30) | Standalone watch remote & multi-room speaker controller |
| **Pairing Deep Link** | `musemusic://pair?...` | All | QR code & one-tap LAN/WAN server onboarding |
| **App Group (Apple)** | `group.com.muse360.music` | iOS 17.0 | Shared Now Playing snapshot between `MuseMusic` and `MuseWidgets` |

---

## 2. Apple Release Guide (iOS, iPadOS, CarPlay, Widgets & watchOS)

### Prerequisites
- macOS with Xcode 16+ (Swift 6) and [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`)
- Paid Apple Developer Program membership (`DEVELOPMENT_TEAM` ID)

### Step 1: Configure Signing & Entitlements
1. In `apps/mobile-ios/project.yml`, set `settings.base.DEVELOPMENT_TEAM` to your 10-character Apple Team ID (or pass `DEVELOPMENT_TEAM=<TEAM_ID>` on the `xcodebuild` command line).
2. In the Apple Developer Portal (**Certificates, Identifiers & Profiles**):
   - Register App IDs: `com.muse360.music`, `com.muse360.music.widgets`, and `com.muse360.music.watchkitapp`.
   - Register App Group `group.com.muse360.music` and enable it on both `com.muse360.music` and `com.muse360.music.widgets`.
   - Add an entitlements file (`MuseApp/MuseMusic.entitlements` and `MuseWidgets/MuseWidgets.entitlements`) declaring `com.apple.security.application-groups` with `group.com.muse360.music`.
3. **CarPlay Audio Entitlement:**
   - Request the **CarPlay Audio App** entitlement (`com.apple.developer.carplay-audio`) via Apple's [CarPlay Entitlement Request Form](https://developer.apple.com/contact/carplay/).
   - Once approved, enable the capability on `com.muse360.music`, add `<key>com.apple.developer.carplay-audio</key><true/>` to `MuseMusic.entitlements`, and verify `CarPlaySceneDelegate` in Xcode's CarPlay Simulator (`I/O → External Displays → CarPlay`).

### Step 2: Generate, Test & Archive
```bash
cd apps/mobile-ios

# Run Swift 6 unit & golden protocol contract tests
swift test

# Regenerate MuseMusic.xcodeproj from project.yml
xcodegen generate

# Build iOS & watchOS schemes
xcodebuild -project MuseMusic.xcodeproj -scheme MuseMusic \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build
xcodebuild -project MuseMusic.xcodeproj -scheme MuseWatch \
  -destination 'generic/platform=watchOS Simulator' CODE_SIGNING_ALLOWED=NO build

# Archive for TestFlight / App Store Connect
xcodebuild -project MuseMusic.xcodeproj -scheme MuseMusic \
  -configuration Release -destination 'generic/platform=iOS' \
  -archivePath build/MuseMusic.xcarchive \
  DEVELOPMENT_TEAM=<YOUR_TEAM_ID> archive
```

### Step 3: App Store / TestFlight Review Notes
- Include a test Muse 360 server URL and demo account credentials in **App Review Information → Sign-In Information**, noting that Muse Music is a bring-your-own-server client (similar to Plexamp / Jellyfin).
- Confirm `NSCameraUsageDescription` (QR pairing), `NSLocalNetworkUsageDescription` (Bonjour `_muse._tcp.` server & multi-room discovery), and `UIBackgroundModes: audio` are clearly described in App Privacy & Review Notes.
- Verify **CarPlay** obeys Apple's 4-tab `CPTabBarTemplate` hierarchy (`Home`, `Playlists`, `Live Radio`, `Offline`) and plays cleanly with screen locked.

---

## 3. Android Release Guide (Phone, Tablet, Android Auto & Wear OS)

### Prerequisites
- JDK 21+ (or OpenJDK 25) and Android SDK (`compileSdk 37`, Build Tools `35.0.0+`)

### Step 1: Generate a Release Signing Keystore
```bash
keytool -genkeypair -v \
  -keystore muse-release.jks \
  -keyalg RSA -keysize 2048 -validity 10000 \
  -alias muse-music
```
Never commit `muse-release.jks` or passwords to Git. Pass signing credentials via environment variables or a gitignored `apps/mobile-android/keystore.properties` file when configuring `signingConfigs.release` in `app/build.gradle.kts` and `wear/build.gradle.kts`.

### Step 2: Run Tests & Build APKs / App Bundles (AAB)
```bash
cd apps/mobile-android

# Run Kotlin unit, SQLite/offline, and golden protocol contract tests
./gradlew :core:model:test :core:network:test :core:database:testDebugUnitTest

# Debug APKs (phone/tablet/Auto + Wear OS)
./gradlew :app:assembleDebug :wear:assembleDebug

# Release App Bundles for Google Play Console
./gradlew :app:bundleRelease :wear:bundleRelease

# Direct-install Release APKs for GitHub Releases / self-hosters (Obtanium / sideload)
./gradlew :app:assembleRelease :wear:assembleRelease
```

Artifacts are written to:
- `apps/mobile-android/app/build/outputs/apk/release/` (or `bundle/release/`)
- `apps/mobile-android/wear/build/outputs/apk/release/` (or `bundle/release/`)

### Step 3: Self-Hoster APK Distribution (GitHub Releases)
- Attach signed `muse-music-android-vX.Y.Z.apk` and `muse-watch-wearos-vX.Y.Z.apk` plus SHA-256 checksums to GitHub Releases so self-hosted users can install directly or track updates via Obtainium.

### Step 4: Google Play Console & Android Auto / Wear OS Review
- **Android Auto:**
  1. Validate `MuseMediaLibraryService` using Google's **Desktop Head Unit (DHU)** emulator (`desktop-head-unit`).
  2. Verify all 4 browse tabs (`Home`, `Playlists`, `Live Radio`, `Offline`), lock-screen controls, and Google Assistant voice search (`onSearch` / `onGetSearchResult`) work without blocking the main thread.
  3. Enable the **Android Auto** release track in Google Play Console (**Release → Setup → Advanced settings → Release types**).
- **Wear OS:**
  1. Upload `:wear:bundleRelease` (`com.muse360.music.wear`) under the **Wear OS only** release track in Google Play Console.
  2. Confirm `com.google.android.wearable.standalone = true` and verify round + square watch layouts on Wear OS 4/5 emulators.

---

## 4. End-to-End Pre-Release Verification Checklist

Run through these checks against a live Muse 360 server before publishing a release:

1. **Protocol Contract Parity:**
   - `pnpm typecheck && pnpm build`
   - `cd apps/mobile-ios && swift test` (validates all 5 golden JSON fixtures in `packages/music-protocol/fixtures/`)
   - `cd apps/mobile-android && ./gradlew :core:model:test :core:network:test :core:database:testDebugUnitTest`
2. **Zero-Friction Onboarding:**
   - Scan QR code from Muse Web (`Music Studio → Mobile Apps → Pair New Device`) on iOS and Android; verify deep link `musemusic://pair?...` redeems and stores rotating tokens in Keychain / Android Keystore.
   - Verify LAN auto-discovery (`_muse._tcp.`) populates server address automatically.
3. **Dual-URL LAN ↔ WAN Failover:**
   - Start playback on Wi-Fi (`LAN` badge in header & Signal Path), switch to cellular (`WAN` badge + adaptive Opus/AAC transcode profile), then return to Wi-Fi and confirm lossless resume.
4. **Offline Mode & Scrobble Reconciliation:**
   - Pin an album or Liked Songs for offline use; toggle Airplane Mode; confirm local FLAC/Opus playback, cached synced eLRC lyrics, and instant SQLite FTS search.
   - Reconnect to network and verify offline plays flush cleanly via `/api/music/scrobble-play/batch` with zero duplicate scrobbles.
5. **Multi-Room Connect, Jam & TTS Announcements:**
   - Verify iOS and Android appear in Muse Connect, cast playback to a Sonos / Cast / AirPlay / Home Assistant / Web speaker, join a 6-char Muse Jam room, and trigger a chime / TTS announcement verifying smooth music ducking and resume.
6. **Automotive, Widgets & Watches:**
   - Verify CarPlay (`CPTabBarTemplate`) and Android Auto (`MuseMediaLibraryService`) browse trees + playback.
   - Verify iOS WidgetKit + Dynamic Island Live Activity and Android Home Screen Widget transport buttons.
   - Verify `MuseWatch` (watchOS) and `:wear` (Wear OS) remote play/pause, volume, speaker switching, and 1-tap Chime.
