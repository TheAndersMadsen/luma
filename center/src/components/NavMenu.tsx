"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useRef, useState } from "react";
import styles from "./shell.module.css";
import {
  AccountAvatar,
  AiMicIcon,
  ChevronLeft,
  CommunityIcon,
  ExternalLinkIcon,
  GenericMusicIcon,
  HealthIcon,
  InfoIcon,
  SettingsIcon,
  SignOutIcon,
  UpdatesIcon,
  WifiIcon,
} from "@/icons";
import type { AssistantStatus } from "./AiMicChat";
import { CenterRuntimeVersionContext } from "./Providers";
import { SessionIdentityContext } from "./SessionReconnect";
import { COMMUNITY_DISCORD_URL } from "@/lib/community";
import type { UpdateOverview } from "@/lib/contracts/updates";
import { formatLastSeen } from "@/lib/format";
import { useDeviceStatus, usePairedPins } from "@/lib/queries";
import { rememberedPinRelease } from "@/lib/updateNotices";
import { UPDATES_SETTINGS_HREF, updateNotice } from "@/lib/updatesPresentation";

function accountInitials(displayName: string | null, email: string | null): string | null {
  const source = displayName?.trim() || "";
  if (source) {
    const parts = source.split(/\s+/).filter(Boolean);
    const first = parts.at(0)?.[0] ?? "";
    const last = parts.length >= 2 ? (parts.at(-1)?.[0] ?? "") : "";
    return `${first}${last}`.toUpperCase() || null;
  }
  const address = email?.trim() || "";
  return address ? address.slice(0, 1).toUpperCase() : null;
}

