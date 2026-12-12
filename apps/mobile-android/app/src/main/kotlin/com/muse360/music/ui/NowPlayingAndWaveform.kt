package com.muse360.music.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.QueueMusic
import androidx.compose.material.icons.rounded.Bedtime
import androidx.compose.material.icons.rounded.Delete
import androidx.compose.material.icons.rounded.Favorite
import androidx.compose.material.icons.rounded.FavoriteBorder
import androidx.compose.material.icons.rounded.FormatQuote
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.PauseCircle
import androidx.compose.material.icons.rounded.PlayCircle
import androidx.compose.material.icons.rounded.Repeat
import androidx.compose.material.icons.rounded.RepeatOne
import androidx.compose.material.icons.rounded.Shuffle
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.SkipPrevious
import androidx.compose.material.icons.rounded.SpeakerGroup
import androidx.compose.material.icons.rounded.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muse360.music.MuseAppState
import com.muse360.music.model.CrossfadeMode
import com.muse360.music.model.EqPreset
import com.muse360.music.model.EqualizerConfig
import com.muse360.music.model.LoudnessNormalizeMode
import com.muse360.music.model.LrcLine
import com.muse360.music.model.LyricsParser
import com.muse360.music.model.RepeatMode
import com.muse360.music.model.SignalPathSnapshot
import com.muse360.music.model.SleepTimerPreset
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sin

@Composable
fun WaveformScrubber(
    peaks: List<Int>,
    progress: Double,
    introFraction: Double?,
    outroFraction: Double?,
    accent: Color = MuseColors.Brand,
    onSeek: (Double) -> Unit,
    modifier: Modifier = Modifier,
) {
    var dragFrac by remember { mutableStateOf<Double?>(null) }
    val bars = remember(peaks) {
        if (peaks.isEmpty()) {
            (0 until 68).map { i -> 0.25 + 0.55 * abs(sin(i * 0.42)) }
        } else {
            val target = 68
            if (peaks.size <= target) peaks.map { (it / 255.0).coerceIn(0.08, 1.0) }
            else (0 until target).map { i ->
                val idx = ((i * peaks.size) / target).coerceIn(0, peaks.lastIndex)
                (peaks[idx] / 255.0).coerceIn(0.08, 1.0)
            }
        }
    }
    val active = dragFrac ?: progress

    Canvas(
        modifier = modifier
            .fillMaxWidth()
            .height(48.dp)
            .pointerInput(onSeek) {
                detectTapGestures { offset ->
                    val frac = (offset.x / max(1f, size.width.toFloat())).toDouble().coerceIn(0.0, 1.0)
                    onSeek(frac)
                }
            }
            .pointerInput(onSeek) {
                detectHorizontalDragGestures(
                    onDragEnd = {
                        dragFrac?.let(onSeek)
                        dragFrac = null
                    },
                    onDragCancel = { dragFrac = null },
                ) { change, _ ->
                    change.consume()
                    dragFrac = (change.position.x / max(1f, size.width.toFloat())).toDouble().coerceIn(0.0, 1.0)
                }
            },
    ) {
        val gap = 2.dp.toPx()
        val barW = max(2f, (size.width - (bars.size - 1) * gap) / bars.size)
        val midY = size.height / 2f
        bars.forEachIndexed { idx, amp ->
            val frac = idx.toDouble() / max(1, bars.size - 1)
            val x = idx * (barW + gap)
            val h = max(4f, size.height * amp.toFloat())
            drawRoundRect(
                color = if (frac <= active) accent else Color.White.copy(alpha = 0.24f),
                topLeft = Offset(x, midY - h / 2f),
                size = Size(barW, h),
                cornerRadius = CornerRadius(barW / 2f, barW / 2f),
            )
        }
        // Sweet Fades cyan intro/outro markers
        listOfNotNull(introFraction, outroFraction).forEach { marker ->
            val mx = size.width * marker.toFloat()
            drawLine(
                color = MuseColors.SweetFadeCyan.copy(alpha = 0.85f),
                start = Offset(mx, 2f),
                end = Offset(mx, size.height - 2f),
                strokeWidth = 2.dp.toPx(),
            )
        }
    }
}

