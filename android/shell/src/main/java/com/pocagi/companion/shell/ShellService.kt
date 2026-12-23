package com.pocagi.companion.shell

import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.Process
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import com.pocagi.companion.shell.runner.ShellRunner
import com.pocagi.companion.shellipc.Protocol
import java.io.File
import java.util.concurrent.Executors

/**
 * Bound by the companion only, while its foreground service is up. Approvals,
 * grants, the record and the kill switch are all the companion's: this runs
 * what it is sent. Commands run as this same user, so nothing here is secret
 * from them.
 */
class ShellService : Service() {
    private val worker = Executors.newSingleThreadExecutor()
    private lateinit var runner: ShellRunner

    // The main thread stays free while a command runs, so a kill gets through.
    private val messenger = Messenger(
        Handler(Looper.getMainLooper()) { message ->
            if (isCompanion(message.sendingUid)) handle(message) else Log.w(TAG, "refused uid ${message.sendingUid}")
            true
        },
    )

    override fun onCreate() {
        super.onCreate()
        runner = ShellRunner(filesDir, "/system/bin/sh", "/system/bin/setsid", { signal(-it) }, ::sweep)
    }

    override fun onBind(intent: Intent?): IBinder = messenger.binder

    /** The companion let go, or died: nothing outlives that. */
    override fun onUnbind(intent: Intent?): Boolean {
        runner.killAll()
        Process.killProcess(Process.myPid())
        return false
    }

    private fun isCompanion(uid: Int): Boolean =
        packageManager.getPackagesForUid(uid)?.contains(Protocol.COMPANION_PACKAGE) == true &&
            packageManager.checkSignatures(Process.myUid(), uid) == PackageManager.SIGNATURE_MATCH

    private fun handle(message: Message) {
        val replyTo = message.replyTo ?: return
        fun reply(what: Int, text: String?) {
            val answer = Message.obtain(null, what)
            answer.data = Bundle().apply { putString(Protocol.REPLY, text) }
            try {
                replyTo.send(answer)
            } catch (e: android.os.RemoteException) {
                Log.w(TAG, "the companion is gone", e)
            }
        }
        when (message.what) {
            Protocol.RUN -> {
                val command = message.data.getString(Protocol.COMMAND) ?: return
                val timeout = message.data.getLong(Protocol.TIMEOUT_MS)
                val max = message.data.getInt(Protocol.MAX_OUTPUT)
                worker.execute {
                    val text = try {
                        runner.run(command, timeout, max).encode()
                    } catch (e: Exception) {
                        "!${e.message}"
                    }
                    reply(Protocol.RESULT, text)
                }
            }
            Protocol.KILL_ALL -> {
                runner.killAll()
                reply(Protocol.KILLED, null)
            }
        }
    }

    /** Every other process of this app's user, until none is found. */
    private fun sweep() {
        repeat(SWEEPS) {
            val others = File("/proc").list().orEmpty().mapNotNull { it.toIntOrNull() }.filter { pid ->
                pid != Process.myPid() && try {
                    Os.stat("/proc/$pid").st_uid == Process.myUid()
                } catch (_: ErrnoException) {
                    false
                }
            }
            if (others.isEmpty()) return
            others.forEach(::signal)
        }
    }

    private fun signal(pid: Int) {
        // 0, 1 and -1 would reach far more than a command.
        if (pid in -1..1) return
        try {
            Os.kill(pid, OsConstants.SIGKILL)
        } catch (_: ErrnoException) {
            // Already gone.
        }
    }

    private companion object {
        const val TAG = "pocagi-shell"
        const val SWEEPS = 5
    }
}
