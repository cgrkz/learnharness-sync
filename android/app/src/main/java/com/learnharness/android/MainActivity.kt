package com.learnharness.android

import android.content.ContentValues
import android.provider.MediaStore
import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.Settings
import android.webkit.MimeTypeMap
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * The window. Like the Electron shell's BrowserWindow it shows the local
 * server's UI and nothing else: navigation is pinned to the server origin,
 * external links open in the browser, and a narrow bridge (lh-android.js)
 * stands in for electron/preload.cjs.
 */
class MainActivity : ComponentActivity() {
    companion object {
        private const val TAG = "LHMain"
        private const val UA_TOKEN = "LearnHarnessAndroid"
        /** WebChromeClient.FileChooserParams.MODE_OPEN_FOLDER is @hide; <input webkitdirectory> reports 2. */
        private const val MODE_OPEN_FOLDER = 2
    }

    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var splash: LinearLayout
    private lateinit var splashText: TextView
    private lateinit var splashProgress: ProgressBar
    private var unlisten: (() -> Unit)? = null
    private var unlistenUpdates: (() -> Unit)? = null
    private var loadedUrl: String? = null
    private var bridgeOrigin: String? = null
    private var replyProxy: JavaScriptReplyProxy? = null
    private val io = Executors.newSingleThreadExecutor()

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingFolderReply: ((Any?, String?) -> Unit)? = null
    private var pendingPermission: PermissionRequest? = null
    private var pendingShare: List<Uri> = emptyList()
    /** Shared text or a link (Chrome's Share, a text selection): no file. */
    private var pendingShareText: String? = null

    private var pickSingle = false
    /** Only the composer's attach button (any type, multiple) needs real paths;
     *  uploads (notes import, themes) read the File contents themselves. */
    private var pickNeedsPaths = false

    private val pickFiles = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { picked ->
        val callback = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        val uris = if (pickSingle) picked?.take(1) else picked
        deliverPicked(callback, uris)
    }

