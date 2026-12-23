package com.pocagi.companion.shell.runner

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.util.concurrent.TimeUnit

data class ShellResult(val exitCode: Int?, val timedOut: Boolean, val truncated: Boolean, val output: String) {
    fun encode(): String = "${exitCode ?: "-"} ${if (timedOut) 1 else 0} ${if (truncated) 1 else 0}\n$output"
}

/**
 * One `sh -c` at a time, stdin closed, stdout and stderr together, in its own
 * process group. Free of Android classes so it is tested on the JVM.
 *
 * [killGroup] signals a whole process group. [sweep] ends whatever else is
 * left (a command that left its group); on a phone that is every other process
 * of the shell app's user.
 */
class ShellRunner(
    private val home: File,
    private val sh: String,
    private val setsid: String,
    private val killGroup: (Int) -> Unit,
    private val sweep: () -> Unit,
) {
    private class Current(val process: Process) {
        /** The process group, which the wrapper says before anything else. */
        var group: Int? = null
        var killed = false
    }

    private val lock = Any()
    private var current: Current? = null

    fun run(command: String, timeoutMs: Long, maxOutput: Int): ShellResult {
        val run = synchronized(lock) {
            check(current == null) { "a command is already running" }
            Current(start(command)).also {
                // Read here, so that no kill or clean-up can come before it is known.
                it.group = firstLine(it.process.inputStream).toIntOrNull()
                current = it
            }
        }
        val output = ByteArrayOutputStream()
        var truncated = false
        val reader = Thread {
            try {
                val stream = run.process.inputStream
                val chunk = ByteArray(8192)
                while (true) {
                    val n = stream.read(chunk)
                    if (n < 0) break
                    val room = maxOutput - output.size()
                    synchronized(output) { output.write(chunk, 0, minOf(n, room)) }
                    if (n > room) {
                        truncated = true
                        synchronized(lock) { kill(run) }
                        break
                    }
                }
            } catch (_: java.io.IOException) {
                // The stream closes under a killed command.
            }
        }
        reader.isDaemon = true
        reader.start()
        var timedOut = false
        try {
            if (!run.process.waitFor(timeoutMs, TimeUnit.MILLISECONDS)) {
                timedOut = true
                synchronized(lock) { kill(run) }
                run.process.waitFor(KILL_WAIT_MS, TimeUnit.MILLISECONDS)
            }
        } finally {
            // Background processes outlive the command and hold the pipe open.
            synchronized(lock) { run.group?.let(killGroup) }
            sweep()
            reader.join(KILL_WAIT_MS)
            synchronized(lock) { current = null }
        }
        val killed = synchronized(lock) { run.killed }
        val exit = if (killed || run.process.isAlive) null else run.process.exitValue()
        val text = synchronized(output) { String(output.toByteArray(), Charsets.UTF_8) }
        return ShellResult(exit, timedOut, truncated, text)
    }

    /** The kill switch. */
    fun killAll() {
        synchronized(lock) { current?.let(::kill) }
        sweep()
    }

    private fun kill(run: Current) {
        run.killed = true
        run.group?.let(killGroup)
        run.process.destroy()
    }

    private fun start(command: String): Process {
        val tmp = File(home, "tmp").apply { mkdirs() }
        // Print the pid, then become `setsid sh -c command`, which keeps it: the
        // number is the process group, and no command output comes before it.
        val wrapper = "echo \$\$; exec \"\$0\" \"\$1\" -c \"\$2\""
        val builder = ProcessBuilder(sh, "-c", wrapper, setsid, sh, command)
        builder.directory(home)
        builder.redirectErrorStream(true)
        builder.environment()["HOME"] = home.path
        builder.environment()["TMPDIR"] = tmp.path
        return builder.start().also { it.outputStream.close() }
    }

    private fun firstLine(stream: InputStream): String {
        val line = StringBuilder()
        while (line.length < 16) {
            val b = stream.read()
            if (b < 0 || b == '\n'.code) break
            line.append(b.toChar())
        }
        return line.toString()
    }

    private companion object {
        const val KILL_WAIT_MS = 2000L
    }
}
