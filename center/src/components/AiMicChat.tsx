"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import styles from "@/app/talk/talk.module.css";
import { StatusChip } from "./Status";

/**
 * The Ai Mic conversation, the assistant loop, reusable.
 *
 * Extracted from the /talk page so the same chat drives both the full page and
 * the floating modal the Ai Mic button opens. Renders the transcript and the
 * composer. The surrounding chrome (page header, modal frame) is the caller's.
 * Speech OUT is TTS from the backend. Speech IN uses the browser's
 * SpeechRecognition when available (long-press to talk), degrading to plain
 * typing when it is not.
 */

type StepKind = "action" | "observation" | "answer";
type TraceStep = {
  kind: StepKind;
  name: string;
  source: "device" | "server";
  /** The model's rationale for an action/answer step, when it supplied one. */
  thought: string;
  /** Action arguments (JSON) for an action step. Empty otherwise. */
  input: string;
  /** Observation text, or the spoken answer. */
  text: string;
  /** Milliseconds from the start of the turn to when this step was streamed. */
  elapsed_ms: number;
};
type Turn = {
  id: string;
  role: "you" | "cosmos";
  text: string;
  cue?: string;
  steps: TraceStep[];
  streaming: boolean;
  /** The engine's run budget (ms) for this turn, from the `start` event. */
  budgetMs?: number;
  /** The hard 90 s device deadline (ms) past which a Pin discards the turn. */
  deadlineMs?: number;
  /** Wall-clock for the whole turn (ms), from the `done` event. */
  totalMs?: number;
};

/** Explain an answerless completed turn without pretending Center ran it on a Pin. */
function assistantCompletionMessage(
  steps: ReadonlyArray<Pick<TraceStep, "kind" | "source">>,
): string {
  return steps.some((step) => step.kind === "action" && step.source === "device")
    ? "This action is only available on your Ai Pin."
    : "No reply came back. Try again.";
}

/** What this deployment reports about the assistant behind the mic. */
export type AssistantToolStatus = { name: string; live: boolean; needs: string };

export type AssistantStatus = {
  assistant: boolean;
  speech: boolean;
  model: string;
  provider_authority: "cosmos" | "unknown";
  tools: AssistantToolStatus[];
};

/**
 * The assistant's readiness. Shared query key, so the chat, the floating
 * panel's header and the /talk page all read ONE fetch, and all say the same
 * thing about it.
 */
export function useAssistantStatus() {
  return useQuery({
    queryKey: ["assistant-status"],
    queryFn: async (): Promise<AssistantStatus> => {
      const res = await fetch("/api/assistant/status", { cache: "no-store" }).catch(() => null);
      const body = res ? ((await res.json().catch(() => null)) as Partial<AssistantStatus> | null) : null;
      if (!body) {
        return {
          assistant: false,
          speech: false,
          model: "unreachable",
          provider_authority: "unknown",
          tools: [],
        };
      }
      const tools = Array.isArray(body.tools)
        ? body.tools.flatMap((tool) =>
            tool &&
            typeof tool.name === "string" &&
            typeof tool.live === "boolean" &&
            typeof tool.needs === "string"
              ? [{ name: tool.name, live: tool.live, needs: tool.needs }]
              : [],
          )
        : [];
      return {
        assistant: Boolean(body.assistant),
        speech: Boolean(body.speech),
        model: typeof body.model === "string" ? body.model : "unknown",
        provider_authority: body.provider_authority === "cosmos" ? "cosmos" : "unknown",
        tools,
      };
    },
    retry: false,
    staleTime: 30_000,
  });
}

/**
 * That same readiness, said out loud.
 *
 * This component already fetched it and spent it on a `title` attribute, so a
 * mic that could not possibly answer looked exactly like one that could. Three
 * different situations, three different sentences: it works, it isn't
 * answering, this deployment has no model at all.
 */
export function AssistantStatusChip({ className }: { className?: string }) {
  const { data } = useAssistantStatus();
  if (!data) return null;

  if (data.assistant) {
    return (
      <StatusChip
        tone="live"
        label="Assistant ready"
        detail={data.speech ? "Spoken replies are on." : "Text replies are available."}
        className={className}
      />
    );
  }
  if (data.model === "unreachable") {
    return (
      <StatusChip
        tone="degraded"
        label="Assistant unavailable"
        detail="Try again shortly."
        className={className}
      />
    );
  }
  return (
    <StatusChip
      tone="off"
      label="Set up Assistant"
      detail="Choose an assistant service in Settings."
      className={className}
    />
  );
}

