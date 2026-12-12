"use client";

import { useState } from "react";
import Link from "next/link";
import { Page, PageHeader } from "@/components/Page";
import { Shell } from "@/components/Shell";
import { SessionReconnect } from "@/components/SessionReconnect";
import { SectionSkeleton } from "@/components/States";
import { StatusMessage } from "@/components/Status";
import { LoggedMeals, dayKey, splitNutrients, useFoodIntake } from "@/components/NutritionToday";
import { describeIntake, intakeNote, nutrientLabel } from "@/app/settings/food/nutrients";
import type { NutrientIntake } from "@/lib/contracts/food";
import settings from "@/app/settings/settings.module.css";
import styles from "./health.module.css";

/**
 * Health, the wearer's wellness page: the day's nutrition from the Pin's food
 * experience, browsable by day.
 *
 * INFERRED. humane.center's Wellness page was gated behind the per-user
 * `healthPage` allowlist; its grid of Calories, Macronutrients, Nutrients, Steps
 * and Light cards and its date calendar survive only as CSS in the recovered
 * bundle (`common_container`/`--wellness-grid-*`, `style_calendar`). This rebuilds
 * that layout for the data Luma holds today (nutrition); Steps, Light and
 * workouts are device-local fitness, linked below.
 */
export function HealthView() {
  const [date, setDate] = useState(() => new Date());
  const atToday = dayKey(date) === dayKey(new Date());
  const shiftDay = (delta: number) =>
    setDate((cur) => {
      const next = new Date(cur);
      next.setDate(next.getDate() + delta);
      return next;
    });

  return (
    <Shell>
      <Page width="content">
        <PageHeader title="Health" description="Your day's nutrition from your Ai Pin." />

        <div className={styles.dayNav}>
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
          {atToday ? null : (
            <button type="button" className={styles.dayToday} onClick={() => setDate(new Date())}>
              Today
            </button>
          )}
        </div>

        <NutritionGrid date={date} />

        <section className={styles.group} aria-labelledby="health-logged">
          <div className={styles.groupHead}>
            <h2 className={styles.groupTitle} id="health-logged">
              Logged
            </h2>
            <Link href="/settings/food" className={styles.groupLink}>
              Goals &amp; restrictions &rarr;
            </Link>
          </div>
          <div className={settings.section}>
            <LoggedMeals date={date} />
          </div>
        </section>

        <section className={styles.group} aria-labelledby="health-fitness">
          <div className={styles.groupHead}>
            <h2 className={styles.groupTitle} id="health-fitness">
              Fitness
            </h2>
            <Link href="/settings/pin/fitness" className={styles.groupLink}>
              On your Pin &rarr;
            </Link>
          </div>
          <div className={settings.section}>
            <div className={settings.stateRow}>
              <span className={settings.muted}>
                Your Pin records steps, light exposure and workouts on the device. Connect your Pin to
                view them under Fitness.
              </span>
            </div>
          </div>
        </section>
      </Page>
    </Shell>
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
      <div className={settings.section}>
        <div className={settings.stateRow}>
          <span className={settings.muted}>
            Nothing counted for this day. Log a meal with your Pin, or set daily goals, and it shows up
            here.
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.grid}>
      {calories ? <CaloriesCard intake={calories} /> : null}
      {macros.length > 0 ? <MacrosCard macros={macros} /> : null}
      {others.length > 0 ? <NutrientsCard others={others} /> : null}
    </div>
  );
}

function CaloriesCard({ intake }: { intake: NutrientIntake }) {
  const goal = intake.max ?? intake.min;
  const pct = goal && goal > 0 ? Math.min(1, intake.consumed / goal) : 0;
  const note = intakeNote(intake);
  const radius = 52;
  const circumference = 2 * Math.PI * radius;
  return (
    <section className={`${styles.card} ${styles.calories}`}>
      <div className={styles.cardHead}>Calories</div>
      <div className={styles.ringWrap}>
        <svg className={styles.ring} viewBox="0 0 120 120" width="128" height="128" aria-hidden="true">
          <circle className={styles.ringTrack} cx="60" cy="60" r={radius} />
          <circle
            className={styles.ringFill}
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
          <span className={styles.ringUnit}>
            {goal ? `of ${Math.round(goal).toLocaleString()} kcal` : "kcal"}
          </span>
        </div>
      </div>
      {note ? <span className={styles.cardNote}>{note}</span> : null}
    </section>
  );
}

function MacrosCard({ macros }: { macros: readonly NutrientIntake[] }) {
  return (
    <section className={`${styles.card} ${styles.macros}`}>
      <div className={styles.cardHead}>Macronutrients</div>
      <div className={styles.bars}>
        {macros.map((macro) => {
          const goal = macro.max ?? macro.min;
          const pct = goal && goal > 0 ? Math.min(1, macro.consumed / goal) : 0;
          return (
            <div className={styles.bar} key={macro.type}>
              <div className={styles.barTop}>
                <span className={styles.barLabel}>{nutrientLabel(macro.type)}</span>
                <span className={styles.barValue}>{describeIntake(macro)}</span>
              </div>
              <div className={styles.barTrack}>
                <span className={styles.barFill} style={{ width: `${Math.round(pct * 100)}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function NutrientsCard({ others }: { others: readonly NutrientIntake[] }) {
  return (
    <section className={`${styles.card} ${styles.nutrients}`}>
      <div className={styles.cardHead}>Nutrients</div>
      <div className={styles.nutrientRows}>
        {others.map((nutrient) => (
          <div className={styles.nutrientRow} key={nutrient.type}>
            <span className={styles.nutrientLabel}>{nutrientLabel(nutrient.type)}</span>
            <span className={styles.nutrientValue}>{describeIntake(nutrient)}</span>
          </div>
        ))}
      </div>
    </section>
  );
}
