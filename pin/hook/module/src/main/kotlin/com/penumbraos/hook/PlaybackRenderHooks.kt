package com.penumbraos.hook

import android.util.Log
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge

/**
 * Lets the stock music playback screen render once per displayed second
 * instead of ten times a second.
 *
 * Stock `humane.experience.music.ui.views.PlaybackView.updateProgress` polls
 * `MediaManager.currentProgress()` behind a 100 ms gate
 * (`shouldUpdateProgress`) and hands each new snapshot to
 * `setPlayerProgress`, its only caller. `updateWheelProgress` then moves
 * `humane.ui.SeekWheelView.setTrackProgress`, which calls `setNeedsDrawing()`
 * on every change, so the Laser Ink screen takes a render pass about 10 times
 * a second for the whole time music shows. The elapsed clock
 * (`TrackInfoView.setElapsedTime`) shows whole seconds, and its
 * `LabelView.setLabelStringWithCause` ignores an unchanged string.
 *
 * Applying only snapshots that change the displayed second, or the track,
 * keeps the stock 100 ms poll and its clock precision, and moves the wheel
 * once a second. Measured on the owner's Pin (2026-12-11), this screen drew
 * 23 fps and the music app alone used 44% of one core during playback.
 * The once-a-second wheel is a Luma power choice, not stock behaviour
 * (INFERRED: stock never documented why it chose 100 ms).
 *
 * Without the stock class, method, or field (another firmware) nothing is
 * hooked and stock behaviour stays.
 */
object PlaybackRenderHooks {
    private const val TAG = "LumaCompatibility"
    private const val PLAYBACK_VIEW = "humane.experience.music.ui.views.PlaybackView"
    private const val PLAYBACK_PROGRESS = "humane.experience.music.playback.MediaPlaybackProgress"
    private const val DISPLAYED_UNIT_MS = 1_000L

    fun install(cl: ClassLoader) {
        try {
            val view = cl.loadClass(PLAYBACK_VIEW)
            val progressType = cl.loadClass(PLAYBACK_PROGRESS)
            val applied = view.getDeclaredField("mPlayerProgress").apply { isAccessible = true }
            val item = progressType.getDeclaredMethod("playbackMediaItem")
            val elapsed = progressType.getDeclaredMethod("elapsedTimeMillis")
            val setter = view.getDeclaredMethod("setPlayerProgress", progressType).apply { isAccessible = true }
            XposedBridge.hookMethod(setter, object : XC_MethodHook() {
                override fun beforeHookedMethod(param: MethodHookParam) {
                    try {
                        val next = param.args[0] ?: return
                        val current = applied.get(param.thisObject) ?: return
                        val unchanged = !changesDisplay(
                            item.invoke(current),
                            elapsed.invoke(current) as Long,
                            item.invoke(next),
                            elapsed.invoke(next) as Long,
                        )
                        if (unchanged) param.result = null
                    } catch (_: Throwable) {
                        // Fail open: stock applies the snapshot.
                    }
                }
            })
            Log.w(TAG, "  Hooked PlaybackView.setPlayerProgress() (one render per displayed second)")
        } catch (error: Throwable) {
            Log.w(TAG, "  Playback render hook unavailable: ${error.javaClass.simpleName}: ${error.message}")
        }
    }

    /**
     * Whether a progress snapshot changes what the playback screen shows: a
     * different track (by identity, as stock `setPlayerProgress` compares
     * snapshots), or a different whole elapsed second, which moves the clock.
     */
    internal fun changesDisplay(
        currentItem: Any?,
        currentElapsedMs: Long,
        nextItem: Any?,
        nextElapsedMs: Long,
    ): Boolean = currentItem !== nextItem ||
        Math.floorDiv(currentElapsedMs, DISPLAYED_UNIT_MS) != Math.floorDiv(nextElapsedMs, DISPLAYED_UNIT_MS)
}
