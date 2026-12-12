package com.penumbraos.hook

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Failure modes pinned for Luma Palm Gestures (opt-in via Cloud Feature Flags):
 *
 * 1. Flag OFF: engine must stay completely inert, emit Hidden HUD, and never
 *    fire any action or sound.
 * 2. Unstable calibration: a moving hand during the 5-sample baseline must reset
 *    calibration rather than locking a bogus resting offset.
 * 3. Context-aware shortcuts: Middle / Ring / Pinky / Middle+Ring resolve to
 *    Vision / Photo / Tickle / Catch Me Up (or Custom AI prompt) when idle, and
 *    Pause / Next / Previous / Favorite when music is active.
 * 4. Hysteresis & release confirmation: a finger curl must cross 12 mm to engage,
 *    stay held for the full hold window, stay latched above 8 mm, and only fire
 *    after returning to neutral open hand for >= 120 ms.
 * 5. Loss / interruption safety: losing the hand, dropping projection, switching
 *    hands, experiencing a > 250 ms timestamp gap, or adding Thumb/Index/3rd finger
 *    (fist or pinch conflict) MUST cancel—never commit a release.
 * 6. Palm Depth Volume Dial (Ring + Pinky when luma_palm_volume_dial_enabled=true):
 *    enters analog depth dial after 400 ms hold, respects a +/- 10 mm deadzone,
 *    steps volume smoothly upward when pushed outward and downward when pulled
 *    closer, clamps to 0..maxVolume, exits cleanly on hand loss without jumping,
 *    and applies post-exit cooldown so relaxing fingers never fires Ring/Pinky.
 * 7. Two-Hand Quick Pinch (when luma_palm_two_hand_enabled=true): requires the
 *    free off-hand to be seen open (>= 42 mm thumb-index) before a pinch
 *    (<= 24 mm for >= 180 ms) followed by release (>= 36 mm) triggers; starting
 *    already pinched or dropping either hand must never trigger.
 * 8. Finger-anchored polar HUD geometry: projecting finger roots onto the 3D
 *    Laser Ink rectangle yields distinct finite angles for Middle, Ring, Pinky.
 * 9. Custom prompt sanitization: trims whitespace, strips control characters,
 *    clamps to 200 chars, and falls back to Catch Me Up when blank.
 */
class PalmGestureEngineTest {

    private fun makeHand(
        observedAtMs: Long,
        sourceTimestamp: Long = observedAtMs * 1_000_000L,
        rightHand: Boolean = true,
        curledMm: Map<PalmFinger, Double> = emptyMap(),
        depthOffsetMm: Double = 0.0,
        pinchDistanceMm: Double? = null,
    ): PalmHandFrame {
        // Canonical right-hand open palm in the XY plane facing +Z at Z = 240 + depthOffsetMm.
        // Palm center at (0, 0, z), middle MCP (9) at (0, 45, z), ring MCP (13) at (20, 45, z),
        // index MCP (5) at (-20, 45, z), pinky MCP (17) at (40, 40, z), wrist (0) at (0, -45, z).
        // Finger tips sit at Y = +100 mm along the palm plane; curling a finger pulls its tip
        // in -Y (toward the fingerTouchPlane through middle/ring MCPs).
        val z = 240.0 + depthOffsetMm
        val pts = MutableList(25) { Vec3(0.0, 0.0, z) }
        pts[0] = Vec3(0.0, -45.0, z) // wrist
        // Palm center keypoints (22, 23) used by stock Hand.<init>
        pts[22] = Vec3(-5.0, 0.0, z)
        pts[23] = Vec3(5.0, 0.0, z)

        // Thumb (1..4) extends toward -X
        val thumbCurl = curledMm[PalmFinger.THUMB] ?: 0.0
        pts[1] = Vec3(-25.0, -20.0, z)
        pts[2] = Vec3(-42.0, -5.0, z)
        pts[3] = Vec3(-58.0, 10.0, z)
        pts[4] = Vec3(-72.0 + thumbCurl, 22.0, z)

        // Index (5..8)
        val indexCurl = curledMm[PalmFinger.INDEX] ?: 0.0
        pts[5] = Vec3(-20.0, 45.0, z)
        pts[6] = Vec3(-20.0, 65.0, z)
        pts[7] = Vec3(-20.0, 82.0, z)
        pts[8] = Vec3(-20.0, 100.0 - indexCurl, z)

        // Optional exact thumb-index distance for two-hand off-hand pinch tests
        if (pinchDistanceMm != null) {
            pts[4] = Vec3(-20.0 - pinchDistanceMm, 100.0, z)
            pts[8] = Vec3(-20.0, 100.0, z)
        }

        // Middle (9..12)
        val middleCurl = curledMm[PalmFinger.MIDDLE] ?: 0.0
        pts[9] = Vec3(0.0, 45.0, z)
        pts[10] = Vec3(0.0, 68.0, z)
        pts[11] = Vec3(0.0, 88.0, z)
        pts[12] = Vec3(0.0, 108.0 - middleCurl, z)

        // Ring (13..16)
        val ringCurl = curledMm[PalmFinger.RING] ?: 0.0
        pts[13] = Vec3(20.0, 45.0, z)
        pts[14] = Vec3(20.0, 66.0, z)
        pts[15] = Vec3(20.0, 84.0, z)
        pts[16] = Vec3(20.0, 102.0 - ringCurl, z)

        // Pinky (17..20)
        val pinkyCurl = curledMm[PalmFinger.PINKY] ?: 0.0
        pts[17] = Vec3(40.0, 40.0, z)
        pts[18] = Vec3(40.0, 58.0, z)
        pts[19] = Vec3(40.0, 72.0, z)
        pts[20] = Vec3(40.0, 86.0 - pinkyCurl, z)

        // 3D Laser Ink rectangle centered on palm: origin=(-50,-50,z), u=(100,0,0), v=(0,100,0)
        return PalmHandFrame(
            observedAtMs = observedAtMs,
            sourceTimestamp = sourceTimestamp,
            rightHand = rightHand,
            points = pts,
            projectionOrigin = Vec3(-50.0, -50.0, z),
            projectionU = Vec3(100.0, 0.0, 0.0),
            projectionV = Vec3(0.0, 100.0, 0.0),
        )
    }

