package com.penumbraos.hook

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Failure modes pinned for Tickle MusicScroller deep hooks and cross-process
 * MusicHooks playback state sync:
 * 1. Stock MusicScroller hardcodes 10 Pulp Fiction / Kill Bill demo tracks;
 *    none may ever appear in the live Tickle scroller.
 * 2. Stock MusicScroller.onStart(THUMB) only flips a local icon and never
 *    routes real music actions (Pause/Resume/PlayFeatured/PlayFavorites/PlayMusic).
 * 3. Rapid long-press scroll ticks must not flood Central with skip RPCs.
 * 4. Cross-process snapshot encoding/parsing must be bounded, sanitized,
 *    signature-permission-guarded, and resilient to corrupt/oversized payloads.
 * 5. Play/Pause icon StackView must stay synchronized with real playback state.
 */
class TickleMusicHooksTest {
    @Test
    fun `empty or unavailable music snapshot yields real actionable cards and zero Tarantino stubs`() {
        val forbidden = listOf(
            "Misirlou",
            "Pulp Fiction",
            "Reservoir Dogs",
            "Kill Bill",
            "Django",
            "Dick Dale",
            "Chuck Berry",
        )
        val entries = buildTickleMusicEntries(null)
        assertEquals(3, entries.size)
        assertEquals(TickleMusicEntryKind.PLAY_FEATURED, entries[0].kind)
        assertEquals(TickleMusicEntryKind.PLAY_FAVORITES, entries[1].kind)
        assertEquals(TickleMusicEntryKind.OPEN_MUSIC, entries[2].kind)

        for (entry in entries) {
            val combined = "${entry.title} ${entry.album} ${entry.artists.joinToString(" ")}"
            for (demo in forbidden) {
                assertFalse("Demo text leaked: $demo", combined.contains(demo, ignoreCase = true))
            }
        }
    }

    @Test
    fun `active playback snapshot builds real queue items followed by Open Music`() {
        val snapshot = TickleMusicSnapshot(
            isPlaying = true,
            currentIndex = 0,
            tracks = listOf(
                TickleMusicTrack("Starlight", "Black Holes and Revelations", listOf("Muse")),
                TickleMusicTrack("Time Is Running Out", "Absolution", listOf("Muse")),
            ),
        )
        val entries = buildTickleMusicEntries(snapshot)
        assertEquals(3, entries.size)
        assertEquals(TickleMusicEntryKind.ACTIVE_TRACK, entries[0].kind)
        assertEquals("Starlight", entries[0].title)
        assertEquals(TickleMusicEntryKind.QUEUE_TRACK, entries[1].kind)
        assertEquals("Time Is Running Out", entries[1].title)
        assertEquals(TickleMusicEntryKind.OPEN_MUSIC, entries[2].kind)
    }

    @Test
    fun `snapshot json encode and parse round trip sanitizes bounds and rejects corrupt payloads`() {
        val oversizedTracks = (1..25).map { idx ->
            TickleMusicTrack(
                title = "Track $idx " + "a".repeat(300) + "\n\r\t",
                album = "Album $idx",
                artists = listOf("Artist $idx", "Guest $idx"),
            )
        }
        val encoded = TickleMusicSnapshotCodec.encode(
            TickleMusicSnapshot(
                isPlaying = true,
                currentIndex = 1,
                tracks = oversizedTracks,
            ),
        )
        val decoded = TickleMusicSnapshotCodec.parse(encoded)
        assertNotNull(decoded)
        assertTrue(decoded!!.isPlaying)
        assertEquals(1, decoded.currentIndex)
        assertEquals(TickleMusicSnapshotCodec.MAX_TRACKS, decoded.tracks.size)
        assertTrue(decoded.tracks[0].title.length <= TickleMusicSnapshotCodec.MAX_FIELD_CHARS)
        assertFalse(decoded.tracks[0].title.contains('\n'))
        assertFalse(decoded.tracks[0].title.contains('\r'))

        assertNull(TickleMusicSnapshotCodec.parse(null))
        assertNull(TickleMusicSnapshotCodec.parse(""))
        assertNull(TickleMusicSnapshotCodec.parse("{not-json"))
        assertNull(TickleMusicSnapshotCodec.parse("x".repeat(TickleMusicSnapshotCodec.MAX_PAYLOAD_BYTES + 1)))
    }

