package com.penumbraos.hook.injector

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Failure modes for the Laser Ink idle timeout (`LaserIdleTimeout`). Stock
 * keeps the laser lit for three to four seconds after the palm is gone, and
 * for eight or more after a hand that never became a palm, because its display
 * controller asks for the display to turn off only after Android's one-second
 * user-activity timeout has put the display group to sleep, and a sleeping
 * group drops that request. Luma sets the controller's two stock timeout
 * overrides to a value under that second.
 *
 * 1. The timeout is not under the user-activity timeout. Android sleeps the
 *    group first, the off request is dropped again, and the laser lingers as
 *    in stock.
 * 2. The timeout is shorter than a tracking dropout. The palm is reported ten
 *    times a second, and the reports of a palm that is still held up pause now
 *    and then, so a short value turns the display off and on in normal use.
 *    Zero turns it off between two reports, and a negative value means "no
 *    override".
 * 3. Only one of the two overrides is set, so a hand seen before it is a palm
 *    (the prewarm) still lights the laser for eight seconds.
 * 4. The power service is absent, is a Binder proxy, or comes from a firmware
 *    without the setters. system_server must not see an exception, and stock
 *    timing stays in place.
 * 5. A setter throws. It is reported and never rethrown.
 * 6. system_server restarts, or the loader is updated without a reboot, and
 *    the in-memory override is gone. Both boot phases and the post-install
 *    refresh apply it, and applying it twice changes nothing.
 * 7. The development kill switch is set and the override is applied anyway.
 * 8. The change grows into the stock setters beside these two. Disabling the
 *    display controller lights the laser, and the brightness is not Luma's to
 *    lower: the owner can barely read the display in daylight as it is.
 */
class LaserIdleTimeoutTest {
    /** Stands in for stock `PowerManagerService.BinderService`. */
    private class StockPowerService {
        var handTimeoutMs = -1
        var prewarmTimeoutMs = -1

        fun setHumaneDisplayControllerTimeoutOverride(timeoutMs: Int) {
            handTimeoutMs = timeoutMs
        }

        fun setHumaneDisplayControllerPrewarmTimeoutOverride(timeoutMs: Int) {
            prewarmTimeoutMs = timeoutMs
        }
    }

    /** A firmware that would only shorten the hand timeout. */
    private class HandTimeoutOnlyPowerService {
        var handTimeoutMs = -1

        fun setHumaneDisplayControllerTimeoutOverride(timeoutMs: Int) {
            handTimeoutMs = timeoutMs
        }
    }

    private class FailingPowerService(private val failure: RuntimeException) {
        fun setHumaneDisplayControllerTimeoutOverride(timeoutMs: Int) {
            throw failure
        }

        fun setHumaneDisplayControllerPrewarmTimeoutOverride(timeoutMs: Int) = Unit
    }

    @Test
    fun `the off request reaches Android before its user-activity timeout sleeps the display`() {
        // The controller's handler thread needs time to run before the group
        // sleeps: a late request is dropped and the laser lingers as in stock.
        val handlerMarginMs = 100
        assertTrue(LASER_IDLE_TIMEOUT_MS <= STOCK_USER_ACTIVITY_TIMEOUT_MS - handlerMarginMs)
    }

    @Test
    fun `the display holds through the short pauses in the reports of a palm that is still there`() {
        // Owner's Pin, firmware 101.000470.45.20, 2026-12-11, 310 s of display
        // sessions. Stock PowerManagerService logs "Releasing HATSLock" once
        // 0.8 s pass without a palm report or a touch. Inside a session that
        // happened four times (three pauses of 0.8 to 1.0 s, one of 1.9 s);
        // every other pause was shorter.
        val longestRoutinePauseMs = 800
        assertTrue(LASER_IDLE_TIMEOUT_MS >= longestRoutinePauseMs)
    }

