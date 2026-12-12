import Foundation
import MuseCore
import SQLite3

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public struct LibraryStatsSnapshot: Sendable, Equatable {
    public let totalTracks: Int
    public let losslessTracks: Int
    public let hiResTracks: Int
    public let totalAlbums: Int
    public let totalArtists: Int
    public let totalPlaylists: Int
    public let likedCount: Int
    public let radioCount: Int
    public let pendingScrobbles: Int

    public init(
        totalTracks: Int = 0,
        losslessTracks: Int = 0,
        hiResTracks: Int = 0,
        totalAlbums: Int = 0,
        totalArtists: Int = 0,
        totalPlaylists: Int = 0,
        likedCount: Int = 0,
        radioCount: Int = 0,
        pendingScrobbles: Int = 0
    ) {
        self.totalTracks = totalTracks
        self.losslessTracks = losslessTracks
        self.hiResTracks = hiResTracks
        self.totalAlbums = totalAlbums
        self.totalArtists = totalArtists
        self.totalPlaylists = totalPlaylists
        self.likedCount = likedCount
        self.radioCount = radioCount
        self.pendingScrobbles = pendingScrobbles
    }

    public var losslessPercent: Int {
        guard totalTracks > 0 else { return 0 }
        return Int((Double(losslessTracks) / Double(totalTracks) * 100.0).rounded())
    }
}

public enum TrackQualityFilter: String, Sendable, CaseIterable {
    case all
    case hiRes
    case lossless
    case liked

    public var label: String {
        switch self {
        case .all: "All"
        case .hiRes: "Hi-Res"
        case .lossless: "Lossless"
        case .liked: "Liked"
        }
    }
}

public struct LocalSearchResults: Sendable, Equatable {
    public let tracks: [SyncTrackDto]
    public let albums: [SyncAlbumDto]
    public let artists: [SyncArtistDto]
    public let playlists: [SyncPlaylistDto]
    public let radioStations: [SyncRadioStationDto]

    public init(
        tracks: [SyncTrackDto] = [],
        albums: [SyncAlbumDto] = [],
        artists: [SyncArtistDto] = [],
        playlists: [SyncPlaylistDto] = [],
        radioStations: [SyncRadioStationDto] = []
    ) {
        self.tracks = tracks
        self.albums = albums
        self.artists = artists
        self.playlists = playlists
        self.radioStations = radioStations
    }
}

public enum SQLiteStoreError: Error, LocalizedError, Sendable {
    case openFailed(String)
    case queryFailed(String)

    public var errorDescription: String? {
        switch self {
        case .openFailed(let m): "SQLite open failed: \(m)"
        case .queryFailed(let m): "SQLite query failed: \(m)"
        }
    }
}

