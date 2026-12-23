package com.pocagi.companion.shellipc

/** What the companion and the shell app say to each other, over a Messenger. */
object Protocol {
    const val COMPANION_PACKAGE = "com.pocagi.companion"
    const val SHELL_PACKAGE = "com.pocagi.companion.shell"
    const val SHELL_SERVICE = "com.pocagi.companion.shell.ShellService"

    /** Data: [COMMAND], [TIMEOUT_MS], [MAX_OUTPUT]. Answered with [RESULT]. */
    const val RUN = 1

    /** Kill every process of the shell. Answered with [KILLED]. */
    const val KILL_ALL = 2

    const val RESULT = 3
    const val KILLED = 4

    const val COMMAND = "command"
    const val TIMEOUT_MS = "timeout_ms"
    const val MAX_OUTPUT = "max_output"

    /** The wire form `pocagi_agent::mobile::parse_result` reads. */
    const val REPLY = "reply"
}
