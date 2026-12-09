package com.learnharness.android

import android.content.Context
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/**
 * Startup announcements: the phone's version of electron/startup-messages.cjs.
 * Same feed, same rules — at launch the newest announcement you haven't
 * dismissed is offered once, only within the first moments of the launch
 * and only while you haven't started doing anything (a touch, leaving the
 * app or the window running out cancels it). The page's StartupMessage
 * dialog (components/startup-message.tsx) shows it and reports dismissal.
 * Dismissed IDs live in the app's private storage, never in the page.
 */
object StartupMessages {
    private const val TAG = "LHStartup"
    private const val FEED_URL = "https://learnharness.ai/startup-messages.json"
    private const val MAX_FEED_BYTES = 2 * 1024 * 1024
    /** The desktop allows 3 s from window creation; a phone's first page
     *  load takes about 2 s longer, so the window starts at the page load
     *  and runs 5 s. */
    private const val WINDOW_MS = 5_000L
    private val ID = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$")
    private val UTC_TIMESTAMP = Regex("^(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d)(?:\\.(\\d{1,3}))?Z$")
    private val ISO_MILLIS = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

    data class Message(val id: String, val title: String, val publishedAt: String, val bodyMarkdown: String)
    private data class Candidate(val message: Message?, val dismissed: Set<String>)

    @Volatile private var begun = false
    @Volatile private var cancelled = false
    @Volatile private var requested = false
    private var deadline = 0L // uptimeMillis
    private var deadlineAt = 0L // wall clock, for the page
    private var candidate: CompletableFuture<Candidate?> = CompletableFuture.completedFuture(null)
    /** The page is on screen with input focus (the desktop's ready-to-show + focus). */
    private val shown = CompletableFuture<Boolean>()
    @Volatile private var offered: Candidate? = null
    private lateinit var store: File

    /** Once per process (a launch), when the app page starts loading. */
    @Synchronized
    fun begin(context: Context) {
        if (begun) return
        begun = true
        store = File(context.filesDir, "startup-message-dismissals.json")
        deadline = SystemClock.uptimeMillis() + WINDOW_MS
        deadlineAt = System.currentTimeMillis() + WINDOW_MS
        candidate = CompletableFuture.supplyAsync {
            try {
                val dismissed = readDismissed()
                Candidate(fetchFeed()?.let { selectMessage(it, dismissed) }, dismissed)
            } catch (e: Exception) {
                Log.i(TAG, "no startup message: ${e.message}")
                null
            }.also { Log.i(TAG, "feed answered: ${it?.message?.id}") }
        }
    }

    /** The page is visible and focused (MainActivity, onPageFinished). */
    fun markShown() {
        shown.complete(true)
    }

    /** A touch, leaving the app: the launch moment is over. */
    fun cancel() {
        if (begun) cancelled = true
    }

    /**
     * The page asks once per launch (preload's takeStartupMessage). Blocks
     * until the feed answers or the window closes — call it off the UI thread.
     * [focused]: the activity still has window focus.
     */
    fun take(focused: () -> Boolean): JSONObject? {
        if (!begun || requested) return null
        requested = true
        val remaining = deadline - SystemClock.uptimeMillis()
        val result = try {
            if (remaining > 0) CompletableFuture.allOf(candidate, shown).get(remaining, TimeUnit.MILLISECONDS).let { candidate.get() } else null
        } catch (_: Exception) { null }
        val message = result?.message
        if (message == null || cancelled || SystemClock.uptimeMillis() >= deadline || !focused()) {
            Log.i(TAG, "no offer: message=${message?.id} cancelled=$cancelled late=${SystemClock.uptimeMillis() >= deadline} focused=${focused()} remainingAtTake=$remaining")
            cancelled = true
            return null
        }
        Log.i(TAG, "offering ${message.id}")
        offered = result
        cancelled = true
        return JSONObject()
            .put("message", JSONObject().put("id", message.id).put("title", message.title)
                .put("publishedAt", message.publishedAt).put("bodyMarkdown", message.bodyMarkdown))
            .put("deadlineAt", deadlineAt)
    }

