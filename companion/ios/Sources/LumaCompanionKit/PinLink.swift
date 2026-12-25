import Combine
import CoreBluetooth
import Foundation
import Security

public struct PinStatus: Equatable {
    public enum Booster: Equatable {
        case connected(percent: Int)
        case disconnected
        case unknown
    }

    public var batteryPercent: Int?
    public var charging: Bool
    public var booster: Booster
}

public enum TemperatureUnit: String {
    case celsius
    case fahrenheit
}

public enum LinkState: Equatable {
    /// No pairing code has been scanned.
    case unpaired
    /// Paired, and the owner chose Stop link.
    case stopped
    case bluetoothOff
    case bluetoothDenied
    case searching
    case connecting
    case securing
    case connected
    /// The Pin no longer accepts this phone's key: pair again from Center.
    case pairingRejected
}

public enum PinLinkError: Error {
    case notConnected
    case timedOut
    case refused(String)
    case invalidReply
}

/// The phone's Bluetooth link to a paired Pin.
///
/// One Pin, one connection, one request at a time. Everything here runs on the
/// main queue: the central manager delivers its callbacks there and the
/// published state drives SwiftUI directly.
public final class PinLink: NSObject, ObservableObject {
    public static let serviceUUID = CBUUID(string: "6C756D61-C0DE-4A11-9B1E-000000000001")
    static let receiveUUID = CBUUID(string: "6C756D61-C0DE-4A11-9B1E-000000000002")
    static let transmitUUID = CBUUID(string: "6C756D61-C0DE-4A11-9B1E-000000000003")

    private static let restoreIdentifier = "luma-companion-link"
    private static let linkStoppedDefault = "linkStopped"
    private static let requestTimeout: TimeInterval = 10
    private static let maxPacketBytes = 512

    @Published public private(set) var state: LinkState
    @Published public private(set) var status: PinStatus?
    @Published public private(set) var temperatureUnit: TemperatureUnit?
    @Published public private(set) var lastUpdated: Date?

    private let keyStore: PairingKeyStore
    private let defaults: UserDefaults
    private var pairingKey: Data?
    private var central: CBCentralManager?
    private var peripheral: CBPeripheral?
    private var receive: CBCharacteristic?
    private var session: CompanionClientSession?
    private var reassembler = CompanionProtocol.Reassembler()
    private var outbound: [Data] = []
    private var writing = false
    private var nextRequestID = 1
    private var waiting: [PendingRequest] = []
    private var inFlight: PendingRequest?
    private var timeout: DispatchWorkItem?

    private struct PendingRequest {
        let id: Int
        let body: Data
        let continuation: CheckedContinuation<[String: Any], Error>
    }

    public init(keyStore: PairingKeyStore = .keychain, defaults: UserDefaults = .standard) {
        self.keyStore = keyStore
        self.defaults = defaults
        pairingKey = keyStore.load()
        state = pairingKey == nil
            ? .unpaired
            : defaults.bool(forKey: Self.linkStoppedDefault) ? .stopped : .searching
        super.init()
        if state == .searching { startCentral() }
    }

    public var isPaired: Bool { pairingKey != nil }

    // MARK: Pairing and link control

    /// Stores the key and starts the link. False when this phone could not
    /// store it; the earlier pairing, if any, is then unchanged.
    public func pair(_ code: PairingCode) -> Bool {
        guard keyStore.save(code.key) else { return false }
        teardown()
        pairingKey = code.key
        defaults.set(false, forKey: Self.linkStoppedDefault)
        state = .searching
        startCentral()
        return true
    }

    public func unpair() {
        teardown()
        keyStore.delete()
        pairingKey = nil
        status = nil
        temperatureUnit = nil
        lastUpdated = nil
        state = .unpaired
    }

    public func stopLink() {
        guard isPaired else { return }
        defaults.set(true, forKey: Self.linkStoppedDefault)
        teardown()
        state = .stopped
    }

    public func startLink() {
        guard isPaired else { return }
        defaults.set(false, forKey: Self.linkStoppedDefault)
        state = .searching
        startCentral()
    }

    // MARK: Requests

    /// Reads battery, booster, and preferences from the Pin.
    public func refresh() async {
        guard state == .connected else { return }
        do {
            let status = try await request("status")
            let battery = status["battery"] as? [String: Any]
            let booster = status["booster"] as? [String: Any]
            self.status = PinStatus(
                batteryPercent: battery?["percent"] as? Int,
                charging: battery?["charging"] as? Bool ?? false,
                booster: Self.booster(booster)
            )
            lastUpdated = Date()
            let preferences = try await request("preferences.get")
            apply(preferences: preferences)
        } catch {
            // The link reports its own state; a failed refresh keeps the last reading.
        }
    }

    public func setTemperatureUnit(_ unit: TemperatureUnit) async throws {
        let saved = try await request(
            "preferences.set",
            fields: ["preferences": ["temperature_unit": unit.rawValue]]
        )
        apply(preferences: saved)
    }

    private func apply(preferences: [String: Any]) {
        if let unit = (preferences["temperature_unit"] as? String).flatMap(TemperatureUnit.init) {
            temperatureUnit = unit
        }
    }

