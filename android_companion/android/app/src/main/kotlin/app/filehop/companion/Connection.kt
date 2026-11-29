package app.filehop.companion

import android.content.Context
import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.Build
import android.os.ParcelFileDescriptor
import android.util.Base64
import okhttp3.Call
import okhttp3.Dns
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.URI
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

private val idFormat = Regex("[a-f0-9]{32}")
internal val hashFormat = Regex("[a-f0-9]{64}")
private val secretFormat = Regex("[A-Za-z0-9_-]{43}")
private val fileIdFormat = Regex("[A-Za-z0-9_-]{12}")
private val routeFormat = Regex("/s/[A-Za-z0-9_-]{12}/[A-Za-z0-9_-]{32}")
private val octet = Regex("0|[1-9][0-9]{0,2}")
private val jsonType = "application/json".toMediaType()

internal fun privateIpv4(address: String): Boolean {
    val components = address.split('.')
    if (components.size != 4 || components.any { !octet.matches(it) || it.toInt() > 255 }) return false
    val (a, b) = components.map { it.toInt() }
    return a == 10 || (a == 192 && b == 168) || (a == 172 && b in 16..31)
}

internal class FileHopError(val code: String, message: String) : IOException(message)

private class DesktopTrust(private val pin: String) : X509TrustManager {
    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
        throw CertificateException("FileHop does not accept client certificates")
    }
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        val leaf = chain.firstOrNull() ?: throw CertificateException("Missing desktop certificate")
        leaf.checkValidity()
        val actual = MessageDigest.getInstance("SHA-256").digest(leaf.publicKey.encoded).hex()
        if (!MessageDigest.isEqual(actual.toByteArray(), pin.toByteArray())) {
            throw CertificateException("Desktop identity does not match")
        }
    }
}

internal class Connection(private val context: Context) {
    val vault = Vault(context)
    private val discovery = Discovery(context)

