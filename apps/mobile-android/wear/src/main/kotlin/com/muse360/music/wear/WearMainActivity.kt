package com.muse360.music.wear

import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.automirrored.rounded.VolumeDown
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.Campaign
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.SkipNext
import androidx.compose.material.icons.rounded.SkipPrevious
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muse360.music.model.ConnectCommandPayload
import com.muse360.music.model.MergedPlayerDto
import com.muse360.music.model.MobilePlatform
import com.muse360.music.model.StoredServerSession
import com.muse360.music.network.MuseApiClient
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val BrandGreen = Color(0xFF1DB954)
private val CardDark = Color(0xFF161A20)
private val SecondaryText = Color(0xFF9CA3AF)

class WearMainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val store = WearSessionStore(applicationContext)
        val apiClient = MuseApiClient(store)

        setContent {
            MaterialTheme(
                colorScheme = darkColorScheme(
                    primary = BrandGreen,
                    background = Color.Black,
                    surface = CardDark,
                ),
            ) {
                WearRootScreen(store = store, apiClient = apiClient)
            }
        }
    }
}

@Composable
private fun WearRootScreen(
    store: WearSessionStore,
    apiClient: MuseApiClient,
) {
    val scope = rememberCoroutineScope()
    var session by remember { mutableStateOf<StoredServerSession?>(null) }
    var initialized by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        session = store.load()
        initialized = true
    }

    Box(modifier = Modifier.fillMaxSize().background(Color.Black)) {
        if (!initialized) {
            Text(
                "Muse",
                color = BrandGreen,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.align(Alignment.Center),
            )
        } else if (session == null) {
            WearLoginScreen(
                onLogin = { url, user, pass, onError ->
                    scope.launch {
                        runCatching {
                            val s = apiClient.login(
                                baseUrl = url,
                                username = user,
                                password = pass,
                                clientDeviceId = store.stableClientDeviceId(),
                                deviceName = "${Build.MANUFACTURER} ${Build.MODEL} Watch",
                                platform = MobilePlatform.WEAROS,
                            )
                            session = s
                        }.onFailure { err ->
                            onError(err.message ?: "Sign-in failed")
                        }
                    }
                },
            )
        } else {
            WearRemoteScreen(
                apiClient = apiClient,
                serverName = session?.serverName ?: "Muse",
                onSignOut = {
                    scope.launch {
                        apiClient.signOut()
                        session = null
                    }
                },
            )
        }
    }
}

