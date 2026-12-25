"use client";

import { useCallback, useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { PinApiError, logError } from "@/lib/pin-device";
import { StatusMessage } from "@/components/Status";
import { SectionSkeleton } from "@/components/States";
import settings from "../../settings.module.css";
import styles from "../_lib/panes.module.css";
import { DeviceRequired, PaneSection, UsbRequired } from "../_lib/PaneShell";
import { deviceErrorMessage, needsCable } from "../_lib/deviceErrorPresentation";
import { usePinPaneSession } from "../_lib/pinSession";

/*
 * Pairing for the Luma phone app's Bluetooth link.
 *
 * The Pin trusts exactly the phone that holds its pairing key, and it hands
 * that key out only here, over USB: the remote link does not carry
 * `/api/companion`, so pairing takes the Pin in hand. The code lives in this
 * component's state alone. It is never stored, and it is dropped when the Pin
 * disconnects or the pane closes; pairing again makes a new key and ends the
 * old phone's access.
 */

type LoadState = "idle" | "loading" | "ready" | "unavailable" | "cable" | "error";

const SCOPE = "pin-companion-pane";
const WHAT = "the companion app's pairing with this Pin";

function isUnsupported(error: unknown): boolean {
  return (
    error instanceof PinApiError &&
    (error.status === 404 || error.status === 405 || error.status === 501)
  );
}

export default function PinCompanionPane() {
  const { client, connectionError, attachedWithoutServer } = usePinPaneSession();
  const usbClient = client?.mode === "usb" ? client : null;

  const [state, setState] = useState<LoadState>("idle");
  const [paired, setPaired] = useState(false);
  const [pairingUri, setPairingUri] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!usbClient) return;
    setState("loading");
    setMessage(null);
    try {
      setPaired((await usbClient.companionStatus()).paired);
      setState("ready");
    } catch (error) {
      const unsupported = isUnsupported(error);
      const cable = needsCable(error);
      setState(unsupported ? "unavailable" : cable ? "cable" : "error");
      setMessage(
        unsupported
          ? "Update the Pin apps to pair the companion app."
          : deviceErrorMessage(error, "Could not read the companion pairing from the Pin."),
      );
      logError(SCOPE, "Companion status failed", error);
    }
  }, [usbClient]);

  // A pairing code belongs to one connected Pin; never carry it to the next.
  useEffect(() => {
    setPairingUri(null);
    setPaired(false);
    setState("idle");
    setMessage(null);
    if (usbClient) void load();
  }, [usbClient, load]);

  async function pair() {
    if (!usbClient || busy) return;
    if (
      paired &&
      !globalThis.confirm(
        "Pair a new phone? The phone paired now loses access until it scans the new code.",
      )
    ) {
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      setPairingUri(await usbClient.createCompanionPairing());
      setPaired(true);
    } catch (error) {
      setMessage(deviceErrorMessage(error, "Could not create a pairing code."));
      logError(SCOPE, "Companion pairing failed", error);
    } finally {
      setBusy(false);
    }
  }

  async function unpair() {
    if (!usbClient || busy) return;
    if (!globalThis.confirm("Unpair the companion app? The Pin stops advertising to it.")) return;
    setBusy(true);
    setMessage(null);
    try {
      await usbClient.deleteCompanionPairing();
      setPairingUri(null);
      setPaired(false);
    } catch (error) {
      setMessage(deviceErrorMessage(error, "Could not unpair the companion app."));
      logError(SCOPE, "Companion unpair failed", error);
    } finally {
      setBusy(false);
    }
  }

  if (!usbClient) {
    if (attachedWithoutServer) {
      return (
        <DeviceRequired
          attachedWithoutServer={attachedWithoutServer}
          what={WHAT}
          connectionError={connectionError}
        />
      );
    }
    return <UsbRequired what={WHAT} />;
  }

  if (state === "loading" || state === "idle") return <SectionSkeleton rows={3} />;
  if (state === "cable") return <UsbRequired what={WHAT} />;

  if (state === "unavailable" || state === "error") {
    return (
      <PaneSection title="Companion app" testId="pin-companion">
        <div className={settings.stateRow}>
          <StatusMessage
            tone="warning"
            onRetry={state === "error" ? () => void load() : undefined}
          >
            {message}
          </StatusMessage>
        </div>
      </PaneSection>
    );
  }

  return (
    <PaneSection title="Companion app" testId="pin-companion">
      <div className={styles.formRow}>
        <p className={styles.formHelp} data-testid="pin-companion-status">
          {paired
            ? "A phone is paired. Your Pin advertises to it over Bluetooth Low Energy while Bluetooth is on."
            : "No phone is paired, so your Pin does not advertise a companion link."}
        </p>
        {message ? <StatusMessage tone="warning">{message}</StatusMessage> : null}
      </div>

      {pairingUri ? (
        <div className={styles.formRow} data-testid="pin-companion-code">
          <div className={styles.qrWrap} aria-label="Companion pairing code">
            <QRCodeSVG value={pairingUri} size={240} level="M" />
          </div>
          <p className={styles.formHelp}>
            Scan this with the Luma app on your phone. It is shown once: anyone who scans it can
            read and change this Pin&apos;s display settings over Bluetooth, so keep it off
            screenshots.
          </p>
        </div>
      ) : null}

      <div className={styles.formRow}>
        <span className={styles.chipRow}>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={() => void pair()}
            disabled={busy}
          >
            {paired ? "Pair a new phone" : "Pair a phone"}
          </button>
          {paired ? (
            <button
              type="button"
              className={styles.dangerButton}
              onClick={() => void unpair()}
              disabled={busy}
            >
              Unpair
            </button>
          ) : null}
        </span>
      </div>
    </PaneSection>
  );
}
