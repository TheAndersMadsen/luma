"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
  assistantTraceSchema,
  type AiMicTraceOutline,
  type AssistantTrace,
  type AssistantTraceStep,
} from "@/lib/contracts/events";
import { SessionExpiredClause, StatusMessage } from "./Status";
import styles from "./assistantTrace.module.css";

const STEP_LABELS: Record<string, string> = {
  web_search: "Searching the web",
  ask_online: "Researching online",
  recall_memory: "Checking your notes",
  remember: "Saving note",
  weather: "Checking weather",
  weather_forecast: "Checking forecast",
  places: "Checking Maps",
  directions: "Checking route",
  ask_os3: "Asking OS3",
  ask_muse: "Asking Muse",
  wolfram: "Computing with Wolfram",
  nutrition: "Checking nutrition",
  food_lookup: "Checking nutrition",
  log_food: "Logging food",
  food_log: "Checking food log",
  music_discover: "Finding music",
  GetCurrentLocation: "Checking Pin location",
  reverse_geocode: "Looking up address",
  Narrate: "Speaking update",
  PlayMusic: "Playing music",
  SetTimer: "Setting timer",
  SetAlarm: "Setting alarm",
  SendMessage: "Sending message",
  MakeCall: "Placing call",
  TakePhoto: "Taking photo",
  Translate: "Translating",
};

const TRANSPORT_LABELS: Record<string, string> = {
  pin: "Ai Pin",
  pin_bidi: "Pin (streaming)",
  center_chat: "Center chat",
};

const PRIORITY_ARG_KEYS = [
  "query",
  "q",
  "place",
  "location",
  "destination",
  "origin",
  "title",
  "track",
  "artist",
  "song",
  "text",
  "content",
  "message",
  "contact",
  "food",
  "expression",
  "duration",
  "time",
  "url",
] as const;

const WARNING_PATTERNS = [
  /\btimed out\b/i,
  /\btimeout\b/i,
  /\bunrecognized function\b/i,
  /\bnot configured\b/i,
  /\bnot (?:currently )?available\b/i,
  /\bunavailable\b/i,
  /\bcouldn['’]t\b/i,
  /\bcould not\b/i,
  /\bfailed\b/i,
  /\berror:/i,
  /\bdenied\b/i,
  /\bblocked\b/i,
];

const THOUGHT_PREVIEW_CHARS = 240;

export function stepLabel(name: string): string {
  const mapped = STEP_LABELS[name];
  if (mapped) return mapped;
  return name.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
}

export function formatStepTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function truncate(text: string, max: number): string {
  const trimmed = (text ?? "").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

function singleLine(text: string, max: number): string {
  return truncate((text ?? "").replace(/\s+/g, " ").trim(), max);
}

function summarizeArgs(rawInput: string): string {
  const trimmed = (rawInput ?? "").trim();
  if (!trimmed || trimmed === "{}") return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const entries = Object.entries(record).filter(
        ([, v]) => v !== null && v !== undefined && String(v).trim() !== "",
      );
      if (entries.length === 0) return "";
      for (const key of PRIORITY_ARG_KEYS) {
        if (Object.hasOwn(record, key)) {
          const val = record[key];
          if (typeof val === "string" && val.trim()) return truncate(val.trim(), 72);
          if (typeof val === "number" || typeof val === "boolean") {
            return `${key}: ${String(val)}`;
          }
        }
      }
      const [firstKey, firstVal] = entries[0]!;
      const rendered =
        typeof firstVal === "string" ? firstVal.trim() : JSON.stringify(firstVal);
      return truncate(entries.length === 1 ? rendered : `${firstKey}: ${rendered}`, 72);
    }
  } catch {
    // Fall back to compact raw input preview.
  }
  return singleLine(trimmed, 72);
}

function formatPayload(raw: string): { formatted: string; empty: boolean } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "{}") return { formatted: "", empty: true };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      if (!Array.isArray(parsed) && Object.keys(parsed as object).length === 0) {
        return { formatted: "", empty: true };
      }
      return { formatted: JSON.stringify(parsed, null, 2), empty: false };
    }
  } catch {
    // Plain text payload.
  }
  return { formatted: trimmed, empty: false };
}

