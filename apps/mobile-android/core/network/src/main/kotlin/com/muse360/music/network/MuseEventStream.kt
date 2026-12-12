package com.muse360.music.network

import com.muse360.music.model.ConnectAnnouncePayload
import com.muse360.music.model.ConnectCommandPayload
import com.muse360.music.model.MuseJson
import com.muse360.music.model.MuseSseMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import okhttp3.Request
import java.util.concurrent.TimeUnit

object MuseSseParser {
    @Serializable
    private data class ConnectEnvelope(
        val kind: String,
        val targetClientId: String? = null,
        val command: ConnectCommandPayload? = null,
        val fromUser: String? = null,
        val audioUrl: String? = null,
        val text: String? = null,
        val title: String? = null,
        val volume: Double? = null,
        val chime: Boolean? = null,
    )

    @Serializable
    private data class JamEnvelope(
        val kind: String,
        val code: String? = null,
    )

    fun parse(eventName: String, dataLine: String): MuseSseMessage? {
        if (eventName == "music-connect") {
            val env = runCatching { MuseJson.decodeFromString<ConnectEnvelope>(dataLine) }.getOrNull() ?: return null
            return when (env.kind) {
                "players-updated" -> MuseSseMessage.PlayersUpdated
                "command" -> {
                    val target = env.targetClientId ?: return null
                    val cmd = env.command ?: return null
                    MuseSseMessage.ConnectCommand(target, cmd, env.fromUser)
                }
                "announce" -> {
                    val target = env.targetClientId ?: return null
                    MuseSseMessage.ConnectAnnounce(
                        targetClientId = target,
                        announce = ConnectAnnouncePayload(
                            audioUrl = env.audioUrl,
                            text = env.text,
                            title = env.title,
                            volume = env.volume,
                            chime = env.chime,
                            fromUser = env.fromUser,
                        ),
                    )
                }
                else -> null
            }
        }
        if (eventName == "music-jam") {
            val env = runCatching { MuseJson.decodeFromString<JamEnvelope>(dataLine) }.getOrNull() ?: return null
            val code = env.code ?: return null
            return MuseSseMessage.JamUpdated(code = code, kind = env.kind)
        }
        return null
    }
}

class MuseEventStream(private val apiClient: MuseApiClient) {
    private val streamClient = apiClient.httpClient.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private var job: Job? = null

    fun start(scope: CoroutineScope, onMessage: (MuseSseMessage) -> Unit) {
        stop()
        job = scope.launch(Dispatchers.IO) {
            var backoffMs = 2_000L
            while (isActive) {
                val base = apiClient.currentBaseUrl()
                if (base == null) {
                    delay(4_000L)
                    continue
                }
                val reqBuilder = Request.Builder()
                    .url("$base/api/events")
                    .header("Accept", "text/event-stream")
                for ((k, v) in apiClient.authorizationHeaders()) {
                    reqBuilder.header(k, v)
                }
                try {
                    streamClient.newCall(reqBuilder.build()).execute().use { res ->
                        if (!res.isSuccessful) {
                            delay(backoffMs)
                            backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
                            return@use
                        }
                        backoffMs = 2_000L
                        val reader = res.body?.charStream()?.buffered() ?: return@use
                        var currentEvent = ""
                        while (isActive) {
                            val line = reader.readLine() ?: break
                            when {
                                line.startsWith("event:") -> currentEvent = line.removePrefix("event:").trim()
                                line.startsWith("data:") -> {
                                    val payload = line.removePrefix("data:").trim()
                                    MuseSseParser.parse(currentEvent, payload)?.let(onMessage)
                                }
                                line.isEmpty() -> currentEvent = ""
                            }
                        }
                    }
                } catch (_: Throwable) {
                    if (!isActive) break
                    delay(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
                }
            }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
    }
}
