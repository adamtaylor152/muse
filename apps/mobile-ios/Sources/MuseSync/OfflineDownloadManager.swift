import Foundation
import MuseCore
import Observation

public struct OfflineBundleRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { bundleKey }
    public let bundleKey: String
    public let kind: String
    public let title: String
    public let subtitle: String
    public let coverUrl: String?
    public let fileIds: [String]
    public let totalBytes: Int64
    public let pinnedAt: Date

    public init(
        bundleKey: String,
        kind: String,
        title: String,
        subtitle: String,
        coverUrl: String?,
        fileIds: [String],
        totalBytes: Int64,
        pinnedAt: Date = Date()
    ) {
        self.bundleKey = bundleKey
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.coverUrl = coverUrl
        self.fileIds = fileIds
        self.totalBytes = totalBytes
        self.pinnedAt = pinnedAt
    }
}

public struct OfflineFileRecord: Codable, Sendable, Equatable {
    public let fileId: String
    public let filename: String
    public let etag: String
    public let sizeBytes: Int64
    public let profile: MobileStreamProfile
    public var lastAccessedAt: Date
}

public struct OfflineDownloadProgress: Sendable, Equatable {
    public let bundleTitle: String
    public let completedTracks: Int
    public let totalTracks: Int
    public let activeTrackTitle: String?

    public var fraction: Double {
        guard totalTracks > 0 else { return 0 }
        return Double(completedTracks) / Double(totalTracks)
    }
}

private struct OfflineIndexState: Codable {
    var bundles: [String: OfflineBundleRecord] = [:]
    var files: [String: OfflineFileRecord] = [:]
    var lyrics: [String: LyricsApiResponse] = [:]
}

