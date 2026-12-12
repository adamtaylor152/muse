package com.muse360.music.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

val MuseJson = Json {
    ignoreUnknownKeys = true
    isLenient = true
    encodeDefaults = true
    explicitNulls = false
}

const val MUSIC_PROTOCOL_VERSION = 1

@Serializable
enum class MobilePlatform {
    @SerialName("ios") IOS,
    @SerialName("ipados") IPADOS,
    @SerialName("android") ANDROID,
    @SerialName("android_tablet") ANDROID_TABLET,
    @SerialName("watchos") WATCHOS,
    @SerialName("wearos") WEAROS,
}

@Serializable
enum class MobileStreamProfile(val displayName: String) {
    @SerialName("original") ORIGINAL("Original (Lossless)"),
    @SerialName("high") HIGH("High · 256k"),
    @SerialName("medium") MEDIUM("Medium · 160k"),
    @SerialName("low") LOW("Data Saver · 96k"),
}

@Serializable
enum class MobileAudioFormat(val ext: String) {
    @SerialName("opus") OPUS("opus"),
    @SerialName("aac") AAC("m4a"),
    @SerialName("mp3") MP3("mp3"),
    @SerialName("flac") FLAC("flac"),
}

enum class ConnectionRoute(val label: String) {
    LAN("LAN"),
    WAN("WAN"),
    OFFLINE("OFFLINE"),
}

@Serializable
data class AuthMethodsDto(
    val local: Boolean = true,
    val plex: Boolean = false,
    val jellyfin: Boolean = false,
    val oidc: Boolean = false,
)

@Serializable
data class ServerDiscoveryInfo(
    val protocolVersion: Int = MUSIC_PROTOCOL_VERSION,
    val serverId: String,
    val serverName: String,
    val version: String,
    val lanUrl: String,
    val publicUrl: String? = null,
    val authRequired: Boolean = true,
    val authMethods: AuthMethodsDto = AuthMethodsDto(),
)

@Serializable
data class MobileAuthUserDto(
    val id: String,
    val username: String,
    val email: String? = null,
    val roles: List<String> = emptyList(),
    val avatar: String? = null,
)

@Serializable
data class MobileAuthSessionResponse(
    val protocolVersion: Int = MUSIC_PROTOCOL_VERSION,
    val deviceId: String,
    val clientDeviceId: String,
    val deviceName: String,
    val platform: MobilePlatform,
    val accessToken: String,
    val accessExpiresAt: String,
    val refreshToken: String,
    val refreshExpiresAt: String,
    val server: ServerDiscoveryInfo,
    val user: MobileAuthUserDto? = null,
)

@Serializable
data class StoredServerSession(
    val serverId: String,
    val serverName: String,
    val lanUrl: String,
    val publicUrl: String? = null,
    val deviceId: String,
    val clientDeviceId: String,
    val accessToken: String,
    val refreshToken: String,
    val username: String? = null,
)

@Serializable
data class MobilePairingPayload(
    val protocolVersion: Int = MUSIC_PROTOCOL_VERSION,
    val code: String,
    val lanUrl: String? = null,
    val publicUrl: String? = null,
    val serverName: String? = null,
)

// MARK: - Delta Sync DTOs

@Serializable
data class SyncAudioAnalysisDto(
    val trackLufs: Double? = null,
    val trackPeakDb: Double? = null,
    val trackGainDb: Double? = null,
    val albumLufs: Double? = null,
    val albumGainDb: Double? = null,
    val albumPeakDb: Double? = null,
    val loudnessRange: Double? = null,
    val bpm: Double? = null,
    val musicalKey: String? = null,
    val introEndSec: Double? = null,
    val outroStartSec: Double? = null,
    val durationSec: Double? = null,
    val waveformPeaks: List<Int> = emptyList(),
)

