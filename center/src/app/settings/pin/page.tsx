"use client";

import Link from "next/link";
import { useState } from "react";
import settings from "../settings.module.css";
import styles from "./pin.module.css";
import { StatusChip, StatusMessage } from "@/components/Status";
import { usePinDevice } from "./PinDeviceProvider";
import { remoteLinkMessage } from "./_lib/remoteLinkCopy";

/**
 * Connect a Pin, the entry pane of the device console.
 *
 * This is the USB half of the SPA's ConnectPage. The LAN half is gone with it:
 * mDNS discovery and a manual `http://penumbra.local` address are blocked from
 * an HTTPS origin by both `connect-src 'self'` and mixed-content rules, so that
 * path has never worked from Center. With it goes the Pin admin token that the
 * SPA kept in localStorage, the ADB socket is the authorization boundary and
 * carries no token.
 */

/** What the rest of the console offers once a Pin is attached. */
const CONSOLE_PANES: ReadonlyArray<{ href: string; label: string; desc: string }> = [
  {
    // First on purpose. The panes below are capabilities. This one is the
    // order they go in, which is the part a newcomer cannot infer from a list.
    href: "/settings/pin/setup",
    label: "Set up a Pin",
    desc: "Follow each step to connect, install, and finish setting up your Pin.",
  },
  {
    href: "/settings/pin/install",
    label: "Software & updates",
    desc: "Update, install or repair Luma over USB.",
  },
  {
    href: "/settings/pin/server",
    label: "Pin local settings",
    desc: "On-device display name, weather card unit, and local Wi-Fi API.",
  },
  {
    href: "/settings/pin/esim",
    label: "Mobile connection",
    desc: "Manage cellular service and eSIM profiles over USB.",
  },
  {
    href: "/settings/pin/flags",
    label: "Experimental features",
    desc: "On-device Android gates for this Pin.",
  },
  {
    href: "/settings/pin/diagnostics",
    label: "Help & diagnostics",
    desc: "Cosmos server health, device logs, and software diagnostics.",
  },
  {
    href: "/settings/pin/fitness",
    label: "Fitness",
    desc: "Workouts stored locally on this Pin.",
  },
  {
    href: "/settings/pin/companion",
    label: "Companion app",
    desc: "Pair the Luma phone app with this Pin over Bluetooth.",
  },
];

