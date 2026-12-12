package com.muse360.music.audio

import android.content.Context
import android.media.audiofx.Equalizer
import android.net.Uri
import android.speech.tts.TextToSpeech
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import com.muse360.music.model.ConnectAnnouncePayload
import com.muse360.music.model.ConnectionRoute
import com.muse360.music.model.CrossfadeMode
import com.muse360.music.model.EqualizerConfig
import com.muse360.music.model.LoudnessNormalizeMode
import com.muse360.music.model.MobileAudioFormat
import com.muse360.music.model.MobileStreamProfile
import com.muse360.music.model.OfflineScrobbleEntry
import com.muse360.music.model.PlayableItem
import com.muse360.music.model.PlaybackQueueState
import com.muse360.music.model.RepeatMode
import com.muse360.music.model.SignalPathSnapshot
import com.muse360.music.model.SleepTimerPreset
import com.muse360.music.model.SyncRadioStationDto
import com.muse360.music.model.SyncTrackDto
import com.muse360.music.network.MuseApiClient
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
import java.util.Locale
import java.util.UUID

data class AudioPlaybackUiState(
    val queueState: PlaybackQueueState = PlaybackQueueState(),
    val isPlaying: Boolean = false,
    val isBuffering: Boolean = false,
    val currentTimeSec: Double = 0.0,
    val durationSec: Double = 0.0,
    val volume: Double = 1.0,
    val muted: Boolean = false,
    val isPlayingOfflineFile: Boolean = false,
    val equalizerConfig: EqualizerConfig = EqualizerConfig(),
    val crossfadeMode: CrossfadeMode = CrossfadeMode.SWEET,
    val wifiProfile: MobileStreamProfile = MobileStreamProfile.ORIGINAL,
    val cellularProfile: MobileStreamProfile = MobileStreamProfile.HIGH,
    val activeRoute: ConnectionRoute = ConnectionRoute.LAN,
    val sleepTimerPreset: SleepTimerPreset = SleepTimerPreset.OFF,
    val sleepTimerRemainingSec: Int? = null,
    val errorMessage: String? = null,
    val outputRouteLabel: String = "Android Audio Output",
) {
    val currentItem: PlayableItem? get() = queueState.currentItem
    val progress: Double
        get() = if (durationSec > 0.0) (currentTimeSec / durationSec).coerceIn(0.0, 1.0) else 0.0

    val signalPath: SignalPathSnapshot
        get() {
            val item = currentItem
            val (source, isLosslessSource) = when (item) {
                is PlayableItem.Track -> item.track.qualityBadge to item.track.lossless
                is PlayableItem.Radio -> "LIVE ${item.station.codec ?: "STREAM"}${item.station.bitrate?.let { " ${it}k" } ?: ""}" to false
                null -> "Idle" to false
            }
            val effectiveProfile = if (activeRoute == ConnectionRoute.LAN) wifiProfile else cellularProfile
            val transport = when {
                item?.isLiveRadio == true -> "Live Stream"
                isPlayingOfflineFile -> "Offline · Local File"
                effectiveProfile == MobileStreamProfile.ORIGINAL -> "${activeRoute.label} · Direct"
                else -> "${activeRoute.label} · ${effectiveProfile.displayName}"
            }
            val gainDb = EqualizerConfig.computeLoudnessGainDb(
                mode = equalizerConfig.normalizeMode,
                analysis = item?.trackValue?.analysis,
                isSequentialAlbumContext = isSequentialAlbum(),
            )
            val loudness = if (equalizerConfig.normalizeMode == LoudnessNormalizeMode.OFF) {
                "Off"
            } else {
                String.format(Locale.US, "%+.1f dB (%s)", gainDb, equalizerConfig.normalizeMode.name.lowercase().replaceFirstChar { it.uppercase() })
            }
            val eqLabel = if (equalizerConfig.isFlat) "Flat (Bypass)" else "10-Band ${equalizerConfig.preset.displayName}"
            val bitPerfect = isLosslessSource &&
                (isPlayingOfflineFile || effectiveProfile == MobileStreamProfile.ORIGINAL) &&
                equalizerConfig.normalizeMode == LoudnessNormalizeMode.OFF &&
                equalizerConfig.isFlat
            return SignalPathSnapshot(
                sourceLabel = source,
                transportLabel = transport,
                loudnessLabel = loudness,
                eqLabel = eqLabel,
                outputRouteLabel = outputRouteLabel,
                isBitPerfect = bitPerfect,
            )
        }

    fun isSequentialAlbum(): Boolean {
        val curWork = currentItem?.trackValue?.workId ?: return false
        val idx = queueState.currentIndex
        val prevSame = idx > 0 && queueState.items.getOrNull(idx - 1)?.trackValue?.workId == curWork
        val nextSame = idx + 1 < queueState.items.size && queueState.items.getOrNull(idx + 1)?.trackValue?.workId == curWork
        return prevSame || nextSame
    }
}