    private static func booster(_ value: [String: Any]?) -> PinStatus.Booster {
        switch value?["state"] as? String {
        case "connected":
            if let percent = value?["percent"] as? Int { return .connected(percent: percent) }
            return .unknown
        case "disconnected": return .disconnected
        default: return .unknown
        }
    }

    private func request(_ operation: String, fields: [String: Any] = [:]) async throws -> [String: Any] {
        guard state == .connected else { throw PinLinkError.notConnected }
        let id = nextRequestID
        nextRequestID += 1
        var object = fields
        object["id"] = id
        object["op"] = operation
        let body = try JSONSerialization.data(withJSONObject: object)
        return try await withCheckedThrowingContinuation { continuation in
            waiting.append(PendingRequest(id: id, body: body, continuation: continuation))
            sendNextRequest()
        }
    }

    private func sendNextRequest() {
        guard inFlight == nil, state == .connected, !waiting.isEmpty else { return }
        let next = waiting.removeFirst()
        guard let sealed = try? session?.seal(next.body) else {
            next.continuation.resume(throwing: PinLinkError.notConnected)
            return sendNextRequest()
        }
        inFlight = next
        send(sealed)
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.inFlight?.id == next.id else { return }
            self.failRequests(PinLinkError.timedOut)
            self.restartSession()
        }
        timeout = item
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.requestTimeout, execute: item)
    }

    private func finishRequest(_ reply: Data) {
        guard let pending = inFlight else { return }
        timeout?.cancel()
        inFlight = nil
        defer { sendNextRequest() }
        guard let object = try? JSONSerialization.jsonObject(with: reply) as? [String: Any],
              object["id"] as? Int == pending.id
        else {
            return pending.continuation.resume(throwing: PinLinkError.invalidReply)
        }
        if object["ok"] as? Bool == true, let result = object["result"] as? [String: Any] {
            pending.continuation.resume(returning: result)
        } else {
            pending.continuation.resume(
                throwing: PinLinkError.refused(object["error"] as? String ?? "unknown")
            )
        }
    }

    private func failRequests(_ error: Error) {
        timeout?.cancel()
        let failed = (inFlight.map { [$0] } ?? []) + waiting
        inFlight = nil
        waiting = []
        failed.forEach { $0.continuation.resume(throwing: error) }
    }

    // MARK: Connection

    private func startCentral() {
        if let central {
            centralManagerDidUpdateState(central)
        } else {
            central = CBCentralManager(
                delegate: self,
                queue: .main,
                options: [CBCentralManagerOptionRestoreIdentifierKey: Self.restoreIdentifier]
            )
        }
    }

    private func search() {
        guard let central, central.state == .poweredOn, isPaired, state != .stopped else { return }
        if let known = peripheral ?? central.retrieveConnectedPeripherals(withServices: [Self.serviceUUID]).first {
            connect(known)
        } else {
            state = .searching
            central.scanForPeripherals(withServices: [Self.serviceUUID])
        }
    }

    private func connect(_ found: CBPeripheral) {
        central?.stopScan()
        peripheral = found
        found.delegate = self
        state = .connecting
        // A pending connection does not time out, so the phone reconnects
        // whenever the Pin comes back into range.
        central?.connect(found)
    }

    /// Drops the connection and every session secret, leaving pairing alone.
    private func teardown() {
        failRequests(PinLinkError.notConnected)
        central?.stopScan()
        if let peripheral { central?.cancelPeripheralConnection(peripheral) }
        peripheral = nil
        resetSession()
    }

    private func resetSession() {
        receive = nil
        session = nil
        reassembler.reset()
        outbound = []
        writing = false
    }

    private func beginSession() {
        guard let pairingKey else { return }
        var fresh = CompanionClientSession(pairingKey: pairingKey)
        let hello = fresh.hello()
        session = fresh
        reassembler.reset()
        outbound = []
        writing = false
        state = .securing
        send(hello)
    }

    private func restartSession() {
        guard peripheral?.state == .connected, receive != nil else { return }
        beginSession()
    }

    private func send(_ message: Data) {
        guard let peripheral else { return }
        let packetBytes = min(
            max(peripheral.maximumWriteValueLength(for: .withResponse), CompanionProtocol.minPacketBytes),
            Self.maxPacketBytes
        )
        outbound.append(contentsOf: CompanionProtocol.fragment(message, packetBytes: packetBytes))
        writeNextPacket()
    }

    private func writeNextPacket() {
        guard !writing, !outbound.isEmpty, let peripheral, let receive else { return }
        writing = true
        peripheral.writeValue(outbound.removeFirst(), for: receive, type: .withResponse)
    }

    private func handle(message: Data) {
        guard var current = session else { return }
        if !current.established {
            do {
                try current.acceptHelloAck(message)
                session = current
                state = .connected
                Task { await refresh() }
            } catch CompanionClientSession.Failure.protocol {
                restartSession()
            } catch {
                // The Pin is unpaired or holds another key. Retrying cannot
                // fix that, so stop until the owner scans a new code.
                teardown()
                state = .pairingRejected
            }
            return
        }
        do {
            let reply = try current.open(message)
            session = current
            finishRequest(reply)
        } catch {
            failRequests(PinLinkError.notConnected)
            restartSession()
        }
    }
}