function isRouteMatch(pathname: string, href: string, exact = false): boolean {
  if (exact) return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * NavMenu, the account popover, bottom-right of every signed-in page.
 *
 * Keeps the recovered Humane trigger (`account-menu-button` + avatar + caret)
 * and expands the popover into a crisp, glanceable account & Ai Pin utility
 * card: wearer identity, honest live Pin status, high-frequency shortcuts
 * (Settings, Assistant & voice, Music, Wi-Fi QR code, operator updates),
 * versioned Center info, and a clearly separated Sign out control.
 */
export function NavMenu() {
  const pathname = usePathname();
  const identity = useContext(SessionIdentityContext);
  const runtimeVersion = useContext(CenterRuntimeVersionContext);

  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLElement>(null);

  const operator = identity?.operator === true;

  // Read cached status populated by FloatingAssistant and UpdateBanner without
  // issuing extra background requests while the menu is closed.
  const { data: assistant } = useQuery<AssistantStatus | null>({
    queryKey: ["assistant-status"],
    queryFn: () => null,
    enabled: false,
  });
  const { data: updatesOverview } = useQuery<UpdateOverview | null>({
    queryKey: ["center-updates"],
    queryFn: () => null,
    enabled: false,
  });

  // Lazily load Pin telemetry & pairing roster only once the wearer opens the
  // popover; shares the exact TanStack Query keys with Settings.
  const deviceStatus = useDeviceStatus({ retry: false, enabled: open });
  const pairedPins = usePairedPins({ enabled: open });

  const [rememberedPin, setRememberedPin] = useState<string | null>(null);
  useEffect(() => {
    setRememberedPin(rememberedPinRelease());
  }, [open]);

  const pendingUpdate =
    operator && updatesOverview ? Boolean(updateNotice(updatesOverview, rememberedPin)) : false;

  // Close automatically on navigation (including browser back/forward).
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Click-away, Escape, and vertical arrow-key navigation while open.
  useEffect(() => {
    if (!open) return;

    function onPointerDown(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }

      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      const items = Array.from(
        dropdownRef.current?.querySelectorAll<HTMLElement>("a[href], button:not([disabled])") ?? [],
      );
      if (items.length === 0) return;

      event.preventDefault();
      const current = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Home") {
        items.at(0)?.focus();
      } else if (event.key === "End") {
        items.at(-1)?.focus();
      } else if (event.key === "ArrowDown") {
        items.at(current < 0 || current >= items.length - 1 ? 0 : current + 1)?.focus();
      } else if (event.key === "ArrowUp") {
        items.at(current <= 0 ? items.length - 1 : current - 1)?.focus();
      }
    }

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  function signOut() {
    setOpen(false);
    // Full navigation to RP-initiated logout so both local cookies and
    // Keycloak's SSO session terminate cleanly.
    window.location.href = "/api/auth/logout";
  }

  const email = identity?.email?.trim() || null;
  const rawName = identity?.name?.trim() || null;
  const displayName = rawName && rawName !== email ? rawName : null;
  const primaryIdentity = displayName ?? email ?? "Account";
  const secondaryIdentity = displayName && email ? email : !email ? "Name & profile" : null;
  const initials = accountInitials(displayName, email);

  const device = deviceStatus.data?.devices[0];
  const existingPin = Boolean(device || pairedPins.data?.devices.length);
  const needsSetup =
    !existingPin &&
    !deviceStatus.isError &&
    deviceStatus.data?.state === "live" &&
    !pairedPins.isError &&
    pairedPins.data?.devices.length === 0;
  const unreadable = deviceStatus.isError || deviceStatus.data?.state === "degraded";
  const online = !unreadable && Boolean(device) && Date.now() / 1000 - device!.reported_at_epoch < 600;

  let pinTone: "online" | "warning" | "muted" = "muted";
  let pinLabel = "My Ai Pin";
  let pinMeta = existingPin ? "Paired" : "Manage";
  let pinHref = "/settings/account/devices";

  if (needsSetup) {
    pinTone = "muted";
    pinLabel = "Set up your Ai Pin";
    pinMeta = "Start →";
    pinHref = "/settings/pin/setup";
  } else if (deviceStatus.isPending || (!device && pairedPins.isPending)) {
    pinMeta = "Checking…";
  } else if (unreadable) {
    pinTone = "warning";
    pinMeta = "Status unavailable";
  } else if (device) {
    if (online) {
      pinTone = "online";
      const battery = Math.round(device.battery_percent);
      pinMeta = device.battery_charging ? `Charging · ${battery}%` : `Online · ${battery}%`;
    } else {
      pinTone = "muted";
      pinMeta = `Last seen ${formatLastSeen(device.reported_at_epoch)}`;
    }
  }

  const assistantModel =
    assistant?.assistant &&
    assistant.model &&
    assistant.model !== "unknown" &&
    assistant.model !== "unreachable"
      ? assistant.model
      : assistant && !assistant.assistant
        ? "Set up"
        : null;

  const profileActive = isRouteMatch(pathname, "/settings/account/details");
  const pinActive = isRouteMatch(pathname, pinHref);
  const settingsActive = isRouteMatch(pathname, "/settings", true);
  const assistantActive = isRouteMatch(pathname, "/settings/account/services");
  const musicActive = isRouteMatch(pathname, "/settings/account/music");
  const healthActive = isRouteMatch(pathname, "/health");
  const wifiActive = isRouteMatch(pathname, "/wifi");
  const updatesActive = isRouteMatch(pathname, UPDATES_SETTINGS_HREF);
  const aboutActive = isRouteMatch(pathname, "/settings/about");

  return (
    <div className={styles.navMenu} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.navMenuTrigger} ${open ? styles.navMenuTriggerOpen : ""}`}
        data-testid="account-menu-button"
        aria-label="Account menu"
        aria-controls="account-navigation"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={styles.navMenuIcon}>
          <AccountAvatar size={25} />
          {pendingUpdate ? <span className={styles.navMenuTriggerBadge} aria-hidden="true" /> : null}
        </span>
        <span
          className={`${styles.navMenuCaret} ${open ? styles.navMenuCaretOpen : ""}`}
          aria-hidden="true"
        >
          <ChevronLeft size={14} />
        </span>
      </button>

      {open ? (
        <nav
          ref={dropdownRef}
          id="account-navigation"
          className={styles.navMenuDropdown}
          aria-label="Account"
        >
          <div className={styles.navMenuHeader}>
            <Link
              href="/settings/account/details"
              aria-current={profileActive ? "page" : undefined}
              className={`${styles.navMenuProfile} ${profileActive ? styles.navMenuItemActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuAvatar} aria-hidden="true">
                {initials ?? <AccountAvatar size={22} />}
              </span>
              <span className={styles.navMenuProfileText}>
                <span className={styles.navMenuProfileName}>{primaryIdentity}</span>
                {secondaryIdentity ? (
                  <span className={styles.navMenuProfileSub}>{secondaryIdentity}</span>
                ) : null}
              </span>
              <span className={styles.navMenuRowChevron} aria-hidden="true">
                <ChevronLeft size={13} />
              </span>
            </Link>

            <Link
              href={pinHref}
              aria-current={pinActive ? "page" : undefined}
              className={`${styles.navMenuPinCard} ${pinActive ? styles.navMenuPinCardActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuPinLeft}>
                <i
                  className={`${styles.navMenuPinDot} ${
                    pinTone === "online"
                      ? styles.navMenuPinDotOnline
                      : pinTone === "warning"
                        ? styles.navMenuPinDotWarning
                        : ""
                  }`}
                  aria-hidden="true"
                />
                <span className={styles.navMenuPinTitle}>{pinLabel}</span>
              </span>
              <span
                className={`${styles.navMenuPinMeta} ${needsSetup ? styles.navMenuPinMetaAccent : ""}`}
              >
                {pinMeta}
              </span>
            </Link>
          </div>

          <div className={styles.navMenuDivider} role="separator" />

          <div className={styles.navMenuSection}>
            <Link
              href="/settings"
              aria-current={settingsActive ? "page" : undefined}
              className={`${styles.navMenuItem} ${settingsActive ? styles.navMenuItemActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <SettingsIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>Settings</span>
            </Link>

            <Link
              href="/settings/account/services"
              aria-current={assistantActive ? "page" : undefined}
              className={`${styles.navMenuItem} ${assistantActive ? styles.navMenuItemActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <AiMicIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>Assistant &amp; voice</span>
              {assistantModel ? (
                <span className={styles.navMenuItemMeta}>{assistantModel}</span>
              ) : null}
            </Link>

            <Link
              href="/settings/account/music"
              aria-current={musicActive ? "page" : undefined}
              className={`${styles.navMenuItem} ${musicActive ? styles.navMenuItemActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <GenericMusicIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>Music</span>
            </Link>

            <Link
              href="/health"
              aria-current={healthActive ? "page" : undefined}
              className={`${styles.navMenuItem} ${healthActive ? styles.navMenuItemActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <HealthIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>Health</span>
            </Link>

            <Link
              href="/wifi"
              aria-current={wifiActive ? "page" : undefined}
              className={`${styles.navMenuItem} ${wifiActive ? styles.navMenuItemActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <WifiIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>Wi-Fi QR code</span>
            </Link>

            {operator ? (
              <Link
                href={UPDATES_SETTINGS_HREF}
                aria-current={updatesActive ? "page" : undefined}
                className={`${styles.navMenuItem} ${updatesActive ? styles.navMenuItemActive : ""}`}
                onClick={() => setOpen(false)}
              >
                <span className={styles.navMenuItemIcon} aria-hidden="true">
                  <UpdatesIcon size={16} />
                </span>
                <span className={styles.navMenuItemLabel}>Software updates</span>
                {pendingUpdate ? (
                  <span className={styles.navMenuUpdatePill}>Update</span>
                ) : null}
              </Link>
            ) : null}
          </div>

          <div className={styles.navMenuDivider} role="separator" />

          <div className={styles.navMenuSection}>
            <Link
              href="/settings/about"
              aria-current={aboutActive ? "page" : undefined}
              className={`${styles.navMenuItem} ${aboutActive ? styles.navMenuItemActive : ""}`}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <InfoIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>About Center</span>
              {runtimeVersion ? (
                <span className={styles.navMenuItemMeta}>{runtimeVersion}</span>
              ) : null}
            </Link>

            <a
              href={COMMUNITY_DISCORD_URL}
              target="_blank"
              rel="noopener noreferrer"
              className={styles.navMenuItem}
              onClick={() => setOpen(false)}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <CommunityIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>Community Discord</span>
              <span className={styles.navMenuExternal} aria-hidden="true">
                <ExternalLinkIcon size={13} />
              </span>
            </a>
          </div>

          <div className={styles.navMenuDivider} role="separator" />

          <div className={styles.navMenuSection}>
            <button
              type="button"
              className={`${styles.navMenuItem} ${styles.navMenuSignOut}`}
              onClick={() => void signOut()}
            >
              <span className={styles.navMenuItemIcon} aria-hidden="true">
                <SignOutIcon size={16} />
              </span>
              <span className={styles.navMenuItemLabel}>Sign out</span>
            </button>
          </div>
        </nav>
      ) : null}
    </div>
  );
}
