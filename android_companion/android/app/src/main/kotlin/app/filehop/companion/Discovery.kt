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
import java.util.concurrent.atomic.AtomicReference

internal data class Endpoint(val address: String, val port: Int)

@Suppress("DEPRECATION")
internal class Discovery(context: Context) {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private val wifi = context.getSystemService(WifiManager::class.java)

    fun find(id: String, previous: Endpoint): Endpoint? {
        val key = id to previous
        val lookup = inFlight.computeIfAbsent(key) { FutureTask { discover(id, previous) } }
        return try {
            lookup.run()
            lookup.get()
        } catch (err: ExecutionException) {
            throw err.cause ?: err
        } finally {
            if (lookup.isDone) inFlight.remove(key, lookup)
        }
    }

    private fun discover(id: String, previous: Endpoint): Endpoint? {
        val done = CountDownLatch(1)
        val active = AtomicBoolean(true)
        val result = AtomicReference<Endpoint?>()
        val expected = "FileHop-$id"
        val listener = object : NsdManager.DiscoveryListener {
            private val candidates = ArrayDeque<NsdServiceInfo>()
            private var resolving = false

            override fun onDiscoveryStarted(type: String) = Unit
            override fun onDiscoveryStopped(type: String) = Unit
            override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
            override fun onStartDiscoveryFailed(type: String, error: Int) { done.countDown() }
            override fun onServiceLost(info: NsdServiceInfo) = Unit
            override fun onServiceFound(info: NsdServiceInfo) {
                if (!active.get() || !info.serviceName.startsWith(expected, ignoreCase = true)) return
                if (candidates.size < 16) candidates.addLast(info)
                resolveNext()
            }

            private fun resolveNext() {
                if (resolving || !active.get() || result.get() != null) return
                val candidate = candidates.removeFirstOrNull() ?: return
                resolving = true
                try {
                    nsd.resolveService(candidate, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, error: Int) = advance()
                        override fun onServiceResolved(info: NsdServiceInfo) {
                            val address = info.host?.hostAddress
                            val identified = info.attributes["id"]?.toString(Charsets.UTF_8)
                            val endpoint = address?.takeIf(::privateIpv4)?.let { Endpoint(it, info.port) }
                            if (active.get() && identified == id && endpoint != null &&
                                endpoint.port in 1024..65535 && endpoint != previous) {
                                result.set(endpoint)
                                done.countDown()
                            } else advance()
                        }
                    })
                } catch (_: IllegalArgumentException) { advance() }
            }

            private fun advance() {
                resolving = false
                resolveNext()
            }
        }
        val multicast = wifi.createMulticastLock("FileHop discovery")
        try {
            multicast.acquire()
            nsd.discoverServices("_filehop._tcp", NsdManager.PROTOCOL_DNS_SD, listener)
            done.await(4, TimeUnit.SECONDS)
            return result.get()
        } finally {
            active.set(false)
            runCatching { nsd.stopServiceDiscovery(listener) }
            if (multicast.isHeld) multicast.release()
        }
    }

    companion object {
        private val inFlight = ConcurrentHashMap<Pair<String, Endpoint>, FutureTask<Endpoint?>>()
    }
}
