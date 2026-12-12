package com.muse360.music.automotive

import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.LibraryResult
import androidx.media3.session.MediaLibraryService
import androidx.media3.session.MediaSession
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import com.google.common.util.concurrent.SettableFuture
import com.muse360.music.MuseApplication
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Android Auto & Lock Screen Media3 MediaLibraryService:
 * Exposes a 4-tab automotive browse tree (`Home`, `Playlists`, `Radio`, `Offline`) backed directly
 * by local SQLite & OfflineDownloadManager plus Google Assistant voice search (`onSearch`).
 */
@OptIn(UnstableApi::class)
class MuseMediaLibraryService : MediaLibraryService() {
    private var mediaLibrarySession: MediaLibrarySession? = null
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        val appState = (application as MuseApplication).appState
        val callback = object : MediaLibrarySession.Callback {
            override fun onGetLibraryRoot(
                session: MediaLibrarySession,
                browser: MediaSession.ControllerInfo,
                params: LibraryParams?,
            ): ListenableFuture<LibraryResult<MediaItem>> {
                val root = browsableItem("root", "Muse Music", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED)
                return Futures.immediateFuture(LibraryResult.ofItem(root, params))
            }

            override fun onGetChildren(
                session: MediaLibrarySession,
                browser: MediaSession.ControllerInfo,
                parentId: String,
                page: Int,
                pageSize: Int,
                params: LibraryParams?,
            ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
                val ui = appState.uiState.value
                val items: List<MediaItem> = when (parentId) {
                    "root" -> listOf(
                        browsableItem("tab:home", "Home", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED),
                        browsableItem("tab:playlists", "Playlists", MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS),
                        browsableItem("tab:radio", "Live Radio", MediaMetadata.MEDIA_TYPE_FOLDER_RADIO_STATIONS),
                        browsableItem("tab:offline", "Offline", MediaMetadata.MEDIA_TYPE_FOLDER_ALBUMS),
                    )
                    "tab:home" -> buildList {
                        add(playableItem("action:liked", "Liked Songs", "${ui.stats.likedCount} songs"))
                        ui.albums.take(15).forEach { album ->
                            add(playableItem("album:${album.workId}", album.title, album.artistName))
                        }
                    }
                    "tab:playlists" -> ui.playlists.take(24).map { pl ->
                        playableItem("playlist:${pl.id}", pl.title, "${pl.trackCount} songs")
                    }
                    "tab:radio" -> ui.radioStations.take(24).map { st ->
                        playableItem("radio:${st.id}", st.name, st.country ?: "Live Radio")
                    }
                    "tab:offline" -> ui.offlineBundles.map { b ->
                        playableItem("bundle:${b.bundleKey}", b.title, "${b.fileIds.size} downloaded")
                    }
                    else -> emptyList()
                }
                return Futures.immediateFuture(LibraryResult.ofItemList(ImmutableList.copyOf(items), params))
            }

            override fun onAddMediaItems(
                mediaSession: MediaSession,
                controller: MediaSession.ControllerInfo,
                mediaItems: MutableList<MediaItem>,
            ): ListenableFuture<MutableList<MediaItem>> {
                val firstId = mediaItems.firstOrNull()?.mediaId ?: return Futures.immediateFuture(mediaItems)
                val future = SettableFuture.create<MutableList<MediaItem>>()
                serviceScope.launch {
                    runCatching {
                        val ui = appState.uiState.value
                        when {
                            firstId == "action:liked" -> withContext(Dispatchers.Main) { appState.playLikedSongs() }
                            firstId.startsWith("album:") -> {
                                val workId = firstId.removePrefix("album:")
                                val songs = appState.albumTracks(workId)
                                if (songs.isNotEmpty()) {
                                    withContext(Dispatchers.Main) { appState.player.playTracks(songs, 0) }
                                }
                            }
                            firstId.startsWith("playlist:") -> {
                                val plId = firstId.removePrefix("playlist:")
                                ui.playlists.firstOrNull { it.id == plId }?.let { pl ->
                                    withContext(Dispatchers.Main) { appState.playPlaylist(pl, 0) }
                                }
                            }
                            firstId.startsWith("radio:") -> {
                                val rId = firstId.removePrefix("radio:")
                                ui.radioStations.firstOrNull { it.id == rId }?.let { st ->
                                    withContext(Dispatchers.Main) { appState.player.playRadio(st) }
                                }
                            }
                            firstId.startsWith("bundle:") -> {
                                val bKey = firstId.removePrefix("bundle:")
                                ui.offlineBundles.firstOrNull { it.bundleKey == bKey }?.let { bundle ->
                                    val subset = ui.tracks.filter { it.fileId in bundle.fileIds }
                                    if (subset.isNotEmpty()) {
                                        withContext(Dispatchers.Main) { appState.player.playTracks(subset, 0) }
                                    }
                                }
                            }
                            firstId.startsWith("track:") -> {
                                val fid = firstId.removePrefix("track:")
                                ui.tracks.firstOrNull { it.fileId == fid }?.let { track ->
                                    withContext(Dispatchers.Main) { appState.player.playTracks(listOf(track), 0) }
                                }
                            }
                        }
                    }
                    future.set(mutableListOf())
                }
                return future
            }

            override fun onSearch(
                session: MediaLibrarySession,
                browser: MediaSession.ControllerInfo,
                query: String,
                params: LibraryParams?,
            ): ListenableFuture<LibraryResult<Void>> {
                val future = SettableFuture.create<LibraryResult<Void>>()
                serviceScope.launch {
                    val results = runCatching { appState.searchLocal(query) }.getOrNull()
                    val count = results?.tracks?.size ?: 0
                    withContext(Dispatchers.Main) {
                        session.notifySearchResultChanged(browser, query, count, params)
                    }
                    future.set(LibraryResult.ofVoid(params))
                }
                return future
            }

            override fun onGetSearchResult(
                session: MediaLibrarySession,
                browser: MediaSession.ControllerInfo,
                query: String,
                page: Int,
                pageSize: Int,
                params: LibraryParams?,
            ): ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> {
                val future = SettableFuture.create<LibraryResult<ImmutableList<MediaItem>>>()
                serviceScope.launch {
                    val results = runCatching { appState.searchLocal(query) }.getOrNull()
                    val items = results?.tracks.orEmpty().take(20).map { t ->
                        playableItem("track:${t.fileId}", t.title, t.artistName)
                    }
                    future.set(LibraryResult.ofItemList(ImmutableList.copyOf(items), params))
                }
                return future
            }
        }

        mediaLibrarySession = MediaLibrarySession.Builder(this, appState.player.exoPlayer, callback).build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaLibrarySession? = mediaLibrarySession

    override fun onDestroy() {
        serviceScope.cancel()
        mediaLibrarySession?.release()
        mediaLibrarySession = null
        super.onDestroy()
    }

    private fun browsableItem(id: String, title: String, mediaType: Int): MediaItem =
        MediaItem.Builder()
            .setMediaId(id)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(title)
                    .setIsBrowsable(true)
                    .setIsPlayable(false)
                    .setMediaType(mediaType)
                    .build(),
            )
            .build()

    private fun playableItem(id: String, title: String, subtitle: String): MediaItem =
        MediaItem.Builder()
            .setMediaId(id)
            .setMediaMetadata(
                MediaMetadata.Builder()
                    .setTitle(title)
                    .setArtist(subtitle)
                    .setIsBrowsable(false)
                    .setIsPlayable(true)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC)
                    .setExtras(Bundle())
                    .build(),
            )
            .build()
}
