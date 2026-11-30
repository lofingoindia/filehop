package app.filehop.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.app.Service
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PersistableBundle
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Log
import okhttp3.Call
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

internal class Downloads(private val context: Context) {
    private val db = FileHopDatabase.get(context)
    private val resolver = context.contentResolver
    private val jobs = context.getSystemService(JobScheduler::class.java)
    private val notifications = context.getSystemService(NotificationManager::class.java)

    fun create(source: JSONObject, name: String, metadata: JSONObject): JSONObject = synchronized(lock) {
        val size = metadata.getLong("size")
        val hash = metadata.getString("sha256")
        val version = metadata.getLong("version")
        require(size >= 0 && version > 0 && hashFormat.matches(hash)) { "The file version cannot be verified." }
        var id: Int
        do { id = kotlin.random.Random.nextInt(10_000, Int.MAX_VALUE) } while (db.download(id) != null)
        val filename = metadata.getString("name").replace(Regex("[/\\\\\\p{Cntrl}]"), "_").trim().take(255)
        val mime = metadata.getString("mime").takeIf { type.matches(it) } ?: "application/octet-stream"
        val entry = JSONObject().put("id", id).put("computer", source.optString("computer"))
            .put("name", filename.ifBlank { "FileHop download" }).put("mime", mime)
            .put("size", size).put("sha256", hash).put("version", version)
            .put("transferKey", random(16).hex()).put("sourceName", name.take(255)).put("status", "interrupted").put("bytes", 0)
            .put("startedAt", System.currentTimeMillis())
        db.insertDownload(entry, VaultCipher.encode("download:$id", source))
        schedule(entry)
        entry
    }

    fun list(): JSONArray = synchronized(lock) {
        val all = db.downloads()
        all.forEach { entry ->
            val id = entry.getInt("id")
            val status = entry.getString("status")
            if (status in activeStates && !running.containsKey(id) && !scheduled(id)) {
                entry.put("status", "interrupted").put("error", "Android stopped the transfer. Resume to continue.")
                    .put("speed", 0).put("bytes", part(id).length())
                entry.remove("lease")
                runCatching { write(entry) }.onFailure { Log.w("FileHop", "Could not reconcile interrupted download $id", it) }
            } else if (status in outputStates) {
                if (storedLength(entry) != entry.getLong("size")) {
                    entry.put("status", "missing").put("error", "The file was moved, changed or removed from Downloads.")
                } else {
                    entry.put("status", "completed").remove("error")
                }
            }
        }
        JSONArray(all)
    }

    fun action(id: Int, action: String): JSONObject? = synchronized(lock) {
        val entry = read(id) ?: return@synchronized null
        when (action) {
            "resume" -> if (entry.optString("status") in setOf("interrupted", "paused", "failed")) schedule(entry)
            "pause", "cancel" -> {
                val status = entry.optString("status")
                if (status in activeStates || status == "interrupted" ||
                    (action == "cancel" && status in setOf("paused", "failed"))) {
                    val lease = entry.optString("lease")
                    entry.put("status", if (action == "pause") "paused" else "cancelled").put("speed", 0).remove("lease")
                    entry.remove("error")
                    write(entry)
                    foregroundStarting.remove(id, lease)
                    jobs.cancel(id)
                    running[id]?.stop()
                    if (action == "cancel") {
                        deleteContent(entry)
                        entry.remove("uri")
                        entry.put("bytes", 0)
                        write(entry)
                    }
                }
            }
            "delete" -> {
                require(entry.optString("status") !in activeStates) { "Pause or cancel the transfer first." }
                deleteContent(entry)
                db.deleteDownload(id)
                return@synchronized null
            }
            else -> error("Unknown download action")
        }
        entry
    }

    fun stopComputer(id: String) {
        val affected = list()
        for (i in 0 until affected.length()) {
            val entry = affected.getJSONObject(i)
            if (entry.optString("computer") == id && entry.optString("status") in activeStates) {
                action(entry.getInt("id"), "pause")
            }
        }
    }

