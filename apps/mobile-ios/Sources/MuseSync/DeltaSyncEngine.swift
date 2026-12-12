import Foundation
import MuseCore

public struct SyncSummary: Sendable, Equatable {
    public let pagesFetched: Int
    public let tracksApplied: Int
    public let tombstonesApplied: Int
    public let scrobblesFlushed: Int
    public let mode: String
}

/// Coordinates paginated cold-start & incremental delta sync between `MuseAPIClient` and `SQLiteLibraryStore`,
/// and drains the offline scrobble outbox whenever connectivity is restored.
public actor DeltaSyncEngine {
    private let api: MuseAPIClient
    private let store: SQLiteLibraryStore
    private var inFlight: Task<SyncSummary, Error>?

    public init(api: MuseAPIClient, store: SQLiteLibraryStore) {
        self.api = api
        self.store = store
    }

    /// Runs a single-flight full or incremental delta sync and flushes any queued offline scrobbles.
    public func syncNow(pageLimit: Int = 250, maxPages: Int = 60) async throws -> SyncSummary {
        if let existing = inFlight {
            return try await existing.value
        }
        let task = Task<SyncSummary, Error> {
            var cursor = await store.syncCursor()
            var pages = 0
            var totalTracks = 0
            var totalTombstones = 0
            var lastMode = "delta"

            while pages < maxPages {
                let page = try await api.fetchSyncPage(cursor: cursor, limit: pageLimit)
                try await store.applySyncPage(page)
                pages += 1
                totalTracks += page.tracks.count
                totalTombstones += page.tombstones.count
                lastMode = page.mode
                cursor = page.nextCursor
                if !page.hasMore { break }
            }

            let flushed = await flushOutbox()
            return SyncSummary(
                pagesFetched: pages,
                tracksApplied: totalTracks,
                tombstonesApplied: totalTombstones,
                scrobblesFlushed: flushed,
                mode: lastMode
            )
        }
        inFlight = task
        defer { inFlight = nil }
        return try await task.value
    }

    public func flushOutbox() async -> Int {
        var totalFlushed = 0
        while true {
            guard let batch = try? await store.pendingScrobbles(limit: 100), !batch.isEmpty else {
                break
            }
            do {
                try await api.flushScrobbles(batch)
                try await store.removeScrobbles(playIds: batch.map(\.playId))
                totalFlushed += batch.count
                if batch.count < 100 { break }
            } catch {
                break
            }
        }
        return totalFlushed
    }
}