@Composable
fun NowPlayingOverlay(
    appState: MuseAppState,
    onDismiss: () -> Unit,
) {
    val ui by appState.uiState.collectAsState()
    val audio by appState.player.state.collectAsState()
    val item = audio.currentItem
    val accent = MuseColors.accentFor((item?.subtitle ?: "") + (item?.title ?: "muse"))

    var showSignalPath by remember { mutableStateOf(false) }
    var showLyrics by remember { mutableStateOf(false) }
    var showEq by remember { mutableStateOf(false) }
    var showQueue by remember { mutableStateOf(false) }
    var showDevices by remember { mutableStateOf(false) }
    var showSleepMenu by remember { mutableStateOf(false) }

    Surface(modifier = Modifier.fillMaxSize(), color = MuseColors.Background) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(Brush.verticalGradient(listOf(accent.copy(alpha = 0.45f), MuseColors.Background, MuseColors.Background)))
                .padding(horizontal = 22.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            // Top bar
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Rounded.KeyboardArrowDown, contentDescription = "Close", tint = Color.White)
                }
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(99.dp))
                        .background(Color.White.copy(alpha = 0.12f))
                        .clickable { showSignalPath = true }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(if (audio.signalPath.isBitPerfect) MuseColors.HiResGold else MuseColors.Brand),
                    )
                    Text(audio.signalPath.sourceLabel, color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                }
                Box {
                    IconButton(onClick = { showSleepMenu = true }) {
                        Icon(
                            Icons.Rounded.Bedtime,
                            contentDescription = "Sleep Timer",
                            tint = if (audio.sleepTimerPreset == SleepTimerPreset.OFF) Color.White else MuseColors.Brand,
                        )
                    }
                    DropdownMenu(expanded = showSleepMenu, onDismissRequest = { showSleepMenu = false }) {
                        SleepTimerPreset.entries.forEach { preset ->
                            DropdownMenuItem(
                                text = { Text(preset.label) },
                                onClick = {
                                    appState.player.setSleepTimer(preset)
                                    showSleepMenu = false
                                },
                            )
                        }
                    }
                }
            }

            // Artwork
            Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                ArtworkBox(url = item?.coverUrl, seed = item?.id ?: "muse", size = 290.dp, cornerRadius = 20.dp)
            }

            // Title, Artist, Heart
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(item?.title ?: "Nothing Playing", color = Color.White, fontSize = 22.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(item?.subtitle ?: "", color = MuseColors.SecondaryText, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                item?.trackValue?.let { track ->
                    val liked = track.fileId in ui.likedFileIds
                    IconButton(onClick = { appState.toggleLike(track) }) {
                        Icon(
                            if (liked) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                            contentDescription = "Like",
                            tint = if (liked) MuseColors.Brand else Color.White.copy(alpha = 0.75f),
                        )
                    }
                }
            }

            // Waveform Scrubber
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (item?.isLiveRadio == true) {
                    QualityBadgePill("● LIVE STREAM", isLossless = true)
                } else {
                    val dur = audio.durationSec
                    val introFrac = item?.trackValue?.analysis?.introEndSec?.takeIf { dur > 0 && it > 0 && it < dur }?.div(dur)
                    val outroFrac = item?.trackValue?.analysis?.outroStartSec?.takeIf { dur > 0 && it > 0 && it < dur }?.div(dur)
                    WaveformScrubber(
                        peaks = item?.trackValue?.analysis?.waveformPeaks ?: emptyList(),
                        progress = audio.progress,
                        introFraction = introFrac,
                        outroFraction = outroFrac,
                        onSeek = { frac -> if (dur > 0) appState.player.seekTo(frac * dur) },
                    )
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(MuseColors.formatClock(audio.currentTimeSec), color = MuseColors.SecondaryText, fontSize = 11.sp)
                        audio.sleepTimerRemainingSec?.let { rem ->
                            Text("Sleep ${MuseColors.formatClock(rem.toDouble())}", color = MuseColors.Brand, fontSize = 11.sp)
                        }
                        Text(MuseColors.formatClock(audio.durationSec), color = MuseColors.SecondaryText, fontSize = 11.sp)
                    }
                }
            }

            // Primary transport controls
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                IconButton(onClick = { appState.player.toggleShuffle() }) {
                    Icon(Icons.Rounded.Shuffle, contentDescription = "Shuffle", tint = if (audio.queueState.shuffle) MuseColors.Brand else Color.White.copy(alpha = 0.65f))
                }
                IconButton(onClick = { appState.player.previousTrack() }) {
                    Icon(Icons.Rounded.SkipPrevious, contentDescription = "Previous", tint = Color.White, modifier = Modifier.size(34.dp))
                }
                IconButton(onClick = { appState.player.togglePlayPause() }, modifier = Modifier.size(68.dp)) {
                    Icon(
                        if (audio.isPlaying) Icons.Rounded.PauseCircle else Icons.Rounded.PlayCircle,
                        contentDescription = "Play/Pause",
                        tint = Color.White,
                        modifier = Modifier.size(64.dp),
                    )
                }
                IconButton(onClick = { appState.player.nextTrack(manual = true) }) {
                    Icon(Icons.Rounded.SkipNext, contentDescription = "Next", tint = Color.White, modifier = Modifier.size(34.dp))
                }
                IconButton(onClick = { appState.player.cycleRepeatMode() }) {
                    Icon(
                        if (audio.queueState.repeatMode == RepeatMode.ONE) Icons.Rounded.RepeatOne else Icons.Rounded.Repeat,
                        contentDescription = "Repeat",
                        tint = if (audio.queueState.repeatMode == RepeatMode.OFF) Color.White.copy(alpha = 0.65f) else MuseColors.Brand,
                    )
                }
            }

            // Bottom utility row: Lyrics | Speakers | EQ | Queue
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
                TextButton(onClick = { showLyrics = true }) {
                    Icon(Icons.Rounded.FormatQuote, contentDescription = null, tint = Color.White)
                    Text(" Lyrics", color = Color.White, fontSize = 12.sp)
                }
                TextButton(onClick = { showDevices = true }) {
                    Icon(Icons.Rounded.SpeakerGroup, contentDescription = null, tint = MuseColors.Brand)
                    Text(" Cast", color = Color.White, fontSize = 12.sp)
                }
                TextButton(onClick = { showEq = true }) {
                    Icon(Icons.Rounded.Tune, contentDescription = null, tint = Color.White)
                    Text(" EQ", color = Color.White, fontSize = 12.sp)
                }
                TextButton(onClick = { showQueue = true }) {
                    Icon(Icons.AutoMirrored.Rounded.QueueMusic, contentDescription = null, tint = Color.White)
                    Text(" Queue", color = Color.White, fontSize = 12.sp)
                }
            }
        }
    }

    if (showSignalPath) {
        SignalPathDialog(path = audio.signalPath, onDismiss = { showSignalPath = false })
    }
    if (showLyrics) {
        LyricsDialog(appState = appState, onDismiss = { showLyrics = false })
    }
    if (showDevices) {
        DevicesAndJamDialog(appState = appState, onDismiss = { showDevices = false })
    }
    if (showEq) {
        EqualizerDialog(appState = appState, onDismiss = { showEq = false })
    }
    if (showQueue) {
        QueueDialog(appState = appState, onDismiss = { showQueue = false })
    }
}

