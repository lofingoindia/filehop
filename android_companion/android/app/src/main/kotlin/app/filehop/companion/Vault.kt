package app.filehop.companion

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class Vault(context: Context) {
    private val prefs = context.getSharedPreferences("filehop-vault", Context.MODE_PRIVATE)

    fun read(name: String): JSONObject? = synchronized(lock) {
        val encrypted = prefs.getString(name, null) ?: return@synchronized null
        val data = Base64.decode(encrypted, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, data.copyOfRange(0, 12)))
        cipher.updateAAD(name.toByteArray())
        JSONObject(cipher.doFinal(data, 12, data.size - 12).toString(Charsets.UTF_8))
    }

    fun write(name: String, value: JSONObject?) = synchronized(lock) {
        val editor = prefs.edit()
        if (value == null) {
            editor.remove(name)
        } else {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key())
            cipher.updateAAD(name.toByteArray())
            val data = cipher.iv + cipher.doFinal(value.toString().toByteArray())
            editor.putString(name, Base64.encodeToString(data, Base64.NO_WRAP))
        }
        check(editor.commit()) { "Could not save FileHop data." }
    }

    fun deviceId(): String = synchronized(lock) {
        read("device")?.getString("id") ?: random(16).hex().also {
            write("device", JSONObject().put("id", it))
        }
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build())
            generateKey()
        }
    }

    companion object {
        private val lock = Any()
        private const val alias = "filehop.vault.v1"
    }
}

internal fun random(length: Int): ByteArray = ByteArray(length).also { SecureRandom().nextBytes(it) }
internal fun ByteArray.hex(): String = joinToString("") { "%02x".format(it) }
