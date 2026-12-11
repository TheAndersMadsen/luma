package com.penumbraos.hook

import java.util.TimeZone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Failure modes pinned for TickleGestureService, PinCodeView, closed-hand exit,
 * live clock ticker, weather freshness TTL, and Rock/TickleActionHandler safety:
 * 1. TickleGestureService drops every gesture frame if opened while flat hand
 *    is already raised (mHasFlatHand=false even though handState.hasFlatHand=true),
 *    and NPEs when handState.projection3D is null.
 * 2. TickleGestureService iterates unsynchronized ArrayList mGestureListeners on
 *    Binder threads while UI thread registers/unregisters listeners.
 * 3. PinCodeView traps unlocked wearers behind undocumented "123114" with no hint,
 *    and pushes HomeInteractor on top of PincodeInteractor.
 * 4. Closing hand on Tickle's HomeInteractor bounces back to fake PIN or hangs
 *    instead of exiting to system home.
 * 5. DateTimeView freezes after construction and WeatherView caches forever
 *    even past 15 minutes or after toggling Celsius/Fahrenheit.
 * 6. MusicGameTrack.getNext/getPrevious throws IndexOutOfBoundsException at
 *    track boundaries, and null MediaPlayer NPEs in RockPlayView / TickleActionHandler.
 */
class TickleRuntimeHooksTest {
    @Test
    fun `gesture summary guard handles nulls and promotes already raised flat hand`() {
        assertEquals(
            TickleGestureSummaryDecision.DROP_AND_CONCLUDE,
            TickleGestureGuard.evaluateSummary(
                summaryPresent = false,
                leftIsHand = false,
                rightIsHand = false,
                selectedDetected = false,
                selectedHasFlatHand = false,
                projectionLength = 0,
                keypointsLength = 0,
                serviceHasFlatHand = false,
            ),
        )

        // Null/empty projection3D or short projection3D/keypoints must conclude cleanly rather than crash Hand.<init>
        assertEquals(
            TickleGestureSummaryDecision.DROP_AND_CONCLUDE,
            TickleGestureGuard.evaluateSummary(
                summaryPresent = true,
                leftIsHand = true,
                rightIsHand = false,
                selectedDetected = true,
                selectedHasFlatHand = true,
                projectionLength = null,
                keypointsLength = 75,
                serviceHasFlatHand = true,
            ),
        )
        assertEquals(
            TickleGestureSummaryDecision.DROP_AND_CONCLUDE,
            TickleGestureGuard.evaluateSummary(
                summaryPresent = true,
                leftIsHand = true,
                rightIsHand = false,
                selectedDetected = true,
                selectedHasFlatHand = true,
                projectionLength = 21,
                keypointsLength = 75,
                serviceHasFlatHand = true,
            ),
        )
        assertEquals(
            TickleGestureSummaryDecision.DROP_AND_CONCLUDE,
            TickleGestureGuard.evaluateSummary(
                summaryPresent = true,
                leftIsHand = true,
                rightIsHand = false,
                selectedDetected = true,
                selectedHasFlatHand = true,
                projectionLength = TickleGestureGuard.MIN_PROJECTION_3D_FLOATS,
                keypointsLength = 74,
                serviceHasFlatHand = true,
            ),
        )

        // Already-raised flat hand when Tickle starts -> promote mHasFlatHand
        assertEquals(
            TickleGestureSummaryDecision.PROMOTE_FLAT_HAND_AND_PROCEED,
            TickleGestureGuard.evaluateSummary(
                summaryPresent = true,
                leftIsHand = false,
                rightIsHand = true,
                selectedDetected = true,
                selectedHasFlatHand = true,
                projectionLength = TickleGestureGuard.MIN_PROJECTION_3D_FLOATS,
                keypointsLength = TickleGestureGuard.MIN_KEYPOINTS_3D_FLOATS,
                serviceHasFlatHand = false,
            ),
        )

        // Hand visible but NOT flat hand and service has no flat hand -> keep stock drop
        assertEquals(
            TickleGestureSummaryDecision.DROP_AND_CONCLUDE,
            TickleGestureGuard.evaluateSummary(
                summaryPresent = true,
                leftIsHand = true,
                rightIsHand = false,
                selectedDetected = true,
                selectedHasFlatHand = false,
                projectionLength = TickleGestureGuard.MIN_PROJECTION_3D_FLOATS,
                keypointsLength = TickleGestureGuard.MIN_KEYPOINTS_3D_FLOATS,
                serviceHasFlatHand = false,
            ),
        )

        // Normal flat hand active -> proceed
        assertEquals(
            TickleGestureSummaryDecision.PROCEED,
            TickleGestureGuard.evaluateSummary(
                summaryPresent = true,
                leftIsHand = true,
                rightIsHand = false,
                selectedDetected = true,
                selectedHasFlatHand = true,
                projectionLength = TickleGestureGuard.MIN_PROJECTION_3D_FLOATS,
                keypointsLength = TickleGestureGuard.MIN_KEYPOINTS_3D_FLOATS,
                serviceHasFlatHand = true,
            ),
        )
    }