@Composable
private fun SignalPathDialog(path: SignalPathSnapshot, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done", color = MuseColors.Brand) } },
        title = {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Signal Path")
                QualityBadgePill(if (path.isBitPerfect) "BIT-PERFECT" else "ENHANCED", isHiRes = path.isBitPerfect, isLossless = !path.isBitPerfect)
            }
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf(
                    "Source" to path.sourceLabel,
                    "Transport" to path.transportLabel,
                    "Loudness" to path.loudnessLabel,
                    "Equalizer" to path.eqLabel,
                    "Output" to path.outputRouteLabel,
                ).forEach { (k, v) ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(k, color = MuseColors.SecondaryText, fontSize = 12.sp)
                        Text(v, color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        },
    )
}

@Composable
private fun LyricsDialog(appState: MuseAppState, onDismiss: () -> Unit) {
    val audio by appState.player.state.collectAsState()
    val track = audio.currentItem?.trackValue
    val scope = rememberCoroutineScope()

    var lines by remember { mutableStateOf<List<LrcLine>>(emptyList()) }
    var plain by remember { mutableStateOf<String?>(null) }
    var offsetMs by remember { mutableStateOf(0) }
    var loading by remember { mutableStateOf(true) }

    LaunchedEffect(track?.fileId) {
        loading = true
        if (track == null) {
            lines = emptyList()
            plain = null
        } else {
            val (res, off) = appState.fetchLyricsWithOfflineFallback(track)
            lines = LyricsParser.parse(res?.syncedLyrics)
            plain = res?.plainLyrics
            offsetMs = if (off != 0) off else LyricsParser.parseOffsetMs(res?.syncedLyrics)
        }
        loading = false
    }

    val activeIdx = LyricsParser.activeLineIndex(lines, audio.currentTimeSec, offsetMs)

    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done", color = MuseColors.Brand) } },
        title = { Text(track?.title ?: "Lyrics", maxLines = 1, overflow = TextOverflow.Ellipsis) },
        text = {
            Column(modifier = Modifier.height(420.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (track != null) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("Offset: ${if (offsetMs >= 0) "+$offsetMs" else "$offsetMs"}ms", fontSize = 11.sp, color = MuseColors.SecondaryText, modifier = Modifier.weight(1f))
                        TextButton(onClick = {
                            offsetMs = (offsetMs - 250).coerceIn(-15_000, 15_000)
                            scope.launch { appState.saveLyricOffset(track.fileId, offsetMs) }
                        }) { Text("-250") }
                        TextButton(onClick = {
                            offsetMs = 0
                            scope.launch { appState.saveLyricOffset(track.fileId, 0) }
                        }) { Text("0") }
                        TextButton(onClick = {
                            offsetMs = (offsetMs + 250).coerceIn(-15_000, 15_000)
                            scope.launch { appState.saveLyricOffset(track.fileId, offsetMs) }
                        }) { Text("+250") }
                    }
                    HorizontalDivider()
                }
                when {
                    loading -> Text("Loading synced lyrics…", color = MuseColors.SecondaryText)
                    lines.isNotEmpty() -> {
                        LazyColumn(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            itemsIndexed(lines) { _, line ->
                                val isActive = line.id == activeIdx
                                val adj = audio.currentTimeSec + offsetMs / 1000.0
                                val textModifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        appState.player.seekTo((line.timeSec - offsetMs / 1000.0).coerceAtLeast(0.0))
                                    }
                                if (isActive && !line.words.isNullOrEmpty()) {
                                    Text(
                                        text = buildAnnotatedString {
                                            for (w in line.words) {
                                                withStyle(SpanStyle(color = if (adj >= w.timeSec) MuseColors.Brand else Color.White.copy(alpha = 0.6f), fontWeight = FontWeight.Bold)) {
                                                    append(w.text)
                                                }
                                            }
                                        },
                                        fontSize = 18.sp,
                                        modifier = textModifier,
                                    )
                                } else {
                                    Text(
                                        text = line.text,
                                        color = if (isActive) Color.White else Color.White.copy(alpha = 0.45f),
                                        fontSize = if (isActive) 18.sp else 15.sp,
                                        fontWeight = if (isActive) FontWeight.Bold else FontWeight.Medium,
                                        modifier = textModifier,
                                    )
                                }
                            }
                        }
                    }
                    !plain.isNullOrBlank() -> {
                        Text(plain!!, color = Color.White.copy(alpha = 0.85f), modifier = Modifier.verticalScroll(rememberScrollState()))
                    }
                    else -> Text("No lyrics found for this track.", color = MuseColors.SecondaryText)
                }
            }
        },
    )
}

