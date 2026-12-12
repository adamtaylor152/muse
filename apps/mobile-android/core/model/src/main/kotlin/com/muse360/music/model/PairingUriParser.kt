package com.muse360.music.model

import java.net.URI
import java.net.URLDecoder

object PairingUriParser {
    fun parse(raw: String): MobilePairingPayload? {
        val trimmed = raw.trim()
        if (!trimmed.startsWith("musemusic://pair", ignoreCase = true)) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        if (!uri.scheme.equals("musemusic", ignoreCase = true)) return null
        val host = uri.host?.lowercase() ?: ""
        if (host != "pair") return null

        val params = mutableMapOf<String, String>()
        val query = uri.rawQuery ?: return null
        for (pair in query.split('&')) {
            val eq = pair.indexOf('=')
            if (eq <= 0) continue
            val k = URLDecoder.decode(pair.substring(0, eq), "UTF-8")
            val v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
            params[k] = v
        }

        val code = params["code"]?.trim()?.uppercase().orEmpty()
        if (code.length < 4) return null
        val lan = sanitizeOrigin(params["lan"])
        val pub = sanitizeOrigin(params["public"])
        if (lan == null && pub == null) return null

        return MobilePairingPayload(
            protocolVersion = params["v"]?.toIntOrNull() ?: MUSIC_PROTOCOL_VERSION,
            code = code,
            lanUrl = lan,
            publicUrl = pub,
            serverName = params["name"]?.trim()?.ifEmpty { null },
        )
    }

    fun sanitizeOrigin(raw: String?): String? {
        val clean = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (uri.host.isNullOrBlank()) return null
        return clean.trimEnd('/')
    }
}
