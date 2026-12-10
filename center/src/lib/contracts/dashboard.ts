import * as z from "zod/mini";
import { captureRecordSchema, type CaptureRecord } from "./captures";
import { partProvenanceSchema } from "./dataSource";
import { aiMicRecordSchema, healthRecordSchema, musicRecordSchema, phoneCallRecordSchema } from "./events";
import type { MusicProvider } from "./music";
import { noteRecordSchema } from "./notes";

export const dashboardContentSchema = z.object({
  photos: z.array(captureRecordSchema),
  notes: z.array(noteRecordSchema),
  aiSessions: z.array(aiMicRecordSchema),
  playTrackEvents: z.array(musicRecordSchema),
  phoneCalls: z.array(phoneCallRecordSchema),
  health: z.array(healthRecordSchema),
});
export type DashboardContent = z.infer<typeof dashboardContentSchema>;
/** Each dashboard card reports its own read, independently of the aggregate. */
export const dashboardProvenanceSchema = z.object({
  captures: partProvenanceSchema,
  notes: partProvenanceSchema,
  aiMic: partProvenanceSchema,
  music: partProvenanceSchema,
  calls: partProvenanceSchema,
});
export type DashboardProvenance = z.infer<typeof dashboardProvenanceSchema>;
export type DashboardPartKey = keyof DashboardProvenance;

export const dashboardBodySchema = z.extend(dashboardContentSchema, {
  provenance: dashboardProvenanceSchema,
});
export type DashboardBody = z.infer<typeof dashboardBodySchema>;

export const dashboardViewModeSchema = z.enum(["grid", "timeline"]);
export type DashboardViewMode = z.infer<typeof dashboardViewModeSchema>;

export const dashboardFilterSchema = z.enum(["all", "captures", "notes", "aiMic", "music", "calls"]);
export type DashboardFilter = z.infer<typeof dashboardFilterSchema>;

function firstParam(value: string | readonly string[] | null | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

export function parseDashboardViewMode(
  value: string | readonly string[] | null | undefined,
): DashboardViewMode {
  const parsed = dashboardViewModeSchema.safeParse(firstParam(value));
  return parsed.success ? parsed.data : "grid";
}

export function parseDashboardFilter(
  value: string | readonly string[] | null | undefined,
): DashboardFilter {
  const parsed = dashboardFilterSchema.safeParse(firstParam(value));
  return parsed.success ? parsed.data : "all";
}

export interface DashboardTimelineCaptureItem {
  readonly kind: "capture";
  readonly filterKey: "captures";
  readonly id: string;
  readonly createdAt: string;
  readonly href: string;
  readonly title: "Photo" | "Video";
  readonly uuid: string;
  readonly frame: CaptureRecord["data"];
  readonly hasThumbnail: boolean;
  readonly bestFrameIndex: number;
}

export interface DashboardTimelineAiMicItem {
  readonly kind: "ai_mic";
  readonly filterKey: "aiMic";
  readonly id: string;
  readonly createdAt: string;
  readonly href: string;
  readonly title: string;
  readonly response?: string;
  readonly sealed: boolean;
}

export interface DashboardTimelineNoteItem {
  readonly kind: "note";
  readonly filterKey: "notes";
  readonly id: string;
  readonly createdAt: string;
  readonly href: string;
  readonly title: string;
  readonly detail?: string;
  readonly sealed: boolean;
}

export interface DashboardTimelineMusicItem {
  readonly kind: "music";
  readonly filterKey: "music";
  readonly id: string;
  readonly createdAt: string;
  readonly href: string;
  readonly title: string;
  readonly artist?: string;
  readonly provider: MusicProvider | null;
  readonly providerLabel: string;
  readonly artwork: string | null;
  readonly tint: string;
  readonly sealed: boolean;
}

export interface DashboardTimelineCallItem {
  readonly kind: "call";
  readonly filterKey: "calls";
  readonly id: string;
  readonly createdAt: string;
  readonly href: string;
  readonly title: string;
  readonly sealed: boolean;
}

export type DashboardTimelineItem =
  | DashboardTimelineCaptureItem
  | DashboardTimelineAiMicItem
  | DashboardTimelineNoteItem
  | DashboardTimelineMusicItem
  | DashboardTimelineCallItem;

export type TimelineDateBucket = "today" | "yesterday" | "this_week" | "earlier";

export interface TimelineDateGroup {
  readonly bucket: TimelineDateBucket;
  readonly label: string;
  readonly items: readonly DashboardTimelineItem[];
}