/// Actor-isolated pure-SQLite3 + FTS5 local replica for instant cold launch, offline browsing,
/// sub-10ms full-text search, cursor-based delta sync, and idempotent offline scrobble queuing.
public actor SQLiteLibraryStore {
    private nonisolated(unsafe) var db: OpaquePointer?
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    public init(path: String) throws {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        if sqlite3_open_v2(path, &handle, flags, nil) != SQLITE_OK {
            let msg = handle.flatMap { String(cString: sqlite3_errmsg($0)) } ?? "Unknown error"
            sqlite3_close(handle)
            throw SQLiteStoreError.openFailed(msg)
        }
        self.db = handle
        try Self.migrateSchema(handle!)
    }

    deinit {
        if let db {
            sqlite3_close(db)
        }
    }

    private static func migrateSchema(_ db: OpaquePointer) throws {
        let sql = """
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;

        CREATE TABLE IF NOT EXISTS sync_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tracks (
          file_id TEXT PRIMARY KEY,
          work_id TEXT NOT NULL,
          title TEXT NOT NULL,
          artist_name TEXT NOT NULL,
          album_title TEXT,
          lossless INTEGER NOT NULL DEFAULT 0,
          hi_res INTEGER NOT NULL DEFAULT 0,
          added_at TEXT,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tracks_work ON tracks(work_id);
        CREATE INDEX IF NOT EXISTS idx_tracks_added ON tracks(added_at DESC);

        CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
          file_id UNINDEXED,
          title,
          artist_name,
          album_title,
          tokenize = 'unicode61'
        );

        CREATE TABLE IF NOT EXISTS albums (
          work_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artist_name TEXT NOT NULL,
          year INTEGER,
          added_at TEXT,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_albums_added ON albums(added_at DESC);

        CREATE TABLE IF NOT EXISTS artists (
          work_id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS playlists (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          pinned INTEGER NOT NULL DEFAULT 0,
          folder_name TEXT,
          updated_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS likes (
          like_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          target_id TEXT NOT NULL,
          file_id TEXT,
          created_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_likes_file ON likes(file_id);

        CREATE TABLE IF NOT EXISTS radio_stations (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          stream_url TEXT NOT NULL,
          created_at TEXT NOT NULL,
          payload_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS lyric_offsets (
          file_id TEXT PRIMARY KEY,
          offset_ms INTEGER NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS scrobble_outbox (
          play_id TEXT PRIMARY KEY,
          payload_json TEXT NOT NULL,
          queued_at TEXT NOT NULL
        );
        """
        var errMsg: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &errMsg) != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "Schema error"
            sqlite3_free(errMsg)
            throw SQLiteStoreError.queryFailed(msg)
        }
    }

    // MARK: - Sync Meta & Delta Page Application

    public func syncCursor() -> String? {
        metaValue(for: "cursor")
    }

    public func lastSyncedAt() -> String? {
        metaValue(for: "last_synced_at")
    }

    public func applySyncPage(_ page: MusicDeltaSyncResponse) throws {
        try exec("BEGIN IMMEDIATE TRANSACTION;")
        do {
            for track in page.tracks {
                try upsertTrack(track)
            }
            for album in page.albums {
                try upsertAlbum(album)
            }
            for artist in page.artists {
                try upsertArtist(artist)
            }
            for pl in page.playlists {
                try upsertPlaylist(pl)
            }
            for like in page.likes {
                try upsertLike(like)
            }
            for station in page.radioStations {
                try upsertRadioStation(station)
            }
            for off in page.lyricOffsets {
                try upsertLyricOffset(off)
            }
            for tomb in page.tombstones {
                try applyTombstone(tomb)
            }
            try setMeta(key: "cursor", value: page.nextCursor)
            try setMeta(key: "last_synced_at", value: page.syncedAt)
            try setMeta(key: "server_id", value: page.serverId)
            try exec("COMMIT;")
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    public func clearAll() throws {
        try exec("""
        BEGIN IMMEDIATE TRANSACTION;
        DELETE FROM sync_meta;
        DELETE FROM tracks;
        DELETE FROM tracks_fts;
        DELETE FROM albums;
        DELETE FROM artists;
        DELETE FROM playlists;
        DELETE FROM likes;
        DELETE FROM radio_stations;
        DELETE FROM lyric_offsets;
        DELETE FROM scrobble_outbox;
        COMMIT;
        """)
    }

    // MARK: - Optimistic Local Mutations

    public func setTrackLikedOptimistic(_ track: SyncTrackDto, liked: Bool) throws {
        let key = "track:file:\(track.fileId)"
        if liked {
            let now = ISO8601DateFormatter().string(from: Date())
            let dto = SyncLikeDto(
                kind: "track",
                targetId: "file:\(track.fileId)",
                rating: nil,
                title: track.title,
                artistName: track.artistName,
                albumTitle: track.albumTitle,
                coverUrl: track.coverUrl,
                fileId: track.fileId,
                workId: track.workId,
                mbid: track.mbid,
                albumMbid: track.albumMbid,
                durationMs: track.durationMs,
                createdAt: now,
                updatedAt: now
            )
            try upsertLike(dto)
        } else {
            try runDelete(sql: "DELETE FROM likes WHERE like_key = ?;", id: key)
        }
    }

    public func saveLyricOffsetLocal(fileId: String, offsetMs: Int) throws {
        let now = ISO8601DateFormatter().string(from: Date())
        try upsertLyricOffset(SyncLyricOffsetDto(fileId: fileId, offsetMs: offsetMs, updatedAt: now))
    }

    public func saveRadioStationLocal(_ station: SyncRadioStationDto) throws {
        try upsertRadioStation(station)
    }

    public func deleteRadioStationLocal(id: String) throws {
        try runDelete(sql: "DELETE FROM radio_stations WHERE id = ?;", id: id)
    }

    // MARK: - Offline Scrobble Outbox

    public func enqueueScrobble(_ entry: OfflineScrobbleEntry) throws {
        let json = try String(data: encoder.encode(entry), encoding: .utf8) ?? "{}"
        let sql = "INSERT OR IGNORE INTO scrobble_outbox (play_id, payload_json, queued_at) VALUES (?, ?, ?);"
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, entry.playId)
        bindText(stmt, 2, json)
        bindText(stmt, 3, entry.playedAt)
        try stepDone(stmt)
    }

    public func pendingScrobbles(limit: Int = 100) throws -> [OfflineScrobbleEntry] {
        let sql = "SELECT payload_json FROM scrobble_outbox ORDER BY queued_at ASC LIMIT ?;"
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int(stmt, 1, Int32(limit))
        var out: [OfflineScrobbleEntry] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let s = columnText(stmt, 0), let data = s.data(using: .utf8),
               let entry = try? decoder.decode(OfflineScrobbleEntry.self, from: data) {
                out.append(entry)
            }
        }
        return out
    }

    public func removeScrobbles(playIds: [String]) throws {
        guard !playIds.isEmpty else { return }
        try exec("BEGIN IMMEDIATE TRANSACTION;")
        do {
            let stmt = try prepare("DELETE FROM scrobble_outbox WHERE play_id = ?;")
            defer { sqlite3_finalize(stmt) }
            for id in playIds {
                sqlite3_reset(stmt)
                bindText(stmt, 1, id)
                try stepDone(stmt)
            }
            try exec("COMMIT;")
        } catch {
            try? exec("ROLLBACK;")
            throw error
        }
    }

    // MARK: - Queries

    public func stats() throws -> LibraryStatsSnapshot {
        let totalTracks = try scalarInt("SELECT COUNT(*) FROM tracks;")
        let losslessTracks = try scalarInt("SELECT COUNT(*) FROM tracks WHERE lossless = 1;")
        let hiResTracks = try scalarInt("SELECT COUNT(*) FROM tracks WHERE hi_res = 1;")
        let totalAlbums = try scalarInt("SELECT COUNT(*) FROM albums;")
        let totalArtists = try scalarInt("SELECT COUNT(*) FROM artists;")
        let totalPlaylists = try scalarInt("SELECT COUNT(*) FROM playlists;")
        let likedCount = try scalarInt("SELECT COUNT(*) FROM likes WHERE kind = 'track';")
        let radioCount = try scalarInt("SELECT COUNT(*) FROM radio_stations;")
        let pending = try scalarInt("SELECT COUNT(*) FROM scrobble_outbox;")
        return LibraryStatsSnapshot(
            totalTracks: totalTracks,
            losslessTracks: losslessTracks,
            hiResTracks: hiResTracks,
            totalAlbums: totalAlbums,
            totalArtists: totalArtists,
            totalPlaylists: totalPlaylists,
            likedCount: likedCount,
            radioCount: radioCount,
            pendingScrobbles: pending
        )
    }

    public func fetchTracks(filter: TrackQualityFilter = .all, limit: Int = 200) throws -> [SyncTrackDto] {
        let sql: String
        switch filter {
        case .all:
            sql = "SELECT payload_json FROM tracks ORDER BY added_at DESC, title ASC LIMIT ?;"
        case .hiRes:
            sql = "SELECT payload_json FROM tracks WHERE hi_res = 1 ORDER BY added_at DESC, title ASC LIMIT ?;"
        case .lossless:
            sql = "SELECT payload_json FROM tracks WHERE lossless = 1 ORDER BY added_at DESC, title ASC LIMIT ?;"
        case .liked:
            sql = """
            SELECT t.payload_json FROM tracks t
            JOIN likes l ON l.file_id = t.file_id AND l.kind = 'track'
            ORDER BY l.created_at DESC LIMIT ?;
            """
        }
        return try fetchPayloadList(SyncTrackDto.self, sql: sql, limit: limit)
    }

    public func fetchTracks(forAlbumWorkId workId: String) throws -> [SyncTrackDto] {
        let sql = "SELECT payload_json FROM tracks WHERE work_id = ?;"
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, workId)
        var out: [SyncTrackDto] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let s = columnText(stmt, 0), let data = s.data(using: .utf8),
               let dto = try? decoder.decode(SyncTrackDto.self, from: data) {
                out.append(dto)
            }
        }
        return out.sorted { lhs, rhs in
            let ld = lhs.discNumber ?? 1
            let rd = rhs.discNumber ?? 1
            if ld != rd { return ld < rd }
            let lt = lhs.trackNumber ?? 9999
            let rt = rhs.trackNumber ?? 9999
            if lt != rt { return lt < rt }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }
    }

    public func fetchTrack(fileId: String) throws -> SyncTrackDto? {
        let sql = "SELECT payload_json FROM tracks WHERE file_id = ? LIMIT 1;"
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, fileId)
        guard sqlite3_step(stmt) == SQLITE_ROW, let s = columnText(stmt, 0), let data = s.data(using: .utf8) else {
            return nil
        }
        return try decoder.decode(SyncTrackDto.self, from: data)
    }

    public func fetchAlbums(limit: Int = 200) throws -> [SyncAlbumDto] {
        try fetchPayloadList(SyncAlbumDto.self, sql: "SELECT payload_json FROM albums ORDER BY added_at DESC, title ASC LIMIT ?;", limit: limit)
    }

    public func fetchArtists(limit: Int = 200) throws -> [SyncArtistDto] {
        try fetchPayloadList(SyncArtistDto.self, sql: "SELECT payload_json FROM artists ORDER BY name COLLATE NOCASE ASC LIMIT ?;", limit: limit)
    }

    public func fetchPlaylists(limit: Int = 200) throws -> [SyncPlaylistDto] {
        try fetchPayloadList(SyncPlaylistDto.self, sql: "SELECT payload_json FROM playlists ORDER BY pinned DESC, updated_at DESC LIMIT ?;", limit: limit)
    }

    public func fetchLikedFileIds() throws -> Set<String> {
        let stmt = try prepare("SELECT file_id FROM likes WHERE kind = 'track' AND file_id IS NOT NULL;")
        defer { sqlite3_finalize(stmt) }
        var set = Set<String>()
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let id = columnText(stmt, 0) { set.insert(id) }
        }
        return set
    }

    public func fetchRadioStations(limit: Int = 200) throws -> [SyncRadioStationDto] {
        try fetchPayloadList(SyncRadioStationDto.self, sql: "SELECT payload_json FROM radio_stations ORDER BY created_at DESC LIMIT ?;", limit: limit)
    }

    public func fetchLyricOffset(fileId: String) throws -> Int {
        let stmt = try prepare("SELECT offset_ms FROM lyric_offsets WHERE file_id = ? LIMIT 1;")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, fileId)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return 0 }
        return Int(sqlite3_column_int(stmt, 0))
    }

    /// Instant sub-10ms local FTS5 + LIKE search across tracks, albums, artists, playlists, and radio stations.
    public func search(query: String, limit: Int = 30) throws -> LocalSearchResults {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return LocalSearchResults(tracks: [], albums: [], artists: [], playlists: [], radioStations: [])
        }
        let tokens = trimmed
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
        let ftsQuery = tokens.map { "\"\($0)\"*" }.joined(separator: " AND ")
        let likePattern = "%\(trimmed)%"

        var matchedTracks: [SyncTrackDto] = []
        if !ftsQuery.isEmpty {
            let sql = """
            SELECT t.payload_json FROM tracks_fts f
            JOIN tracks t ON t.file_id = f.file_id
            WHERE tracks_fts MATCH ?
            ORDER BY bm25(tracks_fts)
            LIMIT ?;
            """
            let stmt = try prepare(sql)
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, ftsQuery)
            sqlite3_bind_int(stmt, 2, Int32(limit))
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let s = columnText(stmt, 0), let data = s.data(using: .utf8),
                   let dto = try? decoder.decode(SyncTrackDto.self, from: data) {
                    matchedTracks.append(dto)
                }
            }
        }

        let albums = try fetchPayloadLike(SyncAlbumDto.self, sql: "SELECT payload_json FROM albums WHERE title LIKE ? OR artist_name LIKE ? ORDER BY title ASC LIMIT ?;", patterns: [likePattern, likePattern], limit: limit)
        let artists = try fetchPayloadLike(SyncArtistDto.self, sql: "SELECT payload_json FROM artists WHERE name LIKE ? ORDER BY name ASC LIMIT ?;", patterns: [likePattern], limit: limit)
        let playlists = try fetchPayloadLike(SyncPlaylistDto.self, sql: "SELECT payload_json FROM playlists WHERE title LIKE ? ORDER BY pinned DESC, updated_at DESC LIMIT ?;", patterns: [likePattern], limit: limit)
        let radio = try fetchPayloadLike(SyncRadioStationDto.self, sql: "SELECT payload_json FROM radio_stations WHERE name LIKE ? ORDER BY name ASC LIMIT ?;", patterns: [likePattern], limit: limit)

        return LocalSearchResults(tracks: matchedTracks, albums: albums, artists: artists, playlists: playlists, radioStations: radio)
    }

    // MARK: - Internal Upserts & Tombstones

    private func upsertTrack(_ t: SyncTrackDto) throws {
        let json = try String(data: encoder.encode(t), encoding: .utf8) ?? "{}"
        let sql = """
        INSERT OR REPLACE INTO tracks (file_id, work_id, title, artist_name, album_title, lossless, hi_res, added_at, updated_at, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, t.fileId)
        bindText(stmt, 2, t.workId)
        bindText(stmt, 3, t.title)
        bindText(stmt, 4, t.artistName)
        bindOptionalText(stmt, 5, t.albumTitle)
        sqlite3_bind_int(stmt, 6, t.lossless ? 1 : 0)
        sqlite3_bind_int(stmt, 7, t.hiRes ? 1 : 0)
        bindOptionalText(stmt, 8, t.addedAt)
        bindText(stmt, 9, t.updatedAt)
        bindText(stmt, 10, json)
        try stepDone(stmt)

        try runDelete(sql: "DELETE FROM tracks_fts WHERE file_id = ?;", id: t.fileId)
        let fts = try prepare("INSERT INTO tracks_fts (file_id, title, artist_name, album_title) VALUES (?, ?, ?, ?);")
        defer { sqlite3_finalize(fts) }
        bindText(fts, 1, t.fileId)
        bindText(fts, 2, t.title)
        bindText(fts, 3, t.artistName)
        bindText(fts, 4, t.albumTitle ?? "")
        try stepDone(fts)
    }

    private func upsertAlbum(_ a: SyncAlbumDto) throws {
        let json = try String(data: encoder.encode(a), encoding: .utf8) ?? "{}"
        let stmt = try prepare("INSERT OR REPLACE INTO albums (work_id, title, artist_name, year, added_at, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?);")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, a.workId)
        bindText(stmt, 2, a.title)
        bindText(stmt, 3, a.artistName)
        if let y = a.year { sqlite3_bind_int(stmt, 4, Int32(y)) } else { sqlite3_bind_null(stmt, 4) }
        bindOptionalText(stmt, 5, a.addedAt)
        bindText(stmt, 6, a.updatedAt)
        bindText(stmt, 7, json)
        try stepDone(stmt)
    }

    private func upsertArtist(_ a: SyncArtistDto) throws {
        let json = try String(data: encoder.encode(a), encoding: .utf8) ?? "{}"
        let stmt = try prepare("INSERT OR REPLACE INTO artists (work_id, name, updated_at, payload_json) VALUES (?, ?, ?, ?);")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, a.workId)
        bindText(stmt, 2, a.name)
        bindText(stmt, 3, a.updatedAt)
        bindText(stmt, 4, json)
        try stepDone(stmt)
    }

    private func upsertPlaylist(_ p: SyncPlaylistDto) throws {
        let json = try String(data: encoder.encode(p), encoding: .utf8) ?? "{}"
        let stmt = try prepare("INSERT OR REPLACE INTO playlists (id, title, pinned, folder_name, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?);")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, p.id)
        bindText(stmt, 2, p.title)
        sqlite3_bind_int(stmt, 3, p.pinned ? 1 : 0)
        bindOptionalText(stmt, 4, p.folderName)
        bindText(stmt, 5, p.updatedAt)
        bindText(stmt, 6, json)
        try stepDone(stmt)
    }

    private func upsertLike(_ l: SyncLikeDto) throws {
        let json = try String(data: encoder.encode(l), encoding: .utf8) ?? "{}"
        let stmt = try prepare("INSERT OR REPLACE INTO likes (like_key, kind, target_id, file_id, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?);")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, l.id)
        bindText(stmt, 2, l.kind)
        bindText(stmt, 3, l.targetId)
        bindOptionalText(stmt, 4, l.fileId)
        bindText(stmt, 5, l.createdAt)
        bindText(stmt, 6, json)
        try stepDone(stmt)
    }

    private func upsertRadioStation(_ r: SyncRadioStationDto) throws {
        let json = try String(data: encoder.encode(r), encoding: .utf8) ?? "{}"
        let stmt = try prepare("INSERT OR REPLACE INTO radio_stations (id, name, stream_url, created_at, payload_json) VALUES (?, ?, ?, ?, ?);")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, r.id)
        bindText(stmt, 2, r.name)
        bindText(stmt, 3, r.streamUrl)
        bindText(stmt, 4, r.createdAt)
        bindText(stmt, 5, json)
        try stepDone(stmt)
    }

    private func upsertLyricOffset(_ o: SyncLyricOffsetDto) throws {
        let stmt = try prepare("INSERT OR REPLACE INTO lyric_offsets (file_id, offset_ms, updated_at) VALUES (?, ?, ?);")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, o.fileId)
        sqlite3_bind_int(stmt, 2, Int32(o.offsetMs))
        bindText(stmt, 3, o.updatedAt)
        try stepDone(stmt)
    }

    private func applyTombstone(_ t: SyncTombstoneDto) throws {
        switch t.entityType {
        case .track:
            try runDelete(sql: "DELETE FROM tracks WHERE file_id = ?;", id: t.entityId)
            try runDelete(sql: "DELETE FROM tracks_fts WHERE file_id = ?;", id: t.entityId)
        case .album:
            try runDelete(sql: "DELETE FROM albums WHERE work_id = ?;", id: t.entityId)
        case .artist:
            try runDelete(sql: "DELETE FROM artists WHERE work_id = ?;", id: t.entityId)
        case .playlist:
            try runDelete(sql: "DELETE FROM playlists WHERE id = ?;", id: t.entityId)
        case .like:
            try runDelete(sql: "DELETE FROM likes WHERE like_key = ?;", id: t.entityId)
        case .radio:
            try runDelete(sql: "DELETE FROM radio_stations WHERE id = ?;", id: t.entityId)
        case .lyricOffset:
            try runDelete(sql: "DELETE FROM lyric_offsets WHERE file_id = ?;", id: t.entityId)
        }
    }

    // MARK: - SQLite Helpers

    private func metaValue(for key: String) -> String? {
        guard let stmt = try? prepare("SELECT value FROM sync_meta WHERE key = ? LIMIT 1;") else { return nil }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, key)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return columnText(stmt, 0)
    }

    private func setMeta(key: String, value: String) throws {
        let stmt = try prepare("INSERT OR REPLACE INTO sync_meta (key, value) VALUES (?, ?);")
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, key)
        bindText(stmt, 2, value)
        try stepDone(stmt)
    }

    private func fetchPayloadList<T: Decodable>(_ type: T.Type, sql: String, limit: Int) throws -> [T] {
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int(stmt, 1, Int32(limit))
        var out: [T] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let s = columnText(stmt, 0), let data = s.data(using: .utf8),
               let item = try? decoder.decode(T.self, from: data) {
                out.append(item)
            }
        }
        return out
    }

    private func fetchPayloadLike<T: Decodable>(_ type: T.Type, sql: String, patterns: [String], limit: Int) throws -> [T] {
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        for (i, p) in patterns.enumerated() {
            bindText(stmt, Int32(i + 1), p)
        }
        sqlite3_bind_int(stmt, Int32(patterns.count + 1), Int32(limit))
        var out: [T] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let s = columnText(stmt, 0), let data = s.data(using: .utf8),
               let item = try? decoder.decode(T.self, from: data) {
                out.append(item)
            }
        }
        return out
    }

    private func scalarInt(_ sql: String) throws -> Int {
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { return 0 }
        return Int(sqlite3_column_int(stmt, 0))
    }

    private func runDelete(sql: String, id: String) throws {
        let stmt = try prepare(sql)
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        try stepDone(stmt)
    }

    private func exec(_ sql: String) throws {
        guard let db else { throw SQLiteStoreError.queryFailed("Database closed") }
        var errMsg: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &errMsg) != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "SQLite exec failed"
            sqlite3_free(errMsg)
            throw SQLiteStoreError.queryFailed(msg)
        }
    }

    private func prepare(_ sql: String) throws -> OpaquePointer {
        guard let db else { throw SQLiteStoreError.queryFailed("Database closed") }
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) != SQLITE_OK || stmt == nil {
            let msg = String(cString: sqlite3_errmsg(db))
            throw SQLiteStoreError.queryFailed(msg)
        }
        return stmt!
    }

    private func stepDone(_ stmt: OpaquePointer) throws {
        let rc = sqlite3_step(stmt)
        if rc != SQLITE_DONE && rc != SQLITE_ROW {
            let msg = db.map { String(cString: sqlite3_errmsg($0)) } ?? "SQLite step error (\(rc))"
            throw SQLiteStoreError.queryFailed(msg)
        }
    }

    private func bindText(_ stmt: OpaquePointer, _ idx: Int32, _ value: String) {
        sqlite3_bind_text(stmt, idx, value, -1, SQLITE_TRANSIENT)
    }

    private func bindOptionalText(_ stmt: OpaquePointer, _ idx: Int32, _ value: String?) {
        if let value { bindText(stmt, idx, value) } else { sqlite3_bind_null(stmt, idx) }
    }

    private func columnText(_ stmt: OpaquePointer, _ idx: Int32) -> String? {
        guard let ptr = sqlite3_column_text(stmt, idx) else { return nil }
        return String(cString: ptr)
    }
}
