package dev.stride.hud

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProvisionTest {
    @Test fun full_file_is_read() {
        val p = Provision.parse("""{"relay_url":"https://script.google.com/macros/s/x/exec",
            "relay_token":"abcdefghijklmnopqrstuvwxyz012345",
            "people":[{"name":"Alex","age":30,"weight_kg":70,"hr_max":190,
              "zones":[95,133,152,171,181],"strava":"always","pair_sensors":["COROS HEART","COROS PACE"]}]}""")
        assertEquals("https://script.google.com/macros/s/x/exec", p.relayUrl)
        assertEquals(32, p.relayToken!!.length)
        val a = p.people.single()
        assertEquals(listOf(30, 190), listOf(a.age, a.hrMax))
        assertEquals(70.0, a.weightKg!!, 0.0)
        assertEquals(listOf("COROS HEART", "COROS PACE"), a.pairPrefixes)
        assertTrue(p.notes.isEmpty())
    }

    @Test fun bad_values_are_skipped_with_a_note() {
        val p = Provision.parse("""{"relay_url":"http://plain","relay_token":"short",
            "people":[{"name":"Alex","hr_max":300,"zones":[100,90,120,130,140],"strava":"maybe","weight_kg":5},
                      {"name":"Guest"},{"name":""}]}""")
        assertNull(p.relayUrl); assertNull(p.relayToken)
        val a = p.people.single()
        assertNull(a.hrMax); assertNull(a.zones); assertNull(a.strava); assertNull(a.weightKg)
        assertEquals(8, p.notes.size)   // url, token, hr_max, zones, strava, weight, Guest, blank name
    }

    @Test fun not_json_is_a_note_not_a_crash() {
        assertTrue(Provision.parse("{oops").notes.single().startsWith("not JSON"))
    }

    @Test fun merge_keeps_what_the_file_does_not_say() {
        val before = Settings.Person(id = "alex", name = "Alex", age = 30, weightKg = 70.0, strava = "never")
        val after = Provision.merge(before, Provision.PersonPlan("Alex", hrMax = 190))
        assertEquals(190, after.hrMaxSet)
        assertEquals(30, after.age)
        assertEquals("never", after.strava)
    }

    @Test fun pick_takes_the_strongest_match_per_prefix() {
        val found = listOf(
            HeartRate.Found("AA:00:00:00:00:01", "COROS HEART 1A2B", -80),
            HeartRate.Found("AA:00:00:00:00:02", "COROS HEART 9Z9Z", -50),
            HeartRate.Found("AA:00:00:00:00:03", "COROS PACE Pro 77", -60),
            HeartRate.Found("AA:00:00:00:00:04", HrSensor.UNNAMED, -30),
        )
        val got = Provision.pick(listOf("coros heart", "COROS PACE", "Polar"), found)
        assertEquals(listOf("AA:00:00:00:00:02", "AA:00:00:00:00:03"), got.map { it.address })
    }
}
