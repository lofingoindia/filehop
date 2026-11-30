package app.filehop.companion

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class Vault(context: Context) {
    private val db = FileHopDatabase.get(context)

    fun deviceId(): String = synchronized(identityLock) {
        db.identity()?.let { VaultCipher.decode("device", it).getString("id") }
            ?: random(16).hex().also { db.saveIdentity(VaultCipher.encode("device", JSONObject().put("id", it))) }
    }

    fun computer(id: String, pending: Boolean = false): JSONObject? =
        db.computer(id, pending)?.let { VaultCipher.decode(FileHopDatabase.computerKey(id, pending), it) }

    fun computers(): JSONObject = db.allComputers()

    fun updateComputer(id: String, update: (JSONObject) -> Unit) = db.updateComputer(id, update)

    companion object { private val identityLock = Any() }
}

internal object VaultCipher {
    private const val alias = "filehop.vault.v1"
    private val lock = Any()

    fun decode(name: String, data: ByteArray): JSONObject {
        require(data.size >= 28) { "Invalid encrypted FileHop record." }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(false), GCMParameterSpec(128, data.copyOfRange(0, 12)))
        cipher.updateAAD(name.toByteArray())
        return JSONObject(cipher.doFinal(data, 12, data.size - 12).toString(Charsets.UTF_8))
    }

    fun encode(name: String, value: JSONObject): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key(true))
        cipher.updateAAD(name.toByteArray())
        return cipher.iv + cipher.doFinal(value.toString().toByteArray())
    }

    private fun key(create: Boolean): SecretKey = synchronized(lock) {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return@synchronized it }
        check(create) { "FileHop credentials could not be unlocked." }
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build())
            generateKey()
        }
    }
}

internal fun random(length: Int): ByteArray = ByteArray(length).also(SecureRandom()::nextBytes)
internal fun ByteArray.hex(): String = joinToString("") { "%02x".format(it) }
