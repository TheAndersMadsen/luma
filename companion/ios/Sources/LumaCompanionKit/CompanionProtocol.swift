import CryptoKit
import Foundation

/// `luma-companion-v1`, the phone's half. The wire is specified in
/// `docs/companion.md`; the Pin's half is `CompanionLinkProtocol.kt`.
public enum CompanionProtocol {
    public static let name = "luma-companion-v1"
    public static let version: UInt8 = 1
    public static let keyBytes = 32
    public static let nonceBytes = 16
    public static let maxMessageBytes = 16 * 1024
    public static let minPacketBytes = 20

    public static let typeHello: UInt8 = 1
    public static let typeHelloAck: UInt8 = 2
    public static let typeSealed: UInt8 = 3
    public static let typeError: UInt8 = 4

    static let packetMore: UInt8 = 0
    static let packetFinal: UInt8 = 1
    private static let counterBytes = 8
    private static let tagBytes = 16

    public struct Violation: Error {}

    /// Splits one message into packets of at most `packetBytes`, flag byte included.
    public static func fragment(_ message: Data, packetBytes: Int) -> [Data] {
        precondition(!message.isEmpty && message.count <= maxMessageBytes)
        precondition(packetBytes >= minPacketBytes)
        let chunk = packetBytes - 1
        var packets: [Data] = []
        var offset = 0
        while offset < message.count {
            let length = min(chunk, message.count - offset)
            var packet = Data([offset + length == message.count ? packetFinal : packetMore])
            packet.append(message.subdata(in: (message.startIndex + offset)..<(message.startIndex + offset + length)))
            packets.append(packet)
            offset += length
        }
        return packets
    }

    /// Rebuilds messages from packets. A violation leaves it empty and reusable.
    public struct Reassembler {
        private var buffer = Data()

        public init() {}

        public mutating func accept(_ packet: Data) throws -> Data? {
            guard packet.count >= 2, let flag = packet.first,
                  flag == packetMore || flag == packetFinal,
                  buffer.count + packet.count - 1 <= maxMessageBytes
            else {
                buffer = Data()
                throw Violation()
            }
            buffer.append(packet.dropFirst())
            guard flag == packetFinal else { return nil }
            defer { buffer = Data() }
            return buffer
        }

        public mutating func reset() {
            buffer = Data()
        }
    }

    public struct SessionKeys {
        public let phoneToPin: SymmetricKey
        public let pinToPhone: SymmetricKey
    }

    public static func helloTag(key: SymmetricKey, clientNonce: Data, serverNonce: Data) -> Data {
        var mac = HMAC<SHA256>(key: key)
        mac.update(data: Data("\(name) hello".utf8))
        mac.update(data: clientNonce)
        mac.update(data: serverNonce)
        return Data(mac.finalize())
    }

    /// HKDF-SHA256 with both nonces as salt and one 32-byte block per direction.
    public static func deriveSessionKeys(
        key: SymmetricKey,
        clientNonce: Data,
        serverNonce: Data
    ) -> SessionKeys {
        func derive(_ label: String) -> SymmetricKey {
            HKDF<SHA256>.deriveKey(
                inputKeyMaterial: key,
                salt: clientNonce + serverNonce,
                info: Data("\(name) \(label)".utf8),
                outputByteCount: keyBytes
            )
        }
        return SessionKeys(phoneToPin: derive("phone"), pinToPhone: derive("pin"))
    }

    public static func seal(
        key: SymmetricKey,
        fromPhone: Bool,
        counter: UInt64,
        plaintext: Data
    ) throws -> Data {
        let box = try AES.GCM.seal(
            plaintext,
            using: key,
            nonce: nonce(counter),
            authenticating: associatedData(fromPhone: fromPhone)
        )
        return Data([typeSealed]) + bigEndian(counter) + box.ciphertext + box.tag
    }

    /// Opens a `SEALED` message that carries exactly `expectedCounter`, or returns nil.
    public static func open(
        key: SymmetricKey,
        fromPhone: Bool,
        expectedCounter: UInt64,
        message: Data
    ) -> Data? {
        let bytes = Data(message)
        guard bytes.count >= 1 + counterBytes + tagBytes, bytes[0] == typeSealed,
              bytes.subdata(in: 1..<(1 + counterBytes)) == bigEndian(expectedCounter)
        else { return nil }
        let body = bytes.dropFirst(1 + counterBytes)
        guard let box = try? AES.GCM.SealedBox(
            nonce: nonce(expectedCounter),
            ciphertext: body.dropLast(tagBytes),
            tag: body.suffix(tagBytes)
        ) else { return nil }
        return try? AES.GCM.open(
            box,
            using: key,
            authenticating: associatedData(fromPhone: fromPhone)
        )
    }

    private static func associatedData(fromPhone: Bool) -> Data {
        Data("\(name)/\(fromPhone ? "phone" : "pin")".utf8)
    }

    private static func nonce(_ counter: UInt64) -> AES.GCM.Nonce {
        // Twelve bytes are always a valid AES-GCM nonce.
        try! AES.GCM.Nonce(data: Data(count: 4) + bigEndian(counter))
    }

