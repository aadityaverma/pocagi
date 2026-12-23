package com.pocagi.companion

import com.pocagi.companion.shell.runner.ShellRunner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.spec.SecretKeySpec
import kotlin.concurrent.thread

/**
 * Approval in Rust, through JNI, to the shell app's real runner on this
 * machine's sh. Only the Android binder between the two apps is left out.
 */
class ShellPathTest {
    @get:Rule
    val folder = TemporaryFolder()

    private class HostShell(home: File) : CommandShell {
        var sent = 0
        private val runner = ShellRunner(
            home,
            "/bin/sh",
            "/usr/bin/setsid",
            killGroup = { ProcessBuilder("/bin/kill", "-9", "--", "-$it").start().waitFor() },
            sweep = {},
        )

        override fun connected() = true

        override fun run(command: String, timeoutMs: Long, maxOutput: Int): String {
            sent++
            return runner.run(command, timeoutMs, maxOutput).encode()
        }

        override fun killAll(): Boolean {
            runner.killAll()
            return true
        }
    }

    private fun call(json: String) = NativeBridge.nativeCall(json)

    private fun queue(command: String): String {
        val queued = call("""{"op":"run","command":"$command"}""")
        assertTrue(queued, queued.contains("\"shell\":true"))
        return Regex("\"id\":\"([^\"]+)\"").find(queued)!!.groupValues[1]
    }

    private fun approve(id: String) = call("""{"op":"approve","id":"$id"}""")

    @Test
    fun approvedCommandsReachTheShellAreRecordedAndStop() {
        assumeTrue("needs the host library", System.getProperty("pocagi.hostLib") != null)
        val home = folder.newFolder("shell")
        val shell = HostShell(home)
        val key = { n: Byte, algorithm: String -> SecretKeySpec(ByteArray(32) { n }, algorithm) }
        val guard = KeyGuard(key(1, "HmacSHA256"), key(2, "AES"))
        assertEquals("", NativeBridge.nativeOpen(folder.newFolder("files").absolutePath, "", guard, shell))

        val id = queue("echo abc | tr a-z A-Z")
        assertEquals("nothing runs before approval", 0, shell.sent)
        assertTrue(approve(id).contains("\"output\":\"ABC\\n\""))

        // More than the cap, which Rust passed on.
        assertTrue(approve(queue("head -c 100000 /dev/zero")).contains("\"truncated\":true"))

        val started = File(home, "started")
        val slow = queue("touch started; sleep 60")
        var reply = ""
        val running = thread { reply = approve(slow) }
        val end = System.currentTimeMillis() + 10_000
        while (!started.exists() && System.currentTimeMillis() < end) Thread.sleep(10)
        call("""{"op":"stop"}""")
        running.join(10_000)
        assertTrue(reply, reply.contains("\"exit_code\":null"))
        assertTrue(call("""{"op":"run","command":"id"}""").contains("\"ok\":false"))
        assertEquals(3, shell.sent)

        val log = call("""{"op":"audit","limit":50}""")
        assertEquals(3, Regex("\"tool\":\"shell.done\"").findAll(log).count())
        assertTrue(log, log.contains("65536 bytes out: head -c"))
    }
}
