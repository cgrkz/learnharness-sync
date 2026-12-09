package com.learnharness.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.IBinder
import android.os.PowerManager
import android.util.Log

/**
 * Keeps the local server (a Node.js child process) alive while LearnHarness
 * is open or working in the background. Android freezes cached apps within
 * seconds of leaving the screen; a foreground service is what lets a lesson
 * turn or a research job finish after you switch apps — the phone's version
 * of the Mac app staying resident after its window closes.
 */
class ServerService : Service() {
    companion object {
        private const val TAG = "LHService"
        private const val CHANNEL = "server"
        private const val NOTIFICATION_ID = 1
        const val ACTION_START = "com.learnharness.android.START"
        const val ACTION_STOP = "com.learnharness.android.STOP"
        private const val MAX_RESTARTS = 3
        /** Renewed every poll while work runs; lapses on its own if polling stops. */
        private const val BUSY_WAKE_MS = 60 * 1000L

        /**
         * False when Android refuses because the app isn't in front yet (it was
         * opened while the phone was locked or asleep); the activity tries
         * again when it resumes. Repeated starts are harmless.
         */
        fun start(context: Context, action: String = ACTION_START): Boolean = try {
            context.startForegroundService(Intent(context, ServerService::class.java).setAction(action))
            true
        } catch (e: IllegalStateException) { // ForegroundServiceStartNotAllowedException on Android 12+
            Log.w(TAG, "server start deferred until the app is in front: ${e.message}")
            false
        }

        @Volatile var runtime: NodeRuntime? = null
            private set
        @Volatile var render: RenderService? = null
            private set
        @Volatile var instance: ServerService? = null
            private set
        /** HTTPS route for Claude Code (see LoopbackProxy). */
        @Volatile var proxy: LoopbackProxy? = null
            private set
    }

    private var worker: Thread? = null
    @Volatile private var stopping = false
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "Local tutoring server", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shown while LearnHarness's on-device server is running."
                setShowBadge(false)
            },
        )
        startForeground(NOTIFICATION_ID, notification("Starting…"), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LearnHarness:server")
            .apply { setReferenceCounted(false) }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            shutdown()
            return START_NOT_STICKY
        }
        // Every startForegroundService() must be answered with startForeground().
        startForeground(NOTIFICATION_ID, notification(statusText), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        if (worker == null) {
            worker = Thread({ run() }, "lh-server").also { it.start() }
        }
        return START_NOT_STICKY
    }

    private fun run() {
        val node = NodeRuntime(applicationContext).also { runtime = it }
        val renderer = RenderService(applicationContext).also { render = it }
        val tunnel = LoopbackProxy().also { proxy = it }
        try {
            tunnel.start()
            val dir = node.prepare { message, progress -> ServerHub.update(ServerHub.State.Preparing(message, progress)) }
            renderer.start()
            var restarts = 0
            while (!stopping) {
                ServerHub.update(ServerHub.State.Preparing("Starting the tutor…"))
                val proc = node.start(dir, renderer.url, renderer.secret, tunnel.url)
                // Keep waiting while the server process is alive: its first
                // answer can take minutes on a slow phone (or right after an
                // update) — giving up left the app on "Starting" forever.
                var up = node.waitUntilUp(60_000)
                while (!up && !stopping && proc.isAlive) {
                    ServerHub.update(ServerHub.State.Preparing("Still starting the tutor…"))
                    up = node.waitUntilUp(60_000)
                }
                if (up) {
                    Log.i(TAG, "server up: ${node.url}")
                    ServerHub.update(ServerHub.State.Ready(node.url, node.secret))
                    updateNotification("Running")
                    Updater.start(applicationContext)
                    NetworkState.start(applicationContext)
                }
                val code = proc.waitFor()
                if (stopping) break
                Log.w(TAG, "server exited with $code")
                restarts++
                if (restarts > MAX_RESTARTS) {
                    ServerHub.update(ServerHub.State.Failed("The local server stopped (exit $code).", node.logTail()))
                    updateNotification("Stopped")
                    break
                }
                Thread.sleep(500L * restarts)
            }
        } catch (e: Exception) {
            Log.e(TAG, "server failed", e)
            ServerHub.update(ServerHub.State.Failed(e.message ?: e.toString(), node.logTail()))
        }
    }

    private var watcher: java.util.concurrent.ScheduledExecutorService? = null

    /** While you're away, keep the CPU awake only while the server is actually
     *  working (a lesson turn, a background job, a graph extraction), so a
     *  turn finishes with the screen off — and an idle app costs no battery. */
    fun setBackground(background: Boolean) {
        val lock = wakeLock ?: return
        watcher?.shutdownNow()
        watcher = null
        if (!background) {
            if (lock.isHeld) lock.release()
            return
        }
        watcher = java.util.concurrent.Executors.newSingleThreadScheduledExecutor().also { exec ->
            exec.scheduleWithFixedDelay({
                if (serverBusy()) lock.acquire(BUSY_WAKE_MS) else if (lock.isHeld) lock.release()
            }, 0, 20, java.util.concurrent.TimeUnit.SECONDS)
        }
    }

    private fun serverBusy(): Boolean {
        val node = runtime ?: return false
        fun get(path: String): String? = try {
            val conn = java.net.URL(node.url + path).openConnection() as java.net.HttpURLConnection
            conn.connectTimeout = 2000
            conn.readTimeout = 5000
            conn.setRequestProperty("Cookie", "lh_desktop=${node.secret}")
            conn.inputStream.bufferedReader().use { it.readText() }.also { conn.disconnect() }
        } catch (_: Exception) { null }
        val activity = get("/api/activity")?.let { org.json.JSONObject(it) }
        if (activity != null && listOf("jobs", "pluginWorkers", "extractions").any { (activity.optJSONArray(it)?.length() ?: 0) > 0 }) return true
        val chats = get("/api/chats")?.let { org.json.JSONTokener(it).nextValue() }
        val list = when (chats) {
            is org.json.JSONArray -> chats
            is org.json.JSONObject -> chats.optJSONArray("chats")
            else -> null
        } ?: return false
        return (0 until list.length()).any { list.optJSONObject(it)?.optBoolean("busy") == true }
    }

    private fun shutdown() {
        stopping = true
        runtime?.stop()
        render?.stop()
        proxy?.stop()
        NetworkState.stop(applicationContext)
        if (wakeLock?.isHeld == true) wakeLock?.release()
        ServerHub.update(ServerHub.State.Idle)
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Swiping LearnHarness away from Recents quits it, server included.
        shutdown()
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        instance = null
        watcher?.shutdownNow()
        stopping = true
        runtime?.stop()
        render?.stop()
        proxy?.stop()
        NetworkState.stop(applicationContext)
        if (wakeLock?.isHeld == true) wakeLock?.release()
        super.onDestroy()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // specialUse has no time limit today; stay safe if that changes.
        shutdown()
    }

    private var statusText = "Starting…"

    private fun updateNotification(text: String) {
        statusText = text
        getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(text))
    }

    private fun notification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this, 1,
            Intent(this, ServerService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setContentTitle("LearnHarness")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Quit", stop).build())
            .build()
    }
}
