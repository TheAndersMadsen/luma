package com.penumbraos.hook.injector

import java.lang.reflect.InvocationTargetException

/**
 * Android's user-activity timeout on the Pin: `def_screen_off_timeout` in the
 * stock SettingsProvider overlay (`/vendor/overlay/SettingsProviderResTarget.apk`).
 * `PowerManagerService` puts display group 0 to sleep this long after the last
 * palm report or touch.
 */
internal const val STOCK_USER_ACTIVITY_TIMEOUT_MS = 1_000

/**
 * How long the Laser Ink display stays lit after the last report of a palm it
 * can project on, and after a hand that is not such a palm yet. INFERRED Luma
 * behaviour: stock uses 3000 ms and 8000 ms.
 */
internal const val LASER_IDLE_TIMEOUT_MS = 900

/**
 * Turns the Laser Ink display off sooner once no palm is in view.
 *
 * Stock `humane.power.HumaneDisplayPowerController` (in the Pin's
 * `services.jar`, which `./luma stock decompile` does not cover; `dumpsys
 * power` prints its state) re-arms a timer on every
 * `onProjectableFlatHandDetected` report, ten a second, and calls
 * `PowerManagerService.requestDisplayPowerState(false)` when it runs out:
 * 3000 ms after the last palm (`DEFAULT_HAND_TIMEOUT_MS`), or 8000 ms after
 * `onFlatHandDetected` lit the laser for a hand without a mesh
 * (`DEFAULT_PREWARM_TIMEOUT_MS`, "Prewarming laser!"). By then Android's own
 * user-activity timeout has put the display group to sleep, and
 * `sleepDisplayGroupNoUpdateLocked` returns false for a group that is not
 * interactive, so the request is dropped without a power-state update. The
 * laser stays lit, at the full display-on battery draw, until something
 * unrelated updates the power state. On firmware 101.000470.45.20 (owner's
 * Pin, 2026-12-11) that took 3.0 to 4.2 s after the last palm report, 8 s
 * after a prewarm that no palm followed, and 12 s when a prewarm fired on the
 * hand as it left.
 *
 * Both timers have a stock override, `overrideHandTimeout` and
 * `overridePrewarmTimeout`, behind the public
 * `PowerManagerService.BinderService.setHumaneDisplayControllerTimeoutOverride`
 * and `setHumaneDisplayControllerPrewarmTimeoutOverride`; the stock shell
 * commands `cmd power override-humane-hand-timeout` and
 * `override-humane-prewarm-timeout` call the same two. With a value under the
 * user-activity timeout the controller's request arrives while the group is
 * awake, is accepted, and the laser goes dark with it. The cost: when the
 * reports of a palm that is still held up pause for longer than the value, the
 * display turns off and comes back with the next report, where stock kept it
 * lit.
 *
 * The overrides live in system_server's memory, so the loader sets them at
 * every boot phase and after an update. Luma changes nothing else here: not
 * the brightness, the prewarm backoff, or the controller's enable switch.
 */
internal object LaserIdleTimeout {
    sealed interface Result {
        data object Applied : Result

        data object PowerServiceMissing : Result

        /** [serviceClass] lacks one of the two setters; neither was called. */
        data class Unsupported(val serviceClass: String) : Result

        data class Failed(val error: Throwable) : Result
    }

    private const val SET_HAND_TIMEOUT = "setHumaneDisplayControllerTimeoutOverride"
    private const val SET_PREWARM_TIMEOUT = "setHumaneDisplayControllerPrewarmTimeoutOverride"

    /** Sets both overrides on this process's power service. system_server only. */
    fun apply(): Result = try {
        // Inside system_server ServiceManager returns the BinderService object
        // itself, not a proxy, as it does for "package" in
        // RuntimeCompatibilityApplier.
        val serviceManager = Class.forName("android.os.ServiceManager")
        val getService = serviceManager.getDeclaredMethod("getService", String::class.java)
        applyTo(getService.invoke(null, "power"))
    } catch (error: Throwable) {
        Result.Failed(error)
    }

    /** Sets both overrides on [powerService], or neither when it lacks one. */
    fun applyTo(powerService: Any?): Result {
        if (powerService == null) return Result.PowerServiceMissing
        return try {
            val setters = listOf(SET_HAND_TIMEOUT, SET_PREWARM_TIMEOUT).map { name ->
                // BinderService is package-private; its setters are public.
                powerService.javaClass.getMethod(name, Int::class.javaPrimitiveType)
                    .apply { isAccessible = true }
            }
            for (setter in setters) {
                setter.invoke(powerService, LASER_IDLE_TIMEOUT_MS)
            }
            Result.Applied
        } catch (_: NoSuchMethodException) {
            Result.Unsupported(powerService.javaClass.name)
        } catch (error: InvocationTargetException) {
            Result.Failed(error.cause ?: error)
        } catch (error: Throwable) {
            Result.Failed(error)
        }
    }
}
