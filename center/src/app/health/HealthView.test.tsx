import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HealthView } from "./HealthView";

vi.mock("@/components/Shell", () => ({
  Shell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

function renderHealth() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <HealthView />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HealthView", () => {
  it("shows calories, proportional macro bars without goals, micronutrients, and per-item nutrition", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.startsWith("/api/account/food-intake")) {
        return new Response(
          JSON.stringify({
            state: "live",
            intake: {
              logged: 1,
              nutrients: [
                { type: "CALORIES", unit: "KCAL", consumed: 190, unreported: 0 },
                { type: "PROTEIN", unit: "GRAMS", consumed: 1, unreported: 0 },
                { type: "TOTAL_CARBS", unit: "GRAMS", consumed: 50.2, unreported: 0 },
                { type: "TOTAL_FAT", unit: "GRAMS", consumed: 0.6, unreported: 0 },
                { type: "DIETARY_FIBER", unit: "GRAMS", consumed: 8.8, unreported: 0 },
                { type: "SUGARS", unit: "GRAMS", consumed: 37.8, unreported: 0 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.startsWith("/api/capture/food-log")) {
        return new Response(
          JSON.stringify([
            {
              loggedAt: "2026-12-12T16:43:00.000Z",
              itemName: "Apple",
              typicalServingSize: "1 medium (182 g)",
              servingsConsumed: 2,
              nutritionInfo: [
                { nutrientType: "CALORIES", value: 95 },
                { nutrientType: "PROTEIN", value: 0.5 },
                { nutrientType: "TOTAL_CARBS", value: 25.1 },
                { nutrientType: "TOTAL_FAT", value: 0.3 },
                { nutrientType: "DIETARY_FIBER", value: 4.4 },
              ],
            },
          ]),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-data-state": "live",
            },
          },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const { container } = renderHealth();

    expect(await screen.findByText("Macronutrients")).toBeInTheDocument();
    expect(screen.getAllByText("190").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("Protein")).toBeInTheDocument();
    expect(screen.getByText("Total carbs")).toBeInTheDocument();
    expect(screen.getByText("Total fat")).toBeInTheDocument();
    expect(screen.getByText("Dietary fiber")).toBeInTheDocument();
    expect(screen.getByText("Sugars")).toBeInTheDocument();

    // Proportional macro bars render even before daily macro goals are set.
    expect(container.querySelectorAll("[data-testid='macro-bar-track']")).toHaveLength(3);

    // Per-item nutrition is shown right on the logged meal row.
    expect(await screen.findByText("Apple")).toBeInTheDocument();
    expect(screen.getByText(/190 kcal/u)).toBeInTheDocument();
    expect(screen.getByText(/50\.2g carbs/u)).toBeInTheDocument();
  });
});
