package app.filehop.companion

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.SystemClock
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal data class Endpoint(val address: String, val port: Int)

@Suppress("DEPRECATION")
internal class Discovery(context: Context) {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private val wifi = context.getSystemService(WifiManager::class.java)

    fun find(id: String): Endpoint? {
        val now = SystemClock.elapsedRealtime()
        cached.entries.removeIf { now - it.value.second > 15_000 }
        cached[id]?.let { return it.first }
        val done = CountDownLatch(1)
        val resolving = AtomicBoolean(false)
        val expected = "FileHop-$id"
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) = Unit
            override fun onDiscoveryStopped(type: String) = Unit
            override fun onStopDiscoveryFailed(type: String, error: Int) = Unit
            override fun onStartDiscoveryFailed(type: String, error: Int) { done.countDown() }
            override fun onServiceLost(info: NsdServiceInfo) {
                if (info.serviceName.startsWith(expected, ignoreCase = true)) cached.remove(id)
            }
            override fun onServiceFound(info: NsdServiceInfo) {
                if (!info.serviceName.startsWith(expected, ignoreCase = true) || !resolving.compareAndSet(false, true)) return
                try {
                    nsd.resolveService(info, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, error: Int) { resolving.set(false) }
                        override fun onServiceResolved(info: NsdServiceInfo) {
                            val address = info.host?.hostAddress
                            val identified = info.attributes["id"]?.toString(Charsets.UTF_8)
                            if (identified == id && address != null && privateIpv4(address) && info.port in 1024..65535) {
                                cached[id] = Endpoint(address, info.port) to SystemClock.elapsedRealtime()
                                done.countDown()
                            } else resolving.set(false)
                        }
                    })
                } catch (_: IllegalArgumentException) { resolving.set(false) }
            }
        }
        val multicast = wifi.createMulticastLock("FileHop discovery")
        try {
            multicast.acquire()
            nsd.discoverServices("_filehop._tcp", NsdManager.PROTOCOL_DNS_SD, listener)
            done.await(4, TimeUnit.SECONDS)
            return cached[id]?.first
        } finally {
            runCatching { nsd.stopServiceDiscovery(listener) }
            if (multicast.isHeld) multicast.release()
        }
    }

    companion object {
        private val cached = ConcurrentHashMap<String, Pair<Endpoint, Long>>()
    }
}
