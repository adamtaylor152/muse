package com.muse360.music

import android.app.Application
import android.os.Build
import com.muse360.music.audio.MuseAudioController
import com.muse360.music.database.DeltaSyncEngine
import com.muse360.music.database.LocalSearchResults
import com.muse360.music.database.OfflineBundleRecord
import com.muse360.music.database.OfflineDownloadManager
import com.muse360.music.database.OfflineDownloadProgress
import com.muse360.music.database.SQLiteLibraryStore
import com.muse360.music.database.TrackQualityFilter
import com.muse360.music.model.BatchOfflineManifestItemRequest
import com.muse360.music.model.ConnectCommandPayload
import com.muse360.music.model.ConnectTrackDto
import com.muse360.music.model.ConnectionRoute
import com.muse360.music.model.JamSessionDto
import com.muse360.music.model.LibraryStatsSnapshot
import com.muse360.music.model.LyricsApiResponse
import com.muse360.music.model.MergedPlayerDto
import com.muse360.music.model.MobileAudioFormat
import com.muse360.music.model.MobilePairingPayload
import com.muse360.music.model.MobilePlatform
import com.muse360.music.model.MobileStreamProfile
import com.muse360.music.model.MuseSseMessage
import com.muse360.music.model.OfflineScrobbleEntry
import com.muse360.music.model.PairingUriParser
import com.muse360.music.model.PlayableItem
import com.muse360.music.model.RadioDirectoryStationDto
import com.muse360.music.model.StoredServerSession
import com.muse360.music.model.SyncAlbumDto
import com.muse360.music.model.SyncArtistDto
import com.muse360.music.model.SyncPlaylistDto
import com.muse360.music.model.SyncRadioStationDto
import com.muse360.music.model.SyncTrackDto
import com.muse360.music.network.MuseApiClient
import com.muse360.music.network.MuseEventStream
import com.muse360.music.sync.MuseSyncWorker
import com.muse360.music.widget.MuseWidgetProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.io.File
import java.util.UUID

data class MuseUiState(
    val session: StoredServerSession? = null,
    val activeRoute: ConnectionRoute = ConnectionRoute.OFFLINE,
    val isSyncing: Boolean = false,
    val lastSyncError: String? = null,
    val stats: LibraryStatsSnapshot = LibraryStatsSnapshot(),
    val tracks: List<SyncTrackDto> = emptyList(),
    val albums: List<SyncAlbumDto> = emptyList(),
    val artists: List<SyncArtistDto> = emptyList(),
    val playlists: List<SyncPlaylistDto> = emptyList(),
    val likedFileIds: Set<String> = emptySet(),
    val radioStations: List<SyncRadioStationDto> = emptyList(),
    val offlineBundles: List<OfflineBundleRecord> = emptyList(),
    val downloadedFileIds: Set<String> = emptySet(),
    val offlineUsedBytes: Long = 0L,
    val downloadProgress: OfflineDownloadProgress? = null,
    val downloadProfile: MobileStreamProfile = MobileStreamProfile.HIGH,
    val downloadFormat: MobileAudioFormat = MobileAudioFormat.OPUS,
    val downloadWifiOnly: Boolean = true,
    val maxOfflineGb: Int = 4,
    val players: List<MergedPlayerDto> = emptyList(),
    val jams: List<JamSessionDto> = emptyList(),
    val activeJam: JamSessionDto? = null,
    val toastMessage: String? = null,
) {
    val isSignedIn: Boolean get() = session != null
}

class MuseApplication : Application() {
    lateinit var appState: MuseAppState
        private set

    override fun onCreate() {
        super.onCreate()
        appState = MuseAppState(this)
        appState.bootstrap()
    }
}

