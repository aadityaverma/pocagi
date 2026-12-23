package com.pocagi.companion.shell

import com.pocagi.companion.shell.runner.ShellRunner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import kotlin.concurrent.thread

/**
 * With this machine's sh. The sweep of a whole user is the phone's part and
 * must never run here: only process groups this test started are killed.
 */
class ShellRunnerTest {
    @get:Rule
    val folder = TemporaryFolder()

    private var sweeps = 0

    private fun runner(home: File = folder.root) = ShellRunner(
        home,
        "/bin/sh",
        "/usr/bin/setsid",
        killGroup = { group ->
            check(group > 1)
            ProcessBuilder("/bin/kill", "-9", "--", "-$group").start().waitFor()
        },
        sweep = { sweeps++ },
    )

    private fun alive(pid: String) = File("/proc/$pid/stat").let { it.exists() && !it.readText().contains(") Z ") }

    private fun until(what: String, check: () -> Boolean) {
        val end = System.currentTimeMillis() + 5000
        while (!check()) {
            check(System.currentTimeMillis() < end) { what }
            Thread.sleep(10)
        }
    }

    @Test
    fun aRealShellInItsOwnFolder() {
        val r = runner().run("pwd; echo \$HOME | wc -l; echo err >&2; exit 3", 5000, 1000)
        assertEquals(3, r.exitCode)
        assertEquals("${folder.root.canonicalPath}\n1\nerr\n", r.output)
        assertEquals("3 0 0\n${r.output}", r.encode())
        assertTrue(sweeps > 0)
    }

    @Test
    fun stdinIsClosed() {
        assertEquals("done\n", runner().run("cat; echo done", 5000, 100).output)
    }

    @Test
    fun theOutputCapEndsAnEndlessCommand() {
        val r = runner().run("while :; do echo yes; done", 20000, 4096)
        assertTrue(r.truncated)
        assertEquals(4096, r.output.length)
        assertNull(r.exitCode)
    }

    @Test
    fun theTimeoutKillsTheWholeGroup() {
        val r = runner().run("sleep 30 & echo \$!; wait", 500, 100)
        assertTrue(r.timedOut)
        assertNull(r.exitCode)
        val child = r.output.trim()
        until("child $child survived") { !alive(child) }
    }

    @Test
    fun aBackgroundProcessDoesNotOutliveItsCommand() {
        val r = runner().run("sleep 30 & echo \$!", 5000, 100)
        assertEquals(0, r.exitCode)
        until("child survived") { !alive(r.output.trim()) }
    }

    @Test
    fun killAllStopsARunningCommand() {
        val runner = runner()
        val pidFile = File(folder.root, "pid")
        var result: com.pocagi.companion.shell.runner.ShellResult? = null
        val running = thread { result = runner.run("sleep 30 & echo \$! > pid; wait", 60000, 100) }
        until("did not start") { pidFile.exists() && pidFile.readText().endsWith("\n") }
        assertTrue(runCatching { runner.run("true", 100, 10) }.isFailure)
        runner.killAll()
        running.join(5000)
        assertNull(result!!.exitCode)
        until("child survived") { !alive(pidFile.readText().trim()) }
    }
}
