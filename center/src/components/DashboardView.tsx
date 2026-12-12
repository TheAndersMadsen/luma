"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useTransition } from "react";
import { CaptureThumbnail, frameState } from "@/components/CaptureThumbnail";
import { MemoriesTimeline } from "@/components/MemoriesTimeline";
import { MusicArtwork } from "@/components/MusicArtwork";
import { MusicProviderIcon } from "@/components/MusicProviderIcon";
import { Page, PageHeader } from "@/components/Page";
import { Shell } from "@/components/Shell";
import { CardsSkeleton, EmptyState, ErrorState } from "@/components/States";
import { SessionExpiredClause, StatusMessage } from "@/components/Status";
import styles from "@/components/memories.module.css";
import { AiMicIcon, HealthIcon, PhoneIcon } from "@/icons";
import {
  parseDashboardFilter,
  parseDashboardViewMode,
  type DashboardFilter,
  type DashboardViewMode,
} from "@/lib/contracts/dashboard";
import {
  buildDashboardHref,
  countDashboardItems,
  DASHBOARD_FILTER_LABELS,
  DASHBOARD_FILTER_ORDER,
  DASHBOARD_SECTION_LINKS,
  formatPartNameList,
  partsInState,
  selectFrontpageSlots,
} from "@/lib/dashboardModel";
import { albumTint, callDisplayName, formatTimestamp, isSealedEvent } from "@/lib/format";
import { musicPresentation, musicProviderLabel } from "@/lib/musicActivityPresentation";
import { useDashboard, type DashboardQueryData } from "@/lib/queries";
import { useNutritionGlance } from "@/components/NutritionToday";

const MEMORIES_DESCRIPTION = "Recent photos, notes, music, and answers from your Ai Pin.";

/*
 * The Health tile. humane.center had a Health page gated behind the per-user
 * `healthPage` allowlist (`flag_overrides.rs`); its contents were never
 * recovered, so the old tile just said "Coming soon". This one shows the
 * wearer's own nutrition for today and opens the Health page. It fetches its own
 * glance and renders nothing when there is nothing to show, so it never prints an
 * empty card for a wearer who does not use the food experience.
 */
function HealthTile() {
  const { summary } = useNutritionGlance();
  if (!summary) return null;
  return (
    <Link href="/health" className={`${styles.card} ${styles.healthCard}`}>
      <div className={styles.cardHead}>
        <HealthIcon size={16} />
        Health
      </div>
      <span className={styles.healthTitle}>{summary.headline}</span>
      {summary.sub ? <span className={styles.cardTimestamp}>{summary.sub}</span> : null}
    </Link>
  );
}