/**
 * Pure Native AndroidX Media3 ExoPlayer Audiophile Audio Engine:
 * - Direct FLAC / Opus / AAC / MP3 / WAV / HLS playback with Bearer authentication
 * - Offline-first local file resolution
 * - 10-band Android Equalizer DSP + EBU R128 loudness gain + true-peak headroom safety
 * - Sweet Fades / Crossfade / Sleep Timer / TTS Announcement ducking
 */
@OptIn(UnstableApi::class)
class MuseAudioController(
    private val context: Context,
    private val apiClient: MuseApiClient,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val _state = MutableStateFlow(AudioPlaybackUiState())
    val state: StateFlow<AudioPlaybackUiState> = _state.asStateFlow()

    var localFileResolver: (suspend (String) -> File?)? = null
    var onScrobbleReady: ((OfflineScrobbleEntry) -> Unit)? = null
    var onStateChanged: (() -> Unit)? = null

    private var playSeq = 0
    private var scrobbledPlaySeq = -1
    private var activeDuckCount = 0
    private var sleepJob: Job? = null
    private var progressJob: Job? = null
    private var hardwareEq: Equalizer? = null
    private var tts: TextToSpeech? = null

    private val authOkHttpFactory = OkHttpDataSource.Factory(
        apiClient.httpClient.newBuilder()
            .addInterceptor { chain ->
                val token = currentBearerToken
                val req = if (!token.isNullOrBlank()) {
                    chain.request().newBuilder().header("Authorization", "Bearer $token").build()
                } else {
                    chain.request()
                }
                chain.proceed(req)
            }
            .build(),
    )

    @Volatile
    private var currentBearerToken: String? = null

    val exoPlayer: ExoPlayer = ExoPlayer.Builder(context.applicationContext)
        .setMediaSourceFactory(DefaultMediaSourceFactory(DefaultDataSource.Factory(context.applicationContext, authOkHttpFactory)))
        .setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build(),
            true,
        )
        .setHandleAudioBecomingNoisy(true)
        .build()

    init {
        exoPlayer.addListener(
            object : Player.Listener {
                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    _state.update { it.copy(isPlaying = isPlaying) }
                    onStateChanged?.invoke()
                }

                override fun onPlaybackStateChanged(playbackState: Int) {
                    val buffering = playbackState == Player.STATE_BUFFERING
                    _state.update { it.copy(isBuffering = buffering) }
                    if (playbackState == Player.STATE_READY) {
                        val durMs = exoPlayer.duration
                        if (durMs > 0 && durMs != C.TIME_UNSET) {
                            _state.update { it.copy(durationSec = durMs / 1000.0) }
                        }
                        attachHardwareEq()
                        applyDspAndGain()
                    }
                    if (playbackState == Player.STATE_ENDED) {
                        maybeEmitScrobble(forceComplete = true)
                        nextTrack(manual = false)
                    }
                    onStateChanged?.invoke()
                }

                override fun onPlayerError(error: PlaybackException) {
                    _state.update { it.copy(isPlaying = false, isBuffering = false, errorMessage = error.localizedMessage ?: "Playback failed") }
                    onStateChanged?.invoke()
                }
            },
        )

        progressJob = scope.launch {
            while (isActive) {
                if (exoPlayer.isPlaying) {
                    val pos = exoPlayer.currentPosition.coerceAtLeast(0L) / 1000.0
                    val dur = exoPlayer.duration.takeIf { it > 0 && it != C.TIME_UNSET }?.div(1000.0) ?: _state.value.durationSec
                    _state.update { it.copy(currentTimeSec = pos, durationSec = dur) }
                    if (dur > 20.0 && (pos >= dur * 0.5 || pos >= 120.0)) {
                        maybeEmitScrobble(forceComplete = false)
                    }
                }
                delay(500L)
            }
        }
    }

    fun playQueue(items: List<PlayableItem>, startIndex: Int = 0) {
        if (items.isEmpty()) return
        val idx = startIndex.coerceIn(0, items.lastIndex)
        _state.update {
            it.copy(
                queueState = it.queueState.copy(items = items, currentIndex = idx),
                errorMessage = null,
            )
        }
        startCurrentItem()
    }

    fun playTracks(tracks: List<SyncTrackDto>, startIndex: Int = 0) {
        playQueue(tracks.map { PlayableItem.Track(it) }, startIndex)
    }

    fun playRadio(station: SyncRadioStationDto) {
        playQueue(listOf(PlayableItem.Radio(station)), 0)
    }

    fun togglePlayPause() {
        if (exoPlayer.mediaItemCount == 0 && _state.value.currentItem != null) {
            startCurrentItem()
            return
        }
        if (exoPlayer.isPlaying) {
            exoPlayer.pause()
        } else {
            exoPlayer.play()
        }
    }

    fun pause() {
        exoPlayer.pause()
    }

    fun stop() {
        exoPlayer.stop()
        exoPlayer.clearMediaItems()
        _state.update {
            it.copy(
                isPlaying = false,
                isBuffering = false,
                currentTimeSec = 0.0,
                durationSec = 0.0,
                isPlayingOfflineFile = false,
            )
        }
        onStateChanged?.invoke()
    }

    fun seekTo(seconds: Double) {
        if (_state.value.currentItem?.isLiveRadio == true) return
        val clamped = seconds.coerceIn(0.0, _state.value.durationSec.takeIf { it > 0 } ?: seconds)
        exoPlayer.seekTo((clamped * 1000.0).toLong())
        _state.update { it.copy(currentTimeSec = clamped) }
        onStateChanged?.invoke()
    }

    fun nextTrack(manual: Boolean = true) {
        if (!manual && _state.value.sleepTimerPreset == SleepTimerPreset.END_OF_TRACK) {
            setSleepTimer(SleepTimerPreset.OFF)
            pause()
            return
        }
        val nextIdx = _state.value.queueState.nextIndex(manual = manual) ?: run {
            pause()
            return
        }
        _state.update { it.copy(queueState = it.queueState.copy(currentIndex = nextIdx)) }
        startCurrentItem()
    }

    fun previousTrack() {
        val prevIdx = _state.value.queueState.previousIndex(_state.value.currentTimeSec) ?: return
        if (prevIdx == _state.value.queueState.currentIndex && _state.value.currentTimeSec > 3.0) {
            seekTo(0.0)
            return
        }
        _state.update { it.copy(queueState = it.queueState.copy(currentIndex = prevIdx)) }
        startCurrentItem()
    }

    fun jumpToQueueIndex(index: Int) {
        if (index !in _state.value.queueState.items.indices) return
        _state.update { it.copy(queueState = it.queueState.copy(currentIndex = index)) }
        startCurrentItem()
    }

    fun playNext(item: PlayableItem) {
        val items = _state.value.queueState.items
        if (items.isEmpty()) {
            playQueue(listOf(item), 0)
            return
        }
        val next = items.toMutableList()
        val insertAt = (_state.value.queueState.currentIndex + 1).coerceAtMost(next.size)
        next.add(insertAt, item)
        _state.update { it.copy(queueState = it.queueState.copy(items = next)) }
    }

    fun appendToQueue(item: PlayableItem) {
        val items = _state.value.queueState.items
        if (items.isEmpty()) {
            playQueue(listOf(item), 0)
            return
        }
        _state.update { it.copy(queueState = it.queueState.copy(items = items + item)) }
    }

    fun moveQueueItem(from: Int, to: Int) {
        _state.update { it.copy(queueState = it.queueState.move(from, to)) }
    }

    fun removeQueueItem(index: Int) {
        val (updated, removedCurrent) = _state.value.queueState.removeAt(index)
        _state.update { it.copy(queueState = updated) }
        if (updated.items.isEmpty()) stop() else if (removedCurrent) startCurrentItem()
    }

    fun toggleShuffle() {
        _state.update { it.copy(queueState = it.queueState.copy(shuffle = !it.queueState.shuffle)) }
    }

    fun cycleRepeatMode() {
        _state.update { it.copy(queueState = it.queueState.copy(repeatMode = it.queueState.repeatMode.next())) }
    }

    fun setVolume(volume: Double) {
        _state.update { it.copy(volume = volume.coerceIn(0.0, 1.0)) }
        applyDspAndGain()
        onStateChanged?.invoke()
    }

    fun setMuted(muted: Boolean) {
        _state.update { it.copy(muted = muted) }
        applyDspAndGain()
        onStateChanged?.invoke()
    }

    fun updateEqualizer(config: EqualizerConfig) {
        _state.update { it.copy(equalizerConfig = config) }
        applyDspAndGain()
    }

    fun setCrossfadeMode(mode: CrossfadeMode) {
        _state.update { it.copy(crossfadeMode = mode) }
    }

    fun setStreamingProfiles(wifi: MobileStreamProfile, cellular: MobileStreamProfile) {
        _state.update { it.copy(wifiProfile = wifi, cellularProfile = cellular) }
    }

    fun setActiveRoute(route: ConnectionRoute) {
        _state.update { it.copy(activeRoute = route) }
    }

    fun setSleepTimer(preset: SleepTimerPreset) {
        sleepJob?.cancel()
        sleepJob = null
        val mins = preset.minutes
        if (mins == null) {
            _state.update { it.copy(sleepTimerPreset = preset, sleepTimerRemainingSec = null) }
            return
        }
        _state.update { it.copy(sleepTimerPreset = preset, sleepTimerRemainingSec = mins * 60) }
        sleepJob = scope.launch {
            var remaining = mins * 60
            while (remaining > 0 && isActive) {
                delay(1_000L)
                remaining -= 1
                _state.update { it.copy(sleepTimerRemainingSec = remaining) }
            }
            if (isActive) {
                _state.update { it.copy(sleepTimerPreset = SleepTimerPreset.OFF, sleepTimerRemainingSec = null) }
                pause()
            }
        }
    }

    fun handleRemoteAnnouncement(announce: ConnectAnnouncePayload) {
        activeDuckCount += 1
        applyDspAndGain()
        val text = announce.text?.trim()?.takeIf { it.isNotEmpty() }
        val durationMs = if (text != null) {
            speakTts(text)
            ((text.split(Regex("\\s+")).size * 480L) + 1200L).coerceIn(2200L, 18_000L)
        } else {
            2000L
        }
        scope.launch {
            delay(durationMs)
            activeDuckCount = (activeDuckCount - 1).coerceAtLeast(0)
            applyDspAndGain()
        }
    }

    private fun speakTts(text: String) {
        if (tts == null) {
            tts = TextToSpeech(context.applicationContext) { status ->
                if (status == TextToSpeech.SUCCESS) {
                    tts?.language = Locale.getDefault()
                    tts?.speak(text, TextToSpeech.QUEUE_ADD, null, "muse-ann-${System.currentTimeMillis()}")
                }
            }
        } else {
            tts?.speak(text, TextToSpeech.QUEUE_ADD, null, "muse-ann-${System.currentTimeMillis()}")
        }
    }

    private fun startCurrentItem() {
        val item = _state.value.currentItem ?: return
        playSeq += 1
        val seq = playSeq
        _state.update {
            it.copy(
                isBuffering = true,
                currentTimeSec = 0.0,
                durationSec = item.durationSec,
                errorMessage = null,
            )
        }

        scope.launch {
            currentBearerToken = apiClient.currentSession()?.accessToken
            var offlineFile = false
            val uri: Uri? = when (item) {
                is PlayableItem.Track -> {
                    val local = localFileResolver?.invoke(item.track.fileId)
                    if (local != null && local.exists()) {
                        offlineFile = true
                        Uri.fromFile(local)
                    } else {
                        val st = _state.value
                        val profile = if (st.activeRoute == ConnectionRoute.LAN) st.wifiProfile else st.cellularProfile
                        val url = apiClient.streamUrl(item.track.fileId, profile, MobileAudioFormat.OPUS)
                        url?.let { Uri.parse(it) }
                    }
                }
                is PlayableItem.Radio -> {
                    val url = apiClient.absoluteUrl(item.station.proxyUrl) ?: item.station.streamUrl
                    Uri.parse(url)
                }
            }
            if (seq != playSeq) return@launch
            if (uri == null) {
                _state.update { it.copy(isBuffering = false, isPlaying = false, errorMessage = "Unable to resolve stream URL") }
                return@launch
            }

            _state.update { it.copy(isPlayingOfflineFile = offlineFile) }
            val mediaItem = MediaItem.Builder()
                .setMediaId(item.id)
                .setUri(uri)
                .setMediaMetadata(
                    MediaMetadata.Builder()
                        .setTitle(item.title)
                        .setArtist(item.subtitle)
                        .setAlbumTitle(item.albumTitle)
                        .build(),
                )
                .build()
            exoPlayer.setMediaItem(mediaItem)
            exoPlayer.prepare()
            applyDspAndGain()
            exoPlayer.play()
        }
    }

    private fun maybeEmitScrobble(forceComplete: Boolean) {
        if (scrobbledPlaySeq == playSeq) return
        val track = _state.value.currentItem?.trackValue ?: return
        val listenedMs = (_state.value.currentTimeSec * 1000.0).toInt()
        if (!forceComplete && listenedMs < 20_000) return
        scrobbledPlaySeq = playSeq
        onScrobbleReady?.invoke(
            OfflineScrobbleEntry(
                playId = "and_${UUID.randomUUID().toString().replace("-", "").take(16)}",
                fileId = track.fileId,
                listenedMs = listenedMs.coerceAtLeast(1000),
                durationMs = track.durationMs ?: (_state.value.durationSec * 1000.0).toInt(),
                title = track.title,
                artistName = track.artistName,
                albumTitle = track.albumTitle,
            ),
        )
    }

    private fun attachHardwareEq() {
        val sessionId = exoPlayer.audioSessionId
        if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId == 0) return
        if (hardwareEq != null) return
        runCatching {
            hardwareEq = Equalizer(0, sessionId).apply { enabled = true }
        }
    }

    private fun applyDspAndGain() {
        val st = _state.value
        val gainDb = EqualizerConfig.computeLoudnessGainDb(
            mode = st.equalizerConfig.normalizeMode,
            analysis = st.currentItem?.trackValue?.analysis,
            isSequentialAlbumContext = st.isSequentialAlbum(),
        )
        val linear = EqualizerConfig.dbToLinear(gainDb).coerceIn(0.05f, 1.0f) * (if (st.muted) 0f else st.volume.toFloat())
        val finalVol = if (activeDuckCount > 0) (linear * 0.2f).coerceAtLeast(0.02f) else linear
        exoPlayer.volume = finalVol.coerceIn(0f, 1f)

        val eq = hardwareEq ?: return
        runCatching {
            val bands = eq.numberOfBands.toInt()
            if (bands <= 0) return
            val range = eq.bandLevelRange
            val minMb = range[0].toInt()
            val maxMb = range[1].toInt()
            eq.enabled = !st.equalizerConfig.isFlat
            for (b in 0 until bands) {
                val mappedIdx = ((b.toDouble() / bands) * 10).toInt().coerceIn(0, 9)
                val targetMb = (st.equalizerConfig.gainsDb[mappedIdx] * 100.0).toInt().coerceIn(minMb, maxMb)
                eq.setBandLevel(b.toShort(), targetMb.toShort())
            }
        }
    }

    fun release() {
        sleepJob?.cancel()
        progressJob?.cancel()
        runCatching { hardwareEq?.release() }
        hardwareEq = null
        runCatching { tts?.shutdown() }
        tts = null
        exoPlayer.release()
    }
}
