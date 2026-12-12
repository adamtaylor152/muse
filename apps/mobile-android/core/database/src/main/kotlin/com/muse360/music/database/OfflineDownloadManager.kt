package com.muse360.music.database

import com.muse360.music.model.BatchOfflineManifestItemRequest
import com.muse360.music.model.BatchOfflineManifestRequest
import com.muse360.music.model.LyricsApiResponse
import com.muse360.music.model.MobileAudioFormat
import com.muse360.music.model.MobileStreamProfile
import com.muse360.music.model.MuseJson
import com.muse360.music.network.MuseApiClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import okhttp3.Request
import java.io.File

@Serializable
data class OfflineBundleRecord(
    val bundleKey: String,
    val kind: String,
    val title: String,
    val subtitle: String,
    val coverUrl: String? = null,
    val fileIds: List<String> = emptyList(),
    val totalBytes: Long = 0,
    val pinnedAtMs: Long = System.currentTimeMillis(),
)

@Serializable
data class OfflineFileRecord(
    val fileId: String,
    val filename: String,
    val etag: String,
    val sizeBytes: Long,
    val profile: MobileStreamProfile,
    var lastAccessedAtMs: Long = System.currentTimeMillis(),
)

data class OfflineDownloadProgress(
    val bundleTitle: String,
    val completedTracks: Int,
    val totalTracks: Int,
    val activeTrackTitle: String?,
) {
    val fraction: Float
        get() = if (totalTracks > 0) completedTracks.toFloat() / totalTracks.toFloat() else 0f
}

@Serializable
private data class OfflineIndexState(
    val bundles: MutableMap<String, OfflineBundleRecord> = mutableMapOf(),
    val files: MutableMap<String, OfflineFileRecord> = mutableMapOf(),
    val lyrics: MutableMap<String, LyricsApiResponse> = mutableMapOf(),
)

/**
 * Ref-counted pinned offline bundles (Liked Songs, Playlists, Albums) + ETag deduplication +
 * rolling LRU storage budget eviction + offline lyrics caching.
 */
class OfflineDownloadManager(private val baseDir: File) {
    private val audioDir = File(baseDir, "audio").apply { mkdirs() }
    private val indexFile = File(baseDir, "offline-index.json")
    private val mutex = Mutex()

    private var state: OfflineIndexState = runCatching {
        if (indexFile.exists()) MuseJson.decodeFromString<OfflineIndexState>(indexFile.readText())
        else OfflineIndexState()
    }.getOrElse { OfflineIndexState() }

    @Volatile var downloadProfile: MobileStreamProfile = MobileStreamProfile.HIGH
    @Volatile var downloadFormat: MobileAudioFormat = MobileAudioFormat.OPUS
    @Volatile var wifiOnly: Boolean = true
    @Volatile var maxStorageBytes: Long = 4L * 1024L * 1024L * 1024L // 4 GB default

    suspend fun pinnedBundles(): List<OfflineBundleRecord> = mutex.withLock {
        state.bundles.values.sortedByDescending { it.pinnedAtMs }
    }

    suspend fun downloadedFileIds(): Set<String> = mutex.withLock {
        state.files.keys.toSet()
    }

    suspend fun totalUsedBytes(): Long = mutex.withLock {
        state.files.values.sumOf { it.sizeBytes }
    }

    suspend fun cachedLyrics(fileId: String): LyricsApiResponse? = mutex.withLock {
        state.lyrics[fileId]
    }

    suspend fun localAudioFile(fileId: String): File? = mutex.withLock {
        val rec = state.files[fileId] ?: return@withLock null
        val file = File(audioDir, rec.filename)
        if (!file.exists()) {
            state.files.remove(fileId)
            persistIndexLocked()
            return@withLock null
        }
        rec.lastAccessedAtMs = System.currentTimeMillis()
        file
    }

    suspend fun setPreferences(
        profile: MobileStreamProfile,
        format: MobileAudioFormat,
        wifiOnly: Boolean,
        maxStorageGb: Int,
    ) = mutex.withLock {
        this.downloadProfile = profile
        this.downloadFormat = format
        this.wifiOnly = wifiOnly
        this.maxStorageBytes = maxStorageGb.coerceIn(1, 64).toLong() * 1024L * 1024L * 1024L
        enforceStorageBudgetLocked()
        persistIndexLocked()
    }

