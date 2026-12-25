package com.penumbraos.hook

import android.content.Context
import android.media.AudioRecord
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.util.Log
import de.robv.android.xposed.XC_MethodHook
import de.robv.android.xposed.XposedBridge
import java.net.URI
import java.net.URL
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

/**
 * "What song is this": the Pin listens to the room and asks Cosmos.
 *
 * INFERRED, a Luma addition. Stock firmware 45.20 has no song recognition.
 * Stock `CentralActionHandler.resolve(PlaySoundAction)` does nothing but answer
 * "Ai Pin played a sound because <Reason>", so Cosmos sends `PlaySound` with
 * the one reason below as its listen step (`assistant/intents.rs`
 * `SONG_RECOGNITION_REASON`). Every other reason, including the ones stock
 * raises itself (`AppController`, `systemsoundplayed`), runs stock unchanged.
 *
 * For that reason only, this records what stock `Microphone` records (16 kHz
 * mono PCM16 from `VOICE_RECOGNITION`), signs it with the Pin's attestation key
 * as `DeviceStatusReporter` signs its report, uploads it to Cosmos, and answers
 * with Cosmos's sentence as a stock `ResponseObservation`, which is not final,
 * so the assistant speaks it. The recording is held in memory and never
 * written. Any failure answers with a fixed sentence; a failure to build that
 * answer falls through to stock.
 */
object SongRecognitionHooks {
    private const val TAG = "LumaCompatibility"
    private const val CENTRAL_ACTION_HANDLER =
        "humaneinternal.system.intent.CentralActionHandler"
    private const val PLAY_SOUND_ACTION =
        "humaneinternal.system.intent.actions.system.PlaySoundAction"
    private const val RESPONSE_OBSERVATION =
        "humaneinternal.system.intent.observations.system.ResponseObservation"
    private const val STATUS_ENDPOINT_SETTING = "penumbra_cosmos_device_status_endpoint"

    internal const val REASON = "luma.identify-song"
    internal const val OBSERVATION_PREFIX = "Song recognition: "
    internal const val LISTEN_FAILED = OBSERVATION_PREFIX + "I could not listen just now."
    internal const val UPLOAD_FAILED =
        OBSERVATION_PREFIX + "I could not reach the song recognition service."

    // Stock Microphone: source 6 (VOICE_RECOGNITION), 16 kHz, mask 16 (mono),
    // encoding 2 (PCM16).
    private const val AUDIO_SOURCE = 6
    internal const val SAMPLE_RATE_HZ = 16_000
    private const val CHANNEL_MASK = 16
    private const val ENCODING = 2
    private const val BYTES_PER_SECOND = SAMPLE_RATE_HZ * 2

    // Stock AiMic allows an action 25 seconds: six to listen, at most fourteen
    // to ask.
    internal const val RECORD_BYTES = 6 * BYTES_PER_SECOND
    internal const val MIN_RECORD_BYTES = 2 * BYTES_PER_SECOND
    private const val RECORD_DEADLINE_MS = 8_000L
    private const val CONNECT_TIMEOUT_MS = 4_000
    private const val READ_TIMEOUT_MS = 10_000
    private const val MAX_RESPONSE_BYTES = 4 * 1024
    internal const val MAX_OBSERVATION_CHARS = 400

    private val listening = AtomicBoolean(false)

    fun install(cl: ClassLoader) {
        try {
            val handlerClass = Class.forName(CENTRAL_ACTION_HANDLER, false, cl)
            val actionClass = Class.forName(PLAY_SOUND_ACTION, false, cl)
            val resolve = handlerClass.getDeclaredMethod("resolve", actionClass).apply {
                isAccessible = true
            }
            val reason = actionClass.getMethod("reason")
            val identifier = actionClass.getMethod("identifier")
            val observation = Class.forName(RESPONSE_OBSERVATION, false, cl)
                .getDeclaredConstructor(UUID::class.java, String::class.java)
                .apply { isAccessible = true }

            XposedBridge.hookMethod(resolve, object : XC_MethodHook() {
                override fun beforeHookedMethod(param: MethodHookParam) {
                    try {
                        val action = param.args[0] ?: return
                        if (reason.invoke(action) != REASON) return
                        // Stock Switchboard resolves on its executor. Never
                        // record or wait on the UI thread.
                        if (Looper.myLooper() === Looper.getMainLooper()) return
                        val context = currentApplication() ?: return
                        param.result = observation.newInstance(
                            identifier.invoke(action) as UUID,
                            listenAndAsk(context),
                        )
                    } catch (error: Throwable) {
                        Log.w(TAG, "  Song recognition unavailable (${error.javaClass.simpleName})")
                    }
                }
            })
            Log.w(TAG, "  Installed song recognition for PlaySound($REASON)")
        } catch (error: Throwable) {
            Log.e(TAG, "  Failed to install song recognition: ${error.javaClass.simpleName}")
        }
    }

    private fun listenAndAsk(context: Context): String {
        if (!listening.compareAndSet(false, true)) return LISTEN_FAILED
        try {
            val endpoint = recognitionEndpoint(
                Settings.Global.getString(context.contentResolver, STATUS_ENDPOINT_SETTING),
            ) ?: return UPLOAD_FAILED
            val pcm = runCatching { record() }
                .onFailure { Log.w(TAG, "  Song recording failed (${it.javaClass.simpleName})") }
                .getOrNull()
                ?.takeIf(::isUsableRecording)
                ?: return LISTEN_FAILED
            return runCatching { ask(endpoint, pcm) }
                .onFailure { Log.w(TAG, "  Song upload failed (${it.javaClass.simpleName})") }
                .getOrNull()
                ?.let(::acceptedObservation)
                ?: UPLOAD_FAILED
        } finally {
            listening.set(false)
        }
    }

