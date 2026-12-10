"use client";

import Link from "next/link";
import { useState } from "react";
import settings from "../../settings.module.css";
import styles from "./panes.module.css";
import { StatusMessage, Switch } from "@/components/Status";
import { EmptyState, SectionSkeleton } from "@/components/States";
import { PIN_SERVICE_LOST_MESSAGE, useOptionalPinDevice } from "../PinDeviceProvider";
import { usePinPaneSession } from "./pinSession";
import type { SaveStatus } from "./useDeviceSettings";

/*
 * The shared furniture for every device pane.
 *
 * These wrap Center's own primitives rather than replacing them: a section is
 * `settings.module.css`'s `.section` (the same surface as
 * /settings/account/devices), an on/off control is the privacy pane's
 * <Switch>, and anything that failed is <StatusMessage>. The panes below
 * therefore inherit Center's one rule about failure colour without restating
 * it seven times.
 */

/**
 * The state every one of these panes is in until a Pin is plugged in, and the
 * different state it is in when a Pin IS plugged in but has no Device Services.
 *
 * Both are ABSENCES, not failures: neither offers a "Try again" that cannot
 * work. They differ in the action that resolves them, which is the whole reason
 * they are told apart. A stock Pin without Luma answers ADB perfectly and has
 * no Device Services app to read settings from. Telling that wearer to "connect a Pin" would
 * send them round a loop they are already at the end of.
 */
export function DeviceRequired({
  what,
  connectionError,
  attachedWithoutServer = false,
  cosmosAction,
}: {
  /** What this pane would show, e.g. "eSIM profiles". */
  what: string;
  connectionError?: string | null;
  /** A device is attached, but Device Services is not answering. */
  attachedWithoutServer?: boolean;
  /** Optional link to the Cosmos-backed everyday equivalent. */
  cosmosAction?: { label: string; href: string };
}) {
  const pinDevice = useOptionalPinDevice();
  const [connecting, setConnecting] = useState(false);
  const canUsb = Boolean(pinDevice?.support?.supported);

  async function onConnectUsb() {
    if (!pinDevice || connecting) return;
    setConnecting(true);
    try {
      await pinDevice.connect();
    } catch {
      // Provider records any USB chooser/connect error.
    } finally {
      setConnecting(false);
    }
  }

  return (
    <section className={settings.section} data-testid="pin-device-required">
      <div className={settings.sectionHeader}>
        <span className={settings.sectionTitle}>
          {attachedWithoutServer ? "Waiting for your Pin" : "Pin not connected"}
        </span>
      </div>
      {attachedWithoutServer ? (
        <EmptyState
          inline
          title="USB is connected, but Luma isn’t responding yet."
          detail={`Keep your Pin connected and unlocked. Center will keep trying to load ${what}.`}
          action={{ label: "Check connection", href: "/settings/pin" }}
        />
      ) : (
        <div className={styles.formRow}>
          <p className={styles.formHelp}>
            Connect your Pin with a USB cable (or wake it on Wi-Fi) to inspect {what}. Everyday
            settings live in Cosmos and work any time without a Pin connected.
          </p>
          <div className={styles.actionRow}>
            {canUsb ? (
              <button
                type="button"
                className={styles.primaryButton}
                disabled={connecting}
                onClick={() => void onConnectUsb()}
              >
                {connecting ? "Connecting…" : "Connect Pin via USB"}
              </button>
            ) : (
              <Link className={styles.secondaryButton} href="/settings/pin">
                Connection options
              </Link>
            )}
            {pinDevice ? (
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => void pinDevice.refreshService()}
              >
                Check again
              </button>
            ) : null}
            {cosmosAction ? (
              <Link className={styles.quietButton} href={cosmosAction.href}>
                {cosmosAction.label}
              </Link>
            ) : null}
          </div>
        </div>
      )}
      {connectionError ? (
        <div className={settings.stateRow}>
          <StatusMessage tone="warning">{connectionError}</StatusMessage>
        </div>
      ) : null}
    </section>
  );
}

