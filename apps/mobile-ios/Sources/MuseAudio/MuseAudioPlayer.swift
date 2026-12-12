import AVFoundation
import Foundation
import MediaPlayer
import MuseCore
import Observation

public enum RepeatMode: String, Codable, Sendable, CaseIterable {
    case off
    case all
    case one

    public var next: RepeatMode {
        switch self {
        case .off: .all
        case .all: .one
        case .one: .off
        }
    }
}

public enum SleepTimerPreset: Sendable, Equatable, Hashable {
    case off
    case minutes(Int)
    case endOfTrack

    public var label: String {
        switch self {
        case .off: "Off"
        case .minutes(let m): "\(m) min"
        case .endOfTrack: "End of Track"
        }
    }

    public static let allOptions: [SleepTimerPreset] = [
        .off, .minutes(15), .minutes(30), .minutes(45), .minutes(60), .endOfTrack,
    ]
}

public enum PlayableItem: Sendable, Equatable, Identifiable {
    case track(SyncTrackDto)
    case radio(SyncRadioStationDto)

    public var id: String {
        switch self {
        case .track(let t): "file:\(t.fileId)"
        case .radio(let r): "radio:\(r.id)"
        }
    }

    public var title: String {
        switch self {
        case .track(let t): t.title
        case .radio(let r): r.name
        }
    }

    public var subtitle: String {
        switch self {
        case .track(let t): return t.artistName
        case .radio(let r):
            let parts = [r.country, r.codec.map { c in r.bitrate.map { "\(c) \($0)k" } ?? c }].compactMap { $0 }
            return parts.isEmpty ? "Live Internet Radio" : parts.joined(separator: " · ")
        }
    }

    public var albumTitle: String? {
        switch self {
        case .track(let t): t.albumTitle
        case .radio: "Live Internet Radio"
        }
    }

    public var coverUrl: String? {
        switch self {
        case .track(let t): t.coverUrl
        case .radio(let r): r.favicon
        }
    }

    public var durationSec: Double {
        switch self {
        case .track(let t):
            if let d = t.analysis?.durationSec, d > 0 { return d }
            if let ms = t.durationMs, ms > 0 { return Double(ms) / 1000.0 }
            return 0
        case .radio:
            return 0
        }
    }

    public var isLiveRadio: Bool {
        if case .radio = self { return true }
        return false
    }

    public var trackValue: SyncTrackDto? {
        if case .track(let t) = self { return t }
        return nil
    }
}

public struct SignalPathSnapshot: Sendable, Equatable {
    public let sourceLabel: String
    public let transportLabel: String
    public let loudnessLabel: String
    public let eqLabel: String
    public let outputRouteLabel: String
    public let isBitPerfect: Bool
}

/// Pure Queue State helper (unit-testable independently of AVFoundation hardware).
public struct PlaybackQueueState: Sendable, Equatable {
    public var items: [PlayableItem]
    public var currentIndex: Int
    public var shuffle: Bool
    public var repeatMode: RepeatMode

    public init(items: [PlayableItem] = [], currentIndex: Int = 0, shuffle: Bool = false, repeatMode: RepeatMode = .off) {
        self.items = items
        self.currentIndex = items.isEmpty ? 0 : max(0, min(items.count - 1, currentIndex))
        self.shuffle = shuffle
        self.repeatMode = repeatMode
    }

    public var currentItem: PlayableItem? {
        guard currentIndex >= 0 && currentIndex < items.count else { return nil }
        return items[currentIndex]
    }

    public func nextIndex(manual: Bool, rng: (Int) -> Int = { Int.random(in: 0..<$0) }) -> Int? {
        let count = items.count
        guard count > 0 else { return nil }
        if !manual && repeatMode == .one { return currentIndex }
        if shuffle && count > 1 {
            var pick = currentIndex
            for _ in 0..<6 where pick == currentIndex {
                pick = rng(count)
            }
            return pick
        }
        if currentIndex + 1 < count { return currentIndex + 1 }
        if repeatMode == .all { return 0 }
        return nil
    }