    /**
     * Cosmos's recognition endpoint, on the host this Pin was activated for.
     * Activation stores only the canonical status endpoint
     * (`CosmosActivationContract.canonicalDeviceStatusEndpoint`); anything else
     * in that setting gets no recording.
     */
    internal fun recognitionEndpoint(statusEndpoint: String?): String? {
        val parsed = runCatching { URI(statusEndpoint.orEmpty()) }.getOrNull() ?: return null
        val host = parsed.host?.lowercase(Locale.US) ?: return null
        if (parsed.scheme != "https" || parsed.path != "/device-status/v1/report" ||
            parsed.port != -1 || parsed.userInfo != null || parsed.query != null ||
            parsed.fragment != null
        ) return null
        return "https://$host/device-music/v1/recognize"
    }

    /** Long enough to match, and not the all-zero buffer of a muted microphone. */
    internal fun isUsableRecording(pcm: ByteArray): Boolean =
        pcm.size >= MIN_RECORD_BYTES && pcm.size % 2 == 0 && pcm.any { it != 0.toByte() }

    /** Only Cosmos's own single-line, prefixed sentence becomes the observation. */
    internal fun acceptedObservation(text: String): String? = text.takeIf {
        it.startsWith(OBSERVATION_PREFIX) && it.length > OBSERVATION_PREFIX.length &&
            it.length <= MAX_OBSERVATION_CHARS && it.none(Char::isISOControl)
    }

    private fun record(): ByteArray {
        val minimum = AudioRecord.getMinBufferSize(SAMPLE_RATE_HZ, CHANNEL_MASK, ENCODING)
        check(minimum > 0) { "Recording format is unsupported" }
        val recorder = AudioRecord(
            AUDIO_SOURCE,
            SAMPLE_RATE_HZ,
            CHANNEL_MASK,
            ENCODING,
            maxOf(minimum, BYTES_PER_SECOND),
        )
        try {
            check(recorder.state == AudioRecord.STATE_INITIALIZED) { "Microphone is unavailable" }
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                "Microphone is busy"
            }
            val pcm = ByteArray(RECORD_BYTES)
            val deadline = SystemClock.elapsedRealtime() + RECORD_DEADLINE_MS
            var filled = 0
            while (filled < pcm.size && SystemClock.elapsedRealtime() < deadline) {
                val read = recorder.read(pcm, filled, pcm.size - filled)
                if (read <= 0) break
                filled += read
            }
            return pcm.copyOf(filled - filled % 2)
        } finally {
            runCatching { recorder.stop() }
            recorder.release()
        }
    }

    private fun ask(endpoint: String, pcm: ByteArray): String {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val alias = CosmosRemoteTransport.ATTESTATION_KEY_ALIAS
        val key = store.getKey(alias, null) as PrivateKey
        val certificate = checkNotNull(store.getCertificate(alias))
        val payload = JSONObject()
            .put("device_id", systemProperty("ro.boot.deviceid").lowercase(Locale.US))
            .put("recorded_at_epoch", System.currentTimeMillis() / 1000L)
            .put("sample_rate_hz", SAMPLE_RATE_HZ)
            .put("pcm_b64", Base64.encodeToString(pcm, Base64.NO_WRAP))
            .toString()
        val signature = Signature.getInstance("SHA256withECDSA").run {
            initSign(key)
            update(payload.toByteArray(Charsets.UTF_8))
            sign()
        }
        val body = JSONObject()
            .put("payload", payload)
            .put("certificate_der", Base64.encodeToString(certificate.encoded, Base64.NO_WRAP))
            .put("signature_der", Base64.encodeToString(signature, Base64.NO_WRAP))
            .toString()
            .toByteArray(Charsets.UTF_8)

        val connection = (URL(endpoint).openConnection() as HttpsURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            doOutput = true
            instanceFollowRedirects = false
            setFixedLengthStreamingMode(body.size)
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("User-Agent", "Luma-SongRecognition/1")
        }
        try {
            connection.outputStream.use { it.write(body) }
            check(connection.responseCode == 200) { "Cosmos refused the recording" }
            val response = connection.inputStream.use { input ->
                val buffer = ByteArray(MAX_RESPONSE_BYTES + 1)
                var filled = 0
                while (filled < buffer.size) {
                    val read = input.read(buffer, filled, buffer.size - filled)
                    if (read < 0) break
                    filled += read
                }
                check(filled <= MAX_RESPONSE_BYTES) { "Cosmos answered too much" }
                String(buffer, 0, filled, Charsets.UTF_8)
            }
            return JSONObject(response).getString("observation")
        } finally {
            connection.disconnect()
        }
    }

    private fun currentApplication(): Context? = runCatching {
        Class.forName("android.app.ActivityThread")
            .getMethod("currentApplication")
            .invoke(null) as? Context
    }.getOrNull()

    private fun systemProperty(name: String): String =
        Class.forName("android.os.SystemProperties")
            .getMethod("get", String::class.java)
            .invoke(null, name) as? String ?: ""
}
