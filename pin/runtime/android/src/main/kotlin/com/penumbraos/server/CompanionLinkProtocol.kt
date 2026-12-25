package com.penumbraos.server

import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject

/**
 * `luma-companion-v1`: the session a paired phone app holds with Device
 * Services over Bluetooth Low Energy.
 *
 * INFERRED: stock has no phone companion. The stock Pin only bonds to an
 * iPhone as a client of Apple's notification service
 * (`humaneinternal.system.bluetooth.ANCSNotificationManager`), so this whole
 * protocol is Luma's own.
 *
 * Bluetooth bonding is not the trust boundary: the Pin has no pairing prompt
 * this app could answer, and "Just Works" pairing proves nothing about who
 * connected. Trust comes from a 32-byte pairing key the owner reads once from
 * the Pin over USB (`/api/companion/pairing`) and scans into the phone app.
 *
 * Wire, after fragment reassembly, one message is `[type][body]`:
 *
 * - `HELLO` (phone): `[version][client nonce, 16]`. Starts a new session and
 *   discards any earlier one on this connection.
 * - `HELLO_ACK` (Pin): `[server nonce, 16][HMAC-SHA256(key, label ‖ nonces), 32]`.
 *   The tag proves the Pin holds the key before the phone sends anything.
 * - `SEALED` (both): `[counter, 8][AES-256-GCM ciphertext ‖ tag]`. Each
 *   direction has its own HKDF-SHA256 key (salt: both nonces) and a counter
 *   that must be exactly the next one, so a message can be neither replayed,
 *   reordered, nor reflected. The phone proves it holds the key with its first
 *   sealed request; the Pin answers nothing sealed before that.
 * - `ERROR` (Pin): `[code]`. Unauthenticated, so it is only a hint to start
 *   over or pair again.
 *
 * Android-free so the whole session runs in JVM unit tests.
 */
internal object CompanionLinkProtocol {
    const val NAME = "luma-companion-v1"
    const val VERSION = 1
    const val KEY_BYTES = 32
    const val NONCE_BYTES = 16

    /** Largest reassembled message, either direction. */
    const val MAX_MESSAGE_BYTES = 16 * 1024

    /** ATT's minimum MTU is 23, which leaves 20 bytes for one packet. */
    const val MIN_PACKET_BYTES = 20

    const val TYPE_HELLO: Byte = 1
    const val TYPE_HELLO_ACK: Byte = 2
    const val TYPE_SEALED: Byte = 3
    const val TYPE_ERROR: Byte = 4

    const val ERROR_NOT_PAIRED: Byte = 1
    const val ERROR_AUTHENTICATION: Byte = 2
    const val ERROR_PROTOCOL: Byte = 3

    const val PACKET_MORE: Byte = 0
    const val PACKET_FINAL: Byte = 1

    private const val HMAC = "HmacSHA256"
    private const val TAG_BITS = 128
    private const val COUNTER_BYTES = 8
    private val HELLO_LABEL = "$NAME hello".toByteArray(StandardCharsets.US_ASCII)
    private val PHONE_KEY_LABEL = "$NAME phone".toByteArray(StandardCharsets.US_ASCII)
    private val PIN_KEY_LABEL = "$NAME pin".toByteArray(StandardCharsets.US_ASCII)
    private val PHONE_AAD = "$NAME/phone".toByteArray(StandardCharsets.US_ASCII)
    private val PIN_AAD = "$NAME/pin".toByteArray(StandardCharsets.US_ASCII)

    class Violation(message: String) : Exception(message)

    /** Splits one message into packets of at most [packetBytes], flag byte included. */
    fun fragment(message: ByteArray, packetBytes: Int): List<ByteArray> {
        require(message.isNotEmpty() && message.size <= MAX_MESSAGE_BYTES)
        require(packetBytes >= MIN_PACKET_BYTES)
        val chunk = packetBytes - 1
        val packets = ArrayList<ByteArray>((message.size + chunk - 1) / chunk)
        var offset = 0
        while (offset < message.size) {
            val length = minOf(chunk, message.size - offset)
            val packet = ByteArray(length + 1)
            packet[0] = if (offset + length == message.size) PACKET_FINAL else PACKET_MORE
            System.arraycopy(message, offset, packet, 1, length)
            packets += packet
            offset += length
        }
        return packets
    }

    /** Rebuilds messages from packets. A violation leaves it empty and reusable. */
    class Reassembler {
        private var buffer = ByteArray(0)

