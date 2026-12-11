package com.penumbraos.hook

import android.util.Log

/**
 * Entry point for Tickle app hooks (`humane.experience.tickle`).
 *
 * Installs the full set of hooks that turn the stock Tickle prototype into a
 * working launcher on the Ai Pin:
 * - [TickleOnboardingGuard]: prevents Tickle from interrupting stock onboarding
 * - [TickleRealDataHooks]: real world-clock and live weather data on Home cards
 * - [TickleLauncherHooks]: stock experience routing for message/call/capture & frame fix
 * - [TickleSettingsHooks]: ScrollView button/toggle dispatch + real Settings wheel actions
 * - [TickleMusicHooks]: MusicScroller real playback controls + live queue sync
 * - [TickleRuntimeHooks]: TickleGestureService crash/flat-hand fixes, PinCode UX,
 *   closed-hand exit, live clock ticking, weather TTL refresh, and Rock/action safety
 */
object TickleHooks {
    private const val TAG = "LumaCompatibility"

    fun install(classLoader: ClassLoader) {
        Log.w(TAG, "Installing Tickle hooks...")

        TickleOnboardingGuard.install(classLoader)

        installChild("TickleRealDataHooks") { TickleRealDataHooks.install(classLoader) }
        installChild("TickleLauncherHooks") { TickleLauncherHooks.install(classLoader) }
        installChild("TickleSettingsHooks") { TickleSettingsHooks.install(classLoader) }
        installChild("TickleMusicHooks") { TickleMusicHooks.install(classLoader) }
        installChild("TickleRuntimeHooks") { TickleRuntimeHooks.install(classLoader) }

        Log.w(TAG, "Tickle hooks installation complete")
    }

    private inline fun installChild(name: String, block: () -> Unit) {
        try {
            block()
            Log.w(TAG, "  $name installed")
        } catch (t: Throwable) {
            Log.e(TAG, "  $name install failed", t)
        }
    }
}
