"use client";

/*
 * Nutrition for a given day, read from the same food log and goals the Pin's
 * food experience uses. Powers the Health (wellness) page and the Memories
 * Health tile.
 *
 * INFERRED. humane.center's Wellness page was gated behind the per-user
 * `healthPage` allowlist (`flag_overrides.rs`); its grid of Calories,
 * Macronutrients, Nutrients, Steps and Light cards survives only as CSS in the
 * recovered bundle (`common_container`/`common_calories`/`common_macronutrients`
 * …, `--wellness-grid-*`), not as markup. The layout and card set are faithful
 * to that; the data is real (`account-service/food-intake`, `capture/food-log`).
 */

import { useQuery } from "@tanstack/react-query";
import { SessionReconnect } from "@/components/SessionReconnect";
import { StatusMessage } from "@/components/Status";
import settings from "@/app/settings/settings.module.css";
import type { FoodIntake, FoodLogEntry, NutrientIntake, NutrientType } from "@/lib/contracts/food";
import type { DataState } from "@/lib/contracts/dataSource";

/** Shared prefix so a goals save can invalidate every day at once. */
export const FOOD_INTAKE_KEY = ["food-intake"] as const;
const FOOD_LOG_KEY = ["food-log"] as const;

interface FoodIntakeResponse {
  intake: FoodIntake | null;
  state: DataState;
  reauthenticate?: true;
}

/** A local calendar day as an ISO date (YYYY-MM-DD), the cache key for that day. */
export function dayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/**
 * One local day, midnight to the next, bounds inclusive. The day runs to its end
 * rather than to "now", because a meal carries the Pin's clock: one a minute
 * ahead of this browser's must still count that day.
 */
function dayWindow(date: Date): URLSearchParams {
  const midnight = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const next = new Date(midnight);
  next.setDate(next.getDate() + 1);
  return new URLSearchParams({
    startTime: midnight.toISOString(),
    endTime: new Date(next.getTime() - 1).toISOString(),
  });
}

export function useFoodIntake(date: Date) {
  return useQuery({
    queryKey: [...FOOD_INTAKE_KEY, dayKey(date)],
    queryFn: async () => {
      const response = await fetch(`/api/account/food-intake?${dayWindow(date)}`, { cache: "no-store" });
      if (response.status === 401) {
        return {
          intake: null,
          state: "degraded",
          reauthenticate: true,
        } satisfies FoodIntakeResponse;
      }
      if (!response.ok) throw new Error(`food intake returned ${response.status}`);
      return (await response.json()) as FoodIntakeResponse;
    },
    staleTime: 30_000,
  });
}

/** The three macronutrients, in the order the wellness card shows them. */
export const MACRO_TYPES: readonly NutrientType[] = ["PROTEIN", "TOTAL_CARBS", "TOTAL_FAT"];
const CALORIE_TYPE: NutrientType = "CALORIES";

export interface SplitNutrients {
  readonly calories: NutrientIntake | null;
  readonly macros: readonly NutrientIntake[];
  readonly others: readonly NutrientIntake[];
}

/** Split the day's totals into the calories ring, the macro bars, and the rest. */
export function splitNutrients(nutrients: readonly NutrientIntake[]): SplitNutrients {
  const calories = nutrients.find((n) => n.type === CALORIE_TYPE) ?? null;
  const macros = MACRO_TYPES.map((type) => nutrients.find((n) => n.type === type)).filter(
    (n): n is NutrientIntake => Boolean(n),
  );
  const others = nutrients.filter(
    (n) => n.type !== CALORIE_TYPE && !MACRO_TYPES.includes(n.type),
  );
  return { calories, macros, others };
}

export interface NutritionGlance {
  readonly headline: string;
  readonly sub?: string;
}

function roundedKcal(value: number): string {
  return Math.round(value).toLocaleString();
}

/** A one-glance read of today, or `null` when there is nothing worth a card. */
export function summarizeNutrition(intake: FoodIntake | null | undefined): NutritionGlance | null {
  if (!intake) return null;
  const calories = intake.nutrients.find((n) => n.type === CALORIE_TYPE);
  const logged = intake.logged;
  if (calories) {
    const goal = calories.max ?? calories.min;
    return {
      headline: goal
        ? `${roundedKcal(calories.consumed)} / ${roundedKcal(goal)} kcal`
        : `${roundedKcal(calories.consumed)} kcal`,
      sub: logged > 0 ? `${logged.toLocaleString()} logged today` : "Nothing logged yet today",
    };
  }
  if (logged > 0) {
    return { headline: `${logged.toLocaleString()} ${logged === 1 ? "item" : "items"} logged`, sub: "today" };
  }
  return null;
}

/**
 * The glance a Memories "Health" tile shows for today. `null` means the wearer
 * has nothing to show, so the tile hides rather than printing an empty card.
 */
