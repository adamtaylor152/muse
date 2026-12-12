package com.muse360.music.database

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.muse360.music.model.LibraryStatsSnapshot
import com.muse360.music.model.MuseJson
import com.muse360.music.model.MusicDeltaSyncResponse
import com.muse360.music.model.OfflineScrobbleEntry
import com.muse360.music.model.SyncAlbumDto
import com.muse360.music.model.SyncArtistDto
import com.muse360.music.model.SyncPlaylistDto
import com.muse360.music.model.SyncRadioStationDto
import com.muse360.music.model.SyncTrackDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString

data class LocalSearchResults(
    val tracks: List<SyncTrackDto> = emptyList(),
    val albums: List<SyncAlbumDto> = emptyList(),
    val artists: List<SyncArtistDto> = emptyList(),
    val playlists: List<SyncPlaylistDto> = emptyList(),
    val radioStations: List<SyncRadioStationDto> = emptyList(),
)

enum class TrackQualityFilter(val label: String) {
    ALL("All"),
    HI_RES("Hi-Res 24-bit"),
    LOSSLESS("Lossless"),
    LIKED("Liked"),
}

/**
 * Local-first Android SQLite + FTS4 library replica powering instant offline browsing,
 * sub-millisecond full-text search, cursor-based delta sync, tombstones, and scrobble outbox.
 */
