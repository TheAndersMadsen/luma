import type {
  DashboardContent,
  DashboardFilter,
  DashboardPartKey,
  DashboardProvenance,
  DashboardTimelineItem,
  DashboardViewMode,
  TimelineDateBucket,
  TimelineDateGroup,
} from "./contracts/dashboard";
import { albumTint, callDisplayName, isSealedEvent } from "./format";
import { musicPresentation, musicProviderLabel } from "./musicActivityPresentation";

export const DASHBOARD_PART_ORDER: readonly DashboardPartKey[] = [
  "captures",
  "notes",
  "aiMic",
  "music",
  "calls",
] as const;

export const DASHBOARD_PART_LABELS: Readonly<Record<DashboardPartKey, string>> = {
  captures: "Photos",
  notes: "Notes",
  aiMic: "Ai Mic",
  music: "Music",
  calls: "Calls",
};

export const DASHBOARD_FILTER_ORDER: readonly DashboardFilter[] = [
  "all",
  "captures",
  "notes",
  "aiMic",
  "music",
  "calls",
] as const;

export const DASHBOARD_FILTER_LABELS: Readonly<Record<DashboardFilter, string>> = {
  all: "All",
  captures: "Photos",
  notes: "Notes",
  aiMic: "Ai Mic",
  music: "Music",
  calls: "Calls",
};

export const DASHBOARD_SECTION_LINKS: Readonly<Record<DashboardPartKey, string>> = {
  captures: "/captures",
  notes: "/notes",
  aiMic: "/my-data/ai-mic",
  music: "/my-data/music",
  calls: "/my-data/calls",
};

export type DashboardCategoryCounts = Readonly<Record<DashboardFilter, number>>;

export interface FrontpageSlots {
  readonly photos: DashboardContent["photos"];
  readonly aiSessions: DashboardContent["aiSessions"];
  readonly notes: DashboardContent["notes"];
  readonly playTrackEvents: DashboardContent["playTrackEvents"];
  readonly phoneCalls: DashboardContent["phoneCalls"];
}

/**
 * Picks a balanced frontpage collage from the recent highlights Cosmos returns.
 * Shows up to 3 recent captures (1 hero + 2 compact tiles) alongside recent
 * Ai Mic answers, notes, music, and calls so Memories reads as a frontpage of
 * how you use your Ai Pin.
 */
export function selectFrontpageSlots(
  content: DashboardContent,
  filter: DashboardFilter,
): FrontpageSlots {
  if (filter !== "all") {
    return {
      photos: filter === "captures" ? content.photos : [],
      aiSessions: filter === "aiMic" ? content.aiSessions : [],
      notes: filter === "notes" ? content.notes : [],
      playTrackEvents: filter === "music" ? content.playTrackEvents : [],
      phoneCalls: filter === "calls" ? content.phoneCalls : [],
    };
  }
  const hasPhotos = content.photos.length > 0;
  return {
    photos: content.photos.slice(0, 3),
    aiSessions: content.aiSessions.slice(0, 2),
    notes: content.notes.slice(0, 3),
    playTrackEvents: content.playTrackEvents.slice(0, hasPhotos ? 3 : 4),
    phoneCalls: content.phoneCalls.slice(0, 1),
  };
}

/** "Music", "Music and Calls", "Notes, Music and Calls". */
export function formatPartNameList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function partsInState(
  provenance: DashboardProvenance | undefined,
  state: "degraded" | "absent",
): readonly string[] {
  if (!provenance) return [];
  return DASHBOARD_PART_ORDER
    .filter((part) => provenance[part]?.state === state)
    .map((part) => DASHBOARD_PART_LABELS[part]);
}

export function countDashboardItems(content: DashboardContent): DashboardCategoryCounts {
  const captures = content.photos.length;
  const notes = content.notes.length;
  const aiMic = content.aiSessions.length;
  const music = content.playTrackEvents.length;
  const calls = content.phoneCalls.length;
  return {
    all: captures + notes + aiMic + music + calls,
    captures,
    notes,
    aiMic,
    music,
    calls,
  };
}

