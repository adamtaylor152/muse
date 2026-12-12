package com.muse360.music

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.muse360.music.model.MuseJson
import com.muse360.music.model.StoredServerSession
import com.muse360.music.network.SessionCredentialStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-backed Android Keystore AES-256-GCM encrypted session credential store.
 */
class AndroidSessionStore(context: Context) : SessionCredentialStore {
    private val prefs = context.applicationContext.getSharedPreferences("muse_secure_session", Context.MODE_PRIVATE)
    private val keyAlias = "muse_music_session_aes_key"

    override suspend fun load(): StoredServerSession? = withContext(Dispatchers.IO) {
        val raw = prefs.getString("session_enc", null) ?: return@withContext null
        runCatching {
            val parts = raw.split(":")
            if (parts.size != 2) return@withContext null
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val ct = Base64.decode(parts[1], Base64.NO_WRAP)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            val plain = String(cipher.doFinal(ct), Charsets.UTF_8)
            MuseJson.decodeFromString<StoredServerSession>(plain)
        }.getOrNull()
    }

    override suspend fun save(session: StoredServerSession?) = withContext(Dispatchers.IO) {
        if (session == null) {
            prefs.edit().remove("session_enc").apply()
            return@withContext
        }
        runCatching {
            val plain = MuseJson.encodeToString(session).toByteArray(Charsets.UTF_8)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val iv = Base64.encodeToString(cipher.iv, Base64.NO_WRAP)
            val ct = Base64.encodeToString(cipher.doFinal(plain), Base64.NO_WRAP)
            prefs.edit().putString("session_enc", "$iv:$ct").apply()
        }
        Unit
    }

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        gen.init(
            KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }
}