@Serializable
data class SyncTrackDto(
    val fileId: String,
    val workId: String,
    val unitId: String? = null,
    val mbid: String? = null,
    val albumMbid: String? = null,
    val artistMbid: String? = null,
    val title: String,
    val artistName: String,
    val albumTitle: String? = null,
    val year: Int? = null,
    val discNumber: Int? = null,
    val trackNumber: Int? = null,
    val coverUrl: String? = null,
    val durationMs: Int? = null,
    val sizeBytes: Long = 0,
    val audioFormat: String? = null,
    val bitDepth: Int? = null,
    val sampleRateKhz: Double? = null,
    val bitrateKbps: Int? = null,
    val lossless: Boolean = false,
    val hiRes: Boolean = false,
    val genres: List<String> = emptyList(),
    val addedAt: String? = null,
    val updatedAt: String = "",
    val streamPath: String = "",
    val analysis: SyncAudioAnalysisDto? = null,
) {
    val qualityBadge: String
        get() = when {
            hiRes && bitDepth != null && sampleRateKhz != null -> "${audioFormat?.uppercase() ?: "FLAC"} $bitDepth/${sampleRateKhz.toInt()}"
            hiRes -> "HI-RES ${audioFormat?.uppercase() ?: "FLAC"}"
            lossless -> audioFormat?.uppercase() ?: "FLAC"
            bitrateKbps != null -> "${audioFormat?.uppercase() ?: "AUDIO"} ${bitrateKbps}k"
            else -> audioFormat?.uppercase() ?: "AUDIO"
        }
}

@Serializable
data class SyncAlbumDto(
    val workId: String,
    val mbid: String? = null,
    val artistMbid: String? = null,
    val title: String,
    val artistName: String,
    val year: Int? = null,
    val coverUrl: String? = null,
    val trackCount: Int = 0,
    val genres: List<String> = emptyList(),
    val addedAt: String? = null,
    val updatedAt: String = "",
)

@Serializable
data class SyncArtistDto(
    val workId: String,
    val mbid: String? = null,
    val name: String,
    val coverUrl: String? = null,
    val albumCount: Int = 0,
    val genres: List<String> = emptyList(),
    val addedAt: String? = null,
    val updatedAt: String = "",
)

@Serializable
data class SyncPlaylistTrackDto(
    val id: String,
    val position: Int,
    val fileId: String? = null,
    val workId: String? = null,
    val mbid: String? = null,
    val albumMbid: String? = null,
    val title: String,
    val artistName: String,
    val albumTitle: String? = null,
    val coverUrl: String? = null,
    val durationMs: Int? = null,
)

@Serializable
data class SyncPlaylistDto(
    val id: String,
    val title: String,
    val description: String? = null,
    val folderName: String? = null,
    val pinned: Boolean = false,
    val collaborative: Boolean = false,
    val isShared: Boolean = false,
    val coverUrl: String? = null,
    val trackCount: Int = 0,
    val updatedAt: String = "",
    val tracks: List<SyncPlaylistTrackDto> = emptyList(),
)

@Serializable
data class SyncLikeDto(
    val kind: String,
    val targetId: String,
    val fileId: String? = null,
    val workId: String? = null,
    val title: String? = null,
    val artistName: String? = null,
    val rating: Int? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
)

@Serializable
data class SyncRadioStationDto(
    val id: String,
    val stationUuid: String? = null,
    val name: String,
    val streamUrl: String,
    val proxyUrl: String,
    val homepage: String? = null,
    val favicon: String? = null,
    val country: String? = null,
    val language: String? = null,
    val tags: List<String> = emptyList(),
    val codec: String? = null,
    val bitrate: Int? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
)

@Serializable
data class SyncLyricOffsetDto(
    val fileId: String,
    val offsetMs: Int,
    val updatedAt: String = "",
)

@Serializable
data class SyncTombstoneDto(
    val seq: Long,
    val entityType: String,
    val entityId: String,
    val deletedAt: String = "",
)

