package com.learnharness.android

import android.util.Base64
import android.util.Log
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.concurrent.Executors

/**
 * An HTTPS (CONNECT-only) proxy on 127.0.0.1 for Claude Code.
 *
 * Claude Code's official Linux build is linked against musl, whose resolver
 * reads /etc/resolv.conf. Android has no such file, so the CLI can't look up
 * api.anthropic.com by itself. It honours HTTPS_PROXY, so it reaches the
 * internet through this tunnel and Android resolves the names. TLS stays
 * end to end (CONNECT only passes bytes through). A per-launch password
 * keeps other apps on the phone from using it, and only port 443 is allowed.
 */
class LoopbackProxy {
    companion object {
        private const val TAG = "LHProxy"
        private const val MAX_HEAD = 16 * 1024
    }

    private val password = ByteArray(24).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
    private val expected = "Basic " + Base64.encodeToString("lh:$password".toByteArray(), Base64.NO_WRAP)
    private lateinit var server: ServerSocket
    private val pool = Executors.newCachedThreadPool { Thread(it, "lh-proxy").apply { isDaemon = true } }

    /** For HTTPS_PROXY: http://lh:<password>@127.0.0.1:<port> */
    val url: String get() = "http://lh:$password@127.0.0.1:${server.localPort}"

    fun start() {
        server = ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"))
        Thread({
            while (!server.isClosed) {
                val client = try { server.accept() } catch (_: Exception) { break }
                pool.execute { handle(client) }
            }
        }, "lh-proxy-accept").apply { isDaemon = true }.start()
        Log.i(TAG, "listening on 127.0.0.1:${server.localPort}")
    }

    fun stop() {
        try { server.close() } catch (_: Exception) { }
        pool.shutdownNow()
    }

    private fun readHead(input: InputStream): String? {
        val buf = StringBuilder()
        while (buf.length < MAX_HEAD) {
            val b = input.read()
            if (b < 0) return null
            buf.append(b.toChar())
            if (buf.endsWith("\r\n\r\n")) return buf.toString()
        }
        return null
    }

    private fun handle(client: Socket) {
        client.use {
            client.soTimeout = 30_000
            val input = client.getInputStream()
            val output = client.getOutputStream()
            val head = readHead(input) ?: return
            val lines = head.split("\r\n")
            val parts = lines.first().split(" ")
            val auth = lines.drop(1).firstOrNull { it.startsWith("proxy-authorization:", ignoreCase = true) }
                ?.substringAfter(':')?.trim()
            if (auth != expected) {
                output.write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"LearnHarness\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                return
            }
            if (parts.size < 2 || parts[0] != "CONNECT") {
                output.write("HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                return
            }
            val target = parts[1]
            val host = target.substringBeforeLast(':').trim('[', ']')
            val port = target.substringAfterLast(':').toIntOrNull()
            if (port != 443 || host.isEmpty()) {
                output.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                return
            }
            val upstream = Socket()
            try {
                upstream.connect(InetSocketAddress(host, port), 15_000)
            } catch (e: Exception) {
                Log.w(TAG, "connect $host failed: ${e.message}")
                output.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                upstream.close()
                return
            }
            upstream.use {
                client.soTimeout = 0
                output.write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
                output.flush()
                val back = pool.submit { pipe(upstream.getInputStream(), output, client) }
                pipe(input, upstream.getOutputStream(), upstream)
                back.get()
            }
        }
    }

    private fun pipe(from: InputStream, to: OutputStream, toSocket: Socket) {
        val buf = ByteArray(1 shl 15)
        try {
            while (true) {
                val n = from.read(buf)
                if (n < 0) break
                to.write(buf, 0, n)
                to.flush()
            }
        } catch (_: Exception) {
        } finally {
            try { toSocket.shutdownOutput() } catch (_: Exception) { }
        }
    }
}