@Composable
private fun WearLoginScreen(
    onLogin: (url: String, user: String, pass: String, onError: (String) -> Unit) -> Unit,
) {
    var url by remember { mutableStateOf("http://192.168.1.100:7878") }
    var user by remember { mutableStateOf("") }
    var pass by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 18.dp, vertical = 24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        item {
            Text("Muse Watch", color = BrandGreen, fontWeight = FontWeight.Bold, fontSize = 15.sp)
            Text("Direct LAN / WAN Remote", color = SecondaryText, fontSize = 11.sp)
        }
        item {
            OutlinedTextField(
                value = url,
                onValueChange = { url = it },
                label = { Text("Server URL", fontSize = 11.sp) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        item {
            OutlinedTextField(
                value = user,
                onValueChange = { user = it },
                label = { Text("Username", fontSize = 11.sp) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        item {
            OutlinedTextField(
                value = pass,
                onValueChange = { pass = it },
                label = { Text("Password", fontSize = 11.sp) },
                visualTransformation = PasswordVisualTransformation(),
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        error?.let { msg ->
            item {
                Text(msg, color = Color(0xFFF87171), fontSize = 11.sp, textAlign = TextAlign.Center)
            }
        }
        item {
            Button(
                onClick = {
                    busy = true
                    error = null
                    onLogin(url.trim(), user.trim(), pass) { msg ->
                        error = msg
                        busy = false
                    }
                },
                enabled = !busy && url.isNotBlank() && user.isNotBlank() && pass.isNotBlank(),
                colors = ButtonDefaults.buttonColors(containerColor = BrandGreen, contentColor = Color.Black),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Text(if (busy) "Connecting…" else "Connect", fontWeight = FontWeight.Bold, fontSize = 12.sp)
            }
        }
    }
}

@Composable
private fun WearRemoteScreen(
    apiClient: MuseApiClient,
    serverName: String,
    onSignOut: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var players by remember { mutableStateOf<List<MergedPlayerDto>>(emptyList()) }
    var selectedPlayerId by remember { mutableStateOf<String?>(null) }
    var statusText by remember { mutableStateOf<String?>(null) }

    fun refreshPlayers() {
        scope.launch {
            runCatching { apiClient.fetchPlayers() }
                .onSuccess { list ->
                    players = list
                    if (selectedPlayerId == null || list.none { it.id == selectedPlayerId }) {
                        selectedPlayerId = list.firstOrNull { it.state == "playing" }?.id ?: list.firstOrNull()?.id
                    }
                }
                .onFailure { statusText = "Offline" }
        }
    }

    LaunchedEffect(Unit) {
        while (true) {
            refreshPlayers()
            delay(10_000)
        }
    }

    val active = players.firstOrNull { it.id == selectedPlayerId } ?: players.firstOrNull()

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 22.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        item {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(serverName, color = BrandGreen, fontSize = 12.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                IconButton(onClick = { refreshPlayers() }, modifier = Modifier.size(26.dp)) {
                    Icon(Icons.Rounded.Refresh, contentDescription = "Refresh", tint = Color.White, modifier = Modifier.size(16.dp))
                }
            }
        }

        if (active != null) {
            item {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(CardDark)
                        .padding(10.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        "${active.name} · ${active.protocolBadge}",
                        color = BrandGreen,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        active.currentTrack?.title ?: "Idle",
                        color = Color.White,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    active.currentTrack?.artist?.let { artist ->
                        Text(artist, color = SecondaryText, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        IconButton(
                            onClick = {
                                scope.launch {
                                    runCatching { apiClient.sendPlayerCommand(active.id, ConnectCommandPayload(action = "previous")) }
                                    refreshPlayers()
                                }
                            },
                            modifier = Modifier.size(34.dp),
                        ) {
                            Icon(Icons.Rounded.SkipPrevious, contentDescription = "Prev", tint = Color.White)
                        }
                        IconButton(
                            onClick = {
                                val nextAction = if (active.state == "playing") "pause" else "resume"
                                scope.launch {
                                    runCatching { apiClient.sendPlayerCommand(active.id, ConnectCommandPayload(action = nextAction)) }
                                    refreshPlayers()
                                }
                            },
                            modifier = Modifier.size(44.dp).clip(CircleShape).background(BrandGreen),
                        ) {
                            Icon(
                                if (active.state == "playing") Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                                contentDescription = "Play/Pause",
                                tint = Color.Black,
                            )
                        }
                        IconButton(
                            onClick = {
                                scope.launch {
                                    runCatching { apiClient.sendPlayerCommand(active.id, ConnectCommandPayload(action = "next")) }
                                    refreshPlayers()
                                }
                            },
                            modifier = Modifier.size(34.dp),
                        ) {
                            Icon(Icons.Rounded.SkipNext, contentDescription = "Next", tint = Color.White)
                        }
                    }

                    // Volume - / + & 1-Tap Chime
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        IconButton(
                            onClick = {
                                val vol = (active.volume - 0.1).coerceIn(0.0, 1.0)
                                scope.launch {
                                    runCatching { apiClient.sendPlayerCommand(active.id, ConnectCommandPayload(action = "volume", volume = vol)) }
                                    refreshPlayers()
                                }
                            },
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(Icons.AutoMirrored.Rounded.VolumeDown, contentDescription = "Vol -", tint = Color.White, modifier = Modifier.size(18.dp))
                        }
                        Text("${(active.volume * 100).toInt()}%", color = Color.White, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                        IconButton(
                            onClick = {
                                val vol = (active.volume + 0.1).coerceIn(0.0, 1.0)
                                scope.launch {
                                    runCatching { apiClient.sendPlayerCommand(active.id, ConnectCommandPayload(action = "volume", volume = vol)) }
                                    refreshPlayers()
                                }
                            },
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(Icons.AutoMirrored.Rounded.VolumeUp, contentDescription = "Vol +", tint = Color.White, modifier = Modifier.size(18.dp))
                        }
                        IconButton(
                            onClick = {
                                scope.launch {
                                    runCatching { apiClient.sendPlayerAnnouncement(active.id, text = null, chime = true, volume = 0.7) }
                                    statusText = "Chimed ${active.name}"
                                }
                            },
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(Icons.Rounded.Campaign, contentDescription = "Chime", tint = BrandGreen, modifier = Modifier.size(18.dp))
                        }
                    }
                }
            }
        } else {
            item {
                Text(
                    statusText ?: "No speakers active.\nOpen Muse on phone or web.",
                    color = SecondaryText,
                    fontSize = 12.sp,
                    textAlign = TextAlign.Center,
                )
            }
        }

        if (players.size > 1) {
            item {
                Spacer(Modifier.height(4.dp))
                Text("Multi-Room Speakers", color = SecondaryText, fontSize = 11.sp, fontWeight = FontWeight.Bold)
            }
            items(players, key = { it.id }) { sp ->
                val isSelected = sp.id == active?.id
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(if (isSelected) BrandGreen.copy(alpha = 0.22f) else CardDark)
                        .clickable { selectedPlayerId = sp.id }
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(sp.name, color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text("${sp.protocolBadge} · ${sp.state}", color = SecondaryText, fontSize = 10.sp)
                    }
                    IconButton(
                        onClick = {
                            val act = if (sp.state == "playing") "pause" else "resume"
                            scope.launch {
                                runCatching { apiClient.sendPlayerCommand(sp.id, ConnectCommandPayload(action = act)) }
                                refreshPlayers()
                            }
                        },
                        modifier = Modifier.size(28.dp),
                    ) {
                        Icon(
                            if (sp.state == "playing") Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                            contentDescription = "Toggle",
                            tint = BrandGreen,
                            modifier = Modifier.size(16.dp),
                        )
                    }
                }
            }
        }

        statusText?.let { msg ->
            item {
                Text(msg, color = BrandGreen, fontSize = 10.sp, textAlign = TextAlign.Center)
            }
        }

        item {
            Spacer(Modifier.height(4.dp))
            OutlinedButton(onClick = onSignOut, modifier = Modifier.fillMaxWidth()) {
                Icon(Icons.AutoMirrored.Rounded.Logout, contentDescription = null, modifier = Modifier.size(14.dp))
                Text(" Sign Out", fontSize = 11.sp)
            }
        }
    }
}
