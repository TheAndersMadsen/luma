"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useId, useMemo, useRef, useState } from "react";

import { ChevronLeft, SearchIcon } from "@/icons";
import styles from "./settings.module.css";
import {
  filterSettingsGroups,
  PIN_ADVANCED_GROUP,
  routeIsActive,
  settingsGroupsFor,
  type SettingsRoute,
} from "./settingsRegistry";
import { useOperatorEntitlement } from "./useOperatorEntitlement";

function NavLink({ route, pathname }: { route: SettingsRoute; pathname: string }) {
  const selected = routeIsActive(pathname, route);

  return (
    <Link
      href={route.href}
      data-testid={route.testid}
      className={`${styles.navLink} ${selected ? styles.active : ""}`}
      aria-current={selected ? "page" : undefined}
    >
      <span className={styles.linkLabel}>{route.label}</span>
      <span className={styles.arrowIcon} aria-hidden="true">
        <ChevronLeft size={14} />
      </span>
    </Link>
  );
}

export function SettingsNav() {
  const pathname = usePathname();
  const operator = useOperatorEntitlement();
  const searchId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");

  const groups = useMemo(
    () => filterSettingsGroups(settingsGroupsFor(operator), query),
    [operator, query],
  );
  const filtering = query.trim().length > 0;

  function clearFilter() {
    setQuery("");
    inputRef.current?.focus();
  }

  return (
    <nav className={styles.navContainer} aria-label="Settings">
      <div className={styles.navTop}>
        <Link href="/settings" className={styles.navHome}>
          <span aria-hidden="true">&larr;</span>
          All settings
        </Link>
        <div className={styles.navSearch} role="search">
          <label className={styles.srOnly} htmlFor={searchId}>
            Filter settings menu
          </label>
          <SearchIcon size={14} />
          <input
            ref={inputRef}
            id={searchId}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                clearFilter();
              }
            }}
            placeholder="Jump to setting…"
            autoComplete="off"
          />
          {query ? (
            <button
              type="button"
              className={styles.navSearchClear}
              onClick={clearFilter}
              aria-label="Clear filter"
            >
              ×
            </button>
          ) : null}
        </div>
      </div>

      {groups.length === 0 ? (
        <p className={styles.navEmpty} role="status">
          No matching settings.
        </p>
      ) : (
        groups.map((group) =>
          group.header === PIN_ADVANCED_GROUP && !filtering ? (
            <details
              className={styles.navAdvanced}
              key={group.header}
              open={group.routes.some((route) => routeIsActive(pathname, route)) || undefined}
            >
              <summary>{group.header}</summary>
              <div className={styles.groupLinks}>
                {group.routes.map((route) => (
                  <NavLink key={route.href} route={route} pathname={pathname} />
                ))}
              </div>
            </details>
          ) : (
            <div key={group.header} className={styles.group}>
              <span className={styles.categoryHeader}>{group.header}</span>
              <div className={styles.groupLinks}>
                {group.routes.map((route) => (
                  <NavLink key={route.href} route={route} pathname={pathname} />
                ))}
              </div>
            </div>
          ),
        )
      )}
    </nav>
  );
}
