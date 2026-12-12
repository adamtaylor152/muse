import Foundation
import MuseAudio
import MuseCore
import MuseSync
import Observation
import UIKit

@MainActor
@Observable
final class AppState {
    static let shared = AppState()

    let apiClient: MuseAPIClient
    let player = MuseAudioPlayer()
    private let eventStream: MuseEventStream
    private let liveActivityManager = LiveActivityManager()
    private let watchBridge = PhoneWatchBridge()

    private(set) var session: StoredServerSession?
    private(set) var store: SQLiteLibraryStore?
    private(set) var syncEngine: DeltaSyncEngine?
    private(set) var offlineManager: OfflineDownloadManager?
    private(set) var activeRoute: ConnectionRoute = .offline
    private(set) var isSyncing = false
    private(set) var lastSyncError: String?
    private(set) var stats = LibraryStatsSnapshot(
        totalTracks: 0, losslessTracks: 0, hiResTracks: 0,
        totalAlbums: 0, totalArtists: 0, totalPlaylists: 0,
        likedCount: 0, radioCount: 0, pendingScrobbles: 0
    )

    private(set) var tracks: [SyncTrackDto] = []
    private(set) var albums: [SyncAlbumDto] = []
    private(set) var artists: [SyncArtistDto] = []
    private(set) var playlists: [SyncPlaylistDto] = []
    private(set) var likedFileIds: Set<String> = []
    private(set) var radioStations: [SyncRadioStationDto] = []

    // Offline Downloads State (Milestone M8)
    private(set) var offlineBundles: [OfflineBundleRecord] = []
    private(set) var downloadedFileIds: Set<String> = []
    private(set) var offlineUsedBytes: Int64 = 0
    private(set) var downloadProgress: OfflineDownloadProgress?

    var downloadProfile: MobileStreamProfile = .high {
        didSet { Task { await applyOfflinePreferences() } }
    }
    var downloadFormat: MobileAudioFormat = .aac {
        didSet { Task { await applyOfflinePreferences() } }
    }
    var downloadWifiOnly: Bool = true {
        didSet { Task { await applyOfflinePreferences() } }
    }
    var maxOfflineGb: Int = 4 {
        didSet { Task { await applyOfflinePreferences() } }
    }

    // Muse Connect, Multi-Room & Jam State (Milestone M8)
    private(set) var players: [MergedPlayerDto] = []
    private(set) var jams: [JamSessionDto] = []
    private(set) var activeJam: JamSessionDto?

    let selfConnectClientId: String
    var selfConnectPlayerId: String { "connect:\(selfConnectClientId)" }

    var pendingPairingPayload: MobilePairingPayload?
    var nowPlayingPresented = false
    var toastMessage: String?

    private var connectHeartbeatTask: Task<Void, Never>?
    private var lastConnectSyncAt: Date = .distantPast

    init() {
        let storeImpl = KeychainCredentialStore()
        let client = MuseAPIClient(credentialStore: storeImpl)
        self.apiClient = client
        self.eventStream = MuseEventStream(apiClient: client)
        self.selfConnectClientId = Self.stableClientDeviceId()

        self.player.attach(apiClient: client)
        self.player.onScrobbleReady = { [weak self] entry in
            Task { @MainActor [weak self] in
                await self?.handleCompletedPlay(entry)
            }
        }
        self.player.localFileResolver = { [weak self] fileId in
            let mgr = await MainActor.run { self?.offlineManager }
            return await mgr?.localAudioUrl(for: fileId)
        }
        self.player.onStateChanged = { [weak self] in
            self?.handlePlayerStateChanged()
        }

        self.watchBridge.activate { [weak self] action, payload in
            Task { @MainActor [weak self] in
                await self?.handleWatchCommand(action: action, payload: payload)
            }
        }
    }

    var isSignedIn: Bool { session != nil }

    func bootstrap() async {
        if let saved = await apiClient.currentSession() {
            await attachSession(saved)
            await syncNow()
        }
        consumePendingWidgetCommand()
    }

    func handleDeepLink(_ url: URL) {
        if let parsed = PairingURIParser.parse(url.absoluteString) {
            pendingPairingPayload = parsed
            Task {
                await redeemPairing(parsed)
            }
        }
    }

