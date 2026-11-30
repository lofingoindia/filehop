package app.filehop.companion

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.Executors

class MainActivity : FlutterActivity() {
    private val requests = Executors.newFixedThreadPool(4)
    private var export: Pair<Uri, MethodChannel.Result>? = null
    private var notificationRequested = false

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val connection = Connection(applicationContext)
        val downloads = Downloads(applicationContext)
        val channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "app.filehop/companion")
        channel.setMethodCallHandler { call, result ->
            if (call.method == "systemSettings") {
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                result.success(null)
                return@setMethodCallHandler
            }
            if (call.method == "startDownload" && Build.VERSION.SDK_INT >= 33 && !notificationRequested &&
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                notificationRequested = true
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 32)
            }
            requests.execute {
                try {
                    val value = when (call.method) {
                        "computers" -> connection.computers().toString()
                        "nearbyComputers" -> connection.nearby().toString()
                        "beginPairingQr" -> connection.beginQr(call.argument<String>("qr")!!).toString()
                        "beginPairingCode" -> connection.beginCode(
                            call.argument<String>("code")!!,
                            Endpoint(call.argument<String>("address")!!, call.argument<Int>("port")!!),
                            call.argument<String>("id"),
                        ).toString()
                        "finishPairing" -> connection.finishPairing(call.argument<String>("id")!!).toString()
                        "cancelPairing" -> {
                            connection.cancelPairing(call.argument<String>("id")!!)
                            null
                        }
                        "remove" -> {
                            val id = call.argument<String>("id")!!
                            connection.remove(id)
                            downloads.stopComputer(id)
                            null
                        }
                        "session" -> {
                            val endpoint = call.argument<String>("address")?.let { Endpoint(it, call.argument<Int>("port")!!) }
                            connection.session(call.argument<String>("id")!!, endpoint).toString()
                        }
                        "library" -> connection.library(call.argument<String>("id")!!).toString()
                        "metadata" -> connection.metadata(JSONObject(call.argument<String>("source")!!)).toString()
                        "preview" -> connection.preview(
                            JSONObject(call.argument<String>("source")!!),
                            call.argument<Number>("version")!!.toLong(),
                            call.argument<String>("sha256")!!,
                            call.argument<Int>("limit")!!,
                            call.argument<String>("kind")!!,
                        )
                        "downloads" -> downloads.list().toString()
                        "startDownload" -> downloads.create(
                            JSONObject(call.argument<String>("source")!!),
                            call.argument<String>("sourceName")!!,
                            JSONObject(call.argument<String>("file")!!),
                        ).toString()
                        "downloadAction" -> {
                            downloads.action(call.argument<Int>("id")!!, call.argument<String>("action")!!)
                            null
                        }
                        "downloadUri" -> downloads.completed(call.argument<Int>("id")!!).getString("uri")
                        "readDownload" -> {
                            val entry = downloads.completed(call.argument<Int>("id")!!)
                            val limit = call.argument<Int>("limit")!!
                            val truncate = call.argument<Boolean>("truncate") == true
                            require(limit in 1..(64 * 1024 * 1024))
                            val input = contentResolver.openInputStream(Uri.parse(entry.getString("uri")))
                                ?: throw IOException("This download is no longer available.")
                            input.use {
                                val out = java.io.ByteArrayOutputStream()
                                val buffer = ByteArray(64 * 1024)
                                while (true) {
                                    val n = it.read(buffer)
                                    if (n < 0) break
                                    if (out.size() + n > limit) {
                                        if (!truncate) throw FileHopError("large-preview", "This file is too large to show here. Open it in another app.")
                                        out.write(buffer, 0, limit - out.size())
                                        break
                                    }
                                    out.write(buffer, 0, n)
                                }
                                out.toByteArray()
                            }
                        }
                        "openDownload", "shareDownload", "exportDownload" -> {
                            val entry = downloads.completed(call.argument<Int>("id")!!)
                            runOnUiThread {
                                try { handleOutput(call.method, entry, result) }
                                catch (err: android.content.ActivityNotFoundException) {
                                    result.error("viewer", "No Android app can open this file type.", null)
                                } catch (err: Exception) { report(err, result) }
                            }
                            return@execute
                        }
                        else -> { runOnUiThread { result.notImplemented() }; return@execute }
                    }
                    runOnUiThread { result.success(value) }
                } catch (err: Exception) { report(err, result) }
            }
        }
    }

    private fun handleOutput(method: String, entry: JSONObject, result: MethodChannel.Result) {
        val uri = Uri.parse(entry.getString("uri"))
        val mime = entry.getString("mime")
        when (method) {
            "openDownload" -> {
                val apk = entry.getString("name").endsWith(".apk", ignoreCase = true) || mime == apkMime
                if (apk && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
                    // Android asks once per app: send the user to the "install unknown apps" switch.
                    startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                    result.error("install-permission", "Allow FileHop to install apps, then tap the file again.", null)
                    return
                }
                startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, if (apk) apkMime else mime)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                result.success(null)
            }
            "shareDownload" -> {
                val intent = Intent(Intent.ACTION_SEND).setType(mime)
                    .putExtra(Intent.EXTRA_STREAM, uri)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                intent.clipData = ClipData.newUri(contentResolver, entry.getString("name"), uri)
                startActivity(Intent.createChooser(intent, "Share file"))
                result.success(null)
            }
            "exportDownload" -> {
                if (export != null) {
                    result.error("busy", "Finish choosing an export destination first.", null)
                    return
                }
                val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).setType(mime)
                    .addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_TITLE, entry.getString("name"))
                startActivityForResult(intent, exportRequest)
                export = uri to result
            }
        }
    }

    @Deprecated("Uses the Activity callback owned by FlutterActivity.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != exportRequest) return
        val (source, result) = export ?: return
        export = null
        val destination = data?.data
        if (resultCode != Activity.RESULT_OK || destination == null) { result.success(false); return }
        requests.execute {
            try {
                val input = contentResolver.openInputStream(source) ?: throw IOException("Download unavailable")
                input.use {
                    val output = contentResolver.openOutputStream(destination, "wt") ?: throw IOException("Destination unavailable")
                    output.use { target -> it.copyTo(target) }
                }
                runOnUiThread { result.success(true) }
            } catch (_: Exception) {
                runCatching { android.provider.DocumentsContract.deleteDocument(contentResolver, destination) }
                runOnUiThread { result.error("export", "Could not write the export destination.", null) }
            }
        }
    }

    private fun report(err: Exception, result: MethodChannel.Result) {
        val (code, message) = Connection.error(err)
        runOnUiThread { result.error(code, message, null) }
    }

    override fun onDestroy() {
        requests.shutdown()
        super.onDestroy()
    }

    companion object {
        private const val exportRequest = 909
        private const val apkMime = "application/vnd.android.package-archive"
    }
}