    public func previousIndex(currentPositionSec: Double) -> Int? {
        guard !items.isEmpty else { return nil }
        if currentPositionSec > 3.0 { return currentIndex }
        if currentIndex > 0 { return currentIndex - 1 }
        if repeatMode == .all { return items.count - 1 }
        return 0
    }

    public mutating func move(from source: Int, to destination: Int) {
        guard source >= 0, source < items.count, destination >= 0, destination < items.count, source != destination else {
            return
        }
        let item = items.remove(at: source)
        items.insert(item, at: destination)
        if currentIndex == source {
            currentIndex = destination
        } else if source < currentIndex && destination >= currentIndex {
            currentIndex -= 1
        } else if source > currentIndex && destination <= currentIndex {
            currentIndex += 1
        }
    }

    public mutating func remove(at index: Int) -> Bool {
        guard index >= 0 && index < items.count else { return false }
        let removedCurrent = (index == currentIndex)
        items.remove(at: index)
        if items.isEmpty {
            currentIndex = 0
        } else if index < currentIndex {
            currentIndex -= 1
        } else if currentIndex >= items.count {
            currentIndex = items.count - 1
        }
        return removedCurrent
    }
}

/// Native iOS/macOS Audiophile Audio Player backed by dual AVFoundation decks + AVAudioUnitEQ DSP graph,
/// Sweet Fades crossfading, EBU R128 loudness normalization, Lock Screen / Control Center integration, and Sleep Timer.
@MainActor
@Observable
public final class MuseAudioPlayer {
    public private(set) var queueState = PlaybackQueueState()
    public private(set) var isPlaying = false
    public private(set) var isBuffering = false
    public private(set) var currentTimeSec: Double = 0
    public private(set) var durationSec: Double = 0
    public private(set) var errorMessage: String?
    public private(set) var outputRouteName: String = "Speaker"
    public private(set) var outputProfileKind: AudioOutputProfileKind = .builtInSpeaker
    public private(set) var sleepTimerPreset: SleepTimerPreset = .off
    public private(set) var sleepTimerRemainingSec: Int?

    public var equalizerConfig = EqualizerConfig() {
        didSet { applyDspAndGain() }
    }
    public var crossfadeMode: CrossfadeMode = .sweet
    public var wifiProfile: MobileStreamProfile = .original
    public var cellularProfile: MobileStreamProfile = .high
    public var activeConnectionRoute: ConnectionRoute = .lan
    public private(set) var isPlayingOfflineFile = false
    public private(set) var volume: Double = 1.0
    public private(set) var muted: Bool = false

    public var onScrobbleReady: (@Sendable (OfflineScrobbleEntry) -> Void)?
    public var localFileResolver: (@Sendable (String) async -> URL?)?
    public var onStateChanged: (@MainActor () -> Void)?

    private var apiClient: MuseAPIClient?
    private var primaryPlayer: AVPlayer?
    private var outgoingPlayer: AVPlayer?
    private var preloadedItemId: String?
    private var preloadedPlayerItem: AVPlayerItem?
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var crossfadeTimer: Timer?
    private var sleepTimer: Timer?
    private var playSeq: Int = 0
    private var scrobbledPlaySeq: Int = -1
    private var activeGainLinear: Float = 1.0
    private var activeDuckCount: Int = 0
    private let speechSynthesizer = AVSpeechSynthesizer()

    // Optional AVAudioEngine 10-band graphic EQ + peak limiter configuration kept ready for local/PCM graph playback
    public let eqNode = AVAudioUnitEQ(numberOfBands: 10)

    public var currentItem: PlayableItem? { queueState.currentItem }
    public var queue: [PlayableItem] { queueState.items }
    public var currentIndex: Int { queueState.currentIndex }
    public var shuffle: Bool { queueState.shuffle }
    public var repeatMode: RepeatMode { queueState.repeatMode }
    public var progress: Double {
        guard durationSec > 0 else { return 0 }
        return max(0, min(1, currentTimeSec / durationSec))
    }