    private static func bigEndian(_ value: UInt64) -> Data {
        withUnsafeBytes(of: value.bigEndian) { Data($0) }
    }
}

/// The phone's half of one connection's session.
public struct CompanionClientSession {
    public enum Failure: Error, Equatable {
        /// The Pin has no pairing key, or not this one: scan a new code.
        case notPaired
        /// The Pin could not prove it holds the key, or a message failed to open.
        case authentication
        case `protocol`
    }

    private let key: SymmetricKey
    private var clientNonce = Data()
    private var keys: CompanionProtocol.SessionKeys?
    private var sendCounter: UInt64 = 0
    private var receiveCounter: UInt64 = 0

    public init(pairingKey: Data) {
        precondition(pairingKey.count == CompanionProtocol.keyBytes)
        key = SymmetricKey(data: pairingKey)
    }

    public var established: Bool { keys != nil }

    /// Starts a new session and returns the `HELLO` to send.
    public mutating func hello(nonce: Data? = nil) -> Data {
        keys = nil
        sendCounter = 0
        receiveCounter = 0
        clientNonce = nonce ?? Data((0..<CompanionProtocol.nonceBytes).map { _ in UInt8.random(in: .min ... .max) })
        precondition(clientNonce.count == CompanionProtocol.nonceBytes)
        return Data([CompanionProtocol.typeHello, CompanionProtocol.version]) + clientNonce
    }

    /// Takes the Pin's answer to `HELLO`. Throws unless the Pin proved the key.
    public mutating func acceptHelloAck(_ message: Data) throws {
        let bytes = Data(message)
        if let failure = Self.failure(in: bytes) { throw failure }
        guard !clientNonce.isEmpty, bytes.count == 1 + CompanionProtocol.nonceBytes + 32,
              bytes[0] == CompanionProtocol.typeHelloAck
        else { throw Failure.protocol }
        let serverNonce = bytes.subdata(in: 1..<(1 + CompanionProtocol.nonceBytes))
        let tag = bytes.suffix(32)
        let expected = CompanionProtocol.helloTag(
            key: key,
            clientNonce: clientNonce,
            serverNonce: serverNonce
        )
        guard Self.constantTimeEquals(expected, Data(tag)) else { throw Failure.authentication }
        keys = CompanionProtocol.deriveSessionKeys(
            key: key,
            clientNonce: clientNonce,
            serverNonce: serverNonce
        )
    }

    public mutating func seal(_ request: Data) throws -> Data {
        guard let keys else { throw Failure.authentication }
        let sealed = try CompanionProtocol.seal(
            key: keys.phoneToPin,
            fromPhone: true,
            counter: sendCounter,
            plaintext: request
        )
        sendCounter += 1
        return sealed
    }

    /// Opens the Pin's sealed reply. Any failure ends the session.
    public mutating func open(_ message: Data) throws -> Data {
        if let failure = Self.failure(in: Data(message)) {
            keys = nil
            throw failure
        }
        guard let current = keys,
              let plaintext = CompanionProtocol.open(
                  key: current.pinToPhone,
                  fromPhone: false,
                  expectedCounter: receiveCounter,
                  message: message
              )
        else {
            keys = nil
            throw Failure.authentication
        }
        receiveCounter += 1
        return plaintext
    }

    private static func failure(in message: Data) -> Failure? {
        guard message.count == 2, message[0] == CompanionProtocol.typeError else { return nil }
        switch message[1] {
        case 1: return .notPaired
        case 2: return .authentication
        default: return .protocol
        }
    }

    private static func constantTimeEquals(_ left: Data, _ right: Data) -> Bool {
        guard left.count == right.count else { return false }
        return zip(left, right).reduce(UInt8(0)) { $0 | ($1.0 ^ $1.1) } == 0
    }
}

/// The code Center shows once: `luma-pin://pair?v=1&key=<64 lowercase hex>`.
public struct PairingCode: Equatable {
    public let key: Data

    public init?(uri: String) {
        let prefix = "luma-pin://pair?v=1&key="
        let text = uri.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix(prefix) else { return nil }
        let hex = Array(text.dropFirst(prefix.count).utf8)
        guard hex.count == CompanionProtocol.keyBytes * 2 else { return nil }
        var bytes = Data(capacity: CompanionProtocol.keyBytes)
        for index in stride(from: 0, to: hex.count, by: 2) {
            guard let high = Self.nibble(hex[index]), let low = Self.nibble(hex[index + 1]) else {
                return nil
            }
            bytes.append(high << 4 | low)
        }
        key = bytes
    }

    private static func nibble(_ character: UInt8) -> UInt8? {
        switch character {
        case UInt8(ascii: "0")...UInt8(ascii: "9"): return character - UInt8(ascii: "0")
        case UInt8(ascii: "a")...UInt8(ascii: "f"): return character - UInt8(ascii: "a") + 10
        default: return nil
        }
    }
}
