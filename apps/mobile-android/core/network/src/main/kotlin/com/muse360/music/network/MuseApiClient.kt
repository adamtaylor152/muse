package com.muse360.music.network

import com.muse360.music.model.AutomotiveTreeResponse
import com.muse360.music.model.BatchOfflineManifestRequest
import com.muse360.music.model.BatchOfflineManifestResponse
import com.muse360.music.model.ConnectCommandPayload
import com.muse360.music.model.ConnectTrackDto
import com.muse360.music.model.ConnectionRoute
import com.muse360.music.model.JamSessionDto
import com.muse360.music.model.LyricsApiResponse
import com.muse360.music.model.MergedPlayerDto
import com.muse360.music.model.MobileAudioFormat
import com.muse360.music.model.MobileAuthSessionResponse
import com.muse360.music.model.MobilePairingPayload
import com.muse360.music.model.MobilePlatform
import com.muse360.music.model.MobileStreamProfile
import com.muse360.music.model.MuseJson
import com.muse360.music.model.MusicDeltaSyncResponse
import com.muse360.music.model.OfflineScrobbleEntry
import com.muse360.music.model.RadioDirectoryStationDto
import com.muse360.music.model.ServerDiscoveryInfo
import com.muse360.music.model.StoredServerSession
import com.muse360.music.model.SyncRadioStationDto
import com.muse360.music.model.SyncTrackDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class MuseApiException(val statusCode: Int, message: String) : IOException(message)

