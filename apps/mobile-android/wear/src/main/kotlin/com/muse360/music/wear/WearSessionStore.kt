package com.muse360.music.wear

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.muse360.music.model.MuseJson
import com.muse360.music.model.StoredServerSession
import com.muse360.music.network.SessionCredentialStore
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.encodeToString
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-backed Android Keystore AES-256-GCM session store for the Wear OS companion.
 */
class WearSessionStore(context: Context) : SessionCredentialStore {
    private val prefs = context.applicationContext.getSharedPreferences("muse_wear_secure", Context.MODE_PRIVATE)
    private val mutex = Mutex()
    private val keyAlias = "muse_wear_session_aes_gcm"

    fun stableClientDeviceId(): String {
        val existing = prefs.getString("wear_device_id", null)
        if (!existing.isNullOrBlank()) return existing
        val created = "wear-${UUID.randomUUID()}"
        prefs.edit().putString("wear_device_id", created).apply()
        return created
    }

    override suspend fun load(): StoredServerSession? = mutex.withLock {
        val blob = prefs.getString("session_enc", null) ?: return@withLock null
        runCatching {
            val raw = Base64.decode(blob, Base64.NO_WRAP)
            if (raw.size < 13) return@runCatching null
            val iv = raw.copyOfRange(0, 12)
            val cipherText = raw.copyOfRange(12, raw.size)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            val plain = cipher.doFinal(cipherText).decodeToString()
            MuseJson.decodeFromString<StoredServerSession>(plain)
        }.getOrNull()
    }

    override suspend fun save(session: StoredServerSession?) = mutex.withLock {
        if (session == null) {
            prefs.edit().remove("session_enc").apply()
            return@withLock
        }
        val plain = MuseJson.encodeToString(session).encodeToByteArray()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val enc = cipher.doFinal(plain)
        val combined = ByteArray(iv.size + enc.size)
        System.arraycopy(iv, 0, combined, 0, iv.size)
        System.arraycopy(enc, 0, combined, iv.size, enc.size)
        prefs.edit().putString("session_enc", Base64.encodeToString(combined, Base64.NO_WRAP)).apply()
    }

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        gen.init(spec)
        return gen.generateKey()
    }
}