@Composable
private fun EqualizerDialog(appState: MuseAppState, onDismiss: () -> Unit) {
    val audio by appState.player.state.collectAsState()
    val eq = audio.equalizerConfig

    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done", color = MuseColors.Brand) } },
        title = { Text("Audio, Loudness & 10-Band EQ") },
        text = {
            Column(
                modifier = Modifier
                    .height(440.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("EBU R128 Normalization", fontSize = 12.sp, color = MuseColors.Brand, fontWeight = FontWeight.Bold)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    LoudnessNormalizeMode.entries.forEach { mode ->
                        FilterChip(
                            selected = eq.normalizeMode == mode,
                            onClick = { appState.player.updateEqualizer(eq.copy(normalizeMode = mode)) },
                            label = { Text(mode.name, fontSize = 10.sp) },
                        )
                    }
                }
                Text("Transitions: ${audio.crossfadeMode.displayName}", fontSize = 12.sp, color = MuseColors.Brand, fontWeight = FontWeight.Bold)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf(CrossfadeMode.OFF, CrossfadeMode.SWEET, CrossfadeMode.SEC_4, CrossfadeMode.SEC_8).forEach { mode ->
                        FilterChip(
                            selected = audio.crossfadeMode == mode,
                            onClick = { appState.player.setCrossfadeMode(mode) },
                            label = { Text(mode.name, fontSize = 10.sp) },
                        )
                    }
                }
                Text("EQ Presets", fontSize = 12.sp, color = MuseColors.Brand, fontWeight = FontWeight.Bold)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    EqPreset.entries.filter { it != EqPreset.CUSTOM }.take(4).forEach { preset ->
                        FilterChip(
                            selected = eq.preset == preset,
                            onClick = { appState.player.updateEqualizer(eq.withPreset(preset)) },
                            label = { Text(preset.displayName, fontSize = 10.sp) },
                        )
                    }
                }
                for (i in 0 until 10) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("${EqualizerConfig.bandLabels[i]}Hz", fontSize = 11.sp, color = MuseColors.SecondaryText, modifier = Modifier.size(width = 46.dp, height = 18.dp))
                        Slider(
                            value = eq.gainsDb[i].toFloat(),
                            onValueChange = { appState.player.updateEqualizer(eq.withBand(i, it.toDouble())) },
                            valueRange = -12f..12f,
                            modifier = Modifier.weight(1f),
                        )
                        Text("%+.0f".format(eq.gainsDb[i]), fontSize = 11.sp, color = Color.White, modifier = Modifier.size(width = 30.dp, height = 18.dp))
                    }
                }
            }
        },
    )
}

@Composable
private fun QueueDialog(appState: MuseAppState, onDismiss: () -> Unit) {
    val audio by appState.player.state.collectAsState()
    val queue = audio.queueState.items

    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done", color = MuseColors.Brand) } },
        title = { Text("Up Next (${queue.size})") },
        text = {
            LazyColumn(modifier = Modifier.height(380.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                itemsIndexed(queue) { idx, qItem ->
                    val isCur = idx == audio.queueState.currentIndex
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { appState.player.jumpToQueueIndex(idx) }
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ArtworkBox(url = qItem.coverUrl, seed = qItem.id, size = 40.dp, cornerRadius = 6.dp)
                        Column(Modifier.weight(1f)) {
                            Text(qItem.title, color = if (isCur) MuseColors.Brand else Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(qItem.subtitle, color = MuseColors.SecondaryText, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        if (isCur) {
                            Icon(Icons.Rounded.GraphicEq, contentDescription = null, tint = MuseColors.Brand)
                        } else {
                            IconButton(onClick = { appState.player.removeQueueItem(idx) }) {
                                Icon(Icons.Rounded.Delete, contentDescription = "Remove", tint = MuseColors.SecondaryText)
                            }
                        }
                    }
                }
            }
        },
    )
}
