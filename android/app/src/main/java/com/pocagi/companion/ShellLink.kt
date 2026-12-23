package com.pocagi.companion

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import com.pocagi.companion.shellipc.Protocol
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The binding to the "pocagi Shell" app. [CompanionService] owns it. */
object ShellLink : CommandShell, ServiceConnection {
    private class Waiting {
        val done = CountDownLatch(1)
        var reply: String? = null

        fun finish(text: String?) {
            reply = text
            done.countDown()
        }
    }

    private const val SLACK_MS = 5000L
    private const val KILL_MS = 2000L
    private const val GONE = "!the shell app stopped"

    @Volatile
    private var remote: Messenger? = null

    @Volatile
    private var running: Waiting? = null

    @Volatile
    private var killing: Waiting? = null

    private var bound = false

    // Replies arrive off the main thread, which may be the one waiting.
    private val replies by lazy {
        val thread = HandlerThread("shell-replies").apply { start() }
        Messenger(
            Handler(thread.looper) { message ->
                when (message.what) {
                    Protocol.RESULT -> running?.finish(message.data.getString(Protocol.REPLY))
                    Protocol.KILLED -> killing?.finish("")
                }
                true
            },
        )
    }

    /** Installed, and signed as this app is. */
    fun installed(context: Context): Boolean =
        context.packageManager.checkSignatures(context.packageName, Protocol.SHELL_PACKAGE) ==
            PackageManager.SIGNATURE_MATCH

    fun bind(context: Context) {
        if (bound || !installed(context)) return
        val intent = Intent().setComponent(ComponentName(Protocol.SHELL_PACKAGE, Protocol.SHELL_SERVICE))
        bound = context.applicationContext.bindService(intent, this, Context.BIND_AUTO_CREATE)
    }

    /** Kills what runs, then lets go; the shell process ends itself. */
    fun unbind(context: Context) {
        if (!bound) return
        killAll()
        context.applicationContext.unbindService(this)
        bound = false
        remote = null
    }

    override fun onServiceConnected(name: ComponentName, service: IBinder) {
        remote = Messenger(service)
    }

    override fun onServiceDisconnected(name: ComponentName) {
        remote = null
        running?.finish(GONE)
        // The process is gone, and its children with it.
        killing?.finish("")
    }

    override fun connected(): Boolean = remote != null

    private fun send(what: Int, data: Bundle): Boolean {
        val message = Message.obtain(null, what)
        message.data = data
        message.replyTo = replies
        return try {
            remote?.send(message) != null
        } catch (_: RemoteException) {
            false
        }
    }

    override fun run(command: String, timeoutMs: Long, maxOutput: Int): String {
        val waiting = Waiting()
        running = waiting
        val data = Bundle().apply {
            putString(Protocol.COMMAND, command)
            putLong(Protocol.TIMEOUT_MS, timeoutMs)
            putInt(Protocol.MAX_OUTPUT, maxOutput)
        }
        try {
            if (!send(Protocol.RUN, data)) return GONE
            if (!waiting.done.await(timeoutMs + SLACK_MS, TimeUnit.MILLISECONDS)) {
                killAll()
                return "!the shell did not answer in time"
            }
            return waiting.reply ?: GONE
        } finally {
            running = null
        }
    }

    @Synchronized
    override fun killAll(): Boolean {
        if (remote == null) return true
        val waiting = Waiting()
        killing = waiting
        val confirmed = send(Protocol.KILL_ALL, Bundle()) && waiting.done.await(KILL_MS, TimeUnit.MILLISECONDS)
        killing = null
        // Release a waiting run even if the shell says nothing.
        running?.finish("!killed")
        return confirmed
    }
}