extension PinLink: CBCentralManagerDelegate {
    public func centralManagerDidUpdateState(_ central: CBCentralManager) {
        guard isPaired, state != .stopped, state != .pairingRejected else { return }
        switch central.state {
        case .poweredOn: search()
        case .unauthorized: state = .bluetoothDenied
        case .poweredOff, .unsupported:
            failRequests(PinLinkError.notConnected)
            resetSession()
            state = .bluetoothOff
        default: break
        }
    }

    public func centralManager(_ central: CBCentralManager, willRestoreState dict: [String: Any]) {
        let restored = dict[CBCentralManagerRestoredStatePeripheralsKey] as? [CBPeripheral]
        if let first = restored?.first, isPaired {
            peripheral = first
            first.delegate = self
        }
    }

    public func centralManager(
        _ central: CBCentralManager,
        didDiscover peripheral: CBPeripheral,
        advertisementData: [String: Any],
        rssi RSSI: NSNumber
    ) {
        guard self.peripheral == nil else { return }
        connect(peripheral)
    }

    public func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        resetSession()
        peripheral.discoverServices([Self.serviceUUID])
    }

    public func centralManager(
        _ central: CBCentralManager,
        didFailToConnect peripheral: CBPeripheral,
        error: Error?
    ) {
        self.peripheral = nil
        search()
    }

    public func centralManager(
        _ central: CBCentralManager,
        didDisconnectPeripheral peripheral: CBPeripheral,
        error: Error?
    ) {
        failRequests(PinLinkError.notConnected)
        resetSession()
        guard isPaired, state != .stopped, state != .pairingRejected else { return }
        connect(peripheral)
    }
}

extension PinLink: CBPeripheralDelegate {
    public func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let service = peripheral.services?.first(where: { $0.uuid == Self.serviceUUID }) else {
            central?.cancelPeripheralConnection(peripheral)
            return
        }
        peripheral.discoverCharacteristics([Self.receiveUUID, Self.transmitUUID], for: service)
    }

    public func peripheral(
        _ peripheral: CBPeripheral,
        didDiscoverCharacteristicsFor service: CBService,
        error: Error?
    ) {
        let characteristics = service.characteristics ?? []
        guard let receive = characteristics.first(where: { $0.uuid == Self.receiveUUID }),
              let transmit = characteristics.first(where: { $0.uuid == Self.transmitUUID })
        else {
            central?.cancelPeripheralConnection(peripheral)
            return
        }
        self.receive = receive
        // The Pin sends nothing until the phone subscribes.
        peripheral.setNotifyValue(true, for: transmit)
    }

    public func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateNotificationStateFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        guard characteristic.uuid == Self.transmitUUID, characteristic.isNotifying else { return }
        beginSession()
    }

    public func peripheral(
        _ peripheral: CBPeripheral,
        didWriteValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        writing = false
        if error != nil {
            outbound = []
            failRequests(PinLinkError.notConnected)
            central?.cancelPeripheralConnection(peripheral)
            return
        }
        writeNextPacket()
    }

    public func peripheral(
        _ peripheral: CBPeripheral,
        didUpdateValueFor characteristic: CBCharacteristic,
        error: Error?
    ) {
        guard characteristic.uuid == Self.transmitUUID, let packet = characteristic.value else { return }
        do {
            if let message = try reassembler.accept(packet) { handle(message: message) }
        } catch {
            failRequests(PinLinkError.notConnected)
            restartSession()
        }
    }
}

/// Where the pairing key lives between launches.
public struct PairingKeyStore {
    public var load: () -> Data?
    public var save: (Data) -> Bool
    public var delete: () -> Void

    public init(load: @escaping () -> Data?, save: @escaping (Data) -> Bool, delete: @escaping () -> Void) {
        self.load = load
        self.save = save
        self.delete = delete
    }

    /// This device's Keychain, readable after first unlock so the link can
    /// reconnect in the background, and never synced or restored elsewhere.
    public static let keychain: PairingKeyStore = {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "luma-companion",
            kSecAttrAccount as String: "pairing-key",
        ]
        return PairingKeyStore(
            load: {
                var item: CFTypeRef?
                var read = query
                read[kSecReturnData as String] = true
                guard SecItemCopyMatching(read as CFDictionary, &item) == errSecSuccess,
                      let data = item as? Data, data.count == CompanionProtocol.keyBytes
                else { return nil }
                return data
            },
            save: { key in
                let attributes: [String: Any] = [
                    kSecValueData as String: key,
                    kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                ]
                let updated = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
                if updated == errSecSuccess { return true }
                guard updated == errSecItemNotFound else { return false }
                let add = query.merging(attributes) { _, new in new }
                return SecItemAdd(add as CFDictionary, nil) == errSecSuccess
            },
            delete: { SecItemDelete(query as CFDictionary) }
        )
    }()
}
