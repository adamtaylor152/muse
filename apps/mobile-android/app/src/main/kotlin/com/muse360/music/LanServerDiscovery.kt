package com.muse360.music

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

data class DiscoveredLanServer(
    val name: String,
    val baseUrl: String,
)

/**
 * Discovers local Muse 360 servers advertising `_muse._tcp.` on the home LAN via Android NsdManager.
 */
class LanServerDiscovery(context: Context) {
    private val nsd = context.applicationContext.getSystemService(Context.NSD_SERVICE) as? NsdManager
    private val _servers = MutableStateFlow<List<DiscoveredLanServer>>(emptyList())
    val servers: StateFlow<List<DiscoveredLanServer>> = _servers.asStateFlow()

    private var listener: NsdManager.DiscoveryListener? = null

    fun start() {
        stop()
        val mgr = nsd ?: return
        val dl = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) = Unit
            override fun onDiscoveryStopped(serviceType: String) = Unit
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
            override fun onServiceLost(serviceInfo: NsdServiceInfo) = Unit
            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                @Suppress("DEPRECATION")
                mgr.resolveService(
                    serviceInfo,
                    object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) = Unit
                        override fun onServiceResolved(info: NsdServiceInfo) {
                            @Suppress("DEPRECATION")
                            val host = info.host?.hostAddress ?: return
                            val port = info.port.takeIf { it > 0 } ?: 4000
                            val url = "http://$host:$port"
                            val entry = DiscoveredLanServer(info.serviceName, url)
                            _servers.update { list ->
                                if (list.any { it.baseUrl == url }) list else list + entry
                            }
                        }
                    },
                )
            }
        }
        listener = dl
        runCatching { mgr.discoverServices("_muse._tcp.", NsdManager.PROTOCOL_DNS_SD, dl) }
    }

    fun stop() {
        val dl = listener ?: return
        listener = null
        runCatching { nsd?.stopServiceDiscovery(dl) }
    }
}