export default function ConnectPinPage() {
  const {
    status,
    connectionMode,
    serviceStatus,
    connectionInfo,
    identity,
    device,
    error,
    remoteUnpaired,
    support,
    connect,
    disconnect,
    clearError,
    refreshService,
  } = usePinDevice();
  const [busy, setBusy] = useState(false);

  const usbConnected = status === "connected";
  const remotelyConnected = connectionMode === "remote" && serviceStatus === "online";
  const connected = usbConnected || remotelyConnected;
  const connecting = status === "connecting";
  // Center has no Pin it may reach remotely, so it is not waiting for one:
  // only USB setup (or this server's operator) changes that.
  const unpairedDetail = remoteUnpaired ? remoteLinkMessage(remoteUnpaired, "console") : null;

  async function onConnect() {
    setBusy(true);
    try {
      await connect();
    } catch {
      // The provider has already put the failure in `error`. This catch only
      // stops it becoming an unhandled rejection.
    } finally {
      setBusy(false);
    }
  }

  async function onDisconnect() {
    setBusy(true);
    try {
      await disconnect();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className={settings.section} data-testid="pin-connect">
        <div className={settings.sectionHeader}>
          <span className={settings.sectionTitle}>Your Ai Pin</span>
          <StatusChip
            tone={connected ? "live" : "off"}
            variant="tag"
            label={
              usbConnected
                ? "Connected over USB"
                : remotelyConnected
                  ? "Connected remotely"
                  : connecting
                    ? "Connecting over USB"
                    : serviceStatus === "checking"
                      ? "Checking wireless link"
                      : "Not connected"
            }
            detail={
              usbConnected
                ? "Connected to this Pin over USB."
                : remotelyConnected
                  ? "Connected securely to your paired Pin."
                  : unpairedDetail ?? "Your Pin doesn’t need to stay connected here. Use USB for setup, updates, or maintenance."
            }
          />
        </div>

        {support === null ? (
          <div className={styles.stateRow}>
            <span className={styles.busy}>Checking this browser…</span>
          </div>
        ) : !support.supported && !remotelyConnected ? (
          <div className={styles.stateRow}>
            <StatusMessage tone="warning">
              This browser cannot reach a Pin over USB.
              <ul className={styles.reasons}>
                {support.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </StatusMessage>
          </div>
        ) : null}

        {error && (usbConnected || connectionMode !== "remote") ? (
          <div className={styles.stateRow}>
            <StatusMessage
              tone="warning"
              onRetry={
                usbConnected
                  ? undefined
                  : () => void onConnect()
              }
            >
              {error}
            </StatusMessage>
          </div>
        ) : null}

        <div className={styles.row}>
          <span className={styles.rowText}>
            <span className={styles.rowTitle}>
              {usbConnected
                ? "USB maintenance connection"
                : remotelyConnected
                  ? device?.display_name ?? "Paired Pin"
                  : "Direct Pin connection"}
            </span>
            <span className={styles.rowDesc}>
              {usbConnected
                ? "Maintenance actions use this USB connection."
                : remotelyConnected
                  ? "Connected wirelessly. Plug in a USB cable when changing local settings or updating software."
                  : unpairedDetail ??
                    "Everyday settings live in Cosmos and work any time. Connect with a USB cable only for setup, software updates, eSIM, or logs."}
            </span>
          </span>
          {usbConnected ? (
            <span className={styles.actions}>
              <button
                type="button"
                className={styles.buttonDanger}
                disabled={busy}
                onClick={() => void onDisconnect()}
                data-testid="pin-disconnect"
              >
                Disconnect USB
              </button>
            </span>
          ) : (
            <span className={styles.actions}>
              {connectionMode === "remote" && !remotelyConnected ? (
                <button
                  type="button"
                  className={styles.buttonQuiet}
                  disabled={serviceStatus === "checking"}
                  onClick={() => void refreshService()}
                >
                  {serviceStatus === "checking" ? "Checking…" : "Check wireless link"}
                </button>
              ) : null}
              <button
                type="button"
                className={styles.button}
                disabled={busy || connecting || support?.supported === false}
                onClick={() => {
                  clearError();
                  void onConnect();
                }}
                data-testid="pin-connect-usb"
              >
                {connecting ? "Connecting…" : remotelyConnected ? "USB for maintenance" : "Connect over USB"}
              </button>
            </span>
          )}
        </div>

        {usbConnected ? (
          <>
            <DeviceRow label="Serial" value={connectionInfo?.serial ?? "—"} mono />
            <DeviceRow label="Device" value={connectionInfo?.name ?? "—"} />
            {identity ? (
              <>
                <DeviceRow
                  label="Model"
                  value={[identity.manufacturer, identity.model].filter(Boolean).join(" ") || "—"}
                />
                {identity.buildFingerprint ? (
                  <DeviceRow label="Build" value={identity.buildFingerprint} mono />
                ) : null}
                {!identity.recognizedAiPin ? (
                  <div className={styles.stateRow}>
                    <StatusMessage tone="warning">
                      This does not look like an Ai Pin. Installing Luma software on another
                      device is not supported and can leave it unusable.
                    </StatusMessage>
                  </div>
                ) : null}
              </>
            ) : (
              <div className={styles.stateRow}>
                <span className={styles.busy}>Reading device identity…</span>
              </div>
            )}
          </>
        ) : null}
      </section>

      {usbConnected || remotelyConnected || serviceStatus === "checking" ? (
        <section className={settings.section} data-testid="pin-server-state">
          <div className={settings.sectionHeader}>
            <span className={settings.sectionTitle}>Pin software</span>
            <StatusChip
              tone={
                serviceStatus === "online"
                  ? "live"
                  : serviceStatus === "offline"
                    ? "degraded"
                    : "off"
              }
              variant="tag"
              label={
                serviceStatus === "online"
                  ? "Answering"
                  : serviceStatus === "offline"
                    ? "Not answering"
                    : "Checking"
              }
              detail={
                "Whether the Luma service on this Pin is responding."
              }
            />
          </div>

          {serviceStatus === "online" ? (
            <>
              <DeviceRow label="Pin name" value={device?.display_name ?? "—"} />
              {device?.versions?.components.find((c) => c.role === "server")?.version_name ? (
                <DeviceRow
                  label="Luma runtime"
                  value={device.versions.components.find((c) => c.role === "server")!.version_name!}
                  mono
                />
              ) : null}
              {device?.versions?.os?.humane_display_version ? (
                <DeviceRow label="arcOS" value={device.versions.os.humane_display_version} mono />
              ) : null}
            </>
          ) : serviceStatus === "offline" ? (
            <div className={styles.stateRow}>
              <StatusMessage tone="warning" onRetry={() => void refreshService()}>
                USB is connected, but Luma isn’t responding yet. Keep your Pin unlocked. Center will keep trying.
              </StatusMessage>
            </div>
          ) : (
            <div className={styles.stateRow}>
              <span className={styles.busy}>Checking the Pin&rsquo;s software…</span>
            </div>
          )}

          {/* The index below always links Software & updates. Here it is the
              remedy, so it appears only when USB is connected and the software is not answering. */}
          {usbConnected && serviceStatus === "offline" ? (
            <div className={styles.row}>
              <span className={styles.rowText}>
                <span className={styles.rowTitle}>Repair the software</span>
                <span className={styles.rowDesc}>
                  If Luma still doesn&rsquo;t answer, check and repair it over USB.
                </span>
              </span>
              <Link className={settings.additionLink} href="/settings/pin/install">
                Software &amp; updates
              </Link>
            </div>
          ) : null}
        </section>
      ) : null}

      <section className={settings.section} data-testid="pin-console-index">
        <div className={settings.sectionHeader}>
          <span className={settings.sectionTitle}>Device maintenance</span>
        </div>

        {!connected ? (
          <div className={styles.noteRow}>
            <p className={styles.note}>
              Everyday settings live in Cosmos and work without a cable. The tools below
              inspect or update software directly on your Pin when you connect it over USB.
            </p>
          </div>
        ) : null}

        {CONSOLE_PANES.map((pane) => (
          <div className={styles.row} key={pane.href}>
            <span className={styles.rowText}>
              <span className={styles.rowTitle}>{pane.label}</span>
              <span className={styles.rowDesc}>{pane.desc}</span>
            </span>
            <Link className={settings.additionLink} href={pane.href}>
              Open
            </Link>
          </div>
        ))}

      </section>
    </>
  );
}

function DeviceRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className={styles.row}>
      <span className={styles.rowText}>
        <span className={styles.rowTitle}>{label}</span>
      </span>
      <span className={mono ? `${styles.value} ${styles.mono}` : styles.value}>{value}</span>
    </div>
  );
}