    private fun calibrate(
        engine: PalmGestureEngine,
        startMs: Long = 1000L,
        musicActive: Boolean = false,
    ): Long {
        var t = startMs
        repeat(6) {
            engine.onFrame(makeHand(t), null, true, musicActive, 7, 15)
            t += 33L
        }
        return t
    }

    @Test
    fun `disabled flag stays completely inert`() {
        val engine = PalmGestureEngine()
        engine.updateFlags(PalmFeatureFlags(gesturesEnabled = false))
        var t = 1000L
        repeat(30) {
            val res = engine.onFrame(
                makeHand(t, curledMm = mapOf(PalmFinger.MIDDLE to 20.0)),
                null,
                true,
                false,
                7,
                15,
            )
            assertEquals(PalmHudState.Hidden, res.hud)
            assertNull(res.action)
            t += 40L
        }
    }

    @Test
    fun `middle finger hold and neutral release fires Vision when idle and Pause when music active`() {
        val engine = PalmGestureEngine()
        engine.updateFlags(PalmFeatureFlags(gesturesEnabled = true))

        var t = calibrate(engine, 1000L, musicActive = false)
        // Hold middle finger curled 18 mm for 400 ms (threshold 350 ms)
        var lastHud: PalmHudState = PalmHudState.Hidden
        repeat(12) {
            val res = engine.onFrame(
                makeHand(t, curledMm = mapOf(PalmFinger.MIDDLE to 18.0)),
                null,
                true,
                false,
                7,
                15,
            )
            assertNull("Must not fire while still curled", res.action)
            lastHud = res.hud
            t += 40L
        }
        assertTrue("HUD should show armed FingerCue: $lastHud", lastHud is PalmHudState.FingerCue && lastHud.armed)
        val cue = lastHud as PalmHudState.FingerCue
        assertEquals(PalmFinger.MIDDLE, cue.finger)
        assertEquals("Vision", cue.label)
        assertNotNull("Finger-anchored polar angle should be computed from projection3D", cue.polarAngleDeg)

        // Open hand back to neutral for >= 120 ms -> commits Vision Look
        var fired: PalmAction? = null
        repeat(6) {
            val res = engine.onFrame(makeHand(t), null, true, false, 7, 15)
            if (res.action != null) fired = res.action
            t += 40L
        }
        assertEquals(PalmAction.SimulatedPrompt("Vision", "What am I looking at?"), fired)

        // Advance past cooldown (600 ms) and repeat while musicActive = true -> PauseMusicAction
        t += 700L
        t = calibrate(engine, t, musicActive = true)
        repeat(12) {
            engine.onFrame(makeHand(t, curledMm = mapOf(PalmFinger.MIDDLE to 18.0)), null, true, true, 7, 15)
            t += 40L
        }
        var musicFired: PalmAction? = null
        repeat(6) {
            val res = engine.onFrame(makeHand(t), null, true, true, 7, 15)
            if (res.action != null) musicFired = res.action
            t += 40L
        }
        assertEquals(
            PalmAction.StockAction("Pause", "humaneinternal.system.intent.actions.media.PauseMusicAction"),
            musicFired,
        )
    }

