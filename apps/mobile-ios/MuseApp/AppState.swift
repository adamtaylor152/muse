import Foundation
import MuseAudio
import MuseCore
import MuseSync
import Observation
import UIKit

@MainActor
@Observable
final class AppState {
    let apiClient: MuseAPIClient
    let player = MuseAudioPlayer()

    private(set) var session: StoredServerSession?
    private(set) var store: SQLiteLibraryStore?
    private(set) var syncEngine: DeltaSyncEngine?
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

    var pendingPairingPayload: MobilePairingPayload?
    var nowPlayingPresented = false
    var toastMessage: String?

    init() {
        let storeImpl = KeychainCredentialStore()
        self.apiClient = MuseAPIClient(credentialStore: storeImpl)
        self.player.attach(apiClient: apiClient)
        self.player.onScrobbleReady = { [weak self] entry in
            Task { @MainActor [weak self] in
                await self?.handleCompletedPlay(entry)
            }
        }
    }

    var isSignedIn: Bool { session != nil }

    func bootstrap() async {
        if let saved = await apiClient.currentSession() {
            await attachSession(saved)
            await syncNow()
        }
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
            let clientId = Self.stableClientDeviceId()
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
        let clientId = Self.stableClientDeviceId()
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
        player.stop()
        await apiClient.signOut()
        session = nil
        store = nil
        syncEngine = nil
        activeRoute = .offline
        tracks = []
        albums = []
        artists = []
        playlists = []
        likedFileIds = []
        radioStations = []
    }

    private func attachSession(_ saved: StoredServerSession) async {
        session = saved
        let dbPath = Self.libraryDatabasePath(serverId: saved.serverId)
        if let localStore = try? SQLiteLibraryStore(path: dbPath) {
            store = localStore
            syncEngine = DeltaSyncEngine(api: apiClient, store: localStore)
            await reloadLocalCache()
        }
        activeRoute = await apiClient.refreshRoute()
        player.activeConnectionRoute = activeRoute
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
            showToast(nextLiked ? "Added to Liked Songs" : "Removed from Liked Songs")
        } catch {
            // Revert optimistic state on failure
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
}
