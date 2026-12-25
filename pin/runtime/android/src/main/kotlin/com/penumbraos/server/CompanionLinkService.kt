package com.penumbraos.server

import android.annotation.SuppressLint
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothGattServer
import android.bluetooth.BluetoothGattServerCallback
import android.bluetooth.BluetoothGattService
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.AdvertiseCallback
import android.bluetooth.le.AdvertiseData
import android.bluetooth.le.AdvertiseSettings
import android.bluetooth.le.BluetoothLeAdvertiser
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelUuid
import android.util.Log
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.SecureRandom
import java.util.ArrayDeque
import java.util.UUID
import org.json.JSONObject

/**
 * The companion pairing key: 32 random bytes as 64 lowercase hex characters in
 * `companion-link.key`, beside the canonical config. The native server writes
 * and removes it for `/api/companion/pairing`
 * (pin/runtime/core/src/api/companion.rs); this process only reads it.
 */
internal object CompanionPairingKey {
    const val FILE_NAME = "companion-link.key"
    private const val HEX_CHARS = CompanionLinkProtocol.KEY_BYTES * 2

    fun read(directory: File): ByteArray? {
        val file = File(directory, FILE_NAME)
        return try {
            if (Files.isSymbolicLink(file.toPath()) || !file.isFile || file.length() > HEX_CHARS + 1) {
                return null
            }
            val text = file.readText(StandardCharsets.US_ASCII).trimEnd('\n')
            if (text.length != HEX_CHARS || text.any { it !in '0'..'9' && it !in 'a'..'f' }) {
                return null
            }
            ByteArray(CompanionLinkProtocol.KEY_BYTES) { index ->
                text.substring(index * 2, index * 2 + 2).toInt(16).toByte()
            }
        } catch (_: Throwable) {
            null
        }
    }
}

/**
 * The booster's charge, read the way stock reads it.
 *
 * Stock `humaneinternal.system.tao.settings.DeviceStatusTool.getBoosterState()`
 * asks the `humane.devicemanager` binder (`hardware.device.DeviceManager`)
 * `isConnected(0)`: 1 is detached, 128 is "maybe", anything else is attached
 * and `getBatteryState(0, DMAccessoryBatteryState)` then holds `levelPercent`.
 * The transaction codes and parcel layout are those of the stock
 * `humane.devicemanager.IDeviceManager.Stub.Proxy` and
 * `DMAccessoryBatteryState.readFromParcel`.
 */
internal object BoosterBattery {
    private const val SERVICE_NAME = "humane.devicemanager"
    private const val DESCRIPTOR = "humane.devicemanager.IDeviceManager"
    private const val TRANSACTION_IS_CONNECTED = 3
    private const val TRANSACTION_GET_BATTERY_STATE = 4
    private const val ACCESSORY_BOOSTER = 0
    private const val STATE_DISCONNECTED = 1
    private const val STATE_MAYBE_CONNECTED = 128

    /** `{"state": "connected", "percent": n}`, or a state of `disconnected` or `unknown`. */
    fun read(): JSONObject {
        val percent = try {
            val binder = Class.forName("android.os.ServiceManager")
                .getMethod("checkService", String::class.java)
                .invoke(null, SERVICE_NAME) as? IBinder
                ?: return state("unknown")
            when (isConnected(binder)) {
                STATE_DISCONNECTED -> return state("disconnected")
                STATE_MAYBE_CONNECTED -> return state("unknown")
                else -> levelPercent(binder)
            }
        } catch (_: Throwable) {
            null
        }
        return if (percent != null && percent in 0..100) {
            state("connected").put("percent", percent)
        } else {
            state("unknown")
        }
    }

    private fun state(value: String) = JSONObject().put("state", value)

    private fun isConnected(binder: IBinder): Int = transact(binder, TRANSACTION_IS_CONNECTED) {
        it.readInt()
    }

    private fun levelPercent(binder: IBinder): Int? =
        transact(binder, TRANSACTION_GET_BATTERY_STATE) { reply ->
            reply.readInt()
            if (reply.readInt() == 0) return@transact null
            val start = reply.dataPosition()
            val size = reply.readInt()
            if (size < 8 || reply.dataPosition() - start >= size) null else reply.readInt()
        }

    private fun <T> transact(binder: IBinder, code: Int, read: (Parcel) -> T): T {
        val data = Parcel.obtain()
        val reply = Parcel.obtain()
        try {
            data.writeInterfaceToken(DESCRIPTOR)
            data.writeInt(ACCESSORY_BOOSTER)
            binder.transact(code, data, reply, 0)
            reply.readException()
            return read(reply)
        } finally {
            reply.recycle()
            data.recycle()
        }
    }
}