    fun completed(id: Int): JSONObject = synchronized(lock) {
        val entry = read(id)
        if (entry == null || entry.optString("status") !in outputStates ||
            storedLength(entry) != entry.getLong("size")) throw FileHopError("missing", "This download is no longer available.")
        entry
    }

    private fun schedule(entry: JSONObject) {
        val id = entry.getInt("id")
        val lease = random(16).hex()
        entry.put("lease", lease).put("status", "queued").put("attempts", 0).put("speed", 0)
        entry.remove("error")
        write(entry)
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                val job = JobInfo.Builder(id, ComponentName(context, FileHopJob::class.java))
                    .setUserInitiated(true)
                    // NETWORK_TYPE_ANY requires validated internet, which a local network may not have.
                    .setRequiredNetwork(NetworkRequest.Builder()
                        .removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build())
                    .setEstimatedNetworkBytes(maxOf(1, entry.getLong("size") - part(id).length()), 0)
                    .setExtras(PersistableBundle().apply { putString("lease", lease) })
                    .build()
                if (jobs.schedule(job) != JobScheduler.RESULT_SUCCESS) throw IOException("Android declined to schedule the transfer.")
            } else {
                foregroundStarting[id] = lease
                context.startForegroundService(Intent(context, FileHopTransferService::class.java).putExtra("id", id).putExtra("lease", lease))
            }
        } catch (err: Exception) {
            foregroundStarting.remove(id, lease)
            entry.put("status", "interrupted").put("error", "Android could not start the transfer. Keep FileHop open and try again.")
            write(entry)
        }
    }

    fun begin(id: Int, lease: String, progress: (JSONObject) -> Unit, done: (Boolean) -> Unit): Boolean {
        val signal = Signal()
        synchronized(lock) {
            foregroundStarting.remove(id, lease)
            owned(id, lease) ?: return false
            running.put(id, signal)?.stop()
        }
        workers.execute {
            var retry = false
            try {
                synchronized(workerLocks[id % workerLocks.size]) {
                    val entry = synchronized(lock) { owned(id, lease) } ?: return@synchronized
                    if (!signal.stopped) transfer(entry, signal, progress)
                }
            } catch (err: Exception) {
                synchronized(lock) {
                    val entry = owned(id, lease)
                    if (entry != null && !signal.stopped) {
                        val attempts = entry.optInt("attempts") + 1
                        retry = Build.VERSION.SDK_INT >= 34 && attempts <= 2 &&
                            (err is IOException && err !is FileHopError ||
                                err is FileHopError && err.code == "unavailable") &&
                            !storageFull(err) && err !is javax.net.ssl.SSLException
                        val status = if (retry) "queued" else if (err is FileHopError || storageFull(err)) "failed" else "interrupted"
                        val message = if (storageFull(err)) "Not enough space in Android storage." else Connection.error(err).second
                        entry.put("status", status).put("speed", 0).put("attempts", attempts)
                            .put("error", message).put("bytes", part(id).length())
                        try {
                            write(entry)
                        } catch (writeError: Exception) {
                            retry = false
                            Log.e("FileHop", "Could not save the failed download state for $id", writeError)
                        }
                    }
                }
            } finally {
                running.remove(id, signal)
                done(retry)
            }
        }
        return true
    }

    fun interrupted(id: Int, lease: String): Unit = synchronized(lock) {
        val entry = owned(id, lease) ?: return@synchronized
        entry.put("status", "interrupted").put("speed", 0)
            .put("error", "Android stopped the transfer. Resume to continue.")
        entry.remove("lease")
        running[id]?.stop()
        runCatching { write(entry) }
            .onFailure { Log.e("FileHop", "Could not save the interrupted download state for $id", it) }
    }

    private fun transfer(entry: JSONObject, signal: Signal, progress: (JSONObject) -> Unit) {
        val id = entry.getInt("id")
        val lease = entry.getString("lease")
        val encrypted = db.downloadSource(id) ?: throw FileHopError("missing", "The download source is no longer available.")
        val source = VaultCipher.decode("download:$id", encrypted)
        val version = entry.getLong("version")
        val hash = entry.getString("sha256")
        val length = entry.getLong("size")
        val file = part(id)
        file.parentFile?.mkdirs()
        var offset = file.length()
        if (offset > length) {
            file.delete()
            offset = 0
        }
        mark(id, lease, "downloading", offset, 0, progress)
        if (offset < length || !file.exists()) {
            val range = if (offset > 0) "bytes=$offset-" else null
            Connection(context).file(source, version, hash, range, entry.optString("transferKey").takeIf { it.isNotBlank() }, signal::attach).use { response ->
                Connection.checkResponse(response)
                val expectedRange = if (offset == 0L) null else "bytes $offset-${length - 1}/$length"
                if (response.code != (if (offset == 0L) 200 else 206) ||
                    response.header("ETag") != "\"$hash\"" || response.header("Content-Range") != expectedRange ||
                    response.header("Content-Length")?.toLongOrNull() != length - offset) {
                    throw FileHopError("version", "The computer did not return the expected file version or byte range.")
                }
                val input = response.body?.byteStream() ?: throw IOException("Missing file body.")
                val start = SystemClock.elapsedRealtime()
                var last = start
                val initial = offset
                val partial = synchronized(lock) {
                    signal.check()
                    owned(id, lease) ?: throw IOException("Transfer stopped.")
                    file.output(offset > 0)
                }
                partial.use { output ->
                    val buffer = ByteArray(128 * 1024)
                    while (true) {
                        signal.check()
                        val count = input.read(buffer)
                        if (count < 0) break
                        if (count > length - offset) throw FileHopError("size", "Received more bytes than expected.")
                        output.write(buffer, 0, count)
                        offset += count
                        val now = SystemClock.elapsedRealtime()
                        if (now - last >= 1000) {
                            mark(id, lease, "downloading", offset, (offset - initial) * 1000 / (now - start), progress)
                            last = now
                        }
                    }
                    output.fd.sync()
                }
            }
        }

        mark(id, lease, "verifying", offset, 0, progress)
        if (offset != length || !file.inputStream().use { verify(it, hash, signal) }) {
            file.delete()
            throw FileHopError("integrity", "The download did not match the computer’s SHA-256. Retry to download a fresh copy.")
        }
        val uri = destination(id, lease)
        mark(id, lease, "publishing", length, 0, progress)
        val wasPending = pending(uri)
        run {
            if (wasPending) {
                val output = resolver.openOutputStream(uri, "wt") ?: throw IOException("Could not open Android Downloads.")
                output.use { target ->
                    file.inputStream().use { input ->
                        val buffer = ByteArray(128 * 1024)
                        while (true) {
                            signal.check()
                            val count = input.read(buffer)
                            if (count < 0) break
                            target.write(buffer, 0, count)
                        }
                    }
                }
            } else {
                val matches = resolver.openInputStream(uri)?.use { verify(it, hash, signal) } ?: false
                if (!matches) throw FileHopError("integrity", "The previously saved file no longer matches this download.")
            }
            synchronized(lock) {
                signal.check()
                val saved = owned(id, lease) ?: throw IOException("Transfer stopped.")
                check(storedLength(saved) == length) { "Managed download has an unexpected size." }
                if (wasPending) {
                    check(resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null) == 1) {
                        "Could not publish the download."
                    }
                }
                saved.put("status", "completed").put("bytes", length).put("speed", 0)
                    .put("completedAt", System.currentTimeMillis())
                saved.remove("error")
                saved.remove("lease")
                write(saved)
                file.delete()
                progress(saved)
            }
        }
    }

    private fun destination(id: Int, lease: String): Uri = synchronized(lock) {
        val entry = owned(id, lease) ?: throw IOException("Transfer stopped.")
        entry.optString("uri").takeIf { it.isNotBlank() }?.let {
            val existing = Uri.parse(it)
            if (pending(existing) || storedLength(entry) >= 0) return@synchronized existing
        }
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, entry.getString("name"))
            put(MediaStore.MediaColumns.MIME_TYPE, entry.getString("mime"))
            put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/FileHop")
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values)
            ?: throw IOException("Could not create a file in Android Downloads.")
        entry.put("uri", uri.toString())
        try { write(entry) }
        catch (err: Exception) { resolver.delete(uri, null, null); throw err }
        uri
    }

    private fun pending(uri: Uri): Boolean = resolver.query(
        uri, arrayOf(MediaStore.MediaColumns.IS_PENDING), null, null, null,
    )?.use { it.moveToFirst() && it.getInt(0) == 1 } ?: false

    private fun storedLength(entry: JSONObject): Long {
        val uri = entry.optString("uri").takeIf { it.isNotBlank() } ?: return -1
        return runCatching { resolver.openFileDescriptor(Uri.parse(uri), "r")?.use { it.statSize } ?: -1 }.getOrDefault(-1)
    }

    private fun mark(id: Int, lease: String, status: String, bytes: Long, speed: Long, progress: (JSONObject) -> Unit) {
        val entry = synchronized(lock) {
            val latest = owned(id, lease) ?: throw IOException("Transfer stopped.")
            latest.put("status", status).put("bytes", bytes).put("speed", speed).remove("error")
            write(latest)
            latest
        }
        progress(entry)
    }

    private fun verify(input: java.io.InputStream, hash: String, signal: Signal): Boolean {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(1024 * 1024)
        while (true) {
            signal.check()
            val count = input.read(buffer)
            if (count < 0) break
            digest.update(buffer, 0, count)
        }
        return digest.digest().hex() == hash
    }

    private fun deleteContent(entry: JSONObject) {
        val uri = entry.optString("uri")
        if (uri.isNotEmpty()) resolver.delete(Uri.parse(uri), null, null)
        part(entry.getInt("id")).let { if (it.exists() && !it.delete()) throw IOException("Could not delete the partial file.") }
    }

    fun notification(entry: JSONObject? = null): Notification {
        notifications.createNotificationChannel(NotificationChannel(channel, "FileHop downloads", NotificationManager.IMPORTANCE_LOW))
        val intent = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val size = entry?.optLong("size") ?: 0
        val bytes = entry?.optLong("bytes") ?: 0
        return Notification.Builder(context, channel)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(entry?.optString("name") ?: "FileHop download")
            .setContentText(when (entry?.optString("status")) {
                "verifying" -> "Verifying file integrity"
                "publishing" -> "Saving to Downloads"
                else -> "Downloading from FileHop"
            })
            .setProgress(100, if (size > 0) (bytes.toDouble() * 100 / size).toInt().coerceIn(0, 100) else 0, size <= 0)
            .setContentIntent(intent).setOnlyAlertOnce(true).setOngoing(true).setGroup(channel).build()
    }

    private fun scheduled(id: Int) = if (Build.VERSION.SDK_INT >= 34) jobs.getPendingJob(id) != null
        else foregroundStarting.containsKey(id)

    private fun part(id: Int) = File(context.noBackupFilesDir, "downloads/$id.part")
    private fun read(id: Int) = db.download(id)

    private fun owned(id: Int, lease: String) = read(id)?.takeIf {
        it.optString("lease") == lease && it.optString("status") in activeStates
    }

    private fun write(entry: JSONObject) {
        db.saveDownload(entry)
    }

    private fun storageFull(err: Throwable?): Boolean =
        err != null && (err is android.system.ErrnoException && err.errno == android.system.OsConstants.ENOSPC ||
            err.message?.contains("ENOSPC") == true || storageFull(err.cause?.takeUnless { it === err }))

    private class Signal {
        @Volatile var stopped = false
            private set
        private var call: Call? = null
        @Synchronized fun attach(next: Call) {
            check()
            call = next
        }
        @Synchronized fun stop() {
            stopped = true
            call?.cancel()
        }
        fun check() { if (stopped) throw IOException("Transfer stopped.") }
    }

    companion object {
        fun parseRecord(key: String, stored: Any?): JSONObject? {
            val entry = (stored as? String)?.let { runCatching { JSONObject(it) }.getOrNull() } ?: return null
            val id = key.toIntOrNull() ?: return null
            if (id <= 0 || entry.opt("id") != id || entry.optString("status") !in historyStates ||
                entry.opt("name") !is String || entry.opt("sourceName") !is String ||
                !entry.hasInteger("size") || entry.optLong("size") < 0 ||
                !entry.hasInteger("bytes") || entry.optLong("bytes") < 0 ||
                !entry.hasInteger("startedAt") ||
                (!entry.isNull("speed") && !entry.hasInteger("speed")) ||
                (!entry.isNull("error") && entry.opt("error") !is String)) return null
            return entry
        }

        private fun JSONObject.hasInteger(key: String): Boolean = when (opt(key)) {
            is Int, is Long -> true
            else -> false
        }

        private val lock = Any()
        private val running = ConcurrentHashMap<Int, Signal>()
        private val workers = Executors.newFixedThreadPool(3)
        private val workerLocks = Array(19) { Any() }
        private val activeStates = setOf("queued", "downloading", "verifying", "publishing")
        private val outputStates = setOf("completed", "missing")
        private val historyStates = activeStates + outputStates + setOf("interrupted", "paused", "failed", "cancelled")
        private val type = Regex("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")
        private const val channel = "filehop-downloads"
        private val foregroundStarting = mutableMapOf<Int, String>()
    }
}

