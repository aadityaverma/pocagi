package com.pocagi.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * The foreground service: it fetches release files only while its notification
 * is up and the network is unmetered Wi-Fi. No peer connection exists on
 * Android yet, so nothing is uploaded.
 */
class CompanionService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private var worker: ScheduledExecutorService? = null
    private var watching = false
    private var onWifi = false

    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            update(
                NetState(
                    wifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
                    cellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
                    notMetered = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED),
                ),
            )
        }

        override fun onLost(network: Network) = update(null)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // Android requires the notification first, whatever happens next.
        showForeground()
        try {
            Agent.open(this)
            if (intent?.action == ACTION_STOP) Agent.call("stop")
            val status = Agent.status()
            if (!SeedGate.mayRunService(status.getBoolean("opted_in"), status.getBoolean("stopped"), notificationsShown())) {
                stopSelf()
                return START_NOT_STICKY
            }
            watch()
        } catch (e: Exception) {
            Log.e(TAG, "cannot run", e)
            stopSelf()
        }
        // Never restarted by the system: only the owner starts it.
        return START_NOT_STICKY
    }

    private fun watch() {
        if (watching) return
        watching = true
        connectivity().registerDefaultNetworkCallback(network, main)
        worker = Executors.newSingleThreadScheduledExecutor().also {
            it.scheduleWithFixedDelay(::fetch, SYNC_HOURS, SYNC_HOURS, TimeUnit.HOURS)
        }
    }

    private fun update(net: NetState?) {
        val wifi = SeedGate.unmeteredWifi(net)
        try {
            Agent.call("network", "unmetered_wifi" to wifi)
        } catch (e: AgentException) {
            Log.e(TAG, "network", e)
        }
        if (wifi && !onWifi) worker?.execute(::fetch)
        onWifi = wifi
        notifications().notify(NOTIFICATION_ID, notification())
    }

    private fun fetch() {
        try {
            if (Agent.status().getBoolean("seeding")) Agent.call("sync")
        } catch (e: Exception) {
            // Also in the audit log. The next Wi-Fi change or period retries.
            Log.w(TAG, "fetch: ${e.message}")
        }
    }

    private fun showForeground() {
        notifications().createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.app_name), NotificationManager.IMPORTANCE_LOW),
        )
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification())
        }
    }

    private fun notification(): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, CompanionService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(if (onWifi) "Keeping release files (Wi-Fi)" else "Waiting for unmetered Wi-Fi")
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Stop", stop).build())
            .build()
    }

    /** Android 15 limits how long a dataSync service may run in the background. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }

    override fun onDestroy() {
        if (watching) {
            connectivity().unregisterNetworkCallback(network)
            watching = false
        }
        worker?.shutdownNow()
        // No notification, no seeding. Ends a running fetch at its next request.
        try {
            Agent.call("network", "unmetered_wifi" to false)
        } catch (e: Exception) {
            Log.e(TAG, "network", e)
        }
        super.onDestroy()
    }

    private fun connectivity() = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private fun notifications() = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    private fun notificationsShown() = notifications().areNotificationsEnabled()

    companion object {
        const val ACTION_STOP = "com.pocagi.companion.STOP"
        private const val CHANNEL = "companion"
        private const val NOTIFICATION_ID = 1
        private const val SYNC_HOURS = 6L
        private const val TAG = "pocagi"
    }
}