/** Answers companion requests from the Pin itself and from Device Services' own API. */
internal class CompanionLinkBackend(
    private val context: Context,
    private val configPath: String,
) : CompanionLinkRequests.Backend {

    override fun status(): JSONObject {
        val battery = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = battery?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = battery?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val status = battery?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val pin = JSONObject()
        if (level >= 0 && scale > 0) {
            pin.put("percent", (level * 100 / scale).coerceIn(0, 100))
            pin.put(
                "charging",
                status == BatteryManager.BATTERY_STATUS_CHARGING ||
                    status == BatteryManager.BATTERY_STATUS_FULL,
            )
        }
        return JSONObject()
            .put("battery", pin)
            .put("booster", BoosterBattery.read())
            .put("reported_at_epoch", System.currentTimeMillis() / 1000L)
    }

    override fun preferences(): JSONObject? = settings("GET", null)

    override fun updatePreferences(preferences: JSONObject): JSONObject? =
        settings("PUT", JSONObject().put("units", preferences))

    /** `/api/settings` on the loopback API; only its `units` leave this process. */
    private fun settings(method: String, body: JSONObject?): JSONObject? {
        var connection: HttpURLConnection? = null
        return try {
            val port = BootstrapConfig.readEffectiveHttpPort(configPath)
            val token = BootstrapConfig.readEffectiveAdminToken(configPath)
            connection = (URL("http://127.0.0.1:$port/api/settings").openConnection()
                as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = HTTP_TIMEOUT_MS
                readTimeout = HTTP_TIMEOUT_MS
                instanceFollowRedirects = false
                setRequestProperty("Authorization", "Bearer $token")
                if (body != null) {
                    val bytes = body.toString().toByteArray(StandardCharsets.UTF_8)
                    doOutput = true
                    setFixedLengthStreamingMode(bytes.size)
                    setRequestProperty("Content-Type", "application/json")
                    outputStream.use { it.write(bytes) }
                }
            }
            if (connection.responseCode != 200) return null
            // Bounded by hand: InputStream.readNBytes arrived after this Pin's Android 12.
            val text = connection.inputStream.use { input ->
                val bytes = ByteArrayOutputStream()
                val chunk = ByteArray(8192)
                while (true) {
                    val read = input.read(chunk)
                    if (read < 0) break
                    bytes.write(chunk, 0, read)
                    if (bytes.size() > MAX_SETTINGS_BYTES) return null
                }
                bytes.toString("UTF-8")
            }
            val unit = JSONObject(text).getJSONObject("units").getString("temperature_unit")
            JSONObject().put("temperature_unit", unit)
        } catch (_: Throwable) {
            null
        } finally {
            connection?.disconnect()
        }
    }

    private companion object {
        const val HTTP_TIMEOUT_MS = 5_000
        const val MAX_SETTINGS_BYTES = 256 * 1024
    }
}

/**
 * Advertises the companion service and serves paired phones, only while a
 * pairing key exists. An unpaired Pin neither advertises nor opens a GATT
 * server, so this costs nothing until the owner pairs a phone.
 *
 * Packets: the phone writes to RX and the Pin notifies on TX, each packet at
 * most the connection's MTU minus the 3-byte ATT header. Every callback hops
 * to one worker thread, which owns all state here. No failure in this object
 * may reach ServerService: Bluetooth being off, absent, or refused only means
 * the companion link is unavailable.
 */
@SuppressLint("MissingPermission")
internal object CompanionLinkService {
    private const val TAG = "LumaCompanionLink"
    private const val PAIRING_POLL_MS = 15_000L
    private const val MAX_PEERS = 2
    private const val MAX_PACKET_BYTES = 512
    private const val MAX_QUEUED_PACKETS = 2 * CompanionLinkProtocol.MAX_MESSAGE_BYTES /
        (CompanionLinkProtocol.MIN_PACKET_BYTES - 1)

    val SERVICE_UUID: UUID = UUID.fromString("6c756d61-c0de-4a11-9b1e-000000000001")
    val RX_UUID: UUID = UUID.fromString("6c756d61-c0de-4a11-9b1e-000000000002")
    val TX_UUID: UUID = UUID.fromString("6c756d61-c0de-4a11-9b1e-000000000003")
    private val CLIENT_CONFIG_UUID: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

    private class Peer(val device: BluetoothDevice, val session: CompanionLinkSession) {
        val reassembler = CompanionLinkProtocol.Reassembler()
        val outbound = ArrayDeque<ByteArray>()
        var packetBytes = CompanionLinkProtocol.MIN_PACKET_BYTES
        var subscribed = false
        var sending = false
    }

    private val random = SecureRandom()
    private val peers = HashMap<String, Peer>()
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var context: Context? = null
    private var keyDirectory: File? = null
    private var backend: CompanionLinkBackend? = null
    private var server: BluetoothGattServer? = null
    private var transmit: BluetoothGattCharacteristic? = null
    private var advertiser: BluetoothLeAdvertiser? = null

