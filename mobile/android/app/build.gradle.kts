plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.pocketcc.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.pocketcc.mobile"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.1.0"
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
}

dependencies {
    // addDocumentStartJavaScript（document_start 注入）
    implementation("androidx.webkit:webkit:1.12.1")
    // ContextCompat.startForegroundService
    implementation("androidx.core:core-ktx:1.13.1")
}
