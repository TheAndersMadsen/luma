package com.penumbraos.server

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The ways the companion session can fail, written before the code:
 *
 * 1. A phone without the pairing key gets a sealed answer, or learns anything
 *    beyond "start over".
 * 2. An unpaired Pin (no key, or a damaged one) accepts a session.
 * 3. A captured sealed request is replayed, reordered, or reflected back and
 *    is accepted, in this session or a later one.
 * 4. A phone app built from the documented wire cannot interoperate, because
 *    the bytes differ from the reference vectors below.
 * 5. Unpairing or pairing again leaves an old session's key usable for a new
 *    handshake.
 * 6. A request names an operation or preference outside the reviewed set and
 *    reaches the backend.
 * 7. A peer makes the Pin buffer without bound, or a malformed packet wedges
 *    reassembly for the packets after it.
 *
 * The reference vectors were computed independently with Node's `crypto`.
 */
class CompanionLinkProtocolTest {
    private val key = ByteArray(32) { it.toByte() }
    private val clientNonce = ByteArray(16) { (0xa0 + it).toByte() }
    private val serverNonce = ByteArray(16) { (0x50 + it).toByte() }
    private val statusRequest = """{"id":1,"op":"status"}""".toByteArray()

    private class Backend : CompanionLinkRequests.Backend {
        var statusCalls = 0
        var saved: JSONObject? = null
        var available = true

        override fun status(): JSONObject {
            statusCalls += 1
            return JSONObject().put("battery", JSONObject().put("percent", 96))
        }

        override fun preferences(): JSONObject? =
            if (available) JSONObject().put("temperature_unit", "celsius") else null

        override fun updatePreferences(preferences: JSONObject): JSONObject? {
            if (!available) return null
            saved = preferences
            return preferences
        }
    }

    private fun session(
        backend: Backend = Backend(),
        pairingKey: () -> ByteArray? = { key },
    ) = CompanionLinkSession(pairingKey, { serverNonce.copyOf() }) {
        CompanionLinkRequests.handle(it, backend)
    }

    private fun hello(version: Int = 1) =
        byteArrayOf(CompanionLinkProtocol.TYPE_HELLO, version.toByte()) + clientNonce

    private fun keys() = CompanionLinkProtocol.deriveSessionKeys(key, clientNonce, serverNonce)

    private fun sealFromPhone(counter: Long, plaintext: ByteArray = statusRequest) =
        CompanionLinkProtocol.seal(keys().phoneToPin, fromPhone = true, counter, plaintext)

    private fun openFromPin(counter: Long, message: ByteArray): JSONObject =
        JSONObject(
            String(
                CompanionLinkProtocol.open(keys().pinToPhone, fromPhone = false, counter, message)!!,
            ),
        )

    private fun assertError(code: Byte, reply: ByteArray?) =
        assertArrayEquals(CompanionLinkProtocol.error(code), reply)

    @Test
    fun wireMatchesTheIndependentReferenceVectors() {
        assertEquals(
            "e24d24e4146bca11cd2136d30b54655a9bbe54d0efb12d0af3283831f5f6df28",
            CompanionLinkProtocol.helloTag(key, clientNonce, serverNonce).toHex(),
        )
        assertEquals(
            "4a377af415f4c39b86e1af3717fc054e9b762ae05df59d199d0ded4cb0948439",
            keys().phoneToPin.toHex(),
        )
        assertEquals(
            "9fedd0fac1742f2d10f43a4d1138395b63a4773f3c504833679f5465743f3f50",
            keys().pinToPhone.toHex(),
        )
        assertEquals(
            "030000000000000000cefc21c09ba8430cef293cf1ed8b471fd21f16e2b2ec914854909aac70" +
                "2a1bba3c9af37887af",
            sealFromPhone(0).toHex(),
        )
    }

