# The companion link

> Part of the [Luma docs](./README.md). See the [main README](../README.md) for the overview and quick start.

The companion link lets a phone app talk to your Pin directly over Bluetooth
Low Energy, with no server in between. Stock Humane had no phone companion, so
this whole link is Luma's own design. The stock Pin only ever bonded to an
iPhone to read its notifications for Catch Me Up; that path is unchanged.

Today the link carries the Pin's battery and booster charge and its
temperature unit. The phone app itself is not in this repository yet.

## Pair a phone

1. Connect your Pin to Center over USB.
2. Open **Settings → Advanced → Companion app** and choose **Pair a phone**.
3. Scan the code with the app.

The code is shown once and Center does not keep it. Pairing works only over
USB, so it takes the Pin in hand. **Pair a new phone** replaces the key, and
the phone paired before loses access at its next connection. **Unpair**
removes the key.

An unpaired Pin does not advertise and opens no Bluetooth service. A paired
Pin advertises in low-power mode while its Bluetooth is on. Device Services
notices pairing, unpairing, and Bluetooth turning on or off within 15 seconds.

## What the link trusts

Bluetooth pairing is not the trust boundary. The Pin has no prompt to confirm
a phone, and unconfirmed Bluetooth pairing proves nothing about who connected.
Trust comes from the 32-byte pairing key: the Pin answers only a phone that
proves it holds that key, and everything after the handshake is encrypted with
keys made for that one session.

The key is stored on the Pin in Device Services' private files
(`companion-link.key`). Anyone who has it and is within Bluetooth range can
read the Pin's battery state and change its temperature unit. It cannot reach
captures, notes, contacts, the assistant, or any other Pin setting: the link
serves a fixed list of operations and refuses everything else.

## Protocol reference: `luma-companion-v1`

This is what a phone app implements. The Pin's side is
`CompanionLinkProtocol.kt` and `CompanionLinkService.kt` in
`pin/runtime/android`, and `CompanionLinkProtocolTest.kt` holds reference
vectors computed independently of that code.

### Bluetooth service

| Item | UUID | Use |
| --- | --- | --- |
| Service | `6c756d61-c0de-4a11-9b1e-000000000001` | In the advertisement |
| RX characteristic | `6c756d61-c0de-4a11-9b1e-000000000002` | Phone writes packets, with response |
| TX characteristic | `6c756d61-c0de-4a11-9b1e-000000000003` | Pin notifies packets; subscribe first |

The Pin serves at most two phones at once and sends nothing to a phone that
has not subscribed to TX.

### Packets and messages

A message is split into packets no larger than the connection's MTU minus 3
bytes. Each packet is one flag byte, `0` for more or `1` for the last, followed
by at least one byte of the message. A message is at most 16 KiB. A malformed
packet discards the partial message and ends the session.

A message is one type byte and a body:

| Type | From | Body |
| --- | --- | --- |
| `1` HELLO | Phone | version `1`, then a 16-byte client nonce |
| `2` HELLO_ACK | Pin | a 16-byte server nonce, then a 32-byte tag |
| `3` SEALED | Both | an 8-byte big-endian counter, then AES-256-GCM ciphertext and tag |
| `4` ERROR | Pin | one code: `1` not paired, `2` authentication, `3` protocol |

An ERROR is not authenticated. Treat it only as a hint to start over or to
pair again.

### Handshake and keys

All labels are ASCII, and `‖` joins bytes.

- The HELLO_ACK tag is `HMAC-SHA256(pairing key, "luma-companion-v1 hello" ‖
  client nonce ‖ server nonce)`. The phone checks it before it sends anything
  else, which proves the Pin holds the key.
- Session keys come from HKDF-SHA256 (RFC 5869) with the pairing key as input
  and `client nonce ‖ server nonce` as salt. The phone-to-Pin key uses the info
  `"luma-companion-v1 phone"` and the Pin-to-phone key uses
  `"luma-companion-v1 pin"`; each is one 32-byte block.
- A SEALED message uses the 12-byte nonce `00 00 00 00 ‖ counter` and the
  associated data `"luma-companion-v1/phone"` or `"luma-companion-v1/pin"` by
  sender. Each direction counts from 0 and the receiver accepts only the next
  counter.

The phone proves it holds the key with its first SEALED request. Any message
that fails to open ends the session, and the phone starts again with HELLO. A
new HELLO always replaces the session on that connection.

### Requests

A SEALED body is UTF-8 JSON. The phone sends `{"id": n, "op": "..."}` with a
non-negative integer `id`, and the Pin answers `{"id": n, "ok": true,
"result": {...}}` or `{"id": n, "ok": false, "error": "..."}`. Errors are
`invalid_request`, `unknown_operation`, and `unavailable`.

| Operation | Result |
| --- | --- |
| `status` | `battery` (`percent`, `charging`), `booster` (`state` of `connected`, `disconnected`, or `unknown`, and `percent` when connected), `reported_at_epoch` |
| `preferences.get` | `temperature_unit`: `celsius` or `fahrenheit` |
| `preferences.set` | Takes `"preferences": {"temperature_unit": ...}` and returns the saved preferences. An unknown key or value refuses the whole request |

The booster reading comes from the same device-manager call the stock
assistant used for its battery answers
(`DeviceStatusTool.getBoosterState()`).