        fun accept(packet: ByteArray): ByteArray? {
            val flag = packet.firstOrNull()
            if (packet.size < 2 || (flag != PACKET_MORE && flag != PACKET_FINAL) ||
                buffer.size + packet.size - 1 > MAX_MESSAGE_BYTES
            ) {
                reset()
                throw Violation("malformed packet")
            }
            buffer += packet.copyOfRange(1, packet.size)
            if (flag == PACKET_MORE) return null
            return buffer.also { buffer = ByteArray(0) }
        }

        fun reset() {
            buffer = ByteArray(0)
        }
    }

    class SessionKeys(val phoneToPin: ByteArray, val pinToPhone: ByteArray)

    fun helloTag(key: ByteArray, clientNonce: ByteArray, serverNonce: ByteArray): ByteArray =
        hmac(key, HELLO_LABEL, clientNonce, serverNonce)

    /** HKDF-SHA256 (RFC 5869) with both nonces as salt and one 32-byte block per direction. */
    fun deriveSessionKeys(
        key: ByteArray,
        clientNonce: ByteArray,
        serverNonce: ByteArray,
    ): SessionKeys {
        val pseudorandomKey = hmac(clientNonce + serverNonce, key)
        return SessionKeys(
            phoneToPin = hmac(pseudorandomKey, PHONE_KEY_LABEL, byteArrayOf(1)),
            pinToPhone = hmac(pseudorandomKey, PIN_KEY_LABEL, byteArrayOf(1)),
        )
    }

    fun seal(key: ByteArray, fromPhone: Boolean, counter: Long, plaintext: ByteArray): ByteArray {
        val cipher = cipher(Cipher.ENCRYPT_MODE, key, fromPhone, counter)
        return ByteBuffer.allocate(1 + COUNTER_BYTES + plaintext.size + TAG_BITS / 8)
            .put(TYPE_SEALED)
            .putLong(counter)
            .put(cipher.doFinal(plaintext))
            .array()
    }

    /** Opens a `SEALED` message that carries exactly [expectedCounter], or returns null. */
    fun open(
        key: ByteArray,
        fromPhone: Boolean,
        expectedCounter: Long,
        message: ByteArray,
    ): ByteArray? {
        if (message.size < 1 + COUNTER_BYTES + TAG_BITS / 8 || message[0] != TYPE_SEALED) return null
        if (ByteBuffer.wrap(message, 1, COUNTER_BYTES).long != expectedCounter) return null
        return try {
            cipher(Cipher.DECRYPT_MODE, key, fromPhone, expectedCounter)
                .doFinal(message, 1 + COUNTER_BYTES, message.size - 1 - COUNTER_BYTES)
        } catch (_: Exception) {
            null
        }
    }

    fun error(code: Byte): ByteArray = byteArrayOf(TYPE_ERROR, code)

    private fun cipher(mode: Int, key: ByteArray, fromPhone: Boolean, counter: Long): Cipher {
        val nonce = ByteBuffer.allocate(12).putInt(0).putLong(counter).array()
        return Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, nonce))
            updateAAD(if (fromPhone) PHONE_AAD else PIN_AAD)
        }
    }

    private fun hmac(key: ByteArray, vararg parts: ByteArray): ByteArray {
        val mac = Mac.getInstance(HMAC)
        mac.init(SecretKeySpec(key, HMAC))
        parts.forEach(mac::update)
        return mac.doFinal()
    }

    fun constantTimeEquals(left: ByteArray, right: ByteArray): Boolean =
        MessageDigest.isEqual(left, right)
}

/**
 * The Pin's half of one connection's session. [receive] takes one reassembled
 * message and returns the one message to send back, if any.
 *
 * The pairing key is read again for every `HELLO`, so pairing again or
 * unpairing over USB takes effect on the next session without a restart.
 */
