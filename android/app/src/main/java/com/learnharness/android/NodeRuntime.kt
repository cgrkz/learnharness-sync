package com.learnharness.android

import android.content.Context
import android.util.Log
import java.io.BufferedInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.FilterInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.security.SecureRandom
import java.util.zip.ZipInputStream

/**
 * The Android counterpart of electron/main.cjs's startServer(): runs the very
 * same Next.js standalone server (server.js) under an on-device Node.js 24
 * binary, on 127.0.0.1, with the same environment seams (LH_DATA_DIR,
 * LH_AUTH_FILE, LH_DESKTOP_SERVER + per-launch secret).
 *
 * Android only lets apps execute files from their nativeLibraryDir, so Node
 * ships as lib/arm64-v8a/libnode.so (extracted at install time). The server
 * payload ships as assets/server.zip and is unpacked once per app version.
 */
class NodeRuntime(private val context: Context) {
    companion object {
        private const val TAG = "LHNode"
        private const val LOG_TAIL_LINES = 80
    }

    val dataDir = File(context.filesDir, "data")
    val authFile = File(context.filesDir, "auth.json")
    val homeDir = File(context.filesDir, "home")
    val logFile = File(context.filesDir, "logs/server.log")

    @Volatile private var process: Process? = null
    private val tail = ArrayDeque<String>()

    val secret: String = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
    val port: Int = pickPort()

    val url get() = "http://127.0.0.1:$port"

    private fun pickPort(): Int {
        // A stable preferred port keeps WebView storage (localStorage: theme,
        // sidebar, drafts) on one origin across launches; fall back if taken.
        for (candidate in listOf(47913, 47914, 47915)) {
            try {
                ServerSocket(candidate, 1, InetAddress.getByName("127.0.0.1")).use { return candidate }
            } catch (_: Exception) {
            }
        }
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { return it.localPort }
    }

