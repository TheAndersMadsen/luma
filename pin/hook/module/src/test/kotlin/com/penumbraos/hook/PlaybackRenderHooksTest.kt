package com.penumbraos.hook

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Failure modes for coalescing the stock music playback screen's progress
 * redraws (`PlaybackRenderHooks`). The stock loop applies a fresh progress
 * snapshot every 100 ms; each one moves the seek wheel and forces a render
 * pass, so the Laser Ink music screen renders about 10 times a second even when
 * nothing the wearer reads has changed.
 *
 * 1. A skipped update hides a change the wearer sees: a new track, a seek, a
 *    restart of the same track, or the first progress after the screen
 *    appears. The elapsed clock or the wheel would then show stale values.
 * 2. The clock lags or skips a second. It must still change within one stock
 *    100 ms poll of each whole second, as stock does.
 * 3. Negative or boundary elapsed times (999 to 1000 ms, -1 to 0 ms) compare
 *    by truncation instead of by whole displayed second.
 * 4. A firmware with a renamed class, method, or field crashes the music app
 *    instead of leaving stock behaviour in place.
 * 5. The hook replaces the stock gate or calls back into stock code, changing
 *    more than whether one snapshot is applied.
 * 6. Another firmware build changes what the hook relies on: the single caller
 *    of `setPlayerProgress`, whole-second clock text, and a wheel that redraws
 *    on every progress change.
 */
class PlaybackRenderHooksTest {
    private val track = Any()
    private val nextTrack = Any()

    @Test
    fun `a snapshot within the same displayed second of the same track is skipped`() {
        assertFalse(PlaybackRenderHooks.changesDisplay(track, 61_000, track, 61_100))
        assertFalse(PlaybackRenderHooks.changesDisplay(track, 61_000, track, 61_999))
        assertFalse(PlaybackRenderHooks.changesDisplay(track, 61_900, track, 61_100))
        assertFalse(PlaybackRenderHooks.changesDisplay(null, 0, null, 400))
    }

    @Test
    fun `a new displayed second applies at the first poll that reaches it`() {
        assertTrue(PlaybackRenderHooks.changesDisplay(track, 999, track, 1_000))
        assertTrue(PlaybackRenderHooks.changesDisplay(track, 61_950, track, 62_010))
        assertTrue(PlaybackRenderHooks.changesDisplay(track, -1, track, 0))
    }

    @Test
    fun `a new track, a seek, or a restart always applies`() {
        assertTrue(PlaybackRenderHooks.changesDisplay(track, 61_000, nextTrack, 61_000))
        assertTrue(PlaybackRenderHooks.changesDisplay(null, 0, track, 0))
        assertTrue(PlaybackRenderHooks.changesDisplay(track, 0, null, 0))
        assertTrue(PlaybackRenderHooks.changesDisplay(track, 61_000, track, 12_000))
        assertTrue(PlaybackRenderHooks.changesDisplay(track, 239_500, track, 0))
        assertTrue(PlaybackRenderHooks.changesDisplay(track, 12_000, track, 95_000))
    }

    @Test
    fun `the hook only skips one stock call and fails open`() {
        val source = sourceFile(
            "src/main/kotlin/com/penumbraos/hook/PlaybackRenderHooks.kt",
        ).readText()
        val music = sourceFile(
            "src/main/kotlin/com/penumbraos/hook/MusicHooks.kt",
        ).readText()

        assertTrue(source.contains("\"humane.experience.music.ui.views.PlaybackView\""))
        assertTrue(source.contains("\"setPlayerProgress\""))
        assertTrue(source.contains("\"mPlayerProgress\""))
        assertFalse(source.contains("\"shouldUpdateProgress\""))
        assertFalse(source.contains("callMethod"))
        assertFalse(source.contains("invokeOriginalMethod"))
        assertTrue(source.contains("catch (error: Throwable)"))
        assertTrue(music.contains("PlaybackRenderHooks.install(cl)"))
    }

    @Test
    fun `reviewed stock music redraws the wheel on every 100 ms progress snapshot`() {
        StockReference.requireReviewedApk(
            "humane_music.apk",
            "0ad645216cdc2f3ade4f862405c010ba29ff955d42870c8bb61fc873c7ce846a",
        )
        val playback = StockReference.decompiled(
            "humane_music/sources/humane/experience/music/ui/views/PlaybackView.java",
            "b65051dd7340b36590d44f67607c65c091af0f31a8eeaa2c4b36aa618fb3faea",
        ).readText()
        val trackInfo = StockReference.decompiled(
            "humane_music/sources/humane/experience/music/ui/views/TrackInfoView.java",
            "20635a7a5a7e58e711f45b70cd9c62ed05fba60401d5ab45f799eb9acc3a9320",
        ).readText()
        val wheel = StockReference.decompiled(
            "humane_music/sources/humane/ui/SeekWheelView.java",
            "5f08f7362bf7033ca33306864adfb87e8be60147b603adda0c536207994a137f",
        ).readText()
        val progress = StockReference.decompiled(
            "humane_music/sources/humane/experience/music/playback/MediaPlaybackProgress.java",
            "9f08958067cf7992b81723171bf37d5df88269b01c022b90096af928e7999ca8",
        ).readText()

        // The 100 ms gate is the only caller, and each call applies a new snapshot.
        assertTrue(playback.contains("this.mLastProgressUpdateTs + 100"))
        assertTrue(playback.contains("setPlayerProgress(MediaManager.sharedInstance().currentProgress())"))
        assertTrue(playback.contains("if (mediaPlaybackProgress == this.mPlayerProgress)"))
        assertTrue(playback.contains("this.mSeekWheelView.setTrackProgress(d)"))
        assertTrue(playback.contains("this.mTrackInfoView.setElapsedTime(j)"))
        // The clock shows whole seconds; the wheel redraws on any change.
        assertTrue(trackInfo.contains("\"%d:%02d\""))
        assertTrue(wheel.contains("if (this.mTrackProgress != d)"))
        assertTrue(wheel.contains("setNeedsDrawing();"))
        // A snapshot is immutable, so the applied one still holds its own time.
        assertTrue(progress.contains("private final long mElapsedTimeMillis;"))
        assertTrue(progress.contains("private final MediaItem mPlaybackMediaItem;"))
    }

    private fun sourceFile(relativePath: String): File {
        val candidates = listOf(File(relativePath), File("hook/module", relativePath))
        return candidates.firstOrNull { it.isFile }
            ?: throw AssertionError("Missing playback render hook source: $relativePath")
    }
}