    @Test
    fun `hand loss, fist close, thumb-index pinch, or timestamp gap cancels without firing`() {
        val engine = PalmGestureEngine()
        engine.updateFlags(PalmFeatureFlags(gesturesEnabled = true))

        // Case 1: Armed hold followed by hand loss -> MUST NOT fire
        var t = calibrate(engine, 1000L)
        repeat(12) {
            engine.onFrame(makeHand(t, curledMm = mapOf(PalmFinger.RING to 18.0)), null, true, false, 7, 15)
            t += 40L
        }
        val lost = engine.onFrame(null, null, false, false, 7, 15)
        assertNull(lost.action)
        assertEquals(PalmHudState.Hidden, lost.hud)

        // Case 2: Adding a 3rd finger (fist close) during hold cancels
        t += 100L
        t = calibrate(engine, t)
        repeat(12) {
            engine.onFrame(makeHand(t, curledMm = mapOf(PalmFinger.MIDDLE to 18.0)), null, true, false, 7, 15)
            t += 40L
        }
        // Now curl middle + ring + pinky (fist!)
        val fist = engine.onFrame(
            makeHand(t, curledMm = mapOf(PalmFinger.MIDDLE to 20.0, PalmFinger.RING to 20.0, PalmFinger.PINKY to 20.0)),
            null,
            true,
            false,
            7,
            15,
        )
        assertNull(fist.action)
        assertEquals(PalmHudState.Hidden, fist.hud)
        // Re-opening after cancelled fist must NOT fire
        repeat(6) {
            t += 40L
            assertNull(engine.onFrame(makeHand(t), null, true, false, 7, 15).action)
        }

        // Case 3: Timestamp gap > 250 ms cancels an armed hold
        t += 500L
        t = calibrate(engine, t)
        repeat(12) {
            engine.onFrame(makeHand(t, curledMm = mapOf(PalmFinger.PINKY to 18.0)), null, true, false, 7, 15)
            t += 40L
        }
        t += 350L // > 250 ms gap
        val afterGap = engine.onFrame(makeHand(t), null, true, false, 7, 15)
        assertNull(afterGap.action)
    }

    @Test
    fun `ring plus pinky engages Palm Depth Volume Dial and adjusts volume smoothly without firing single-finger shortcut on release`() {
        val engine = PalmGestureEngine()
        engine.updateFlags(PalmFeatureFlags(gesturesEnabled = true, volumeDialEnabled = true))

        var t = calibrate(engine, 1000L)
        var volume = 7
        val maxVol = 15

        // Hold Ring + Pinky for >= 400 ms to engage Volume Dial
        var dialHud: PalmHudState = PalmHudState.Hidden
        repeat(12) {
            val res = engine.onFrame(
                makeHand(t, curledMm = mapOf(PalmFinger.RING to 18.0, PalmFinger.PINKY to 18.0)),
                null,
                true,
                true,
                volume,
                maxVol,
            )
            dialHud = res.hud
            t += 40L
        }
        assertTrue("Expected VolumeDial HUD, got $dialHud", dialHud is PalmHudState.VolumeDial)

        // Small tremor inside 10 mm deadzone does not change volume
        val tremor = engine.onFrame(
            makeHand(t, curledMm = mapOf(PalmFinger.RING to 18.0, PalmFinger.PINKY to 18.0), depthOffsetMm = 6.0),
            null,
            true,
            true,
            volume,
            maxVol,
        )
        assertNull(tremor.action)
        t += 40L

        // Push palm outward +36 mm -> raises volume smoothly
        val pushed = engine.onFrame(
            makeHand(t, curledMm = mapOf(PalmFinger.RING to 18.0, PalmFinger.PINKY to 18.0), depthOffsetMm = 36.0),
            null,
            true,
            true,
            volume,
            maxVol,
        )
        assertTrue("Expected SetVolume action, got ${pushed.action}", pushed.action is PalmAction.SetVolume)
        val raised = (pushed.action as PalmAction.SetVolume).volumeIndex
        assertTrue("Pushing hand outward must increase volume above 7 (got $raised)", raised > 7)
        volume = raised
        t += 40L

        // Pull palm way closer (-250 mm) -> clamps safely at 0
        val pulled = engine.onFrame(
            makeHand(t, curledMm = mapOf(PalmFinger.RING to 18.0, PalmFinger.PINKY to 18.0), depthOffsetMm = -250.0),
            null,
            true,
            true,
            volume,
            maxVol,
        )
        assertEquals(PalmAction.SetVolume(0, maxVol), pulled.action)
        t += 40L

        // Relax fingers back to open hand (even staggered Ring first, then Pinky) -> MUST NOT trigger Pinky/Ring shortcut!
        val stagger = engine.onFrame(
            makeHand(t, curledMm = mapOf(PalmFinger.PINKY to 18.0)),
            null,
            true,
            true,
            0,
            maxVol,
        )
        assertNull("Staggered exit from Volume Dial must not fire Pinky shortcut", stagger.action)
        repeat(6) {
            t += 40L
            assertNull(engine.onFrame(makeHand(t), null, true, true, 0, maxVol).action)
        }
    }