function isWarningObservation(text: string): boolean {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return false;
  return WARNING_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export type TraceRunMeta = {
  provider?: string;
  model?: string;
  effort?: string;
  transport?: string;
};

type ToolCallNode = {
  kind: "tool";
  id: number;
  action: AssistantTraceStep;
  observation?: AssistantTraceStep;
  durationMs: number | null;
  status: "pending" | "ok" | "warning";
};

type AnswerNode = {
  kind: "answer";
  id: number;
  step: AssistantTraceStep;
};

type OrphanObservationNode = {
  kind: "observation";
  id: number;
  step: AssistantTraceStep;
};

type TraceNode = ToolCallNode | AnswerNode | OrphanObservationNode;

/**
 * Pair actions with their matching observations across both sequential turns
 * and parallel server-tool batches (`[A1, A2, O1, O2]`), preserving
 * chronological action order.
 */
function buildTraceNodes(
  steps: ReadonlyArray<AssistantTraceStep>,
  pendingLast: boolean,
): TraceNode[] {
  const nodes: TraceNode[] = [];
  const openTools: ToolCallNode[] = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (step.kind === "action") {
      const node: ToolCallNode = {
        kind: "tool",
        id: i,
        action: step,
        durationMs: null,
        status: "ok",
      };
      nodes.push(node);
      openTools.push(node);
    } else if (step.kind === "observation") {
      const targetIndex = openTools.findIndex(
        (candidate) => candidate.action.name === step.name,
      );
      const matchIndex = targetIndex >= 0 ? targetIndex : openTools.length > 0 ? 0 : -1;
      if (matchIndex >= 0) {
        const matched = openTools.splice(matchIndex, 1)[0]!;
        matched.observation = step;
        matched.durationMs =
          step.elapsed_ms >= matched.action.elapsed_ms
            ? step.elapsed_ms - matched.action.elapsed_ms
            : null;
        matched.status = isWarningObservation(step.text) ? "warning" : "ok";
      } else {
        nodes.push({ kind: "observation", id: i, step });
      }
    } else if (step.kind === "answer") {
      nodes.push({ kind: "answer", id: i, step });
    }
  }

  if (pendingLast) {
    for (const pending of openTools) {
      pending.status = "pending";
    }
  }

  return nodes;
}

/**
 * Wall-clock time spent inside tools, computed by merging overlapping
 * `[start, end]` intervals so parallel tool batches are never double-counted.
 */
function wallClockToolMs(nodes: ReadonlyArray<TraceNode>): number {
  const intervals: Array<[number, number]> = [];
  for (const node of nodes) {
    if (node.kind === "tool" && node.observation) {
      const start = node.action.elapsed_ms;
      const end = node.observation.elapsed_ms;
      if (end > start) intervals.push([start, end]);
    }
  }
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = intervals[0]!;
  for (let i = 1; i < intervals.length; i += 1) {
    const [nextStart, nextEnd] = intervals[i]!;
    if (nextStart <= curEnd) {
      curEnd = Math.max(curEnd, nextEnd);
    } else {
      total += curEnd - curStart;
      curStart = nextStart;
      curEnd = nextEnd;
    }
  }
  total += curEnd - curStart;
  return total;
}