    @Test
    fun `thumb commands dispatch real playback actions matching focused item`() {
        val active = TickleMusicEntry(
            title = "Starlight",
            album = "Black Holes",
            artists = listOf("Muse"),
            kind = TickleMusicEntryKind.ACTIVE_TRACK,
        )
        val queued = TickleMusicEntry(
            title = "Supermassive Black Hole",
            album = "Black Holes",
            artists = listOf("Muse"),
            kind = TickleMusicEntryKind.QUEUE_TRACK,
        )
        val featured = TickleMusicEntry("Play Featured", "", listOf("Your music service"), TickleMusicEntryKind.PLAY_FEATURED)
        val favorites = TickleMusicEntry("Play Favorites", "", listOf("Your saved tracks"), TickleMusicEntryKind.PLAY_FAVORITES)
        val openMusic = TickleMusicEntry("Open Music", "", listOf("Full player & queue"), TickleMusicEntryKind.OPEN_MUSIC)

        assertEquals(TickleMusicCommand.Pause, resolveMusicThumbCommand(active, isCurrentlyPlaying = true))
        assertEquals(TickleMusicCommand.Resume, resolveMusicThumbCommand(active, isCurrentlyPlaying = false))
        assertEquals(
            TickleMusicCommand.PlayTrack("Supermassive Black Hole", "Muse"),
            resolveMusicThumbCommand(queued, isCurrentlyPlaying = true),
        )
        assertEquals(TickleMusicCommand.PlayFeatured, resolveMusicThumbCommand(featured, isCurrentlyPlaying = false))
        assertEquals(TickleMusicCommand.PlayFavorites, resolveMusicThumbCommand(favorites, isCurrentlyPlaying = false))
        assertEquals(TickleMusicCommand.LaunchMusicApp, resolveMusicThumbCommand(openMusic, isCurrentlyPlaying = true))
    }

    @Test
    fun `step navigation skips real tracks only on discrete step between real tracks`() {
        val active = TickleMusicEntry("A", "", listOf("X"), TickleMusicEntryKind.ACTIVE_TRACK)
        val next = TickleMusicEntry("B", "", listOf("X"), TickleMusicEntryKind.QUEUE_TRACK)
        val openMusic = TickleMusicEntry("Open Music", "", listOf("Full player"), TickleMusicEntryKind.OPEN_MUSIC)

        assertEquals(
            TickleMusicCommand.NextTrack,
            resolveMusicStepCommand(from = active, to = next, delta = 1, wasLongPress = false),
        )
        assertEquals(
            TickleMusicCommand.PreviousTrack,
            resolveMusicStepCommand(from = active, to = next, delta = -1, wasLongPress = false),
        )
        assertEquals(
            TickleMusicCommand.None,
            resolveMusicStepCommand(from = active, to = next, delta = 1, wasLongPress = true),
        )
        assertEquals(
            TickleMusicCommand.None,
            resolveMusicStepCommand(from = active, to = openMusic, delta = 1, wasLongPress = false),
        )
    }

    @Test
    fun `play pause stack sync flips only when displayed icon disagrees with playback state`() {
        assertTrue(shouldAdvancePlayPauseStack(showingPauseIcon = false, isPlaying = true))
        assertTrue(shouldAdvancePlayPauseStack(showingPauseIcon = true, isPlaying = false))
        assertFalse(shouldAdvancePlayPauseStack(showingPauseIcon = true, isPlaying = true))
        assertFalse(shouldAdvancePlayPauseStack(showingPauseIcon = false, isPlaying = false))
    }

    @Test
    fun `cross process broadcast uses stock signature permission in both MusicHooks and TickleMusicHooks`() {
        val musicHooks = sourceFile("src/main/kotlin/com/penumbraos/hook/MusicHooks.kt").readText()
        val tickleMusic = sourceFile("src/main/kotlin/com/penumbraos/hook/TickleMusicHooks.kt").readText()

        assertTrue(musicHooks.contains("TickleMusicStatePublisher.install(cl)"))
        assertTrue(tickleMusic.contains("humane.permission.RECEIVE_SIGNATURE_BROADCAST"))
    }

    private fun sourceFile(relativePath: String): File {
        val candidates = listOf(File(relativePath), File("hook/module", relativePath))
        return candidates.firstOrNull { it.isFile }
            ?: throw AssertionError("Missing source contract file: $relativePath")
    }
}