    suspend fun pinBundles(
        items: List<BatchOfflineManifestItemRequest>,
        apiClient: MuseApiClient,
        onProgress: ((OfflineDownloadProgress) -> Unit)? = null,
    ): List<OfflineBundleRecord> = withContext(Dispatchers.IO) {
        val req = BatchOfflineManifestRequest(
            items = items,
            profile = downloadProfile,
            format = if (downloadProfile == MobileStreamProfile.ORIGINAL) null else downloadFormat,
        )
        val manifest = apiClient.fetchBatchOfflineManifest(req)
        val titleLabel = manifest.bundles.firstOrNull()?.title ?: "Offline Download"
        val headers = apiClient.authorizationHeaders()
        val total = manifest.uniqueTracks.size
        var completed = 0

        for (track in manifest.uniqueTracks) {
            onProgress?.invoke(OfflineDownloadProgress(titleLabel, completed, total, track.title))
            val alreadyFresh = mutex.withLock {
                val existing = state.files[track.fileId]
                existing != null && existing.etag == track.etag && File(audioDir, existing.filename).exists()
            }
            if (!alreadyFresh) {
                val absUrl = apiClient.absoluteUrl(track.streamUrl)
                if (absUrl != null) {
                    val rb = Request.Builder().url(absUrl).get()
                    for ((k, v) in headers) rb.header(k, v)
                    apiClient.httpClient.newCall(rb.build()).execute().use { res ->
                        if (res.isSuccessful) {
                            val bytes = res.body?.bytes()
                            if (bytes != null && bytes.isNotEmpty()) {
                                val ext = fileExtension(manifest.profile, manifest.format, track.audioFormat)
                                val filename = "${track.fileId}.$ext"
                                val tmp = File(audioDir, "$filename.part")
                                val dest = File(audioDir, filename)
                                tmp.writeBytes(bytes)
                                tmp.renameTo(dest)
                                mutex.withLock {
                                    state.files[track.fileId] = OfflineFileRecord(
                                        fileId = track.fileId,
                                        filename = filename,
                                        etag = track.etag,
                                        sizeBytes = bytes.size.toLong(),
                                        profile = manifest.profile,
                                        lastAccessedAtMs = System.currentTimeMillis(),
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Best-effort offline lyrics caching
            val needLyrics = mutex.withLock { state.lyrics[track.fileId] == null }
            if (needLyrics) {
                runCatching { apiClient.fetchLyrics(track.artist, track.title, track.fileId, track.album) }
                    .getOrNull()
                    ?.let { lyr -> mutex.withLock { state.lyrics[track.fileId] = lyr } }
            }
            completed += 1
        }

        val pinned = mutex.withLock {
            val list = mutableListOf<OfflineBundleRecord>()
            for (b in manifest.bundles) {
                val actualBytes = b.fileIds.sumOf { state.files[it]?.sizeBytes ?: 0L }
                val rec = OfflineBundleRecord(
                    bundleKey = b.bundleKey,
                    kind = b.kind,
                    title = b.title,
                    subtitle = b.subtitle,
                    coverUrl = b.coverUrl,
                    fileIds = b.fileIds,
                    totalBytes = if (actualBytes > 0) actualBytes else b.totalBytesEstimate,
                )
                state.bundles[b.bundleKey] = rec
                list += rec
            }
            enforceStorageBudgetLocked()
            persistIndexLocked()
            list
        }
        onProgress?.invoke(OfflineDownloadProgress(titleLabel, total, total, null))
        pinned
    }

    suspend fun unpinBundle(bundleKey: String) = mutex.withLock {
        state.bundles.remove(bundleKey)
        val stillPinned = state.bundles.values.flatMap { it.fileIds }.toSet()
        val toRemove = state.files.entries.filter { it.key !in stillPinned }.map { it.key }
        for (fid in toRemove) {
            state.files.remove(fid)?.let { File(audioDir, it.filename).delete() }
            state.lyrics.remove(fid)
        }
        persistIndexLocked()
    }

    suspend fun clearAllDownloads() = mutex.withLock {
        for (rec in state.files.values) File(audioDir, rec.filename).delete()
        state = OfflineIndexState()
        persistIndexLocked()
    }

    suspend fun storeLocalTrack(
        fileId: String,
        data: ByteArray,
        etag: String,
        ext: String = "opus",
        profile: MobileStreamProfile = MobileStreamProfile.HIGH,
    ) = mutex.withLock {
        val filename = "$fileId.$ext"
        File(audioDir, filename).writeBytes(data)
        state.files[fileId] = OfflineFileRecord(
            fileId = fileId,
            filename = filename,
            etag = etag,
            sizeBytes = data.size.toLong(),
            profile = profile,
            lastAccessedAtMs = System.currentTimeMillis(),
        )
        enforceStorageBudgetLocked()
        persistIndexLocked()
    }

    private fun enforceStorageBudgetLocked() {
        var used = state.files.values.sumOf { it.sizeBytes }
        if (used <= maxStorageBytes) return
        val pinnedIds = state.bundles.values.flatMap { it.fileIds }.toSet()
        val evictable = state.files.values
            .filter { it.fileId !in pinnedIds }
            .sortedBy { it.lastAccessedAtMs }
        for (rec in evictable) {
            if (used <= maxStorageBytes) break
            File(audioDir, rec.filename).delete()
            state.files.remove(rec.fileId)
            used -= rec.sizeBytes
        }
    }

    private fun persistIndexLocked() {
        runCatching {
            val tmp = File(baseDir, "offline-index.json.part")
            tmp.writeText(MuseJson.encodeToString(state))
            tmp.renameTo(indexFile)
        }
    }

    private fun fileExtension(profile: MobileStreamProfile, format: MobileAudioFormat?, rawFormat: String?): String {
        if (profile == MobileStreamProfile.ORIGINAL) {
            val lower = rawFormat.orEmpty().lowercase()
            return when {
                "flac" in lower -> "flac"
                "alac" in lower || "m4a" in lower -> "m4a"
                "wav" in lower -> "wav"
                "opus" in lower -> "opus"
                else -> "mp3"
            }
        }
        return (format ?: MobileAudioFormat.OPUS).ext
    }
}