private fun File.output(append: Boolean) = java.io.FileOutputStream(this, append)

// Keep the first native database open (including migration) off Android's service main thread.
private val serviceWork = Executors.newSingleThreadExecutor()

class FileHopJob : JobService() {
    private val handler = Handler(Looper.getMainLooper())
    private val current = HashMap<Int, JobParameters>()

    override fun onStartJob(params: JobParameters): Boolean {
        val lease = params.extras.getString("lease") ?: return false
        val id = params.jobId
        val downloads = Downloads(applicationContext)
        current[id] = params
        if (Build.VERSION.SDK_INT >= 34) setNotification(params, id, downloads.notification(), JOB_END_NOTIFICATION_POLICY_REMOVE)
        fun finish(retry: Boolean) {
            handler.post { if (current.remove(id, params)) jobFinished(params, retry) }
        }
        serviceWork.execute {
            try {
                val started = downloads.begin(id, lease, { entry ->
                    handler.post {
                        if (Build.VERSION.SDK_INT >= 34 && current[id] === params) {
                            setNotification(params, id, downloads.notification(entry), JOB_END_NOTIFICATION_POLICY_REMOVE)
                        }
                    }
                }, ::finish)
                if (!started) finish(false)
            } catch (_: Exception) { finish(false) }
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        val id = params.jobId
        val lease = params.extras.getString("lease")
        if (current.remove(id, params) && lease != null) {
            val downloads = Downloads(applicationContext)
            serviceWork.execute { runCatching { downloads.interrupted(id, lease) } }
        }
        return false
    }
}

class FileHopTransferService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private val active = mutableMapOf<Int, String>()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val id = intent?.getIntExtra("id", -1) ?: -1
        val lease = intent?.getStringExtra("lease")
        if (id < 0 || lease == null) { stopSelf(startId); return START_NOT_STICKY }
        if (active[id] == lease) return START_NOT_STICKY
        val downloads = Downloads(applicationContext)
        val manager = getSystemService(NotificationManager::class.java)
        startForeground(summary, downloads.notification())
        active[id] = lease
        manager.notify(id, downloads.notification())
        fun finish() {
            handler.post {
                if (active.remove(id, lease)) manager.cancel(id)
                if (active.isEmpty()) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
        serviceWork.execute {
            try {
                val started = downloads.begin(id, lease, { entry ->
                    handler.post { if (active[id] == lease) manager.notify(id, downloads.notification(entry)) }
                }, { finish() })
                if (!started) finish()
            } catch (_: Exception) { finish() }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        val manager = getSystemService(NotificationManager::class.java)
        val downloads = Downloads(applicationContext)
        for ((id, lease) in active) {
            serviceWork.execute { runCatching { downloads.interrupted(id, lease) } }
            manager.cancel(id)
        }
        active.clear()
        super.onDestroy()
    }

    companion object { private const val summary = 123 }
}
