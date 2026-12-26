package dev.stride.hud

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class StepSessionTest {

    private val c1750 = StepSession.Limits(minKph = 1.5, maxKph = 20.0, minGrade = -3.0, maxGrade = 12.0)

    private fun session(steps: String, extra: String = "") = """
        {"format":"stride-session/2","id":"2026-12-28-threshold","profile":"alex",
         "name":"Threshold 3 x 8'" $extra,"steps":$steps}
    """.trimIndent()

    private fun rejected(raw: String, contains: String) {
        try {
            StepSession.resolve(raw, c1750)
            fail("expected a rejection mentioning '$contains'")
        } catch (e: StepSession.Invalid) {
            assertTrue("'${e.message}' should mention '$contains'", e.message!!.contains(contains))
        }
    }

    @Test fun threshold_session_unrolls_in_order() {
        val r = StepSession.resolve(session("""[
            {"label":"Warm-up","duration_s":900,"pace":"5:30","incline_pct":1.0},
            {"repeat":3,"steps":[
                {"label":"Threshold","duration_s":480,"pace":"3:47"},
                {"label":"Recovery","duration_s":120,"speed_kmh":9.0}]},
            {"label":"Cool-down","duration_s":600,"pace":"5:45","incline_pct":0.0}]"""), c1750)
        assertEquals(1 + 6 + 1, r.steps.size)
        assertEquals("Threshold · 1/3", r.steps[1].label)
        assertEquals("Recovery · 3/3", r.steps[6].label)
        assertEquals(3600.0 / 227, r.steps[1].kph, 1e-9)       // 3:47 /km
        assertEquals(1.0, r.steps[1].incline, 1e-9)            // default incline
        assertEquals(900.0 + 3 * 600 + 600, r.totalSec, 1e-9)
        // Steps follow each other without gaps.
        r.steps.zipWithNext().forEach { (a, b) -> assertEquals(a.endSec, b.startSec, 1e-9) }
    }

    @Test fun distance_becomes_a_duration_at_the_target_speed() {
        val r = StepSession.resolve(session("""[{"distance_m":1000,"speed_kmh":12.0}]"""), c1750)
        assertEquals(300.0, r.steps[0].seconds, 1e-9)
    }

    @Test fun out_of_range_values_are_clamped_to_the_board() {
        val r = StepSession.resolve(session("""[{"duration_s":60,"speed_kmh":25.0,"incline_pct":15}]"""), c1750)
        assertEquals(20.0, r.steps[0].kph, 1e-9)
        assertEquals(12.0, r.steps[0].incline, 1e-9)
    }

    @Test fun progression_keeps_its_end_values() {
        val r = StepSession.resolve(session("""[{"duration_s":600,"speed_kmh":10,"to_speed_kmh":14,
            "incline_pct":0,"to_incline_pct":4}]"""), c1750)
        assertEquals(14.0, r.steps[0].endKph, 1e-9)
        assertEquals(4.0, r.steps[0].endIncline, 1e-9)
    }

    @Test fun malformed_sessions_are_rejected_not_repaired() {
        rejected("{nope", "JSON")
        rejected(session("[]").replace("stride-session/2", "stride-session/1"), "format")
        rejected(session("""[{"duration_s":60,"distance_m":200,"speed_kmh":10}]"""), "not both")
        rejected(session("""[{"duration_s":60}]"""), "speed_kmh or pace")
        rejected(session("""[{"duration_s":60,"pace":"5.30"}]"""), "m:ss")
        rejected(session("""[{"duration_s":5,"speed_kmh":10}]"""), "10 s")
        rejected(session("""[{"repeat":51,"steps":[{"duration_s":60,"speed_kmh":10}]}]"""), "repeat")
        rejected(session("""[{"repeat":2,"steps":[{"repeat":2,"steps":[{"repeat":2,
            "steps":[{"duration_s":60,"speed_kmh":10}]}]}]}]"""), "too deep")
        rejected(session("""[{"repeat":50,"steps":[{"duration_s":600,"speed_kmh":10}]}]"""), "3 hours")
        rejected(session("[]"), "empty")
        rejected(session("""[{"duration_s":60,"speed_kmh":10}]""").replace("2026-12-28-threshold", "Bad Id"), "id")
    }

    /** What the relay serves: the session plus warnings, file_id, estimated_duration_s, and speed next to pace. */
    @Test fun relay_output_is_accepted_and_matches_its_estimate() {
        val r = StepSession.resolve("""{"format":"stride-session/2","id":"2026-12-28-test-easy","profile":"alex",
            "name":"Test - easy 20 min","date":"2026-12-28","notes":"Pipeline test.","estimated_duration_s":1157,
            "steps":[{"label":"Warm-up","duration_s":300,"speed_kmh":8,"incline_pct":1},
              {"label":"Easy","repeat":2,"steps":[
                {"label":"Steady","duration_s":240,"speed_kmh":10,"pace":"6:00","incline_pct":1},
                {"label":"Walk","duration_s":60,"speed_kmh":5,"incline_pct":1}]},
              {"label":"Cool-down","distance_m":500,"speed_kmh":7,"incline_pct":0}],
            "warnings":[],"file_id":"abc123"}""", c1750)
        assertEquals(6, r.steps.size)
        assertEquals(1157.0, r.totalSec.toDouble(), 2.0)
    }
}
