package dev.stride.hud

import org.json.JSONObject

/**
 * One-shot settings file, so a console can be set up from a computer instead of
 * typed in on the touch screen.
 *
 * The file is `provision.json` in the app's own external files folder
 * (`/sdcard/Android/data/dev.stride.hud/files/`). On Android 11 and later only
 * this app and `adb shell` can write there, so no other app on the console can
 * plant one. It is read when STRIDE starts or comes back to the front, applied,
 * then deleted (it may carry the relay token).
 *
 * ```
 * { "relay_url": "https://script.google.com/macros/s/…/exec",
 *   "relay_token": "…",
 *   "people": [
 *     { "name": "Alex", "age": 30, "weight_kg": 70, "hr_max": 190,
 *       "zones": [95, 133, 152, 171, 181], "strava": "always",
 *       "pair_sensors": ["COROS HEART", "COROS PACE"] } ] }
 * ```
 *
 * Every field is optional. A person is matched by name and added if missing.
 * A value out of range is skipped with a note, never guessed. `pair_sensors` are
 * name prefixes: the console scans for heart-rate sensors and keeps, for each
 * prefix, the strongest one whose name starts with it. Nothing here touches the
 * motor board or starts anything.
 */
object Provision {
    const val FILE = "provision.json"

    data class PersonPlan(
        val name: String,
        val age: Int? = null,
        val weightKg: Double? = null,
        val hrMax: Int? = null,
        val zones: List<Int>? = null,
        val strava: String? = null,
        val pairPrefixes: List<String> = emptyList(),
    )

    data class Plan(
        val relayUrl: String? = null,
        val relayToken: String? = null,
        val people: List<PersonPlan> = emptyList(),
        val notes: List<String> = emptyList(),
    )

    /** Validate the file. Never throws on content: bad values become notes. */
    fun parse(text: String): Plan {
        val notes = mutableListOf<String>()
        val o = try { JSONObject(text) } catch (e: Exception) {
            return Plan(notes = listOf("not JSON: ${e.message}"))
        }

        var url: String? = null
        if (o.has("relay_url")) {
            val u = o.optString("relay_url").trim()
            if (u.startsWith("https://") && u.length < 300) url = u else notes += "relay_url must be https://"
        }
        var token: String? = null
        if (o.has("relay_token")) {
            val t = o.optString("relay_token").trim()
            if (t.length in 16..200 && t.none { it.isWhitespace() }) token = t else notes += "relay_token looks wrong"
        }

        val people = mutableListOf<PersonPlan>()
        val arr = o.optJSONArray("people")
        for (i in 0 until (arr?.length() ?: 0)) {
            val p = arr!!.optJSONObject(i) ?: continue
            val name = p.optString("name").trim().take(20)
            if (name.isBlank() || name.equals(Settings.GUEST, true)) { notes += "person $i: needs a name"; continue }

            fun int(key: String, range: IntRange): Int? {
                if (!p.has(key)) return null
                val v = p.optInt(key, -1)
                return if (v in range) v else { notes += "$name: $key out of range"; null }
            }
            val age = int("age", 0..100)
            val hrMax = int("hr_max", 0..240)?.takeIf { it == 0 || it >= 120 }
            val weight = if (!p.has("weight_kg")) null else p.optDouble("weight_kg", -1.0)
                .takeIf { it == 0.0 || it in 25.0..250.0 } ?: run { notes += "$name: weight_kg out of range"; null }
            val zones = p.optJSONArray("zones")?.let { z ->
                val l = (0 until z.length()).map { z.optInt(it, -1) }
                val ok = l.size == 5 && l.all { it in 40..240 } && l.zipWithNext().all { (a, b) -> a < b }
                if (ok) l else { notes += "$name: zones need 5 ascending bpm"; null }
            }
            val strava = if (!p.has("strava")) null else p.optString("strava")
                .takeIf { it in Settings.STRAVA_MODES } ?: run { notes += "$name: strava must be always|ask|never"; null }
            val prefixes = p.optJSONArray("pair_sensors")?.let { a ->
                (0 until a.length()).map { a.optString(it).trim() }.filter { it.length >= 3 }
            }.orEmpty().take(Settings.MAX_SENSORS)

            people += PersonPlan(name, age, weight, hrMax, zones, strava, prefixes)
        }
        return Plan(url, token, people, notes)
    }

    /** Apply a person plan to an existing person (or a fresh one with that name). */
    fun merge(p: Settings.Person, plan: PersonPlan): Settings.Person = p.copy(
        age = plan.age ?: p.age,
        weightKg = plan.weightKg ?: p.weightKg,
        hrMaxSet = plan.hrMax ?: p.hrMaxSet,
        zones = plan.zones ?: p.zones,
        strava = plan.strava ?: p.strava,
    )

    /**
     * For each prefix, the strongest sensor seen whose name starts with it
     * (ignoring case), skipping the generic name and sensors already chosen.
     */
    fun pick(prefixes: List<String>, found: List<HeartRate.Found>): List<HrSensor> {
        val out = mutableListOf<HrSensor>()
        for (prefix in prefixes) {
            val hit = found.sortedByDescending { it.rssi }.firstOrNull { f ->
                f.name != HrSensor.UNNAMED &&
                    f.name.trim().startsWith(prefix, ignoreCase = true) &&
                    out.none { it.address.equals(f.address, true) }
            } ?: continue
            out += HrSensor(hit.address, hit.name)
        }
        return out
    }
}
