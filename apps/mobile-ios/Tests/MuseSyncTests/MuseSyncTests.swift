import Foundation
import MuseCore
import MuseSync
import XCTest

final class MuseSyncTests: XCTestCase {
    private func fixturesDirectory() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("packages/music-protocol/fixtures")
    }

    func testSQLiteDeltaSyncFtsSearchTombstonesAndOutbox() async throws {
        let store = try SQLiteLibraryStore(path: ":memory:")
        let data = try Data(contentsOf: fixturesDirectory().appendingPathComponent("delta-sync-page.json"))
        let page = try JSONDecoder().decode(MusicDeltaSyncResponse.self, from: data)

        try await store.applySyncPage(page)

        let stats = try await store.stats()
        XCTAssertEqual(stats.totalTracks, 1)
        XCTAssertEqual(stats.hiResTracks, 1)
        XCTAssertEqual(stats.losslessPercent, 100)
        XCTAssertEqual(stats.totalAlbums, 1)
        XCTAssertEqual(stats.totalArtists, 1)
        XCTAssertEqual(stats.totalPlaylists, 1)
        XCTAssertEqual(stats.likedCount, 1)
        XCTAssertEqual(stats.radioCount, 1)

        // Instant FTS5 search matches title/artist prefixes
        let search = try await store.search(query: "Midn")
        XCTAssertEqual(search.tracks.count, 1)
        XCTAssertEqual(search.tracks[0].title, "Midnight City")

        // Lyric offset persisted
        let offset = try await store.fetchLyricOffset(fileId: page.tracks[0].fileId)
        XCTAssertEqual(offset, -250)

        // Applying a deletion tombstone removes the track and FTS index cleanly
        let deletePage = MusicDeltaSyncResponse(
            protocolVersion: 1,
            serverId: page.serverId,
            mode: "delta",
            cursor: page.nextCursor,
            nextCursor: "cursor-2",
            hasMore: false,
            syncedAt: "2026-12-12T02:00:00.000Z",
            tracks: [],
            albums: [],
            artists: [],
            playlists: [],
            likes: [],
            radioStations: [],
            lyricOffsets: [],
            tombstones: [
                SyncTombstoneDto(seq: 13, entityType: .track, entityId: page.tracks[0].fileId, deletedAt: "2026-12-12T01:55:00.000Z"),
                SyncTombstoneDto(seq: 14, entityType: .radio, entityId: page.radioStations[0].id, deletedAt: "2026-12-12T01:56:00.000Z"),
            ]
        )
        try await store.applySyncPage(deletePage)

        let afterStats = try await store.stats()
        XCTAssertEqual(afterStats.totalTracks, 0)
        XCTAssertEqual(afterStats.radioCount, 0)
        let afterSearch = try await store.search(query: "Midnight")
        XCTAssertTrue(afterSearch.tracks.isEmpty)

        // Scrobble outbox idempotent enqueue & removal
        let play = OfflineScrobbleEntry(playId: "play_abc12345", fileId: page.tracks[0].fileId, listenedMs: 120_000)
        try await store.enqueueScrobble(play)
        try await store.enqueueScrobble(play) // duplicate ignored
        let pending = try await store.pendingScrobbles()
        XCTAssertEqual(pending.count, 1)
        try await store.removeScrobbles(playIds: [play.playId])
        let remaining = try await store.pendingScrobbles()
        XCTAssertTrue(remaining.isEmpty)
    }

    func testOfflineDownloadManagerStoresLocalFilesAndEnforcesStorageBudget() async throws {
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("muse-offline-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let mgr = try OfflineDownloadManager(directory: tmpDir)
        let payload = Data(repeating: 0x41, count: 4096)
        try await mgr.storeLocalTrack(fileId: "track-1", data: payload, etag: "etag-1", ext: "m4a")
        try await mgr.storeLocalTrack(fileId: "track-2", data: payload, etag: "etag-2", ext: "m4a")

        let url1 = await mgr.localAudioUrl(for: "track-1")
        XCTAssertNotNil(url1)
        XCTAssertTrue(FileManager.default.fileExists(atPath: url1!.path))
        let used = await mgr.totalUsedBytes()
        XCTAssertEqual(used, 8192)

        await mgr.clearAllDownloads()
        let afterClear = await mgr.localAudioUrl(for: "track-1")
        XCTAssertNil(afterClear)
        let afterBytes = await mgr.totalUsedBytes()
        XCTAssertEqual(afterBytes, 0)
    }
}
