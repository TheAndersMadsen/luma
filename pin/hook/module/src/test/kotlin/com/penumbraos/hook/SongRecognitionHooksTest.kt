package com.penumbraos.hook

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Ways the Pin's half of song recognition could fail, written before the code:
 *
 * 1. The recording is uploaded somewhere other than the Cosmos host this Pin
 *    was activated for (a plain-http, foreign-path, or credentialed setting).
 * 2. A muted or too-short recording is uploaded and the wearer is told no song
 *    matched.
 * 3. Text that is not Cosmos's own prefixed sentence becomes the observation
 *    the assistant speaks.
 * 4. The reason or the prefix drifts from Cosmos's (`assistant/intents.rs`
 *    `SONG_RECOGNITION_REASON`, `backends/music_recognition.rs`
 *    `OBSERVATION_PREFIX`), so the Pin never listens or its answer is dropped.
 * 5. The recording outgrows what Cosmos accepts (twelve seconds).
 */
class SongRecognitionHooksTest {
    @Test
    fun theRecordingGoesOnlyToTheActivatedCosmosHost() {
        assertEquals(
            "https://luma.example.com/device-music/v1/recognize",
            SongRecognitionHooks.recognitionEndpoint(
                "https://Luma.Example.com/device-status/v1/report",
            ),
        )
        for (setting in listOf(
            null,
            "",
            "http://luma.example.com/device-status/v1/report",
            "https://luma.example.com/device-status/v1/report?x=1",
            "https://luma.example.com/device-status/v1/report#x",
            "https://luma.example.com:8443/device-status/v1/report",
            "https://user@luma.example.com/device-status/v1/report",
            "https://luma.example.com/other",
            "https:///device-status/v1/report",
            "not a url",
        )) {
            assertNull(setting, SongRecognitionHooks.recognitionEndpoint(setting))
        }
    }

    @Test
    fun aMutedOrShortRecordingIsNotUploaded() {
        val sound = ByteArray(SongRecognitionHooks.MIN_RECORD_BYTES) { 1 }
        assertTrue(SongRecognitionHooks.isUsableRecording(sound))
        assertFalse(SongRecognitionHooks.isUsableRecording(ByteArray(sound.size)))
        assertFalse(SongRecognitionHooks.isUsableRecording(sound.copyOf(sound.size - 2)))
        assertFalse(SongRecognitionHooks.isUsableRecording(sound.copyOf(sound.size + 1)))
        assertFalse(SongRecognitionHooks.isUsableRecording(ByteArray(0)))
    }

    @Test
    fun onlyCosmosOwnSentenceBecomesTheObservation() {
        val sentence = "Song recognition: That is Warriors by Imagine Dragons."
        assertEquals(sentence, SongRecognitionHooks.acceptedObservation(sentence))
        for (text in listOf(
            "",
            "That is Warriors by Imagine Dragons.",
            "Song recognition: ",
            "Song recognition: one\ntwo",
            "Song recognition: " + "x".repeat(SongRecognitionHooks.MAX_OBSERVATION_CHARS),
        )) {
            assertNull(text, SongRecognitionHooks.acceptedObservation(text))
        }
        // The Pin's own failure sentences pass the same rule.
        assertEquals(
            SongRecognitionHooks.LISTEN_FAILED,
            SongRecognitionHooks.acceptedObservation(SongRecognitionHooks.LISTEN_FAILED),
        )
        assertEquals(
            SongRecognitionHooks.UPLOAD_FAILED,
            SongRecognitionHooks.acceptedObservation(SongRecognitionHooks.UPLOAD_FAILED),
        )
    }

    @Test
    fun theWireMatchesCosmos() {
        assertEquals("luma.identify-song", SongRecognitionHooks.REASON)
        assertEquals("Song recognition: ", SongRecognitionHooks.OBSERVATION_PREFIX)
        assertEquals(16_000, SongRecognitionHooks.SAMPLE_RATE_HZ)
        assertTrue(SongRecognitionHooks.RECORD_BYTES <= 12 * 16_000 * 2)
        assertTrue(SongRecognitionHooks.RECORD_BYTES >= SongRecognitionHooks.MIN_RECORD_BYTES)
    }
}
