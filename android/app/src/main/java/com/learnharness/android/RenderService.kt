package com.learnharness.android

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Demo verification for the demo builder — the Android stand-in for the
 * desktop app's hidden Chromium "browser service" (puppeteer over CDP).
 *
 * The Node server POSTs {html, settleMs, probe} to /run-demo on this loopback
 * endpoint (per-launch secret header). We load the HTML into an isolated
 * WebView — no JS bridge, no file/content access, only http/https/data/blob/
 * about requests — collect console errors, uncaught errors and failed
 * requests, wait settleMs, evaluate the probe, then reset to about:blank.
 */
class RenderService(private val context: Context) {
    companion object {
        private const val TAG = "LHRender"
        private val ALLOWED_SCHEMES = setOf("http", "https", "data", "blob", "about")

        /** The activity lends its window so the view is laid out and animates. */
        @Volatile var host: ViewGroup? = null
    }

    val secret: String = ByteArray(32).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
    private val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
    val url = "http://127.0.0.1:${server.localPort}"
    private val main = Handler(Looper.getMainLooper())
    private val lock = Any()
    @Volatile private var running = true
    private var view: WebView? = null

    fun start() {
        Thread({
            while (running) {
                val socket = try { server.accept() } catch (_: Exception) { break }
                Thread({ handle(socket) }, "lh-render-conn").apply { isDaemon = true }.start()
            }
        }, "lh-render").apply { isDaemon = true }.start()
    }

    /** The activity's window is going away: drop a render view attached to it. */
    fun releaseHost(parent: ViewGroup) {
        main.post {
            val web = view ?: return@post
            if (web.parent === parent) {
                parent.removeView(web)
                web.destroy()
                view = null
            }
        }
    }

    fun stop() {
        running = false
        try { server.close() } catch (_: Exception) {}
        main.post { view?.destroy(); view = null }
    }

    private fun handle(socket: Socket) {
        socket.use { s ->
            s.soTimeout = 120_000
            val input = BufferedInputStream(s.getInputStream())
            val requestLine = readLine(input) ?: return
            val headers = mutableMapOf<String, String>()
            while (true) {
                val line = readLine(input) ?: return
                if (line.isEmpty()) break
                val i = line.indexOf(':')
                if (i > 0) headers[line.substring(0, i).trim().lowercase()] = line.substring(i + 1).trim()
            }
            val parts = requestLine.split(" ")
            val (status, body) = if (parts.size < 2 || parts[0] != "POST" || parts[1] != "/run-demo") {
                404 to JSONObject().put("error", "not found")
            } else if (!MessageDigest.isEqual((headers["x-lh-render-secret"] ?: "").toByteArray(), secret.toByteArray())) {
                403 to JSONObject().put("error", "forbidden")
            } else {
                val length = headers["content-length"]?.toIntOrNull() ?: 0
                if (length <= 0 || length > 32 * 1024 * 1024) {
                    400 to JSONObject().put("error", "bad length")
                } else {
                    val bytes = ByteArray(length)
                    var off = 0
                    while (off < length) {
                        val n = input.read(bytes, off, length - off)
                        if (n < 0) break
                        off += n
                    }
                    try {
                        val request = JSONObject(String(bytes, 0, off, Charsets.UTF_8))
                        200 to synchronized(lock) {
                            runDemo(
                                request.getString("html"),
                                request.optLong("settleMs", 2000L).coerceIn(0L, 30_000L),
                                if (request.isNull("probe")) null else request.optString("probe"),
                            )
                        }
                    } catch (e: Exception) {
                        Log.w(TAG, "render failed", e)
                        500 to JSONObject().put("error", e.message ?: e.toString())
                    }
                }
            }
            val payload = body.toString().toByteArray(Charsets.UTF_8)
            val out = s.getOutputStream()
            out.write("HTTP/1.1 $status ${if (status == 200) "OK" else "Error"}\r\nContent-Type: application/json\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
            out.write(payload)
            out.flush()
        }
    }

    private fun readLine(input: InputStream): String? {
        val sb = StringBuilder()
        while (true) {
            val c = input.read()
            if (c < 0) return if (sb.isEmpty()) null else sb.toString()
            if (c == '\n'.code) return sb.toString().trimEnd('\r')
            sb.append(c.toChar())
            if (sb.length > 16_384) return null
        }
    }

    // ── The isolated page ────────────────────────────────────────────────────

    private class Run {
        val consoleErrors = mutableListOf<String>()
        val pageErrors = mutableListOf<String>()
        val failedRequests = mutableListOf<String>()
        val loaded = CountDownLatch(1)
    }

    @Volatile private var current: Run? = null

    /** Capture uncaught errors and resource failures before any demo script runs. */
    private val captureScript = """
        <script>(function(){
          window.addEventListener('error', function (e) {
            if (e instanceof ErrorEvent) { console.error('__LH_PAGEERROR__' + (e.message || String(e.error))); return; }
            var t = e.target || {}; var u = t.src || t.href || '';
            if (u) console.error('__LH_FAILED__' + u + ' (failed to load)');
          }, true);
          window.addEventListener('unhandledrejection', function (e) {
            var r = e.reason; console.error('__LH_PAGEERROR__' + (r && r.message ? r.message : String(r)));
          });
        })();</script>
    """.trimIndent()

    private fun withCapture(html: String): String {
        val doctype = Regex("^\\s*<!doctype[^>]*>", RegexOption.IGNORE_CASE).find(html)
        return if (doctype != null) html.substring(0, doctype.range.last + 1) + captureScript + html.substring(doctype.range.last + 1)
        else captureScript + html
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureView(): WebView {
        view?.let { return it }
        val web = WebView(context)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            blockNetworkLoads = false
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                val run = current ?: return true
                if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    val text = message.message()
                    when {
                        text.startsWith("__LH_PAGEERROR__") -> run.pageErrors += text.removePrefix("__LH_PAGEERROR__")
                        text.startsWith("__LH_FAILED__") -> {
                            // Same request already reported by the network layer?
                            val entry = text.removePrefix("__LH_FAILED__")
                            val url = entry.substringBeforeLast(" (")
                            if (run.failedRequests.none { it.startsWith("$url ") }) run.failedRequests += entry
                        }
                        // Chromium also logs uncaught exceptions to the console; like
                        // puppeteer's "pageerror" they belong only in pageErrors.
                        text.startsWith("Uncaught ") -> {}
                        else -> run.consoleErrors += text
                    }
                }
                return true
            }
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val scheme = request.url.scheme?.lowercase() ?: return null
                if (scheme in ALLOWED_SCHEMES) return null
                current?.failedRequests?.add("${request.url} (net::ERR_ACCESS_DENIED)")
                return WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.url.toString() == "about:blank") return
                current?.failedRequests?.add("${request.url} (${error.description})")
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {}