    @Test
    fun pairedPhoneCompletesAHandshakeAndConsecutiveRequests() {
        val backend = Backend()
        val session = session(backend)

        val ack = session.receive(hello())!!
        assertEquals(1 + 16 + 32, ack.size)
        assertEquals(CompanionLinkProtocol.TYPE_HELLO_ACK, ack[0])
        assertArrayEquals(serverNonce, ack.copyOfRange(1, 17))
        assertArrayEquals(
            CompanionLinkProtocol.helloTag(key, clientNonce, serverNonce),
            ack.copyOfRange(17, 49),
        )

        val first = openFromPin(0, session.receive(sealFromPhone(0))!!)
        assertTrue(first.getBoolean("ok"))
        assertEquals(1, first.getInt("id"))
        assertEquals(96, first.getJSONObject("result").getJSONObject("battery").getInt("percent"))

        val second = openFromPin(1, session.receive(sealFromPhone(1))!!)
        assertTrue(second.getBoolean("ok"))
        assertEquals(2, backend.statusCalls)
    }

    @Test
    fun aPhoneWithoutTheKeyNeverReachesTheBackend() {
        val backend = Backend()
        val session = session(backend)
        session.receive(hello())

        val wrongKeys = CompanionLinkProtocol.deriveSessionKeys(
            ByteArray(32) { 7 },
            clientNonce,
            serverNonce,
        )
        val forged = CompanionLinkProtocol.seal(wrongKeys.phoneToPin, true, 0, statusRequest)
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(forged))
        assertFalse(session.established)
        // The failed attempt ended the session: even a correctly sealed request
        // now needs a new HELLO.
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(sealFromPhone(0)))
        assertEquals(0, backend.statusCalls)
    }

    @Test
    fun sealedBeforeHelloAndUnknownTypesAreRefused() {
        val backend = Backend()
        val session = session(backend)
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(sealFromPhone(0)))
        assertError(CompanionLinkProtocol.ERROR_PROTOCOL, session.receive(byteArrayOf(9, 1)))
        assertError(CompanionLinkProtocol.ERROR_PROTOCOL, session.receive(ByteArray(0)))
        assertError(CompanionLinkProtocol.ERROR_PROTOCOL, session.receive(hello(version = 2)))
        assertError(CompanionLinkProtocol.ERROR_PROTOCOL, session.receive(hello() + 0))
        assertEquals(0, backend.statusCalls)
    }

    @Test
    fun anUnpairedOrDamagedKeyRefusesTheHandshake() {
        assertError(
            CompanionLinkProtocol.ERROR_NOT_PAIRED,
            session(pairingKey = { null }).receive(hello()),
        )
        assertError(
            CompanionLinkProtocol.ERROR_NOT_PAIRED,
            session(pairingKey = { ByteArray(31) }).receive(hello()),
        )
    }

    @Test
    fun replayedReorderedAndReflectedMessagesAreRefused() {
        val backend = Backend()
        val session = session(backend)
        session.receive(hello())
        val request = sealFromPhone(0)
        val reply = session.receive(request)!!
        assertEquals(1, backend.statusCalls)

        // Replay of the request that was just accepted.
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(request))

        session.receive(hello())
        // Skipping ahead is reordering.
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(sealFromPhone(1)))

        session.receive(hello())
        // The Pin's own reply, sent back to it, is sealed for the other direction.
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(reply))
        assertEquals(1, backend.statusCalls)
    }

    @Test
    fun aRecordedRequestFailsInALaterSession() {
        val backend = Backend()
        var nonce = serverNonce
        val session = CompanionLinkSession({ key }, { nonce.copyOf() }) {
            CompanionLinkRequests.handle(it, backend)
        }
        session.receive(hello())
        val recorded = sealFromPhone(0)
        session.receive(recorded)

        nonce = ByteArray(16) { 0x11 }
        session.receive(hello())
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(recorded))
        assertEquals(1, backend.statusCalls)
    }

    @Test
    fun pairingAgainEndsTheOldKeyAtTheNextHandshake() {
        var current: ByteArray? = key
        val backend = Backend()
        val session = session(backend) { current }
        session.receive(hello())

        current = ByteArray(32) { 9 }
        session.receive(hello())
        assertError(CompanionLinkProtocol.ERROR_AUTHENTICATION, session.receive(sealFromPhone(0)))

        current = null
        assertError(CompanionLinkProtocol.ERROR_NOT_PAIRED, session.receive(hello()))
        assertEquals(0, backend.statusCalls)
    }

    @Test
    fun onlyReviewedOperationsAndPreferencesReachTheBackend() {
        val backend = Backend()
        fun ask(json: String) = CompanionLinkRequests.handle(JSONObject(json), backend)

        assertEquals("unknown_operation", ask("""{"id":1,"op":"settings.put"}""").getString("error"))
        assertEquals("invalid_request", ask("""{"op":"status"}""").getString("error"))
        assertEquals("invalid_request", ask("""{"id":-1,"op":"status"}""").getString("error"))
        assertEquals("invalid_request", ask("""{"id":"1","op":"status"}""").getString("error"))

        for (preferences in listOf(
            """{}""",
            """{"temperature_unit":"kelvin"}""",
            """{"temperature_unit":true}""",
            """{"temperature_unit":"celsius","admin_token":"x"}""",
        )) {
            val reply = ask("""{"id":2,"op":"preferences.set","preferences":$preferences}""")
            assertEquals("invalid_request", reply.getString("error"))
        }
        assertEquals(
            "invalid_request",
            ask("""{"id":2,"op":"preferences.set"}""").getString("error"),
        )
        assertNull(backend.saved)

        val saved = ask(
            """{"id":3,"op":"preferences.set","preferences":{"temperature_unit":"fahrenheit"}}""",
        )
        assertTrue(saved.getBoolean("ok"))
        assertEquals("fahrenheit", backend.saved!!.getString("temperature_unit"))
        assertEquals(1, backend.saved!!.length())

        backend.available = false
        assertEquals("unavailable", ask("""{"id":4,"op":"preferences.get"}""").getString("error"))
    }

    @Test
    fun aSealedMessageThatIsNotJsonAnswersInvalidInsideTheSession() {
        val session = session()
        session.receive(hello())
        val reply = openFromPin(0, session.receive(sealFromPhone(0, "not json".toByteArray()))!!)
        assertEquals("invalid_request", reply.getString("error"))
        assertTrue(session.established)
    }

    @Test
    fun fragmentsRoundTripAtTheSmallestAndLargerPacketSizes() {
        val message = ByteArray(1000) { (it * 31).toByte() }
        for (packetBytes in listOf(20, 21, 185, 512, 2000)) {
            val packets = CompanionLinkProtocol.fragment(message, packetBytes)
            assertTrue(packets.all { it.size <= packetBytes })
            val reassembler = CompanionLinkProtocol.Reassembler()
            val rebuilt = packets.mapNotNull(reassembler::accept)
            assertEquals(1, rebuilt.size)
            assertArrayEquals(message, rebuilt.single())
        }
    }

    @Test
    fun reassemblyIsBoundedAndRecoversAfterAMalformedPacket() {
        val reassembler = CompanionLinkProtocol.Reassembler()
        val more = byteArrayOf(CompanionLinkProtocol.PACKET_MORE) + ByteArray(511)
        assertThrows(CompanionLinkProtocol.Violation::class.java) {
            repeat(CompanionLinkProtocol.MAX_MESSAGE_BYTES / 511 + 1) { reassembler.accept(more) }
        }
        assertThrows(CompanionLinkProtocol.Violation::class.java) {
            reassembler.accept(byteArrayOf(CompanionLinkProtocol.PACKET_FINAL))
        }
        assertThrows(CompanionLinkProtocol.Violation::class.java) {
            reassembler.accept(byteArrayOf(7, 1, 2))
        }
        assertArrayEquals(
            byteArrayOf(1, 2),
            reassembler.accept(byteArrayOf(CompanionLinkProtocol.PACKET_FINAL, 1, 2)),
        )
    }

    private fun ByteArray.toHex(): String =
        joinToString(separator = "") { "%02x".format(it.toInt() and 0xff) }
}