class SQLiteLibraryStore(
    context: Context,
    serverId: String,
) : SQLiteOpenHelper(
    context.applicationContext,
    "muse-library-${serverId.replace(Regex("[^a-zA-Z0-9_-]"), "_")}.db",
    null,
    1,
) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE IF NOT EXISTS sync_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS tracks (
                file_id TEXT PRIMARY KEY,
                work_id TEXT NOT NULL,
                title TEXT NOT NULL,
                artist_name TEXT NOT NULL,
                album_title TEXT,
                lossless INTEGER NOT NULL DEFAULT 0,
                hi_res INTEGER NOT NULL DEFAULT 0,
                disc_number INTEGER,
                track_number INTEGER,
                payload TEXT NOT NULL
            )""",
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_tracks_work ON tracks(work_id)")
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS albums (
                work_id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                artist_name TEXT NOT NULL,
                year INTEGER,
                payload TEXT NOT NULL
            )""",
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS artists (
                work_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                payload TEXT NOT NULL
            )""",
        )
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS playlists (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                pinned INTEGER NOT NULL DEFAULT 0,
                payload TEXT NOT NULL
            )""",
        )
        db.execSQL("CREATE TABLE IF NOT EXISTS likes (file_id TEXT PRIMARY KEY, created_at TEXT NOT NULL)")
        db.execSQL(
            """CREATE TABLE IF NOT EXISTS radio_stations (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                stream_url TEXT NOT NULL,
                payload TEXT NOT NULL
            )""",
        )
        db.execSQL("CREATE TABLE IF NOT EXISTS lyric_offsets (file_id TEXT PRIMARY KEY, offset_ms INTEGER NOT NULL)")
        db.execSQL("CREATE TABLE IF NOT EXISTS scrobble_outbox (play_id TEXT PRIMARY KEY, payload TEXT NOT NULL)")
        db.execSQL("CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts4(file_id, title, artist_name, album_title)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    suspend fun getCursor(): String? = withContext(Dispatchers.IO) {
        readableDatabase.rawQuery("SELECT v FROM sync_meta WHERE k = 'cursor'", null).use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    }

    suspend fun applyDelta(page: MusicDeltaSyncResponse) = withContext(Dispatchers.IO) {
        val db = writableDatabase
        db.beginTransaction()
        try {
            if ((page.mode == "cold" || page.mode == "full") && page.cursor == null) {
                db.delete("tracks", null, null)
                db.delete("tracks_fts", null, null)
                db.delete("albums", null, null)
                db.delete("artists", null, null)
                db.delete("playlists", null, null)
                db.delete("likes", null, null)
                db.delete("radio_stations", null, null)
                db.delete("lyric_offsets", null, null)
            }

            for (t in page.tracks) {
                val cv = ContentValues().apply {
                    put("file_id", t.fileId)
                    put("work_id", t.workId)
                    put("title", t.title)
                    put("artist_name", t.artistName)
                    put("album_title", t.albumTitle)
                    put("lossless", if (t.lossless) 1 else 0)
                    put("hi_res", if (t.hiRes) 1 else 0)
                    put("disc_number", t.discNumber)
                    put("track_number", t.trackNumber)
                    put("payload", MuseJson.encodeToString(t))
                }
                db.insertWithOnConflict("tracks", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
                db.delete("tracks_fts", "file_id = ?", arrayOf(t.fileId))
                db.insert(
                    "tracks_fts",
                    null,
                    ContentValues().apply {
                        put("file_id", t.fileId)
                        put("title", t.title)
                        put("artist_name", t.artistName)
                        put("album_title", t.albumTitle ?: "")
                    },
                )
            }

            for (a in page.albums) {
                db.insertWithOnConflict(
                    "albums",
                    null,
                    ContentValues().apply {
                        put("work_id", a.workId)
                        put("title", a.title)
                        put("artist_name", a.artistName)
                        put("year", a.year)
                        put("payload", MuseJson.encodeToString(a))
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }

            for (ar in page.artists) {
                db.insertWithOnConflict(
                    "artists",
                    null,
                    ContentValues().apply {
                        put("work_id", ar.workId)
                        put("name", ar.name)
                        put("payload", MuseJson.encodeToString(ar))
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }

            for (pl in page.playlists) {
                db.insertWithOnConflict(
                    "playlists",
                    null,
                    ContentValues().apply {
                        put("id", pl.id)
                        put("title", pl.title)
                        put("pinned", if (pl.pinned) 1 else 0)
                        put("payload", MuseJson.encodeToString(pl))
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }

            for (lk in page.likes) {
                val fid = lk.fileId ?: lk.targetId
                if (lk.kind == "track" && fid.isNotBlank()) {
                    db.insertWithOnConflict(
                        "likes",
                        null,
                        ContentValues().apply {
                            put("file_id", fid)
                            put("created_at", lk.createdAt)
                        },
                        SQLiteDatabase.CONFLICT_REPLACE,
                    )
                }
            }

            for (st in page.radioStations) {
                db.insertWithOnConflict(
                    "radio_stations",
                    null,
                    ContentValues().apply {
                        put("id", st.id)
                        put("name", st.name)
                        put("stream_url", st.streamUrl)
                        put("payload", MuseJson.encodeToString(st))
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }

            for (off in page.lyricOffsets) {
                db.insertWithOnConflict(
                    "lyric_offsets",
                    null,
                    ContentValues().apply {
                        put("file_id", off.fileId)
                        put("offset_ms", off.offsetMs)
                    },
                    SQLiteDatabase.CONFLICT_REPLACE,
                )
            }

            for (tb in page.tombstones) {
                when (tb.entityType) {
                    "track" -> {
                        db.delete("tracks", "file_id = ?", arrayOf(tb.entityId))
                        db.delete("tracks_fts", "file_id = ?", arrayOf(tb.entityId))
                    }
                    "album" -> db.delete("albums", "work_id = ?", arrayOf(tb.entityId))
                    "artist" -> db.delete("artists", "work_id = ?", arrayOf(tb.entityId))
                    "playlist" -> db.delete("playlists", "id = ?", arrayOf(tb.entityId))
                    "like" -> db.delete("likes", "file_id = ?", arrayOf(tb.entityId))
                    "radio_station" -> db.delete("radio_stations", "id = ?", arrayOf(tb.entityId))
                }
            }

            db.insertWithOnConflict(
                "sync_meta",
                null,
                ContentValues().apply {
                    put("k", "cursor")
                    put("v", page.nextCursor)
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    suspend fun fetchTracks(filter: TrackQualityFilter = TrackQualityFilter.ALL, limit: Int = 300): List<SyncTrackDto> =
        withContext(Dispatchers.IO) {
            val sql = when (filter) {
                TrackQualityFilter.ALL -> "SELECT payload FROM tracks ORDER BY title COLLATE NOCASE LIMIT ?"
                TrackQualityFilter.HI_RES -> "SELECT payload FROM tracks WHERE hi_res = 1 ORDER BY title COLLATE NOCASE LIMIT ?"
                TrackQualityFilter.LOSSLESS -> "SELECT payload FROM tracks WHERE lossless = 1 ORDER BY title COLLATE NOCASE LIMIT ?"
                TrackQualityFilter.LIKED -> "SELECT t.payload FROM tracks t INNER JOIN likes l ON l.file_id = t.file_id ORDER BY l.created_at DESC LIMIT ?"
            }
            val list = mutableListOf<SyncTrackDto>()
            readableDatabase.rawQuery(sql, arrayOf(limit.toString())).use { c ->
                while (c.moveToNext()) {
                    runCatching { MuseJson.decodeFromString<SyncTrackDto>(c.getString(0)) }.getOrNull()?.let { list += it }
                }
            }
            list
        }

    suspend fun fetchTrack(fileId: String): SyncTrackDto? = withContext(Dispatchers.IO) {
        readableDatabase.rawQuery("SELECT payload FROM tracks WHERE file_id = ? LIMIT 1", arrayOf(fileId)).use { c ->
            if (c.moveToFirst()) runCatching { MuseJson.decodeFromString<SyncTrackDto>(c.getString(0)) }.getOrNull() else null
        }
    }

    suspend fun fetchTracksForAlbum(workId: String): List<SyncTrackDto> = withContext(Dispatchers.IO) {
        val list = mutableListOf<SyncTrackDto>()
        readableDatabase.rawQuery(
            "SELECT payload FROM tracks WHERE work_id = ? ORDER BY COALESCE(disc_number, 1), COALESCE(track_number, 999), title",
            arrayOf(workId),
        ).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncTrackDto>(c.getString(0)) }.getOrNull()?.let { list += it }
            }
        }
        list
    }

    suspend fun fetchAlbums(limit: Int = 200): List<SyncAlbumDto> = withContext(Dispatchers.IO) {
        val list = mutableListOf<SyncAlbumDto>()
        readableDatabase.rawQuery("SELECT payload FROM albums ORDER BY title COLLATE NOCASE LIMIT ?", arrayOf(limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncAlbumDto>(c.getString(0)) }.getOrNull()?.let { list += it }
            }
        }
        list
    }

    suspend fun fetchArtists(limit: Int = 200): List<SyncArtistDto> = withContext(Dispatchers.IO) {
        val list = mutableListOf<SyncArtistDto>()
        readableDatabase.rawQuery("SELECT payload FROM artists ORDER BY name COLLATE NOCASE LIMIT ?", arrayOf(limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncArtistDto>(c.getString(0)) }.getOrNull()?.let { list += it }
            }
        }
        list
    }

    suspend fun fetchPlaylists(limit: Int = 100): List<SyncPlaylistDto> = withContext(Dispatchers.IO) {
        val list = mutableListOf<SyncPlaylistDto>()
        readableDatabase.rawQuery("SELECT payload FROM playlists ORDER BY pinned DESC, title COLLATE NOCASE LIMIT ?", arrayOf(limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncPlaylistDto>(c.getString(0)) }.getOrNull()?.let { list += it }
            }
        }
        list
    }

    suspend fun fetchLikedFileIds(): Set<String> = withContext(Dispatchers.IO) {
        val out = mutableSetOf<String>()
        readableDatabase.rawQuery("SELECT file_id FROM likes", null).use { c ->
            while (c.moveToNext()) out += c.getString(0)
        }
        out
    }

    suspend fun setTrackLikedOptimistic(fileId: String, liked: Boolean) = withContext(Dispatchers.IO) {
        if (liked) {
            writableDatabase.insertWithOnConflict(
                "likes",
                null,
                ContentValues().apply {
                    put("file_id", fileId)
                    put("created_at", java.time.Instant.now().toString())
                },
                SQLiteDatabase.CONFLICT_REPLACE,
            )
        } else {
            writableDatabase.delete("likes", "file_id = ?", arrayOf(fileId))
        }
    }

    suspend fun fetchRadioStations(limit: Int = 100): List<SyncRadioStationDto> = withContext(Dispatchers.IO) {
        val list = mutableListOf<SyncRadioStationDto>()
        readableDatabase.rawQuery("SELECT payload FROM radio_stations ORDER BY name COLLATE NOCASE LIMIT ?", arrayOf(limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncRadioStationDto>(c.getString(0)) }.getOrNull()?.let { list += it }
            }
        }
        list
    }

    suspend fun saveRadioStationLocal(station: SyncRadioStationDto) = withContext(Dispatchers.IO) {
        writableDatabase.insertWithOnConflict(
            "radio_stations",
            null,
            ContentValues().apply {
                put("id", station.id)
                put("name", station.name)
                put("stream_url", station.streamUrl)
                put("payload", MuseJson.encodeToString(station))
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    suspend fun deleteRadioStationLocal(id: String) = withContext(Dispatchers.IO) {
        writableDatabase.delete("radio_stations", "id = ?", arrayOf(id))
    }

    suspend fun fetchLyricOffset(fileId: String): Int = withContext(Dispatchers.IO) {
        readableDatabase.rawQuery("SELECT offset_ms FROM lyric_offsets WHERE file_id = ?", arrayOf(fileId)).use { c ->
            if (c.moveToFirst()) c.getInt(0) else 0
        }
    }

    suspend fun saveLyricOffsetLocal(fileId: String, offsetMs: Int) = withContext(Dispatchers.IO) {
        writableDatabase.insertWithOnConflict(
            "lyric_offsets",
            null,
            ContentValues().apply {
                put("file_id", fileId)
                put("offset_ms", offsetMs)
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    suspend fun enqueueScrobble(entry: OfflineScrobbleEntry) = withContext(Dispatchers.IO) {
        writableDatabase.insertWithOnConflict(
            "scrobble_outbox",
            null,
            ContentValues().apply {
                put("play_id", entry.playId)
                put("payload", MuseJson.encodeToString(entry))
            },
            SQLiteDatabase.CONFLICT_REPLACE,
        )
    }

    suspend fun fetchPendingScrobbles(limit: Int = 50): List<OfflineScrobbleEntry> = withContext(Dispatchers.IO) {
        val out = mutableListOf<OfflineScrobbleEntry>()
        readableDatabase.rawQuery("SELECT payload FROM scrobble_outbox LIMIT ?", arrayOf(limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<OfflineScrobbleEntry>(c.getString(0)) }.getOrNull()?.let { out += it }
            }
        }
        out
    }

    suspend fun deleteScrobbles(playIds: List<String>) = withContext(Dispatchers.IO) {
        if (playIds.isEmpty()) return@withContext
        val db = writableDatabase
        db.beginTransaction()
        try {
            for (id in playIds) db.delete("scrobble_outbox", "play_id = ?", arrayOf(id))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    suspend fun search(query: String, limit: Int = 30): LocalSearchResults = withContext(Dispatchers.IO) {
        val clean = query.trim()
        if (clean.isEmpty()) return@withContext LocalSearchResults()
        val ftsTerm = clean.split(Regex("\\s+")).filter { it.isNotBlank() }.joinToString(" ") { "$it*" }
        val like = "%$clean%"

        val tracks = mutableListOf<SyncTrackDto>()
        runCatching {
            readableDatabase.rawQuery(
                """SELECT t.payload FROM tracks t
                   INNER JOIN tracks_fts f ON f.file_id = t.file_id
                   WHERE tracks_fts MATCH ? LIMIT ?""",
                arrayOf(ftsTerm, limit.toString()),
            ).use { c ->
                while (c.moveToNext()) {
                    runCatching { MuseJson.decodeFromString<SyncTrackDto>(c.getString(0)) }.getOrNull()?.let { tracks += it }
                }
            }
        }
        if (tracks.isEmpty()) {
            readableDatabase.rawQuery(
                "SELECT payload FROM tracks WHERE title LIKE ? OR artist_name LIKE ? OR album_title LIKE ? LIMIT ?",
                arrayOf(like, like, like, limit.toString()),
            ).use { c ->
                while (c.moveToNext()) {
                    runCatching { MuseJson.decodeFromString<SyncTrackDto>(c.getString(0)) }.getOrNull()?.let { tracks += it }
                }
            }
        }

        val albums = mutableListOf<SyncAlbumDto>()
        readableDatabase.rawQuery(
            "SELECT payload FROM albums WHERE title LIKE ? OR artist_name LIKE ? LIMIT ?",
            arrayOf(like, like, limit.toString()),
        ).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncAlbumDto>(c.getString(0)) }.getOrNull()?.let { albums += it }
            }
        }

        val artists = mutableListOf<SyncArtistDto>()
        readableDatabase.rawQuery("SELECT payload FROM artists WHERE name LIKE ? LIMIT ?", arrayOf(like, limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncArtistDto>(c.getString(0)) }.getOrNull()?.let { artists += it }
            }
        }

        val playlists = mutableListOf<SyncPlaylistDto>()
        readableDatabase.rawQuery("SELECT payload FROM playlists WHERE title LIKE ? LIMIT ?", arrayOf(like, limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncPlaylistDto>(c.getString(0)) }.getOrNull()?.let { playlists += it }
            }
        }

        val radio = mutableListOf<SyncRadioStationDto>()
        readableDatabase.rawQuery("SELECT payload FROM radio_stations WHERE name LIKE ? LIMIT ?", arrayOf(like, limit.toString())).use { c ->
            while (c.moveToNext()) {
                runCatching { MuseJson.decodeFromString<SyncRadioStationDto>(c.getString(0)) }.getOrNull()?.let { radio += it }
            }
        }

        LocalSearchResults(tracks, albums, artists, playlists, radio)
    }

    suspend fun stats(): LibraryStatsSnapshot = withContext(Dispatchers.IO) {
        fun count(sql: String): Int = readableDatabase.rawQuery(sql, null).use { c -> if (c.moveToFirst()) c.getInt(0) else 0 }
        LibraryStatsSnapshot(
            totalTracks = count("SELECT COUNT(*) FROM tracks"),
            losslessTracks = count("SELECT COUNT(*) FROM tracks WHERE lossless = 1"),
            hiResTracks = count("SELECT COUNT(*) FROM tracks WHERE hi_res = 1"),
            totalAlbums = count("SELECT COUNT(*) FROM albums"),
            totalArtists = count("SELECT COUNT(*) FROM artists"),
            totalPlaylists = count("SELECT COUNT(*) FROM playlists"),
            likedCount = count("SELECT COUNT(*) FROM likes"),
            radioCount = count("SELECT COUNT(*) FROM radio_stations"),
            pendingScrobbles = count("SELECT COUNT(*) FROM scrobble_outbox"),
        )
    }
}
