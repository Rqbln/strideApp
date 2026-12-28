package dev.stride.hud

import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The console's side of the Google Apps Script relay (see the relay's README).
 *
 * Two jobs, both over plain HTTPS to one URL with one revocable token — no
 * Google or Strava secret ever lives on the console:
 *
 * 1. **Workouts in.** `GET ?action=sessions&profile=<id>` per person; the
 *    answer is cached on disk, so "My workouts" works without a network and a
 *    failed fetch never empties the list.
 * 2. **Walks out.** Each finished walk of a household member becomes a job in
 *    `outbox/` (the .fit path plus a summary). Jobs are sent one at a time and
 *    deleted only once the relay says it stored the file; a job that fails
 *    waits for the next try. Like [NasCopy]'s `pending/`, it survives a power
 *    cut. The relay decides about Strava from the person's setting.
 *
 * Also a local import folder, `<external files>/import/<profile id>/`, one `.json` file per workout,
 * for workouts pushed with `adb push` while there is no relay.
 *
 * Nothing here can start the belt: a workout only becomes a list entry.
 */
class CloudSync(
    private val cfg: Settings,
    private val filesDir: File,
    private val importDir: File,
) {
    companion object {
        const val TAG = "Stride"
        const val TIMEOUT_MS = 20_000
        /** A clock further off than this is not trusted to date a Strava activity. */
        const val CLOCK_SLACK_MS = 2 * 60_000L
        const val RETRY_MIN = 10L
    }

    private val cacheDir = File(filesDir, "workouts").apply { mkdirs() }
    private val outbox = File(filesDir, "outbox").apply { mkdirs() }
    private val doneFile = File(filesDir, "workouts-done.json")
    private val worker = Executors.newSingleThreadScheduledExecutor()

    @Volatile var note = ""; private set
    @Volatile var lastFetchMs = 0L; private set
    @Volatile var lastStrava = ""; private set
    @Volatile var busy = false; private set

    /**
     * The console's own verdict on one fetched workout (set by MainActivity,
     * which knows the board's limits): {id, ok, minutes, steps} or {id, ok:false, error}.
     * Sent back to the relay, which writes it to STRIDE/<profile>/status.json,
     * so whoever drops a workout on Drive can see the treadmill accepted it.
     */
    @Volatile var verdict: ((JSONObject) -> JSONObject)? = null

    val configured: Boolean get() = cfg.relayUrl().startsWith("https://") && cfg.relayToken().isNotEmpty()

    fun start() {
        worker.scheduleWithFixedDelay({ fetchAllNow(); sendPendingNow() }, 5, RETRY_MIN * 60, TimeUnit.SECONDS)
    }

    fun fetchSoon() { worker.execute { fetchAllNow() } }
    fun sendSoon() { worker.execute { sendPendingNow() } }

    // --- workouts in -----------------------------------------------------------

    private fun fetchAllNow() {
        if (!configured) return
        busy = true
        try {
            var n = 0
            for (p in cfg.people()) {
                val o = get("sessions", "profile" to p.id) ?: continue   // unknown to the relay, or offline
                val arr = o.optJSONArray("sessions") ?: JSONArray()
                File(cacheDir, "${p.id}.json").writeText(arr.toString())
                n += arr.length()
                o.optJSONArray("errors")?.let { e ->
                    if (e.length() > 0) Log.w(TAG, "cloud: ${e.length()} workout file(s) refused for ${p.id}")
                }
                reportSeen(p.id, arr)
            }
            lastFetchMs = System.currentTimeMillis()
            note = "$n workout(s) ready"
            Log.i(TAG, "cloud: fetched $n workout(s)")
        } catch (e: Exception) {
            note = "Could not fetch: ${e.message}"
            Log.w(TAG, "cloud: fetch failed", e)
        } finally {
            busy = false
        }
    }

    private fun reportSeen(profileId: String, arr: JSONArray) {
        val v = verdict ?: return
        val done = doneIds()
        val results = JSONArray()
        for (i in 0 until arr.length()) {
            val w = arr.optJSONObject(i) ?: continue
            val r = try { v(w) } catch (e: Exception) {
                JSONObject().put("id", w.optString("id")).put("ok", false).put("error", e.message ?: "error")
            }
            results.put(r.put("run_here", w.optString("id") in done))
            if (!r.optBoolean("ok")) Log.w(TAG, "cloud: ${w.optString("id")} refused here: ${r.optString("error")}")
        }
        post(JSONObject().put("action", "seen").put("token", cfg.relayToken()).put("profile", profileId)
            .put("console_time", java.time.OffsetDateTime.now().toString())
            .put("version", BuildConfig.VERSION_NAME).put("results", results))
    }

    /**
     * The workouts waiting for [profileId]: the relay's cache, then anything
     * pushed into the import folder, minus those already run here.
     */
    fun workouts(profileId: String): List<JSONObject> {
        if (profileId.isBlank()) return emptyList()
        val done = doneIds()
        val out = ArrayList<JSONObject>()
        try {
            val f = File(cacheDir, "$profileId.json")
            if (f.exists()) JSONArray(f.readText()).let { a ->
                for (i in 0 until a.length()) a.optJSONObject(i)?.let { out += it }
            }
        } catch (e: Exception) {
            Log.w(TAG, "cloud: unreadable cache for $profileId", e)
        }
        File(importDir, profileId).listFiles { f -> f.name.endsWith(".json") }?.sortedBy { it.name }?.forEach { f ->
            try { out += JSONObject(f.readText()).put("source_file", f.name) }
            catch (e: Exception) { Log.w(TAG, "cloud: ${f.name} is not valid JSON, skipped") }
        }
        return out.filter { it.optString("id") !in done }.distinctBy { it.optString("id") }
    }

    fun find(profileId: String, id: String): JSONObject? = workouts(profileId).firstOrNull { it.optString("id") == id }

    /** Hide a workout once run, until the relay has moved it to done/. */
    fun markDone(id: String) = synchronized(doneFile) {
        val ids = doneIds().toMutableList().apply { if (id !in this) add(id) }.takeLast(200)
        doneFile.writeText(JSONArray(ids).toString())
    }

    private fun doneIds(): Set<String> = try {
        if (!doneFile.exists()) emptySet()
        else JSONArray(doneFile.readText()).let { a -> (0 until a.length()).map { a.optString(it) }.toSet() }
    } catch (e: Exception) { emptySet() }

    // --- walks out -------------------------------------------------------------

    /**
     * Queue a finished walk. [fit] stays where it is (the console keeps its
     * last ten); the job only points at it.
     */
    fun enqueue(fit: File, profileId: String, sessionId: String?, name: String,
                description: String, startedAtIso: String, summary: JSONObject, upload: String) {
        val job = JSONObject()
            .put("fit", fit.absolutePath).put("profile", profileId)
            .put("session_id", sessionId ?: JSONObject.NULL)
            .put("name", name).put("description", description)
            .put("started_at", startedAtIso).put("summary", summary).put("upload", upload)
        File(outbox, fit.nameWithoutExtension + ".json").writeText(job.toString())
        Log.i(TAG, "cloud: queued ${fit.name} for $profileId")
        sendSoon()
    }

    fun pendingCount(): Int = outbox.listFiles { f -> f.name.endsWith(".json") }?.size ?: 0
    fun pendingFits(): Set<String> = outbox.listFiles { f -> f.name.endsWith(".json") }
        ?.mapNotNull { try { File(JSONObject(it.readText()).optString("fit")).name } catch (e: Exception) { null } }
        ?.toSet() ?: emptySet()

    private fun sendPendingNow() {
        if (!configured) return
        val jobs = outbox.listFiles { f -> f.name.endsWith(".json") }?.sortedBy { it.name } ?: return
        if (jobs.isEmpty()) return
        // Strava dates an activity from the file. A console that booted in
        // 2010 or at its build date would post a walk years away.
        val ping = get("ping") ?: return
        val relayMs = try { java.time.Instant.parse(ping.optString("time")).toEpochMilli() } catch (e: Exception) { 0L }
        if (relayMs > 0 && Math.abs(relayMs - System.currentTimeMillis()) > CLOCK_SLACK_MS) {
            note = "Console clock is wrong; walks wait until it is right"
            Log.w(TAG, "cloud: clock off by ${(relayMs - System.currentTimeMillis()) / 1000} s, not sending")
            return
        }
        busy = true
        try {
            for (j in jobs) {
                val job = try { JSONObject(j.readText()) } catch (e: Exception) { j.delete(); continue }
                val fit = File(job.optString("fit"))
                if (!fit.exists()) { Log.w(TAG, "cloud: ${fit.name} is gone, dropping its job"); j.delete(); continue }
                val body = JSONObject()
                    .put("action", "finish").put("token", cfg.relayToken())
                    .put("profile", job.optString("profile"))
                    .put("session_id", job.opt("session_id"))
                    .put("started_at", job.optString("started_at"))
                    .put("name", job.optString("name"))
                    .put("description", job.optString("description"))
                    .put("summary", job.optJSONObject("summary") ?: JSONObject())
                    .put("fit_base64", Base64.encodeToString(fit.readBytes(), Base64.NO_WRAP))
                    .put("upload", job.optString("upload", "auto"))
                val r = post(body) ?: return
                if (!r.optBoolean("stored")) { note = "Relay did not store ${fit.name}"; return }
                val st = r.optJSONObject("strava")?.optString("status") ?: "unknown"
                lastStrava = "${job.optString("profile")}: $st"
                Log.i(TAG, "cloud: sent ${fit.name}, strava $st")
                j.delete()
            }
            note = "All walks sent"
        } catch (e: Exception) {
            note = "Could not send: ${e.message}"
            Log.w(TAG, "cloud: send failed", e)
        } finally {
            busy = false
        }
    }

    // --- HTTP ------------------------------------------------------------------

    private fun get(action: String, vararg q: Pair<String, String>): JSONObject? {
        val params = (listOf("action" to action, "token" to cfg.relayToken()) + q)
            .joinToString("&") { "${it.first}=${URLEncoder.encode(it.second, "UTF-8")}" }
        return answer(request(URL(cfg.relayUrl() + (if ('?' in cfg.relayUrl()) "&" else "?") + params), null))
    }

    private fun post(body: JSONObject): JSONObject? = answer(request(URL(cfg.relayUrl()), body.toString()))

    /** The relay's JSON, or null (with a note) when it is unreachable or says no. */
    private fun answer(text: String?): JSONObject? {
        if (text == null) return null
        val o = try { JSONObject(text) } catch (e: Exception) {
            note = "Relay answered something that is not JSON"; return null
        }
        if (!o.optBoolean("ok")) { note = "Relay refused: ${o.optString("error")}"; return null }
        return o
    }

    /**
     * Apps Script answers a web-app call with a redirect to
     * script.googleusercontent.com, where the result waits. Followed by hand,
     * as a GET, so a POST is never sent twice.
     */
    private fun request(url: URL, postBody: String?): String? {
        var target = url
        var body = postBody
        repeat(4) {
            val c = (target.openConnection() as HttpURLConnection).apply {
                connectTimeout = TIMEOUT_MS; readTimeout = TIMEOUT_MS * 3
                instanceFollowRedirects = false
                if (body != null) {
                    requestMethod = "POST"; doOutput = true
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
            }
            try {
                if (body != null) c.outputStream.use { it.write(body!!.toByteArray(Charsets.UTF_8)) }
                val code = c.responseCode
                if (code in 300..399) {
                    target = URL(c.getHeaderField("Location") ?: return null)
                    body = null
                    return@repeat
                }
                if (code !in 200..299) { note = "Relay HTTP $code"; return null }
                return c.inputStream.bufferedReader().use { it.readText() }
            } catch (e: Exception) {
                note = "No connection to the relay"
                Log.w(TAG, "cloud: ${e.javaClass.simpleName}: ${e.message}")
                return null
            } finally {
                c.disconnect()
            }
        }
        return null
    }

    fun status(): JSONObject = JSONObject()
        .put("configured", configured)
        .put("busy", busy)
        .put("note", note)
        .put("last_fetch_ms", lastFetchMs)
        .put("pending", pendingCount())
        .put("last_strava", lastStrava)
}
