package com.pocagi.companion

import android.app.Activity
import android.Manifest
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.widget.EditText
import android.widget.TextView
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * One command at a time, each shown and approved before it runs: in the "pocagi
 * Shell" app's `sh` when that is on, else the built-in file commands on this
 * app's sandbox folder.
 */
class ShellActivity : Activity() {
    private lateinit var output: TextView
    private val worker = Executors.newSingleThreadExecutor()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val column = column()
        val installed = ShellLink.installed(this)
        column.label(
            if (installed) {
                "Start the shell for sh and toybox. It runs as a separate app, with no network, in its own folder."
            } else {
                "\"pocagi Shell\" is not installed: only built-in file commands (type help)."
            },
        )
        if (installed) {
            column.button("Start shell") { attempt { shell(CompanionService.ACTION_SHELL_ON) } }
            column.button("Stop shell") { attempt { shell(CompanionService.ACTION_SHELL_OFF) } }
        }
        val input = EditText(this).apply {
            hint = "command"
            typeface = Typeface.MONOSPACE
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        column.addView(input)
        column.button("Run...") { attempt { ask(input.text.toString()) } }
        column.button("STOP everything") {
            attempt {
                try {
                    Agent.call("stop")
                } finally {
                    stopService(Intent(this, CompanionService::class.java))
                }
            }
        }
        output = column.label().apply { typeface = Typeface.MONOSPACE }
        attempt { Agent.open(this) }
    }

    /** The shell is held by the foreground service, so it needs its notification. */
    private fun shell(action: String) {
        val notifications = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (!notifications.areNotificationsEnabled()) {
            if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
            throw AgentException("Allow notifications first: the shell only runs while one shows.")
        }
        if (Agent.status().getBoolean("stopped")) throw AgentException("Stopped: press Resume first.")
        startForegroundService(Intent(this, CompanionService::class.java).setAction(action))
    }

    private fun ask(command: String) {
        val queued = Agent.call("run", "command" to command) as JSONObject
        val id = queued.getString("id")
        AlertDialog.Builder(this)
            .setTitle(if (queued.getBoolean("shell")) "Run in the shell?" else "Run this file command?")
            .setMessage("${queued.getString("command")}\n\nin ${queued.getString("cwd")}")
            .setPositiveButton("Run") { _, _ -> run(id) }
            .setNegativeButton("Deny") { _, _ -> attempt { Agent.call("deny", "id" to id) } }
            .setOnCancelListener { attempt { Agent.call("deny", "id" to id) } }
            .show()
            .getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true
    }

    private fun run(id: String) {
        output.text = "running..."
        worker.execute {
            val text = try {
                val r = Agent.call("approve", "id" to id) as JSONObject
                buildString {
                    append(r.getString("output"))
                    if (r.getBoolean("truncated")) append("\n[output cut]")
                    if (r.getBoolean("timed_out")) append("\n[timed out]")
                    append("\n[exit ${r.opt("exit_code")}]")
                }
            } catch (e: Exception) {
                e.message ?: e.toString()
            }
            runOnUiThread { output.text = text }
        }
    }

    override fun onDestroy() {
        worker.shutdown()
        super.onDestroy()
    }
}
