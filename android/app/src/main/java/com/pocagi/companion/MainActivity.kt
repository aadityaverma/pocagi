package com.pocagi.companion

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.widget.Switch
import android.widget.TextView

/** Opt-in, status, and the kill switch. */
class MainActivity : Activity() {
    private lateinit var status: TextView
    private lateinit var optIn: Switch

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val column = column()
        status = column.label()
        optIn = Switch(this).apply {
            text = "Keep pocagi release files on this phone (unmetered Wi-Fi only)"
            filterTouchesWhenObscured = true
            setOnClickListener { setOptIn(isChecked) }
        }
        column.addView(optIn)
        column.button("STOP everything") {
            attempt {
                try {
                    Agent.call("stop")
                } finally {
                    stopService(Intent(this, CompanionService::class.java))
                    refresh()
                }
            }
        }
        column.button("Resume") {
            attempt {
                Agent.call("resume")
                refresh()
                startIfAllowed()
            }
        }
        column.button(getString(R.string.approvals)) { startActivity(Intent(this, ApprovalActivity::class.java)) }
        column.button(getString(R.string.shell)) { startActivity(Intent(this, ShellActivity::class.java)) }
    }

    override fun onResume() {
        super.onResume()
        attempt {
            Agent.open(this)
            refresh()
            startIfAllowed()
        }
    }

    private fun setOptIn(on: Boolean) = attempt {
        if (on && Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            // Answered in onRequestPermissionsResult.
            optIn.isChecked = false
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        } else {
            Agent.call("opt_in", "on" to on)
            if (on) startIfAllowed() else stopService(Intent(this, CompanionService::class.java))
            refresh()
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED) setOptIn(true)
    }

    private fun startIfAllowed() {
        val s = Agent.status()
        val shown = (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).areNotificationsEnabled()
        if (SeedGate.mayRunService(s.getBoolean("opted_in"), s.getBoolean("stopped"), shown)) {
            startForegroundService(Intent(this, CompanionService::class.java))
        }
    }

    private fun refresh() {
        val s = Agent.status()
        optIn.isChecked = s.getBoolean("opted_in")
        val builds = s.getJSONArray("builds")
        status.text = buildString {
            if (s.isNull("tampered")) {
                appendLine(if (s.getBoolean("stopped")) "STOPPED. Nothing runs until you press Resume." else "Ready.")
            } else {
                appendLine("REFUSING EVERYTHING: ${s.getString("tampered")}.")
                appendLine("The app's files changed outside the app. Clearing its storage starts over.")
            }
            if (!s.getBoolean("has_release_key")) appendLine("This build has no release key: it cannot fetch releases.")
            appendLine("Releases held: " + if (builds.length() == 0) "none" else builds.join(", "))
            append("Device key: " + s.getString("device"))
        }
    }
}