export function useNutritionGlance(): { summary: NutritionGlance | null; isLoading: boolean } {
  const { data, isLoading } = useFoodIntake(new Date());
  const isLive = data?.state === "live" && !data.reauthenticate;
  return { summary: isLive ? summarizeNutrition(data?.intake) : null, isLoading };
}

function entryNutrientValue(entry: FoodLogEntry, type: NutrientType): number | null {
  for (let index = entry.nutritionInfo.length - 1; index >= 0; index -= 1) {
    const info = entry.nutritionInfo[index];
    if (info && info.nutrientType === type) {
      return info.value * entry.servingsConsumed;
    }
  }
  return null;
}

function formatGrams(value: number): string {
  const rounded = Number(value.toFixed(1));
  return rounded.toLocaleString(undefined, { maximumFractionDigits: 1 });
}

function formatEntryDetails(entry: FoodLogEntry): { headline: string; subline: string | null } {
  const servings =
    entry.servingsConsumed === 1
      ? "1 serving"
      : `${entry.servingsConsumed.toLocaleString()} servings`;
  const kcal = entryNutrientValue(entry, "CALORIES");
  const time = new Date(entry.loggedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const headlineParts = [servings];
  if (kcal !== null) {
    headlineParts.push(`${roundedKcal(kcal)} kcal`);
  }
  headlineParts.push(time);

  const subParts: string[] = [];
  const protein = entryNutrientValue(entry, "PROTEIN");
  const carbs = entryNutrientValue(entry, "TOTAL_CARBS");
  const fat = entryNutrientValue(entry, "TOTAL_FAT");
  if (protein !== null) subParts.push(`${formatGrams(protein)}g protein`);
  if (carbs !== null) subParts.push(`${formatGrams(carbs)}g carbs`);
  if (fat !== null) subParts.push(`${formatGrams(fat)}g fat`);
  if (entry.brand && !entry.itemName.toLowerCase().includes(entry.brand.toLowerCase())) {
    subParts.push(entry.brand);
  }
  if (entry.typicalServingSize) {
    subParts.push(
      entry.servingsConsumed === 1 ? entry.typicalServingSize : `${entry.typicalServingSize} each`,
    );
  }

  return {
    headline: headlineParts.join(" · "),
    subline: subParts.length > 0 ? subParts.join(" · ") : null,
  };
}

/** What the Pin logged on a day, from the same food log its food experience reads. */
export function LoggedMeals({ date }: { date: Date }) {
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: [...FOOD_LOG_KEY, dayKey(date)],
    queryFn: async () => {
      const response = await fetch(`/api/capture/food-log?${dayWindow(date)}`, { cache: "no-store" });
      if (response.status === 401) {
        return { entries: [] as FoodLogEntry[], state: "degraded", reauthenticate: true, note: null };
      }
      if (!response.ok) throw new Error(`food log returned ${response.status}`);
      const state = response.headers.get("x-data-state");
      return {
        entries: (await response.json()) as FoodLogEntry[],
        state,
        reauthenticate: false,
        note: state === "live" ? response.headers.get("x-data-degraded") : null,
      };
    },
    staleTime: 30_000,
  });

  if (isLoading) {
    return <div className={settings.stateRow}><span className={settings.muted}>Checking the food log…</span></div>;
  }
  if (data?.reauthenticate) {
    return (
      <div className={settings.stateRow}>
        <StatusMessage tone="warning">
          Your session expired, so the food log couldn&rsquo;t be read. <SessionReconnect /> to see it.
        </StatusMessage>
      </div>
    );
  }
  if (isError || !data || data.state === "degraded") {
    return (
      <div className={settings.stateRow}>
        <StatusMessage tone="warning" onRetry={() => void refetch()}>
          The food log couldn&rsquo;t be read just now.
        </StatusMessage>
      </div>
    );
  }
  return (
    <>
      {data.note ? (
        <div className={settings.stateRow} data-testid="foodLogSealed">
          <StatusMessage tone="info" inline>{data.note}</StatusMessage>
        </div>
      ) : null}
      {data.entries.length === 0 ? (
        <div className={settings.stateRow}>
          <span className={settings.muted}>{data.note ? "Nothing else logged." : "Nothing logged."}</span>
        </div>
      ) : (
        data.entries.map((entry, index) => {
          const { headline, subline } = formatEntryDetails(entry);
          return (
            <div className={settings.infoRowRoot} key={`${entry.loggedAt}-${index}`}>
              <span className={settings.titleInfo}>{entry.itemName}</span>
              <div className={settings.descWrapper}>
                <span className={settings.description}>{headline}</span>
                {subline ? <span className={settings.muted}>{subline}</span> : null}
              </div>
            </div>
          );
        })
      )}
    </>
  );
}
