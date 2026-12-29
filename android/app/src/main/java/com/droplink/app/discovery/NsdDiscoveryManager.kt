package com.droplink.app.discovery

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo

data class DiscoveredDevice(
    val id: String,
    val name: String,
    val hostAddress: String,
    val port: Int,
    val platform: String = "android"
)

/**
 * Native Android mDNS/DNS-SD discovery manager using NsdManager.
 */
class NsdDiscoveryManager(
    context: Context,
    private val onDevicesChanged: (List<DiscoveredDevice>) -> Unit,
    private val onError: (String) -> Unit
) {
    private val nsdManager = context.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val serviceType = "_droplink._tcp."
    private val lock = Any()
    private val discovered = linkedMapOf<String, DiscoveredDevice>()
    @Volatile
    private var discoveryListener: NsdManager.DiscoveryListener? = null
    @Volatile
    private var registrationListener: NsdManager.RegistrationListener? = null

    fun registerService(deviceName: String, port: Int) {
        unregister()
        val info = NsdServiceInfo().apply {
            serviceName = "DropLink-${deviceName.take(24)}"
            serviceType = this@NsdDiscoveryManager.serviceType
            setPort(port)
        }
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {}
            override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                synchronized(lock) {
                    if (registrationListener === this) registrationListener = null
                }
                onError("NSD registration failed (code $errorCode)")
            }
            override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) {}
            override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
        }
        registrationListener = listener
        runCatching { nsdManager.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener) }
            .onFailure {
                registrationListener = null
                onError("Unable to start local discovery broadcast: ${it.message}")
            }
    }

    fun startDiscovery() {
        stopDiscovery()
        synchronized(lock) {
            discovered.clear()
        }
        onDevicesChanged(emptyList())

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {}
            override fun onServiceFound(service: NsdServiceInfo) {
                if (!service.serviceType.contains("_droplink")) return
                runCatching {
                    nsdManager.resolveService(service, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {}
                        override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                            val host = serviceInfo.host?.hostAddress ?: return
                            val entry = DiscoveredDevice(
                                id = "${serviceInfo.serviceName}@$host:${serviceInfo.port}",
                                name = serviceInfo.serviceName.removePrefix("DropLink-"),
                                hostAddress = host,
                                port = serviceInfo.port
                            )
                            val snapshot = synchronized(lock) {
                                discovered[entry.id] = entry
                                discovered.values.toList()
                            }
                            onDevicesChanged(snapshot)
                        }
                    })
                }
            }
            override fun onServiceLost(service: NsdServiceInfo) {
                val targetName = service.serviceName.removePrefix("DropLink-")
                val snapshot = synchronized(lock) {
                    val removed = discovered.entries.removeAll { it.value.name == targetName }
                    if (removed) discovered.values.toList() else null
                }
                if (snapshot != null) onDevicesChanged(snapshot)
            }
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                synchronized(lock) {
                    if (discoveryListener === this) discoveryListener = null
                }
                onError("Nearby scan failed (code $errorCode). Ensure Wi-Fi is enabled.")
            }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
        }
        discoveryListener = listener
        runCatching { nsdManager.discoverServices(serviceType, NsdManager.PROTOCOL_DNS_SD, listener) }
            .onFailure {
                discoveryListener = null
                onError("Nearby scan unavailable: ${it.message}")
            }
    }

    fun stopDiscovery() {
        val listener = synchronized(lock) {
            val l = discoveryListener
            discoveryListener = null
            l
        }
        listener?.let {
            runCatching { nsdManager.stopServiceDiscovery(it) }
        }
    }

    fun unregister() {
        val listener = synchronized(lock) {
            val l = registrationListener
            registrationListener = null
            l
        }
        listener?.let {
            runCatching { nsdManager.unregisterService(it) }
        }
    }

    fun release() {
        stopDiscovery()
        unregister()
        synchronized(lock) {
            discovered.clear()
        }
    }
}