function ThoughtBlock({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const trimmed = text.trim();
  if (!trimmed) return null;
  const isLong = trimmed.length > THOUGHT_PREVIEW_CHARS;
  return (
    <div className={styles.thoughtBlock}>
      <p className={styles.thoughtText}>
        {isLong && !expanded ? truncate(trimmed, THOUGHT_PREVIEW_CHARS) : trimmed}
      </p>
      {isLong ? (
        <button
          type="button"
          className={styles.thoughtToggle}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "Show less" : "Show full reasoning"}
        </button>
      ) : null}
    </div>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // Clipboard unavailable in non-secure contexts.
    }
  }
  return (
    <button type="button" className={styles.copyBtn} onClick={() => void copy()} aria-label={label}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function ToolCallCard({
  node,
  open,
  onToggle,
}: {
  node: ToolCallNode;
  open: boolean;
  onToggle: (next: boolean) => void;
}) {
  const argPreview = summarizeArgs(node.action.input);
  const inputPayload = formatPayload(node.action.input);
  const outputPayload = node.observation
    ? formatPayload(node.observation.text)
    : { formatted: "", empty: true };
  const durationLabel =
    node.status === "pending"
      ? "Running…"
      : node.durationMs !== null && node.durationMs > 0
        ? formatStepTime(node.durationMs)
        : formatStepTime(node.action.elapsed_ms);
  const startLabel = formatStepTime(node.action.elapsed_ms);
  const endLabel = node.observation ? formatStepTime(node.observation.elapsed_ms) : "";
  const timingTitle =
    startLabel && endLabel ? `+${startLabel} → +${endLabel}` : startLabel ? `@ +${startLabel}` : undefined;
  const collapsedObs = node.observation ? singleLine(node.observation.text, 140) : "";

  return (
    <details
      className={styles.toolCard}
      data-testid="tool-call-card"
      open={open}
      onToggle={(event) => onToggle(event.currentTarget.open)}
    >
      <summary className={styles.toolSummary}>
        <span className={styles.toolSummaryMain}>
          <span className={styles.chevron} aria-hidden>
            ▸
          </span>
          <span
            className={styles.statusGlyph}
            data-testid="tool-call-status"
            data-status={node.status}
            aria-label={
              node.status === "pending"
                ? "Running"
                : node.status === "warning"
                  ? "Warning"
                  : "Completed"
            }
          >
            {node.status === "pending" ? (
              <span className={styles.statusPending} />
            ) : node.status === "warning" ? (
              <span className={styles.statusWarning}>!</span>
            ) : (
              <span className={styles.statusOk}>✓</span>
            )}
          </span>
          <span className={styles.stepName}>{stepLabel(node.action.name)}</span>
          <code className={styles.toolId}>{node.action.name}</code>
          {node.action.source === "device" ? <span className={styles.stepBadge}>Pin</span> : null}
          {argPreview ? (
            <span className={styles.argPreview} title={node.action.input}>
              {argPreview}
            </span>
          ) : null}
          {durationLabel ? (
            <span className={styles.duration} title={timingTitle}>
              {durationLabel}
            </span>
          ) : null}
        </span>
        {collapsedObs ? <span className={styles.collapsedPreview}>→ {collapsedObs}</span> : null}
      </summary>

      {open ? (
        <div className={styles.toolInspector}>
          <div className={styles.inspectorMeta}>
            <span>{node.action.source === "device" ? "Ran on Ai Pin" : "Ran on Cosmos"}</span>
            {startLabel ? <span>· started +{startLabel}</span> : null}
            {endLabel ? <span>· finished +{endLabel}</span> : null}
            {node.durationMs !== null && node.durationMs > 0 ? (
              <span>· took {formatStepTime(node.durationMs)}</span>
            ) : null}
          </div>

          <div className={styles.payloadSection}>
            <div className={styles.payloadHead}>
              <span className={styles.payloadLabel}>Input</span>
              {!inputPayload.empty ? (
                <CopyButton value={inputPayload.formatted} label={`Copy ${node.action.name} input`} />
              ) : null}
            </div>
            {inputPayload.empty ? (
              <p className={styles.note}>No arguments</p>
            ) : (
              <pre className={styles.codeBlock}>{inputPayload.formatted}</pre>
            )}
          </div>

          {node.observation ? (
            <div className={styles.payloadSection}>
              <div className={styles.payloadHead}>
                <span className={styles.payloadLabel}>Output</span>
                {!outputPayload.empty ? (
                  <CopyButton
                    value={outputPayload.formatted}
                    label={`Copy ${node.action.name} output`}
                  />
                ) : null}
              </div>
              <pre
                className={`${styles.codeBlock} ${node.status === "warning" ? styles.outputWarning : ""}`}
              >
                {outputPayload.empty ? "done" : outputPayload.formatted}
              </pre>
            </div>
          ) : node.status === "pending" ? (
            <p className={styles.note}>Waiting for tool result…</p>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}

/**
 * Renders one assistant run's reasoning and tool calls as a T3-style
 * collapsible activity inspector: run metadata bar (model, effort, transport,
 * Tools vs Model timing breakdown), inline/expandable model thoughts, and
 * paired tool call cards with full formatted Input & Output payloads.
 * Shared between live Ai Mic chat and saved My Data Ai Mic history.
 */
export function AssistantTraceSteps({
  steps,
  pendingLast = false,
  explainDirectAnswer = false,
  meta,
  totalMs,
}: {
  steps: ReadonlyArray<AssistantTraceStep>;
  pendingLast?: boolean;
  /**
   * For saved history: when a run answered directly with no tools and no model
   * reasoning note, state that explicitly so the disclosure never opens blank.
   */
  explainDirectAnswer?: boolean;
  meta?: TraceRunMeta;
  totalMs?: number;
}) {
  const nodes = useMemo(() => buildTraceNodes(steps, pendingLast), [steps, pendingLast]);
  const [expandedTools, setExpandedTools] = useState<Record<number, boolean>>({});

  const toolNodes = nodes.filter((node): node is ToolCallNode => node.kind === "tool");
  const allExpanded =
    toolNodes.length > 0 && toolNodes.every((node) => expandedTools[node.id] === true);

  const hasToolsOrObservations = steps.some(
    (step) => step.kind === "action" || step.kind === "observation",
  );
  const directWithoutThought =
    explainDirectAnswer &&
    !hasToolsOrObservations &&
    steps.every((step) => !(step.thought ?? "").trim());

  const runTotalMs =
    totalMs ??
    steps.reduce((max, step) => (step.elapsed_ms > max ? step.elapsed_ms : max), 0);
  const toolsMs = wallClockToolMs(nodes);
  const modelMs = runTotalMs > toolsMs ? runTotalMs - toolsMs : 0;
  const timingBreakdown =
    !pendingLast && toolsMs > 0 && runTotalMs > 0
      ? `Tools ${formatStepTime(toolsMs)}${modelMs > 0 ? ` · Model ${formatStepTime(modelMs)}` : ""}`
      : "";

  const transportLabel = meta?.transport ? TRANSPORT_LABELS[meta.transport] ?? meta.transport : "";
  const showMetaBar =
    Boolean(meta?.model) ||
    Boolean(meta?.effort) ||
    Boolean(transportLabel) ||
    Boolean(timingBreakdown) ||
    toolNodes.length >= 2;

  function toggleAllTools() {
    const next = !allExpanded;
    const map: Record<number, boolean> = {};
    for (const node of toolNodes) map[node.id] = next;
    setExpandedTools(map);
  }

  return (
    <div>
      {showMetaBar ? (
        <div className={styles.metaBar}>
          <div className={styles.metaGroup}>
            {meta?.model ? (
              <span className={styles.metaPill} title={meta.provider ? `Provider: ${meta.provider}` : undefined}>
                {meta.model}
              </span>
            ) : null}
            {meta?.effort ? <span className={styles.metaPill}>effort: {meta.effort}</span> : null}
            {transportLabel ? <span className={styles.metaText}>{transportLabel}</span> : null}
            {timingBreakdown ? <span className={styles.metaText}>{timingBreakdown}</span> : null}
          </div>
          {toolNodes.length >= 2 ? (
            <button type="button" className={styles.metaAction} onClick={toggleAllTools}>
              {allExpanded ? "Collapse all" : "Expand all"}
            </button>
          ) : null}
        </div>
      ) : null}

      <ol className={styles.timeline}>
        {nodes.map((node) => {
          if (node.kind === "tool") {
            return (
              <li key={`t${node.id}`} className={styles.timelineItem}>
                {node.action.thought.trim() ? <ThoughtBlock text={node.action.thought} /> : null}
                <ToolCallCard
                  node={node}
                  open={expandedTools[node.id] === true}
                  onToggle={(next) =>
                    setExpandedTools((prev) =>
                      prev[node.id] === next ? prev : { ...prev, [node.id]: next },
                    )
                  }
                />
              </li>
            );
          }

          if (node.kind === "observation") {
            const observed = truncate(node.step.text, 220);
            return (
              <li key={`o${node.id}`} className={styles.timelineItem}>
                <span className={styles.obs}>→ {observed || "done"}</span>
              </li>
            );
          }

          return (
            <li key={`a${node.id}`} className={styles.timelineItem}>
              <span className={styles.stepLine}>
                <span className={styles.stepName}>Answer</span>
                {node.step.elapsed_ms > 0 ? (
                  <span className={styles.obs}> · {formatStepTime(node.step.elapsed_ms)}</span>
                ) : null}
              </span>
              {node.step.thought.trim() ? <ThoughtBlock text={node.step.thought} /> : null}
              {directWithoutThought ? (
                <p className={styles.note}>Answered directly without calling any tools.</p>
              ) : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

type SavedTraceOutcome =
  | { kind: "loaded"; trace: AssistantTrace }
  | { kind: "missing" }
  | { kind: "reauthenticate" }
  | { kind: "failed" };

async function fetchSavedTrace(uuid: string): Promise<SavedTraceOutcome> {
  try {
    const res = await fetch(`/api/notable-events/mydata/${encodeURIComponent(uuid)}/trace`, {
      cache: "no-store",
    });
    if (res.status === 401) return { kind: "reauthenticate" };
    if (res.status === 404) return { kind: "missing" };
    if (!res.ok) return { kind: "failed" };
    const body = (await res.json().catch(() => null)) as { ok?: boolean; trace?: unknown } | null;
    if (!body || body.ok !== true) return { kind: "failed" };
    const parsed = assistantTraceSchema.safeParse(body.trace);
    return parsed.success ? { kind: "loaded", trace: parsed.data } : { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

function savedSummaryLabel(outline: AiMicTraceOutline): string {
  const parts = ["Reasoning"];
  if (outline.tools.length === 1) parts.push("1 tool");
  else if (outline.tools.length > 1) parts.push(`${outline.tools.length} tools`);
  const duration = formatStepTime(outline.totalMs);
  if (duration) parts.push(duration);
  return parts.join(" · ");
}

/**
 * Per-row reasoning disclosure on `/my-data/ai-mic`. Renders the summary pill
 * from the row's outline and lazily reads the full steps from Cosmos only when
 * the wearer opens it.
 */
export function SavedAssistantTrace({
  uuid,
  outline,
}: {
  uuid: string;
  outline: AiMicTraceOutline;
}) {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["mydata-trace", uuid],
    enabled: open,
    queryFn: () => fetchSavedTrace(uuid),
    staleTime: Infinity,
    retry: false,
  });

  const outcome = query.data;

  return (
    <details
      className={styles.trace}
      data-testid="saved-trace"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className={styles.chevron} aria-hidden>
          ▸
        </span>
        <span>{savedSummaryLabel(outline)}</span>
      </summary>
      {open ? (
        <div className={styles.body}>
          {query.isPending || query.isFetching ? (
            <p className={styles.note}>Loading reasoning…</p>
          ) : outcome?.kind === "loaded" ? (
            <AssistantTraceSteps
              steps={outcome.trace.steps}
              totalMs={outcome.trace.total_ms}
              meta={{
                provider: outcome.trace.provider,
                model: outcome.trace.model,
                effort: outcome.trace.effort,
                transport: outcome.trace.transport,
              }}
              explainDirectAnswer
            />
          ) : outcome?.kind === "missing" ? (
            <p className={styles.note}>No reasoning is saved for this entry.</p>
          ) : outcome?.kind === "reauthenticate" ? (
            <StatusMessage tone="warning" inline>
              Your session expired.{" "}
              <SessionExpiredClause onReconnected={() => void query.refetch()} />
            </StatusMessage>
          ) : (
            <StatusMessage tone="warning" inline onRetry={() => void query.refetch()}>
              Couldn&rsquo;t load the reasoning just now.
            </StatusMessage>
          )}
        </div>
      ) : null}
    </details>
  );
}
