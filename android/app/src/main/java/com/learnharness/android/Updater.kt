package com.learnharness.android

import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Auto-update: the phone's version of electron-updater in electron/main.cjs.
 * Same behaviour and the same status snapshots ({status, version, revision})
 * for the same UI (Settings → General and the "ready — restart" banner):
 * check at startup and every 24 hours unless Settings turns it off, download
 * a newer build in the background, then Restart installs it. Android always
 * asks you to confirm installing an update to a sideloaded app.
 *
 * Feed = latest-android.yml next to the APK (the Mac reads latest-mac.yml):
 *   version: 0.7.1-android.1
 *   versionCode: 2
 *   path: LearnHarness-0.7.1-android.apk
 *   sha512: <base64 SHA-512 of the APK>
 *   size: 104857600
 * A downloaded APK must match the hash, this app's package name and its
 * signing certificate, and carry a newer versionCode.
 */
object Updater {
    private const val TAG = "LHUpdate"
    private const val INTERVAL_HOURS = 24L
    const val ACTION_INSTALL_STATUS = "com.learnharness.android.UPDATE_STATUS"
    private const val CHANNEL = "updates"

    data class State(val status: String, val version: String?, val revision: Int) {
        fun toJson(): JSONObject = JSONObject()
            .put("status", status)
            .put("version", version ?: JSONObject.NULL)
            .put("revision", revision)
    }

    private class NotFound : Exception()

    @Volatile var state = State("idle", null, 0)
        private set
    private val listeners = CopyOnWriteArraySet<(State) -> Unit>()
    private val exec = Executors.newSingleThreadScheduledExecutor { Thread(it, "lh-updater").apply { isDaemon = true } }
    @Volatile private var started = false
    @Volatile private var staged: File? = null
    private lateinit var app: Context

    fun listen(listener: (State) -> Unit): () -> Unit {
        listeners.add(listener)
        return { listeners.remove(listener) }
    }

    @Synchronized
    private fun report(status: String, version: String? = null) {
        // Like the Mac: a later check or error never hides an update that is ready.
        if (state.status == "downloaded" && status != "downloaded") return
        state = State(status, version, state.revision + 1)
        val snapshot = state
        listeners.forEach { it(snapshot) }
    }

    /** Called once the server is up: the first check, then every 24 hours. */
    fun start(context: Context) {
        app = context.applicationContext
        if (started) return
        started = true
        removeStaleDownloads()
        if (BuildConfig.UPDATE_FEED.isBlank()) {
            report("disabled")
            return
        }
        exec.scheduleWithFixedDelay({ check(manual = false) }, 5, INTERVAL_HOURS * 3600, TimeUnit.SECONDS)
    }

    /** A staged APK that is now installed (or older) is no longer needed. */
    private fun removeStaleDownloads() {
        val installed = try { installedVersionCode() } catch (_: Exception) { return }
        File(app.cacheDir, "updates").listFiles()?.forEach { file ->
            val code = Regex("LearnHarness-(\\d+)\\.apk").matchEntire(file.name)?.groupValues?.get(1)?.toLongOrNull()
            if (code == null || code <= installed) file.delete()
        }
    }

    fun checkNow() {
        if (!started) return
        exec.execute { check(manual = true) }
    }

    /** Only an explicit false in settings.json turns automatic checks off (same rule as the Mac). */
    private fun automaticUpdatesEnabled(): Boolean = try {
        val settings = JSONObject(File(app.filesDir, "data/settings.json").readText())
        settings.optJSONObject("general")?.opt("autoUpdate") != false
    } catch (_: Exception) {
        true
    }

