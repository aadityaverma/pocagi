package com.pocagi.companion

/** A shell the Rust library can send an approved command to. It calls these by name. */
interface CommandShell {
    fun connected(): Boolean

    /** `ShellResult.encode()`, or `!` and why it failed. Blocks until the command ends. */
    fun run(command: String, timeoutMs: Long, maxOutput: Int): String

    /** `false` if the shell did not confirm. */
    fun killAll(): Boolean
}