@Serializable
data class MusicDeltaSyncResponse(
    val protocolVersion: Int = MUSIC_PROTOCOL_VERSION,
    val serverId: String,
    val mode: String,
    val cursor: String? = null,
    val nextCursor: String,
    val hasMore: Boolean = false,
    val syncedAt: String = "",
    val tracks: List<SyncTrackDto> = emptyList(),
    val albums: List<SyncAlbumDto> = emptyList(),
    val artists: List<SyncArtistDto> = emptyList(),
    val playlists: List<SyncPlaylistDto> = emptyList(),
    val likes: List<SyncLikeDto> = emptyList(),
    val radioStations: List<SyncRadioStationDto> = emptyList(),
    val lyricOffsets: List<SyncLyricOffsetDto> = emptyList(),
    val tombstones: List<SyncTombstoneDto> = emptyList(),
)

// MARK: - Batch Offline Manifest DTOs

@Serializable
data class BatchOfflineManifestItemRequest(
    val kind: String,
    val id: String? = null,
    val mbid: String? = null,
)

@Serializable
data class BatchOfflineManifestRequest(
    val items: List<BatchOfflineManifestItemRequest>,
    val profile: MobileStreamProfile? = MobileStreamProfile.HIGH,
    val format: MobileAudioFormat? = MobileAudioFormat.OPUS,
)

@Serializable
data class OfflineTrackAssetDto(
    val fileId: String,
    val workId: String,
    val title: String,
    val artist: String,
    val album: String? = null,
    val coverUrl: String? = null,
    val durationMs: Int? = null,
    val sizeBytes: Long = 0,
    val etag: String,
    val audioFormat: String? = null,
    val bitDepth: Int? = null,
    val sampleRateKhz: Double? = null,
    val bitrateKbps: Int? = null,
    val streamUrl: String,
    val audioMetaUrl: String,
    val lyricsUrl: String,
)

@Serializable
data class BatchOfflineManifestBundleDto(
    val bundleKey: String,
    val kind: String,
    val title: String,
    val subtitle: String,
    val coverUrl: String? = null,
    val totalTracks: Int,
    val totalBytesEstimate: Long,
    val fileIds: List<String> = emptyList(),
)

@Serializable
data class BatchOfflineMissingBundleDto(
    val kind: String,
    val id: String? = null,
    val mbid: String? = null,
    val reason: String,
)

@Serializable
data class BatchOfflineManifestResponse(
    val protocolVersion: Int = MUSIC_PROTOCOL_VERSION,
    val profile: MobileStreamProfile,
    val format: MobileAudioFormat? = null,
    val bundles: List<BatchOfflineManifestBundleDto> = emptyList(),
    val missingBundles: List<BatchOfflineMissingBundleDto> = emptyList(),
    val uniqueTracks: List<OfflineTrackAssetDto> = emptyList(),
    val totalUniqueTracks: Int = 0,
    val totalUniqueBytesEstimate: Long = 0,
)

// MARK: - Automotive Browse Tree DTOs

@Serializable
data class AutomotiveTreeNodeDto(
    val id: String,
    val kind: String,
    val title: String,
    val subtitle: String? = null,
    val artworkUrl: String? = null,
    val playable: Boolean = false,
    val browsable: Boolean = false,
    val fileId: String? = null,
    val streamUrl: String? = null,
    val durationMs: Int? = null,
    val trackCount: Int? = null,
    val badge: String? = null,
)

@Serializable
data class AutomotiveTreeResponse(
    val protocolVersion: Int = MUSIC_PROTOCOL_VERSION,
    val parentId: String,
    val title: String,
    val nodes: List<AutomotiveTreeNodeDto> = emptyList(),
)

// MARK: - Lyrics, Radio Directory, Scrobble Outbox & Connect / Multi-Room / Jam

@Serializable
data class LyricsApiResponse(
    val syncedLyrics: String? = null,
    val plainLyrics: String? = null,
    val offsetMs: Int? = null,
    val source: String? = null,
)

@Serializable
data class RadioDirectoryStationDto(
    val stationUuid: String,
    val name: String,
    val streamUrl: String,
    val homepage: String? = null,
    val favicon: String? = null,
    val country: String? = null,
    val language: String? = null,
    val tags: List<String> = emptyList(),
    val codec: String? = null,
    val bitrate: Int? = null,
    val votes: Int = 0,
    val clickcount: Int = 0,
)