    /** Unpacks assets/server.zip into filesDir/server/<payload id> if needed. */
    fun prepare(progress: (String, Float?) -> Unit): File {
        val payloadId = context.assets.open("server.version").bufferedReader().use { it.readText().trim() }
        val root = File(context.filesDir, "server")
        val dir = File(root, payloadId)
        val marker = File(dir, ".lh-complete")
        if (marker.exists()) return dir

        progress("Setting up LearnHarness (first launch)…", 0f)
        root.listFiles()?.forEach { if (it.name != payloadId) it.deleteRecursively() }
        dir.deleteRecursively()
        dir.mkdirs()
        val canonicalDir = dir.canonicalPath + File.separator
        val total = context.assets.openFd("server.zip").use { it.length }.coerceAtLeast(1L)
        var read = 0L
        var lastReport = 0L
        val counting = object : FilterInputStream(context.assets.open("server.zip")) {
            override fun read(): Int = super.read().also { if (it >= 0) read++ }
            override fun read(b: ByteArray, off: Int, len: Int): Int = super.read(b, off, len).also { if (it > 0) read += it }
        }
        val buffer = ByteArray(1 shl 16)
        ZipInputStream(BufferedInputStream(counting, 1 shl 16)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                val out = File(dir, entry.name)
                if (!out.canonicalPath.startsWith(canonicalDir) && out.canonicalPath + File.separator != canonicalDir) {
                    throw IllegalStateException("Unsafe path in server payload: ${entry.name}")
                }
                if (entry.isDirectory) {
                    out.mkdirs()
                } else {
                    out.parentFile?.mkdirs()
                    FileOutputStream(out).use { sink ->
                        while (true) {
                            val n = zip.read(buffer)
                            if (n < 0) break
                            sink.write(buffer, 0, n)
                        }
                    }
                }
                if (read - lastReport > total / 100) {
                    lastReport = read
                    progress("Setting up LearnHarness (first launch)…", read.toFloat() / total)
                }
            }
        }
        restoreSymlinks(dir, canonicalDir)
        marker.writeText(payloadId)
        return dir
    }

    /** Turbopack's external-module aliases must be real symlinks (see build-android-payload.sh). */
    private fun restoreSymlinks(dir: File, canonicalDir: String) {
        val manifest = File(dir, ".lh-symlinks")
        if (!manifest.exists()) return
        manifest.readLines().filter { it.isNotBlank() }.forEach { line ->
            val tab = line.indexOf('\t')
            if (tab <= 0) return@forEach
            val link = File(dir, line.substring(0, tab))
            val target = line.substring(tab + 1)
            val resolved = File(link.parentFile, target).canonicalPath
            if (!resolved.startsWith(canonicalDir) || !link.canonicalPath.startsWith(canonicalDir)) {
                throw IllegalStateException("Unsafe symlink in server payload: $line")
            }
            link.parentFile?.mkdirs()
            if (link.exists()) link.deleteRecursively()
            android.system.Os.symlink(target, link.path)
        }
    }

    fun start(serverDir: File, renderUrl: String, renderSecret: String, claudeProxy: String?): Process {
        dataDir.mkdirs()
        homeDir.mkdirs()
        File(homeDir, "Attachments").mkdirs()
        logFile.parentFile?.mkdirs()
        val tmp = File(context.cacheDir, "tmp").apply { mkdirs() }
        val node = File(context.applicationInfo.nativeLibraryDir, "libnode.so")
        val builder = ProcessBuilder(node.path, File(serverDir, "server.js").path)
            .directory(serverDir)
            .redirectErrorStream(true)
        builder.environment().apply {
            put("NODE_ENV", "production")
            put("PORT", port.toString())
            put("HOSTNAME", "127.0.0.1") // never 0.0.0.0
            put("LH_DATA_DIR", dataDir.path)
            put("LH_AUTH_FILE", authFile.path)
            put("LH_DESKTOP_SERVER", "1")
            put("LH_DESKTOP_API_SECRET", secret)
            put("LH_ANDROID", "1")
            put("LH_ANDROID_RENDER_URL", renderUrl)
            put("LH_ANDROID_RENDER_SECRET", renderSecret)
            put("HOME", homeDir.path)
            put("TMPDIR", tmp.path)
            put("NEXT_TELEMETRY_DISABLED", "1")
            put("LD_LIBRARY_PATH", context.applicationInfo.nativeLibraryDir)
            // Claude Code (ClaudeCode.kt): the downloaded CLI, the loader that runs it, its network route.
            put("LH_ANDROID_CLAUDE_BIN", ClaudeCode.binary(context).path)
            put("LH_ANDROID_ELF_LOADER", ClaudeCode.loader(context).path)
            if (claudeProxy != null) put("LH_ANDROID_CLAUDE_PROXY", claudeProxy)
            // Sync between your devices (sync/DESIGN.md): this build's relay and
            // Google sign-in client, and the metered-network flag for big files.
            if (BuildConfig.SYNC_RELAY_URL.isNotEmpty()) put("LH_SYNC_RELAY_URL", BuildConfig.SYNC_RELAY_URL)
            if (BuildConfig.SYNC_GOOGLE_CLIENT_ID.isNotEmpty()) put("LH_SYNC_GOOGLE_CLIENT_ID", BuildConfig.SYNC_GOOGLE_CLIENT_ID)
            if (BuildConfig.SYNC_GOOGLE_CLIENT_SECRET.isNotEmpty()) put("LH_SYNC_GOOGLE_CLIENT_SECRET", BuildConfig.SYNC_GOOGLE_CLIENT_SECRET)
            // Only the -PlhSyncTest debug copy sets this (a local test relay).
            if (BuildConfig.SYNC_DEV_SECRET.isNotEmpty()) put("LH_SYNC_DEV_SECRET", BuildConfig.SYNC_DEV_SECRET)
            put("LH_ANDROID_NETWORK_FILE", NetworkState.file(context).path)
        }
        val proc = builder.start()
        process = proc
        Thread({ pump(proc.inputStream) }, "lh-node-log").apply { isDaemon = true }.start()
        return proc
    }

    private fun pump(stream: InputStream) {
        try {
            FileOutputStream(logFile, true).bufferedWriter().use { log ->
                stream.bufferedReader().forEachLine { line ->
                    Log.i(TAG, line)
                    synchronized(tail) {
                        tail.addLast(line)
                        while (tail.size > LOG_TAIL_LINES) tail.removeFirst()
                    }
                    log.write(line)
                    log.newLine()
                    log.flush()
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "log pump ended: $e")
        }
    }

    fun logTail(): String = synchronized(tail) { tail.joinToString("\n") }

    /** No "ready" event exists: poll until the server answers (as main.cjs does). */
    fun waitUntilUp(timeoutMs: Long = 120_000): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            val proc = process ?: return false
            if (!proc.isAlive) return false
            try {
                val conn = URL("$url/").openConnection() as HttpURLConnection
                conn.connectTimeout = 1000
                // A cold first answer (route compile on a slow phone) can
                // take well over 5 s; a short read timeout only restarts it.
                conn.readTimeout = 15_000
                conn.instanceFollowRedirects = false
                val code = conn.responseCode
                conn.disconnect()
                if (code > 0) return true
            } catch (_: Exception) {
            }
            Thread.sleep(250)
        }
        return false
    }

    fun stop() {
        val proc = process ?: return
        process = null
        proc.destroy() // SIGTERM
        Thread {
            try {
                Thread.sleep(3000)
                if (proc.isAlive) proc.destroyForcibly()
            } catch (_: Exception) {
            }
        }.start()
    }

    fun isAlive() = process?.isAlive == true
}
