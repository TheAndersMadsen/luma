"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronLeft, SearchIcon } from "@/icons";
import styles from "./settings.module.css";
import {
  filterSettingsGroups,
  PIN_ADVANCED_GROUP,
  settingsGroupsFor,
  type SettingsGroup,
} from "./settingsRegistry";
import { useOperatorEntitlement } from "./useOperatorEntitlement";
import { useAssistantStatus } from "@/components/AiMicChat";
import { COMMUNITY_DISCORD_URL } from "@/lib/community";
import { formatLastSeen } from "@/lib/format";
import { useDeviceStatus, usePairedPins } from "@/lib/queries";

function SettingLinks({
  group,
  assistantModel,
}: {
  group: SettingsGroup;
  assistantModel?: string;
}) {
  return (
    <div>
      {group.routes.map((route) => {
        const badge =
          route.scope === "device"
            ? "On Pin"
            : route.href === "/settings/account/services" && assistantModel
              ? assistantModel
              : null;
        return (
          <Link className={styles.settingsIndexRow} href={route.href} key={route.href}>
            <span className={styles.additionRowText}>
              <span className={styles.additionRowTitleRow}>
                <span className={styles.additionRowTitle}>{route.label}</span>
                {badge ? <span className={styles.scopeBadge}>{badge}</span> : null}
              </span>
              <span className={styles.additionRowDesc}>{route.description}</span>
            </span>
            <span className={styles.settingsIndexAction} aria-hidden="true">
              <ChevronLeft size={16} />
            </span>
          </Link>
        );
      })}
    </div>
  );
}

function PinOverview() {
  const status = useDeviceStatus({ retry: false });
  const pairing = usePairedPins();
  const device = status.data?.devices[0];
  // INFERRED Luma navigation: a saved account pairing or a status report is
  // evidence of an existing Pin, even when it is asleep or temporarily offline.
  // Neither USB attachment nor this card asserts which APKs are installed;
  // the existing software page checks that on the device itself.
  const existingPin = Boolean(device || pairing.data?.devices.length);
  const needsSetup =
    !existingPin &&
    !status.isError &&
    status.data?.state === "live" &&
    !pairing.isError &&
    pairing.data?.devices.length === 0;
  const unreadable = status.isError || status.data?.state === "degraded";
  const online = !unreadable && device && Date.now() / 1000 - device.reported_at_epoch < 600;
  const detail = status.isPending
    ? "Checking your Pin…"
    : unreadable
      ? "Status unavailable. Your pairing is unchanged."
      : device
        ? online
          ? `Online · ${Math.round(device.battery_percent)}% battery${device.battery_charging ? " · Charging" : ""}`
          : `Last seen ${formatLastSeen(device.reported_at_epoch)} · ${Math.round(device.battery_percent)}% battery`
        : "Battery, connection and your paired Pins.";

  return (
    <div className={styles.pinOverview}>
      <Link href="/settings/account/devices" className={styles.pinOverviewLink}>
        <span className={styles.pinArtwork} aria-hidden="true">
          <span />
        </span>
        <span className={styles.pinOverviewText}>
          <strong>My Ai Pin</strong>
          <span>
            <i className={online ? styles.onlineDot : styles.neutralDot} aria-hidden="true" />
            {detail}
          </span>
          <small>
            Manage your Pin <span aria-hidden="true">&rarr;</span>
          </small>
        </span>
      </Link>
      <div className={styles.setupShortcut}>
        {needsSetup ? (
          <>
            <strong>A little help getting started?</strong>
            <span>Connect your Pin. We&rsquo;ll guide you through the rest.</span>
            <Link href="/settings/pin/setup" className={styles.setupShortcutAction}>
              Set up a Pin <span aria-hidden="true">&rarr;</span>
            </Link>
          </>
        ) : (
          <>
            <strong>
              {existingPin ? "Keep your Pin running smoothly" : "Need a hand with your Pin?"}
            </strong>
            <span>Check your software or get help with a connection or playback issue.</span>
            <Link href="/settings/pin/install" className={styles.setupShortcutAction}>
              Software &amp; updates <span aria-hidden="true">&rarr;</span>
            </Link>
            <Link href="/settings/pin/diagnostics" className={styles.setupShortcutAction}>
              Help &amp; diagnostics <span aria-hidden="true">&rarr;</span>
            </Link>
            <a
              href={COMMUNITY_DISCORD_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.setupShortcutAction}
            >
              Ask the community on Discord <span aria-hidden="true">&rarr;</span>
            </a>
          </>
        )}
      </div>
    </div>
  );
}

export function SettingsIndex() {
  const searchId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const operator = useOperatorEntitlement();
  const assistant = useAssistantStatus();
  const assistantModel =
    assistant.data?.assistant &&
    assistant.data.model &&
    assistant.data.model !== "unknown" &&
    assistant.data.model !== "unreachable"
      ? assistant.data.model
      : undefined;
  const searching = query.trim().length > 0;

  const visibleGroups = useMemo(
    () =>
      filterSettingsGroups(settingsGroupsFor(operator), query, {
        excludeOverviewShortcuts: true,
      }),
    [operator, query],
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      input.current?.focus();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  function clearSearch() {
    setQuery("");
    input.current?.focus();
  }

  return (
    <>
      <div className={styles.settingsWelcome}>
        <p>Make your Pin feel like yours.</p>
        <div className={styles.settingsSearch} role="search">
          <label className={styles.srOnly} htmlFor={searchId}>
            Search settings
          </label>
          <SearchIcon size={18} />
          <input
            ref={input}
            id={searchId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                clearSearch();
              }
            }}
            placeholder="Find a setting"
            autoComplete="off"
          />
          {query ? (
            <button type="button" onClick={clearSearch} aria-label="Clear search">
              ×
            </button>
          ) : (
            <kbd className={styles.searchShortcutHint} aria-hidden="true">
              /
            </kbd>
          )}
        </div>
      </div>

      {!searching ? (
        <PinOverview />
      ) : (
        <p className={styles.searchCaption}>Results for &ldquo;{query.trim()}&rdquo;</p>
      )}

      {visibleGroups.length === 0 ? (
        <div className={styles.settingsNoResults}>
          <p role="status">
            No settings match &ldquo;{query.trim()}&rdquo;. Try a different word, like music, Wi-Fi
            or passcode.
          </p>
        </div>
      ) : (
        <div className={styles.settingsGrid}>
          {visibleGroups.map((group) =>
            group.header === PIN_ADVANCED_GROUP && !searching ? (
              <details className={styles.advancedSettings} key={group.header}>
                <summary>
                  <span>
                    <strong>Advanced</strong>
                    <small>{group.description}</small>
                  </span>
                  <span className={styles.disclosureMark} aria-hidden="true">
                    +
                  </span>
                </summary>
                <SettingLinks group={group} />
              </details>
            ) : (
              <section
                className={styles.settingsCategory}
                key={group.header}
                aria-label={group.header}
              >
                <div className={styles.categoryIntro}>
                  <h2>{group.header}</h2>
                  <p>{group.description}</p>
                </div>
                <SettingLinks group={group} assistantModel={assistantModel} />
              </section>
            ),
          )}
        </div>
      )}
    </>
  );
}