    func redeemPairing(_ payload: MobilePairingPayload) async {
        do {
            let clientId = selfConnectClientId
            let deviceName = UIDevice.current.name
            let platform: MobilePlatform = UIDevice.current.userInterfaceIdiom == .pad ? .ipados : .ios
            let saved = try await apiClient.redeemPairing(
                payload: payload,
                clientDeviceId: clientId,
                deviceName: deviceName,
                platform: platform
            )
            pendingPairingPayload = nil
            await attachSession(saved)
            showToast("Paired with \(saved.serverName)")
            await syncNow()
        } catch {
            showToast(error.localizedDescription)
        }
    }

    func login(baseUrl: String, username: String, password: String) async throws {
        let clientId = selfConnectClientId
        let deviceName = UIDevice.current.name
        let platform: MobilePlatform = UIDevice.current.userInterfaceIdiom == .pad ? .ipados : .ios
        let saved = try await apiClient.login(
            baseUrl: baseUrl,
            username: username,
            password: password,
            clientDeviceId: clientId,
            deviceName: deviceName,
            platform: platform
        )
        await attachSession(saved)
        showToast("Connected to \(saved.serverName)")
        await syncNow()
    }

    func signOut() async {
        connectHeartbeatTask?.cancel()
        connectHeartbeatTask = nil
        await eventStream.stop()
        await apiClient.unregisterConnectClient(clientId: selfConnectClientId)
        player.stop()
        liveActivityManager.endAll()
        MuseAppGroup.saveNowPlaying(nil)
        await apiClient.signOut()
        session = nil
        store = nil
        syncEngine = nil
        offlineManager = nil
        activeRoute = .offline
        tracks = []
        albums = []
        artists = []
        playlists = []
        likedFileIds = []
        radioStations = []
        offlineBundles = []
        downloadedFileIds = []
        offlineUsedBytes = 0
        players = []
        jams = []
        activeJam = nil
    }

    private func attachSession(_ saved: StoredServerSession) async {
        session = saved
        let dbPath = Self.libraryDatabasePath(serverId: saved.serverId)
        if let localStore = try? SQLiteLibraryStore(path: dbPath) {
            store = localStore
            syncEngine = DeltaSyncEngine(api: apiClient, store: localStore)
            await reloadLocalCache()
        }

        let offlineDir = Self.offlineStorageDirectory(serverId: saved.serverId)
        if let mgr = try? OfflineDownloadManager(directory: offlineDir) {
            offlineManager = mgr
            await applyOfflinePreferences()
            await reloadOfflineState()
        }

        activeRoute = await apiClient.refreshRoute()
        player.activeConnectionRoute = activeRoute
        startRealtimeServices()
    }

