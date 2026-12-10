# Connect Meta Muse

Meta Muse (`gadgets.muse.ai`) is an optional assistant service for Luma. It
lets an unlocked Ai Pin talk to your Muse personal AI agent and any smart-home
or Muse gadgets linked to your Muse account. For example, say "Ask Muse to turn
on the desk lamp", "Tell Muse I'm heading home", or "What did Muse find?"
Luma's required assistant and speech services work without it, and server or
Pin setup never waits for it.

This integration speaks Meta's open-source
[Muse Gadget SDK](https://github.com/facebookincubator/muse-gadget-sdk)
protocol (`Noise_XX_25519_AESGCM_SHA256` over WebSocket + `/fetch_vms` +
`/device_token/refresh`). It connects with device registration disabled
(`register_device = false`), so a Raspberry Pi or Linux gadget sharing the same
pairing stays registered undisturbed.

**Meta Muse details checked December 2026.**

## What this enables

- Explicit requests beginning with phrases such as "Ask Muse", "Tell Muse",
  "Have Muse", "Use Muse to", or "Muse, ..." go straight to Muse on an unlocked
  Pin without a model-routing step in Luma.
- "What did Muse find?" or "Check on Muse" observes your retained Muse
  conversation without sending a new message.
- Cosmos automatically refreshes expired device tokens (`POST /device_token/refresh`)
  and persists the rotated token pair on your server.
- All Muse requests stay inside Luma's bounded foreground Pin turn and never
  spawn background workers.

## Checklist

- [ ] You have a Muse account and the Muse app on iOS or Android.
- [ ] You have generated a personal SDK token (`mgst_...`) at
      [gadgets.muse.ai/settings/sdk-tokens](https://gadgets.muse.ai/settings/sdk-tokens)
      and reviewed the [Gadget SDK Terms](https://gadgets.muse.ai/sdk-terms).
- [ ] You have a Linux machine or Raspberry Pi with Bluetooth LE to perform the
      one-time BLE pairing with the Muse app (required by Muse to issue device
      tokens).
- [ ] You can sign in to Center as the operator.

## Set up Muse

1. Open [gadgets.muse.ai/settings/sdk-tokens](https://gadgets.muse.ai/settings/sdk-tokens)
   and generate a personal SDK token (`mgst_...`).

2. On a Linux machine or Raspberry Pi with Bluetooth LE, install and pair the
   [Muse Gadget Linux SDK](https://github.com/facebookincubator/muse-gadget-sdk/tree/main/linux):
   - In the Muse app, enable **Allow community devices** under
     **Settings → Devices → Developer mode**.
   - Add the `MuseGadget...` device under **Settings → Devices → Add Device**.
   - Once paired, the SDK saves `/var/lib/musegadget/pairing.json`.

   > [!WARNING]
   > `pairing.json` holds your device `access_token` and `refresh_token`. Treat
   > it like a password. Never paste it into a chat, issue, screenshot, or log.

3. In Center, open **Settings → Assistant & voice**, expand **Muse (Meta)**,
   turn on **Use Muse**, and paste the contents of `pairing.json` into
   **Muse pairing JSON**.

4. Optionally paste your `mgst_...` token into **Muse SDK token (optional)** so
   Cosmos includes it when refreshing device tokens.

5. Choose **Test** to verify the connection.

   You see: **Connected to Muse as …** (or **Connected to Muse.**) and the
   status chip turns green.

## What Cosmos sends and stores

- Cosmos sends only your normalized spoken request (up to 2,000 characters) to
  your Muse VM over the encrypted Noise XX WebSocket tunnel, with
  `device: "mcu-wearable"` so Muse answers in concise spoken sentences.
- Cosmos only connects to Meta's official Muse hosts (`https://api.muse.ai`,
  `https://hatch-api.meta.ai`, `hatch.metaaivm.com`).
- Your `pairing.json` credentials and optional SDK token stay private on your
  server and are never shown in Center again.
- The retained Muse `session_id` is stored per account, sealed with that
  account's key in Cosmos's key directory, and removed if the account is
  deleted.
