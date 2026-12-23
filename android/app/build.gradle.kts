plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val releaseKey = (project.findProperty("pocagi.releaseKey") as String? ?: "").trim()
require(releaseKey.isEmpty() || Regex("[0-9a-f]{64}").matches(releaseKey)) {
    "pocagi.releaseKey must be 64 lowercase hex characters or empty"
}
val jniLibsDir = layout.buildDirectory.dir("jniLibs")

android {
    namespace = "com.pocagi.companion"
    compileSdk = 35
    ndkVersion = "26.1.10909125"

    defaultConfig {
        applicationId = "com.pocagi.companion"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
        buildConfigField("String", "RELEASE_KEY", "\"$releaseKey\"")
        ndk { abiFilters += listOf("arm64-v8a", "x86_64") }
    }
    buildFeatures { buildConfig = true }
    // Release signing is left out on purpose: see README.md.
    buildTypes { release { isMinifyEnabled = false } }
    sourceSets["main"].jniLibs.srcDir(jniLibsDir)
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

// The Rust library. -PskipNative runs the JVM tests without an NDK.
val buildNative by tasks.registering(Exec::class) {
    environment("ANDROID_HOME", android.sdkDirectory.absolutePath)
    environment("NDK_VERSION", android.ndkVersion)
    commandLine("bash", rootProject.file("build-native.sh").absolutePath, jniLibsDir.get().asFile.absolutePath)
}
if (!project.hasProperty("skipNative")) {
    tasks.named("preBuild") { dependsOn(buildNative) }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