    @Test
    fun `both stock overrides get the timeout and applying it again changes nothing`() {
        val service = StockPowerService()

        assertEquals(LaserIdleTimeout.Result.Applied, LaserIdleTimeout.applyTo(service))
        assertEquals(LASER_IDLE_TIMEOUT_MS, service.handTimeoutMs)
        assertEquals(LASER_IDLE_TIMEOUT_MS, service.prewarmTimeoutMs)

        assertEquals(LaserIdleTimeout.Result.Applied, LaserIdleTimeout.applyTo(service))
        assertEquals(LASER_IDLE_TIMEOUT_MS, service.handTimeoutMs)
        assertEquals(LASER_IDLE_TIMEOUT_MS, service.prewarmTimeoutMs)
    }

    @Test
    fun `a power service without both setters keeps stock timing`() {
        assertEquals(LaserIdleTimeout.Result.PowerServiceMissing, LaserIdleTimeout.applyTo(null))
        assertEquals(
            LaserIdleTimeout.Result.Unsupported("java.lang.Object"),
            LaserIdleTimeout.applyTo(Any()),
        )

        val handTimeoutOnly = HandTimeoutOnlyPowerService()
        assertTrue(LaserIdleTimeout.applyTo(handTimeoutOnly) is LaserIdleTimeout.Result.Unsupported)
        assertEquals(-1, handTimeoutOnly.handTimeoutMs)
    }

    @Test
    fun `a setter that throws is reported and never rethrown`() {
        val failure = IllegalStateException("display controller is gone")

        val result = LaserIdleTimeout.applyTo(FailingPowerService(failure))

        assertTrue(result is LaserIdleTimeout.Result.Failed)
        assertSame(failure, (result as LaserIdleTimeout.Result.Failed).error)
    }

    @Test
    fun `both boot phases and the post-install refresh apply it behind the kill switch`() {
        val boot = File(
            "src/main/kotlin/com/penumbraos/hook/injector/BootCompatibilityReceiver.kt",
        ).readText()
        val refresh = File(
            "src/main/kotlin/com/penumbraos/hook/injector/CompatibilityRefreshReceiver.kt",
        ).readText()

        // handleBoot serves LOCKED_BOOT_COMPLETED and BOOT_COMPLETED. The
        // timeout does not depend on Package Manager, so it is set before the
        // step that ends the boot work when Package Manager cannot be read.
        val handleBoot = boot
            .substringAfter("private fun handleBoot")
            .substringBefore("private fun repairCarrierCompatibility")
        val killSwitch = handleBoot.indexOf("if (isDisabled())")
        val timeout = handleBoot.indexOf("applyLaserIdleTimeout()")
        val packageManager = handleBoot.indexOf("RuntimeCompatibilityApplier.ensureInitialized()")
        assertTrue(killSwitch >= 0)
        assertTrue(timeout > killSwitch)
        assertTrue(packageManager > timeout)

        // The refresh receiver has no kill-switch check of its own.
        val apply = boot
            .substringAfter("internal fun applyLaserIdleTimeout()")
            .substringBefore("LaserIdleTimeout.apply()")
        assertTrue(apply.contains("if (isDisabled())"))
        assertTrue(apply.contains("return"))
        assertTrue(refresh.contains("BootCompatibilityReceiver().applyLaserIdleTimeout()"))
    }

    @Test
    fun `Luma sets the two timeout overrides and nothing else on the display`() {
        val source = File(
            "src/main/kotlin/com/penumbraos/hook/injector/LaserIdleTimeout.kt",
        ).readText()

        val stockSetters = Regex("\"(set\\w+)\"").findAll(source).map { it.groupValues[1] }.toSet()
        assertEquals(
            setOf(
                "setHumaneDisplayControllerTimeoutOverride",
                "setHumaneDisplayControllerPrewarmTimeoutOverride",
            ),
            stockSetters,
        )
        assertFalse(source.contains("android.provider.Settings"))
        // Stock treats a negative override as "no override" and zero as "off
        // right away"; the one value Luma passes is the tested constant.
        assertEquals(1, Regex("\\.invoke\\(powerService, \\w+\\)").findAll(source).count())
        assertTrue(source.contains(".invoke(powerService, LASER_IDLE_TIMEOUT_MS)"))
    }
}
