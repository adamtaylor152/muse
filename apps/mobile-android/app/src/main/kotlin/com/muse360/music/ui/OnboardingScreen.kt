package com.muse360.music.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Wifi
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muse360.music.MuseAppState
import com.muse360.music.model.PairingUriParser
import kotlinx.coroutines.launch

@Composable
fun OnboardingScreen(appState: MuseAppState) {
    val scope = rememberCoroutineScope()
    val discovered by appState.lanDiscovery.servers.collectAsState()

    var pairUri by remember { mutableStateOf("") }
    var serverUrl by remember { mutableStateOf("http://192.168.1.50:4000") }
    var username by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    DisposableEffect(Unit) {
        appState.lanDiscovery.start()
        onDispose { appState.lanDiscovery.stop() }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(
                Brush.verticalGradient(listOf(MuseColors.Brand.copy(alpha = 0.22f), MuseColors.Background, MuseColors.Background)),
            )
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Spacer(Modifier.height(24.dp))
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(Icons.Rounded.GraphicEq, contentDescription = null, tint = MuseColors.Brand)
            Text("MUSE MUSIC", color = MuseColors.Brand, fontWeight = FontWeight.Black, letterSpacing = 2.sp)
        }
        Text("Connect to Your Home Server", color = Color.White, fontSize = 28.sp, fontWeight = FontWeight.Bold)
        Text(
            "Pure native lossless streaming, local SQLite delta sync, 10-band EQ, Sweet Fades, and offline downloads.",
            color = MuseColors.SecondaryText,
            fontSize = 14.sp,
        )

        if (discovered.isNotEmpty()) {
            Card(colors = CardDefaults.cardColors(containerColor = MuseColors.Surface), shape = RoundedCornerShape(16.dp)) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Icon(Icons.Rounded.Wifi, contentDescription = null, tint = MuseColors.Brand)
                        Text("Discovered on Local Wi-Fi", fontWeight = FontWeight.Bold, color = Color.White)
                    }
                    discovered.forEach { srv ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { serverUrl = srv.baseUrl }
                                .padding(vertical = 6.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(srv.name, color = Color.White, fontWeight = FontWeight.SemiBold)
                            Text(srv.baseUrl, color = MuseColors.Brand, fontSize = 12.sp)
                        }
                    }
                }
            }
        }

        Card(colors = CardDefaults.cardColors(containerColor = MuseColors.Surface), shape = RoundedCornerShape(16.dp)) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(Icons.Rounded.QrCodeScanner, contentDescription = null, tint = MuseColors.Brand)
                    Text("Quick Pair (QR Link from Muse Web)", fontWeight = FontWeight.Bold, color = Color.White)
                }
                OutlinedTextField(
                    value = pairUri,
                    onValueChange = { pairUri = it },
                    label = { Text("Paste musemusic://pair?code=… URI") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = {
                        val parsed = PairingUriParser.parse(pairUri)
                        if (parsed == null) {
                            errorMsg = "Invalid pairing URI. Copy the link from Muse Web → Health & Mobile."
                            return@Button
                        }
                        busy = true
                        errorMsg = null
                        scope.launch {
                            appState.redeemPairing(parsed)
                            busy = false
                        }
                    },
                    enabled = !busy && pairUri.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Pair Device", fontWeight = FontWeight.Bold)
                }
            }
        }

        Card(colors = CardDefaults.cardColors(containerColor = MuseColors.Surface), shape = RoundedCornerShape(16.dp)) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Or Sign In Directly", fontWeight = FontWeight.Bold, color = Color.White)
                OutlinedTextField(
                    value = serverUrl,
                    onValueChange = { serverUrl = it },
                    label = { Text("Server URL (LAN or Public)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = username,
                    onValueChange = { username = it },
                    label = { Text("Username (leave blank for Home Mode)") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("Password") },
                    visualTransformation = PasswordVisualTransformation(),
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (errorMsg != null) {
                    Text(errorMsg!!, color = Color(0xFFF87171), fontSize = 13.sp)
                }
                OutlinedButton(
                    onClick = {
                        busy = true
                        errorMsg = null
                        scope.launch {
                            val res = appState.login(serverUrl, username, password)
                            res.onFailure { errorMsg = it.message ?: "Login failed" }
                            busy = false
                        }
                    },
                    enabled = !busy && serverUrl.isNotBlank(),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    if (busy) CircularProgressIndicator(color = MuseColors.Brand)
                    else Text("Connect", color = Color.White, fontWeight = FontWeight.Bold)
                }
            }
        }
    }
}
