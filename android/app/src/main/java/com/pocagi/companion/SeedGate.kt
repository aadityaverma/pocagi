package com.pocagi.companion

/** What Android says about the default network. */
data class NetState(val wifi: Boolean, val cellular: Boolean, val notMetered: Boolean)

/** When the service may run and seed. Pure, so it is tested on the JVM. */
object SeedGate {
    /** Wi-Fi that is not metered. A hotspot or a VPN over mobile data does not count. */
    fun unmeteredWifi(net: NetState?): Boolean =
        net != null && net.wifi && net.notMetered && !net.cellular

    /**
     * The service runs only when asked for (to seed, or to hold the shell), not
     * stopped, and able to show itself.
     */
    fun mayRunService(optedIn: Boolean, stopped: Boolean, notificationsShown: Boolean, shell: Boolean = false): Boolean =
        (optedIn || shell) && !stopped && notificationsShown

    fun maySeed(optedIn: Boolean, stopped: Boolean, notificationsShown: Boolean, net: NetState?): Boolean =
        mayRunService(optedIn, stopped, notificationsShown) && unmeteredWifi(net)
}
