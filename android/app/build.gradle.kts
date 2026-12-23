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
    sourceSets["main"].java.srcDir("../shared/java")
    // The JVM test drives the real runner of :shell from the Rust side.
    sourceSets["test"].java.srcDir("../shell/src/main/java/com/pocagi/companion/shell/runner")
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

// The same library for this machine, so JVM tests cross the real JNI boundary.
val hostLibDir = layout.buildDirectory.dir("hostLib")
val buildHostNative by tasks.registering(Exec::class) {
    workingDir = rootProject.file("rust") // for the repo's pinned toolchain
    commandLine("cargo", "build", "--locked", "--lib", "--target-dir", hostLibDir.get().asFile.absolutePath)
}
tasks.withType<Test>().configureEach {
    // The library opens once per process.
    forkEvery = 1
    if (!project.hasProperty("skipNative")) {
        dependsOn(buildHostNative)
        systemProperty("java.library.path", hostLibDir.get().dir("debug").asFile.absolutePath)
        systemProperty("pocagi.hostLib", "true")
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
