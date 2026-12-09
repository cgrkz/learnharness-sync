package com.learnharness.android

import android.content.Context
import android.util.Base64
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.zip.GZIPInputStream

/**
 * Claude Code on the phone. On the Mac, LearnHarness runs the `claude` CLI
 * you installed. Android has no installer and no terminal, so this does
 * what you'd do there:
 *
 *  - install: download Anthropic's official Linux ARM64 build
 *    (@anthropic-ai/claude-code-linux-arm64-musl, the same files `npm i -g
 *    @anthropic-ai/claude-code` fetches on Linux) from the npm registry,
 *    check the registry's SHA-512, and keep the `claude` program in
 *    files/home/.local/share/claude-code/. Nothing of Claude Code ships in
 *    this APK.
 *  - run: Android won't execute a downloaded file, but it lets an app map one
 *    as code. The program is started by musl's dynamic loader, which this
 *    APK ships as lib/arm64-v8a/libldmusl.so (built from musl's source).
 *  - network: through [LoopbackProxy] (see there for why).
 *  - sign in: `claude auth login`, with the sign-in page in your browser.
 */
object ClaudeCode {
    private const val TAG = "LHClaude"
    const val PACKAGE = "@anthropic-ai/claude-code-linux-arm64-musl"
    private const val REGISTRY = "https://registry.npmjs.org/"

    fun home(context: Context) = File(context.filesDir, "home")
    fun dir(context: Context) = File(home(context), ".local/share/claude-code")
    fun binary(context: Context) = File(dir(context), "claude")
    fun loader(context: Context) = File(context.applicationInfo.nativeLibraryDir, "libldmusl.so")

    /** The environment the CLI runs with (the server adds the same for lesson turns). */
    fun environment(context: Context, proxyUrl: String?): Map<String, String> = buildMap {
        put("HOME", home(context).path)
        put("TMPDIR", File(context.cacheDir, "tmp").apply { mkdirs() }.path)
        put("PATH", "/system/bin")
        put("TERM", "dumb")
        put("NO_COLOR", "1")
        put("DISABLE_AUTOUPDATER", "1") // the app installs updates
        if (proxyUrl != null) {
            put("HTTPS_PROXY", proxyUrl)
            put("https_proxy", proxyUrl)
            put("NO_PROXY", "127.0.0.1,localhost")
            put("no_proxy", "127.0.0.1,localhost")
        }
    }

    fun command(context: Context, vararg args: String): List<String> =
        listOf(loader(context).path, binary(context).path) + args

    data class Installed(val version: String, val upToDate: Boolean = false)

    /** Downloads, verifies and installs the latest build. [progress] gets (bytes, total). */
    fun install(context: Context, progress: (Long, Long) -> Unit): Installed {
        val meta = JSONObject(httpText(REGISTRY + PACKAGE.replace("/", "%2f") + "/latest"))
        val version = meta.getString("version")
        require(Regex("^\\d+\\.\\d+\\.\\d+$").matches(version)) { "unexpected version" }
        val dist = meta.getJSONObject("dist")
        val tarball = URL(dist.getString("tarball"))
        val integrity = dist.getString("integrity")
        require(tarball.protocol == "https" && tarball.host == "registry.npmjs.org") { "unexpected download host" }
        require(integrity.startsWith("sha512-")) { "no sha512 integrity" }
        // Already the latest: nothing to download (the package is about 180 MB).
        if (installedVersion(context) == version) return Installed(version, upToDate = true)

        val target = dir(context).apply { mkdirs() }
        val part = File(target, "claude.download")
        part.delete()
        val md = MessageDigest.getInstance("SHA-512")
        val conn = tarball.openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 60_000
        var found = false
        try {
            if (conn.responseCode !in 200..299) error("npm registry returned ${conn.responseCode}")
            val total = conn.contentLengthLong
            var received = 0L
            var lastReport = 0L
            val counting = object : java.io.FilterInputStream(conn.inputStream) {
                override fun read(b: ByteArray, off: Int, len: Int): Int {
                    val n = super.read(b, off, len)
                    if (n > 0) {
                        received += n
                        if (received - lastReport > 1_000_000) { lastReport = received; progress(received, total) }
                    }
                    return n
                }
            }
            val hashed = DigestInputStream(counting, md)
            val gz = GZIPInputStream(hashed, 1 shl 16)
            val header = ByteArray(512)
            while (true) {
                if (!readFully(gz, header)) break
                if (header.all { it.toInt() == 0 }) break
                val name = tarString(header, 0, 100)
                val prefix = tarString(header, 345, 155)
                val full = if (prefix.isNotEmpty()) "$prefix/$name" else name
                val size = tarString(header, 124, 12).trim().ifEmpty { "0" }.toLong(8)
                val type = header[156].toInt().toChar()
                if (!found && (type == '0' || type == '\u0000') && full == "package/claude") {
                    part.outputStream().use { out -> copyN(gz, out, size) }
                    found = true
                } else {
                    skipN(gz, size)
                }
                skipN(gz, (512 - size % 512) % 512)
            }
            // Hash every byte of the download, not just what tar needed.
            val sink = ByteArray(1 shl 16)
            while (gz.read(sink) >= 0) { }
            while (hashed.read(sink) >= 0) { }
            progress(received, total)
        } finally {
            conn.disconnect()
        }
        val actual = "sha512-" + Base64.encodeToString(md.digest(), Base64.NO_WRAP)
        if (actual != integrity) {
            part.delete()
            error("download didn't match the npm registry's checksum")
        }
        if (!found) error("the package has no claude program")
        part.inputStream().use { input ->
            val elf = ByteArray(20)
            require(readFully(input, elf)) { "not a program" }
            // \x7fELF, 64-bit, little-endian, e_machine 183 (AArch64)
            require(elf[0].toInt() == 0x7f && elf[1].toInt().toChar() == 'E' && elf[4].toInt() == 2 && elf[5].toInt() == 1 &&
                (elf[18].toInt() and 0xff) == 183) { "not an ARM64 Linux program" }
        }
        part.setWritable(false, false)
        part.setReadable(true, true)
        part.setExecutable(true, true)
        val bin = binary(context)
        if (!part.renameTo(bin)) error("could not install")
        File(target, "version").writeText(version)
        Log.i(TAG, "installed Claude Code $version")
        return Installed(version)
    }