/** A maintenance surface that intentionally requires physical possession over USB. */
export function UsbRequired({
  what,
  cosmosNote,
  cosmosAction,
}: {
  what: string;
  /** Optional clarification of what already works in Cosmos without USB. */
  cosmosNote?: string;
  cosmosAction?: { label: string; href: string };
}) {
  const pinDevice = useOptionalPinDevice();
  const [connecting, setConnecting] = useState(false);
  const canUsb = Boolean(pinDevice?.support?.supported);

  async function onConnectUsb() {
    if (!pinDevice || connecting) return;
    setConnecting(true);
    try {
      await pinDevice.connect();
    } catch {
      // Provider records any USB chooser/connect error.
    } finally {
      setConnecting(false);
    }
  }

  return (
    <section className={settings.section} data-testid="pin-usb-required">
      <div className={settings.sectionHeader}>
        <span className={settings.sectionTitle}>Connect your Pin with a USB cable</span>
      </div>
      <div className={styles.formRow}>
        <p className={styles.formHelp}>
          A USB cable is required to manage {what}.{" "}
          {cosmosNote ?? "Everything synced with Cosmos works any time without plugging in."}
        </p>
        <div className={styles.actionRow}>
          {canUsb ? (
            <button
              type="button"
              className={styles.primaryButton}
              disabled={connecting}
              onClick={() => void onConnectUsb()}
            >
              {connecting ? "Connecting…" : "Connect Pin via USB"}
            </button>
          ) : (
            <Link className={styles.secondaryButton} href="/settings/pin">
              Connection help
            </Link>
          )}
          {cosmosAction ? (
            <Link className={styles.quietButton} href={cosmosAction.href}>
              {cosmosAction.label}
            </Link>
          ) : null}
        </div>
      </div>
      {pinDevice?.error && pinDevice.connectionMode !== "remote" ? (
        <div className={settings.stateRow}>
          <StatusMessage tone="warning">{pinDevice.error}</StatusMessage>
        </div>
      ) : null}
    </section>
  );
}

/**
 * "This Pin's server stopped answering", shown ONLY when an already-live Pin
 * session drops mid-session (such as a USB-attached Pin rebooting during an
 * install). An asleep or unplugged Pin is normal for a Cosmos thin client and
 * never raises a global banner across maintenance panes.
 */
export function PinServiceLostBanner() {
  const { client, connectionMode, serviceLost, connectionError } = usePinPaneSession();
  const pinDevice = useOptionalPinDevice();
  if (!client || !serviceLost) return null;
  const fallback =
    connectionMode === "usb"
      ? "Your Pin stopped responding over USB. Reconnecting…"
      : PIN_SERVICE_LOST_MESSAGE;
  return (
    <div className={settings.stateRow} data-testid="pin-service-lost">
      <StatusMessage
        tone="warning"
        onRetry={connectionMode === "remote" && pinDevice ? () => void pinDevice.refreshService() : undefined}
      >
        {connectionError && connectionError !== PIN_SERVICE_LOST_MESSAGE ? connectionError : fallback}
      </StatusMessage>
    </div>
  );
}

/** One settings surface, identical in shape to /settings/account/devices. */
export function PaneSection({
  title,
  action,
  testId,
  children,
}: {
  title: string;
  action?: React.ReactNode;
  testId?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={settings.section} data-testid={testId}>
      <div className={settings.sectionHeader}>
        <span className={settings.sectionTitle}>{title}</span>
        {action ?? null}
      </div>
      {children}
    </section>
  );
}

/**
 * The gate in front of a control that wipes a whole category off the device.
 *
 * `confirm()` is what the rest of this console uses for a single record, and it
 * is enough there. It is not enough here. Its default button is the destructive
 * one in every browser the console runs in, so a stray click on "Delete all"
 * followed by a reflexive Enter destroys the category before any sentence has
 * been read, and unlike one note, there is nothing left to compare against
 * afterwards to notice it happened.
 *
 * So the first press only ARMS. It swaps the control for the question, which
 * names the count and the category, and for two buttons in a different place
 * from the one just pressed: Cancel first, the destructive one second, neither
 * focused. Nothing reaches the Pin until that second press.
 */