    @Test
    fun `pin code thumb tap unlocks only when empty and device keyguard is unlocked`() {
        assertEquals(
            TicklePinCodeThumbDecision.UNLOCK_TO_HOME,
            TicklePinCodePolicy.onThumbTap(currentCode = "", isDeviceLocked = false),
        )
        assertEquals(
            TicklePinCodeThumbDecision.CLEAR_CODE,
            TicklePinCodePolicy.onThumbTap(currentCode = "12", isDeviceLocked = false),
        )
        assertEquals(
            TicklePinCodeThumbDecision.KEEP_LOCKED,
            TicklePinCodePolicy.onThumbTap(currentCode = "", isDeviceLocked = true),
        )
        assertEquals(
            TicklePinCodeThumbDecision.CLEAR_CODE,
            TicklePinCodePolicy.onThumbTap(currentCode = "1", isDeviceLocked = true),
        )

        assertEquals("thumb to open", TicklePinCodePolicy.emptyLabel(isDeviceLocked = false))
        assertEquals("- - - - - - ", TicklePinCodePolicy.emptyLabel(isDeviceLocked = true))
    }

    @Test
    fun `closed hand exits cleanly from HomeInteractor and pops sub screens back to Home`() {
        val home = "humane.experience.tickle.ui.home.HomeInteractor"
        val pin = "humane.experience.tickle.ui.pincode.PincodeInteractor"
        val settings = "humane.experience.tickle.ui.settings.SettingsInteractor"
        val music = "humane.experience.tickle.ui.music.MusicInteractor"
        val rock = "humane.experience.tickle.ui.rock.RockPlayInteractor"

        // Home at root -> exit to system home
        assertTrue(TickleNavigationPolicy.shouldExitToHomeOnClosedHand(home, stackSize = 1, previousClassName = null))
        // Home sitting directly above PincodeInteractor -> exit instead of trapping back in PIN
        assertTrue(TickleNavigationPolicy.shouldExitToHomeOnClosedHand(home, stackSize = 2, previousClassName = pin))
        // Pincode at root -> exit cleanly
        assertTrue(TickleNavigationPolicy.shouldExitToHomeOnClosedHand(pin, stackSize = 1, previousClassName = null))
        // Sub-screens -> pop back to HomeInteractor
        assertFalse(TickleNavigationPolicy.shouldExitToHomeOnClosedHand(settings, stackSize = 2, previousClassName = home))
        assertFalse(TickleNavigationPolicy.shouldExitToHomeOnClosedHand(music, stackSize = 2, previousClassName = home))
        assertFalse(TickleNavigationPolicy.shouldExitToHomeOnClosedHand(rock, stackSize = 2, previousClassName = home))
    }

    @Test
    fun `weather freshness policy expires after 15 minutes and refreshes on unit switch`() {
        val t0 = 1_000_000L
        val fifteenMinMs = 15L * 60L * 1000L

        assertFalse(
            TickleWeatherFreshnessPolicy.shouldRefresh(
                fetchedAtMs = t0,
                nowMs = t0 + fifteenMinMs - 1L,
                lastUseCelsius = true,
                currentUseCelsius = true,
            ),
        )
        assertTrue(
            TickleWeatherFreshnessPolicy.shouldRefresh(
                fetchedAtMs = t0,
                nowMs = t0 + fifteenMinMs,
                lastUseCelsius = true,
                currentUseCelsius = true,
            ),
        )
        assertTrue(
            TickleWeatherFreshnessPolicy.shouldRefresh(
                fetchedAtMs = t0,
                nowMs = t0 + 1_000L,
                lastUseCelsius = true,
                currentUseCelsius = false,
            ),
        )
        assertTrue(
            TickleWeatherFreshnessPolicy.shouldRefresh(
                fetchedAtMs = null,
                nowMs = t0,
                lastUseCelsius = null,
                currentUseCelsius = true,
            ),
        )
        // Monotonic rewind / clock skew safely refreshes
        assertTrue(
            TickleWeatherFreshnessPolicy.shouldRefresh(
                fetchedAtMs = t0 + 5_000L,
                nowMs = t0,
                lastUseCelsius = true,
                currentUseCelsius = true,
            ),
        )
    }

    @Test
    fun `rock track boundary indexing never throws out of bounds`() {
        assertEquals(0, TickleRockTrackBounds.safeAdjacentIndex(currentIndex = 0, size = 3, delta = -1))
        assertEquals(2, TickleRockTrackBounds.safeAdjacentIndex(currentIndex = 2, size = 3, delta = 1))
        assertEquals(1, TickleRockTrackBounds.safeAdjacentIndex(currentIndex = 0, size = 3, delta = 1))
        assertEquals(1, TickleRockTrackBounds.safeAdjacentIndex(currentIndex = 2, size = 3, delta = -1))
        assertNull(TickleRockTrackBounds.safeAdjacentIndex(currentIndex = -1, size = 3, delta = 1))
        assertNull(TickleRockTrackBounds.safeAdjacentIndex(currentIndex = 0, size = 0, delta = 1))
    }

    @Test
    fun `live clock registry updates distinct city views and prunes dead entries`() {
        val updated = mutableListOf<Triple<Any, String, String>>()
        val registry = TickleLiveClockRegistry(maxEntries = 4)
        val sfView = Any()
        val osloView = Any()

        registry.track(sfView, "San Francisco")
        registry.track(osloView, "Oslo")
        // Duplicate track is idempotent
        registry.track(sfView, "San Francisco")
        assertEquals(2, registry.activeCount())

        val refreshed = registry.refreshAll { view, timeZone ->
            val (time, date) = formatDateTime(timeZone)
            updated += Triple(view, time, date)
            true
        }
        assertEquals(2, refreshed)
        assertEquals(2, updated.size)
        assertNotEquals(updated[0].second, updated[1].second)

        // Failed update (dead/malformed view) is pruned cleanly
        val remaining = registry.refreshAll { view, _: TimeZone -> view === sfView }
        assertEquals(1, remaining)
        assertEquals(1, registry.activeCount())
    }
}