            override fun onPageFinished(view: WebView, url: String?) {
                current?.loaded?.countDown()
            }

            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                current?.pageErrors?.add("The page crashed the renderer.")
                current?.loaded?.countDown()
                this@RenderService.view = null
                (view.parent as? ViewGroup)?.removeView(view)
                view.destroy()
                return true
            }
        }
        val parent = host
        if (parent != null) {
            // Behind the app's own UI: laid out at full size (timers and
            // animation frames run) but never visible.
            parent.addView(web, 0, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        } else {
            web.measure(View.MeasureSpec.makeMeasureSpec(1080, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(1920, View.MeasureSpec.EXACTLY))
            web.layout(0, 0, 1080, 1920)
        }
        view = web
        return web
    }

    private fun <T> onMain(timeoutMs: Long, block: (complete: (T) -> Unit) -> Unit): T? {
        val result = AtomicReference<T?>(null)
        val done = CountDownLatch(1)
        main.post {
            try {
                block { value -> result.set(value); done.countDown() }
            } catch (e: Exception) {
                Log.w(TAG, "main-thread step failed", e)
                done.countDown()
            }
        }
        done.await(timeoutMs, TimeUnit.MILLISECONDS)
        return result.get()
    }

    private fun runDemo(html: String, settleMs: Long, probe: String?): JSONObject {
        val run = Run()
        current = run
        try {
            onMain<Unit>(5_000) { complete ->
                ensureView().loadDataWithBaseURL(null, withCapture(html), "text/html", "utf-8", null)
                complete(Unit)
            }
            if (!run.loaded.await(30, TimeUnit.SECONDS)) run.pageErrors += "Timed out waiting for the page to load (30s)."
            Thread.sleep(settleMs)
            var probed = false
            var probeResult: Any? = null
            if (probe != null) {
                probed = true
                val start = """
                    (function(){ window.__lhProbe = undefined;
                      Promise.resolve().then(function(){ return (0, eval)(${JSONObject.quote(probe)}); })
                        .then(function(v){ try { window.__lhProbe = JSON.stringify({ ok: true, v: v === undefined ? null : v }); } catch (e) { window.__lhProbe = JSON.stringify({ ok: true, v: String(v) }); } },
                              function(e){ window.__lhProbe = JSON.stringify({ ok: false, e: (e && e.message) ? e.message : String(e) }); });
                      return true; })()
                """.trimIndent()
                onMain<String>(5_000) { complete -> view?.evaluateJavascript(start) { complete(it ?: "null") } ?: complete("null") }
                val deadline = System.currentTimeMillis() + 10_000
                var raw: String? = null
                while (System.currentTimeMillis() < deadline) {
                    val value = onMain<String>(5_000) { complete -> view?.evaluateJavascript("window.__lhProbe === undefined ? null : window.__lhProbe") { complete(it ?: "null") } ?: complete("null") }
                    if (value != null && value != "null") { raw = value; break }
                    Thread.sleep(100)
                }
                if (raw == null) {
                    run.pageErrors += "probe failed: timed out"
                } else {
                    // evaluateJavascript returns the string JSON-encoded; decode twice.
                    val inner = JSONTokener(raw).nextValue() as? String
                    val parsed = inner?.let { JSONObject(it) }
                    if (parsed?.optBoolean("ok") == true) probeResult = parsed.opt("v") else run.pageErrors += "probe failed: ${parsed?.optString("e") ?: "unknown"}"
                }
            }
            onMain<Unit>(5_000) { complete -> view?.loadUrl("about:blank"); complete(Unit) }
            return JSONObject()
                .put("consoleErrors", JSONArray(run.consoleErrors))
                .put("pageErrors", JSONArray(run.pageErrors))
                .put("failedRequests", JSONArray(run.failedRequests))
                .put("probed", probed)
                .put("probeResult", probeResult ?: JSONObject.NULL)
        } finally {
            current = null
        }
    }
}
