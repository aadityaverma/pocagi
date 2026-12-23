package com.pocagi.companion

import android.app.Activity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast

/** Plain framework views: the app has no UI dependencies. */
fun Activity.column(): LinearLayout {
    val pad = (16 * resources.displayMetrics.density).toInt()
    val column = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(pad, pad, pad, pad)
    }
    setContentView(
        ScrollView(this).apply {
            fitsSystemWindows = true
            addView(column)
        },
    )
    return column
}

fun LinearLayout.label(text: String = ""): TextView =
    TextView(context).also {
        it.text = text
        it.setTextIsSelectable(true)
        addView(it)
    }

fun LinearLayout.button(text: String, onClick: () -> Unit): Button =
    Button(context).also {
        it.text = text
        // Ignore taps while another app draws over this one.
        it.filterTouchesWhenObscured = true
        it.setOnClickListener { onClick() }
        addView(it)
    }

/** Run `action`, showing the agent's refusal if there is one. */
fun Activity.attempt(action: () -> Unit) {
    try {
        action()
    } catch (e: Exception) {
        Toast.makeText(this, e.message ?: e.toString(), Toast.LENGTH_LONG).show()
    }
}