@Serializable
data class OfflineScrobbleEntry(
    val playId: String,
    val fileId: String,
    val listenedMs: Int,
    val durationMs: Int? = null,
    val title: String,
    val artistName: String,
    val albumTitle: String? = null,
    val playedAtMs: Long = System.currentTimeMillis(),
)

@Serializable
data class ConnectTrackDto(
    val key: String,
    val fileId: String? = null,
    val streamUrl: String? = null,
    val title: String,
    val artist: String,
    val album: String? = null,
    val coverUrl: String? = null,
    val durationMs: Int? = null,
)

@Serializable
data class MergedPlayerDto(
    val id: String,
    val name: String,
    val primaryProtocol: String,
    val protocols: List<String> = emptyList(),
    val capabilities: List<String> = emptyList(),
    val host: String = "",
    val model: String? = null,
    val manufacturer: String? = null,
    val state: String = "idle",
    val volume: Double = 1.0,
    val muted: Boolean = false,
    val currentTrack: ConnectTrackDto? = null,
    val positionSec: Double = 0.0,
    val durationSec: Double = 0.0,
    val queue: List<ConnectTrackDto> = emptyList(),
    val queueIndex: Int = 0,
    val groupId: String? = null,
    val groupCoordinatorId: String? = null,
    val groupMemberIds: List<String>? = null,
    val online: Boolean = true,
) {
    val supportsGrouping: Boolean get() = capabilities.contains("group")
    val protocolBadge: String
        get() = when (primaryProtocol.lowercase()) {
            "sonos" -> "Sonos"
            "airplay" -> "AirPlay"
            "cast" -> "Google Cast"
            "homeassistant" -> "Home Assistant"
            "sendspin" -> "Sendspin"
            "snapcast" -> "Snapcast"
            "squeezelite" -> "Squeezelite"
            "wiim" -> "WiiM"
            "heos" -> "HEOS"
            "bluos" -> "BluOS"
            "musiccast" -> "MusicCast"
            "dlna" -> "DLNA"
            "mpd" -> "MPD"
            "jukebox" -> "Server DAC"
            "connect" -> "Muse Connect"
            else -> primaryProtocol.uppercase()
        }
}

@Serializable
data class JamParticipantDto(
    val id: String,
    val name: String,
    val joinedAt: String = "",
)

@Serializable
data class JamSessionDto(
    val id: String,
    val code: String,
    val hostUserId: String,
    val hostName: String,
    val targetPlayerId: String? = null,
    val title: String,
    val queue: List<ConnectTrackDto> = emptyList(),
    val queueIndex: Int = 0,
    val playing: Boolean = false,
    val positionSec: Double = 0.0,
    val allowGuestControl: Boolean = true,
    val participants: List<JamParticipantDto> = emptyList(),
    val expiresAt: String = "",
)

@Serializable
data class ConnectCommandPayload(
    val action: String,
    val queue: List<ConnectTrackDto>? = null,
    val queueIndex: Int? = null,
    val positionSec: Double? = null,
    val volume: Double? = null,
    val muted: Boolean? = null,
    val coordinatorId: String? = null,
)

@Serializable
data class ConnectAnnouncePayload(
    val audioUrl: String? = null,
    val text: String? = null,
    val title: String? = null,
    val volume: Double? = null,
    val chime: Boolean? = null,
    val fromUser: String? = null,
)

sealed interface MuseSseMessage {
    data object PlayersUpdated : MuseSseMessage
    data class ConnectCommand(val targetClientId: String, val command: ConnectCommandPayload, val fromUser: String?) : MuseSseMessage
    data class ConnectAnnounce(val targetClientId: String, val announce: ConnectAnnouncePayload) : MuseSseMessage
    data class JamUpdated(val code: String, val kind: String) : MuseSseMessage
}

@Serializable
data class LibraryStatsSnapshot(
    val totalTracks: Int = 0,
    val losslessTracks: Int = 0,
    val hiResTracks: Int = 0,
    val totalAlbums: Int = 0,
    val totalArtists: Int = 0,
    val totalPlaylists: Int = 0,
    val likedCount: Int = 0,
    val radioCount: Int = 0,
    val pendingScrobbles: Int = 0,
)