class MuseAppState(private val app: Application) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val sessionStore = AndroidSessionStore(app)
    val apiClient = MuseApiClient(sessionStore)
    val player = MuseAudioController(app, apiClient)
    val lanDiscovery = LanServerDiscovery(app)
    private val eventStream = MuseEventStream(apiClient)

    private val _uiState = MutableStateFlow(MuseUiState())
    val uiState: StateFlow<MuseUiState> = _uiState.asStateFlow()

    private var store: SQLiteLibraryStore? = null
    private var syncEngine: DeltaSyncEngine? = null
    private var offlineManager: OfflineDownloadManager? = null
    private var connectHeartbeatJob: Job? = null
    private var lastConnectSyncMs: Long = 0L

    val clientDeviceId: String = loadOrCreateClientDeviceId()
    val selfConnectPlayerId: String get() = "connect:$clientDeviceId"

    init {
        player.localFileResolver = { fileId -> offlineManager?.localAudioFile(fileId) }
        player.onScrobbleReady = { entry -> scope.launch { handleCompletedPlay(entry) } }
        player.onStateChanged = {
            MuseWidgetProvider.updateAllWidgets(app)
            val now = System.currentTimeMillis()
            if (now - lastConnectSyncMs >= 2000L && _uiState.value.isSignedIn) {
                lastConnectSyncMs = now
                scope.launch { registerSelfOnConnect() }
            }
        }
    }

    fun bootstrap() {
        scope.launch {
            val saved = apiClient.currentSession()
            if (saved != null) {
                attachSession(saved)
                syncNow()
            }
        }
    }

    fun handleDeepLink(rawUrl: String) {
        val parsed = PairingUriParser.parse(rawUrl) ?: return
        scope.launch { redeemPairing(parsed) }
    }

    suspend fun redeemPairing(payload: MobilePairingPayload) {
        runCatching {
            val saved = apiClient.redeemPairing(
                payload = payload,
                clientDeviceId = clientDeviceId,
                deviceName = Build.MODEL ?: "Android Device",
                platform = MobilePlatform.ANDROID,
            )
            attachSession(saved)
            showToast("Paired with ${saved.serverName}")
            syncNow()
        }.onFailure { err ->
            showToast(err.message ?: "Pairing failed")
        }
    }

    suspend fun login(baseUrl: String, username: String, password: String): Result<Unit> = runCatching {
        val saved = apiClient.login(
            baseUrl = baseUrl,
            username = username,
            password = password,
            clientDeviceId = clientDeviceId,
            deviceName = Build.MODEL ?: "Android Device",
            platform = MobilePlatform.ANDROID,
        )
        attachSession(saved)
        showToast("Connected to ${saved.serverName}")
        syncNow()
    }

    fun signOut() {
        scope.launch {
            connectHeartbeatJob?.cancel()
            connectHeartbeatJob = null
            eventStream.stop()
            apiClient.unregisterConnectClient(clientDeviceId)
            MuseSyncWorker.cancel(app)
            player.stop()
            MuseWidgetProvider.updateAllWidgets(app)
            apiClient.signOut()
            store?.close()
            store = null
            syncEngine = null
            offlineManager = null
            _uiState.value = MuseUiState()
        }
    }

    private suspend fun attachSession(saved: StoredServerSession) {
        store?.close()
        val localStore = SQLiteLibraryStore(app, saved.serverId)
        store = localStore
        syncEngine = DeltaSyncEngine(apiClient, localStore)
        val offlineDir = File(app.filesDir, "offline-${saved.serverId.replace(Regex("[^a-zA-Z0-9_-]"), "_")}")
        offlineManager = OfflineDownloadManager(offlineDir)
        _uiState.update { it.copy(session = saved) }
        reloadLocalCache()
        reloadOfflineState()
        val route = apiClient.refreshRoute()
        _uiState.update { it.copy(activeRoute = route) }
        player.setActiveRoute(route)
        MuseSyncWorker.schedule(app, wifiOnly = _uiState.value.downloadWifiOnly)
        startRealtimeServices()
    }

    private fun startRealtimeServices() {
        connectHeartbeatJob?.cancel()
        eventStream.start(scope) { msg ->
            scope.launch { handleSseMessage(msg) }
        }
        connectHeartbeatJob = scope.launch {
            while (isActive) {
                registerSelfOnConnect()
                refreshPlayersAndJams()
                delay(12_000L)
            }
        }
    }

    fun refreshPlayersAndJams() {
        if (!_uiState.value.isSignedIn) return
        scope.launch {
            runCatching { apiClient.fetchPlayers() }.getOrNull()?.let { list ->
                _uiState.update { it.copy(players = list) }
            }
            runCatching { apiClient.fetchJams() }.getOrNull()?.let { jamList ->
                _uiState.update { cur ->
                    val active = cur.activeJam?.let { a -> jamList.firstOrNull { it.code == a.code } }
                    cur.copy(jams = jamList, activeJam = active)
                }
            }
        }
    }

    fun discoverPlayers() {
        scope.launch {
            runCatching { apiClient.discoverPlayers(2500) }
                .onSuccess { list ->
                    _uiState.update { it.copy(players = list) }
                    showToast("Found ${list.size} speaker${if (list.size == 1) "" else "s"}")
                }
                .onFailure { showToast(it.message ?: "Speaker scan failed") }
        }
    }

    fun transferPlayback(target: MergedPlayerDto) {
        val queueDtos = currentQueueAsConnectTracks()
        if (queueDtos.isEmpty()) return
        val audio = player.state.value
        scope.launch {
            runCatching {
                apiClient.sendPlayerCommand(
                    target.id,
                    ConnectCommandPayload(
                        action = "play",
                        queue = queueDtos,
                        queueIndex = audio.queueState.currentIndex,
                        positionSec = audio.currentTimeSec,
                    ),
                )
                player.pause()
                showToast("Transferred playback to ${target.name}")
                refreshPlayersAndJams()
            }.onFailure { showToast(it.message ?: "Transfer failed") }
        }
    }

    fun sendSpeakerAction(playerId: String, command: ConnectCommandPayload) {
        scope.launch {
            runCatching {
                apiClient.sendPlayerCommand(playerId, command)
                refreshPlayersAndJams()
            }.onFailure { showToast(it.message ?: "Speaker command failed") }
        }
    }

    fun sendAnnouncement(playerId: String, text: String, volume: Double = 0.75) {
        scope.launch {
            val clean = text.trim()
            runCatching {
                apiClient.sendPlayerAnnouncement(playerId, clean.ifEmpty { null }, clean.isEmpty(), volume)
                showToast(if (clean.isEmpty()) "Chime sent!" else "Announcement sent!")
            }.onFailure { showToast(it.message ?: "Announcement failed") }
        }
    }

    fun startJam() {
        val audio = player.state.value
        scope.launch {
            runCatching {
                val created = apiClient.createJam(
                    title = "${Build.MODEL ?: "Android"} Jam",
                    targetPlayerId = selfConnectPlayerId,
                    queue = currentQueueAsConnectTracks(),
                    queueIndex = audio.queueState.currentIndex,
                    playing = audio.isPlaying,
                    positionSec = audio.currentTimeSec,
                )
                _uiState.update { it.copy(activeJam = created) }
                refreshPlayersAndJams()
                showToast("Muse Jam started — Code ${created.code}")
            }.onFailure { showToast(it.message ?: "Could not start Jam") }
        }
    }

    fun joinJam(code: String) {
        scope.launch {
            runCatching {
                val joined = apiClient.joinJam(code)
                _uiState.update { it.copy(activeJam = joined) }
                refreshPlayersAndJams()
                showToast("Joined Jam ${joined.code}")
            }.onFailure { showToast(it.message ?: "Could not join Jam") }
        }
    }

    fun leaveOrEndJam() {
        val jam = _uiState.value.activeJam ?: return
        scope.launch {
            runCatching { apiClient.endJam(jam.code) }
            _uiState.update { it.copy(activeJam = null) }
            refreshPlayersAndJams()
            showToast("Left Muse Jam")
        }
    }

    private suspend fun registerSelfOnConnect() {
        if (!_uiState.value.isSignedIn) return
        val audio = player.state.value
        val queueDtos = currentQueueAsConnectTracks()
        val curDto = queueDtos.getOrNull(audio.queueState.currentIndex)
        val stateStr = if (audio.currentItem == null) "idle" else if (audio.isPlaying) "playing" else "paused"
        runCatching {
            apiClient.registerConnectClient(
                clientId = clientDeviceId,
                name = Build.MODEL ?: "Android Device",
                deviceType = "mobile",
                state = stateStr,
                volume = audio.volume,
                muted = audio.muted,
                currentTrack = curDto,
                positionSec = audio.currentTimeSec,
                durationSec = audio.durationSec,
                queue = queueDtos,
                queueIndex = audio.queueState.currentIndex,
            )
            lastConnectSyncMs = System.currentTimeMillis()
        }
    }

    private suspend fun handleSseMessage(msg: MuseSseMessage) {
        when (msg) {
            MuseSseMessage.PlayersUpdated -> refreshPlayersAndJams()
            is MuseSseMessage.JamUpdated -> refreshPlayersAndJams()
            is MuseSseMessage.ConnectAnnounce -> {
                if (msg.targetClientId != clientDeviceId) return
                player.handleRemoteAnnouncement(msg.announce)
                showToast(msg.announce.text?.takeIf { it.isNotBlank() }?.let { "Announcement: $it" } ?: "Home Chime Announcement")
            }
            is MuseSseMessage.ConnectCommand -> {
                if (msg.targetClientId != clientDeviceId) return
                executeRemoteConnectCommand(msg.command, msg.fromUser)
            }
        }
    }

    private suspend fun executeRemoteConnectCommand(cmd: ConnectCommandPayload, fromUser: String?) {
        when (cmd.action.lowercase()) {
            "pause" -> player.pause()
            "resume" -> if (!player.state.value.isPlaying) player.togglePlayPause()
            "stop" -> player.stop()
            "next" -> player.nextTrack(manual = true)
            "prev", "previous" -> player.previousTrack()
            "seek" -> cmd.positionSec?.let { player.seekTo(it) }
            "volume" -> cmd.volume?.let { player.setVolume(it) }
            "mute" -> cmd.muted?.let { player.setMuted(it) }
            "play", "transfer" -> {
                val remoteQueue = cmd.queue
                if (!remoteQueue.isNullOrEmpty()) {
                    val resolved = remoteQueue.mapNotNull { it.fileId?.let { fid -> store?.fetchTrack(fid) } }
                    if (resolved.isNotEmpty()) {
                        val idx = (cmd.queueIndex ?: 0).coerceIn(0, resolved.lastIndex)
                        player.playTracks(resolved, idx)
                        cmd.positionSec?.takeIf { it > 1.0 }?.let { pos ->
                            scope.launch {
                                delay(400L)
                                player.seekTo(pos)
                            }
                        }
                        if (!fromUser.isNullOrBlank()) showToast("Playback transferred by $fromUser")
                    }
                } else if (!player.state.value.isPlaying) {
                    player.togglePlayPause()
                }
            }
        }
        registerSelfOnConnect()
    }

    private fun currentQueueAsConnectTracks(): List<ConnectTrackDto> =
        player.state.value.queueState.items.map { item ->
            when (item) {
                is PlayableItem.Track -> ConnectTrackDto(
                    key = "file:${item.track.fileId}",
                    fileId = item.track.fileId,
                    streamUrl = item.track.streamPath,
                    title = item.track.title,
                    artist = item.track.artistName,
                    album = item.track.albumTitle,
                    coverUrl = item.track.coverUrl,
                    durationMs = item.track.durationMs,
                )
                is PlayableItem.Radio -> ConnectTrackDto(
                    key = "radio:${item.station.id}",
                    fileId = null,
                    streamUrl = item.station.proxyUrl,
                    title = item.station.name,
                    artist = item.station.country ?: "Live Radio",
                    album = "Internet Radio",
                    coverUrl = item.station.favicon,
                    durationMs = null,
                )
            }
        }

    fun syncNow() {
        if (syncEngine == null || _uiState.value.isSyncing) return
        scope.launch { syncNowSuspending() }
    }

    suspend fun syncNowSuspending(): Boolean {
        if (syncEngine == null) {
            val saved = apiClient.currentSession() ?: return true
            attachSession(saved)
        }
        val engine = syncEngine ?: return true
        if (_uiState.value.isSyncing) return true
        _uiState.update { it.copy(isSyncing = true, lastSyncError = null) }
        val route = apiClient.refreshRoute()
        _uiState.update { it.copy(activeRoute = route) }
        player.setActiveRoute(route)
        val ok = runCatching {
            engine.syncNow()
            reloadLocalCache()
        }.onFailure { err ->
            _uiState.update { it.copy(lastSyncError = err.message ?: "Sync failed") }
        }.isSuccess
        _uiState.update { it.copy(isSyncing = false) }
        return ok
    }

    suspend fun reloadLocalCache() {
        val s = store ?: return
        val stats = s.stats()
        val tracks = s.fetchTracks(TrackQualityFilter.ALL, 300)
        val albums = s.fetchAlbums(200)
        val artists = s.fetchArtists(200)
        val playlists = s.fetchPlaylists(100)
        val liked = s.fetchLikedFileIds()
        val radio = s.fetchRadioStations(100)
        _uiState.update {
            it.copy(
                stats = stats,
                tracks = tracks,
                albums = albums,
                artists = artists,
                playlists = playlists,
                likedFileIds = liked,
                radioStations = radio,
            )
        }
    }

    suspend fun reloadOfflineState() {
        val mgr = offlineManager ?: return
        _uiState.update {
            it.copy(
                offlineBundles = mgr.pinnedBundles(),
                downloadedFileIds = mgr.downloadedFileIds(),
                offlineUsedBytes = mgr.totalUsedBytes(),
            )
        }
    }

    fun toggleLike(track: SyncTrackDto) {
        scope.launch {
            val nextLiked = track.fileId !in _uiState.value.likedFileIds
            _uiState.update {
                val nextSet = if (nextLiked) it.likedFileIds + track.fileId else it.likedFileIds - track.fileId
                it.copy(likedFileIds = nextSet)
            }
            store?.setTrackLikedOptimistic(track.fileId, nextLiked)
            runCatching {
                apiClient.setTrackLiked(track, nextLiked)
                reloadLocalCache()
                showToast(if (nextLiked) "Added to Liked Songs" else "Removed from Liked Songs")
            }.onFailure { err ->
                _uiState.update {
                    val rev = if (nextLiked) it.likedFileIds - track.fileId else it.likedFileIds + track.fileId
                    it.copy(likedFileIds = rev)
                }
                store?.setTrackLikedOptimistic(track.fileId, !nextLiked)
                showToast(err.message ?: "Could not update like")
            }
        }
    }

    suspend fun albumTracks(workId: String): List<SyncTrackDto> =
        store?.fetchTracksForAlbum(workId) ?: emptyList()

    suspend fun searchLocal(query: String): LocalSearchResults =
        store?.search(query) ?: LocalSearchResults()

    fun playPlaylist(playlist: SyncPlaylistDto, startIndex: Int = 0) {
        scope.launch {
            val s = store ?: return@launch
            val resolved = playlist.tracks.mapNotNull { pt -> pt.fileId?.let { s.fetchTrack(it) } }
            if (resolved.isNotEmpty()) {
                player.playTracks(resolved, startIndex.coerceIn(0, resolved.lastIndex))
            } else {
                showToast("No playable local tracks in this playlist yet.")
            }
        }
    }

    fun playLikedSongs() {
        val liked = _uiState.value.tracks.filter { it.fileId in _uiState.value.likedFileIds }
        if (liked.isNotEmpty()) {
            player.playTracks(liked, 0)
        } else {
            showToast("No Liked Songs synced yet.")
        }
    }

    fun toggleSaveRadioStation(station: RadioDirectoryStationDto) {
        scope.launch {
            val existing = _uiState.value.radioStations.firstOrNull { it.streamUrl == station.streamUrl }
            runCatching {
                if (existing != null) {
                    apiClient.deleteRadioStation(existing.id)
                    store?.deleteRadioStationLocal(existing.id)
                    showToast("Removed ${station.name}")
                } else {
                    val saved = apiClient.saveRadioStation(station)
                    store?.saveRadioStationLocal(saved)
                    showToast("Saved ${station.name}")
                }
                reloadLocalCache()
            }.onFailure { err ->
                showToast(err.message ?: "Radio update failed")
            }
        }
    }

    suspend fun fetchLyricsWithOfflineFallback(track: SyncTrackDto): Pair<LyricsApiResponse?, Int> {
        val localOffset = store?.fetchLyricOffset(track.fileId) ?: 0
        val remote = runCatching {
            apiClient.fetchLyrics(track.artistName, track.title, track.fileId, track.albumTitle)
        }.getOrNull()
        val resolved = remote ?: offlineManager?.cachedLyrics(track.fileId)
        val effOffset = resolved?.offsetMs ?: localOffset
        return resolved to effOffset
    }

    suspend fun saveLyricOffset(fileId: String, offsetMs: Int) {
        store?.saveLyricOffsetLocal(fileId, offsetMs)
        runCatching { apiClient.saveLyricOffset(fileId, offsetMs) }
    }

    fun pinOffline(items: List<BatchOfflineManifestItemRequest>) {
        val mgr = offlineManager ?: return
        if (_uiState.value.downloadWifiOnly && _uiState.value.activeRoute == ConnectionRoute.WAN) {
            showToast("Wi-Fi Only Downloads enabled — disable in Downloads to use cellular/WAN.")
            return
        }
        scope.launch {
            runCatching {
                val pinned = mgr.pinBundles(items, apiClient) { prog ->
                    _uiState.update { it.copy(downloadProgress = prog) }
                }
                _uiState.update { it.copy(downloadProgress = null) }
                reloadOfflineState()
                pinned.firstOrNull()?.let { showToast("Downloaded ${it.title} (${it.fileIds.size} tracks)") }
            }.onFailure { err ->
                _uiState.update { it.copy(downloadProgress = null) }
                showToast(err.message ?: "Offline download failed")
            }
        }
    }

    fun unpinOffline(bundleKey: String) {
        scope.launch {
            offlineManager?.unpinBundle(bundleKey)
            reloadOfflineState()
            showToast("Removed offline download")
        }
    }

    fun clearOfflineDownloads() {
        scope.launch {
            offlineManager?.clearAllDownloads()
            reloadOfflineState()
            showToast("Cleared offline downloads")
        }
    }

    fun updateOfflinePreferences(
        profile: MobileStreamProfile = _uiState.value.downloadProfile,
        format: MobileAudioFormat = _uiState.value.downloadFormat,
        wifiOnly: Boolean = _uiState.value.downloadWifiOnly,
        maxGb: Int = _uiState.value.maxOfflineGb,
    ) {
        _uiState.update {
            it.copy(
                downloadProfile = profile,
                downloadFormat = format,
                downloadWifiOnly = wifiOnly,
                maxOfflineGb = maxGb,
            )
        }
        scope.launch {
            offlineManager?.setPreferences(profile, format, wifiOnly, maxGb)
            reloadOfflineState()
        }
    }

    private suspend fun handleCompletedPlay(entry: OfflineScrobbleEntry) {
        val s = store ?: return
        s.enqueueScrobble(entry)
        syncEngine?.flushOutbox()
        _uiState.update { it.copy(stats = s.stats()) }
    }

    fun showToast(message: String) {
        _uiState.update { it.copy(toastMessage = message) }
        scope.launch {
            delay(2600L)
            _uiState.update { if (it.toastMessage == message) it.copy(toastMessage = null) else it }
        }
    }

    private fun loadOrCreateClientDeviceId(): String {
        val prefs = app.getSharedPreferences("muse_device", Application.MODE_PRIVATE)
        prefs.getString("client_device_id", null)?.takeIf { it.isNotBlank() }?.let { return it }
        val fresh = "and-${UUID.randomUUID().toString().lowercase()}"
        prefs.edit().putString("client_device_id", fresh).apply()
        return fresh
    }
}