export function ArmedClearControl({
  armed,
  question,
  armLabel,
  confirmLabel,
  busy = false,
  disabled = false,
  onArm,
  onCancel,
  onConfirm,
  testId,
}: {
  armed: boolean;
  /** States the count and the category. */
  question: string;
  armLabel: string;
  confirmLabel: string;
  /** The clear is in flight. */
  busy?: boolean;
  /**
   * Some other device operation is running, so a wipe must not start.
   *
   * Applies in BOTH states. Gating only the arm button would mean a control
   * armed a moment earlier stays live and confirms into whatever else started
   * after it was armed.
   */
  disabled?: boolean;
  onArm: () => void;
  onCancel: () => void;
  onConfirm: () => void;
  testId?: string;
}) {
  if (!armed) {
    return (
      <div className={styles.clearRow} data-testid={testId}>
        <button
          type="button"
          className={styles.linkButton}
          onClick={onArm}
          disabled={disabled}
          data-testid={testId ? `${testId}-arm` : undefined}
        >
          {armLabel}
        </button>
      </div>
    );
  }

  return (
    <div className={styles.clearRow} data-testid={testId} data-armed="true">
      {/* Announced, because arming changed the meaning of the next click. */}
      <p className={styles.clearQuestion} role="alert">
        {question}
      </p>
      <span className={styles.chipRow}>
        <button
          type="button"
          className={styles.quietButton}
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
        {/* Cancel stays reachable whatever else is running. Only the wipe is gated. */}
        <button
          type="button"
          className={styles.dangerButton}
          onClick={onConfirm}
          disabled={busy || disabled}
          data-testid={testId ? `${testId}-confirm` : undefined}
        >
          {busy ? "Deleting…" : confirmLabel}
        </button>
      </span>
    </div>
  );
}

/** A labelled control, its help prose, and any inline validation. */
export function FormRow({
  label,
  htmlFor,
  help,
  children,
  testId,
}: {
  label: string;
  htmlFor?: string;
  help?: React.ReactNode;
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className={styles.formRow} data-testid={testId}>
      <div className={styles.field}>
        {htmlFor ? (
          <label className={styles.formLabel} htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className={styles.formLabel}>{label}</span>
        )}
        {children}
        {help ? <p className={styles.formHelp}>{help}</p> : null}
      </div>
    </div>
  );
}

/** Copy on the left, one <Switch> on the right. */
export function ToggleRow({
  copy,
  checked,
  onChange,
  disabled = false,
  ariaLabel,
}: {
  copy: React.ReactNode;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  ariaLabel: string;
}) {
  return (
    <div className={styles.toggleRow}>
      <span className={styles.toggleCopy}>{copy}</span>
      <Switch
        checked={checked}
        onChange={onChange}
        disabled={disabled}
        ariaLabel={ariaLabel}
      />
    </div>
  );
}

/** The save affordance, with the save state rendered next to it, not under it. */
export function SaveBar({
  status,
  error,
  dirty,
  onSave,
  label = "Save changes",
}: {
  status: SaveStatus;
  error: string | null;
  dirty: boolean;
  onSave: () => void;
  label?: string;
}) {
  return (
    <div className={styles.saveBar}>
      {status === "saving" ? (
        <span className={styles.saveState} role="status" aria-live="polite">Saving…</span>
      ) : status === "saved" ? (
        <span className={`${styles.saveState} ${styles.saveStateSaved}`} role="status" aria-live="polite">Saved</span>
      ) : null}
      <button
        type="button"
        className={styles.primaryButton}
        disabled={!dirty || status === "saving"}
        onClick={onSave}
        data-testid="pin-save-button"
      >
        {status === "saving" ? "Saving…" : label}
      </button>
      {status === "error" && error ? (
        <StatusMessage tone="danger">{error}</StatusMessage>
      ) : null}
    </div>
  );
}

/**
 * Loading / failed states for a pane whose whole body comes from the device.
 *
 * Deliberately keyed on the ERROR, not on a loading flag: React Query reports
 * neither `isLoading` nor an error for a refetch that is queued but has not
 * started, and branching on the flag renders a blank pane in that window.
 * "Not failed yet" is the skeleton.
 */
export function PaneLoadState({
  error,
  onRetry,
  rows = 4,
}: {
  error: string | null;
  onRetry: () => void;
  rows?: number;
}) {
  if (!error) return <SectionSkeleton rows={rows} />;
  return (
    <section className={settings.section}>
      <div className={settings.stateRow}>
        <StatusMessage tone="warning" onRetry={onRetry}>
          {error}
        </StatusMessage>
      </div>
    </section>
  );
}

/**
 * The cross-link every pane carries to the OTHER feature-flag authority.
 *
 * Center's /settings/account/features is a cloud allowlist for the wearer's
 * account; /settings/pin/flags writes the device's own assignment set. They are
 * different authorities with overlapping vocabulary, so the distinction is
 * stated in the UI rather than left for a support thread to discover.
 */
export function CrossAuthorityNote({
  children,
  href,
  linkLabel,
}: {
  children: React.ReactNode;
  href: string;
  linkLabel: string;
}) {
  return (
    <div className={settings.additionRow}>
      <span className={settings.additionRowText}>
        <span className={settings.additionRowDesc}>{children}</span>
      </span>
      <Link className={settings.additionLink} href={href}>
        {linkLabel}
      </Link>
    </div>
  );
}