    private fun check(manual: Boolean) {
        if (!manual && !automaticUpdatesEnabled()) {
            Log.i(TAG, "automatic check skipped (turned off in Settings)")
            return
        }
        if (state.status == "downloaded" || state.status == "downloading") return
        report("checking")
        try {
            val feed = BuildConfig.UPDATE_FEED.trimEnd('/')
            val manifest = parse(fetchText("$feed/latest-android.yml"))
            val versionCode = manifest["versionCode"]?.toLongOrNull() ?: error("feed has no versionCode")
            val version = manifest["version"]
            if (versionCode <= installedVersionCode()) {
                report("up-to-date")
                return
            }
            val path = manifest["path"] ?: error("feed has no path")
            val sha512 = manifest["sha512"] ?: error("feed has no sha512")
            val url = if (path.startsWith("https://")) path else {
                require(!path.contains("..") && !path.startsWith("/") && !path.contains("://")) { "bad path" }
                "$feed/$path"
            }
            report("downloading", version)
            val apk = download(url, sha512, manifest["size"]?.toLongOrNull(), versionCode)
            verify(apk, versionCode)
            staged = apk
            Log.i(TAG, "update downloaded: $version ($versionCode)")
            report("downloaded", version)
        } catch (_: NotFound) {
            // No Android build published on the feed yet: nothing newer exists.
            Log.i(TAG, "no latest-android.yml on the feed")
            report("up-to-date")
        } catch (e: Exception) {
            Log.w(TAG, "update check failed: ${e.message}")
            report("error")
        }
    }

    private fun installedVersionCode(): Long =
        app.packageManager.getPackageInfo(app.packageName, 0).longVersionCode

    /** https only; plain http is accepted for a feed on this phone (tests). */
    private fun open(url: String): HttpURLConnection {
        val u = URL(url)
        require(u.protocol == "https" || (u.protocol == "http" && u.host in setOf("127.0.0.1", "localhost"))) { "insecure feed URL" }
        return (u.openConnection() as HttpURLConnection).apply {
            connectTimeout = 15_000
            readTimeout = 60_000
            instanceFollowRedirects = true
            setRequestProperty("User-Agent", "LearnHarness-Android-Updater")
        }
    }

    private fun fetchText(url: String): String {
        val conn = open(url)
        try {
            if (conn.responseCode == 404) throw NotFound()
            if (conn.responseCode !in 200..299) error("feed returned ${conn.responseCode}")
            return conn.inputStream.bufferedReader().use { it.readText() }.also { require(it.length < 64 * 1024) }
        } catch (_: FileNotFoundException) {
            throw NotFound()
        } finally {
            conn.disconnect()
        }
    }

    /** The flat electron-updater manifest: top-level `key: value` lines. */
    private fun parse(yaml: String): Map<String, String> = yaml.lineSequence()
        .filter { it.isNotEmpty() && !it[0].isWhitespace() && !it.startsWith("#") && !it.startsWith("-") }
        .mapNotNull { line ->
            val i = line.indexOf(':')
            if (i <= 0) null else line.substring(0, i).trim() to line.substring(i + 1).trim().trim('\'', '"')
        }
        .filter { it.second.isNotEmpty() }
        .toMap()