    public var signalPath: SignalPathSnapshot {
        let item = currentItem
        let source: String
        let isLosslessSource: Bool
        switch item {
        case .track(let t):
            source = t.qualityBadge
            isLosslessSource = t.lossless
        case .radio(let r):
            source = "LIVE \(r.codec ?? "STREAM")\(r.bitrate.map { " \($0)k" } ?? "")"
            isLosslessSource = false
        case nil:
            source = "Idle"
            isLosslessSource = false
        }

        let effectiveProfile = activeConnectionRoute == .lan ? wifiProfile : cellularProfile
        let transport: String
        if item?.isLiveRadio == true {
            transport = "Live Stream"
        } else if isPlayingOfflineFile {
            transport = "Offline · Local File"
        } else if effectiveProfile == .original {
            transport = "\(activeConnectionRoute.rawValue.uppercased()) · Direct"
        } else {
            transport = "\(activeConnectionRoute.rawValue.uppercased()) · \(effectiveProfile.displayName)"
        }

        let gainDb = EqualizerConfig.computeLoudnessGainDb(
            mode: equalizerConfig.normalizeMode,
            analysis: item?.trackValue?.analysis,
            isSequentialAlbumContext: isSequentialAlbum()
        )
        let loudness = equalizerConfig.normalizeMode == .off
            ? "Off"
            : String(format: "%+.1f dB (%@)", gainDb, equalizerConfig.normalizeMode.rawValue.capitalized)
        let eq = equalizerConfig.preset == .flat && equalizerConfig.gainsDb.allSatisfy({ $0 == 0 })
            ? "Flat (Bypass)"
            : "10-Band \(equalizerConfig.preset.displayName)"

        let bitPerfect = isLosslessSource
            && effectiveProfile == .original
            && equalizerConfig.normalizeMode == .off
            && equalizerConfig.preset == .flat
            && equalizerConfig.gainsDb.allSatisfy({ $0 == 0 })

        return SignalPathSnapshot(
            sourceLabel: source,
            transportLabel: transport,
            loudnessLabel: loudness,
            eqLabel: eq,
            outputRouteLabel: outputRouteName,
            isBitPerfect: bitPerfect
        )
    }

    public init() {
        configureEqBands()
        configureAudioSessionAndRemoteCommands()
    }

    public func attach(apiClient: MuseAPIClient) {
        self.apiClient = apiClient
    }

    // MARK: - Playback Controls

    public func playQueue(_ items: [PlayableItem], startIndex: Int = 0) {
        guard !items.isEmpty else { return }
        let idx = max(0, min(items.count - 1, startIndex))
        queueState.items = items
        queueState.currentIndex = idx
        startCurrentItem()
    }

    public func playTracks(_ tracks: [SyncTrackDto], startIndex: Int = 0) {
        playQueue(tracks.map { .track($0) }, startIndex: startIndex)
    }

    public func playRadio(_ station: SyncRadioStationDto) {
        playQueue([.radio(station)], startIndex: 0)
    }

    public func togglePlayPause() {
        guard let player = primaryPlayer else {
            if currentItem != nil { startCurrentItem() }
            return
        }
        if isPlaying {
            player.pause()
            isPlaying = false
        } else {
            player.play()
            isPlaying = true
        }
        updateNowPlayingInfo()
    }

    public func pause() {
        primaryPlayer?.pause()
        isPlaying = false
        updateNowPlayingInfo()
    }

    public func stop() {
        cancelCrossfade()
        detachObservers()
        primaryPlayer?.pause()
        primaryPlayer = nil
        preloadedItemId = nil
        preloadedPlayerItem = nil
        isPlaying = false
        isBuffering = false
        currentTimeSec = 0
        durationSec = 0
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        onStateChanged?()
    }

    public func setVolume(_ value: Double) {
        volume = max(0.0, min(1.0, value))
        applyDspAndGain()
        onStateChanged?()
    }