    private func startRealtimeServices() {
        connectHeartbeatTask?.cancel()
        Task {
            await eventStream.start { [weak self] msg in
                Task { @MainActor [weak self] in
                    await self?.handleSseMessage(msg)
                }
            }
        }
        connectHeartbeatTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.registerSelfOnConnect()
                await self?.refreshPlayersAndJams()
                try? await Task.sleep(for: .seconds(12))
            }
        }
    }

    func syncNow() async {
        guard let syncEngine, !isSyncing else { return }
        isSyncing = true
        lastSyncError = nil
        defer { isSyncing = false }
        activeRoute = await apiClient.refreshRoute()
        player.activeConnectionRoute = activeRoute
        do {
            _ = try await syncEngine.syncNow()
            await reloadLocalCache()
            await refreshPlayersAndJams()
        } catch {
            lastSyncError = error.localizedDescription
        }
    }

    func reloadLocalCache() async {
        guard let store else { return }
        do {
            stats = try await store.stats()
            tracks = try await store.fetchTracks(filter: .all, limit: 300)
            albums = try await store.fetchAlbums(limit: 200)
            artists = try await store.fetchArtists(limit: 200)
            playlists = try await store.fetchPlaylists(limit: 100)
            likedFileIds = try await store.fetchLikedFileIds()
            radioStations = try await store.fetchRadioStations(limit: 100)
        } catch {
            lastSyncError = error.localizedDescription
        }
    }

    func isTrackLiked(_ fileId: String) -> Bool {
        likedFileIds.contains(fileId)
    }

    func toggleLike(_ track: SyncTrackDto) async {
        let nextLiked = !likedFileIds.contains(track.fileId)
        if nextLiked { likedFileIds.insert(track.fileId) } else { likedFileIds.remove(track.fileId) }
        try? await store?.setTrackLikedOptimistic(track, liked: nextLiked)
        do {
            try await apiClient.setTrackLiked(track, liked: nextLiked)
            await reloadLocalCache()
            pushEcosystemSnapshot()
            showToast(nextLiked ? "Added to Liked Songs" : "Removed from Liked Songs")
        } catch {
            if nextLiked { likedFileIds.remove(track.fileId) } else { likedFileIds.insert(track.fileId) }
            try? await store?.setTrackLikedOptimistic(track, liked: !nextLiked)
            showToast(error.localizedDescription)
        }
    }

    func albumTracks(workId: String) async -> [SyncTrackDto] {
        guard let store else { return [] }
        return (try? await store.fetchTracks(forAlbumWorkId: workId)) ?? []
    }

    func searchLocal(query: String) async -> LocalSearchResults {
        guard let store else {
            return LocalSearchResults(tracks: [], albums: [], artists: [], playlists: [], radioStations: [])
        }
        return (try? await store.search(query: query)) ?? LocalSearchResults(tracks: [], albums: [], artists: [], playlists: [], radioStations: [])
    }

    func playPlaylist(_ playlist: SyncPlaylistDto, startIndex: Int = 0) async {
        guard let store else { return }
        var resolved: [SyncTrackDto] = []
        for pt in playlist.tracks {
            if let fid = pt.fileId, let found = try? await store.fetchTrack(fileId: fid) {
                resolved.append(found)
            }
        }
        if !resolved.isEmpty {
            player.playTracks(resolved, startIndex: min(startIndex, resolved.count - 1))
        } else {
            showToast("No playable local tracks in this playlist yet.")
        }
    }

    func playLikedSongs() {
        let liked = tracks.filter { likedFileIds.contains($0.fileId) }
        if !liked.isEmpty {
            player.playTracks(liked, startIndex: 0)
        } else {
            showToast("No Liked Songs synced yet.")
        }
    }

    func toggleSaveRadioStation(_ station: RadioDirectoryStationDto) async {
        if let existing = radioStations.first(where: { $0.streamUrl == station.streamUrl }) {
            do {
                try await apiClient.deleteRadioStation(id: existing.id)
                try? await store?.deleteRadioStationLocal(id: existing.id)
                await reloadLocalCache()
                showToast("Removed \(station.name)")
            } catch {
                showToast(error.localizedDescription)
            }
        } else {
            do {
                let saved = try await apiClient.saveRadioStation(station)
                try? await store?.saveRadioStationLocal(saved)
                await reloadLocalCache()
                showToast("Saved \(station.name)")
            } catch {
                showToast(error.localizedDescription)
            }
        }
    }

    // MARK: - Offline Downloads (Milestone M8)

    func reloadOfflineState() async {
        guard let offlineManager else { return }
        offlineBundles = await offlineManager.pinnedBundles()
        downloadedFileIds = await offlineManager.downloadedFileIds()
        offlineUsedBytes = await offlineManager.totalUsedBytes()
    }

    func applyOfflinePreferences() async {
        guard let offlineManager else { return }
        await offlineManager.setPreferences(
            profile: downloadProfile,
            format: downloadFormat,
            wifiOnly: downloadWifiOnly,
            maxStorageGb: maxOfflineGb
        )
    }

    func isBundlePinned(_ bundleKey: String) -> Bool {
        offlineBundles.contains { $0.bundleKey == bundleKey }
    }

    func isTrackDownloaded(_ fileId: String) -> Bool {
        downloadedFileIds.contains(fileId)
    }

    func cachedOfflineLyrics(fileId: String) async -> LyricsApiResponse? {
        await offlineManager?.cachedLyrics(for: fileId)
    }

    func pinOffline(items: [BatchOfflineManifestItemRequest]) async {
        guard let offlineManager else { return }
        if downloadWifiOnly && activeRoute == .wan {
            showToast("Wi-Fi Only Downloads enabled — switch off in Downloads to use cellular/WAN.")
            return
        }
        do {
            let pinned = try await offlineManager.pinBundles(items: items, apiClient: apiClient) { [weak self] prog in
                Task { @MainActor [weak self] in
                    self?.downloadProgress = prog
                }
            }
            downloadProgress = nil
            await reloadOfflineState()
            if let first = pinned.first {
                showToast("Downloaded \(first.title) (\(first.fileIds.count) tracks)")
            }
        } catch {
            downloadProgress = nil
            showToast(error.localizedDescription)
        }
    }

    func unpinOffline(bundleKey: String) async {
        guard let offlineManager else { return }
        await offlineManager.unpinBundle(bundleKey)
        await reloadOfflineState()
        showToast("Removed offline download")
    }

    func clearOfflineDownloads() async {
        guard let offlineManager else { return }
        await offlineManager.clearAllDownloads()
        await reloadOfflineState()
        showToast("Cleared all offline downloads")
    }

    // MARK: - Muse Connect, Multi-Room Speakers & Muse Jam (Milestone M8)

    func refreshPlayersAndJams() async {
        guard isSignedIn else { return }
        if let list = try? await apiClient.fetchPlayers() {
            players = list
        }
        if let jamList = try? await apiClient.fetchJams() {
            jams = jamList
            if let cur = activeJam {
                activeJam = jamList.first { $0.code == cur.code }
            }
        }
        watchBridge.pushSnapshot(makeSharedSnapshot(), players: players)
    }

    func discoverPlayers() async {
        guard isSignedIn else { return }
        do {
            players = try await apiClient.discoverPlayers(timeoutMs: 2500)
            watchBridge.pushSnapshot(makeSharedSnapshot(), players: players)
            showToast("Found \(players.count) speaker\(players.count == 1 ? "" : "s")")
        } catch {
            showToast(error.localizedDescription)
        }
    }

    func transferPlayback(to target: MergedPlayerDto) async {
        let queueDtos = currentQueueAsConnectTracks()
        guard !queueDtos.isEmpty else { return }
        let cmd = ConnectCommandPayload(
            action: "play",
            queue: queueDtos,
            queueIndex: player.currentIndex,
            positionSec: player.currentTimeSec
        )
        do {
            try await apiClient.sendPlayerCommand(playerId: target.id, command: cmd)
            player.pause()
            showToast("Transferred playback to \(target.name)")
            await refreshPlayersAndJams()
        } catch {
            showToast(error.localizedDescription)
        }
    }

    func sendSpeakerAction(playerId: String, command: ConnectCommandPayload) async {
        do {
            try await apiClient.sendPlayerCommand(playerId: playerId, command: command)
            await refreshPlayersAndJams()
        } catch {
            showToast(error.localizedDescription)
        }
    }

    func sendAnnouncement(playerId: String, text: String, volume: Double = 0.7) async {
        do {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            try await apiClient.sendPlayerAnnouncement(
                playerId: playerId,
                text: trimmed.isEmpty ? nil : trimmed,
                chime: trimmed.isEmpty,
                volume: volume
            )
            showToast(trimmed.isEmpty ? "Chime sent!" : "Announcement sent!")
        } catch {
            showToast(error.localizedDescription)
        }
    }

    func startJam() async {
        do {
            let created = try await apiClient.createJam(
                title: "\(UIDevice.current.name) Jam",
                targetPlayerId: selfConnectPlayerId,
                queue: currentQueueAsConnectTracks(),
                queueIndex: player.currentIndex,
                playing: player.isPlaying,
                positionSec: player.currentTimeSec
            )
            activeJam = created
            await refreshPlayersAndJams()
            showToast("Muse Jam started — Code \(created.code)")
        } catch {
            showToast(error.localizedDescription)
        }
    }

    func joinJam(code: String) async {
        do {
            let joined = try await apiClient.joinJam(code: code)
            activeJam = joined
            await refreshPlayersAndJams()
            showToast("Joined Jam \(joined.code)")
        } catch {
            showToast(error.localizedDescription)
        }
    }

    func leaveOrEndJam() async {
        guard let jam = activeJam else { return }
        try? await apiClient.endJam(code: jam.code)
        activeJam = nil
        await refreshPlayersAndJams()
        showToast("Left Muse Jam")
    }

    private func registerSelfOnConnect() async {
        guard isSignedIn else { return }
        let deviceType = UIDevice.current.userInterfaceIdiom == .pad ? "tablet" : "mobile"
        let queueDtos = currentQueueAsConnectTracks()
        let currentDto = (player.currentIndex >= 0 && player.currentIndex < queueDtos.count)
            ? queueDtos[player.currentIndex]
            : nil
        let stateStr: String = player.currentItem == nil ? "idle" : (player.isPlaying ? "playing" : "paused")
        try? await apiClient.registerConnectClient(
            clientId: selfConnectClientId,
            name: UIDevice.current.name,
            deviceType: deviceType,
            state: stateStr,
            volume: player.volume,
            muted: player.muted,
            currentTrack: currentDto,
            positionSec: player.currentTimeSec,
            durationSec: player.durationSec,
            queue: queueDtos,
            queueIndex: player.currentIndex
        )
        lastConnectSyncAt = Date()
    }

    private func handleSseMessage(_ msg: MuseSseMessage) async {
        switch msg {
        case .playersUpdated:
            await refreshPlayersAndJams()
        case .connectCommand(let targetClientId, let cmd, let fromUser):
            guard targetClientId == selfConnectClientId else { return }
            await executeRemoteConnectCommand(cmd, fromUser: fromUser)
        case .connectAnnounce(let targetClientId, let ann):
            guard targetClientId == selfConnectClientId else { return }
            player.handleRemoteAnnouncement(ann)
            if let text = ann.text, !text.isEmpty {
                showToast("Announcement: \(text)")
            } else {
                showToast("Home Chime Announcement")
            }
        case .jamUpdated:
            await refreshPlayersAndJams()
        }
    }

    private func executeRemoteConnectCommand(_ cmd: ConnectCommandPayload, fromUser: String?) async {
        switch cmd.action.lowercased() {
        case "pause":
            player.pause()
        case "resume":
            if !player.isPlaying { player.togglePlayPause() }
        case "stop":
            player.stop()
        case "next":
            player.nextTrack(manual: true)
        case "prev", "previous":
            player.previousTrack()
        case "seek":
            if let pos = cmd.positionSec { player.seek(to: pos) }
        case "volume":
            if let vol = cmd.volume { player.setVolume(vol) }
        case "mute":
            if let muted = cmd.muted { player.setMuted(muted) }
        case "play", "transfer":
            if let remoteQueue = cmd.queue, !remoteQueue.isEmpty {
                var resolved: [SyncTrackDto] = []
                for item in remoteQueue {
                    if let fid = item.fileId, let found = try? await store?.fetchTrack(fileId: fid) {
                        resolved.append(found)
                    }
                }
                if !resolved.isEmpty {
                    let idx = max(0, min(resolved.count - 1, cmd.queueIndex ?? 0))
                    player.playTracks(resolved, startIndex: idx)
                    if let pos = cmd.positionSec, pos > 1 {
                        Task {
                            try? await Task.sleep(for: .milliseconds(350))
                            player.seek(to: pos)
                        }
                    }
                    if let fromUser {
                        showToast("Playback transferred by \(fromUser)")
                    }
                }
            } else if !player.isPlaying {
                player.togglePlayPause()
            }
        default:
            break
        }
        await registerSelfOnConnect()
    }

    // MARK: - Widget, AppIntents, Dynamic Island & Watch Synchronization

    func consumePendingWidgetCommand() {
        guard let cmd = MuseAppGroup.consumeWidgetCommand() else { return }
        switch cmd {
        case "togglePlayPause":
            player.togglePlayPause()
        case "next":
            player.nextTrack(manual: true)
        case "previous":
            player.previousTrack()
        case "playLiked":
            playLikedSongs()
        default:
            break
        }
    }

    private func handleWatchCommand(action: String, payload: [String: Any]) async {
        switch action {
        case "playPause":
            player.togglePlayPause()
        case "next":
            player.nextTrack(manual: true)
        case "prev":
            player.previousTrack()
        case "playLiked":
            playLikedSongs()
        case "volume":
            if let v = payload["volume"] as? Double {
                player.setVolume(v)
            }
        case "speakerToggle":
            if let pid = payload["playerId"] as? String,
               let target = players.first(where: { $0.id == pid }) {
                await sendSpeakerAction(
                    playerId: pid,
                    command: ConnectCommandPayload(action: target.state == "playing" ? "pause" : "resume")
                )
            }
        case "announce":
            if let pid = payload["playerId"] as? String {
                let text = (payload["text"] as? String) ?? ""
                await sendAnnouncement(playerId: pid, text: text, volume: 0.75)
            }
        default:
            break
        }
    }

    private func handlePlayerStateChanged() {
        pushEcosystemSnapshot()
        if Date().timeIntervalSince(lastConnectSyncAt) >= 2.0 {
            lastConnectSyncAt = Date()
            Task { await registerSelfOnConnect() }
        }
    }

    private func pushEcosystemSnapshot() {
        let snap = makeSharedSnapshot()
        liveActivityManager.update(snapshot: snap, serverName: session?.serverName ?? "Muse Music")
        watchBridge.pushSnapshot(snap, players: players)
    }

    private func makeSharedSnapshot() -> SharedNowPlayingSnapshot? {
        guard let item = player.currentItem else { return nil }
        let isLiked = item.trackValue.map { likedFileIds.contains($0.fileId) } ?? false
        return SharedNowPlayingSnapshot(
            title: item.title,
            artist: item.subtitle,
            album: item.albumTitle,
            coverUrl: item.coverUrl,
            qualityBadge: player.signalPath.sourceLabel,
            isPlaying: player.isPlaying,
            isLiveRadio: item.isLiveRadio,
            isLiked: isLiked,
            currentTimeSec: player.currentTimeSec,
            durationSec: player.durationSec,
            activeRoute: activeRoute.rawValue.uppercased()
        )
    }

    private func currentQueueAsConnectTracks() -> [ConnectTrackDto] {
        player.queue.map { item in
            switch item {
            case .track(let t):
                return ConnectTrackDto(
                    key: "file:\(t.fileId)",
                    fileId: t.fileId,
                    streamUrl: t.streamPath,
                    title: t.title,
                    artist: t.artistName,
                    album: t.albumTitle,
                    coverUrl: t.coverUrl,
                    durationMs: t.durationMs
                )
            case .radio(let r):
                return ConnectTrackDto(
                    key: "radio:\(r.id)",
                    fileId: nil,
                    streamUrl: r.proxyUrl,
                    title: r.name,
                    artist: r.country ?? "Live Radio",
                    album: "Internet Radio",
                    coverUrl: r.favicon,
                    durationMs: nil
                )
            }
        }
    }

    private func handleCompletedPlay(_ entry: OfflineScrobbleEntry) async {
        guard let store else { return }
        try? await store.enqueueScrobble(entry)
        if let syncEngine {
            _ = await syncEngine.flushOutbox()
            stats = (try? await store.stats()) ?? stats
        }
    }

    func showToast(_ message: String) {
        toastMessage = message
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(2.6))
            if self?.toastMessage == message {
                self?.toastMessage = nil
            }
        }
    }

    private static func stableClientDeviceId() -> String {
        let key = "muse.mobile.clientDeviceId"
        if let existing = UserDefaults.standard.string(forKey: key), !existing.isEmpty {
            return existing
        }
        let fresh = "ios-\(UUID().uuidString.lowercased())"
        UserDefaults.standard.set(fresh, forKey: key)
        return fresh
    }

    private static func libraryDatabasePath(serverId: String) -> String {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        let safe = serverId.replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
        return docs.appendingPathComponent("muse-library-\(safe).sqlite").path
    }

    private static func offlineStorageDirectory(serverId: String) -> URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
        let safe = serverId.replacingOccurrences(of: "[^a-zA-Z0-9_-]", with: "_", options: .regularExpression)
        return appSupport.appendingPathComponent("MuseOffline-\(safe)", isDirectory: true)
    }
}
