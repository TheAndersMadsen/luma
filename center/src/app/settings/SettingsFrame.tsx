"use client";

import Link from "next/link";

import { BackIcon } from "@/icons";
import { Shell } from "@/components/Shell";
import buttons from "@/components/buttons.module.css";
import type { SettingsScope } from "./settingsRegistry";
import { SettingsNav } from "./SettingsNav";
import styles from "./settings.module.css";

/** Shared settings master/detail chrome, including public utilities such as /wifi. */
export function SettingsFrame({
  children,
  title,
  group,
  description,
  scope,
  backHref,
  backLabel,
  showAiMic = true,
  overview = false,
}: {
  children: React.ReactNode;
  title: string;
  group?: string;
  description?: string;
  scope?: SettingsScope;
  backHref: string;
  backLabel: string;
  showAiMic?: boolean;
  overview?: boolean;
}) {
  return (
    <Shell showAiMic={showAiMic}>
      <div className={`${styles.sysLayout} ${overview ? styles.settingsOverview : ""}`}>
        {!overview ? (
          <aside className={styles.sysLayoutSidebar}>
            <SettingsNav />
          </aside>
        ) : null}

        <div role="article" className={styles.article}>
          <header
            className={`${styles.settingsPageHeader} ${overview ? styles.settingsPageHeaderOverview : ""}`}
          >
            <div className={styles.settingsPageHeaderLeftButton}>
              <Link
                href={backHref}
                aria-label={backLabel}
                title={backLabel}
                className={buttons.circularButton}
              >
                <BackIcon size={20} />
              </Link>
            </div>
            <div className={styles.settingsPageHeaderTitleGroup}>
              {!overview && group && group !== title ? (
                <nav className={styles.settingsBreadcrumb} aria-label="Settings breadcrumb">
                  <Link href="/settings" className={styles.settingsBreadcrumbLink}>
                    Settings
                  </Link>
                  <span className={styles.settingsBreadcrumbSep} aria-hidden="true">
                    /
                  </span>
                  <span className={styles.settingsPageHeaderSubtitle}>{group}</span>
                </nav>
              ) : null}
              <div className={styles.settingsPageHeaderTitleRow}>
                <h1 className={styles.settingsPageHeaderTitle}>{title}</h1>
                {!overview && scope === "device" ? (
                  <span className={styles.scopeBadgeHeader} title="Saved on the Pin itself; requires a USB or remote Pin connection">
                    On Pin
                  </span>
                ) : null}
              </div>
              {!overview && description ? (
                <p className={styles.settingsPageHeaderDescription}>{description}</p>
              ) : null}
            </div>
          </header>

          {children}
        </div>
      </div>
    </Shell>
  );
}
