package app.filehop.companion

import android.content.Context
import android.content.ContextWrapper
import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.math.BigInteger
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class StorageMigrationTest {
    private val target = InstrumentationRegistry.getInstrumentation().targetContext
    private val prefix = "migration-test-" + UUID.randomUUID()
    private val scratch = File(target.cacheDir, prefix).apply { mkdir() }
    private val profile = object : ContextWrapper(target) {
        override fun getDatabasePath(name: String) = File(scratch, name)
        override fun getNoBackupFilesDir() = scratch
        override fun getSharedPreferences(name: String, mode: Int) = target.getSharedPreferences("$prefix-$name", mode)
    }
    private val host = "a".repeat(32)
    private val phone = "b".repeat(32)
    private val transfer = 12890
    private val link = "http://192.168.1.12:8765/s/${"a".repeat(12)}/${"b".repeat(32)}"

    @After fun cleanup() {
        target.deleteSharedPreferences("$prefix-filehop-vault")
        target.deleteSharedPreferences("$prefix-filehop-downloads")
        scratch.deleteRecursively()
    }

    private fun seed(name: String, value: JSONObject) {
        val encoded = Base64.encodeToString(VaultCipher.encode(name, value), Base64.NO_WRAP)
        assertTrue(profile.getSharedPreferences("filehop-vault", 0).edit().putString(name, encoded).commit())
    }

    private fun seedPair() {
        val pair = JSONObject().put("id", host).put("pin", "c".repeat(64)).put("credential", "A".repeat(43))
            .put("address", "192.168.1.12").put("port", 8766).put("name", "Test desktop")
        seed("computers", JSONObject().put(host, pair).put("invalid", JSONObject()))
    }

    @Test fun migratesOnceAndKeepsPartialAndCompletedFileReferences() {
        seed("device", JSONObject().put("id", phone))
        seedPair()
        seed("download:$transfer", JSONObject().put("link", link))
        val entry = JSONObject().put("id", transfer).put("status", "interrupted").put("name", "Fixture.txt")
            .put("sourceName", "Fixture").put("mime", "text/plain").put("size", 10).put("bytes", 2)
            .put("version", 1).put("sha256", "f".repeat(64)).put("transferKey", "a".repeat(32)).put("startedAt", 30)
        val completedUri = "content://media/external_primary/downloads/31"
        val completed = JSONObject(entry.toString()).put("id", transfer + 1).put("status", "completed")
            .put("bytes", 10).put("uri", completedUri).put("completedAt", 40)
        val prefs = profile.getSharedPreferences("filehop-downloads", 0)
        assertTrue(prefs.edit().putString(transfer.toString(), entry.toString())
            .putString((transfer + 1).toString(), completed.toString()).putString("broken", "{").commit())
        val part = File(scratch, "downloads/$transfer.part")
        part.parentFile!!.mkdir()
        part.writeBytes(byteArrayOf(1, 2))
        FileHopDatabase(profile).use { db ->
            assertEquals(phone, VaultCipher.decode("device", db.identity()!!).getString("id"))
            assertEquals(1, db.allComputers().length())
            assertEquals("Test desktop", db.allComputers().getJSONObject(host).getString("name"))
            assertEquals(2L, db.download(transfer)!!.getLong("bytes"))
            assertEquals(completedUri, db.download(transfer + 1)!!.getString("uri"))
            assertEquals(link, VaultCipher.decode("download:$transfer", db.downloadSource(transfer)!!).getString("link"))
            db.updateComputer(host) { it.remove(host) }
            db.deleteDownload(transfer + 1)
        }
        FileHopDatabase(profile).use { db ->
            assertEquals(0, db.allComputers().length())
            assertEquals(1, db.downloads().size)
            assertNull(db.download(transfer + 1))
            assertArrayEquals(byteArrayOf(1, 2), part.readBytes())
        }
        assertTrue(profile.getDatabasePath("filehop.sqlite").delete())
        assertTrue(runCatching { FileHopDatabase(profile).use { it.allComputers() } }.isFailure)
    }

    @Test fun failedLegacyDecryptionAllowsRetryAfterRollback() {
        val broken = Base64.encodeToString(ByteArray(35), Base64.NO_WRAP)
        assertTrue(profile.getSharedPreferences("filehop-vault", 0).edit().putString("computers", broken).commit())
        assertTrue(runCatching { FileHopDatabase(profile).use { it.allComputers() } }.isFailure)
        assertFalse(File(scratch, "filehop-sqlite-imported").exists())
        seedPair()
        FileHopDatabase(profile).use { assertTrue(it.allComputers().has(host)) }
    }

    @Test fun matchesRfc9382ConfirmationVector() {
        val w = BigInteger("2ee57912099d31560b3a44b1184b9b4866e904c49d12ac5042c97dca461b1a5f", 16)
        val x = BigInteger("43dd0fd7215bdcb482879fca3220c6a968e66d70b1356cac18bb26c84a78d729", 16)
        val client = Spake2(w, x)
        assertEquals("04a56fa807caaa53a4d28dbb9853b9815c61a411118a6fe516a8798434751470f9010153ac33d0d5f2047ffdb1a3e42c9b4e6be662766e1eeb4116988ede5f912c", client.point)
        val hostPoint = "0406557e482bd03097ad0cbaa5df82115460d951e3451962f1eaf4367a420676d09857ccbc522686c83d1852abfa8ed6e4a1155cf8f1543ceca528afb591a1e0b7"
        val tags = client.finish(hostPoint, "server".toByteArray(), "client".toByteArray(), ByteArray(0))
        assertEquals("58ad4aa88e0b60d5061eb6b5dd93e80d9c4f00d127c65b3b35b1b5281fee38f0", tags.joiner)
        assertEquals("d3e2e547f1ae04f2dbdbf0fc4b79f8ecff2dff314b5d32fe9fcef2fb26dc459b", tags.host)
    }
}
