import CryptoKit
import XCTest
@testable import LumaCompanionKit

/// The same independently computed vectors as the Pin's
/// `CompanionLinkProtocolTest.kt`, so the two halves agree byte for byte.
final class CompanionProtocolTests: XCTestCase {
    private let key = Data((0..<32).map { UInt8($0) })
    private let clientNonce = Data((0..<16).map { UInt8(0xa0 + $0) })
    private let serverNonce = Data((0..<16).map { UInt8(0x50 + $0) })
    private let statusRequest = Data(#"{"id":1,"op":"status"}"#.utf8)

    private var keys: CompanionProtocol.SessionKeys {
        CompanionProtocol.deriveSessionKeys(
            key: SymmetricKey(data: key),
            clientNonce: clientNonce,
            serverNonce: serverNonce
        )
    }

    private func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    private func helloAck(tagKey: Data? = nil) -> Data {
        Data([CompanionProtocol.typeHelloAck]) + serverNonce + CompanionProtocol.helloTag(
            key: SymmetricKey(data: tagKey ?? key),
            clientNonce: clientNonce,
            serverNonce: serverNonce
        )
    }

    func testWireMatchesTheReferenceVectors() throws {
        XCTAssertEqual(
            hex(CompanionProtocol.helloTag(
                key: SymmetricKey(data: key),
                clientNonce: clientNonce,
                serverNonce: serverNonce
            )),
            "e24d24e4146bca11cd2136d30b54655a9bbe54d0efb12d0af3283831f5f6df28"
        )
        XCTAssertEqual(
            hex(keys.phoneToPin.withUnsafeBytes { Data($0) }),
            "4a377af415f4c39b86e1af3717fc054e9b762ae05df59d199d0ded4cb0948439"
        )
        XCTAssertEqual(
            hex(keys.pinToPhone.withUnsafeBytes { Data($0) }),
            "9fedd0fac1742f2d10f43a4d1138395b63a4773f3c504833679f5465743f3f50"
        )
        var session = CompanionClientSession(pairingKey: key)
        XCTAssertEqual(
            hex(session.hello(nonce: clientNonce)),
            "0101a0a1a2a3a4a5a6a7a8a9aaabacadaeaf"
        )
        try session.acceptHelloAck(helloAck())
        XCTAssertEqual(
            hex(try session.seal(statusRequest)),
            "030000000000000000cefc21c09ba8430cef293cf1ed8b471fd21f16e2b2ec914854909aac70"
                + "2a1bba3c9af37887af"
        )
    }

    func testAPinWithoutTheKeyIsRefusedBeforeAnythingIsSent() {
        var session = CompanionClientSession(pairingKey: key)
        _ = session.hello(nonce: clientNonce)
        XCTAssertThrowsError(try session.acceptHelloAck(helloAck(tagKey: Data(repeating: 7, count: 32)))) {
            XCTAssertEqual($0 as? CompanionClientSession.Failure, .authentication)
        }
        XCTAssertFalse(session.established)
        XCTAssertThrowsError(try session.seal(statusRequest))
    }

    func testPinErrorsAndMalformedAcksAreTyped() {
        var session = CompanionClientSession(pairingKey: key)
        _ = session.hello(nonce: clientNonce)
        XCTAssertThrowsError(try session.acceptHelloAck(Data([4, 1]))) {
            XCTAssertEqual($0 as? CompanionClientSession.Failure, .notPaired)
        }
        XCTAssertThrowsError(try session.acceptHelloAck(helloAck().dropLast())) {
            XCTAssertEqual($0 as? CompanionClientSession.Failure, .protocol)
        }
    }

    func testRepliesOpenInOrderAndReplaysEndTheSession() throws {
        var session = CompanionClientSession(pairingKey: key)
        _ = session.hello(nonce: clientNonce)
        try session.acceptHelloAck(helloAck())
        let reply = try CompanionProtocol.seal(
            key: keys.pinToPhone,
            fromPhone: false,
            counter: 0,
            plaintext: Data(#"{"id":1,"ok":true,"result":{}}"#.utf8)
        )
        XCTAssertEqual(String(decoding: try session.open(reply), as: UTF8.self), #"{"id":1,"ok":true,"result":{}}"#)
        XCTAssertThrowsError(try session.open(reply))
        XCTAssertFalse(session.established)
    }

    func testAReflectedRequestDoesNotOpenAsAReply() throws {
        var session = CompanionClientSession(pairingKey: key)
        _ = session.hello(nonce: clientNonce)
        try session.acceptHelloAck(helloAck())
        let request = try session.seal(statusRequest)
        XCTAssertThrowsError(try session.open(request))
    }

    func testFragmentsRoundTripAndReassemblyIsBounded() throws {
        let message = Data((0..<1000).map { UInt8(truncatingIfNeeded: $0 * 31) })
        for packetBytes in [20, 21, 185, 512] {
            var reassembler = CompanionProtocol.Reassembler()
            let packets = CompanionProtocol.fragment(message, packetBytes: packetBytes)
            XCTAssertTrue(packets.allSatisfy { $0.count <= packetBytes })
            let rebuilt = try packets.compactMap { try reassembler.accept($0) }
            XCTAssertEqual(rebuilt, [message])
        }

        var reassembler = CompanionProtocol.Reassembler()
        XCTAssertThrowsError(try reassembler.accept(Data([1])))
        XCTAssertThrowsError(try reassembler.accept(Data([7, 1, 2])))
        let more = Data([0]) + Data(count: 511)
        XCTAssertThrowsError(try (0...(CompanionProtocol.maxMessageBytes / 511)).forEach { _ in
            _ = try reassembler.accept(more)
        })
        XCTAssertEqual(try reassembler.accept(Data([1, 1, 2])), Data([1, 2]))
    }

    func testPairingCodesAreExact() {
        let hexKey = String(repeating: "0f", count: 32)
        XCTAssertEqual(PairingCode(uri: "luma-pin://pair?v=1&key=\(hexKey)\n")?.key, Data(repeating: 0x0f, count: 32))
        XCTAssertNil(PairingCode(uri: "luma-pin://pair?v=2&key=\(hexKey)"))
        XCTAssertNil(PairingCode(uri: "luma-pin://pair?v=1&key=\(hexKey.uppercased())"))
        XCTAssertNil(PairingCode(uri: "luma-pin://pair?v=1&key=\(hexKey)00"))
        XCTAssertNil(PairingCode(uri: "https://example.com/?key=\(hexKey)"))
    }
}
