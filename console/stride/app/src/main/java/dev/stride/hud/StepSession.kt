package dev.stride.hud

import org.json.JSONArray
import org.json.JSONObject

/**
 * `stride-session/2`: a workout as free-form steps, written outside the
 * console (by a coach, a script, a person) and run here.
 *
 * ```
 * { "format": "stride-session/2", "id": "2026-12-28-threshold", "profile": "alex",
 *   "name": "Threshold 3 × 8'", "steps": [
 *     { "label": "Warm-up", "duration_s": 900, "pace": "5:30", "incline_pct": 1.0 },
 *     { "repeat": 3, "steps": [
 *         { "label": "Threshold", "duration_s": 480, "speed_kmh": 15.9 },
 *         { "label": "Recovery", "duration_s": 120, "speed_kmh": 9.0 } ] },
 *     { "label": "Cool-down", "distance_m": 2000, "pace": "5:45" } ] }
 * ```
 *
 * A leaf step has a duration **or** a distance, a speed **or** a pace (min/km),
 * an optional incline (1 % by default) and optional end values for a
 * progression inside the step. A repeat runs its steps 1 to 50 times, nested
 * at most twice.
 *
 * The rule is the same as for every other way into a workout here: a
 * malformed file is **rejected** with a reason, never repaired. Values that are
 * merely out of this machine's range are clamped to what the board reports,
 * as [Sessions.resolve] does. Nothing here starts the belt: START does.
 */
object StepSession {

    const val FORMAT = "stride-session/2"
    const val MIN_STEP_SEC = 10.0
    const val MAX_TOTAL_SEC = 3 * 3600.0
    const val MAX_REPEAT = 50
    const val MAX_DEPTH = 2
    const val DEFAULT_INCLINE = 1.0

    class Invalid(reason: String) : IllegalArgumentException(reason)

    data class Limits(val minKph: Double, val maxKph: Double, val minGrade: Double, val maxGrade: Double)

    /** A session ready to run: its identity and the unrolled, clamped steps. */
    data class Resolved(
        val id: String,
        val name: String,
        val profile: String,
        val date: String,
        val notes: String,
        val steps: List<Plan.Step>,
    ) {
        val totalSec: Double get() = steps.lastOrNull()?.endSec ?: 0.0
    }

    private val ID = Regex("^[a-z0-9-]{1,80}$")
    private val PACE = Regex("^(\\d{1,2}):([0-5]\\d)$")

    /** "3:47" per km → km/h, or null. */
    fun paceToKph(pace: String): Double? {
        val m = PACE.matchEntire(pace.trim()) ?: return null
        val sec = m.groupValues[1].toInt() * 60 + m.groupValues[2].toInt()
        return if (sec > 0) 3600.0 / sec else null
    }

    /** Parse, validate, unroll and clamp. Throws [Invalid] with a plain reason. */
    fun resolve(raw: String, limits: Limits): Resolved {
        val o = try { JSONObject(raw) } catch (e: Exception) { throw Invalid("not valid JSON") }
        return resolve(o, limits)
    }

    fun resolve(o: JSONObject, limits: Limits): Resolved {
        if (o.optString("format") != FORMAT) throw Invalid("format must be $FORMAT")
        val id = o.optString("id")
        if (!ID.matches(id)) throw Invalid("id must be lowercase letters, digits and dashes")
        val name = o.optString("name").trim()
        if (name.isEmpty()) throw Invalid("name is missing")
        val arr = o.optJSONArray("steps") ?: throw Invalid("steps is missing")

        val out = ArrayList<Plan.Step>()
        var at = 0.0
        fun add(label: String, sec: Double, kph: Double, endKph: Double, grade: Double, endGrade: Double) {
            out += Plan.Step(
                startSec = at, endSec = at + sec,
                incline = grade.coerceIn(limits.minGrade, limits.maxGrade),
                paceDelta = 0.0, label = label.take(40), note = "",
                kph = kph.coerceIn(limits.minKph, limits.maxKph),
                endIncline = endGrade.coerceIn(limits.minGrade, limits.maxGrade),
                endKph = endKph.coerceIn(limits.minKph, limits.maxKph),
            )
            at += sec
            if (at > MAX_TOTAL_SEC) throw Invalid("longer than 3 hours")
        }

        fun walk(steps: JSONArray, depth: Int, suffix: String, where: String) {
            if (steps.length() == 0) throw Invalid("$where: steps is empty")
            for (i in 0 until steps.length()) {
                val s = steps.optJSONObject(i) ?: throw Invalid("$where: step ${i + 1} is not an object")
                val here = "$where.${i + 1}".trimStart('.')
                if (s.has("repeat") || s.has("steps")) {
                    val n = s.optInt("repeat", -1)
                    if (n < 1 || n > MAX_REPEAT || s.optDouble("repeat") != n.toDouble())
                        throw Invalid("step $here: repeat must be a whole number from 1 to $MAX_REPEAT")
                    if (depth + 1 > MAX_DEPTH) throw Invalid("step $here: repeats nested too deep")
                    val inner = s.optJSONArray("steps") ?: throw Invalid("step $here: repeat without steps")
                    for (r in 1..n) walk(inner, depth + 1, "$suffix ${r}/$n".trim(), here)
                    continue
                }
                val hasDur = s.has("duration_s"); val hasDist = s.has("distance_m")
                if (hasDur == hasDist) throw Invalid("step $here: needs duration_s or distance_m, not both")
                // The relay keeps the pace next to the speed it worked out; the
                // speed is then the authority. Either alone is fine.
                val kph = when {
                    s.has("speed_kmh") -> s.optDouble("speed_kmh", Double.NaN)
                    s.has("pace") -> paceToKph(s.optString("pace")) ?: throw Invalid("step $here: pace must be m:ss")
                    else -> throw Invalid("step $here: needs speed_kmh or pace")
                }
                if (!kph.isFinite() || kph <= 0) throw Invalid("step $here: speed must be a positive number")
                val endKph = if (s.has("to_speed_kmh")) s.optDouble("to_speed_kmh", Double.NaN) else kph
                val grade = if (s.has("incline_pct")) s.optDouble("incline_pct", Double.NaN) else DEFAULT_INCLINE
                val endGrade = if (s.has("to_incline_pct")) s.optDouble("to_incline_pct", Double.NaN) else grade
                if (listOf(endKph, grade, endGrade).any { !it.isFinite() } || endKph <= 0)
                    throw Invalid("step $here: speed and incline must be numbers")

                // A distance becomes a duration at the speed this machine will
                // actually run (clamped), mean of start and end for a progression.
                val runKph = (kph.coerceIn(limits.minKph, limits.maxKph) +
                              endKph.coerceIn(limits.minKph, limits.maxKph)) / 2
                val sec = if (hasDur) s.optDouble("duration_s", Double.NaN)
                          else s.optDouble("distance_m", Double.NaN) / (runKph / 3.6)
                if (!sec.isFinite() || sec < MIN_STEP_SEC) throw Invalid("step $here: shorter than 10 s")
                val label = s.optString("label").trim().ifEmpty { "Step $here" }
                add(if (suffix.isEmpty()) label else "$label · $suffix", sec, kph, endKph, grade, endGrade)
            }
        }
        walk(arr, 0, "", "")
        return Resolved(id, name, o.optString("profile"), o.optString("date"), o.optString("notes"), out)
    }
}