/// Manages ref-counted pinned offline bundles (Liked Songs, Playlists, Albums), ETag deduplication,
/// rolling storage budgets, offline lyrics caching, and local `file://` playback URL resolution.
public actor OfflineDownloadManager {
    private let baseDir: URL
    private let audioDir: URL
    private let indexUrl: URL
    private let session: URLSession
    private var state: OfflineIndexState

    public var downloadProfile: MobileStreamProfile = .high
    public var downloadFormat: MobileAudioFormat = .aac
    public var wifiOnly: Bool = true
    public var maxStorageBytes: Int64 = 4 * 1024 * 1024 * 1024 // 4 GB default

    public init(directory: URL? = nil, session: URLSession = .shared) throws {
        let root = directory ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("MuseOffline", isDirectory: true)
        self.baseDir = root
        self.audioDir = root.appendingPathComponent("audio", isDirectory: true)
        self.indexUrl = root.appendingPathComponent("offline-index.json")
        self.session = session

        try FileManager.default.createDirectory(at: audioDir, withIntermediateDirectories: true)
        if let data = try? Data(contentsOf: indexUrl),
           let loaded = try? JSONDecoder().decode(OfflineIndexState.self, from: data) {
            self.state = loaded
        } else {
            self.state = OfflineIndexState()
        }
    }

    public func pinnedBundles() -> [OfflineBundleRecord] {
        state.bundles.values.sorted { $0.pinnedAt > $1.pinnedAt }
    }

    public func downloadedFileIds() -> Set<String> {
        Set(state.files.keys)
    }

    public func totalUsedBytes() -> Int64 {
        state.files.values.reduce(0) { $0 + $1.sizeBytes }
    }

    public func isBundlePinned(_ bundleKey: String) -> Bool {
        state.bundles[bundleKey] != nil
    }

    public func cachedLyrics(for fileId: String) -> LyricsApiResponse? {
        state.lyrics[fileId]
    }

    /// Returns a verified local `file://` URL if the track is downloaded on disk, updating LRU access time.
    public func localAudioUrl(for fileId: String) -> URL? {
        guard var rec = state.files[fileId] else { return nil }
        let fileUrl = audioDir.appendingPathComponent(rec.filename)
        guard FileManager.default.fileExists(atPath: fileUrl.path) else {
            state.files.removeValue(forKey: fileId)
            persistIndex()
            return nil
        }
        rec.lastAccessedAt = Date()
        state.files[fileId] = rec
        return fileUrl
    }

    public func setPreferences(profile: MobileStreamProfile, format: MobileAudioFormat, wifiOnly: Bool, maxStorageGb: Int) {
        self.downloadProfile = profile
        self.downloadFormat = format
        self.wifiOnly = wifiOnly
        self.maxStorageBytes = Int64(max(1, min(64, maxStorageGb))) * 1024 * 1024 * 1024
    }

    /// Resolves a batch offline manifest from the server, downloads any missing/changed tracks,
    /// caches lyrics, and persists ref-counted pinned bundles.
    public func pinBundles(
        items: [BatchOfflineManifestItemRequest],
        apiClient: MuseAPIClient,
        onProgress: (@Sendable (OfflineDownloadProgress) -> Void)? = nil
    ) async throws -> [OfflineBundleRecord] {
        let req = BatchOfflineManifestRequest(
            items: items,
            profile: downloadProfile,
            format: downloadProfile == .original ? nil : downloadFormat
        )
        let manifest = try await apiClient.fetchBatchOfflineManifest(req)
        let titleLabel = manifest.bundles.first?.title ?? "Offline Download"
        let headers = await apiClient.authorizationHeaders()
        let total = manifest.uniqueTracks.count
        var completed = 0

        for track in manifest.uniqueTracks {
            onProgress?(OfflineDownloadProgress(
                bundleTitle: titleLabel,
                completedTracks: completed,
                totalTracks: total,
                activeTrackTitle: track.title
            ))

            // Skip already-downloaded track if ETag matches on disk
            if let existing = state.files[track.fileId],
               existing.etag == track.etag,
               FileManager.default.fileExists(atPath: audioDir.appendingPathComponent(existing.filename).path) {
                completed += 1
                continue
            }

            if let streamUrl = await apiClient.absoluteUrl(for: track.streamUrl) {
                var urlReq = URLRequest(url: streamUrl, timeoutInterval: 120)
                for (k, v) in headers { urlReq.setValue(v, forHTTPHeaderField: k) }
                let (data, resp) = try await session.data(for: urlReq)
                if let http = resp as? HTTPURLResponse, (200...299).contains(http.statusCode), !data.isEmpty {
                    let ext = fileExtension(for: manifest.profile, format: manifest.format, rawFormat: track.audioFormat)
                    let filename = "\(track.fileId).\(ext)"
                    let dest = audioDir.appendingPathComponent(filename)
                    try data.write(to: dest, options: .atomic)
                    state.files[track.fileId] = OfflineFileRecord(
                        fileId: track.fileId,
                        filename: filename,
                        etag: track.etag,
                        sizeBytes: Int64(data.count),
                        profile: manifest.profile,
                        lastAccessedAt: Date()
                    )
                }
            }

            // Best-effort offline lyrics caching
            if state.lyrics[track.fileId] == nil {
                if let lyr = try? await apiClient.fetchLyrics(artist: track.artist, title: track.title, fileId: track.fileId, album: track.album) {
                    state.lyrics[track.fileId] = lyr
                }
            }
            completed += 1
        }

        var pinned: [OfflineBundleRecord] = []
        for b in manifest.bundles {
            let bytes = b.fileIds.reduce(Int64(0)) { $0 + (state.files[$1]?.sizeBytes ?? 0) }
            let rec = OfflineBundleRecord(
                bundleKey: b.bundleKey,
                kind: b.kind,
                title: b.title,
                subtitle: b.subtitle,
                coverUrl: b.coverUrl,
                fileIds: b.fileIds,
                totalBytes: bytes > 0 ? bytes : b.totalBytesEstimate
            )
            state.bundles[b.bundleKey] = rec
            pinned.append(rec)
        }

        enforceStorageBudget()
        persistIndex()
        onProgress?(OfflineDownloadProgress(bundleTitle: titleLabel, completedTracks: total, totalTracks: total, activeTrackTitle: nil))
        return pinned
    }

    /// Unpins a bundle and removes ONLY files no longer referenced by any remaining pinned bundle.
    public func unpinBundle(_ bundleKey: String) {
        state.bundles.removeValue(forKey: bundleKey)
        let stillPinnedIds = Set(state.bundles.values.flatMap(\.fileIds))
        for (fileId, rec) in state.files where !stillPinnedIds.contains(fileId) {
            try? FileManager.default.removeItem(at: audioDir.appendingPathComponent(rec.filename))
            state.files.removeValue(forKey: fileId)
            state.lyrics.removeValue(forKey: fileId)
        }
        persistIndex()
    }

    public func clearAllDownloads() {
        for rec in state.files.values {
            try? FileManager.default.removeItem(at: audioDir.appendingPathComponent(rec.filename))
        }
        state = OfflineIndexState()
        persistIndex()
    }

    /// Directly stores a local file record (used for rolling cache & deterministic tests).
    public func storeLocalTrack(fileId: String, data: Data, etag: String, ext: String = "m4a", profile: MobileStreamProfile = .high) throws {
        let filename = "\(fileId).\(ext)"
        let dest = audioDir.appendingPathComponent(filename)
        try data.write(to: dest, options: .atomic)
        state.files[fileId] = OfflineFileRecord(
            fileId: fileId,
            filename: filename,
            etag: etag,
            sizeBytes: Int64(data.count),
            profile: profile,
            lastAccessedAt: Date()
        )
        enforceStorageBudget()
        persistIndex()
    }

    private func enforceStorageBudget() {
        var used = totalUsedBytes()
        guard used > maxStorageBytes else { return }
        let pinnedIds = Set(state.bundles.values.flatMap(\.fileIds))
        // Evict oldest unpinned rolling-cache entries first
        let evictable = state.files.values
            .filter { !pinnedIds.contains($0.fileId) }
            .sorted { $0.lastAccessedAt < $1.lastAccessedAt }
        for rec in evictable where used > maxStorageBytes {
            try? FileManager.default.removeItem(at: audioDir.appendingPathComponent(rec.filename))
            state.files.removeValue(forKey: rec.fileId)
            used -= rec.sizeBytes
        }
    }

    private func persistIndex() {
        if let data = try? JSONEncoder().encode(state) {
            try? data.write(to: indexUrl, options: .atomic)
        }
    }

    private func fileExtension(for profile: MobileStreamProfile, format: MobileAudioFormat?, rawFormat: String?) -> String {
        if profile == .original {
            let lower = (rawFormat ?? "").lowercased()
            if lower.contains("flac") { return "flac" }
            if lower.contains("alac") || lower.contains("m4a") { return "m4a" }
            if lower.contains("wav") { return "wav" }
            return "mp3"
        }
        switch format ?? .aac {
        case .aac: return "m4a"
        case .opus: return "opus"
        case .mp3: return "mp3"
        case .flac: return "flac"
        }
    }
}
