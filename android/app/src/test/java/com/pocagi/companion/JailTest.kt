package com.pocagi.companion

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.crypto.spec.SecretKeySpec

/**
 * Through [NativeBridge] into the Rust library built for this machine, with
 * [KeyGuard] on software keys. Android's `org.json` is a stub here, so replies
 * are matched as text. The library opens once per process: one test uses it.
 */
class JailTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val guard = KeyGuard(SecretKeySpec(ByteArray(32) { 1 }, "HmacSHA256"), SecretKeySpec(ByteArray(32) { 2 }, "AES"))

    /** The shell app is not installed: the built-ins answer. */
    private object NoShell : CommandShell {
        override fun connected() = false
        override fun run(command: String, timeoutMs: Long, maxOutput: Int) = "!no shell"
        override fun killAll() = true
    }

    private fun call(json: String) = NativeBridge.nativeCall(json)

    /** Queue and approve one command; the reply of the approval. */
    private fun run(command: String): String {
        val queued = call("""{"op":"run","command":"$command"}""")
        val id = Regex("\"id\":\"([^\"]+)\"").find(queued)?.groupValues?.get(1) ?: return queued
        return call("""{"op":"approve","id":"$id"}""")
    }

    @Test
    fun keyGuardSealsAndUnseals() {
        val plain = ByteArray(32) { it.toByte() }
        val blob = guard.seal(plain)
        assertNotEquals(plain.toList(), blob.copyOfRange(12, 44).toList())
        assertArrayEquals(plain, guard.unseal(blob))
        blob[blob.size - 1] = (blob[blob.size - 1] + 1).toByte()
        assertTrue(runCatching { guard.unseal(blob) }.isFailure)
    }

    @Test
    fun commandsStayInTheSandboxAndATamperedStateRefusesAll() {
        assumeTrue("needs the host library", System.getProperty("pocagi.hostLib") != null)
        val files = folder.newFolder("files")
        assertEquals("", NativeBridge.nativeOpen(files.absolutePath, "", guard, NoShell))
        val agent = File(files, "agent").canonicalFile
        val link = File(files, "sandbox/link").toPath()
        java.nio.file.Files.createSymbolicLink(link, agent.toPath())
        val before = File(agent, "state.json").readText()
        for (name in listOf("state.json", "audit.jsonl", "identity.key")) {
            for (path in listOf("../agent/$name", "${agent.path}/$name", "link/$name")) {
                for (verb in listOf("cat", "write", "rm")) {
                    val reply = run("$verb $path")
                    assertFalse("$verb $path: $reply", reply.contains("\"exit_code\":0"))
                }
            }
        }
        assertEquals(before, File(agent, "state.json").readText())
        assertTrue(run("write note hello").contains("\"exit_code\":0"))
        assertTrue(run("cat note").contains("\"output\":\"hello\""))

        File(agent, "state.json").writeText(before.replace("false", "true "))
        assertTrue(run("cat note").contains("refusing everything"))
        assertTrue(call("""{"op":"status"}""").contains("\"tampered\":\"state file was changed\""))
    }
}
