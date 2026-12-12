"use client";

import { useState } from "react";
import Link from "next/link";
import { Page, PageHeader } from "@/components/Page";
import { Shell } from "@/components/Shell";
import { SessionReconnect } from "@/components/SessionReconnect";
import { SectionSkeleton } from "@/components/States";
import { StatusMessage } from "@/components/Status";
import { LoggedMeals, dayKey, splitNutrients, useFoodIntake } from "@/components/NutritionToday";
import { describeIntake, intakeNote, nutrientLabel, unitLabel } from "@/app/settings/food/nutrients";
import type { NutrientIntake } from "@/lib/contracts/food";
import styles from "./health.module.css";

/**
 * Health, the wearer's wellness page: the day's nutrition from the Pin's food
 * experience, browsable by day.
 *
 * INFERRED. humane.center's Wellness page was gated behind the per-user
 * `healthPage` allowlist; its grid of Calories, Macronutrients, Nutrients, Steps
 * and Light cards and its date calendar survive only as CSS in the recovered
 * bundle (`common_container`/`--wellness-grid-*`, `style_calendar`). This rebuilds
 * that layout for the data Luma holds today (nutrition): a calories ring, the
 * macronutrients against their goals, the rest of the tracked nutrients, and the
 * day's logged meals. Steps, Light and workouts are device-local fitness, linked
 * below (`center/src/app/settings/pin/fitness`).
 */
export function HealthView() {
  const [date, setDate] = useState(() => new Date());

  return (
    <Shell>
      <Page width="content">
        <PageHeader
          title="Health"
          description="Your day's nutrition from your Ai Pin."
          actions={<DayNav date={date} onChange={setDate} />}
        />
        <div className={styles.stack}>
          <NutritionGrid date={date} />
          <LoggedCard date={date} />
          <FitnessSignpost />
        </div>
      </Page>
    </Shell>
  );
}

/* A prev / day / next stepper that cannot run past today — the reduced form of
   the recovered page's date calendar. */
function DayNav({ date, onChange }: { date: Date; onChange: (date: Date) => void }) {
  const atToday = dayKey(date) === dayKey(new Date());
  const shiftDay = (delta: number) => {
    const next = new Date(date);
    next.setDate(next.getDate() + delta);
    onChange(next);
  };
  return (
    <div className={styles.dayNav} role="group" aria-label="Choose a day">
      <button type="button" className={styles.dayArrow} onClick={() => shiftDay(-1)} aria-label="Previous day">
        &lsaquo;
      </button>
      <span className={styles.dayLabel}>{formatDay(date)}</span>
      <button
        type="button"
        className={styles.dayArrow}
        onClick={() => shiftDay(1)}
        disabled={atToday}
        aria-label="Next day"
      >
        &rsaquo;
      </button>
    </div>
  );
}