    /** Only the offered announcement can be dismissed; written atomically. */
    @Synchronized
    fun dismiss(id: String): Boolean {
        val offer = offered ?: return false
        if (offer.message?.id != id) return false
        val ids = offer.dismissed + id
        val body = JSONArray(ids.toList()).toString()
        if (body.toByteArray().size > MAX_FEED_BYTES) return false
        val temporary = File(store.parentFile, "${store.name}.${System.nanoTime()}.tmp")
        return try {
            temporary.writeText(body)
            temporary.renameTo(store)
        } catch (e: Exception) {
            Log.w(TAG, "dismissal not saved: ${e.message}")
            false
        } finally {
            temporary.delete()
        }
    }

    private fun readDismissed(): Set<String> {
        if (!store.exists()) return emptySet()
        if (!store.isFile || store.length() > MAX_FEED_BYTES) error("invalid dismissal file")
        val array = JSONArray(store.readText())
        val ids = (0 until array.length()).map { array.get(it) }
        if (!ids.all { it is String && ID.matches(it) }) error("invalid dismissals")
        return ids.map { it as String }.toSet()
    }

    private fun fetchFeed(): JSONObject? {
        val conn = URL(FEED_URL).openConnection() as HttpURLConnection
        conn.instanceFollowRedirects = false // the desktop fetch uses redirect: "error"
        conn.connectTimeout = WINDOW_MS.toInt()
        conn.readTimeout = WINDOW_MS.toInt()
        conn.useCaches = false
        conn.setRequestProperty("Accept", "application/json")
        try {
            if (conn.responseCode != 200) return null
            if (conn.contentEncoding == null && conn.contentLengthLong > MAX_FEED_BYTES) return null
            val bytes = java.io.ByteArrayOutputStream()
            conn.inputStream.use { input ->
                val buf = ByteArray(1 shl 14)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    bytes.write(buf, 0, n)
                    if (bytes.size() > MAX_FEED_BYTES) return null
                }
            }
            val decoder = Charsets.UTF_8.newDecoder()
                .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
            return JSONObject(decoder.decode(java.nio.ByteBuffer.wrap(bytes.toByteArray())).toString())
        } finally {
            conn.disconnect()
        }
    }

    private fun text(value: Any?, limit: Int): String? =
        (value as? String)?.takeIf { it.isNotBlank() && it.toByteArray(Charsets.UTF_8).size <= limit }

    /** The desktop's strict UTC check: the string must be exactly its own ISO form. */
    private fun timestamp(value: Any?): Long? {
        val s = value as? String ?: return null
        val match = UTC_TIMESTAMP.matchEntire(s) ?: return null
        val millis = try { Instant.parse(s).toEpochMilli() } catch (_: Exception) { return null }
        val expected = "${match.groupValues[1]}.${match.groupValues[2].padEnd(3, '0')}Z"
        return millis.takeIf { ISO_MILLIS.format(Instant.ofEpochMilli(it)) == expected }
    }

    /** This fork's builds run behind the official releases: a release
     *  announcement newer than the code this build is based on describes
     *  features it doesn't have (electron/startup-messages.cjs newerRelease). */
    private fun newerRelease(id: String): Boolean {
        val release = Regex("^release-v(\\d+)\\.(\\d+)\\.(\\d+)$").find(id) ?: return false
        val app = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)").find(BuildConfig.VERSION_NAME) ?: return false
        for (i in 1..3) {
            val diff = release.groupValues[i].toInt() - app.groupValues[i].toInt()
            if (diff != 0) return diff > 0
        }
        return false
    }

    /** electron/startup-messages.cjs selectMessage: one bad entry rejects the
     *  feed; the newest wins; dismissing it never reveals an older one. */
    private fun selectMessage(feed: JSONObject, dismissed: Set<String>): Message? {
        if (feed.opt("schemaVersion") != 1) return null
        val messages = feed.optJSONArray("messages") ?: return null
        val seen = HashSet<String>()
        var newest: Message? = null
        var newestTime = Long.MIN_VALUE
        for (i in 0 until messages.length()) {
            val entry = messages.optJSONObject(i) ?: return null
            val id = (entry.opt("id") as? String)?.takeIf { ID.matches(it) } ?: return null
            val title = text(entry.opt("title"), 256) ?: return null
            val body = text(entry.opt("bodyMarkdown"), 32 * 1024) ?: return null
            val time = timestamp(entry.opt("publishedAt")) ?: return null
            if (!seen.add(id)) return null
            if (newerRelease(id)) continue
            if (time > newestTime || (time == newestTime && id > newest!!.id)) {
                newest = Message(id, title, entry.getString("publishedAt"), body)
                newestTime = time
            }
        }
        return newest?.takeIf { it.id !in dismissed }
    }
}