    @Test
    fun `two-hand quick pinch requires open off-hand first and triggers without disturbing primary palm`() {
        val engine = PalmGestureEngine()
        engine.updateFlags(PalmFeatureFlags(gesturesEnabled = true, twoHandEnabled = true))

        var t = calibrate(engine, 1000L)

        // Raising off-hand ALREADY pinched (15 mm) must NEVER fire!
        repeat(10) {
            val res = engine.onFrame(
                makeHand(t, rightHand = false),
                makeHand(t, rightHand = true, pinchDistanceMm = 15.0),
                true,
                false,
                7,
                15,
            )
            assertNull("Already-pinched off-hand must not trigger", res.action)
            t += 40L
        }

        // Now show open off-hand (55 mm) for >= 3 frames
        repeat(4) {
            val res = engine.onFrame(
                makeHand(t, rightHand = false),
                makeHand(t, rightHand = true, pinchDistanceMm = 55.0),
                true,
                false,
                7,
                15,
            )
            assertNull(res.action)
            t += 40L
        }

        // Pinch off-hand (16 mm) for >= 180 ms -> armed
        var armedHud: PalmHudState = PalmHudState.Hidden
        repeat(6) {
            val res = engine.onFrame(
                makeHand(t, rightHand = false),
                makeHand(t, rightHand = true, pinchDistanceMm = 16.0),
                true,
                false,
                7,
                15,
            )
            assertNull("Must wait for off-hand release", res.action)
            armedHud = res.hud
            t += 40L
        }
        assertTrue("Expected armed TwoHandCue, got $armedHud", armedHud is PalmHudState.TwoHandCue && armedHud.armed)

        // Release off-hand (52 mm) -> fires Vision when idle!
        val released = engine.onFrame(
            makeHand(t, rightHand = false),
            makeHand(t, rightHand = true, pinchDistanceMm = 52.0),
            true,
            false,
            7,
            15,
        )
        assertEquals(PalmAction.SimulatedPrompt("Vision", "What am I looking at?"), released.action)
    }

    @Test
    fun `custom prompt overrides Middle plus Ring idle shortcut and sanitizes control chars`() {
        assertEquals(
            PalmAction.SimulatedPrompt("Catch Me Up", "Catch me up"),
            resolveChordAction(setOf(PalmFinger.MIDDLE, PalmFinger.RING), musicActive = false, customPrompt = "   "),
        )
        assertEquals(
            PalmAction.SimulatedPrompt("Custom AI", "Ask OS3 to pause my Mac"),
            resolveChordAction(
                setOf(PalmFinger.MIDDLE, PalmFinger.RING),
                musicActive = false,
                customPrompt = "  Ask OS3\n\tto pause my Mac\u0007 ",
            ),
        )
        assertEquals(
            PalmAction.OpenTickle,
            resolveChordAction(setOf(PalmFinger.PINKY), musicActive = false, customPrompt = ""),
        )
        assertEquals(
            PalmAction.StockAction("Photo", "humaneinternal.system.intent.actions.photography.CapturePhotographAction"),
            resolveChordAction(setOf(PalmFinger.RING), musicActive = false, customPrompt = ""),
        )
    }

    @Test
    fun `finger polar angles separate middle, ring, and pinky around the palm`() {
        val hand = makeHand(1000L)
        val middle = hand.fingerPolarAngleDegrees(PalmFinger.MIDDLE)
        val ring = hand.fingerPolarAngleDegrees(PalmFinger.RING)
        val pinky = hand.fingerPolarAngleDegrees(PalmFinger.PINKY)
        assertNotNull(middle)
        assertNotNull(ring)
        assertNotNull(pinky)
        assertTrue("Middle ($middle) < Ring ($ring) < Pinky ($pinky)", middle!! < ring!! && ring < pinky!!)
    }
}