export function buildDashboardHref(view: DashboardViewMode, filter: DashboardFilter): string {
  const params = new URLSearchParams();
  if (view !== "grid") params.set("view", view);
  if (filter !== "all") params.set("filter", filter);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

function toTime(value: string): number {
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

export function buildMemoriesTimeline(
  content: DashboardContent,
  filter: DashboardFilter = "all",
): readonly DashboardTimelineItem[] {
  const items: DashboardTimelineItem[] = [];

  if (filter === "all" || filter === "captures") {
    for (const photo of content.photos) {
      items.push({
        kind: "capture",
        filterKey: "captures",
        id: `capture-${photo.uuid}`,
        createdAt: photo.userCreatedAt,
        href: `/captures/${photo.uuid}`,
        title: photo.data.memoryType === "VIDEO" ? "Video" : "Photo",
        uuid: photo.uuid,
        frame: photo.data,
        hasThumbnail: Boolean(photo.data.uploadComplete && (photo.data.thumbnailCount ?? 0) > 0),
        bestFrameIndex: photo.data.bestFrameIndex ?? 0,
      });
    }
  }

  if (filter === "all" || filter === "aiMic") {
    for (const session of content.aiSessions) {
      const sealed = isSealedEvent(session);
      items.push({
        kind: "ai_mic",
        filterKey: "aiMic",
        id: `ai-mic-${session.uuid}`,
        createdAt: session.userCreatedAt,
        href: "/my-data/ai-mic",
        title: sealed
          ? "Encrypted request"
          : session.data.eventData.request || "Ai Mic request",
        response: sealed ? undefined : session.data.eventData.response || undefined,
        sealed,
      });
    }
  }

  if (filter === "all" || filter === "notes") {
    for (const note of content.notes) {
      const sealed = Boolean(note.data.note.sealed);
      const explicitTitle = note.data.note.title?.trim() ?? "";
      const bodyText = note.data.note.text?.trim() ?? "";
      let title = "Note";
      let detail: string | undefined;
      if (sealed) {
        title = "Encrypted note";
      } else if (explicitTitle) {
        title = explicitTitle;
        detail = bodyText || undefined;
      } else if (bodyText) {
        const lines = bodyText.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
        title = lines[0] ?? bodyText;
        detail = lines.length > 1 ? lines.slice(1).join(" ") : undefined;
      }
      items.push({
        kind: "note",
        filterKey: "notes",
        id: `note-${note.uuid}`,
        createdAt: note.userLastModified ?? note.userCreatedAt,
        href: `/notes/${note.uuid}`,
        title,
        detail,
        sealed,
      });
    }
  }

  if (filter === "all" || filter === "music") {
    for (const track of content.playTrackEvents) {
      const sealed = isSealedEvent(track);
      const { provider, artwork } = musicPresentation(track);
      const e = track.data.eventData;
      items.push({
        kind: "music",
        filterKey: "music",
        id: `music-${track.uuid}`,
        createdAt: track.userCreatedAt,
        href: "/my-data/music",
        title: sealed ? "Encrypted track" : e.trackTitle || "Track",
        artist: sealed ? undefined : e.artistName || undefined,
        provider,
        providerLabel: musicProviderLabel(provider),
        artwork,
        tint: albumTint(e.albumArtHexcode),
        sealed,
      });
    }
  }

  if (filter === "all" || filter === "calls") {
    for (const call of content.phoneCalls) {
      const sealed = isSealedEvent(call);
      items.push({
        kind: "call",
        filterKey: "calls",
        id: `call-${call.uuid}`,
        createdAt: call.userCreatedAt,
        href: "/my-data/calls",
        // A sealed call arrives with no peers. It is not a call from "Unknown".
        title: sealed ? "Encrypted call" : callDisplayName(call.data.eventData.peers?.[0]),
        sealed,
      });
    }
  }

  return items.sort((left, right) => toTime(right.createdAt) - toTime(left.createdAt));
}

const BUCKET_LABELS: Readonly<Record<TimelineDateBucket, string>> = {
  today: "Today",
  yesterday: "Yesterday",
  this_week: "This week",
  earlier: "Earlier",
};

const BUCKET_ORDER: readonly TimelineDateBucket[] = [
  "today",
  "yesterday",
  "this_week",
  "earlier",
] as const;

/** Local midnight `daysBefore` calendar days earlier. A day is 23 or 25 hours at a clock change. */
function startOfLocalDay(date: Date, daysBefore = 0): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - daysBefore).getTime();
}

export function classifyTimelineBucket(isoTimestamp: string, now: Date = new Date()): TimelineDateBucket {
  const ts = toTime(isoTimestamp);
  if (ts === 0) return "earlier";
  if (ts >= startOfLocalDay(now)) return "today";
  if (ts >= startOfLocalDay(now, 1)) return "yesterday";
  if (ts >= startOfLocalDay(now, 6)) return "this_week";
  return "earlier";
}

export function groupTimelineByDate(
  items: readonly DashboardTimelineItem[],
  now: Date = new Date(),
): readonly TimelineDateGroup[] {
  const grouped: Record<TimelineDateBucket, DashboardTimelineItem[]> = {
    today: [],
    yesterday: [],
    this_week: [],
    earlier: [],
  };

  for (const item of items) {
    grouped[classifyTimelineBucket(item.createdAt, now)].push(item);
  }

  return BUCKET_ORDER
    .filter((bucket) => grouped[bucket].length > 0)
    .map((bucket) => ({
      bucket,
      label: BUCKET_LABELS[bucket],
      items: grouped[bucket],
    }));
}
