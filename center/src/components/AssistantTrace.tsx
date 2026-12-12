"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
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

/**
 * Renders one assistant run's steps in order: actions (human label, Pin badge
 * when run on-device, timing, stated reasoning, arguments), observations, and
 * the final answer's reasoning. Shared between live Ai Mic chat and saved My
 * Data Ai Mic history.
 */
export function AssistantTraceSteps({
  steps,
  pendingLast = false,
  explainDirectAnswer = false,
}: {
  steps: ReadonlyArray<AssistantTraceStep>;
  pendingLast?: boolean;
  /**
   * For saved history: when a run answered directly with no tools and no model
   * reasoning note, state that explicitly so the disclosure never opens blank.
   */
  explainDirectAnswer?: boolean;
}) {
  const hasToolsOrObservations = steps.some(
    (step) => step.kind === "action" || step.kind === "observation",
  );
  const directWithoutThought =
    explainDirectAnswer &&
    !hasToolsOrObservations &&
    steps.every((step) => !(step.thought ?? "").trim());

  return (
    <ol className={styles.timeline}>
      {steps.map((step, index) => {
        if (step.kind === "observation") {
          const observed = truncate(step.text, 220);
          return (
            <li key={`o${index}`} className={styles.obsRow}>
              <span className={styles.obs}>→ {observed || "done"}</span>
            </li>
          );
        }
        const isAnswer = step.kind === "answer";
        const pending = pendingLast && index === steps.length - 1 && step.kind === "action";
        const thought = truncate(step.thought, 400);
        const input = (step.input ?? "").trim();
        return (
          <li key={`a${index}`} className={pending ? styles.stepPending : undefined}>
            <span className={styles.stepLine}>
              <span className={styles.stepName}>{isAnswer ? "Answer" : stepLabel(step.name)}</span>
              {step.source === "device" ? <span className={styles.stepBadge}>Pin</span> : null}
              {step.elapsed_ms > 0 ? (
                <span className={styles.obs}> · {formatStepTime(step.elapsed_ms)}</span>
              ) : null}
            </span>
            {thought ? <p className={styles.stepThought}>{thought}</p> : null}
            {isAnswer && directWithoutThought ? (
              <p className={styles.note}>Answered directly without calling any tools.</p>
            ) : null}
            {input && input !== "{}" ? (
              <code className={styles.stepInput} title={input}>
                {truncate(input, 160)}
              </code>
            ) : null}
          </li>
        );
      })}
    </ol>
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
            <AssistantTraceSteps steps={outcome.trace.steps} explainDirectAnswer />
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
