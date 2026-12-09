import java.util.Properties

plugins {
    id("com.android.application")
}

// This fork's per-build settings (scripts/make-sync-config.mjs) and release
// signing key (android/keystore/, backed up by you). Neither is committed.
fun props(file: String) = Properties().apply {
    val f = rootProject.file(file)
    if (f.isFile) f.inputStream().use { load(it) }
}
val syncProps = props("sync.properties")
val keystoreProps = props("keystore/keystore.properties")
// -PlhSyncTest=true makes the debug build a side-by-side test copy
// ("LH Sync Test", com.learnharness.android.synctest) that syncs through a
// relay running on the Mac (`wrangler dev`, reached with `adb reverse
// tcp:8787 tcp:8787`) using the relay's test-only sign-in. Never shipped.
val syncTest = (project.findProperty("lhSyncTest") as String?) == "true"
val devRelaySecret = rootProject.file("../sync/relay/.dev.vars").takeIf { it.isFile }
    ?.readLines()?.firstOrNull { it.startsWith("DEV_AUTH_SECRET=") }?.substringAfter("=")?.trim() ?: ""

android {
    namespace = "com.learnharness.android"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.learnharness.android"
        minSdk = 29
        targetSdk = 36
        // -PlhVersionCode / -PlhVersionName build a newer test update.
        versionCode = (project.findProperty("lhVersionCode") as String?)?.toInt() ?: 1
        versionName = (project.findProperty("lhVersionName") as String?) ?: "0.7.0-android.1"
        ndk { abiFilters += "arm64-v8a" }
        // Auto-update feed (latest-android.yml + APK), like the Mac's GitHub
        // Releases feed; -PlhUpdateFeed=<url> overrides it (LH_UPDATE_FEED).
        val feed = (project.findProperty("lhUpdateFeed") as String?)
            ?: syncProps.getProperty("updateFeed")
            ?: "https://github.com/amosblomqvist/learnharness/releases/latest/download"
        buildConfigField("String", "UPDATE_FEED", "\"$feed\"")
        // Sync between your devices (sync/DESIGN.md); empty = a build without sync.
        buildConfigField("String", "SYNC_RELAY_URL", "\"${syncProps.getProperty("relayUrl") ?: ""}\"")
        buildConfigField("String", "SYNC_GOOGLE_CLIENT_ID", "\"${syncProps.getProperty("googleClientId") ?: ""}\"")
        buildConfigField("String", "SYNC_GOOGLE_CLIENT_SECRET", "\"${syncProps.getProperty("googleClientSecret") ?: ""}\"")
        buildConfigField("String", "SYNC_DEV_SECRET", "\"\"")
        manifestPlaceholders["appLabel"] = "LearnHarness"
    }

    buildFeatures { buildConfig = true }

    signingConfigs {
        if (keystoreProps.getProperty("storeFile") != null) {
            create("release") {
                storeFile = rootProject.file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            if (syncTest) {
                applicationIdSuffix = ".synctest"
                manifestPlaceholders["appLabel"] = "LH Sync Test"
                buildConfigField("String", "SYNC_RELAY_URL", "\"http://127.0.0.1:8787\"")
                buildConfigField("String", "SYNC_DEV_SECRET", "\"$devRelaySecret\"")
            }
        }
        release {
            isMinifyEnabled = false
            // Your release key when android/keystore/ exists; -PlhDebugSigning=true
            // keeps the old development key for one migration build.
            val useDebug = (project.findProperty("lhDebugSigning") as String?) == "true"
            signingConfig = signingConfigs.findByName("release")?.takeUnless { useDebug } ?: signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        // libnode.so is an executable: it must be extracted to nativeLibraryDir
        // (the only app location Android lets us exec from).
        jniLibs { useLegacyPackaging = true }
    }

    androidResources {
        // The server payload is already a zip; store it as-is.
        noCompress += listOf("zip")
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-ktx:1.13.0")
    implementation("androidx.webkit:webkit:1.18.0")
}