const STARTER_PROMPTS = [
  "Show my notes",
  "What’s in the news today?",
  "Help me draft a note",
] as const;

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
};

function stepLabel(name: string): string {
  const mapped = STEP_LABELS[name];
  if (mapped) return mapped;
  return name.replace(/_/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
}

function formatStepTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function truncate(text: string, max: number): string {
  const trimmed = (text ?? "").trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

/**
 * Renders the assistant's trace as an ordered list: each action (its label, the
 * model's reasoning, and the arguments it called with), each observation that
 * came back, and the final answer step's reasoning. Cosmos streams all of this
 * on `/assistant/stream`; the Pin never sees it, but the owner can here.
 */
function TimelineItems({ steps, pendingLast = false }: { steps: TraceStep[]; pendingLast?: boolean }) {
  return (
    <>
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
              {step.elapsed_ms > 0 ? <span className={styles.obs}> · {formatStepTime(step.elapsed_ms)}</span> : null}
            </span>
            {thought ? <p className={styles.stepThought}>{thought}</p> : null}
            {input && input !== "{}" ? (
              <code className={styles.stepInput} title={input}>
                {truncate(input, 160)}
              </code>
            ) : null}
          </li>
        );
      })}
    </>
  );
}

export function AiMicChat({
  autoListen = false,
  active = true,
  resetNonce = 0,
  onHasTurnsChange,
}: {
  autoListen?: boolean;
  active?: boolean;
  resetNonce?: number;
  onHasTurnsChange?: (hasTurns: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [voice, setVoice] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const { data: status } = useAssistantStatus();
  const [listening, setListening] = useState(false);
  // Held in state, not a ref: a ref never re-renders, so the Talk button used to
  // stay hidden on first paint even where speech input is supported.
  const [speechSupported, setSpeechSupported] = useState(false);
  const turnsRef = useRef<Turn[]>([]);
  turnsRef.current = turns;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** The object URL behind `audioRef`, so an unmount mid-playback can revoke it. */
  const audioUrlRef = useRef<string | null>(null);
  /** The in-flight assistant turn, so an unmount can stop reading it. */
  const streamAbortRef = useRef<AbortController | null>(null);
  const speechAbortRef = useRef<AbortController | null>(null);
  const speechDoneRef = useRef<(() => void) | null>(null);
  const canSpeakRef = useRef(active && voice);
  canSpeakRef.current = active && voice;

  const stopSpeech = useCallback(() => {
    speechAbortRef.current?.abort();
    speechAbortRef.current = null;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.src = "";
      audioRef.current = null;
    }
    // Pausing does not emit ended: release the turn's awaited playback too.
    speechDoneRef.current?.();
    speechDoneRef.current = null;
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
  }, []);
  /**
   * False once this chat has unmounted. Nothing may START speaking after that:
   * the answer arrives long after the request, so without this a reply that came
   * back one tick too late began playing over a page the wearer had moved on to.
   */
  const liveRef = useRef(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLInputElement | null>(null);
  const recognitionRef = useRef<{ stop: () => void; abort: () => void } | null>(null);
  // Latest `ask`, so speech-recognition callbacks (bound once) always call the
  // current closure rather than a stale one.
  const askRef = useRef<(m: string) => void>(() => {});

  useEffect(() => {
    setSpeechSupported(
      typeof window !== "undefined" &&
        !!((window as unknown as Record<string, unknown>).SpeechRecognition ||
          (window as unknown as Record<string, unknown>).webkitSpeechRecognition),
    );
  }, []);

  useEffect(() => {
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  }, [turns]);

  /*
   * Stop talking when the wearer walks away.
   *
   * `speak()` builds a DETACHED `new Audio(src)` and plays it. A detached, playing
   * media element is not part of the React tree and is not collected while it is
   * playing, so unmounting this component did nothing to it: a wearer who asked
   * the Pin something on /talk and then tapped Memories had the Pin's voice keep
   * answering over an unrelated page, with no control anywhere on screen to stop
   * it, reloading the tab was the only remedy. The ref this reads has existed
   * all along and was written and never read.
   *
   * The same unmount left `ask()`'s SSE reader running, which is both a socket
   * nobody is reading and the thing that could START a new reply after the wearer
   * had already left. PinDeviceProvider.tsx spells out why a reader has to be
   * cancelled in a `finally`. This component is the one that did not.
   */
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
      streamAbortRef.current?.abort();
      stopSpeech();
    };
  }, [stopSpeech]);

  // Collapsing the floating assistant stops every active audio/input path while
  // keeping the transcript mounted for the next time the wearer opens it.
  useEffect(() => {
    if (active) {
      window.requestAnimationFrame(() => composerInputRef.current?.focus());
      return;
    }
    streamAbortRef.current?.abort();
    recognitionRef.current?.abort();
    setListening(false);
    stopSpeech();
  }, [active, stopSpeech]);

  useEffect(() => {
    if (!voice) stopSpeech();
  }, [voice, stopSpeech]);

  useEffect(() => {
    onHasTurnsChange?.(turns.length > 0);
  }, [turns.length, onHasTurnsChange]);

  const initialResetNonceRef = useRef(resetNonce);
  useEffect(() => {
    if (resetNonce === initialResetNonceRef.current) return;
    initialResetNonceRef.current = resetNonce;
    streamAbortRef.current?.abort();
    recognitionRef.current?.abort();
    setListening(false);
    stopSpeech();
    setBusy(false);
    setTurns([]);
    setDraft("");
    window.requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [resetNonce, stopSpeech]);

  const stopTurn = useCallback(() => {
    streamAbortRef.current?.abort();
    stopSpeech();
    setTurns((cur) =>
      cur.map((t) => (t.streaming ? { ...t, streaming: false, text: t.text || "Stopped." } : t)),
    );
    setBusy(false);
  }, [stopSpeech]);

  const copyReply = useCallback(async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((current) => (current === id ? null : current));
      }, 1500);
    } catch {
      // Clipboard API may be unavailable in non-secure contexts.
    }
  }, []);

  const speak = useCallback(
    async (text: string): Promise<void> => {
      if (!canSpeakRef.current || !status?.speech || !text.trim() || !liveRef.current) return;
      const controller = new AbortController();
      speechAbortRef.current = controller;
      const res = await fetch("/api/assistant/speech", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      }).catch(() => null);
      if (!res || !res.ok || controller.signal.aborted) return;
      const blob = await res.blob().catch(() => null);
      if (!blob || controller.signal.aborted || !canSpeakRef.current) return;
      // The wearer may have left while the speech was being synthesised. Starting
      // playback now would talk over whatever page they are on instead.
      if (!liveRef.current) return;
      const src = URL.createObjectURL(blob);
      const audio = new Audio(src);
      audioRef.current = audio;
      audioUrlRef.current = src;
      await new Promise<void>((resolve) => {
        const done = () => {
          if (audioUrlRef.current === src) {
            URL.revokeObjectURL(src);
            audioUrlRef.current = null;
          }
          if (audioRef.current === audio) audioRef.current = null;
          if (speechDoneRef.current === done) speechDoneRef.current = null;
          if (speechAbortRef.current === controller) speechAbortRef.current = null;
          resolve();
        };
        speechDoneRef.current = done;
        audio.onended = done;
        audio.onerror = done;
        audio.play().catch(done);
      });
    },
    [voice, status?.speech],
  );

  const ask = useCallback(
    async (message: string) => {
      const text = message.trim();
      if (!text || busy) return;
      const history = turnsRef.current
        .filter((t) => !t.streaming && t.text.trim().length > 0)
        .slice(-16)
        .map((t) => ({ role: t.role, text: t.text }));

      setDraft("");
      setBusy(true);
      setTurns((cur) => [...cur, { id: crypto.randomUUID(), role: "you", text, steps: [], streaming: false }]);
      const turnId = crypto.randomUUID();
      setTurns((cur) => [...cur, { id: turnId, role: "cosmos", text: "", steps: [], streaming: true }]);
      const patch = (fn: (t: Turn) => Turn) => setTurns((cur) => cur.map((t) => (t.id === turnId ? fn(t) : t)));

      let cueSpoken: Promise<void> = Promise.resolve();
      let reply = "";
      const controller = new AbortController();
      streamAbortRef.current = controller;
      try {
        const res = await fetch("/api/assistant/stream", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(history.length > 0 ? { text, history } : { text }),
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error("The assistant could not answer.");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buffered += decoder.decode(value, { stream: true });
            const frames = buffered.split("\n\n");
            buffered = frames.pop() ?? "";
            for (const frame of frames) {
              let name = "message";
              const data: string[] = [];
              for (const line of frame.split("\n")) {
                if (line.startsWith("event:")) name = line.slice(6).trim();
                else if (line.startsWith("data:")) data.push(line.slice(5).trim());
              }
              if (!data.length) continue;
              let parsed: Record<string, unknown>;
              try { parsed = JSON.parse(data.join("\n")); } catch { continue; }
              if (name === "start") {
                // The engine's run budget and the hard 90 s device deadline, so
                // the live view can show elapsed against the time it has.
                const budgetMs = Number(parsed.budget_ms);
                const deadlineMs = Number(parsed.device_deadline_ms);
                patch((t) => ({
                  ...t,
                  budgetMs: Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : t.budgetMs,
                  deadlineMs: Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : t.deadlineMs,
                }));
              } else if (name === "cue") {
                const cue = String(parsed.text ?? "");
                patch((t) => ({ ...t, cue }));
                cueSpoken = speak(cue);
              } else if (name === "step") {
                const step = parsed as unknown as TraceStep;
                if (step.kind === "answer") reply = step.text;
                patch((t) => ({ ...t, text: step.kind === "answer" ? step.text : t.text, steps: [...t.steps, step] }));
              } else if (name === "done") {
                const totalMs = Number(parsed.total_ms);
                patch((t) => ({ ...t, totalMs: Number.isFinite(totalMs) && totalMs > 0 ? totalMs : t.totalMs }));
              }
            }
          }
        } finally {
          // The body is a live socket. Leaving it open on the way out is what
          // let a turn keep arriving, and keep speaking, after the wearer had
          // navigated away from the chat entirely.
          await reader.cancel().catch(() => undefined);
        }
        patch((t) => ({
          ...t,
          streaming: false,
          text: t.text || assistantCompletionMessage(t.steps),
        }));
        if (reply.trim()) {
          // A turn answered here is recorded in Cosmos (and may have saved a
          // note). Refresh Memories, Notes, and My Data right away so the user
          // sees it without waiting for the next background poll.
          void queryClient.invalidateQueries({ queryKey: ["memories-dashboard"] });
          void queryClient.invalidateQueries({ queryKey: ["notes"] });
          void queryClient.invalidateQueries({ queryKey: ["mydata-overview"] });
        }
        if (voice && status?.speech && reply.trim()) {
          await cueSpoken;
          if (!controller.signal.aborted) await speak(reply);
        }
        else await cueSpoken;
      } catch (error) {
        // An abort is this component going away, not a backend failure, and a
        // dead turn must not be labelled as one.
        if (!(error instanceof DOMException && error.name === "AbortError")) {
          const msg = error instanceof Error ? error.message : "The assistant is unavailable.";
          patch((t) => ({ ...t, streaming: false, text: t.text || msg }));
        }
      } finally {
        if (streamAbortRef.current === controller) streamAbortRef.current = null;
        setBusy(false);
      }
    },
    [busy, voice, status?.speech, speak, queryClient],
  );

  useEffect(() => { askRef.current = ask; }, [ask]);

  const stopListening = useCallback(() => {
    recognitionRef.current?.stop();
    setListening(false);
  }, []);

  const startListening = useCallback(() => {
    const SR = (window as unknown as Record<string, new () => never>).SpeechRecognition
      || (window as unknown as Record<string, new () => never>).webkitSpeechRecognition;
    if (!SR) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rec: any = new (SR as unknown as { new (): unknown })();
    rec.lang = "en-US";
    rec.interimResults = true;
    rec.continuous = false;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rec.onresult = (e: any) => {
      let transcript = "";
      for (let i = 0; i < e.results.length; i += 1) transcript += e.results[i][0].transcript;
      setDraft(transcript);
      if (e.results[e.results.length - 1].isFinal) {
        const finalText = transcript.trim();
        rec.stop();
        if (finalText) askRef.current(finalText);
      }
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recognitionRef.current = rec;
    setListening(true);
    try { rec.start(); } catch { setListening(false); }
  }, []);

  // Long-press entry point: begin listening as soon as the modal mounts.
  useEffect(() => {
    if (autoListen && active) startListening();
    return () => recognitionRef.current?.abort?.();
  }, [active, autoListen, startListening]);

  return (
    <>
      <div className={styles.thread} ref={scrollRef}>
        {turns.length === 0 && (
          <div className={styles.empty}>
            <p>{listening ? "Listening…" : "Ask anything"}</p>
            {!listening && status?.assistant !== false ? (
              <div className={styles.chips}>
                {STARTER_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className={styles.chipsButton}
                    onClick={() => void ask(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        )}
        {/* Only "you" turns are styled differently. There is no `.cosmos` class,
            and indexing for one produced className="undefined". */}
        {turns.map((t) => {
          const timeline = t.steps.filter((step) => step.kind === "action" || step.kind === "observation");
          const actionCount = t.steps.filter((step) => step.kind === "action").length;
          const answerStep = t.steps.find((step) => step.kind === "answer");
          const latestAction = [...t.steps].reverse().find((step) => step.kind === "action");
          const latestStep = t.steps[t.steps.length - 1];
          const lastIsPendingAction = latestStep?.kind === "action";
          const liveElapsed = formatStepTime(latestStep?.elapsed_ms ?? 0);
          const budgetLabel = formatStepTime(t.budgetMs ?? 0);
          const totalLabel = formatStepTime(
            t.totalMs ?? answerStep?.elapsed_ms ?? latestStep?.elapsed_ms ?? 0,
          );
          const answerThought = (answerStep?.thought ?? "").trim();
          const hasTrace = timeline.length > 0 || answerThought.length > 0;
          const summaryLabel =
            (actionCount > 0 ? (actionCount === 1 ? "1 tool" : `${actionCount} tools`) : "Reasoning") +
            (totalLabel ? ` · ${totalLabel}` : "");
          return (
            <article key={t.id} className={`${styles.turn} ${t.role === "you" ? styles.you : ""}`}>
              <span className={styles.who}>{t.role === "you" ? "You" : "Ai Mic"}</span>
              <div className={styles.body}>
                {t.cue && <p className={styles.cue} role="status">{t.cue}</p>}

                {t.role === "cosmos" && t.streaming ? (
                  <div className={styles.live} role="status" aria-live="polite">
                    <div className={styles.liveHead}>
                      <StatusChip
                        tone="live"
                        label={latestAction ? `${stepLabel(latestAction.name)}…` : "Thinking"}
                      />
                      {liveElapsed || budgetLabel ? (
                        <span className={styles.liveClock}>
                          {liveElapsed || "0ms"}
                          {budgetLabel ? <span className={styles.obs}> / {budgetLabel}</span> : null}
                        </span>
                      ) : null}
                    </div>
                    {timeline.length > 0 ? (
                      <ol className={styles.timeline}>
                        <TimelineItems steps={timeline} pendingLast={lastIsPendingAction} />
                      </ol>
                    ) : null}
                  </div>
                ) : null}

                {t.text ? <p className={styles.say}>{t.text}</p> : null}

                {t.role === "cosmos" && !t.streaming && t.text ? (
                  <>
                    {hasTrace ? (
                      /* Open by default: the trace is the point. Collapsed, the
                         owner asked "where are the thought traces?" — so the
                         reasoning and tool calls show on arrival, collapsible. */
                      <details className={styles.trace} open>
                        <summary>{summaryLabel}</summary>
                        <ol>
                          <TimelineItems steps={t.steps} />
                        </ol>
                      </details>
                    ) : null}
                    <div className={styles.turnActions}>
                      <button
                        type="button"
                        className={styles.turnAction}
                        onClick={() => void copyReply(t.id, t.text)}
                      >
                        {copiedId === t.id ? "Copied" : "Copy"}
                      </button>
                      {status?.speech && !busy ? (
                        <button
                          type="button"
                          className={styles.turnAction}
                          onClick={() => void speak(t.text)}
                        >
                          Listen
                        </button>
                      ) : null}
                    </div>
                  </>
                ) : null}
              </div>
            </article>
          );
        })}
      </div>

      <form
        className={styles.composer}
        onSubmit={(e: FormEvent) => { e.preventDefault(); void ask(draft); }}
      >
        <button
          type="button"
          className={`${styles.voice} ${voice ? styles.voiceOn : ""}`}
          onClick={() => setVoice((v) => !v)}
          aria-pressed={voice}
          title={status?.speech ? "Spoken replies" : "Spoken replies unavailable"}
        >
          ◖ Voice {voice ? "on" : "off"}
        </button>
        <input
          ref={composerInputRef}
          className={styles.composerInput}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={listening ? "Listening…" : "Ask anything…"}
          maxLength={4000}
          disabled={busy}
          aria-label="Message Ai Mic"
        />
        {speechSupported ? (
          <button
            type="button"
            className={`${styles.micButton} ${listening ? styles.micButtonOn : ""}`}
            onClick={() => (listening ? stopListening() : startListening())}
            aria-label={listening ? "Stop listening" : "Talk"}
            aria-pressed={listening}
            title={listening ? "Stop" : "Talk"}
          >
            ●
          </button>
        ) : null}
        {busy ? (
          <button
            type="button"
            className={styles.stopButton}
            onClick={stopTurn}
            aria-label="Stop"
            title="Stop"
          >
            ■
          </button>
        ) : (
          <button type="submit" className={styles.send} disabled={!draft.trim()} aria-label="Send">↗</button>
        )}
      </form>
    </>
  );
}
