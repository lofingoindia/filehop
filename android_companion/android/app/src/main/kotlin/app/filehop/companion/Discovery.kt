package app.filehop.companion

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal data class Endpoint(val address: String, val port: Int)
internal data class NearbyComputer(val id: String, val name: String, val endpoint: Endpoint)

@Suppress("DEPRECATION")
internal class Discovery(context: Context) {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private val wifi = context.getSystemService(WifiManager::class.java)

    fun find(id: String, previous: Endpoint): Endpoint? = lookup(id, previous).firstOrNull()?.endpoint

    fun nearby(): List<NearbyComputer> = lookup(null, null)

    private fun lookup(id: String?, previous: Endpoint?): List<NearbyComputer> {
        val key = id to previous
        val task = inFlight.computeIfAbsent(key) { FutureTask { discover(id, previous) } }
        return try {
            task.run()
            task.get()
        } catch (err: ExecutionException) {
            throw err.cause ?: err
        } finally {
            if (task.isDone) inFlight.remove(key, task)
        }
    }

    private fun discover(id: String?, previous: Endpoint?): List<NearbyComputer> {
        val done = CountDownLatch(1)
        val active = AtomicBoolean(true)
        val results = mutableListOf<NearbyComputer>()
        val prefix = if (id == null) "FileHop-" else "FileHop-$id"
        val listener = object : NsdManager.DiscoveryListener {
            private val candidates = ArrayDeque<NsdServiceInfo>()
            private var resolving = false

            override fun onDiscoveryStarted(type: String) = Unit
            override fun onDiscoveryStopped(type: String) = Unit
            override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
            override fun onStartDiscoveryFailed(type: String, error: Int) { done.countDown() }
            override fun onServiceLost(info: NsdServiceInfo) = Unit

            @Synchronized override fun onServiceFound(info: NsdServiceInfo) {
                if (!active.get() || !info.serviceName.startsWith(prefix, ignoreCase = true)) return
                if (candidates.size < 16) candidates.addLast(info)
                resolveNext()
            }

            private fun resolveNext() {
                if (resolving || !active.get() || done.count == 0L) return
                val candidate = candidates.removeFirstOrNull() ?: return
                resolving = true
                try {
                    nsd.resolveService(candidate, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, error: Int) = advance(null)
                        override fun onServiceResolved(info: NsdServiceInfo) = advance(info)
                    })
                } catch (_: IllegalArgumentException) { advance(null) }
            }

            @Synchronized private fun advance(info: NsdServiceInfo?) {
                resolving = false
                if (!active.get()) return
                val address = info?.host?.hostAddress
                val found = info?.attributes?.get("id")?.toString(Charsets.UTF_8)
                if (info != null && idFormat.matches(found.orEmpty()) && info.serviceName.startsWith("FileHop-$found", true) &&
                    (id == null && info.attributes["v"]?.toString(Charsets.UTF_8) == "2" || found == id) &&
                    address != null && privateIpv4(address) && info.port in 1024..65535) {
                    val endpoint = Endpoint(address, info.port)
                    if (endpoint != previous) {
                        val name = info.attributes["name"]?.toString(Charsets.UTF_8)
                            ?.replace(Regex("[\\p{Cntrl}]"), "")?.take(100)?.trim().orEmpty().ifBlank { "FileHop" }
                        synchronized(results) {
                            val entry = NearbyComputer(found!!, name, endpoint)
                            if (entry !in results) results.add(entry)
                            if (id != null || results.size >= 24) done.countDown()
                        }
                    }
                }
                resolveNext()
            }
        }
        val multicast = wifi.createMulticastLock("FileHop discovery")
        try {
            multicast.acquire()
            nsd.discoverServices("_filehop._tcp", NsdManager.PROTOCOL_DNS_SD, listener)
            done.await(4, TimeUnit.SECONDS)
            return synchronized(results) { results.toList() }
        } finally {
            active.set(false)
            runCatching { nsd.stopServiceDiscovery(listener) }
            if (multicast.isHeld) multicast.release()
        }
    }

    companion object {
        private val inFlight = ConcurrentHashMap<Pair<String?, Endpoint?>, FutureTask<List<NearbyComputer>>>()
    }
}