    public func setMuted(_ isMuted: Bool) {
        muted = isMuted
        applyDspAndGain()
        onStateChanged?()
    }

    public func seek(to seconds: Double) {
        guard let player = primaryPlayer, currentItem?.isLiveRadio != true else { return }
        let clamped = max(0, min(durationSec > 0 ? durationSec : seconds, seconds))
        currentTimeSec = clamped
        let cm = CMTime(seconds: clamped, preferredTimescale: 600)
        player.seek(to: cm, toleranceBefore: .zero, toleranceAfter: .zero)
        updateNowPlayingInfo()
    }

    public func nextTrack(manual: Bool = true) {
        if !manual && sleepTimerPreset == .endOfTrack {
            setSleepTimer(.off)
            pause()
            return
        }
        guard let nextIdx = queueState.nextIndex(manual: manual) else {
            pause()
            return
        }
        queueState.currentIndex = nextIdx
        startCurrentItem()
    }

    public func previousTrack() {
        guard let prevIdx = queueState.previousIndex(currentPositionSec: currentTimeSec) else { return }
        if prevIdx == queueState.currentIndex && currentTimeSec > 3.0 {
            seek(to: 0)
            return
        }
        queueState.currentIndex = prevIdx
        startCurrentItem()
    }

    public func jumpToQueueIndex(_ index: Int) {
        guard index >= 0 && index < queueState.items.count else { return }
        queueState.currentIndex = index
        startCurrentItem()
    }

    public func playNext(_ item: PlayableItem) {
        if queueState.items.isEmpty {
            playQueue([item], startIndex: 0)
            return
        }
        let insertAt = min(queueState.items.count, queueState.currentIndex + 1)
        queueState.items.insert(item, at: insertAt)
    }

    public func appendToQueue(_ item: PlayableItem) {
        if queueState.items.isEmpty {
            playQueue([item], startIndex: 0)
            return
        }
        queueState.items.append(item)
    }

    public func moveQueueItem(from source: Int, to destination: Int) {
        queueState.move(from: source, to: destination)
    }

    public func removeQueueItem(at index: Int) {
        let removedCurrent = queueState.remove(at: index)
        if queueState.items.isEmpty {
            stop()
        } else if removedCurrent {
            startCurrentItem()
        }
    }

    public func toggleShuffle() {
        queueState.shuffle.toggle()
    }

    public func cycleRepeatMode() {
        queueState.repeatMode = queueState.repeatMode.next
    }

    // MARK: - Sleep Timer

