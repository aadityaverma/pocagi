package com.pocagi.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SeedGateTest {
    private val homeWifi = NetState(wifi = true, cellular = false, notMetered = true)

    @Test
    fun onlyUnmeteredWifiCounts() {
        for (wifi in listOf(false, true)) {
            for (cellular in listOf(false, true)) {
                for (notMetered in listOf(false, true)) {
                    val net = NetState(wifi, cellular, notMetered)
                    assertEquals("$net", wifi && notMetered && !cellular, SeedGate.unmeteredWifi(net))
                }
            }
        }
        assertFalse("no network", SeedGate.unmeteredWifi(null))
    }

    @Test
    fun nothingRunsWithoutOptIn() {
        assertFalse(SeedGate.mayRunService(optedIn = false, stopped = false, notificationsShown = true))
        assertFalse(SeedGate.maySeed(false, false, true, homeWifi))
    }

    @Test
    fun theKillSwitchAndAHiddenNotificationBothStopIt() {
        assertFalse(SeedGate.maySeed(true, true, true, homeWifi))
        assertFalse(SeedGate.maySeed(true, false, false, homeWifi))
    }

    @Test
    fun optedInOnHomeWifiSeeds() {
        assertTrue(SeedGate.maySeed(true, false, true, homeWifi))
        assertFalse(SeedGate.maySeed(true, false, true, homeWifi.copy(notMetered = false)))
    }
}
