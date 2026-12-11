package com.penumbraos.hook

import com.penumbraos.stockaibus.contract.StockSymbols
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Failure modes pinned for Tickle Home launcher routing:
 * 1. "capture" fired MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA, which stock
 *    humane.experience.photography never declares in its manifest.
 * 2. "call" fired generic Intent.ACTION_DIAL instead of OpenDialerHomeAction,
 *    landing on blank InCallInteractor instead of DialerHome.
 * 3. "message" omitted OpenMessagesMainMenuAction, leaving stale threads open.
 * 4. "settings" and "listen" bypassed Tickle's own finger-driven subviews
 *    because they were unhooked stubs; now that they are deeply hooked they
 *    must stay native (TickleCardTarget.Stock).
 * 5. IronmanHooks installed TickleRealDataHooks & TickleLauncherHooks inside
 *    hu.ma.ne.ironman (which lacks ExperienceApplication), causing guaranteed
 *    ClassNotFoundException boot noise.
 */
class TickleLauncherHooksTest {
    @Test
    fun `capture routes to stock photography experience activity`() {
        val target = resolveTickleCardTarget("capture")
        assertEquals(
            TickleCardTarget.Experience(
                packageName = StockSymbols.Photography.PACKAGE,
                activityName = "system.PhotographyExperienceActivity",
                actionClassName = null,
            ),
            target,
        )
    }

    @Test
    fun `call routes to stock dialer activity with OpenDialerHomeAction`() {
        val target = resolveTickleCardTarget("call")
        assertEquals(
            TickleCardTarget.Experience(
                packageName = StockSymbols.Dialer.PACKAGE,
                activityName = "humane.experience.dialer.DialerActivity",
                actionClassName = "humaneinternal.system.intent.actions.telephony.OpenDialerHomeAction",
            ),
            target,
        )
    }

    @Test
    fun `message routes to stock messages experience with OpenMessagesMainMenuAction`() {
        val target = resolveTickleCardTarget("message")
        assertEquals(
            TickleCardTarget.Experience(
                packageName = StockSymbols.Messages.PACKAGE,
                activityName = StockSymbols.ExperienceRuntime.HUMANE_EXPERIENCE_ACTIVITY,
                actionClassName = "humaneinternal.system.intent.actions.system.OpenMessagesMainMenuAction",
            ),
            target,
        )
    }

    @Test
    fun `settings listen and rock stay inside Tickle native finger experiences`() {
        assertEquals(TickleCardTarget.Stock, resolveTickleCardTarget("settings"))
        assertEquals(TickleCardTarget.Stock, resolveTickleCardTarget("listen"))
        assertEquals(TickleCardTarget.Stock, resolveTickleCardTarget("r*ck"))
        assertEquals(TickleCardTarget.Stock, resolveTickleCardTarget("unknown"))
    }

    @Test
    fun `launcher never falls back to broken generic camera or dialer intents`() {
        val source = sourceFile(
            "src/main/kotlin/com/penumbraos/hook/TickleLauncherHooks.kt",
        ).readText()

        assertFalse(source.contains("INTENT_ACTION_STILL_IMAGE_CAMERA"))
        assertFalse(source.contains("Intent.ACTION_DIAL"))
        assertTrue(source.contains("system.PhotographyExperienceActivity"))
        assertTrue(source.contains("humane.experience.dialer.DialerActivity"))
        assertTrue(source.contains("OpenDialerHomeAction"))
        assertTrue(source.contains("OpenMessagesMainMenuAction"))
        assertTrue(source.contains("humane.intent.action.ACTION"))
    }

    @Test
    fun `ironman installs only intent compatibility while TickleHooks installs all Tickle modules`() {
        val ironman = sourceFile(
            "src/main/kotlin/com/penumbraos/hook/IronmanHooks.kt",
        ).readText()
        assertTrue(ironman.contains("TickleIntentCompatibilityHooks.install(cl)"))
        assertFalse(ironman.contains("TickleRealDataHooks.install("))
        assertFalse(ironman.contains("TickleLauncherHooks.install("))

        val tickleHooks = sourceFile(
            "src/main/kotlin/com/penumbraos/hook/TickleHooks.kt",
        ).readText()
        assertTrue(tickleHooks.contains("TickleOnboardingGuard.install("))
        assertTrue(tickleHooks.contains("TickleRealDataHooks.install("))
        assertTrue(tickleHooks.contains("TickleLauncherHooks.install("))
        assertTrue(tickleHooks.contains("TickleSettingsHooks.install("))
        assertTrue(tickleHooks.contains("TickleMusicHooks.install("))
        assertTrue(tickleHooks.contains("TickleRuntimeHooks.install("))
    }

    @Test
    fun `experience identifier helper formats package slash activity cleanly`() {
        val target = resolveTickleCardTarget("call") as TickleCardTarget.Experience
        assertEquals(
            "humane.experience.dialer/humane.experience.dialer.DialerActivity",
            target.experienceIdentifier(),
        )
        assertNull((resolveTickleCardTarget("capture") as TickleCardTarget.Experience).actionClassName)
    }

    private fun sourceFile(relativePath: String): File {
        val candidates = listOf(File(relativePath), File("hook/module", relativePath))
        return candidates.firstOrNull { it.isFile }
            ?: throw AssertionError("Missing source contract file: $relativePath")
    }
}