    fun pair(raw: String): JSONObject = synchronized(pairLock) {
        val uri = URI(raw)
        val parts = uri.rawQuery?.split('&')?.map { it.split('=', limit = 2) } ?: emptyList()
        require(uri.scheme == "filehop" && uri.rawAuthority == "pair" && uri.rawPath == "/v1" &&
            uri.rawFragment == null && parts.size == 6 && parts.all { it.size == 2 }) { "Invalid FileHop pairing code." }
        val q = parts.associate { it[0] to it[1] }
        val id = q["id"].orEmpty()
        val address = q["host"].orEmpty()
        val port = q["port"]?.toIntOrNull() ?: 0
        val pin = q["pin"].orEmpty()
        val code = q["code"].orEmpty()
        require(idFormat.matches(id) && privateIpv4(address) && port in 1024..65535 && hashFormat.matches(pin) &&
            secretFormat.matches(code) && (q["until"]?.toLongOrNull() ?: 0) > 0) { "Invalid FileHop pairing code." }
        val existing = vault.read("computers")?.optJSONObject("pending:$id")
        val credential = if (existing?.optString("code") == code && existing.optString("pin") == pin) {
            existing.getString("credential")
        } else {
            Base64.encodeToString(random(32), Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        }
        val provisional = JSONObject().put("id", id).put("pin", pin).put("credential", credential)
            .put("address", address).put("port", port).put("code", code)
        updatePairs { it.put("pending:$id", provisional) }
        val endpoint = Endpoint(address, port)
        val name = Build.MODEL.replace(Regex("[\\p{Cntrl}]"), "").take(100).ifBlank { "Android" }
        val data = JSONObject().put("id", vault.deviceId()).put("name", name)
            .put("code", code).put("credential", credential)
        val info = try {
            getJson(pinned(provisional, endpoint, "/v1/pair", data))
        } catch (err: IOException) {
            // A lost response is recoverable because the phone persisted its credential before POST.
            try { getJson(pinned(provisional, endpoint, "/v1/session")) } catch (_: IOException) {
                if (err is FileHopError && err.code == "expired") updatePairs { it.remove("pending:$id") }
                throw err
            }
        }
        savePair(provisional, info)
    }

    fun computers(): JSONArray {
        val all = vault.read("computers") ?: JSONObject()
        val result = JSONArray()
        for (key in all.keys()) {
            val pending = key.startsWith("pending:")
            val id = key.removePrefix("pending:")
            val value = validPair(id, all.optJSONObject(key)) ?: continue
            if (pending && validPair(id, all.optJSONObject(id)) != null) continue
            result.put(public(value, if (pending) "connecting" else "offline"))
        }
        return result
    }

    fun remove(id: String) = updatePairs {
        it.remove(id)
        it.remove("pending:$id")
    }

    fun session(id: String, manual: Endpoint? = null): JSONObject {
        val active = getPair(id)
        val provisional = validPair(id, vault.read("computers")?.optJSONObject("pending:$id"))
        try { return confirm(active, manual) }
        catch (err: FileHopError) {
            if (err.code != "revoked" || provisional == null || active.optString("credential") == provisional.optString("credential")) throw err
            return confirm(provisional, manual)
        }
    }

    private fun confirm(pair: JSONObject, manual: Endpoint?): JSONObject {
        val info = if (manual == null) {
            request(pair, "/v1/session").use(::json)
        } else {
            validateEndpoint(manual)
            getJson(pinned(pair, manual, "/v1/session")).also {
                if (it.getString("id") != pair.getString("id")) throw FileHopError("identity", "The computer identity changed.")
                rememberEndpoint(pair, manual, manual = true)
            }
        }
        return savePair(pair, info)
    }

    fun library(id: String): JSONArray {
        val pair = getPair(id)
        var page = 0
        val result = JSONArray()
        do {
            val response = request(pair, "/v1/shares?page=$page").use(::json)
            val files = response.getJSONArray("files")
            for (index in 0 until files.length()) result.put(files.getJSONObject(index))
            if (response.isNull("next")) return result
            val next = response.getInt("next")
            require(next == page + 1) { "Invalid library page." }
            page = next
        } while (page <= 100)
        throw FileHopError("large-library", "The computer returned too many library pages.")
    }

    fun metadata(source: JSONObject): JSONObject {
        val id = source.optString("computer")
        return if (id.isEmpty()) legacy(source.getString("link"), "meta").use(::json)
        else request(getPair(id), fileRoute(source)).use(::json)
    }

    fun file(
        source: JSONObject, version: Long, hash: String, range: String?, transferId: String? = null, onCall: (Call) -> Unit = {},
    ): Response {
        require(version > 0 && hashFormat.matches(hash)) { "The file version could not be verified." }
        val id = source.optString("computer")
        val headers = mapOf("If-Match" to "\"$hash\"", "Accept-Encoding" to "identity") +
            (range?.let { mapOf("Range" to it) } ?: emptyMap())
        val parameters = "?v=$version" + (transferId?.let { "&x=$it&dl=1" } ?: "")
        return if (id.isEmpty()) legacy(source.getString("link"), "file$parameters", headers, onCall)
        else request(getPair(id), fileRoute(source) + "/file$parameters", headers, onCall)
    }

    fun preview(source: JSONObject, version: Long, hash: String, limit: Int, kind: String): ByteArray {
        require(limit in 1..(12 * 1024 * 1024))
        val range = if (kind == "text") "bytes=0-${limit - 1}" else null
        file(source, version, hash, range).use { response ->
            checkResponse(response)
            if (response.header("ETag") != "\"$hash\"") throw FileHopError("version", "The file changed. Refresh to preview it.")
            val body = response.body ?: throw IOException("The preview was empty.")
            val bytes = bounded(body, limit)
            if (bytes.size > limit) throw FileHopError("large-preview", "This file is too large to preview.")
            return if (kind == "pdf") renderPdf(bytes) else bytes
        }
    }

    private fun renderPdf(bytes: ByteArray): ByteArray {
        val file = File.createTempFile("preview-", ".pdf", context.cacheDir)
        try {
            file.writeBytes(bytes)
            ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { descriptor ->
                PdfRenderer(descriptor).use { renderer ->
                    if (renderer.pageCount == 0) throw IOException("The PDF has no pages.")
                    renderer.openPage(0).use { page ->
                        val scale = 1400.0 / maxOf(page.width, page.height, 1)
                        val bitmap = Bitmap.createBitmap(maxOf(1, (page.width * scale).toInt()),
                            maxOf(1, (page.height * scale).toInt()), Bitmap.Config.ARGB_8888)
                        try {
                            bitmap.eraseColor(android.graphics.Color.WHITE)
                            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            return ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
                        } finally { bitmap.recycle() }
                    }
                }
            }
        } finally { file.delete() }
    }

    private fun fileRoute(source: JSONObject): String {
        val id = source.getString("share")
        require(fileIdFormat.matches(id)) { "Invalid file identifier." }
        return "/v1/shares/$id"
    }

    private fun getPair(id: String): JSONObject {
        require(idFormat.matches(id)) { "Invalid computer identifier." }
        val all = vault.read("computers")
        return validPair(id, all?.optJSONObject(id)) ?: validPair(id, all?.optJSONObject("pending:$id"))
            ?: throw FileHopError("removed", "This computer pairing was removed.")
    }

    private fun validPair(id: String, pair: JSONObject?): JSONObject? = pair?.takeIf {
        idFormat.matches(id) && it.optString("id") == id &&
            hashFormat.matches(it.optString("pin")) && secretFormat.matches(it.optString("credential")) &&
            privateIpv4(it.optString("address")) && it.optInt("port") in 1024..65535
    }

    private fun public(pair: JSONObject, status: String) = JSONObject()
        .put("id", pair.getString("id")).put("name", pair.optString("name", pair.getString("address")))
        .put("lastSeen", pair.optLong("lastSeen")).put("status", status)
        .put("address", pair.getString("address")).put("port", pair.getInt("port"))

    private fun savePair(pair: JSONObject, info: JSONObject): JSONObject {
        val id = pair.getString("id")
        if (info.getString("id") != id) throw FileHopError("identity", "The computer identity changed.")
        val name = info.getString("name")
        var saved: JSONObject? = null
        updatePairs { all ->
            val active = all.optJSONObject(id)
            val pending = all.optJSONObject("pending:$id")
            val credential = pair.getString("credential")
            val replaces = pending?.optString("credential") == credential
            if (!replaces && active?.optString("credential") != credential) {
                throw FileHopError("removed", "This computer pairing was removed or replaced.")
            }
            val current = if (replaces) pending!! else active!!
            val now = System.currentTimeMillis()
            val previousSeen = current.optLong("lastSeen")
            if (replaces || current.optString("name") != name || now < previousSeen || now - previousSeen >= 60_000) {
                current.remove("code")
                current.put("name", name).put("lastSeen", now)
                all.put(id, current)
            }
            if (replaces) all.remove("pending:$id")
            saved = current
        }
        return public(checkNotNull(saved), "online")
    }

    private fun rememberEndpoint(pair: JSONObject, endpoint: Endpoint, manual: Boolean = false) {
        val id = pair.getString("id")
        val previous = Endpoint(pair.getString("address"), pair.getInt("port"))
        updatePairs { all ->
            for (key in listOf(id, "pending:$id")) {
                val saved = all.optJSONObject(key) ?: continue
                if (saved.optString("credential") == pair.optString("credential") &&
                    (manual || (saved.optString("address") == previous.address && saved.optInt("port") == previous.port))) {
                    saved.put("address", endpoint.address).put("port", endpoint.port)
                }
            }
        }
    }

    private fun updatePairs(update: (JSONObject) -> Unit) = synchronized(storeLock) {
        val all = vault.read("computers") ?: JSONObject()
        val before = all.toString()
        update(all)
        if (all.toString() != before) vault.write("computers", all)
    }

    private fun request(
        pair: JSONObject, route: String, headers: Map<String, String> = emptyMap(), onCall: (Call) -> Unit = {},
    ): Response {
        val previous = Endpoint(pair.getString("address"), pair.getInt("port"))
        val id = pair.getString("id")
        var attempted: Call? = null
        try {
            return pinned(pair, previous, route, headers = headers) {
                attempted = it
                onCall(it)
            }
        }
        catch (original: IOException) {
            if (attempted?.isCanceled() == true) throw original
            val next = discovery.find(id, previous) ?: throw original
            val response = pinned(pair, next, route, headers = headers, onCall = onCall)
            if (response.isSuccessful) {
                try { rememberEndpoint(pair, next) } catch (err: Exception) { response.close(); throw err }
            }
            return response
        }
    }

    private fun pinned(
        pair: JSONObject, endpoint: Endpoint, route: String, data: JSONObject? = null,
        headers: Map<String, String> = emptyMap(), onCall: (Call) -> Unit = {},
    ): Response {
        validateEndpoint(endpoint)
        val id = pair.getString("id")
        val host = "filehop-$id.local"
        val trust = DesktopTrust(pair.getString("pin"))
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf<TrustManager>(trust), null) }
        val client = base.newBuilder().sslSocketFactory(tls.socketFactory, trust)
            .dns(object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    if (hostname != host) throw java.net.UnknownHostException("Unexpected desktop host.")
                    return listOf(InetAddress.getByName(endpoint.address))
                }
            }).build()
        val request = Request.Builder().url("https://$host:${endpoint.port}$route").apply {
            if (data != null) post(data.toString().toByteArray().toRequestBody(jsonType))
            else {
                header("X-FileHop-Device", vault.deviceId())
                header("Authorization", "Bearer " + pair.getString("credential"))
            }
            header("User-Agent", "FileHop on Android")
            headers.forEach { (key, value) -> header(key, value) }
        }.build()
        val call = client.newCall(request)
        onCall(call)
        return call.execute()
    }

    private fun legacy(link: String, action: String, headers: Map<String, String> = emptyMap(), onCall: (Call) -> Unit = {}): Response {
        val uri = URI(link)
        require(uri.scheme == "http" && uri.rawAuthority == "${uri.host}:${uri.port}" &&
            uri.rawUserInfo == null && uri.rawQuery == null && uri.rawFragment == null &&
            routeFormat.matches(uri.rawPath.orEmpty())) { "Invalid individual file link." }
        val endpoint = Endpoint(uri.host.orEmpty(), uri.port)
        validateEndpoint(endpoint)
        val request = Request.Builder().url("http://${endpoint.address}:${endpoint.port}${uri.rawPath}/$action").apply {
            header("User-Agent", "FileHop on Android")
            headers.forEach { (key, value) -> header(key, value) }
        }.build()
        val call = base.newCall(request)
        onCall(call)
        return call.execute()
    }

    private fun validateEndpoint(endpoint: Endpoint) {
        require(privateIpv4(endpoint.address) && endpoint.port in 1024..65535) { "Enter a private IPv4 address and a valid FileHop port." }
    }

    companion object {
        private val pairLock = Any()
        private val storeLock = Any()
        private val base = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).followRedirects(false)
            .followSslRedirects(false).retryOnConnectionFailure(false).connectTimeout(3, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS).writeTimeout(10, TimeUnit.SECONDS).build()

        fun checkResponse(response: Response) {
            if (response.isSuccessful) return
            throw when (response.code) {
                401 -> FileHopError("revoked", "Computer access was revoked. Pair again to reconnect.")
                403 -> FileHopError("paused", "Sharing is paused on the computer.")
                404 -> FileHopError("missing", "This shared file or link is no longer available.")
                410 -> FileHopError("expired", "The pairing code expired or was already used. Generate a new code.")
                412, 416 -> FileHopError("version", "The file version changed. Open the latest file to download it.")
                503 -> FileHopError("unavailable", "The computer is preparing the file or the source is unavailable.")
                else -> FileHopError("response", "The computer returned HTTP ${response.code}.")
            }
        }

        private fun json(response: Response): JSONObject {
            checkResponse(response)
            val bytes = response.body?.let { bounded(it, 256 * 1024) } ?: throw IOException("Empty response.")
            if (bytes.size > 256 * 1024) throw IOException("The computer returned an oversized response.")
            return JSONObject(bytes.toString(Charsets.UTF_8))
        }

        private fun bounded(body: okhttp3.ResponseBody, limit: Int): ByteArray {
            val source = body.source()
            source.request(limit + 1L)
            return source.readByteArray(minOf(limit + 1L, source.buffer.size))
        }

        private fun getJson(response: Response) = response.use(::json)

        fun error(err: Exception): Pair<String, String> = when (err) {
            is FileHopError -> err.code to (err.message ?: "FileHop request failed.")
            is SSLHandshakeException -> "identity" to "This computer’s secure identity could not be verified."
            is SecurityException -> "permission" to "Allow FileHop to access your local network and try again."
            is IOException -> "offline" to "Could not reach the computer. Check Wi-Fi and try again."
            is IllegalArgumentException -> "input" to (err.message ?: "The FileHop link is invalid.")
            else -> "local" to "FileHop could not complete the action. Try again."
        }
    }
}
