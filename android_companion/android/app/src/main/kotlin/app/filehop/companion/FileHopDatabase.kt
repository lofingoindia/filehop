package app.filehop.companion

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.DatabaseErrorHandler
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteDatabaseCorruptException
import android.database.sqlite.SQLiteOpenHelper
import android.util.AtomicFile
import android.util.Base64
import org.json.JSONObject
import java.io.File

internal class FileHopDatabase(private val context: Context) : SQLiteOpenHelper(
    context, "filehop.sqlite", null, 1,
    DatabaseErrorHandler { throw SQLiteDatabaseCorruptException("FileHop database requires recovery.") },
) {
    private val imported = AtomicFile(File(context.noBackupFilesDir, "filehop-sqlite-imported"))
    @Volatile private var marked = false

    override fun onConfigure(db: SQLiteDatabase) {
        db.setForeignKeyConstraintsEnabled(true)
        db.execSQL("PRAGMA synchronous = FULL")
    }

    override fun onCreate(db: SQLiteDatabase) {
        check(!imported.baseFile.exists()) { "FileHop database is missing. Restore the current database to recover your data." }
        db.execSQL("CREATE TABLE identity (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), cipher BLOB NOT NULL)")
        db.execSQL("""
            CREATE TABLE computers (
                id TEXT NOT NULL, pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
                cipher BLOB NOT NULL, PRIMARY KEY (id, pending)
            )
        """.trimIndent())
        db.execSQL("""
            CREATE TABLE downloads (
                id INTEGER PRIMARY KEY CHECK (id > 0), computer TEXT, name TEXT NOT NULL, mime TEXT,
                size INTEGER NOT NULL CHECK (size >= 0), sha256 TEXT, version INTEGER, transferKey TEXT,
                sourceName TEXT NOT NULL, status TEXT NOT NULL, bytes INTEGER NOT NULL CHECK (bytes >= 0),
                startedAt INTEGER NOT NULL, completedAt INTEGER, speed INTEGER, lease TEXT, attempts INTEGER,
                error TEXT, uri TEXT, source_cipher BLOB
            )
        """.trimIndent())
        db.execSQL("CREATE INDEX downloads_started ON downloads(startedAt DESC)")
        importLegacy(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        error("Unsupported FileHop database version $oldVersion.")
    }

    private fun database(): SQLiteDatabase {
        val db = writableDatabase
        if (!marked) synchronized(this) {
            if (!marked && !imported.baseFile.exists()) {
                val out = imported.startWrite()
                try {
                    out.write(1)
                    out.fd.sync()
                    imported.finishWrite(out)
                } catch (err: Exception) {
                    imported.failWrite(out)
                    throw err
                }
            }
            marked = true
        }
        return db
    }

    private fun importLegacy(db: SQLiteDatabase) {
        val vault = context.getSharedPreferences("filehop-vault", Context.MODE_PRIVATE)
        val encrypted = vault.all
        fun cipher(name: String) = (encrypted[name] as? String)?.let { Base64.decode(it, Base64.NO_WRAP) }
        cipher("device")?.let { identity(db, it) }
        cipher("computers")?.let {
            val all = VaultCipher.decode("computers", it)
            for (key in all.keys()) {
                val pending = key.startsWith("pending:")
                val id = key.removePrefix("pending:")
                val pair = validComputer(id, all.optJSONObject(key)) ?: continue
                putComputer(db, id, pending, VaultCipher.encode(computerKey(id, pending), pair))
            }
        }
        val downloads = context.getSharedPreferences("filehop-downloads", Context.MODE_PRIVATE)
        for ((key, value) in downloads.all) {
            val entry = Downloads.parseRecord(key, value) ?: continue
            val source = runCatching { cipher("download:$key") }.getOrNull()
            insertDownload(db, entry, source)
        }
    }

    private fun identity(db: SQLiteDatabase, cipher: ByteArray) {
        db.insertWithOnConflict("identity", null, ContentValues().apply {
            put("singleton", 1)
            put("cipher", cipher)
        }, SQLiteDatabase.CONFLICT_REPLACE).also { check(it != -1L) { "Could not save identity." } }
    }

    fun identity(): ByteArray? = database().rawQuery("SELECT cipher FROM identity WHERE singleton = 1", null).use {
        if (it.moveToFirst()) it.getBlob(0) else null
    }

    fun saveIdentity(cipher: ByteArray) = identity(database(), cipher)

    fun computer(id: String, pending: Boolean): ByteArray? = computer(database(), id, pending)

    private fun computer(db: SQLiteDatabase, id: String, pending: Boolean): ByteArray? =
        db.rawQuery("SELECT cipher FROM computers WHERE id = ? AND pending = ?", arrayOf(id, if (pending) "1" else "0")).use {
            if (it.moveToFirst()) it.getBlob(0) else null
        }

    fun allComputers(): JSONObject = database().rawQuery("SELECT id, pending, cipher FROM computers", null).use {
        JSONObject().apply {
            while (it.moveToNext()) {
                val id = it.getString(0)
                val pending = it.getInt(1) != 0
                val key = if (pending) "pending:$id" else id
                put(key, VaultCipher.decode(computerKey(id, pending), it.getBlob(2)))
            }
        }
    }

    fun updateComputer(id: String, update: (JSONObject) -> Unit) {
        val db = database()
        db.beginTransaction()
        try {
            val keys = listOf(id, "pending:$id")
            val records = JSONObject()
            for ((index, key) in keys.withIndex()) {
                computer(db, id, index == 1)?.let { records.put(key, VaultCipher.decode(computerKey(id, index == 1), it)) }
            }
            val before = keys.map { records.optJSONObject(it)?.toString() }
            update(records)
            for ((index, key) in keys.withIndex()) {
                val changed = records.optJSONObject(key)
                if (before[index] == changed?.toString()) continue
                val pending = index == 1
                if (changed == null) db.delete("computers", "id = ? AND pending = ?", arrayOf(id, index.toString()))
                else putComputer(db, id, pending, VaultCipher.encode(computerKey(id, pending), changed))
            }
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }

    private fun putComputer(db: SQLiteDatabase, id: String, pending: Boolean, cipher: ByteArray) {
        val values = ContentValues().apply {
            put("id", id)
            put("pending", if (pending) 1 else 0)
            put("cipher", cipher)
        }
        check(db.insertWithOnConflict("computers", null, values, SQLiteDatabase.CONFLICT_REPLACE) != -1L) {
            "Could not save computer pairing."
        }
    }

    fun download(id: Int): JSONObject? =
        database().query("downloads", downloadColumns, "id = ?", arrayOf(id.toString()), null, null, null).use {
            if (it.moveToFirst()) downloadEntry(it) else null
        }

    fun downloads(): List<JSONObject> =
        database().query("downloads", downloadColumns, null, null, null, null, "startedAt DESC").use {
            buildList { while (it.moveToNext()) add(downloadEntry(it)) }
        }

    fun downloadSource(id: Int): ByteArray? =
        database().rawQuery("SELECT source_cipher FROM downloads WHERE id = ?", arrayOf(id.toString())).use {
            if (it.moveToFirst() && !it.isNull(0)) it.getBlob(0) else null
        }

    private fun downloadEntry(cursor: Cursor) = JSONObject().apply {
        for ((index, field) in downloadColumns.withIndex()) {
            if (cursor.isNull(index)) continue
            when {
                field == "id" || field == "attempts" -> put(field, cursor.getInt(index))
                field in longFields -> put(field, cursor.getLong(index))
                else -> put(field, cursor.getString(index))
            }
        }
    }

    private fun downloadValues(entry: JSONObject) = ContentValues().apply {
        for (field in downloadColumns) {
            when (val value = entry.opt(field)) {
                is Int -> put(field, value)
                is Long -> put(field, value)
                is String -> put(field, value)
                else -> putNull(field)
            }
        }
    }

    fun insertDownload(entry: JSONObject, source: ByteArray) = insertDownload(database(), entry, source)

    private fun insertDownload(db: SQLiteDatabase, entry: JSONObject, source: ByteArray?) {
        db.insertOrThrow("downloads", null, downloadValues(entry).apply { put("source_cipher", source) })
    }

    fun saveDownload(entry: JSONObject) {
        check(database().update("downloads", downloadValues(entry), "id = ?", arrayOf(entry.getInt("id").toString())) == 1) {
            "Could not save download state."
        }
    }

    fun deleteDownload(id: Int) { database().delete("downloads", "id = ?", arrayOf(id.toString())) }

    companion object {
        private val longFields = setOf("size", "version", "bytes", "startedAt", "completedAt", "speed")
        private val downloadColumns = arrayOf("id", "computer", "name", "mime", "size", "sha256", "version",
            "transferKey", "sourceName", "status", "bytes", "startedAt", "completedAt", "speed", "lease", "attempts", "error", "uri")
        @Volatile private var shared: FileHopDatabase? = null

        fun get(context: Context): FileHopDatabase = shared ?: synchronized(this) {
            shared ?: FileHopDatabase(context.applicationContext).also { shared = it }
        }

        fun computerKey(id: String, pending: Boolean) = (if (pending) "pending-computer:" else "computer:") + id
    }
}
