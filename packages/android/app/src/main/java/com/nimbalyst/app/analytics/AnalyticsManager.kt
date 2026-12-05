package com.nimbalyst.app.analytics

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.util.UUID

/** Stores the local analytics preference and pairing identity. Android has no active analytics transport. */
object AnalyticsManager {
    private const val PREFS_NAME = "nimbalyst_analytics"
    private const val KEY_ANALYTICS_ID = "analytics_id"
    private const val KEY_ANALYTICS_ENABLED = "analytics_enabled"

    private var initialized = false
    private lateinit var preferences: SharedPreferences

    var isEnabled: Boolean = true
        private set

    /**
     * Load the local analytics identity and preference.
     * Called from NimbalystApplication.onCreate().
     */
    fun initialize(context: Context) {
        if (initialized) return

        val appContext = context.applicationContext

        // Use EncryptedSharedPreferences for analytics ID (matches iOS Keychain)
        val masterKey = MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        preferences = EncryptedSharedPreferences.create(
            appContext,
            PREFS_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )

        // Load or generate distinct ID
        var distinctId = preferences.getString(KEY_ANALYTICS_ID, null)
        if (distinctId.isNullOrBlank()) {
            distinctId = "nimbalyst_mobile_${UUID.randomUUID().toString().lowercase()}"
            preferences.edit().putString(KEY_ANALYTICS_ID, distinctId).apply()
        }

        // Load opt-out preference
        isEnabled = preferences.getBoolean(KEY_ANALYTICS_ENABLED, true)

        initialized = true
    }

    fun setDistinctIdFromPairing(analyticsId: String?) {
        if (!analyticsId.isNullOrBlank() && ::preferences.isInitialized) {
            preferences.edit().putString(KEY_ANALYTICS_ID, analyticsId).apply()
        }
    }

    @Suppress("UNUSED_PARAMETER")
    fun setEmail(email: String) = Unit

    @Suppress("UNUSED_PARAMETER")
    fun capture(event: String, properties: Map<String, Any>? = null) = Unit

    fun optOut() {
        isEnabled = false
        if (::preferences.isInitialized) {
            preferences.edit().putBoolean(KEY_ANALYTICS_ENABLED, false).apply()
        }
    }

    /**
     * Opt back in to analytics tracking.
     */
    fun optIn() {
        isEnabled = true
        if (::preferences.isInitialized) {
            preferences.edit().putBoolean(KEY_ANALYTICS_ENABLED, true).apply()
        }
    }

    /**
     * Reset analytics state (called on unpair).
     */
    fun reset() {
        if (::preferences.isInitialized) {
            preferences.edit().remove(KEY_ANALYTICS_ID).apply()
        }
        initialized = false
    }
}
