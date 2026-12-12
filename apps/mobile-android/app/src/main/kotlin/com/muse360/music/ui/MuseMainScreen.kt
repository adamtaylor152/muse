package com.muse360.music.ui

import android.text.format.Formatter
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.DownloadDone
import androidx.compose.material.icons.rounded.Favorite
import androidx.compose.material.icons.rounded.FavoriteBorder
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.LibraryMusic
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Radio
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.SpeakerGroup
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.muse360.music.MuseAppState
import com.muse360.music.database.LocalSearchResults
import com.muse360.music.database.TrackQualityFilter
import com.muse360.music.model.BatchOfflineManifestItemRequest
import com.muse360.music.model.MobileStreamProfile
import com.muse360.music.model.PlayableItem
import com.muse360.music.model.RadioDirectoryStationDto
import com.muse360.music.model.SyncAlbumDto
import com.muse360.music.model.SyncPlaylistDto
import com.muse360.music.model.SyncTrackDto
import kotlinx.coroutines.launch

@Composable
fun MuseMainScreen(appState: MuseAppState) {
    val ui by appState.uiState.collectAsState()
    val audio by appState.player.state.collectAsState()

    var selectedTab by remember { mutableIntStateOf(0) }
    var nowPlayingOpen by remember { mutableStateOf(false) }
    var devicesOpen by remember { mutableStateOf(false) }
    var selectedAlbum by remember { mutableStateOf<SyncAlbumDto?>(null) }
    var selectedPlaylist by remember { mutableStateOf<SyncPlaylistDto?>(null) }
    val isTablet = LocalConfiguration.current.screenWidthDp >= 840

    val centerStage: @Composable () -> Unit = {
        when {
            selectedAlbum != null -> AlbumDetailScreen(appState, selectedAlbum!!, onBack = { selectedAlbum = null })
            selectedPlaylist != null -> PlaylistDetailScreen(appState, selectedPlaylist!!, onBack = { selectedPlaylist = null })
            selectedTab == 0 -> HomeTabScreen(
                appState = appState,
                onOpenAlbum = { selectedAlbum = it },
                onOpenPlaylist = { selectedPlaylist = it },
                onOpenDevices = { devicesOpen = true },
            )
            selectedTab == 1 -> SearchTabScreen(appState, onOpenAlbum = { selectedAlbum = it })
            selectedTab == 2 -> LibraryTabScreen(appState, onOpenAlbum = { selectedAlbum = it }, onOpenPlaylist = { selectedPlaylist = it })
            selectedTab == 3 -> RadioTabScreen(appState)
            else -> DownloadsAndAudioTabScreen(appState, onOpenDevices = { devicesOpen = true })
        }
    }

    Box(modifier = Modifier.fillMaxSize().background(MuseColors.Background)) {
        if (isTablet) {
            TabletStudioLayout(
                appState = appState,
                selectedTab = selectedTab,
                onSelectTab = { tab ->
                    selectedTab = tab
                    selectedAlbum = null
                    selectedPlaylist = null
                },
                onOpenNowPlaying = { nowPlayingOpen = true },
                onOpenDevices = { devicesOpen = true },
                centerStage = centerStage,
            )
        } else {
            Scaffold(
                containerColor = MuseColors.Background,
                bottomBar = {
                    Column {
                        audio.currentItem?.let { current ->
                            MiniPlayerBar(
                                appState = appState,
                                item = current,
                                isPlaying = audio.isPlaying,
                                progress = audio.progress,
                                isLiked = current.trackValue?.fileId?.let { it in ui.likedFileIds } == true,
                                onExpand = { nowPlayingOpen = true },
                                onOpenDevices = { devicesOpen = true },
                            )
                        }
                        NavigationBar(containerColor = MuseColors.Surface) {
                            NavigationBarItem(selected = selectedTab == 0, onClick = { selectedTab = 0; selectedAlbum = null; selectedPlaylist = null }, icon = { Icon(Icons.Rounded.Home, null) }, label = { Text("Home") })
                            NavigationBarItem(selected = selectedTab == 1, onClick = { selectedTab = 1; selectedAlbum = null; selectedPlaylist = null }, icon = { Icon(Icons.Rounded.Search, null) }, label = { Text("Search") })
                            NavigationBarItem(selected = selectedTab == 2, onClick = { selectedTab = 2; selectedAlbum = null; selectedPlaylist = null }, icon = { Icon(Icons.Rounded.LibraryMusic, null) }, label = { Text("Library") })
                            NavigationBarItem(selected = selectedTab == 3, onClick = { selectedTab = 3; selectedAlbum = null; selectedPlaylist = null }, icon = { Icon(Icons.Rounded.Radio, null) }, label = { Text("Radio") })
                            NavigationBarItem(selected = selectedTab == 4, onClick = { selectedTab = 4; selectedAlbum = null; selectedPlaylist = null }, icon = { Icon(Icons.Rounded.Download, null) }, label = { Text("Offline") })
                        }
                    }
                },
            ) { padding ->
                Box(Modifier.fillMaxSize().padding(padding)) {
                    centerStage()
                }
            }
        }

        if (nowPlayingOpen) {
            NowPlayingOverlay(appState = appState, onDismiss = { nowPlayingOpen = false })
        }

        if (devicesOpen) {
            DevicesAndJamDialog(appState = appState, onDismiss = { devicesOpen = false })
        }

        ui.toastMessage?.let { msg ->
            Box(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .padding(top = 42.dp)
                    .clip(RoundedCornerShape(99.dp))
                    .background(MuseColors.SurfaceElevated)
                    .padding(horizontal = 16.dp, vertical = 10.dp),
            ) {
                Text(msg, color = Color.White, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
        }
    }
}

@Composable
private fun MiniPlayerBar(
    appState: MuseAppState,
    item: PlayableItem,
    isPlaying: Boolean,
    progress: Double,
    isLiked: Boolean,
    onExpand: () -> Unit,
    onOpenDevices: () -> Unit,
) {
    val accent = MuseColors.accentFor(item.subtitle + item.title)
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 4.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(MuseColors.SurfaceElevated)
            .background(accent.copy(alpha = 0.2f))
            .clickable(onClick = onExpand),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            ArtworkBox(url = item.coverUrl, seed = item.id, size = 42.dp, cornerRadius = 8.dp)
            Column(Modifier.weight(1f)) {
                Text(item.title, color = Color.White, fontWeight = FontWeight.SemiBold, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(item.subtitle, color = MuseColors.SecondaryText, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            IconButton(onClick = onOpenDevices) {
                Icon(Icons.Rounded.SpeakerGroup, contentDescription = "Speakers & Jam", tint = MuseColors.Brand)
            }
            item.trackValue?.let { track ->
                IconButton(onClick = { appState.toggleLike(track) }) {
                    Icon(if (isLiked) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder, contentDescription = "Like", tint = if (isLiked) MuseColors.Brand else Color.White)
                }
            }
            IconButton(onClick = { appState.player.togglePlayPause() }) {
                Icon(if (isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow, contentDescription = "Play/Pause", tint = Color.White)
            }
        }
        LinearProgressIndicator(
            progress = { if (item.isLiveRadio) 1f else progress.toFloat() },
            modifier = Modifier.fillMaxWidth().height(2.dp),
            color = if (item.isLiveRadio) MuseColors.Brand else Color.White,
            trackColor = Color.White.copy(alpha = 0.14f),
        )
    }
}

@Composable
private fun HomeTabScreen(
    appState: MuseAppState,
    onOpenAlbum: (SyncAlbumDto) -> Unit,
    onOpenPlaylist: (SyncPlaylistDto) -> Unit,
    onOpenDevices: () -> Unit,
) {
    val ui by appState.uiState.collectAsState()
    LazyColumn(
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        item {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Column {
                    Text(ui.session?.serverName ?: "Muse Music", color = MuseColors.Brand, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                    Text("Good listening", color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    QualityBadgePill(ui.activeRoute.label, isLossless = ui.activeRoute.label == "LAN")
                    IconButton(onClick = onOpenDevices) {
                        Icon(Icons.Rounded.SpeakerGroup, contentDescription = "Speakers & Jam", tint = MuseColors.Brand)
                    }
                    IconButton(onClick = { appState.syncNow() }) {
                        Icon(Icons.Rounded.Refresh, contentDescription = "Sync", tint = Color.White)
                    }
                }
            }
        }

        // Quick-access tiles
        item {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Card(
                    modifier = Modifier.weight(1f).clickable { appState.playLikedSongs() },
                    colors = CardDefaults.cardColors(containerColor = MuseColors.Surface),
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Icon(Icons.Rounded.Favorite, contentDescription = null, tint = MuseColors.Brand)
                        Column {
                            Text("Liked Songs", color = Color.White, fontWeight = FontWeight.Bold, fontSize = 13.sp)
                            Text("${ui.stats.likedCount} songs", color = MuseColors.SecondaryText, fontSize = 11.sp)
                        }
                    }
                }
                Card(
                    modifier = Modifier.weight(1f).clickable {
                        val lossless = ui.tracks.filter { it.lossless }
                        if (lossless.isNotEmpty()) appState.player.playTracks(lossless, 0)
                    },
                    colors = CardDefaults.cardColors(containerColor = MuseColors.Surface),
                    shape = RoundedCornerShape(12.dp),
                ) {
                    Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        QualityBadgePill("FLAC", isLossless = true)
                        Column {
                            Text("Lossless", color = Color.White, fontWeight = FontWeight.Bold, fontSize = 13.sp)
                            Text("${ui.stats.losslessTracks} tracks", color = MuseColors.SecondaryText, fontSize = 11.sp)
                        }
                    }
                }
            }
        }

        if (ui.albums.isNotEmpty()) {
            item {
                Text("Recently Added Albums", color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(10.dp))
                LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    items(ui.albums.take(15)) { album ->
                        Column(
                            modifier = Modifier.width(140.dp).clickable { onOpenAlbum(album) },
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            ArtworkBox(url = album.coverUrl, seed = album.workId, size = 140.dp, cornerRadius = 12.dp)
                            Text(album.title, color = Color.White, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(album.artistName, color = MuseColors.SecondaryText, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        }

        if (ui.playlists.isNotEmpty()) {
            item {
                Text("Your Playlists", color = Color.White, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(8.dp))
                LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    items(ui.playlists.take(12)) { pl ->
                        Column(
                            modifier = Modifier.width(136.dp).clickable { onOpenPlaylist(pl) },
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            ArtworkBox(url = pl.coverUrl, seed = pl.id, size = 136.dp, cornerRadius = 12.dp)
                            Text(pl.title, color = Color.White, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text("${pl.trackCount} songs", color = MuseColors.SecondaryText, fontSize = 11.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SearchTabScreen(appState: MuseAppState, onOpenAlbum: (SyncAlbumDto) -> Unit) {
    var query by remember { mutableStateOf("") }
    var results by remember { mutableStateOf(LocalSearchResults()) }

    LaunchedEffect(query) {
        results = if (query.isBlank()) LocalSearchResults() else appState.searchLocal(query)
    }

    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Search Library (Instant SQLite FTS4)", color = Color.White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
        OutlinedTextField(
            value = query,
            onValueChange = { query = it },
            label = { Text("Songs, albums, artists, playlists, radio…") },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (results.tracks.isNotEmpty()) {
                item { Text("Tracks", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 13.sp) }
                itemsIndexed(results.tracks) { idx, t ->
                    TrackRow(appState, t) { appState.player.playTracks(results.tracks, idx) }
                }
            }
            if (results.albums.isNotEmpty()) {
                item { Text("Albums", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 13.sp) }
                items(results.albums) { album ->
                    Row(
                        modifier = Modifier.fillMaxWidth().clickable { onOpenAlbum(album) }.padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ArtworkBox(url = album.coverUrl, seed = album.workId, size = 46.dp, cornerRadius = 8.dp)
                        Column {
                            Text(album.title, color = Color.White, fontWeight = FontWeight.SemiBold)
                            Text(album.artistName, color = MuseColors.SecondaryText, fontSize = 12.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun LibraryTabScreen(
    appState: MuseAppState,
    onOpenAlbum: (SyncAlbumDto) -> Unit,
    onOpenPlaylist: (SyncPlaylistDto) -> Unit,
) {
    val ui by appState.uiState.collectAsState()
    var subTab by remember { mutableIntStateOf(0) }
    var filter by remember { mutableStateOf(TrackQualityFilter.ALL) }

    val filteredTracks = remember(ui.tracks, ui.likedFileIds, filter) {
        when (filter) {
            TrackQualityFilter.ALL -> ui.tracks
            TrackQualityFilter.HI_RES -> ui.tracks.filter { it.hiRes }
            TrackQualityFilter.LOSSLESS -> ui.tracks.filter { it.lossless }
            TrackQualityFilter.LIKED -> ui.tracks.filter { it.fileId in ui.likedFileIds }
        }
    }

    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text("Your Library", color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("Tracks", "Albums", "Playlists", "Artists").forEachIndexed { idx, label ->
                FilterChip(selected = subTab == idx, onClick = { subTab = idx }, label = { Text(label) })
            }
        }

        if (subTab == 0) {
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                items(TrackQualityFilter.entries) { f ->
                    FilterChip(selected = filter == f, onClick = { filter = f }, label = { Text(f.label) })
                }
            }
            LazyColumn(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                itemsIndexed(filteredTracks) { idx, t ->
                    TrackRow(appState, t) { appState.player.playTracks(filteredTracks, idx) }
                }
            }
        } else if (subTab == 1) {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                items(ui.albums) { album ->
                    Row(
                        modifier = Modifier.fillMaxWidth().clickable { onOpenAlbum(album) }.padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ArtworkBox(url = album.coverUrl, seed = album.workId, size = 54.dp, cornerRadius = 10.dp)
                        Column(Modifier.weight(1f)) {
                            Text(album.title, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(album.artistName, color = MuseColors.SecondaryText, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        } else if (subTab == 2) {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                items(ui.playlists) { pl ->
                    Row(
                        modifier = Modifier.fillMaxWidth().clickable { onOpenPlaylist(pl) }.padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ArtworkBox(url = pl.coverUrl, seed = pl.id, size = 50.dp, cornerRadius = 8.dp)
                        Column(Modifier.weight(1f)) {
                            Text(pl.title, color = Color.White, fontWeight = FontWeight.SemiBold)
                            Text("${pl.trackCount} songs", color = MuseColors.SecondaryText, fontSize = 12.sp)
                        }
                    }
                }
            }
        } else {
            LazyColumn(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                items(ui.artists) { artist ->
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ArtworkBox(url = artist.coverUrl, seed = artist.workId, size = 46.dp, cornerRadius = 23.dp)
                        Column {
                            Text(artist.name, color = Color.White, fontWeight = FontWeight.SemiBold)
                            Text("${artist.albumCount} albums", color = MuseColors.SecondaryText, fontSize = 12.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RadioTabScreen(appState: MuseAppState) {
    val ui by appState.uiState.collectAsState()
    val scope = rememberCoroutineScope()
    var query by remember { mutableStateOf("") }
    var directory by remember { mutableStateOf<List<RadioDirectoryStationDto>>(emptyList()) }
    var searching by remember { mutableStateOf(false) }

    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("Live Internet Radio", color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                label = { Text("Search 40k+ stations (jazz, soma, ambient…)") },
                singleLine = true,
                modifier = Modifier.weight(1f),
            )
            Button(
                onClick = {
                    searching = true
                    scope.launch {
                        directory = runCatching { appState.apiClient.searchRadioDirectory(query = query) }.getOrDefault(emptyList())
                        searching = false
                    }
                },
                colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
            ) {
                Text(if (searching) "…" else "Go", fontWeight = FontWeight.Bold)
            }
        }

        LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (ui.radioStations.isNotEmpty()) {
                item { Text("Saved Stations", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 13.sp) }
                items(ui.radioStations) { st ->
                    Row(
                        modifier = Modifier.fillMaxWidth().clickable { appState.player.playRadio(st) }.padding(vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ArtworkBox(url = st.favicon, seed = st.id, size = 44.dp, cornerRadius = 8.dp)
                        Column(Modifier.weight(1f)) {
                            Text(st.name, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(listOfNotNull(st.country, st.codec).joinToString(" · "), color = MuseColors.SecondaryText, fontSize = 12.sp)
                        }
                        QualityBadgePill("LIVE", isLossless = true)
                    }
                }
            }
            if (directory.isNotEmpty()) {
                item { Text("Directory Results", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 13.sp) }
                items(directory) { st ->
                    val saved = ui.radioStations.any { it.streamUrl == st.streamUrl }
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text(st.name, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Text(listOfNotNull(st.country, st.codec, st.bitrate?.let { "${it}k" }).joinToString(" · "), color = MuseColors.SecondaryText, fontSize = 12.sp)
                        }
                        OutlinedButton(onClick = { appState.toggleSaveRadioStation(st) }) {
                            Text(if (saved) "Saved" else "Save")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DownloadsAndAudioTabScreen(
    appState: MuseAppState,
    onOpenDevices: () -> Unit,
) {
    val ui by appState.uiState.collectAsState()
    val audio by appState.player.state.collectAsState()
    val ctx = LocalContext.current

    LazyColumn(
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        item {
            Text("Downloads & Audio", color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
        }
        item {
            Card(colors = CardDefaults.cardColors(containerColor = MuseColors.Surface), shape = RoundedCornerShape(14.dp)) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Muse Connect & Multi-Room", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 13.sp)
                    Text(
                        "${ui.players.size} speakers detected · ${if (ui.activeJam != null) "In Jam ${ui.activeJam?.code}" else "No active Jam"}",
                        color = Color.White,
                        fontSize = 13.sp,
                    )
                    Button(
                        onClick = onOpenDevices,
                        colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Open Speakers & Muse Jam", fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
        item {
            Card(colors = CardDefaults.cardColors(containerColor = MuseColors.Surface), shape = RoundedCornerShape(14.dp)) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Offline Storage", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 13.sp)
                    Text(
                        "${Formatter.formatShortFileSize(ctx, ui.offlineUsedBytes)} / ${ui.maxOfflineGb} GB · ${ui.downloadedFileIds.size} tracks downloaded",
                        color = Color.White,
                        fontSize = 13.sp,
                    )
                    ui.downloadProgress?.let { prog ->
                        Text("Downloading ${prog.bundleTitle} (${prog.completedTracks}/${prog.totalTracks})", color = MuseColors.Brand, fontSize = 12.sp)
                        LinearProgressIndicator(progress = { prog.fraction }, modifier = Modifier.fillMaxWidth(), color = MuseColors.Brand)
                    }
                    val likedPinned = ui.offlineBundles.any { it.bundleKey == "liked" }
                    Button(
                        onClick = {
                            if (likedPinned) appState.unpinOffline("liked")
                            else appState.pinOffline(listOf(BatchOfflineManifestItemRequest(kind = "liked")))
                        },
                        enabled = ui.downloadProgress == null,
                        colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text(if (likedPinned) "Remove Liked Songs Download" else "Download All Liked Songs", fontWeight = FontWeight.Bold)
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("Wi-Fi Only Downloads", color = Color.White, fontSize = 14.sp)
                        Switch(checked = ui.downloadWifiOnly, onCheckedChange = { appState.updateOfflinePreferences(wifiOnly = it) })
                    }
                    if (ui.offlineBundles.isNotEmpty()) {
                        OutlinedButton(onClick = { appState.clearOfflineDownloads() }, modifier = Modifier.fillMaxWidth()) {
                            Text("Clear All Downloads", color = Color(0xFFF87171))
                        }
                    }
                }
            }
        }
        item {
            Card(colors = CardDefaults.cardColors(containerColor = MuseColors.Surface), shape = RoundedCornerShape(14.dp)) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("Streaming Quality", color = MuseColors.Brand, fontWeight = FontWeight.Bold, fontSize = 13.sp)
                    Text("Wi-Fi: ${audio.wifiProfile.displayName}", color = Color.White, fontSize = 13.sp)
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        items(MobileStreamProfile.entries) { p ->
                            FilterChip(
                                selected = audio.wifiProfile == p,
                                onClick = { appState.player.setStreamingProfiles(p, audio.cellularProfile) },
                                label = { Text(p.name) },
                            )
                        }
                    }
                    Text("Cellular: ${audio.cellularProfile.displayName}", color = Color.White, fontSize = 13.sp)
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        items(MobileStreamProfile.entries) { p ->
                            FilterChip(
                                selected = audio.cellularProfile == p,
                                onClick = { appState.player.setStreamingProfiles(audio.wifiProfile, p) },
                                label = { Text(p.name) },
                            )
                        }
                    }
                }
            }
        }
        item {
            OutlinedButton(onClick = { appState.signOut() }, modifier = Modifier.fillMaxWidth()) {
                Text("Sign Out & Revoke Device", color = Color(0xFFF87171))
            }
        }
    }
}

@Composable
private fun AlbumDetailScreen(appState: MuseAppState, album: SyncAlbumDto, onBack: () -> Unit) {
    val ui by appState.uiState.collectAsState()
    var songs by remember { mutableStateOf<List<SyncTrackDto>>(emptyList()) }
    LaunchedEffect(album.workId) { songs = appState.albumTracks(album.workId) }

    val bundleKey = "album:${album.workId}"
    val isPinned = ui.offlineBundles.any { it.bundleKey == bundleKey }

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Back", tint = Color.White) }
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ArtworkBox(url = album.coverUrl, seed = album.workId, size = 210.dp, cornerRadius = 16.dp)
                Text(album.title, color = Color.White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                Text(listOfNotNull(album.artistName, album.year?.toString()).joinToString(" · "), color = MuseColors.SecondaryText)
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button(
                        onClick = { if (songs.isNotEmpty()) appState.player.playTracks(songs, 0) },
                        colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                    ) { Text("Play", fontWeight = FontWeight.Bold) }
                    OutlinedButton(onClick = { if (songs.isNotEmpty()) appState.player.playTracks(songs.shuffled(), 0) }) { Text("Shuffle") }
                    IconButton(onClick = {
                        if (isPinned) appState.unpinOffline(bundleKey)
                        else appState.pinOffline(listOf(BatchOfflineManifestItemRequest("album", album.workId, album.mbid)))
                    }) {
                        Icon(if (isPinned) Icons.Rounded.DownloadDone else Icons.Rounded.Download, contentDescription = "Download", tint = if (isPinned) MuseColors.Brand else Color.White)
                    }
                }
            }
        }
        itemsIndexed(songs) { idx, t ->
            TrackRow(appState, t) { appState.player.playTracks(songs, idx) }
        }
    }
}

@Composable
private fun PlaylistDetailScreen(appState: MuseAppState, playlist: SyncPlaylistDto, onBack: () -> Unit) {
    val ui by appState.uiState.collectAsState()
    val bundleKey = "playlist:${playlist.id}"
    val isPinned = ui.offlineBundles.any { it.bundleKey == bundleKey }

    LazyColumn(contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        item {
            IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = "Back", tint = Color.White) }
            Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                ArtworkBox(url = playlist.coverUrl, seed = playlist.id, size = 190.dp, cornerRadius = 16.dp)
                Text(playlist.title, color = Color.White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button(
                        onClick = { appState.playPlaylist(playlist, 0) },
                        colors = ButtonDefaults.buttonColors(containerColor = MuseColors.Brand, contentColor = Color.Black),
                    ) { Text("Play Playlist", fontWeight = FontWeight.Bold) }
                    IconButton(onClick = {
                        if (isPinned) appState.unpinOffline(bundleKey)
                        else appState.pinOffline(listOf(BatchOfflineManifestItemRequest("playlist", playlist.id)))
                    }) {
                        Icon(if (isPinned) Icons.Rounded.DownloadDone else Icons.Rounded.Download, contentDescription = "Download", tint = if (isPinned) MuseColors.Brand else Color.White)
                    }
                }
            }
        }
        itemsIndexed(playlist.tracks) { idx, pt ->
            Row(
                modifier = Modifier.fillMaxWidth().clickable { appState.playPlaylist(playlist, idx) }.padding(vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                ArtworkBox(url = pt.coverUrl, seed = pt.id, size = 44.dp, cornerRadius = 8.dp)
                Column(Modifier.weight(1f)) {
                    Text(pt.title, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(pt.artistName, color = MuseColors.SecondaryText, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (pt.fileId == null) QualityBadgePill("Unowned")
            }
        }
    }
}

@Composable
fun TrackRow(appState: MuseAppState, track: SyncTrackDto, onPlay: () -> Unit) {
    val ui by appState.uiState.collectAsState()
    val audio by appState.player.state.collectAsState()
    val isCur = audio.currentItem?.id == "file:${track.fileId}"
    val liked = track.fileId in ui.likedFileIds
    val downloaded = track.fileId in ui.downloadedFileIds

    Row(
        modifier = Modifier.fillMaxWidth().clickable(onClick = onPlay).padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        ArtworkBox(url = track.coverUrl, seed = track.fileId, size = 46.dp, cornerRadius = 8.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(track.title, color = if (isCur) MuseColors.Brand else Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (downloaded) Icon(Icons.Rounded.DownloadDone, contentDescription = null, tint = MuseColors.Brand, modifier = Modifier.size(13.dp))
                Text(track.artistName, color = MuseColors.SecondaryText, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (track.hiRes || track.lossless) {
                    QualityBadgePill(track.qualityBadge, isHiRes = track.hiRes, isLossless = track.lossless)
                }
            }
        }
        IconButton(onClick = { appState.toggleLike(track) }) {
            Icon(
                if (liked) Icons.Rounded.Favorite else Icons.Rounded.FavoriteBorder,
                contentDescription = "Like",
                tint = if (liked) MuseColors.Brand else Color.White.copy(alpha = 0.45f),
            )
        }
    }
}
