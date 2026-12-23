plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Sign with the same certificate as :app, or the companion cannot bind.
android {
    namespace = "com.pocagi.companion.shell"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.pocagi.companion.shell"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }
    buildTypes { release { isMinifyEnabled = false } }
    sourceSets["main"].java.srcDir("../shared/java")
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    testImplementation("junit:junit:4.13.2")
}
