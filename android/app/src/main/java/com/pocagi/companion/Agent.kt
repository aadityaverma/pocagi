package com.pocagi.companion

import android.content.Context
import org.json.JSONObject

/** The Rust library (android/rust). Only this app's own screens may call it. */
object NativeBridge {
    init {
        System.loadLibrary("pocagi_android")
    }

    external fun nativeOpen(filesDir: String, releaseKey: String): String
    external fun nativeCall(request: String): String
}

class AgentException(message: String) : Exception(message)

/** `pocagi_agent::mobile` as Kotlin calls. */
object Agent {
    fun open(context: Context) {
        val error = NativeBridge.nativeOpen(context.filesDir.absolutePath, BuildConfig.RELEASE_KEY)
        if (error.isNotEmpty()) throw AgentException(error)
    }

    /** The reply's `data`: a JSONObject, JSONArray, Boolean or JSONObject.NULL. */
    fun call(op: String, vararg args: Pair<String, Any?>): Any {
        val request = JSONObject().put("op", op)
        for ((k, v) in args) request.put(k, v ?: JSONObject.NULL)
        val reply = JSONObject(NativeBridge.nativeCall(request.toString()))
        if (!reply.getBoolean("ok")) throw AgentException(reply.getString("error"))
        return reply.get("data")
    }

    fun status(): JSONObject = call("status") as JSONObject
}