function MemoriesEmptyIcon({ size = 56 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" aria-hidden="true">
      <rect x="3" y="3" width="8.4" height="8.4" rx="2" stroke="currentColor" strokeWidth="1.2" />
      <rect x="13.6" y="3" width="7.4" height="5.2" rx="2" stroke="currentColor" strokeWidth="1.2" />
      <rect x="3" y="13.6" width="8.4" height="7.4" rx="2" stroke="currentColor" strokeWidth="1.2" />
      <rect x="13.6" y="10.4" width="7.4" height="10.6" rx="2" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

function GridViewIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" aria-hidden="true">
      <rect x="1.5" y="1.5" width="5.2" height="5.2" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9.3" y="1.5" width="5.2" height="5.2" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
      <rect x="1.5" y="9.3" width="5.2" height="5.2" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9.3" y="9.3" width="5.2" height="5.2" rx="1.2" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function TimelineViewIcon({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" aria-hidden="true">
      <path
        d="M3 4h10M3 8h10M3 12h7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export interface DashboardViewProps {
  readonly initialData?: DashboardQueryData;
  readonly initialView: DashboardViewMode;
  readonly initialFilter: DashboardFilter;
}

export function DashboardView({
  initialData,
  initialView,
  initialFilter,
}: DashboardViewProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [, startTransition] = useTransition();

  const { data, isLoading, isError, error, refetch } = useDashboard(initialData);

  const view = searchParams.has("view")
    ? parseDashboardViewMode(searchParams.get("view"))
    : initialView;
  const filter = searchParams.has("filter")
    ? parseDashboardFilter(searchParams.get("filter"))
    : initialFilter;

  function navigateDashboard(nextView: DashboardViewMode, nextFilter: DashboardFilter) {
    const href = buildDashboardHref(nextView, nextFilter);
    startTransition(() => {
      router.replace(href, { scroll: false });
    });
  }

  if (isLoading && !data) {
    return (
      <Shell>
        <Page width="content">
          <PageHeader title="Memories" description={MEMORIES_DESCRIPTION} />
          <CardsSkeleton variant="dashboard" count={8} />
        </Page>
      </Shell>
    );
  }

  if (isError || !data) {
    return (
      <Shell>
        <Page width="content">
          <PageHeader title="Memories" description={MEMORIES_DESCRIPTION} />
          <ErrorState
            title="Couldn't load your memories"
            detail={error instanceof Error ? error.message : undefined}
            onRetry={() => void refetch()}
          />
        </Page>
      </Shell>
    );
  }

  const content = data.data;
  const degradedParts = partsInState(content.provenance, "degraded");
  const absentParts = partsInState(content.provenance, "absent");
  const counts = countDashboardItems(content);

  const isFiltered = filter !== "all";
  const visibleFilters = DASHBOARD_FILTER_ORDER.filter(
    (category) => category === "all" || counts[category] > 0 || category === filter,
  );
  const showFilterBar = visibleFilters.length > 2 || isFiltered;

  const {
    photos: photoSlots,
    aiSessions: aiSessionsData,
    notes: noteSlots,
    playTrackEvents: musicSlots,
    phoneCalls: callSlots,
  } = selectFrontpageSlots(content, filter);
  const presentedMusicSlots = musicSlots.map(musicPresentation);

  const isDashboardEmpty = counts.all === 0;
  const isFilteredEmpty = !isDashboardEmpty && isFiltered && counts[filter] === 0;

  const viewToggle = !isDashboardEmpty ? (
    <div className={styles.viewControls} role="group" aria-label="Memories view">
      <button
        type="button"
        aria-pressed={view === "grid"}
        onClick={() => navigateDashboard("grid", filter)}
      >
        <GridViewIcon />
        <span>Grid</span>
      </button>
      <button
        type="button"
        aria-pressed={view === "timeline"}
        onClick={() => navigateDashboard("timeline", filter)}
      >
        <TimelineViewIcon />
        <span>Timeline</span>
      </button>
    </div>
  ) : null;

  return (
    <Shell>
      <Page width="content">
        <PageHeader
          title="Memories"
          description={MEMORIES_DESCRIPTION}
          actions={viewToggle}
        />

        <div className={styles.dashboardBody}>
          {data.reauthenticate ? (
            <StatusMessage tone="warning">
              Couldn&rsquo;t refresh your memories.
              <SessionExpiredClause onReconnected={() => void refetch()} />
            </StatusMessage>
          ) : data.state === "degraded" ? (
            <StatusMessage tone="warning" onRetry={() => void refetch()}>
              {degradedParts.length > 0
                ? `${formatPartNameList(degradedParts)} couldn’t be loaded right now.`
                : "Some memories couldn’t be loaded right now."}
            </StatusMessage>
          ) : data.state === "absent" ? (
            <StatusMessage tone="info">
              {absentParts.length > 0
                ? `Not set up on your server yet: ${formatPartNameList(absentParts)}.`
                : "Some Pin data isn’t available yet."}
            </StatusMessage>
          ) : null}

          {isDashboardEmpty ? (
            data.state === "live" ? (
              <EmptyState
                icon={<MemoriesEmptyIcon size={56} />}
                title="No memories yet"
                detail="Photos, notes, music, and calls from your Pin will appear here. New to Luma? Start by setting up your Pin."
                action={{ label: "Set up a Pin", href: "/settings/pin/setup" }}
              />
            ) : data.state === "degraded" ? (
              <StatusMessage tone="warning" onRetry={() => void refetch()}>
                Couldn&rsquo;t load your memories right now.
              </StatusMessage>
            ) : (
              <StatusMessage tone="info">
                Cosmos isn&rsquo;t configured on this Center yet.
              </StatusMessage>
            )
          ) : (
            <>
              {showFilterBar ? (
                <nav className={styles.filterBar} aria-label="Filter memories by category">
                  {visibleFilters.map((category) => {
                    const count = counts[category];
                    const active = filter === category;
                    return (
                      <button
                        key={category}
                        type="button"
                        className={styles.filterPill}
                        aria-pressed={active}
                        onClick={() => navigateDashboard(view, category)}
                      >
                        <span>{DASHBOARD_FILTER_LABELS[category]}</span>
                        <span className={styles.filterCount}>{count}</span>
                      </button>
                    );
                  })}
                </nav>
              ) : null}

              {isFilteredEmpty ? (
                <div className={styles.filteredEmpty}>
                  <EmptyState
                    icon={<MemoriesEmptyIcon size={44} />}
                    title={`No ${DASHBOARD_FILTER_LABELS[filter].toLowerCase()} yet`}
                    detail={`Recent ${DASHBOARD_FILTER_LABELS[filter].toLowerCase()} from your Pin will appear here automatically.`}
                    action={{
                      label: "Show all memories",
                      onClick: () => navigateDashboard(view, "all"),
                    }}
                    inline
                  />
                </div>
              ) : view === "timeline" ? (
                <MemoriesTimeline content={content} filter={filter} />
              ) : (
                <>
                  <div className={styles.dashboardGrid}>
                    {photoSlots.map((photoData, index) => (
                      <Link
                        key={photoData.uuid}
                        href={`/captures/${photoData.uuid}`}
                        className={`${styles.card} ${styles.photoCard} ${index > 0 ? styles.photoCardCompact : ""}`}
                      >
                        {photoData.data.uploadComplete && (photoData.data.thumbnailCount ?? 0) > 0 ? (
                          <CaptureThumbnail
                            uuid={photoData.uuid}
                            index={photoData.data.bestFrameIndex ?? 0}
                            imgClassName={styles.photoImage}
                            fallbackClassName={styles.photoMissing}
                            frame={photoData.data}
                          />
                        ) : (
                          <div className={styles.photoMissing}>
                            <span>{frameState(photoData.data)}</span>
                          </div>
                        )}
                        <span className={styles.photoScrim} aria-hidden="true" />
                        <span className={styles.photoBadge}>
                          {photoData.data.memoryType === "VIDEO" ? "Video" : "Photo"}
                        </span>
                        <span className={styles.photoCaption}>
                          {formatTimestamp(photoData.userCreatedAt)}
                        </span>
                      </Link>
                    ))}

                    {aiSessionsData.map((session) => {
                      const sealed = isSealedEvent(session);
                      return (
                        <Link
                          key={session.uuid}
                          href="/my-data/ai-mic"
                          className={`${styles.card} ${styles.aiCard}`}
                        >
                          <div className={styles.cardHead}>
                            <AiMicIcon size={16} />
                            Ai Mic
                          </div>
                          <span className={styles.aiRequest}>
                            {sealed ? "Encrypted request" : session.data.eventData.request}
                          </span>
                          {!sealed && session.data.eventData.response ? (
                            <span className={styles.aiResponse}>
                              {session.data.eventData.response}
                            </span>
                          ) : null}
                          <span className={styles.cardTimestamp}>
                            {formatTimestamp(session.userCreatedAt)}
                          </span>
                        </Link>
                      );
                    })}

                    {noteSlots.map((note) => (
                      <Link
                        key={note.uuid}
                        href={`/notes/${note.uuid}`}
                        className={`${styles.card} ${styles.noteCard}`}
                      >
                        <div className={styles.cardHead}>Note</div>
                        {note.data.note.sealed ? (
                          <>
                            <span className={styles.noteTitle}>Encrypted note</span>
                            <span className={styles.noteText}>
                              This note is encrypted and can&rsquo;t be opened in Center.
                            </span>
                          </>
                        ) : (
                          <>
                            {note.data.note.title ? (
                              <span className={styles.noteTitle}>{note.data.note.title}</span>
                            ) : null}
                            <span className={styles.noteText}>{note.data.note.text}</span>
                          </>
                        )}
                        <span className={styles.cardTimestamp}>
                          {formatTimestamp(note.userLastModified ?? note.userCreatedAt)}
                        </span>
                      </Link>
                    ))}

                    {presentedMusicSlots.map(({ record: track, provider, artwork }) => {
                      const e = track.data.eventData;
                      return (
                        <Link key={track.uuid} href="/my-data/music" className={styles.card}>
                          <div className={styles.cardHead}>
                            <MusicProviderIcon provider={provider} />
                            Music
                          </div>
                          <div className={styles.musicRow}>
                            <MusicArtwork
                              className={styles.albumArt}
                              src={artwork}
                              tint={albumTint(e.albumArtHexcode)}
                              alt={`${e.albumName || e.trackTitle || "Music"} cover`}
                            />
                            <span className={styles.musicText}>
                              <span className={styles.trackTitle}>
                                {isSealedEvent(track) ? "Encrypted track" : e.trackTitle}
                              </span>
                              <span className={styles.trackArtist}>{e.artistName}</span>
                            </span>
                          </div>
                          <span className={styles.serviceTag}>
                            {formatTimestamp(track.userCreatedAt)} · {musicProviderLabel(provider)}
                          </span>
                        </Link>
                      );
                    })}

                    {callSlots.map((phoneCallData) => (
                      <Link key={phoneCallData.uuid} href="/my-data/calls" className={styles.card}>
                        <div className={styles.cardHead}>
                          <PhoneIcon size={16} />
                          Call
                        </div>
                        <span className={styles.callName}>
                          {isSealedEvent(phoneCallData)
                            ? "Encrypted call"
                            : callDisplayName(phoneCallData.data.eventData.peers?.[0])}
                        </span>
                        <span className={styles.cardTimestamp}>
                          {formatTimestamp(phoneCallData.userCreatedAt)}
                        </span>
                      </Link>
                    ))}

                    {filter === "all" ? <HealthTile /> : null}
                  </div>

                  {isFiltered ? (
                    <div className={styles.sectionFooter}>
                      <Link href={DASHBOARD_SECTION_LINKS[filter]} className={styles.sectionLink}>
                        Open all {DASHBOARD_FILTER_LABELS[filter]} &rarr;
                      </Link>
                    </div>
                  ) : null}
                </>
              )}
            </>
          )}
        </div>
      </Page>
    </Shell>
  );
}