class MuseApiClient(
    private val credentialStore: SessionCredentialStore,
    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build(),
) {
    private val router = ServerRouter(httpClient)
    private val refreshMutex = Mutex()
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    suspend fun currentSession(): StoredServerSession? = credentialStore.load()

    suspend fun refreshRoute(): ConnectionRoute {
        val s = credentialStore.load() ?: return ConnectionRoute.OFFLINE
        return router.resolveRoute(s.lanUrl, s.publicUrl).first
    }

    suspend fun currentBaseUrl(): String? {
        val existing = router.activeBaseUrl
        if (existing != null) return existing
        val s = credentialStore.load() ?: return null
        return router.resolveRoute(s.lanUrl, s.publicUrl).second
    }

    suspend fun authorizationHeaders(): Map<String, String> {
        val token = credentialStore.load()?.accessToken ?: return emptyMap()
        return mapOf("Authorization" to "Bearer $token")
    }

    suspend fun absoluteUrl(pathOrUrl: String): String? {
        if (pathOrUrl.startsWith("http://") || pathOrUrl.startsWith("https://")) return pathOrUrl
        val base = currentBaseUrl() ?: return null
        val slash = if (pathOrUrl.startsWith("/")) pathOrUrl else "/$pathOrUrl"
        return "$base$slash"
    }

    suspend fun streamUrl(
        fileId: String,
        profile: MobileStreamProfile,
        format: MobileAudioFormat = MobileAudioFormat.OPUS,
    ): String? {
        val base = currentBaseUrl() ?: return null
        val enc = URLEncoder.encode(fileId, "UTF-8")
        return if (profile == MobileStreamProfile.ORIGINAL) {
            "$base/api/music/stream/$enc"
        } else {
            "$base/api/music/stream/$enc?profile=${profile.name.lowercase()}&format=${format.name.lowercase()}"
        }
    }

    suspend fun discover(baseUrl: String): ServerDiscoveryInfo = withContext(Dispatchers.IO) {
        val clean = baseUrl.trim().trimEnd('/')
        val req = Request.Builder().url("$clean/api/v1/music/discovery").get().build()
        httpClient.newCall(req).execute().use { res ->
            val body = res.body?.string().orEmpty()
            if (!res.isSuccessful) throw MuseApiException(res.code, extractError(body, "Discovery failed (${res.code})"))
            MuseJson.decodeFromString<ServerDiscoveryInfo>(body)
        }
    }

    suspend fun redeemPairing(
        payload: MobilePairingPayload,
        clientDeviceId: String,
        deviceName: String,
        platform: MobilePlatform = MobilePlatform.ANDROID,
    ): StoredServerSession {
        @Serializable
        data class RedeemBody(
            val code: String,
            val clientDeviceId: String,
            val deviceName: String,
            val platform: MobilePlatform,
        )
        val (_, origin) = router.resolveRoute(payload.lanUrl, payload.publicUrl)
        val target = origin ?: throw MuseApiException(0, "Unable to reach server LAN or WAN URL")
        val bodyStr = MuseJson.encodeToString(RedeemBody(payload.code, clientDeviceId, deviceName, platform))
        val authRes = postUnauthenticated<MobileAuthSessionResponse>("$target/api/v1/auth/mobile/pair/redeem", bodyStr)
        return persistSession(authRes, payload.lanUrl ?: target, payload.publicUrl)
    }

    suspend fun login(
        baseUrl: String,
        username: String,
        password: String,
        clientDeviceId: String,
        deviceName: String,
        platform: MobilePlatform = MobilePlatform.ANDROID,
    ): StoredServerSession {
        @Serializable
        data class LoginBody(
            val username: String,
            val password: String,
            val clientDeviceId: String,
            val deviceName: String,
            val platform: MobilePlatform,
        )
        val clean = baseUrl.trim().trimEnd('/')
        val bodyStr = MuseJson.encodeToString(LoginBody(username, password, clientDeviceId, deviceName, platform))
        val authRes = postUnauthenticated<MobileAuthSessionResponse>("$clean/api/v1/auth/mobile/login", bodyStr)
        return persistSession(authRes, authRes.server.lanUrl.ifBlank { clean }, authRes.server.publicUrl)
    }

    suspend fun signOut() {
        val s = credentialStore.load()
        if (s != null) {
            runCatching { request("/api/v1/auth/mobile/devices/${URLEncoder.encode(s.deviceId, "UTF-8")}", "DELETE") }
        }
        credentialStore.save(null)
    }

    suspend fun fetchDeltaSync(cursor: String? = null, limit: Int = 500): MusicDeltaSyncResponse {
        val qs = buildString {
            append("?limit=").append(limit)
            if (!cursor.isNullOrBlank()) append("&cursor=").append(URLEncoder.encode(cursor, "UTF-8"))
        }
        return MuseJson.decodeFromString(request("/api/v1/music/sync$qs", "GET"))
    }

    suspend fun setTrackLiked(track: SyncTrackDto, liked: Boolean) {
        val enc = URLEncoder.encode(track.fileId, "UTF-8")
        if (liked) {
            @Serializable
            data class LikeBody(val fileId: String, val workId: String, val title: String, val artistName: String, val albumTitle: String?)
            val body = MuseJson.encodeToString(LikeBody(track.fileId, track.workId, track.title, track.artistName, track.albumTitle))
            request("/api/music/likes/track/$enc", "PUT", body)
        } else {
            request("/api/music/likes/track/$enc", "DELETE")
        }
    }

    suspend fun fetchLyrics(artist: String, title: String, fileId: String, album: String? = null): LyricsApiResponse {
        val qs = buildString {
            append("?artist=").append(URLEncoder.encode(artist, "UTF-8"))
            append("&title=").append(URLEncoder.encode(title, "UTF-8"))
            append("&fileId=").append(URLEncoder.encode(fileId, "UTF-8"))
            if (!album.isNullOrBlank()) append("&album=").append(URLEncoder.encode(album, "UTF-8"))
        }
        return MuseJson.decodeFromString(request("/api/music/lyrics$qs", "GET"))
    }

    suspend fun saveLyricOffset(fileId: String, offsetMs: Int) {
        @Serializable
        data class OffsetBody(val offsetMs: Int)
        val enc = URLEncoder.encode(fileId, "UTF-8")
        request("/api/music/lyrics/offset/$enc", "PUT", MuseJson.encodeToString(OffsetBody(offsetMs)))
    }

    suspend fun submitScrobbleBatch(entries: List<OfflineScrobbleEntry>) {
        if (entries.isEmpty()) return
        @Serializable
        data class BatchBody(val plays: List<OfflineScrobbleEntry>)
        request("/api/music/scrobble-play/batch", "POST", MuseJson.encodeToString(BatchBody(entries)))
    }

    suspend fun fetchBatchOfflineManifest(req: BatchOfflineManifestRequest): BatchOfflineManifestResponse =
        MuseJson.decodeFromString(request("/api/v1/music/offline/manifest/batch", "POST", MuseJson.encodeToString(req)))

    suspend fun fetchAutomotiveTree(parentId: String = "root"): AutomotiveTreeResponse {
        val qs = "?parentId=${URLEncoder.encode(parentId, "UTF-8")}"
        return MuseJson.decodeFromString(request("/api/v1/music/automotive/tree$qs", "GET"))
    }

    suspend fun searchRadioDirectory(query: String? = null, tag: String? = null, limit: Int = 24): List<RadioDirectoryStationDto> {
        @Serializable
        data class Envelope(val stations: List<RadioDirectoryStationDto> = emptyList())
        val qs = buildString {
            append("?limit=").append(limit)
            if (!query.isNullOrBlank()) append("&q=").append(URLEncoder.encode(query, "UTF-8"))
            if (!tag.isNullOrBlank()) append("&tag=").append(URLEncoder.encode(tag, "UTF-8"))
        }
        return MuseJson.decodeFromString<Envelope>(request("/api/music/radio/search$qs", "GET")).stations
    }

    suspend fun saveRadioStation(station: RadioDirectoryStationDto): SyncRadioStationDto {
        @Serializable
        data class SaveBody(
            val stationUuid: String,
            val name: String,
            val streamUrl: String,
            val homepage: String?,
            val favicon: String?,
            val country: String?,
            val language: String?,
            val tags: List<String>,
            val codec: String?,
            val bitrate: Int?,
        )
        val body = MuseJson.encodeToString(
            SaveBody(
                station.stationUuid, station.name, station.streamUrl, station.homepage,
                station.favicon, station.country, station.language, station.tags, station.codec, station.bitrate,
            ),
        )
        return MuseJson.decodeFromString(request("/api/music/radio/stations", "POST", body))
    }

    suspend fun deleteRadioStation(id: String) {
        request("/api/music/radio/stations/${URLEncoder.encode(id, "UTF-8")}", "DELETE")
    }

    // MARK: - Muse Connect, Multi-Room Speakers & Muse Jam

    suspend fun fetchPlayers(): List<MergedPlayerDto> {
        @Serializable
        data class Envelope(val players: List<MergedPlayerDto> = emptyList())
        return MuseJson.decodeFromString<Envelope>(request("/api/music/players", "GET")).players
    }

    suspend fun discoverPlayers(timeoutMs: Int = 2500): List<MergedPlayerDto> {
        @Serializable
        data class Body(val timeoutMs: Int)
        @Serializable
        data class Envelope(val players: List<MergedPlayerDto> = emptyList())
        return MuseJson.decodeFromString<Envelope>(
            request("/api/music/players/discover", "POST", MuseJson.encodeToString(Body(timeoutMs))),
        ).players
    }

    suspend fun registerConnectClient(
        clientId: String,
        name: String,
        deviceType: String,
        state: String,
        volume: Double,
        muted: Boolean,
        currentTrack: ConnectTrackDto?,
        positionSec: Double,
        durationSec: Double,
        queue: List<ConnectTrackDto>,
        queueIndex: Int,
    ) {
        @Serializable
        data class RegisterBody(
            val clientId: String,
            val name: String,
            val deviceType: String,
            val state: String,
            val volume: Double,
            val muted: Boolean,
            val currentTrack: ConnectTrackDto?,
            val positionSec: Double,
            val durationSec: Double,
            val queue: List<ConnectTrackDto>,
            val queueIndex: Int,
        )
        val body = MuseJson.encodeToString(
            RegisterBody(
                clientId, name, deviceType, state, volume, muted,
                currentTrack, positionSec, durationSec, queue.take(150), queueIndex,
            ),
        )
        request("/api/music/connect/register", "POST", body)
    }

    suspend fun unregisterConnectClient(clientId: String) {
        runCatching { request("/api/music/connect/${URLEncoder.encode(clientId, "UTF-8")}", "DELETE") }
    }

    suspend fun sendPlayerCommand(playerId: String, command: ConnectCommandPayload) {
        request("/api/music/players/${URLEncoder.encode(playerId, "UTF-8")}/command", "POST", MuseJson.encodeToString(command))
    }

    suspend fun sendPlayerAnnouncement(playerId: String, text: String?, chime: Boolean = false, volume: Double = 0.7) {
        @Serializable
        data class AnnBody(val text: String?, val chime: Boolean?, val volume: Double)
        val clean = text?.trim()?.takeIf { it.isNotEmpty() }
        val body = MuseJson.encodeToString(AnnBody(clean, if (clean == null) true else if (chime) true else null, volume.coerceIn(0.1, 1.0)))
        request("/api/music/players/${URLEncoder.encode(playerId, "UTF-8")}/announce", "POST", body)
    }

    suspend fun fetchJams(): List<JamSessionDto> {
        @Serializable
        data class Envelope(val sessions: List<JamSessionDto> = emptyList())
        return MuseJson.decodeFromString<Envelope>(request("/api/music/jam", "GET")).sessions
    }

    suspend fun createJam(
        title: String?,
        targetPlayerId: String?,
        queue: List<ConnectTrackDto>,
        queueIndex: Int,
        playing: Boolean,
        positionSec: Double,
    ): JamSessionDto {
        @Serializable
        data class Body(
            val title: String?,
            val targetPlayerId: String?,
            val queue: List<ConnectTrackDto>,
            val queueIndex: Int,
            val playing: Boolean,
            val positionSec: Double,
            val allowGuestControl: Boolean = true,
        )
        return MuseJson.decodeFromString(
            request("/api/music/jam", "POST", MuseJson.encodeToString(Body(title, targetPlayerId, queue.take(150), queueIndex, playing, positionSec))),
        )
    }

    suspend fun joinJam(code: String): JamSessionDto {
        val enc = URLEncoder.encode(code.trim().uppercase(), "UTF-8")
        return MuseJson.decodeFromString(request("/api/music/jam/$enc", "GET"))
    }

    suspend fun endJam(code: String) {
        val enc = URLEncoder.encode(code.trim().uppercase(), "UTF-8")
        request("/api/music/jam/$enc", "DELETE")
    }

    // MARK: - Authenticated HTTP with Silent Rotating Refresh

    suspend fun request(path: String, method: String = "GET", jsonBody: String? = null): String {
        val first = executeAuthRequest(path, method, jsonBody)
        if (first.first != 401) {
            if (first.first !in 200..299) {
                throw MuseApiException(first.first, extractError(first.second, "HTTP ${first.first}"))
            }
            return first.second
        }
        val refreshed = tryRefreshTokens()
        if (!refreshed) throw MuseApiException(401, "Session expired — please sign in again.")
        val retry = executeAuthRequest(path, method, jsonBody)
        if (retry.first !in 200..299) {
            throw MuseApiException(retry.first, extractError(retry.second, "HTTP ${retry.first}"))
        }
        return retry.second
    }

    private suspend fun executeAuthRequest(path: String, method: String, jsonBody: String?): Pair<Int, String> =
        withContext(Dispatchers.IO) {
            val base = currentBaseUrl() ?: throw MuseApiException(0, "Not connected to a Muse server")
            val token = credentialStore.load()?.accessToken
            val reqBuilder = Request.Builder().url("$base$path")
            if (!token.isNullOrBlank()) reqBuilder.header("Authorization", "Bearer $token")
            when (method.uppercase()) {
                "GET" -> reqBuilder.get()
                "DELETE" -> reqBuilder.delete(jsonBody?.toRequestBody(jsonMediaType))
                "PUT" -> reqBuilder.put((jsonBody ?: "{}").toRequestBody(jsonMediaType))
                "POST" -> reqBuilder.post((jsonBody ?: "{}").toRequestBody(jsonMediaType))
                "PATCH" -> reqBuilder.patch((jsonBody ?: "{}").toRequestBody(jsonMediaType))
                else -> reqBuilder.method(method.uppercase(), jsonBody?.toRequestBody(jsonMediaType))
            }
            httpClient.newCall(reqBuilder.build()).execute().use { res ->
                res.code to (res.body?.string().orEmpty())
            }
        }

    private suspend fun tryRefreshTokens(): Boolean = refreshMutex.withLock {
        val cur = credentialStore.load() ?: return false
        val base = currentBaseUrl() ?: return false
        @Serializable
        data class RefreshBody(val refreshToken: String)
        return runCatching {
            val res = postUnauthenticated<MobileAuthSessionResponse>(
                "$base/api/v1/auth/mobile/refresh",
                MuseJson.encodeToString(RefreshBody(cur.refreshToken)),
            )
            persistSession(res, cur.lanUrl, cur.publicUrl)
            true
        }.getOrDefault(false)
    }

    private suspend inline fun <reified T> postUnauthenticated(url: String, jsonBody: String): T =
        withContext(Dispatchers.IO) {
            val req = Request.Builder()
                .url(url)
                .post(jsonBody.toRequestBody(jsonMediaType))
                .build()
            httpClient.newCall(req).execute().use { res ->
                val body = res.body?.string().orEmpty()
                if (!res.isSuccessful) throw MuseApiException(res.code, extractError(body, "HTTP ${res.code}"))
                MuseJson.decodeFromString<T>(body)
            }
        }

    private suspend fun persistSession(
        auth: MobileAuthSessionResponse,
        lanUrl: String,
        publicUrl: String?,
    ): StoredServerSession {
        val saved = StoredServerSession(
            serverId = auth.server.serverId,
            serverName = auth.server.serverName,
            lanUrl = auth.server.lanUrl.ifBlank { lanUrl },
            publicUrl = auth.server.publicUrl ?: publicUrl,
            deviceId = auth.deviceId,
            clientDeviceId = auth.clientDeviceId,
            accessToken = auth.accessToken,
            refreshToken = auth.refreshToken,
            username = auth.user?.username,
        )
        credentialStore.save(saved)
        router.resolveRoute(saved.lanUrl, saved.publicUrl)
        return saved
    }

    private fun extractError(body: String, fallback: String): String {
        @Serializable
        data class Err(val error: String? = null, val message: String? = null)
        return runCatching { MuseJson.decodeFromString<Err>(body) }
            .getOrNull()
            ?.let { it.error ?: it.message }
            ?.takeIf { it.isNotBlank() }
            ?: fallback
    }
}
