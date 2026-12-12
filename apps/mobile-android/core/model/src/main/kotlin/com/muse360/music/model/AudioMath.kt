package com.muse360.music.model

import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.sin

enum class EqPreset(val displayName: String, val gainsDb: List<Double>) {
    FLAT("Flat", listOf(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
    BASS_BOOST("Bass Boost", listOf(5.0, 4.5, 3.5, 2.0, 0.5, 0.0, 0.0, 0.5, 1.0, 1.5)),
    VOCAL_CLARITY("Vocal Clarity", listOf(-2.0, -1.5, -0.5, 1.0, 2.5, 3.5, 3.0, 1.5, 0.5, 0.0)),
    LATE_NIGHT("Late Night", listOf(2.5, 2.0, 1.0, 0.5, 0.0, -0.5, -1.0, -1.5, -2.0, -2.5)),
    STUDIO("Studio", listOf(1.0, 0.5, 0.0, -0.5, 0.0, 0.5, 1.0, 1.5, 1.5, 1.0)),
    CUSTOM("Custom", listOf(0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)),
}

enum class LoudnessNormalizeMode(val displayName: String) {
    OFF("Off (Bit-Perfect)"),
    AUTO("Smart Auto (-14 LUFS)"),
    TRACK("Track Gain (-14 LUFS)"),
    ALBUM("Album Gain (-14 LUFS)"),
}

enum class CrossfadeMode(val displayName: String, val fixedSec: Double?) {
    OFF("Off (Gapless)", 0.0),
    SWEET("Sweet Fades (Adaptive)", null),
    SEC_2("2s Crossfade", 2.0),
    SEC_4("4s Crossfade", 4.0),
    SEC_6("6s Crossfade", 6.0),
    SEC_8("8s Crossfade", 8.0),
}

enum class RepeatMode {
    OFF, ALL, ONE;

    fun next(): RepeatMode = when (this) {
        OFF -> ALL
        ALL -> ONE
        ONE -> OFF
    }
}

enum class SleepTimerPreset(val label: String, val minutes: Int?) {
    OFF("Off", null),
    MIN_15("15 min", 15),
    MIN_30("30 min", 30),
    MIN_45("45 min", 45),
    MIN_60("60 min", 60),
    END_OF_TRACK("End of Track", null),
}

data class EqualizerConfig(
    val preset: EqPreset = EqPreset.FLAT,
    val gainsDb: List<Double> = EqPreset.FLAT.gainsDb,
    val normalizeMode: LoudnessNormalizeMode = LoudnessNormalizeMode.AUTO,
) {
    fun withPreset(next: EqPreset): EqualizerConfig =
        if (next == EqPreset.CUSTOM) copy(preset = EqPreset.CUSTOM)
        else copy(preset = next, gainsDb = next.gainsDb)

    fun withBand(index: Int, gainDb: Double): EqualizerConfig {
        if (index !in 0 until 10) return this
        val next = gainsDb.toMutableList()
        next[index] = gainDb.coerceIn(-12.0, 12.0)
        return copy(preset = EqPreset.CUSTOM, gainsDb = next)
    }

    val isFlat: Boolean
        get() = preset == EqPreset.FLAT && gainsDb.all { it == 0.0 }

    companion object {
        val frequenciesHz = listOf(32f, 64f, 125f, 250f, 500f, 1000f, 2000f, 4000f, 8000f, 16000f)
        val bandLabels = listOf("32", "64", "125", "250", "500", "1k", "2k", "4k", "8k", "16k")

        fun computeLoudnessGainDb(
            mode: LoudnessNormalizeMode,
            analysis: SyncAudioAnalysisDto?,
            isSequentialAlbumContext: Boolean,
        ): Double {
            if (mode == LoudnessNormalizeMode.OFF || analysis == null) return 0.0
            val useAlbum = mode == LoudnessNormalizeMode.ALBUM || (mode == LoudnessNormalizeMode.AUTO && isSequentialAlbumContext)
            val rawGain = if (useAlbum) {
                analysis.albumGainDb ?: analysis.trackGainDb ?: analysis.albumLufs?.let { -14.0 - it }
            } else {
                analysis.trackGainDb ?: analysis.trackLufs?.let { -14.0 - it }
            } ?: return 0.0

            val peakDb = if (useAlbum) (analysis.albumPeakDb ?: analysis.trackPeakDb) else analysis.trackPeakDb
            var clamped = rawGain.coerceIn(-18.0, 12.0)
            if (peakDb != null) {
                // Prevent clipping: preserve -1.0 dBFS true-peak safety ceiling
                val maxSafeGain = -1.0 - peakDb
                clamped = min(clamped, maxSafeGain)
            }
            return clamped
        }

        fun dbToLinear(db: Double): Float = 10.0.pow(db / 20.0).toFloat()
    }
}

data class SweetFadePlan(
    val triggerAtSec: Double,
    val fadeDurationSec: Double,
)

object SweetFadesCalculator {
    fun plan(
        mode: CrossfadeMode,
        durationSec: Double,
        outgoing: SyncAudioAnalysisDto?,
        incoming: SyncAudioAnalysisDto?,
        isSameAlbumSequential: Boolean,
    ): SweetFadePlan? {
        if (mode == CrossfadeMode.OFF || isSameAlbumSequential || durationSec < 12.0) return null
        val fixed = mode.fixedSec
        if (fixed != null) {
            val d = fixed.coerceIn(0.5, min(10.0, durationSec * 0.25))
            return SweetFadePlan(triggerAtSec = max(1.0, durationSec - d), fadeDurationSec = d)
        }
        val outTail = outgoing?.outroStartSec?.takeIf { it > 4.0 && it < durationSec - 0.5 }?.let { durationSec - it } ?: 4.0
        val inHead = incoming?.introEndSec?.takeIf { it > 0.5 && it < 12.0 } ?: 2.0
        val fadeSec = ((outTail + inHead) / 2.0).coerceIn(1.5, 8.0)
        val trigger = (outgoing?.outroStartSec?.takeIf { it > 4.0 && it < durationSec - 1.0 } ?: (durationSec - fadeSec))
            .coerceAtLeast(durationSec - 10.0)
        return SweetFadePlan(triggerAtSec = trigger, fadeDurationSec = fadeSec)
    }

    fun equalPowerGains(progress: Double): Pair<Float, Float> {
        val p = progress.coerceIn(0.0, 1.0)
        val theta = p * (Math.PI / 2.0)
        return cos(theta).toFloat() to sin(theta).toFloat()
    }
}

sealed interface PlayableItem {
    val id: String
    val title: String
    val subtitle: String
    val albumTitle: String?
    val coverUrl: String?
    val durationSec: Double
    val isLiveRadio: Boolean
    val trackValue: SyncTrackDto?

    data class Track(val track: SyncTrackDto) : PlayableItem {
        override val id: String get() = "file:${track.fileId}"
        override val title: String get() = track.title
        override val subtitle: String get() = track.artistName
        override val albumTitle: String? get() = track.albumTitle
        override val coverUrl: String? get() = track.coverUrl
        override val durationSec: Double
            get() = track.analysis?.durationSec?.takeIf { it > 0 }
                ?: track.durationMs?.takeIf { it > 0 }?.div(1000.0)
                ?: 0.0
        override val isLiveRadio: Boolean get() = false
        override val trackValue: SyncTrackDto get() = track
    }

    data class Radio(val station: SyncRadioStationDto) : PlayableItem {
        override val id: String get() = "radio:${station.id}"
        override val title: String get() = station.name
        override val subtitle: String
            get() = listOfNotNull(
                station.country,
                station.codec?.let { c -> station.bitrate?.let { "$c ${it}k" } ?: c },
            ).joinToString(" · ").ifEmpty { "Live Internet Radio" }
        override val albumTitle: String get() = "Live Internet Radio"
        override val coverUrl: String? get() = station.favicon
        override val durationSec: Double get() = 0.0
        override val isLiveRadio: Boolean get() = true
        override val trackValue: SyncTrackDto? get() = null
    }
}

data class SignalPathSnapshot(
    val sourceLabel: String = "Idle",
    val transportLabel: String = "Offline",
    val loudnessLabel: String = "Off",
    val eqLabel: String = "Flat (Bypass)",
    val outputRouteLabel: String = "Device Speaker",
    val isBitPerfect: Boolean = false,
)

data class PlaybackQueueState(
    val items: List<PlayableItem> = emptyList(),
    val currentIndex: Int = 0,
    val shuffle: Boolean = false,
    val repeatMode: RepeatMode = RepeatMode.OFF,
) {
    val currentItem: PlayableItem?
        get() = items.getOrNull(currentIndex)

    fun nextIndex(manual: Boolean): Int? {
        if (items.isEmpty()) return null
        if (!manual && repeatMode == RepeatMode.ONE) return currentIndex
        if (shuffle && items.size > 1) {
            val candidates = items.indices.filter { it != currentIndex }
            return candidates.random()
        }
        return if (currentIndex + 1 < items.size) currentIndex + 1
        else if (repeatMode == RepeatMode.ALL) 0
        else null
    }

    fun previousIndex(currentPositionSec: Double): Int? {
        if (items.isEmpty()) return null
        if (currentPositionSec > 3.0) return currentIndex
        return if (currentIndex > 0) currentIndex - 1
        else if (repeatMode == RepeatMode.ALL) items.lastIndex
        else 0
    }

    fun move(from: Int, to: Int): PlaybackQueueState {
        if (from !in items.indices || to !in items.indices || from == to) return this
        val next = items.toMutableList()
        val moved = next.removeAt(from)
        next.add(to, moved)
        val nextIdx = when {
            currentIndex == from -> to
            from < currentIndex && to >= currentIndex -> currentIndex - 1
            from > currentIndex && to <= currentIndex -> currentIndex + 1
            else -> currentIndex
        }
        return copy(items = next, currentIndex = nextIdx)
    }

    fun removeAt(index: Int): Pair<PlaybackQueueState, Boolean> {
        if (index !in items.indices) return this to false
        val next = items.toMutableList()
        next.removeAt(index)
        val removedCurrent = index == currentIndex
        val nextIdx = when {
            next.isEmpty() -> 0
            index < currentIndex -> currentIndex - 1
            currentIndex >= next.size -> next.lastIndex
            else -> currentIndex
        }
        return copy(items = next, currentIndex = nextIdx) to removedCurrent
    }
}