    private val poll = object : Runnable {
        override fun run() {
            guarded("pairing poll") { reconcile() }
            handler?.postDelayed(this, PAIRING_POLL_MS)
        }
    }

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartFailure(errorCode: Int) {
            Log.w(TAG, "Companion advertising failed: $errorCode")
            post("advertise failure") { close() }
        }
    }

    @Synchronized
    fun start(appContext: Context, configPath: String) {
        if (thread != null) return
        val worker = HandlerThread("luma-companion-link").apply { start() }
        thread = worker
        handler = Handler(worker.looper).also { created ->
            created.post {
                context = appContext
                keyDirectory = File(configPath).parentFile
                backend = CompanionLinkBackend(appContext, configPath)
                poll.run()
            }
        }
    }

    @Synchronized
    fun stop() {
        val worker = thread ?: return
        handler?.let { current ->
            current.removeCallbacks(poll)
            current.post { guarded("stop") { close() } }
        }
        worker.quitSafely()
        thread = null
        handler = null
    }

    private fun post(what: String, block: () -> Unit) {
        handler?.post { guarded(what, block) }
    }

    private inline fun guarded(what: String, block: () -> Unit) {
        try {
            block()
        } catch (t: Throwable) {
            Log.w(TAG, "Companion link $what failed: ${t.javaClass.simpleName}")
        }
    }

    /** Serve exactly while a pairing key exists and Bluetooth is on. */
    private fun reconcile() {
        val directory = keyDirectory ?: return
        val manager = context?.getSystemService(BluetoothManager::class.java)
        val wanted = CompanionPairingKey.read(directory) != null &&
            manager?.adapter?.isEnabled == true
        if (wanted && server == null) open(manager!!) else if (!wanted && server != null) close()
    }

    private fun open(manager: BluetoothManager) {
        val appContext = context ?: return
        try {
            val tx = BluetoothGattCharacteristic(
                TX_UUID,
                BluetoothGattCharacteristic.PROPERTY_NOTIFY,
                0,
            ).apply {
                addDescriptor(
                    BluetoothGattDescriptor(
                        CLIENT_CONFIG_UUID,
                        BluetoothGattDescriptor.PERMISSION_READ or
                            BluetoothGattDescriptor.PERMISSION_WRITE,
                    ),
                )
            }
            val service = BluetoothGattService(
                SERVICE_UUID,
                BluetoothGattService.SERVICE_TYPE_PRIMARY,
            ).apply {
                addCharacteristic(
                    BluetoothGattCharacteristic(
                        RX_UUID,
                        BluetoothGattCharacteristic.PROPERTY_WRITE,
                        BluetoothGattCharacteristic.PERMISSION_WRITE,
                    ),
                )
                addCharacteristic(tx)
            }
            val opened = manager.openGattServer(appContext, gattCallback)
                ?: error("no GATT server")
            server = opened
            transmit = tx
            check(opened.addService(service)) { "service refused" }
            startAdvertising(manager)
            Log.w(TAG, "Companion link advertising")
        } catch (t: Throwable) {
            close()
            throw t
        }
    }

    private fun startAdvertising(manager: BluetoothManager) {
        val leAdvertiser = manager.adapter?.bluetoothLeAdvertiser ?: error("no advertiser")
        advertiser = leAdvertiser
        leAdvertiser.startAdvertising(
            AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_POWER)
                .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
                .setConnectable(true)
                .setTimeout(0)
                .build(),
            // A 128-bit service UUID fills most of the 31-byte advertisement, so
            // the device name stays out.
            AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .addServiceUuid(ParcelUuid(SERVICE_UUID))
                .build(),
            advertiseCallback,
        )
    }

    private fun close() {
        guarded("advertising stop") { advertiser?.stopAdvertising(advertiseCallback) }
        guarded("server close") { server?.close() }
        advertiser = null
        server = null
        transmit = null
        peers.clear()
    }

    private fun newSession(): CompanionLinkSession {
        val directory = keyDirectory
        val requests = backend
        return CompanionLinkSession(
            pairingKey = { directory?.let(CompanionPairingKey::read) },
            randomBytes = { size -> ByteArray(size).also(random::nextBytes) },
            handle = { request ->
                if (requests == null) {
                    CompanionLinkRequests.failure(null, CompanionLinkRequests.ERROR_UNAVAILABLE)
                } else {
                    CompanionLinkRequests.handle(request, requests)
                }
            },
        )
    }

    private fun receive(peer: Peer, packet: ByteArray) {
        val message = try {
            peer.reassembler.accept(packet) ?: return
        } catch (_: CompanionLinkProtocol.Violation) {
            peer.session.reset()
            CompanionLinkProtocol.error(CompanionLinkProtocol.ERROR_PROTOCOL).also { send(peer, it) }
            return
        }
        peer.session.receive(message)?.let { send(peer, it) }
    }

    private fun send(peer: Peer, message: ByteArray) {
        if (!peer.subscribed) return
        val packets = CompanionLinkProtocol.fragment(message, peer.packetBytes)
        if (peer.outbound.size + packets.size > MAX_QUEUED_PACKETS) {
            // A phone that stopped draining notifications: start the session over.
            peer.outbound.clear()
            peer.session.reset()
            return
        }
        peer.outbound.addAll(packets)
        pump(peer)
    }

    @Suppress("DEPRECATION")
    private fun pump(peer: Peer) {
        if (peer.sending) return
        val gatt = server ?: return
        val tx = transmit ?: return
        val packet = peer.outbound.poll() ?: return
        tx.value = packet
        if (gatt.notifyCharacteristicChanged(peer.device, tx, false)) {
            peer.sending = true
        } else {
            peer.outbound.clear()
            peer.session.reset()
        }
    }

    private val gattCallback = object : BluetoothGattServerCallback() {
        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            post("connection change") {
                if (newState == BluetoothProfile.STATE_CONNECTED) {
                    if (peers.size >= MAX_PEERS && device.address !in peers) {
                        server?.cancelConnection(device)
                    } else {
                        peers[device.address] = Peer(device, newSession())
                    }
                } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                    peers.remove(device.address)
                    // Some controllers stop a connectable advertisement once a
                    // central connects; start it again so the phone can return.
                    val manager = context?.getSystemService(BluetoothManager::class.java)
                    if (server != null && manager != null) {
                        guarded("advertising stop") { advertiser?.stopAdvertising(advertiseCallback) }
                        startAdvertising(manager)
                    }
                }
            }
        }

        override fun onMtuChanged(device: BluetoothDevice, mtu: Int) {
            post("mtu change") {
                peers[device.address]?.packetBytes =
                    (mtu - 3).coerceIn(CompanionLinkProtocol.MIN_PACKET_BYTES, MAX_PACKET_BYTES)
            }
        }

        override fun onCharacteristicWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            characteristic: BluetoothGattCharacteristic,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray?,
        ) {
            post("write") {
                val peer = peers[device.address]
                val accepted = peer != null && characteristic.uuid == RX_UUID &&
                    !preparedWrite && offset == 0 && value != null
                respond(device, requestId, accepted, responseNeeded)
                if (accepted) receive(peer!!, value!!)
            }
        }

        override fun onDescriptorWriteRequest(
            device: BluetoothDevice,
            requestId: Int,
            descriptor: BluetoothGattDescriptor,
            preparedWrite: Boolean,
            responseNeeded: Boolean,
            offset: Int,
            value: ByteArray?,
        ) {
            post("subscribe") {
                val peer = peers[device.address]
                val accepted = peer != null && descriptor.uuid == CLIENT_CONFIG_UUID &&
                    descriptor.characteristic?.uuid == TX_UUID && !preparedWrite && offset == 0 &&
                    value != null && value.size == 2
                if (accepted) {
                    peer!!.subscribed = value!![0].toInt() and 1 == 1
                    if (!peer.subscribed) peer.outbound.clear()
                }
                respond(device, requestId, accepted, responseNeeded)
            }
        }

        override fun onDescriptorReadRequest(
            device: BluetoothDevice,
            requestId: Int,
            offset: Int,
            descriptor: BluetoothGattDescriptor,
        ) {
            post("descriptor read") {
                val subscribed = peers[device.address]?.subscribed == true
                server?.sendResponse(
                    device,
                    requestId,
                    BluetoothGatt.GATT_SUCCESS,
                    0,
                    byteArrayOf(if (subscribed) 1 else 0, 0),
                )
            }
        }

        override fun onCharacteristicReadRequest(
            device: BluetoothDevice,
            requestId: Int,
            offset: Int,
            characteristic: BluetoothGattCharacteristic,
        ) {
            post("read") {
                server?.sendResponse(
                    device,
                    requestId,
                    BluetoothGatt.GATT_READ_NOT_PERMITTED,
                    0,
                    null,
                )
            }
        }

        override fun onNotificationSent(device: BluetoothDevice, status: Int) {
            post("notification sent") {
                val peer = peers[device.address] ?: return@post
                peer.sending = false
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    pump(peer)
                } else {
                    peer.outbound.clear()
                    peer.session.reset()
                }
            }
        }
    }

    private fun respond(
        device: BluetoothDevice,
        requestId: Int,
        accepted: Boolean,
        responseNeeded: Boolean,
    ) {
        if (!responseNeeded) return
        server?.sendResponse(
            device,
            requestId,
            if (accepted) BluetoothGatt.GATT_SUCCESS else BluetoothGatt.GATT_REQUEST_NOT_SUPPORTED,
            0,
            null,
        )
    }
}