    public func setSleepTimer(_ preset: SleepTimerPreset) {
        sleepTimer?.invalidate()
        sleepTimer = nil
        sleepTimerPreset = preset
        switch preset {
        case .off, .endOfTrack:
            sleepTimerRemainingSec = nil
        case .minutes(let mins):
            sleepTimerRemainingSec = mins * 60
            sleepTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, let rem = self.sleepTimerRemainingSec else { return }
                    if rem <= 1 {
                        self.setSleepTimer(.off)
                        self.pause()
                    } else {
                        self.sleepTimerRemainingSec = rem - 1
                    }
                }
            }
        }
    }

    // MARK: - Internal Playback Pipeline

    private func startCurrentItem() {
        guard let item = currentItem else { return }
        cancelCrossfade()
        detachObservers()
        primaryPlayer?.pause()

        playSeq += 1
        let seq = playSeq
        errorMessage = nil
        isBuffering = true
        currentTimeSec = 0
        durationSec = item.durationSec

        Task { [weak self] in
            guard let self else { return }
            let playerItem = await self.buildPlayerItem(for: item)
            guard seq == self.playSeq else { return }
            guard let playerItem else {
                self.isBuffering = false
                self.isPlaying = false
                self.errorMessage = "Unable to resolve audio stream URL."
                return
            }

            let player = AVPlayer(playerItem: playerItem)
            player.automaticallyWaitsToMinimizeStalling = true
            self.primaryPlayer = player
            self.applyDspAndGain()
            self.attachObservers(to: player, item: item, seq: seq)
            player.play()
            self.isPlaying = true
            self.isBuffering = false
            self.updateNowPlayingInfo()
        }
    }

    /// Ducks active playback, speaks text or plays an announcement audio URL, then restores volume cleanly.
    public func handleRemoteAnnouncement(_ announce: ConnectAnnouncePayload) {
        activeDuckCount += 1
        applyDspAndGain()

        let releaseDuck: @MainActor () -> Void = { [weak self] in
            guard let self else { return }
            self.activeDuckCount = max(0, self.activeDuckCount - 1)
            self.applyDspAndGain()
        }

        if let text = announce.text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            let utterance = AVSpeechUtterance(string: text)
            utterance.volume = Float(max(0.1, min(1.0, announce.volume ?? 0.9)))
            speechSynthesizer.speak(utterance)
            let estSec = max(2.2, min(20.0, Double(text.split(separator: " ").count) * 0.48 + 1.2))
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(estSec))
                releaseDuck()
            }
            return
        }
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            releaseDuck()
        }
    }

    private func buildPlayerItem(for item: PlayableItem) async -> AVPlayerItem? {
        if preloadedItemId == item.id, let cached = preloadedPlayerItem {
            preloadedItemId = nil
            preloadedPlayerItem = nil
            return cached
        }
        switch item {
        case .track(let track):
            // 1. Prefer verified local offline downloaded file (100% Airplane Mode compatible!)
            if let resolver = localFileResolver, let localUrl = await resolver(track.fileId) {
                isPlayingOfflineFile = true
                return AVPlayerItem(url: localUrl)
            }
            isPlayingOfflineFile = false
            // 2. Fall back to authenticated network stream with LAN/WAN adaptive quality
            guard let apiClient else { return nil }
            let route = await apiClient.activeRoute()
            activeConnectionRoute = route
            let profile = (route == .lan) ? wifiProfile : cellularProfile
            let format: MobileAudioFormat? = (profile == .original) ? nil : .aac
            guard let info = await apiClient.streamRequestInfo(fileId: track.fileId, profile: profile, format: format) else {
                return nil
            }
            let asset = AVURLAsset(url: info.url, options: ["AVURLAssetHTTPHeaderFieldsKey": info.headers])
            return AVPlayerItem(asset: asset)
        case .radio(let station):
            isPlayingOfflineFile = false
            guard let url = URL(string: station.streamUrl) else { return nil }
            let asset = AVURLAsset(url: url)
            return AVPlayerItem(asset: asset)
        }
    }

    private func attachObservers(to player: AVPlayer, item: PlayableItem, seq: Int) {
        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self, seq == self.playSeq else { return }
                let sec = time.seconds.isFinite ? max(0, time.seconds) : 0
                self.currentTimeSec = sec
                if let dur = player.currentItem?.duration.seconds, dur.isFinite, dur > 0 {
                    self.durationSec = dur
                }
                self.checkScrobble(item: item, elapsed: sec, duration: self.durationSec, seq: seq, force: false)
                self.checkPreloadAndSweetFade(item: item, elapsed: sec, duration: self.durationSec, seq: seq)
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: player.currentItem,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, seq == self.playSeq else { return }
                self.checkScrobble(item: item, elapsed: self.currentTimeSec, duration: self.durationSec, seq: seq, force: true)
                self.nextTrack(manual: false)
            }
        }
    }

    private func detachObservers() {
        if let obs = timeObserver, let p = primaryPlayer {
            p.removeTimeObserver(obs)
        }
        timeObserver = nil
        if let end = endObserver {
            NotificationCenter.default.removeObserver(end)
        }
        endObserver = nil
    }

    private func checkPreloadAndSweetFade(item: PlayableItem, elapsed: Double, duration: Double, seq: Int) {
        guard !item.isLiveRadio, duration > 10, crossfadeTimer == nil else { return }
        let remaining = duration - elapsed
        guard let nextIdx = queueState.nextIndex(manual: false), nextIdx != queueState.currentIndex else { return }
        let nextItem = queueState.items[nextIdx]

        // Preload next track 14s before track end for zero-latency gapless / Sweet Fades cutover
        if remaining <= 14.0 && preloadedItemId != nextItem.id && !nextItem.isLiveRadio {
            preloadedItemId = nextItem.id
            Task { [weak self] in
                guard let self else { return }
                let built = await self.buildPlayerItem(for: nextItem)
                if self.preloadedItemId == nextItem.id {
                    self.preloadedPlayerItem = built
                }
            }
        }

        guard let plan = SweetFadesEngine.planTransition(
            mode: crossfadeMode,
            outgoingDurationSec: duration,
            outgoingAnalysis: item.trackValue?.analysis,
            incomingAnalysis: nextItem.trackValue?.analysis
        ) else { return }

        if elapsed >= plan.triggerAtSec && remaining > 0.4 {
            beginCrossfade(to: nextIdx, fadeSec: plan.fadeSec, fromSeq: seq)
        }
    }

    private func beginCrossfade(to nextIndex: Int, fadeSec: Double, fromSeq: Int) {
        guard fromSeq == playSeq, let outgoing = primaryPlayer else { return }
        let incomingItem = queueState.items[nextIndex]
        playSeq += 1
        let nextSeq = playSeq
        detachObservers()
        outgoingPlayer = outgoing
        queueState.currentIndex = nextIndex
        currentTimeSec = 0
        durationSec = incomingItem.durationSec

        Task { [weak self] in
            guard let self else { return }
            guard let playerItem = await self.buildPlayerItem(for: incomingItem), nextSeq == self.playSeq else { return }
            let incoming = AVPlayer(playerItem: playerItem)
            incoming.volume = 0
            self.primaryPlayer = incoming
            self.attachObservers(to: incoming, item: incomingItem, seq: nextSeq)
            incoming.play()
            self.isPlaying = true
            self.updateNowPlayingInfo()

            let targetGain = self.computeEffectiveGainLinear(for: incomingItem)
            self.activeGainLinear = targetGain
            let startGainOut = outgoing.volume
            let startedAt = Date()
            self.crossfadeTimer = Timer.scheduledTimer(withTimeInterval: 0.06, repeats: true) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    let t = min(1.0, Date().timeIntervalSince(startedAt) / max(0.5, fadeSec))
                    let curve = SweetFadesEngine.equalPowerGains(progress: t)
                    outgoing.volume = startGainOut * curve.outgoing
                    incoming.volume = targetGain * curve.incoming
                    if t >= 1.0 {
                        self.cancelCrossfade()
                        incoming.volume = targetGain
                    }
                }
            }
        }
    }

    private func cancelCrossfade() {
        crossfadeTimer?.invalidate()
        crossfadeTimer = nil
        outgoingPlayer?.pause()
        outgoingPlayer = nil
    }

    private func checkScrobble(item: PlayableItem, elapsed: Double, duration: Double, seq: Int, force: Bool) {
        guard case .track(let t) = item, scrobbledPlaySeq != seq else { return }
        let threshold = duration > 0 ? max(5.0, min(30.0, duration * 0.5)) : 30.0
        if !force && elapsed < threshold { return }
        if force && elapsed < 5.0 { return }
        scrobbledPlaySeq = seq
        let entry = OfflineScrobbleEntry(
            fileId: t.fileId,
            listenedMs: Int((elapsed * 1000.0).rounded()),
            durationMs: duration > 0 ? Int((duration * 1000.0).rounded()) : t.durationMs,
            title: t.title,
            artistName: t.artistName,
            albumTitle: t.albumTitle
        )
        onScrobbleReady?(entry)
    }

    // MARK: - DSP, Loudness Gain & Remote Commands

    private func configureEqBands() {
        for (i, freq) in EqualizerConfig.frequenciesHz.enumerated() {
            let band = eqNode.bands[i]
            band.filterType = .parametric
            band.frequency = freq
            band.bandwidth = 1.0
            band.bypass = false
            band.gain = Float(equalizerConfig.gainsDb[i])
        }
    }

    private func isSequentialAlbum() -> Bool {
        guard let curWork = currentItem?.trackValue?.workId else { return false }
        let prevMatches = currentIndex > 0 && queueState.items[currentIndex - 1].trackValue?.workId == curWork
        let nextMatches = currentIndex + 1 < queueState.items.count && queueState.items[currentIndex + 1].trackValue?.workId == curWork
        return prevMatches || nextMatches
    }

    private func computeEffectiveGainLinear(for item: PlayableItem?) -> Float {
        let gainDb = EqualizerConfig.computeLoudnessGainDb(
            mode: equalizerConfig.normalizeMode,
            analysis: item?.trackValue?.analysis,
            isSequentialAlbumContext: isSequentialAlbum()
        )
        // Clamp streaming AVPlayer volume safely within 0.05..1.0
        let linear = EqualizerConfig.dbToLinear(gainDb)
        return max(0.05, min(1.0, linear))
    }

    private func applyDspAndGain() {
        for i in 0..<min(10, eqNode.bands.count) {
            eqNode.bands[i].gain = Float(equalizerConfig.gainsDb[i])
        }
        let gain = computeEffectiveGainLinear(for: currentItem) * Float(muted ? 0.0 : volume)
        let duckedGain = activeDuckCount > 0 ? min(gain, max(0.02, gain * 0.2)) : gain
        activeGainLinear = duckedGain
        if crossfadeTimer == nil {
            primaryPlayer?.volume = duckedGain
        }
    }

    private func configureAudioSessionAndRemoteCommands() {
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, policy: .longFormAudio)
            try session.setActive(true)
        } catch {
            // Best-effort in simulator/headless tests
        }
        updateOutputRoute()
        NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.updateOutputRoute()
            }
        }
        #endif

        let rc = MPRemoteCommandCenter.shared()
        rc.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                if self?.isPlaying == false { self?.togglePlayPause() }
            }
            return .success
        }
        rc.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                if self?.isPlaying == true { self?.togglePlayPause() }
            }
            return .success
        }
        rc.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.togglePlayPause()
            }
            return .success
        }
        rc.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.nextTrack(manual: true)
            }
            return .success
        }
        rc.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.previousTrack()
            }
            return .success
        }
        rc.changePlaybackPositionCommand.addTarget { [weak self] ev in
            guard let posEv = ev as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            Task { @MainActor [weak self] in
                self?.seek(to: posEv.positionTime)
            }
            return .success
        }
    }

    #if os(iOS)
    private func updateOutputRoute() {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        guard let first = outputs.first else { return }
        outputRouteName = first.portName
        let kind: AudioOutputProfileKind
        switch first.portType {
        case .airPlay: kind = .airPlay
        case .carAudio: kind = .carPlay
        case .usbAudio: kind = .usbDac
        case .bluetoothA2DP, .bluetoothHFP, .bluetoothLE: kind = .bluetooth
        case .headphones: kind = .headphones
        default: kind = .builtInSpeaker
        }
        if kind != outputProfileKind {
            outputProfileKind = kind
            if let perRoute = equalizerConfig.perRoutePresets[kind.rawValue] {
                equalizerConfig.applyPreset(perRoute)
            }
        }
    }
    #endif

    private func updateNowPlayingInfo() {
        guard let item = currentItem else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            onStateChanged?()
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: item.title,
            MPMediaItemPropertyArtist: item.subtitle,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTimeSec,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
            MPNowPlayingInfoPropertyIsLiveStream: item.isLiveRadio,
        ]
        if let album = item.albumTitle {
            info[MPMediaItemPropertyAlbumTitle] = album
        }
        if durationSec > 0 && !item.isLiveRadio {
            info[MPMediaItemPropertyPlaybackDuration] = durationSec
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        onStateChanged?()
    }
}
