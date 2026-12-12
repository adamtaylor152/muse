package com.muse360.music.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Campaign
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Radar
import androidx.compose.material.icons.rounded.SpeakerGroup
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muse360.music.MuseAppState
import com.muse360.music.model.ConnectCommandPayload
import com.muse360.music.model.MergedPlayerDto

@Composable
fun DevicesAndJamDialog(
    appState: MuseAppState,
    onDismiss: () -> Unit,
) {
    val ui by appState.uiState.collectAsState()
    val audio by appState.player.state.collectAsState()
    var tab by remember { mutableIntStateOf(0) }
    var announceTarget by remember { mutableStateOf<MergedPlayerDto?>(null) }
    var announceText by remember { mutableStateOf("") }
    var joinCode by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        appState.refreshPlayersAndJams()
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        confirmButton = { TextButton(onClick = onDismiss) { Text("Done", color = MuseColors.Brand) } },
        title = {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Text("Connect & Multi-Room")
                IconButton(onClick = { appState.discoverPlayers() }) {
                    Icon(Icons.Rounded.Radar, contentDescription = "Scan LAN Speakers", tint = MuseColors.Brand)
                }
            }
        },
        text = {
            Column(modifier = Modifier.height(450.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = tab == 0, onClick = { tab = 0 }, label = { Text("Speakers (${ui.players.size})") })
                    FilterChip(selected = tab == 1, onClick = { tab = 1 }, label = { Text("Muse Jam") })
                }

                if (tab == 0) {
                    announceTarget?.let { target ->
                        Card(colors = CardDefaults.cardColors(containerColor = MuseColors.SurfaceElevated), shape = RoundedCornerShape(12.dp)) {
                            Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text("Announce → ${target.name}", fontWeight = FontWeight.Bold, color = Color.White, fontSize = 13.sp)
                                OutlinedTextField(
                                    value = announceText,
                                    onValueChange = { announceText = it },
                                    label = { Text("Message (blank = chime)") },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        onClick = {
                                            appState.sendAnnouncement(target.id, announceText, 0.75)
                                            announceText = ""
                                            announceTarget = null
                                        },
                                        colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                                    ) { Text("Send", fontWeight = FontWeight.Bold) }
                                    OutlinedButton(onClick = { announceTarget = null }) { Text("Cancel") }
                                }
                            }
                        }
                    }

                    if (ui.players.isEmpty()) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(Icons.Rounded.SpeakerGroup, contentDescription = null, tint = MuseColors.SecondaryText)
                            Text("No multi-room speakers found yet.", color = MuseColors.SecondaryText, fontSize = 13.sp)
                            Button(
                                onClick = { appState.discoverPlayers() },
                                colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                            ) { Text("Scan LAN Speakers", fontWeight = FontWeight.Bold) }
                        }
                    } else {
                        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            items(ui.players, key = { it.id }) { p ->
                                val isSelf = p.id == appState.selfConnectPlayerId
                                Card(colors = CardDefaults.cardColors(containerColor = MuseColors.SurfaceElevated), shape = RoundedCornerShape(12.dp)) {
                                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                                            Column(Modifier.weight(1f)) {
                                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                                    Text(p.name, color = Color.White, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    if (isSelf) QualityBadgePill("This Device", isLossless = true)
                                                }
                                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                                    QualityBadgePill(p.protocolBadge)
                                                    p.currentTrack?.let { tr ->
                                                        Text("♪ ${tr.title}", color = MuseColors.SecondaryText, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    }
                                                }
                                            }
                                            if (!isSelf && audio.currentItem != null) {
                                                Button(
                                                    onClick = { appState.transferPlayback(p) },
                                                    colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                                                ) { Text("Cast", fontSize = 12.sp, fontWeight = FontWeight.Bold) }
                                            }
                                        }
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            IconButton(onClick = {
                                                appState.sendSpeakerAction(p.id, ConnectCommandPayload(action = if (p.state == "playing") "pause" else "resume"))
                                            }) {
                                                Icon(if (p.state == "playing") Icons.Rounded.Pause else Icons.Rounded.PlayArrow, contentDescription = "Toggle", tint = Color.White)
                                            }
                                            var sliderVolume by remember(p.id, p.volume) { mutableStateOf(p.volume.toFloat().coerceIn(0f, 1f)) }
                                            Slider(
                                                value = sliderVolume,
                                                onValueChange = { sliderVolume = it },
                                                onValueChangeFinished = {
                                                    appState.sendSpeakerAction(p.id, ConnectCommandPayload(action = "volume", volume = sliderVolume.toDouble()))
                                                },
                                                modifier = Modifier.weight(1f),
                                            )
                                            IconButton(onClick = { announceTarget = p }) {
                                                Icon(Icons.Rounded.Campaign, contentDescription = "Announce", tint = MuseColors.Brand)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    // Muse Jam tab
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        val activeJam = ui.activeJam
                        if (activeJam != null) {
                            Card(colors = CardDefaults.cardColors(containerColor = MuseColors.SurfaceElevated), shape = RoundedCornerShape(12.dp)) {
                                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(activeJam.title, color = Color.White, fontWeight = FontWeight.Bold)
                                    Text("Code: ${activeJam.code} · ${activeJam.participants.size} listening", color = MuseColors.Brand, fontSize = 13.sp)
                                    OutlinedButton(onClick = { appState.leaveOrEndJam() }) {
                                        Text("End / Leave Jam", color = Color(0xFFF87171))
                                    }
                                }
                            }
                        } else {
                            Button(
                                onClick = { appState.startJam() },
                                colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                                modifier = Modifier.fillMaxWidth(),
                            ) { Text("Start Collaborative Muse Jam", fontWeight = FontWeight.Bold) }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                OutlinedTextField(
                                    value = joinCode,
                                    onValueChange = { joinCode = it.uppercase() },
                                    label = { Text("6-char Jam code") },
                                    singleLine = true,
                                    modifier = Modifier.weight(1f),
                                )
                                Button(
                                    onClick = {
                                        appState.joinJam(joinCode)
                                        joinCode = ""
                                    },
                                    enabled = joinCode.trim().length >= 4,
                                ) { Text("Join") }
                            }
                        }
                        if (ui.jams.isNotEmpty()) {
                            Text("Active Household Jams", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 12.sp)
                            ui.jams.forEach { j ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .background(MuseColors.SurfaceElevated, RoundedCornerShape(10.dp))
                                        .padding(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column {
                                        Text(j.title, color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                                        Text("Host: ${j.hostName} · ${j.code}", color = MuseColors.SecondaryText, fontSize = 11.sp)
                                    }
                                    OutlinedButton(onClick = { appState.joinJam(j.code) }) { Text("Join") }
                                }
                            }
                        }
                    }
                }
            }
        },
    )
}