function formatDay(date: Date): string {
  const key = dayKey(date);
  if (key === dayKey(new Date())) return "Today";
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (key === dayKey(yesterday)) return "Yesterday";
  return date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function NutritionGrid({ date }: { date: Date }) {
  const { data, isLoading, isError, refetch } = useFoodIntake(date);

  if (isLoading) return <SectionSkeleton rows={3} />;
  if (data?.reauthenticate) {
    return (
      <StatusMessage tone="warning">
        Your session expired, so your nutrition couldn&rsquo;t be read. <SessionReconnect /> to see it.
      </StatusMessage>
    );
  }
  if (isError || !data?.intake || data.state !== "live") {
    if (data?.state === "absent") {
      return <StatusMessage tone="info">Cosmos isn&rsquo;t configured on this Center yet.</StatusMessage>;
    }
    return (
      <StatusMessage tone="warning" onRetry={() => void refetch()}>
        Your nutrition couldn&rsquo;t be worked out just now.
      </StatusMessage>
    );
  }

  const { calories, macros, others } = splitNutrients(data.intake.nutrients);
  if (!calories && macros.length === 0 && others.length === 0) {
    return (
      <div className={styles.empty}>
        Nothing counted for this day. Log a meal with your Pin, or set daily goals, and it shows up here.
      </div>
    );
  }

  return (
    <>
      {calories || macros.length > 0 ? <HeroCard calories={calories} macros={macros} /> : null}
      {others.length > 0 ? <NutrientsCard others={others} /> : null}
    </>
  );
}

function macroEnergy(intake: NutrientIntake): number {
  return Math.max(0, intake.consumed) * (intake.type === "TOTAL_FAT" ? 9 : 4);
}

/** The day's energy and macronutrients — the calories ring beside its macro bars. */
function HeroCard({ calories, macros }: { calories: NutrientIntake | null; macros: readonly NutrientIntake[] }) {
  const totalMacroKcal = macros.reduce((sum, macro) => sum + macroEnergy(macro), 0);
  const hasMacroGoal = macros.some((macro) => (macro.max ?? macro.min) !== undefined);
  return (
    <section className={styles.hero}>
      {calories ? <CaloriesRing intake={calories} /> : null}
      {macros.length > 0 ? (
        <div className={styles.macroCol}>
          <div className={styles.cardHeadRow}>
            <div className={styles.cardLabel}>Macronutrients</div>
            {!hasMacroGoal ? (
              <Link href="/settings/food" className={styles.cardLink}>
                Set goals &rarr;
              </Link>
            ) : null}
          </div>
          <div className={styles.bars}>
            {macros.map((macro) => (
              <MacroBar
                key={macro.type}
                intake={macro}
                share={totalMacroKcal > 0 ? macroEnergy(macro) / totalMacroKcal : 0}
              />
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function CaloriesRing({ intake }: { intake: NutrientIntake }) {
  const goal = intake.max ?? intake.min;
  const pct = goal && goal > 0 ? Math.min(1, intake.consumed / goal) : intake.consumed > 0 ? 1 : 0;
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  const over = goal !== undefined && intake.consumed > goal;
  const remaining = goal === undefined ? null : Math.round(Math.abs(goal - intake.consumed));
  const note = intakeNote(intake);
  return (
    <div className={styles.ringCol}>
      <div className={styles.ringWrap}>
        <svg className={styles.ring} viewBox="0 0 120 120" width="188" height="188" aria-hidden="true">
          <defs>
            <linearGradient id="healthBeam" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="var(--luma-colors-marine)" />
              <stop offset="1" stopColor="var(--luma-colors-beam-base)" />
            </linearGradient>
          </defs>
          <circle className={styles.ringTrack} cx="60" cy="60" r={radius} />
          <circle
            className={`${styles.ringFill} ${over ? styles.ringOver : ""}`}
            cx="60"
            cy="60"
            r={radius}
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - pct)}
            transform="rotate(-90 60 60)"
          />
        </svg>
        <div className={styles.ringCenter}>
          <span className={styles.ringValue}>{Math.round(intake.consumed).toLocaleString()}</span>
          <span className={styles.ringOf}>{goal ? `of ${Math.round(goal).toLocaleString()} kcal` : "kcal"}</span>
        </div>
      </div>
      {remaining !== null ? (
        <span className={`${styles.ringPill} ${over ? styles.ringPillOver : ""}`}>
          {over ? `${remaining.toLocaleString()} kcal over` : `${remaining.toLocaleString()} kcal left`}
        </span>
      ) : null}
      {note ? <span className={styles.ringNote}>{note}</span> : null}
    </div>
  );
}

function MacroBar({ intake, share }: { intake: NutrientIntake; share: number }) {
  const goal = intake.max ?? intake.min;
  const pct = goal && goal > 0 ? Math.min(1, intake.consumed / goal) : share;
  const over = goal !== undefined && intake.consumed > goal;
  const consumed = intake.consumed.toLocaleString(undefined, { maximumFractionDigits: 1 });
  const unit = unitLabel(intake.unit);
  return (
    <div className={styles.bar} title={describeIntake(intake)}>
      <div className={styles.barTop}>
        <span className={styles.barName}>{nutrientLabel(intake.type)}</span>
        <span className={styles.barVal}>
          <b>{consumed}</b> {goal !== undefined ? `/ ${goal.toLocaleString()} ${unit}` : unit}
        </span>
      </div>
      <div className={styles.barTrack} data-testid="macro-bar-track">
        <span
          className={`${styles.barFill} ${over ? styles.barFillOver : ""}`}
          style={{ width: `${Math.round(pct * 100)}%` }}
        />
      </div>
    </div>
  );
}

function NutrientsCard({ others }: { others: readonly NutrientIntake[] }) {
  return (
    <section className={styles.card}>
      <div className={styles.cardLabel}>Nutrients</div>
      <div className={styles.nutRows}>
        {others.map((nutrient) => {
          const goal = nutrient.max ?? nutrient.min;
          const consumed = nutrient.consumed.toLocaleString(undefined, { maximumFractionDigits: 1 });
          const unit = unitLabel(nutrient.unit);
          return (
            <div className={styles.nutRow} key={nutrient.type} title={describeIntake(nutrient)}>
              <span className={styles.nutName}>{nutrientLabel(nutrient.type)}</span>
              <span className={styles.nutVal}>
                {consumed} <small>{goal !== undefined ? `/ ${goal.toLocaleString()} ${unit}` : unit}</small>
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** The day's logged meals, with the day's calorie total — the intake fetch is shared (cached). */
function LoggedCard({ date }: { date: Date }) {
  const { data } = useFoodIntake(date);
  const intake = data?.state === "live" ? data.intake : null;
  const calories = intake?.nutrients.find((n) => n.type === "CALORIES");
  const totalKcal = calories ? Math.round(calories.consumed) : null;
  const logged = intake?.logged ?? null;
  return (
    <section className={styles.card}>
      <div className={styles.cardHeadRow}>
        <div className={styles.cardLabel}>Logged</div>
        <Link href="/settings/food" className={styles.cardLink}>
          Goals &amp; restrictions &rarr;
        </Link>
      </div>
      <div className={styles.meals}>
        <LoggedMeals date={date} />
      </div>
      {logged && logged > 0 ? (
        <div className={styles.mealTotal}>
          <span>
            {logged.toLocaleString()} {logged === 1 ? "item" : "items"} logged
          </span>
          {totalKcal !== null ? (
            <span>
              <b>{totalKcal.toLocaleString()}</b> kcal
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function FitnessSignpost() {
  return (
    <Link href="/settings/pin/fitness" className={styles.signpost}>
      <span className={styles.signIcon} aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
          <path
            d="M6.5 6.5l11 11M4 10l3-3m13 7l-3 3M9 4l2 2M15 18l2 2"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      </span>
      <span className={styles.signText}>
        <span className={styles.signTitle}>Fitness</span>
        <span className={styles.signSub}>
          Your Pin records steps, light exposure and workouts on the device. Connect your Pin to view them.
        </span>
      </span>
      <span className={styles.signLink}>On your Pin &rarr;</span>
    </Link>
  );
}
