package com.pocagi.companion

/** The Rust library (android/rust). Only this app's own screens may call it. */
object NativeBridge {
    init {
        System.loadLibrary("pocagi_android")
    }

    external fun nativeOpen(filesDir: String, releaseKey: String, guard: KeyGuard, shell: CommandShell): String
    external fun nativeCall(request: String): String
}
