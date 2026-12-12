package com.muse360.music.network

import com.muse360.music.model.ConnectionRoute
import com.muse360.music.model.StoredServerSession
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

interface SessionCredentialStore {
    suspend fun load(): StoredServerSession?
    suspend fun save(session: StoredServerSession?)
}

class InMemorySessionStore : SessionCredentialStore {
    @Volatile
    private var current: StoredServerSession? = null
    override suspend fun load(): StoredServerSession? = current
    override suspend fun save(session: StoredServerSession?) {
        current = session
    }
}

class ServerRouter(
    baseClient: OkHttpClient = OkHttpClient(),
) {
    private val probeClient = baseClient.newBuilder()
        .connectTimeout(650, TimeUnit.MILLISECONDS)
        .readTimeout(650, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    var activeRoute: ConnectionRoute = ConnectionRoute.OFFLINE
        private set

    @Volatile
    var activeBaseUrl: String? = null
        private set

    suspend fun resolveRoute(lanUrl: String?, publicUrl: String?): Pair<ConnectionRoute, String?> =
        withContext(Dispatchers.IO) {
            val cleanLan = lanUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
            val cleanWan = publicUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }

            if (cleanLan != null && isHealthy(cleanLan)) {
                activeRoute = ConnectionRoute.LAN
                activeBaseUrl = cleanLan
                return@withContext ConnectionRoute.LAN to cleanLan
            }
            if (cleanWan != null && isHealthy(cleanWan)) {
                activeRoute = ConnectionRoute.WAN
                activeBaseUrl = cleanWan
                return@withContext ConnectionRoute.WAN to cleanWan
            }
            // Fall back optimistically to LAN or WAN URL if configured so offline errors surface clearly
            val fallback = cleanLan ?: cleanWan
            activeRoute = ConnectionRoute.OFFLINE
            activeBaseUrl = fallback
            ConnectionRoute.OFFLINE to fallback
        }

    private fun isHealthy(origin: String): Boolean = runCatching {
        val req = Request.Builder().url("$origin/api/health").get().build()
        probeClient.newCall(req).execute().use { it.isSuccessful }
    }.getOrDefault(false)
}
