package com.pocagi.companion

import android.app.Activity
import android.app.AlertDialog
import android.os.Bundle
import android.widget.EditText
import android.widget.LinearLayout
import org.json.JSONArray
import org.json.JSONObject

/** Pairing, pending requests and grants: the owner decides here, on the phone. */
class ApprovalActivity : Activity() {
    private lateinit var pairing: LinearLayout
    private lateinit var lists: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val column = column()
        column.label("Pair a device. It gets the sandbox folder only, for 7 days.")
        column.button("Pair as operator (commands, each one approved)") { start("operator") }
        column.button("Pair as viewer (read files)") { start("viewer") }
        pairing = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        column.addView(pairing)
        lists = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        column.addView(lists)
    }

    override fun onResume() {
        super.onResume()
        attempt {
            Agent.open(this)
            refresh()
        }
    }

    private fun start(role: String) = attempt {
        val shown = Agent.call("pair_start", "role" to role) as JSONObject
        pairing.removeAllViews()
        pairing.label("Code: ${shown.getString("code")}\n${shown.getString("uri")}\nValid for 2 minutes.")
        val answer = EditText(this).apply { hint = "Paste the other device's answer" }
        pairing.addView(answer)
        pairing.button("Check answer") {
            attempt {
                val checked = Agent.call("pair_submit", "request" to answer.text.toString()) as JSONObject
                confirm(checked.getString("sas"), checked.getString("peer"))
            }
        }
    }

    private fun confirm(sas: String, peer: String) {
        AlertDialog.Builder(this)
            .setTitle("Does the other device show $sas?")
            .setMessage("Device key: $peer")
            .setPositiveButton("Yes, pair it") { _, _ ->
                attempt {
                    Agent.call("pair_confirm")
                    pairing.removeAllViews()
                    refresh()
                }
            }
            .setNegativeButton("No") { _, _ ->
                attempt {
                    Agent.call("pair_reject")
                    pairing.removeAllViews()
                }
            }
            .setCancelable(false)
            .show()
            .getButton(AlertDialog.BUTTON_POSITIVE).filterTouchesWhenObscured = true
    }

    private fun refresh() {
        lists.removeAllViews()
        lists.label("Waiting for approval:")
        val pending = Agent.call("pending") as JSONArray
        if (pending.length() == 0) lists.label("nothing")
        for (i in 0 until pending.length()) {
            val p = pending.getJSONObject(i)
            val who = if (p.getBoolean("local")) "this phone" else p.getString("peer")
            val where = if (p.getBoolean("shell")) "the shell" else "the file commands"
            lists.label("$who wants ${p.getString("tool")} in $where:\n${p.optString("command")}")
            lists.button("Deny") {
                attempt {
                    Agent.call("deny", "id" to p.getString("id"))
                    refresh()
                }
            }
            // Commands typed here are approved in the shell, which shows their output.
            if (!p.getBoolean("local")) {
                lists.button("Approve") {
                    // A command runs now, which takes as long as it takes.
                    Thread {
                        val error = runCatching { Agent.call("approve", "id" to p.getString("id")) }.exceptionOrNull()
                        runOnUiThread {
                            attempt {
                                refresh()
                                error?.let { throw it }
                            }
                        }
                    }.start()
                }
            }
        }
        lists.label("Paired devices:")
        val grants = Agent.call("grants") as JSONArray
        if (grants.length() == 0) lists.label("none")
        for (i in 0 until grants.length()) {
            val g = grants.getJSONObject(i)
            lists.label("${g.getString("role")}: ${g.getString("peer")}")
            lists.button("Revoke") {
                attempt {
                    Agent.call("revoke", "peer" to g.getString("peer"))
                    refresh()
                }
            }
        }
    }
}