    /** <input webkitdirectory>: Android WebView has no folder mode, so pick a
     *  tree and hand the page every file inside it. */
    private val pickFolderFiles = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree ->
        val callback = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        if (tree == null) return@registerForActivityResult callback.onReceiveValue(null)
        io.execute {
            val files = treeFiles(tree, limit = 2000)
            runOnUiThread { deliverPicked(callback, files) }
        }
    }

    private fun treeFiles(tree: Uri, limit: Int): List<Uri> {
        val out = mutableListOf<Uri>()
        val queue = ArrayDeque(listOf(DocumentsContract.getTreeDocumentId(tree)))
        while (queue.isNotEmpty() && out.size < limit) {
            val parent = queue.removeFirst()
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parent)
            contentResolver.query(children, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_MIME_TYPE), null, null, null)?.use { c ->
                while (c.moveToNext() && out.size < limit) {
                    val id = c.getString(0)
                    if (c.getString(1) == DocumentsContract.Document.MIME_TYPE_DIR) queue.addLast(id)
                    else out += DocumentsContract.buildDocumentUriUsingTree(tree, id)
                }
            }
        }
        return out
    }

    private fun deliverPicked(callback: ValueCallback<Array<Uri>>, uris: List<Uri>?) {
        if (uris.isNullOrEmpty()) {
            callback.onReceiveValue(null)
            return
        }
        if (!pickNeedsPaths) {
            callback.onReceiveValue(uris.toTypedArray())
            return
        }
        io.execute {
            val picked = uris.mapNotNull { Attachments.resolve(this, it) }
            runOnUiThread {
                // The page must know each file's path before its change event fires.
                val entries = JSONArray(picked.map { JSONObject().put("name", it.name).put("size", it.size).put("path", it.path) })
                web.evaluateJavascript("window.__lhAndroidPicked && window.__lhAndroidPicked($entries)") {
                    callback.onReceiveValue(uris.toTypedArray())
                }
                if (picked.size < uris.size) toast("Some files couldn't be attached.")
            }
        }
    }

    private val pickFolder = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        val reply = pendingFolderReply ?: return@registerForActivityResult
        pendingFolderReply = null
        if (uri == null) return@registerForActivityResult reply(null, null)
        // With All files access the tutor reads the folder in place (as on the Mac);
        // otherwise it gets a private copy, like single-file attachments.
        val inPlace = if (Attachments.hasAllFilesAccess()) Attachments.treePath(uri) else null
        if (inPlace != null && java.io.File(inPlace).canRead()) return@registerForActivityResult reply(inPlace, null)
        toast("Copying the folder…")
        io.execute {
            val copied = Attachments.copyTree(this, uri)
            runOnUiThread {
                if (copied == null) reply(null, "Couldn't read that folder.")
                else {
                    reply(copied.path, null)
                    toast(if (copied.truncated) "Attached the first ${copied.files} files (folder too large to copy fully)." else "Attached a copy of the folder (${copied.files} files).")
                }
            }
        }
    }

    private val askAudio = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val request = pendingPermission ?: return@registerForActivityResult
        pendingPermission = null
        if (granted) request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) else request.deny()
    }

    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        buildViews()
        setContentView(root)
        RenderService.host = root
        handleShare(intent)

        // Start the server before the notification prompt covers this screen.
        serverStartDeferred = !ServerService.start(this)
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        unlisten = ServerHub.listen(::render)
        unlistenUpdates = Updater.listen { state -> runOnUiThread { pushEvent("lh:update-status", state.toJson()) } }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (loadedUrl == null) { moveTaskToBack(true); return }
                web.evaluateJavascript("window.__lhAndroidBack ? window.__lhAndroidBack() : false") { handled ->
                    if (handled == "true") return@evaluateJavascript
                    if (web.canGoBack()) web.goBack() else moveTaskToBack(true)
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleShare(intent)
        if (loadedUrl != null) deliverShare()
    }

    /** Android refused to start the server from onCreate (opened while locked). */
    private var serverStartDeferred = false

    override fun onStart() {
        super.onStart()
        ServerService.instance?.setBackground(false)
    }

    override fun onResume() {
        super.onResume()
        if (serverStartDeferred) serverStartDeferred = !ServerService.start(this)
    }

    override fun onStop() {
        super.onStop()
        StartupMessages.cancel() // leaving the app ends the launch moment
        if (!isFinishing) ServerService.instance?.setBackground(true)
    }

    @Volatile private var windowFocused = false

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        windowFocused = hasFocus
    }

    /** The first touch of a launch ends the startup-announcement window (the
     *  desktop stops on its first mouse-down or key). */
    override fun dispatchTouchEvent(ev: android.view.MotionEvent): Boolean {
        if (ev.actionMasked == android.view.MotionEvent.ACTION_DOWN) StartupMessages.cancel()
        return super.dispatchTouchEvent(ev)
    }

    override fun onDestroy() {
        unlisten?.invoke()
        unlistenUpdates?.invoke()
        if (RenderService.host === root) RenderService.host = null
        ServerService.render?.releaseHost(root)
        web.destroy()
        io.shutdown()
        super.onDestroy()
    }

    // ── Views ────────────────────────────────────────────────────────────────

    @SuppressLint("SetJavaScriptEnabled")
    private fun buildViews() {
        root = FrameLayout(this).apply { setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.lh_background)) }
        // chrome://inspect over adb in debug builds only.
        WebView.setWebContentsDebuggingEnabled((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0)
        web = WebView(this).apply {
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.lh_background))
            visibility = View.INVISIBLE
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = false
                allowContentAccess = false
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
                textZoom = 100
                userAgentString = "$userAgentString $UA_TOKEN/${BuildConfig_VERSION}"
            }
            webViewClient = AppClient()
            webChromeClient = AppChrome()
        }
        splashText = TextView(this).apply {
            setTextColor(ContextCompat.getColor(this@MainActivity, R.color.lh_muted))
            typeface = Typeface.MONOSPACE
            textSize = 13f
            gravity = Gravity.CENTER
            text = "Starting…"
        }
        splashProgress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = true
            max = 1000
        }
        val title = TextView(this).apply {
            setTextColor(ContextCompat.getColor(this@MainActivity, R.color.lh_foreground))
            typeface = Typeface.MONOSPACE
            textSize = 20f
            gravity = Gravity.CENTER
            text = "LearnHarness"
        }
        splash = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(96, 0, 96, 0)
            addView(title, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = 32 })
            addView(splashProgress, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = 24 })
            addView(splashText, LinearLayout.LayoutParams(-1, -2))
        }
        root.addView(web, FrameLayout.LayoutParams(-1, -1))
        root.addView(splash, FrameLayout.LayoutParams(-1, -1))

        // Edge to edge: pad for system bars, cutouts and the keyboard so the
        // composer always sits above the IME.
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            WindowInsetsCompat.CONSUMED
        }
    }

    private val BuildConfig_VERSION: String
        get() = try { packageManager.getPackageInfo(packageName, 0).versionName ?: "dev" } catch (_: Exception) { "dev" }

    private fun render(state: ServerHub.State) {
        when (state) {
            is ServerHub.State.Idle -> {
                if (loadedUrl != null) finishAndRemoveTask()
            }
            is ServerHub.State.Preparing -> if (loadedUrl == null) {
                splash.visibility = View.VISIBLE
                splashText.text = state.message
                if (state.progress != null) {
                    splashProgress.isIndeterminate = false
                    splashProgress.progress = (state.progress * 1000).toInt()
                } else splashProgress.isIndeterminate = true
            }
            is ServerHub.State.Ready -> load(state)
            is ServerHub.State.Failed -> {
                splash.visibility = View.VISIBLE
                web.visibility = View.INVISIBLE
                loadedUrl = null
                splashProgress.visibility = View.GONE
                splashText.text = "LearnHarness couldn't start.\n\n${state.message}\n\n${state.logTail.takeLast(1500)}"
                splashText.gravity = Gravity.START
                splashText.textSize = 11f
            }
        }
    }

    private fun load(state: ServerHub.State.Ready) {
        if (loadedUrl == state.url) {
            // Server restarted on the same origin: the cookie carries the new secret.
            setCapabilityCookie(state) { web.reload() }
            return
        }
        installBridge(Uri.parse(state.url).let { "${it.scheme}://${it.authority}" })
        loadedUrl = state.url
        StartupMessages.begin(applicationContext)
        setCapabilityCookie(state) { web.loadUrl(state.url + "/") }
    }

    /** The per-launch API capability (the desktop shell's header) as an HttpOnly cookie. */
    private fun setCapabilityCookie(state: ServerHub.State.Ready, then: () -> Unit) {
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setCookie(state.url, "lh_desktop=${state.secret}; Path=/; HttpOnly; SameSite=Strict") {
                flush()
                then()
            }
        }
    }

    private fun installBridge(origin: String) {
        if (bridgeOrigin == origin) return
        bridgeOrigin = origin
        val shim = assets.open("lh-android.js").bufferedReader().use { it.readText() }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "LHAndroidBridge", setOf(origin)) { _, message, sourceOrigin, isMainFrame, proxy ->
                if (!isMainFrame || sourceOrigin.toString().trimEnd('/') != origin) return@addWebMessageListener
                replyProxy = proxy
                onBridgeMessage(message, proxy)
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, shim, setOf(origin))
        }
    }

    // ── Bridge ───────────────────────────────────────────────────────────────

    private fun onBridgeMessage(message: WebMessageCompat, proxy: JavaScriptReplyProxy) {
        val msg = try { JSONObject(message.data ?: return) } catch (_: Exception) { return }
        val id = msg.optInt("id")
        val args = msg.optJSONObject("args")
        val reply: (Any?, String?) -> Unit = { result, error ->
            val out = JSONObject().put("type", "reply").put("id", id)
            if (error != null) out.put("error", error) else out.put("result", result ?: JSONObject.NULL)
            proxy.postMessage(out.toString())
        }
        when (msg.optString("op")) {
            "pickFolder" -> {
                pendingFolderReply = reply
                try { pickFolder.launch(null) } catch (e: ActivityNotFoundException) { pendingFolderReply = null; reply(null, "No folder picker available.") }
            }
            "setAppearance" -> {
                applyAppearance(args?.optString("mode"), args?.optString("background"))
                reply(true, null)
            }
            "openExternal" -> {
                openExternal(args?.optString("url") ?: "")
                reply(true, null)
            }
            "openSubscription", "shareSubscription" -> {
                val share = msg.optString("op") == "shareSubscription"
                val action = args?.optString("action") ?: ""
                val ready = ServerHub.state as? ServerHub.State.Ready
                if (ready == null || !Regex("^/api/subscriptions/browser\\?id=[0-9a-f-]{36}$").matches(action)) {
                    reply(null, "Invalid sign-in action.")
                    return
                }
                io.execute {
                    val target = try {
                        val conn = java.net.URL(ready.url + action).openConnection() as java.net.HttpURLConnection
                        conn.requestMethod = "POST"
                        conn.instanceFollowRedirects = false
                        conn.connectTimeout = 5000
                        conn.readTimeout = 15000
                        conn.setRequestProperty("Origin", ready.url)
                        conn.setRequestProperty("x-learnharness-subscriptions", "1")
                        conn.setRequestProperty("Cookie", "lh_desktop=${ready.secret}")
                        val code = conn.responseCode
                        val location = conn.getHeaderField("Location")
                        conn.disconnect()
                        if (code == 303) location else null
                    } catch (_: Exception) { null }
                    val uri = target?.let(Uri::parse)
                    runOnUiThread {
                        if (uri == null || uri.scheme != "https" || uri.userInfo != null) reply(null, "Sign-in action expired.")
                        else if (share) { shareSignInLink(uri.toString()); reply(true, null) }
                        else { openExternal(uri.toString()); reply(true, null) }
                    }
                }
            }
            // Claude Code: install the official CLI, sign in, show account status.
            "claudeCodeInstall" -> installClaudeCode(reply)
            "claudeCodeSignIn" -> signInClaudeCode(reply)
            "claudeCodeAccount" -> Thread {
                val result = try {
                    if (!ClaudeCode.binary(this).isFile) null
                    else ClaudeCode.run(this, ServerService.proxy?.url, 30, "auth", "status")
                } catch (e: Exception) { -1 to (e.message ?: "failed") }
                runOnUiThread {
                    if (result == null) reply(JSONObject().put("installed", false), null)
                    else reply(JSONObject().put("installed", true).put("code", result.first).put("text", result.second.trim().take(600)), null)
                }
            }.start()
            // Auto-update (electron/preload.cjs: getUpdateState / checkForUpdates / installUpdate).
            // Startup announcements (electron/preload.cjs: takeStartupMessage / dismissStartupMessage).
            "startupMessageTake" -> Thread({
                val offer = StartupMessages.take { windowFocused }
                runOnUiThread { reply(offer ?: JSONObject.NULL, null) }
            }, "lh-startup-message").start()
            "startupMessageDismiss" -> {
                val id = args?.optString("id") ?: ""
                Thread({
                    val ok = StartupMessages.dismiss(id)
                    runOnUiThread { reply(ok, null) }
                }, "lh-startup-dismiss").start()
            }
            "saveDownload" -> {
                // A page download (<a download>: Export as Markdown, a theme's
                // JSON, a demo) read by lh-android.js; saved to Downloads.
                val name = args?.optString("name")?.takeIf { it.isNotBlank() } ?: "download"
                val mime = args?.optString("mime")?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
                val data = args?.optString("data") ?: ""
                io.execute {
                    val saved = try {
                        saveToDownloads(name, mime, android.util.Base64.decode(data, android.util.Base64.DEFAULT))
                    } catch (e: Exception) {
                        Log.w(TAG, "download not saved: ${e.message}")
                        null
                    }
                    runOnUiThread {
                        if (saved != null) toast("Saved to Downloads: $saved") else toast("Couldn't save the file.")
                        reply(saved, if (saved == null) "save failed" else null)
                    }
                }
            }
            "toast" -> {
                toast(args?.optString("text") ?: "")
                reply(true, null)
            }
            "updateGet" -> reply(Updater.state.toJson(), null)
            "updateCheck" -> {
                Updater.checkNow()
                reply(true, null)
            }
            "updateInstall" -> {
                Updater.install(this)?.let(::toast)
                reply(true, null)
            }
            else -> reply(null, "Unknown operation")
        }
    }

    @Volatile private var claudeInstalling = false

    private fun installClaudeCode(reply: (Any?, String?) -> Unit) {
        if (claudeInstalling) return reply(null, "Already installing.")
        claudeInstalling = true
        Thread({
            val result = try {
                ClaudeCode.install(this) { received, total ->
                    runOnUiThread {
                        pushEvent("lh:claude-code-progress", JSONObject().put("received", received).put("total", total))
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "Claude Code install failed", e)
                claudeInstalling = false
                runOnUiThread { reply(null, "Couldn't install Claude Code: ${e.message}") }
                return@Thread
            }
            claudeInstalling = false
            runOnUiThread { reply(JSONObject().put("version", result.version).put("upToDate", result.upToDate), null) }
        }, "lh-claude-install").start()
    }

    private var claudeLogin: Process? = null
    @Volatile private var claudeLoginCancelled = false

    /** `claude auth login`: the sign-in page opens in the browser; a pasted code goes to the CLI. */
    private fun signInClaudeCode(reply: (Any?, String?) -> Unit) {
        if (!ClaudeCode.binary(this).isFile) return reply(null, "Install Claude Code first.")
        claudeLogin?.let { claudeLoginCancelled = true; it.destroy() }
        Thread({
            val proc = try {
                ClaudeCode.start(this, ServerService.proxy?.url, "auth", "login")
            } catch (e: Exception) {
                runOnUiThread { reply(null, "Couldn't start Claude Code: ${e.message}") }
                return@Thread
            }
            claudeLogin = proc
            claudeLoginCancelled = false
            val output = StringBuilder()
            var opened = false
            var dialog: android.app.AlertDialog? = null
            try {
                val reader = proc.inputStream.reader()
                val chunk = CharArray(4096)
                while (true) {
                    val n = reader.read(chunk)
                    if (n < 0) break
                    output.append(chunk, 0, n)
                    if (output.length > 64_000) output.delete(0, output.length - 32_000)
                    if (!opened) {
                        val url = Regex("""https://[^\s"'<>]+""").findAll(ClaudeCode.clean(output.toString()))
                            .map { it.value.trimEnd('.', ')', ',') }
                            .firstOrNull { "oauth" in it || "authorize" in it }
                        if (url != null) {
                            opened = true
                            runOnUiThread {
                                openExternal(url)
                                dialog = claudeCodeDialog(proc)
                            }
                        }
                    }
                }
            } catch (_: Exception) { }
            val code = try { proc.waitFor() } catch (_: Exception) { -1 }
            val cancelled = claudeLoginCancelled
            if (claudeLogin === proc) claudeLogin = null
            // What the CLI said, minus its prompts and the sign-in link (already opened).
            val tail = ClaudeCode.clean(output.toString()).lines().map { it.trim() }
                .filter { it.isNotEmpty() && !it.contains("https://") && !it.startsWith("Paste code here") &&
                    !it.startsWith("Opening browser") && !it.startsWith("If the browser didn't open") && !it.startsWith("Sign in at:") }
                .takeLast(4).joinToString("\n")
            Log.i(TAG, "claude auth login exited $code${if (cancelled) " (cancelled)" else ""}")
            runOnUiThread {
                dialog?.dismiss()
                when {
                    code == 0 -> reply(JSONObject().put("ok", true).put("text", tail.ifEmpty { "Signed in." }.take(600)), null)
                    cancelled -> reply(null, "Sign-in cancelled.")
                    else -> reply(null, tail.ifEmpty { "Sign-in didn't finish." }.take(600))
                }
            }
        }, "lh-claude-login").start()
    }

    private fun claudeCodeDialog(proc: Process): android.app.AlertDialog {
        val input = android.widget.EditText(this).apply {
            hint = "Code from the sign-in page (if asked)"
            isSingleLine = true
        }
        val box = FrameLayout(this).apply { setPadding(64, 16, 64, 0); addView(input) }
        return android.app.AlertDialog.Builder(this)
            .setTitle("Sign in to Claude Code")
            .setMessage("Finish signing in in your browser. If the page shows you a code, paste it here.")
            .setView(box)
            .setPositiveButton("Submit") { _, _ ->
                val code = input.text.toString().trim()
                Thread {
                    try { proc.outputStream.apply { write((code + "\n").toByteArray()); flush() } } catch (_: Exception) { }
                }.start()
            }
            .setNegativeButton("Cancel") { _, _ -> claudeLoginCancelled = true; proc.destroy() }
            .setCancelable(false)
            .show()
    }

    /** Shell → page push (preload's ipcRenderer.on channels). */
    private fun pushEvent(name: String, detail: Any?) {
        val out = JSONObject().put("type", "event").put("name", name).put("detail", detail ?: JSONObject.NULL)
        try { replyProxy?.postMessage(out.toString()) } catch (_: Exception) { }
    }

    private fun applyAppearance(mode: String?, background: String?) {
        val color = try { background?.let { Color.parseColor(it) } } catch (_: Exception) { null }
        if (color != null) {
            root.setBackgroundColor(color)
            web.setBackgroundColor(color)
        }
        val dark = when (mode) {
            "dark" -> true
            "light" -> false
            else -> color?.let { (Color.red(it) * 299 + Color.green(it) * 587 + Color.blue(it) * 114) / 1000 < 128 } ?: true
        }
        WindowCompat.getInsetsController(window, root).apply {
            isAppearanceLightStatusBars = !dark
            isAppearanceLightNavigationBars = !dark
        }
    }

    /** Sign-in link for another device: Android's share sheet (send it to yourself, or Copy). */
    private fun shareSignInLink(url: String) {
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, url)
        try { startActivity(Intent.createChooser(send, "Send sign-in link")) } catch (_: ActivityNotFoundException) { toast("No app can share that link.") }
    }

    private fun openExternal(url: String) {
        val scheme = Uri.parse(url).scheme?.lowercase()
        if (scheme !in setOf("http", "https", "mailto")) {
            Log.w(TAG, "external link blocked (scheme $scheme)")
            return
        }
        try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: ActivityNotFoundException) { toast("No app can open that link.") }
    }

    // ── Share sheet → attachments ────────────────────────────────────────────

    private fun handleShare(intent: Intent?) {
        intent ?: return
        val uris = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(intentStream(intent))
            Intent.ACTION_SEND_MULTIPLE -> intentStreams(intent)
            else -> emptyList()
        }
        if (uris.isNotEmpty()) pendingShare = uris
        else if (intent.action == Intent.ACTION_SEND) {
            // The share sheet lists the app for text/*: a link or a passage
            // arrives as EXTRA_TEXT, not a file. It goes into the message box.
            val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
            val shared = listOf(subject, text).filter { it.isNotEmpty() }.distinct().joinToString("\n")
            if (shared.isNotEmpty()) pendingShareText = shared
        }
    }

    @Suppress("DEPRECATION")
    private fun intentStream(intent: Intent): Uri? =
        if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableExtra(Intent.EXTRA_STREAM)

    @Suppress("DEPRECATION")
    private fun intentStreams(intent: Intent): List<Uri> =
        (if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)) ?: emptyList()

    private fun deliverShare() {
        pendingShareText?.let { text ->
            pendingShareText = null
            val json = org.json.JSONObject.quote(text)
            web.evaluateJavascript("window.__lhAndroidInsertText ? window.__lhAndroidInsertText($json) : false") { inserted ->
                if (inserted != "true") {
                    web.loadUrl("$loadedUrl/chat/new")
                    web.postDelayed({ web.evaluateJavascript("window.__lhAndroidInsertText && window.__lhAndroidInsertText($json)", null) }, 1500)
                }
            }
        }
        val uris = pendingShare
        if (uris.isEmpty()) return
        pendingShare = emptyList()
        io.execute {
            val paths = uris.mapNotNull { Attachments.resolve(this, it)?.path }
            if (paths.isEmpty()) return@execute
            runOnUiThread {
                val json = JSONArray(paths).toString()
                web.evaluateJavascript("window.__lhAndroidInsertPaths ? window.__lhAndroidInsertPaths($json) : false") { inserted ->
                    if (inserted != "true") {
                        web.loadUrl("$loadedUrl/chat/new")
                        web.postDelayed({ web.evaluateJavascript("window.__lhAndroidInsertPaths && window.__lhAndroidInsertPaths($json)", null) }, 1500)
                    }
                }
                toast("Attached ${paths.size} file${if (paths.size == 1) "" else "s"}")
            }
        }
    }

    // ── Clients ──────────────────────────────────────────────────────────────

    private fun isOwnOrigin(uri: Uri): Boolean {
        val loaded = loadedUrl?.let(Uri::parse) ?: return false
        return uri.scheme == loaded.scheme && uri.authority == loaded.authority
    }

    private inner class AppClient : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame) return false
            if (isOwnOrigin(request.url)) return false
            openExternal(request.url.toString())
            return true
        }

        override fun onPageFinished(view: WebView, url: String?) {
            if (url != null && isOwnOrigin(Uri.parse(url))) {
                splash.visibility = View.GONE
                web.visibility = View.VISIBLE
                // The page has input focus from the start, like a desktop
                // window: document.hasFocus() is true (the startup
                // announcement and focus-aware UI rely on it). Focusing the
                // view never raises the keyboard by itself.
                web.requestFocus()
                StartupMessages.markShown()
                deliverShare()
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            Log.e(TAG, "renderer gone (crash=${detail.didCrash()})")
            recreate()
            return true
        }
    }

    private inner class AppChrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            fileCallback?.onReceiveValue(null)
            fileCallback = callback
            return try {
                pickNeedsPaths = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE && params.acceptTypes.all { it.isBlank() }
                if (params.mode == MODE_OPEN_FOLDER) {
                    pickNeedsPaths = false
                    pickFolderFiles.launch(null)
                } else {
                    pickSingle = params.mode == FileChooserParams.MODE_OPEN
                    pickFiles.launch(mimeTypes(params.acceptTypes))
                }
                true
            } catch (_: ActivityNotFoundException) {
                fileCallback = null
                false
            }
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            if (!isOwnOrigin(request.origin) || PermissionRequest.RESOURCE_AUDIO_CAPTURE !in request.resources) {
                request.deny()
                return
            }
            if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
            } else {
                pendingPermission = request
                askAudio.launch(Manifest.permission.RECORD_AUDIO)
            }
        }

        override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message): Boolean {
            // window.open / target=_blank: hand the URL to the browser, like the desktop shell.
            val probe = WebView(this@MainActivity)
            probe.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean {
                    openExternal(request.url.toString())
                    v.destroy()
                    return true
                }
            }
            (resultMsg.obj as WebView.WebViewTransport).webView = probe
            resultMsg.sendToTarget()
            return true
        }

        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
            if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) Log.w(TAG, "console: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
            return true
        }
    }

    /** accept="" may list extensions (.md,.pdf); the system picker wants MIME types. */
    private fun mimeTypes(accept: Array<String>): Array<String> {
        val types = accept.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        if (types.isEmpty()) return arrayOf("*/*")
        val mapped = types.map { type ->
            when {
                type.contains('/') -> type
                type.startsWith('.') -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(type.drop(1)) ?: "*/*"
                else -> "*/*"
            }
        }
        // Text formats Android doesn't know (.md, .org, …) would be hidden; show everything then.
        return if ("*/*" in mapped) arrayOf("*/*") else mapped.distinct().toTypedArray()
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_SHORT).show()

    /** Writes a file into the shared Downloads folder (no permission needed
     *  from Android 10) and returns its final name (MediaStore may number it). */
    private fun saveToDownloads(name: String, mime: String, bytes: ByteArray): String {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: error("Downloads unavailable")
        contentResolver.openOutputStream(uri).use { out -> (out ?: error("Downloads unavailable")).write(bytes) }
        values.clear()
        values.put(MediaStore.MediaColumns.IS_PENDING, 0)
        contentResolver.update(uri, values, null, null)
        contentResolver.query(uri, arrayOf(MediaStore.MediaColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) return c.getString(0)
        }
        return name
    }
}