internal class CompanionLinkSession(
    private val pairingKey: () -> ByteArray?,
    private val randomBytes: (Int) -> ByteArray,
    private val handle: (JSONObject) -> JSONObject,
) {
    private var keys: CompanionLinkProtocol.SessionKeys? = null
    private var receiveCounter = 0L
    private var sendCounter = 0L

    val established: Boolean
        get() = keys != null

    fun receive(message: ByteArray): ByteArray? = when (message.firstOrNull()) {
        CompanionLinkProtocol.TYPE_HELLO -> hello(message)
        CompanionLinkProtocol.TYPE_SEALED -> sealed(message)
        else -> fail(CompanionLinkProtocol.ERROR_PROTOCOL)
    }

    fun reset() {
        keys = null
        receiveCounter = 0
        sendCounter = 0
    }

    private fun hello(message: ByteArray): ByteArray {
        reset()
        if (message.size != 2 + CompanionLinkProtocol.NONCE_BYTES ||
            message[1].toInt() != CompanionLinkProtocol.VERSION
        ) {
            return CompanionLinkProtocol.error(CompanionLinkProtocol.ERROR_PROTOCOL)
        }
        val key = pairingKey()?.takeIf { it.size == CompanionLinkProtocol.KEY_BYTES }
            ?: return CompanionLinkProtocol.error(CompanionLinkProtocol.ERROR_NOT_PAIRED)
        val clientNonce = message.copyOfRange(2, message.size)
        val serverNonce = randomBytes(CompanionLinkProtocol.NONCE_BYTES)
        check(serverNonce.size == CompanionLinkProtocol.NONCE_BYTES)
        keys = CompanionLinkProtocol.deriveSessionKeys(key, clientNonce, serverNonce)
        return byteArrayOf(CompanionLinkProtocol.TYPE_HELLO_ACK) + serverNonce +
            CompanionLinkProtocol.helloTag(key, clientNonce, serverNonce)
    }

    private fun sealed(message: ByteArray): ByteArray {
        val session = keys ?: return fail(CompanionLinkProtocol.ERROR_AUTHENTICATION)
        val plaintext = CompanionLinkProtocol.open(
            session.phoneToPin,
            fromPhone = true,
            expectedCounter = receiveCounter,
            message = message,
        ) ?: return fail(CompanionLinkProtocol.ERROR_AUTHENTICATION)
        receiveCounter += 1

        val response = try {
            handle(JSONObject(String(plaintext, StandardCharsets.UTF_8)))
        } catch (_: Exception) {
            CompanionLinkRequests.failure(null, CompanionLinkRequests.ERROR_INVALID)
        }
        val sealed = CompanionLinkProtocol.seal(
            session.pinToPhone,
            fromPhone = false,
            counter = sendCounter,
            plaintext = response.toString().toByteArray(StandardCharsets.UTF_8),
        )
        if (sealed.size > CompanionLinkProtocol.MAX_MESSAGE_BYTES) {
            return fail(CompanionLinkProtocol.ERROR_PROTOCOL)
        }
        sendCounter += 1
        return sealed
    }

    private fun fail(code: Byte): ByteArray {
        reset()
        return CompanionLinkProtocol.error(code)
    }
}

/** What a paired phone may ask the Pin for. Everything else is refused. */
internal object CompanionLinkRequests {
    const val ERROR_INVALID = "invalid_request"
    const val ERROR_UNKNOWN_OPERATION = "unknown_operation"
    const val ERROR_UNAVAILABLE = "unavailable"

    private val TEMPERATURE_UNITS = setOf("celsius", "fahrenheit")

    interface Backend {
        /** Battery and booster state, read on the Pin. */
        fun status(): JSONObject

        /** The Pin's display preferences, or null when Device Services cannot answer. */
        fun preferences(): JSONObject?

        /** Saves validated preferences and returns the stored ones, or null on failure. */
        fun updatePreferences(preferences: JSONObject): JSONObject?
    }

    fun handle(request: JSONObject, backend: Backend): JSONObject {
        val id = (request.opt("id") as? Int)?.takeIf { it >= 0 }
            ?: return failure(null, ERROR_INVALID)
        return when (request.opt("op")) {
            "status" -> success(id, backend.status())
            "preferences.get" ->
                backend.preferences()?.let { success(id, it) } ?: failure(id, ERROR_UNAVAILABLE)
            "preferences.set" -> {
                val preferences = validPreferences(request.opt("preferences"))
                    ?: return failure(id, ERROR_INVALID)
                backend.updatePreferences(preferences)?.let { success(id, it) }
                    ?: failure(id, ERROR_UNAVAILABLE)
            }
            else -> failure(id, ERROR_UNKNOWN_OPERATION)
        }
    }

    /** Only known keys with known values; an empty or unknown change is refused whole. */
    private fun validPreferences(value: Any?): JSONObject? {
        val source = value as? JSONObject ?: return null
        if (source.length() == 0) return null
        val accepted = JSONObject()
        for (key in source.keys()) {
            when (key) {
                "temperature_unit" -> {
                    val unit = source.opt(key) as? String ?: return null
                    if (unit !in TEMPERATURE_UNITS) return null
                    accepted.put(key, unit)
                }
                else -> return null
            }
        }
        return accepted
    }

    private fun success(id: Int, result: JSONObject): JSONObject =
        JSONObject().put("id", id).put("ok", true).put("result", result)

    fun failure(id: Int?, error: String): JSONObject =
        JSONObject().put("id", id ?: JSONObject.NULL).put("ok", false).put("error", error)
}
