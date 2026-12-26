import java.io.File
import java.util.Properties
import org.gradle.api.GradleException

plugins {
    id("com.android.application")
}

data class SigningInputs(
    val storeFile: File,
    val storePassword: String,
    val keyAlias: String,
    val keyPassword: String,
)

fun loadSigningInputs(label: String, configuredPath: String?): SigningInputs? {
    if (configuredPath.isNullOrBlank()) return null
    val propertiesFile = file(configuredPath).canonicalFile
    if (!propertiesFile.isFile) {
        throw GradleException("$label signing properties file does not exist.")
    }
    val properties = Properties().apply {
        propertiesFile.inputStream().use(::load)
    }
    fun required(name: String): String = properties.getProperty(name)?.trim()?.takeIf(String::isNotEmpty)
        ?: throw GradleException("$label signing properties is missing $name.")
    val configuredStore = File(required("storeFile"))
    val storeFile = (if (configuredStore.isAbsolute) configuredStore else File(propertiesFile.parentFile, configuredStore.path)).canonicalFile
    if (!storeFile.isFile) {
        throw GradleException("$label keystore does not exist beside or at the configured storeFile path.")
    }
    return SigningInputs(storeFile, required("storePassword"), required("keyAlias"), required("keyPassword"))
}

val candidateSigningInputs = loadSigningInputs(
    "Candidate",
    providers.gradleProperty("candidateSigningPropertiesPath").orNull,
)
val productionSigningInputs = loadSigningInputs(
    "Production",
    providers.gradleProperty("productionSigningPropertiesPath").orNull,
)
productionSigningInputs?.let { inputs ->
    if (inputs.storeFile.name != "home-energy-production.p12") {
        throw GradleException("Production signing must use the fixed home-energy-production.p12 keystore filename.")
    }
    if (inputs.keyAlias != "home-energy-production") {
        throw GradleException("Production signing must use the fixed home-energy-production key alias.")
    }
}
val productionPreflight = providers.gradleProperty("productionUpgradePreflight").orNull
if (productionPreflight != null && productionPreflight != "true") {
    throw GradleException("productionUpgradePreflight accepts only the literal value true.")
}
if (providers.gradleProperty("productionVersionName").isPresent || providers.gradleProperty("productionVersionCode").isPresent) {
    throw GradleException("Production version metadata is fixed by this build; use productionUpgradePreflight=true only for the documented 0.9.0 preflight.")
}
val isProductionPreflight = productionPreflight == "true"
val productionVersionName = if (isProductionPreflight) "0.9.0" else "1.0.0"
val productionVersionCode = if (isProductionPreflight) 900_000 else 1_000_000

android {
    namespace = "com.rnarket.homeenergy"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.rnarket.homeenergy"
        minSdk = 23
        targetSdk = 36
    }

    signingConfigs {
        create("candidate") {
            candidateSigningInputs?.let { inputs ->
                storeFile = inputs.storeFile
                storePassword = inputs.storePassword
                keyAlias = inputs.keyAlias
                keyPassword = inputs.keyPassword
            }
        }
        create("production") {
            productionSigningInputs?.let { inputs ->
                storeFile = inputs.storeFile
                storePassword = inputs.storePassword
                keyAlias = inputs.keyAlias
                keyPassword = inputs.keyPassword
            }
        }
    }

    flavorDimensions += "distribution"
    productFlavors {
        create("candidate") {
            dimension = "distribution"
            versionCode = 2
            versionName = "0.1.0-rc.2"
            signingConfig = signingConfigs.getByName("candidate")
        }
        create("production") {
            dimension = "distribution"
            versionCode = productionVersionCode
            versionName = productionVersionName
            signingConfig = signingConfigs.getByName("production")
        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
        }
    }
}

val verifyCandidateSigningInputs = tasks.register("verifyCandidateSigningInputs") {
    doLast {
        if (candidateSigningInputs == null) {
            throw GradleException("Candidate signing requires -PcandidateSigningPropertiesPath=<existing external properties file>.")
        }
    }
}

val verifyProductionSigningInputs = tasks.register("verifyProductionSigningInputs") {
    doLast {
        if (productionSigningInputs == null) {
            throw GradleException("Production signing requires -PproductionSigningPropertiesPath=<existing external properties file>; release builds fail closed and never use candidate or debug signing.")
        }
    }
}

tasks.configureEach {
    when (name) {
        "preCandidateReleaseBuild", "packageCandidateRelease", "assembleCandidateRelease" -> dependsOn(verifyCandidateSigningInputs)
        "preProductionReleaseBuild", "packageProductionRelease", "assembleProductionRelease" -> dependsOn(verifyProductionSigningInputs)
    }
}

tasks.register("printReleaseMetadata") {
    doLast {
        println("candidate.applicationId=com.rnarket.homeenergy")
        println("candidate.versionName=0.1.0-rc.2")
        println("candidate.versionCode=2")
        println("candidate.signingConfig=candidate")
        println("production.applicationId=com.rnarket.homeenergy")
        println("production.versionName=$productionVersionName")
        println("production.versionCode=$productionVersionCode")
        println("production.signingConfig=production")
        println("production.canonicalOrigin=https://home.rnarket.com/")
    }
}
