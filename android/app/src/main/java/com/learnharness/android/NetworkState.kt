package com.learnharness.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import java.io.File

/**
 * Tells the LearnHarness server whether the phone is on a metered connection
 * (mobile data), for sync's "Wi-Fi only for big files" (src/sync/service.ts
 * reads LH_ANDROID_NETWORK_FILE). Written on every change while the server runs.
 */
object NetworkState {
    fun file(context: Context) = File(context.filesDir, "network.json")

    private var callback: ConnectivityManager.NetworkCallback? = null

    fun start(context: Context) {
        if (callback != null) return
        val app = context.applicationContext
        val manager = app.getSystemService(ConnectivityManager::class.java) ?: return
        val write = { metered: Boolean ->
            try { file(app).writeText("{\"metered\":$metered}") } catch (_: Exception) { }
        }
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                write(!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
            }
            override fun onLost(network: Network) = write(true)
        }
        try {
            manager.registerDefaultNetworkCallback(cb)
            callback = cb
        } catch (_: Exception) { }
    }

    fun stop(context: Context) {
        val cb = callback ?: return
        try { context.applicationContext.getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) } catch (_: Exception) { }
        callback = null
    }
}
