"use client";

import Link from "next/link";
import { CaptureThumbnail, frameState } from "@/components/CaptureThumbnail";
import { MusicArtwork } from "@/components/MusicArtwork";
import { MusicProviderIcon } from "@/components/MusicProviderIcon";
import { AiMicIcon, PhoneIcon } from "@/icons";
import type {
  DashboardContent,
  DashboardFilter,
  DashboardTimelineItem,
} from "@/lib/contracts/dashboard";
import { buildMemoriesTimeline, groupTimelineByDate } from "@/lib/dashboardModel";
import { formatTimestamp } from "@/lib/format";
import styles from "./memories.module.css";

export { buildMemoriesTimeline };

function TimelineKindBadge({ item }: { item: DashboardTimelineItem }) {
  switch (item.kind) {
    case "capture":
      return (
        <span className={styles.timelineKind}>
          <span className={styles.timelineKindDot} aria-hidden="true" />
          {item.title}
        </span>
      );
    case "ai_mic":
      return (
        <span className={styles.timelineKind}>
          <AiMicIcon size={13} />
          Ai Mic
        </span>
      );
    case "note":
      return (
        <span className={`${styles.timelineKind} ${styles.timelineKindNote}`}>
          <span className={styles.timelineNoteSwatch} aria-hidden="true" />
          Note
        </span>
      );
    case "music":
      return (
        <span className={styles.timelineKind}>
          <MusicProviderIcon provider={item.provider} />
          {item.providerLabel}
        </span>
      );
    case "call":
      return (
        <span className={styles.timelineKind}>
          <PhoneIcon size={13} />
          Call
        </span>
      );
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

function TimelineMedia({ item }: { item: DashboardTimelineItem }) {
  switch (item.kind) {
    case "capture":
      return (
        <span className={styles.timelineThumb}>
          {item.hasThumbnail ? (
            <CaptureThumbnail
              uuid={item.uuid}
              index={item.bestFrameIndex}
              imgClassName={styles.timelineThumbImg}
              fallbackClassName={styles.timelineThumbFallback}
              frame={item.frame}
            />
          ) : (
            <span className={styles.timelineThumbFallback}>{frameState(item.frame)}</span>
          )}
        </span>
      );
    case "music":
      return (
        <MusicArtwork
          className={styles.timelineArtwork}
          src={item.artwork}
          tint={item.tint}
          alt={`${item.title} cover`}
        />
      );
    case "ai_mic":
    case "note":
    case "call":
      return null;
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

function timelineSecondaryText(item: DashboardTimelineItem): string | undefined {
  switch (item.kind) {
    case "ai_mic":
      return item.response;
    case "note":
      return item.detail;
    case "music":
      return item.artist;
    case "capture":
    case "call":
      return undefined;
    default: {
      const _exhaustive: never = item;
      return _exhaustive;
    }
  }
}

export function MemoriesTimeline({
  content,
  filter = "all",
}: {
  readonly content: DashboardContent;
  readonly filter?: DashboardFilter;
}) {
  const items = buildMemoriesTimeline(content, filter);
  const groups = groupTimelineByDate(items);

  return (
    <div className={styles.timelineGroups} aria-label="Memories by date">
      {groups.map((group) => (
        <section key={group.bucket} className={styles.timelineGroup} aria-label={group.label}>
          <header className={styles.timelineGroupHeader}>
            <h2 className={styles.timelineGroupTitle}>{group.label}</h2>
            <span className={styles.timelineGroupCount}>{group.items.length}</span>
          </header>
          <ol className={styles.timeline}>
            {group.items.map((item) => {
              const detail = timelineSecondaryText(item);
              const media = TimelineMedia({ item });
              return (
                <li className={styles.timelineItem} key={item.id}>
                  <Link href={item.href} className={styles.timelineLink}>
                    <span className={styles.timelineMeta}>
                      <TimelineKindBadge item={item} />
                      <time dateTime={item.createdAt}>{formatTimestamp(item.createdAt)}</time>
                    </span>
                    <div className={styles.timelineRowMain}>
                      <div className={styles.timelineBody}>
                        <strong className={styles.timelineTitle}>{item.title}</strong>
                        {detail ? <span className={styles.timelineDetail}>{detail}</span> : null}
                      </div>
                      {media}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}
