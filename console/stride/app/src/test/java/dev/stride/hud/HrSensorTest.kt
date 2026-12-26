package dev.stride.hud

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which advertising device counts as one of a person's sensors. */
class HrSensorTest {

    private val runnerA = listOf(
        HrSensor("E4:11:22:33:44:55", "COROS HEART 1A2B"),
        HrSensor("C0:AA:BB:CC:DD:EE", "PACE Pro 9F"),
    )
    private val runnerB = listOf(HrSensor("5A:01:02:03:04:05", "HeartCast"))

    @Test fun same_address_matches_whatever_the_name() {
        assertTrue(HrSensor.matches(runnerA, "e4:11:22:33:44:55", null))
        assertTrue(HrSensor.matches(runnerA, "C0:AA:BB:CC:DD:EE", "something else"))
    }

    @Test fun a_relayed_watch_at_a_new_address_is_found_by_name() {
        // An iPhone's private address rotates; its advertised name does not.
        assertTrue(HrSensor.matches(runnerB, "71:FE:ED:00:11:22", "HeartCast"))
        assertTrue(HrSensor.matches(runnerB, "71:FE:ED:00:11:22", "  heartcast "))
    }

    @Test fun somebody_elses_strap_nearby_is_never_taken() {
        assertFalse(HrSensor.matches(runnerA, "11:22:33:44:55:66", "Polar H10 ABC"))
        assertFalse(HrSensor.matches(runnerB, "E4:11:22:33:44:55", "COROS HEART 1A2B"))
    }

    @Test fun no_name_or_the_generic_name_never_matches_by_name() {
        val unnamed = listOf(HrSensor("AA:AA:AA:AA:AA:AA", HrSensor.UNNAMED))
        assertFalse(HrSensor.matches(unnamed, "BB:BB:BB:BB:BB:BB", HrSensor.UNNAMED))
        assertFalse(HrSensor.matches(runnerA, "BB:BB:BB:BB:BB:BB", ""))
        assertFalse(HrSensor.matches(runnerA, "BB:BB:BB:BB:BB:BB", null))
    }
}
