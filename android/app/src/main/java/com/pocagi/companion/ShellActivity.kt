package com.pocagi.companion

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Typeface
import android.os.Bundle
import android.text.InputType
import android.widget.EditText
import android.widget.TextView
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * One file command at a time on the app's sandbox folder. There is no shell and
 * no program is run. Each command is shown and approved before it runs.
 */
class ShellActivity : Activity() {
    private lateinit var output: TextView
    private val worker = Executors.newSingleThreadExecutor()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val column = column()
        column.label("File commands on the sandbox folder. Not a shell. Type help for the list.")
        val input = EditText(this).apply {
            hint = "command"
            typeface = Typeface.MONOSPACE
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        column.addView(input)
        column.button("Run...") { attempt { ask(input.text.toString()) } }
        column.button("STOP everything") {
            attempt {
                Agent.call("stop")
                stopService(Intent(this, CompanionService::class.java))
            }
        }
        output = column.label().apply { typeface = Typeface.MONOSPACE }
        attempt { Agent.open(this) }
    }

    private fun ask(command: String) {
        val queued = Agent.call("run", "command" to command) as JSONObject
        val id = queued.getString("id")
        AlertDialog.Builder(this)
            .setTitle("Run this command?")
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