    fun installedVersion(context: Context): String? =
        File(dir(context), "version").takeIf { binary(context).isFile }?.readText()?.trim()

    private fun httpText(url: String): String {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 15_000
        conn.readTimeout = 30_000
        conn.setRequestProperty("Accept", "application/json")
        try {
            if (conn.responseCode !in 200..299) error("npm registry returned ${conn.responseCode}")
            return conn.inputStream.bufferedReader().use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    private fun tarString(b: ByteArray, off: Int, len: Int): String {
        var end = off
        while (end < off + len && b[end].toInt() != 0) end++
        return String(b, off, end - off, Charsets.UTF_8)
    }

    private fun readFully(input: InputStream, buf: ByteArray): Boolean {
        var read = 0
        while (read < buf.size) {
            val n = input.read(buf, read, buf.size - read)
            if (n < 0) return false
            read += n
        }
        return true
    }

    private fun copyN(input: InputStream, out: java.io.OutputStream, count: Long) {
        val buf = ByteArray(1 shl 16)
        var left = count
        while (left > 0) {
            val n = input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
            if (n < 0) error("truncated download")
            out.write(buf, 0, n)
            left -= n
        }
    }

    private fun skipN(input: InputStream, count: Long) {
        val buf = ByteArray(1 shl 16)
        var left = count
        while (left > 0) {
            val n = input.read(buf, 0, minOf(buf.size.toLong(), left).toInt())
            if (n < 0) error("truncated download")
            left -= n
        }
    }

    // ── Running the CLI (sign-in, status) ───────────────────────────────────

    private val ansi = Regex("\u001B\\[[0-?]*[ -/]*[@-~]|\u001B\\][^\u0007]*\u0007|\r")

    fun clean(text: String) = text.replace(ansi, "")

    fun start(context: Context, proxyUrl: String?, vararg args: String): Process {
        val builder = ProcessBuilder(command(context, *args))
            .directory(home(context).apply { mkdirs() })
            .redirectErrorStream(true)
        builder.environment().apply {
            clear()
            putAll(environment(context, proxyUrl))
        }
        return builder.start()
    }

    /** Runs a short command (e.g. `auth status`) and returns (exit code, output). */
    fun run(context: Context, proxyUrl: String?, timeoutSeconds: Long, vararg args: String): Pair<Int, String> {
        val proc = start(context, proxyUrl, *args)
        proc.outputStream.close()
        val out = StringBuilder()
        val reader = Thread {
            try { proc.inputStream.bufferedReader().use { r -> r.forEachLine { if (out.length < 8000) out.appendLine(it) } } } catch (_: Exception) { }
        }.apply { isDaemon = true; start() }
        if (!proc.waitFor(timeoutSeconds, java.util.concurrent.TimeUnit.SECONDS)) {
            proc.destroyForcibly()
            reader.join(1000)
            return -1 to clean(out.toString())
        }
        reader.join(2000)
        return proc.exitValue() to clean(out.toString())
    }
}
