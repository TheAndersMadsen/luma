import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AssistantTraceSteps, stepLabel } from "./AssistantTrace";
import type { AssistantTraceStep } from "@/lib/contracts/events";

describe("AssistantTraceSteps", () => {
  it("flags stock 'not currently available' observations as warnings instead of ok", () => {
    const steps: AssistantTraceStep[] = [
      {
        kind: "action",
        name: "ManageNutrition",
        source: "device",
        thought: "The wearer explicitly requested the stock nutrition agent",
        input: JSON.stringify({ Request: "Log that I ate two apples today" }),
        text: "",
        elapsed_ms: 100,
      },
      {
        kind: "observation",
        name: "ManageNutrition",
        source: "device",
        thought: "",
        input: "",
        text: "Nutrition: This feature is not currently available, please inform the user that it will be coming soon",
        elapsed_ms: 1800,
      },
      {
        kind: "action",
        name: "log_food",
        source: "server",
        thought: "Log via Cosmos food log.",
        input: JSON.stringify({ items: [{ name: "apple", quantity: 2 }] }),
        text: "",
        elapsed_ms: 2100,
      },
      {
        kind: "observation",
        name: "log_food",
        source: "server",
        thought: "",
        input: "",
        text: "Logged 2 servings of apple.",
        elapsed_ms: 2200,
      },
      {
        kind: "answer",
        name: "Respond",
        source: "server",
        thought: "Confirm the two apples were logged.",
        input: "",
        text: "Logged two apples for today.",
        elapsed_ms: 3400,
      },
    ];

    render(<AssistantTraceSteps steps={steps} totalMs={3400} />);

    // First tool card returned "not currently available" -> warning icon ("!"), not ok ("✓").
    expect(screen.getByText("!")).toBeInTheDocument();
    // Second tool card succeeded -> ok icon ("✓").
    expect(screen.getByText("✓")).toBeInTheDocument();
    expect(screen.getByText("Logging food")).toBeInTheDocument();
  });

  it("provides crisp human labels for food tools", () => {
    expect(stepLabel("log_food")).toBe("Logging food");
    expect(stepLabel("food_log")).toBe("Checking food log");
    expect(stepLabel("food_lookup")).toBe("Checking nutrition");
  });
});