    private fun download(url: String, sha512: String, size: Long?, versionCode: Long): File {
        val dir = File(app.cacheDir, "updates").apply { mkdirs() }
        val target = File(dir, "LearnHarness-$versionCode.apk")
        dir.listFiles()?.filter { it != target }?.forEach { it.delete() }
        if (target.exists() && digest(target) == sha512) return target
        val part = File(dir, "download.part")
        val md = MessageDigest.getInstance("SHA-512")
        val conn = open(url)
        try {
            if (conn.responseCode !in 200..299) error("download returned ${conn.responseCode}")
            var total = 0L
            conn.inputStream.use { input ->
                part.outputStream().use { out ->
                    val buf = ByteArray(1 shl 16)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        md.update(buf, 0, n)
                        out.write(buf, 0, n)
                        total += n
                        if (total > 1L shl 30) error("download too large")
                    }
                }
            }
            if (size != null && total != size) error("size mismatch ($total != $size)")
        } finally {
            conn.disconnect()
        }
        if (Base64.encodeToString(md.digest(), Base64.NO_WRAP) != sha512) {
            part.delete()
            error("sha512 mismatch")
        }
        if (!part.renameTo(target)) error("could not stage the update")
        return target
    }

    private fun digest(file: File): String {
        val md = MessageDigest.getInstance("SHA-512")
        file.inputStream().use { input ->
            val buf = ByteArray(1 shl 16)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                md.update(buf, 0, n)
            }
        }
        return Base64.encodeToString(md.digest(), Base64.NO_WRAP)
    }

    /** Same package, same signing certificate, the versionCode the feed promised. */
    private fun verify(apk: File, versionCode: Long) {
        val pm = app.packageManager
        val info = pm.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNING_CERTIFICATES)
            ?: run { apk.delete(); error("not an APK") }
        fun signers(signing: android.content.pm.SigningInfo?): Set<String> =
            (signing?.apkContentsSigners ?: emptyArray()).map { sig ->
                MessageDigest.getInstance("SHA-256").digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
            }.toSet()
        val mine = signers(pm.getPackageInfo(app.packageName, PackageManager.GET_SIGNING_CERTIFICATES).signingInfo)
        val theirs = signers(info.signingInfo)
        if (info.packageName != app.packageName || info.longVersionCode != versionCode || mine.isEmpty() || mine != theirs) {
            apk.delete()
            error("the downloaded APK is not a LearnHarness update signed like this app")
        }
    }

    /**
     * Restart: hand the staged APK to Android's package installer. Returns a
     * message for the user when something must happen first, else null.
     */
    fun install(activity: Activity): String? {
        val apk = staged?.takeIf { it.exists() } ?: return "No update is ready to install."
        if (!activity.packageManager.canRequestPackageInstalls()) {
            // Android's per-app "Install unknown apps" switch: only you can turn it on.
            activity.startActivity(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")),
            )
            return "Allow LearnHarness to install updates, then tap Restart again."
        }
        exec.execute {
            try {
                val installer = app.packageManager.packageInstaller
                val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
                    setAppPackageName(app.packageName)
                    setSize(apk.length())
                    if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                }
                val id = installer.createSession(params)
                installer.openSession(id).use { session ->
                    session.openWrite("base.apk", 0, apk.length()).use { out ->
                        apk.inputStream().use { it.copyTo(out, 1 shl 16) }
                        session.fsync(out)
                    }
                    val status = PendingIntent.getBroadcast(
                        app, id,
                        Intent(app, UpdateReceiver::class.java).setAction(ACTION_INSTALL_STATUS),
                        PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
                    )
                    session.commit(status.intentSender)
                }
                Log.i(TAG, "install session $id committed")
            } catch (e: Exception) {
                Log.w(TAG, "install failed: ${e.message}")
            }
        }
        return null
    }

    fun notifyUpdated(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel(CHANNEL, "Updates", NotificationManager.IMPORTANCE_DEFAULT))
        val version = try { context.packageManager.getPackageInfo(context.packageName, 0).versionName } catch (_: Exception) { null }
        val open = PendingIntent.getActivity(
            context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        manager.notify(
            2,
            android.app.Notification.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentTitle("LearnHarness updated")
                .setContentText("Version ${version ?: "?"} is installed. Tap to open.")
                .setContentIntent(open)
                .setAutoCancel(true)
                .build(),
        )
    }
}

/** Package installer results, and the first start after an update. */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Updater.ACTION_INSTALL_STATUS -> when (val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -999)) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                    @Suppress("DEPRECATION")
                    val confirm = (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                    else intent.getParcelableExtra(Intent.EXTRA_INTENT)) ?: return
                    context.startActivity(confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
                PackageInstaller.STATUS_SUCCESS -> Log.i("LHUpdate", "update installed")
                else -> Log.w("LHUpdate", "install status $status: ${intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)}")
            }
            Intent.ACTION_MY_PACKAGE_REPLACED -> Updater.notifyUpdated(context)
        }
    }
}
