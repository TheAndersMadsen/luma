import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainView } from "./DomainView";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/my-data/ai-mic" }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function springPage<T>(content: T[]) {
  return Response.json(
    {
      content,
      number: 0,
      size: 50,
      totalElements: content.length,
      totalPages: content.length ? 1 : 0,
      last: true,
      first: true,
      numberOfElements: content.length,
      empty: content.length === 0,
    },
    { headers: { "x-data-state": "live" } },
  );
}

it("lists a synced translation language pair and Forget refreshes its list and overview", async () => {
  let deleted = false;
  const fetch = vi.fn(async (input: string, init?: RequestInit) => {
    if (input === "/api/notable-events/mydata/translation-fixture" && init?.method === "DELETE") {
      deleted = true;
      return Response.json({ ok: true });
    }
    const url = new URL(input, "https://center.test");
    expect(url.pathname).toBe("/api/notable-events/mydata");
    expect(url.searchParams.get("domain")).toBe("TRANSLATION");
    const content = deleted
      ? []
      : [
          {
            uuid: "translation-fixture",
            userCreatedAt: "2026-09-30T10:00:00Z",
            data: { eventType: "humane.translation", eventData: { sourceLanguage: "English", targetLanguage: "Danish" } },
          },
        ];
    return springPage(content);
  });
  vi.stubGlobal("fetch", fetch);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["mydata-overview"], { data: [{ key: "TRANSLATION", total: 1 }] });
  client.setQueryData(["memories-dashboard"], { data: [] });
  render(
    <QueryClientProvider client={client}>
      <DomainView domain="TRANSLATION" />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("English → Danish")).toBeVisible();
  expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Forget this entry" }));
  expect(await screen.findByText("Nothing here yet")).toBeVisible();
  await waitFor(() => expect(client.getQueryState(["mydata-overview"])?.isInvalidated).toBe(true));
  expect(client.getQueryState(["memories-dashboard"])?.isInvalidated).toBe(true);
  client.clear();
});

/*
 * Saved reasoning on /my-data/ai-mic. Failure modes written before the UI:
 *
 * 1. Opening a page of rows eagerly fetches every row's full trace before the
 *    wearer asks for one.
 * 2. Opening a row's reasoning fails to render tool labels, Pin badges,
 *    thoughts, arguments, observations, or a direct answer's thought.
 * 3. A direct answer with no tools and no thought opens onto a blank shell.
 * 4. An entry with no saved trace (or a sealed entry) offers a Reasoning toggle.
 * 5. 404 (none kept) shows a retryable outage instead of a calm answer.
 * 6. 401 (expired session) offers a dead retry instead of signing in again.
 * 7. 502 / outage hides retry or drops the trace once Cosmos recovers.
 * 8. When privacy `traces` is off and no rows have traces yet, the wearer has
 *    no signpost to turn it on in Privacy & data.
 */
describe("Ai Mic saved reasoning disclosure", () => {
  const TOOL_TRACE = {
    steps: [
      {
        kind: "action",
        name: "GetCurrentLocation",
        source: "device",
        thought: "Need the Pin's location first.",
        input: "{}",
        text: "",
        elapsed_ms: 300,
      },
      {
        kind: "observation",
        name: "GetCurrentLocation",
        source: "device",
        thought: "",
        input: "",
        text: "Your Pin's location was used. It is not saved.",
        elapsed_ms: 1100,
      },
      {
        kind: "action",
        name: "weather",
        source: "server",
        thought: "Check current conditions.",
        input: '{"place":"Copenhagen"}',
        text: "",
        elapsed_ms: 1400,
      },
      {
        kind: "observation",
        name: "weather",
        source: "server",
        thought: "",
        input: "",
        text: "Sunny, 21°C",
        elapsed_ms: 2100,
      },
      {
        kind: "answer",
        name: "Respond",
        source: "server",
        thought: "Summarize the temperature clearly.",
        input: "",
        text: "It is 21 degrees and sunny.",
        elapsed_ms: 2400,
      },
    ],
    total_ms: 2400,
  };

  it("loads a row's reasoning lazily on open, renders tool and Pin steps, and leaves untraced rows clean", async () => {
    const user = userEvent.setup();
    const traceCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input, "https://center.test");
        if (url.pathname === "/api/notable-events/mydata") {
          return springPage([
            {
              uuid: "row-traced",
              userCreatedAt: "2026-12-12T09:00:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "What is the weather?", response: "It is 21 degrees and sunny." },
                vote: null,
                trace: { steps: 5, tools: ["GetCurrentLocation", "weather"], totalMs: 2400 },
              },
            },
            {
              uuid: "row-direct-thought",
              userCreatedAt: "2026-12-12T08:50:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "What is 2 + 2?", response: "Four." },
                vote: null,
                trace: { steps: 1, tools: [], totalMs: 600 },
              },
            },
            {
              uuid: "row-direct-plain",
              userCreatedAt: "2026-12-12T08:45:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "Hi", response: "Hello." },
                vote: null,
                trace: { steps: 1, tools: [], totalMs: 400 },
              },
            },
            {
              uuid: "row-older",
              userCreatedAt: "2026-12-11T08:00:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "Earlier question", response: "Earlier answer." },
                vote: null,
              },
            },
            {
              uuid: "row-sealed",
              userCreatedAt: "2026-12-11T07:00:00Z",
              data: {
                eventType: "humane.respond",
                sealed: true,
                eventData: {},
                vote: null,
                trace: { steps: 1, tools: [], totalMs: 100 },
              },
            },
          ]);
        }
        if (url.pathname === "/api/notable-events/mydata/row-traced/trace") {
          traceCalls.push(url.pathname);
          return Response.json({ ok: true, trace: TOOL_TRACE }, { headers: { "x-data-state": "live" } });
        }
        if (url.pathname === "/api/notable-events/mydata/row-direct-thought/trace") {
          traceCalls.push(url.pathname);
          return Response.json(
            {
              ok: true,
              trace: {
                steps: [
                  {
                    kind: "answer",
                    name: "Respond",
                    source: "server",
                    thought: "Simple arithmetic needs no lookup.",
                    input: "",
                    text: "Four.",
                    elapsed_ms: 600,
                  },
                ],
                total_ms: 600,
              },
            },
            { headers: { "x-data-state": "live" } },
          );
        }
        if (url.pathname === "/api/notable-events/mydata/row-direct-plain/trace") {
          traceCalls.push(url.pathname);
          return Response.json(
            {
              ok: true,
              trace: {
                steps: [
                  {
                    kind: "answer",
                    name: "Respond",
                    source: "server",
                    thought: "",
                    input: "",
                    text: "Hello.",
                    elapsed_ms: 400,
                  },
                ],
                total_ms: 400,
              },
            },
            { headers: { "x-data-state": "live" } },
          );
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DomainView domain="AI_MIC" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("What is the weather?")).toBeVisible();
    // Never eagerly fetches traces before the wearer opens one.
    expect(traceCalls).toEqual([]);

    const rows = screen.getAllByTestId("table-row");
    expect(rows).toHaveLength(5);
    expect(within(rows[3]!).queryByTestId("saved-trace")).not.toBeInTheDocument();
    expect(within(rows[4]!).queryByTestId("saved-trace")).not.toBeInTheDocument();

    // Open the multi-tool row.
    const weatherSummary = within(rows[0]!).getByText(/Reasoning · 2 tools · 2\.4s/);
    await user.click(weatherSummary);
    expect(await within(rows[0]!).findByText("Need the Pin's location first.")).toBeVisible();
    expect(within(rows[0]!).getByText("Pin")).toBeVisible();
    expect(within(rows[0]!).getByText("Checking weather")).toBeVisible();
    expect(within(rows[0]!).getByText("Copenhagen")).toBeVisible();
    expect(within(rows[0]!).getByText(/→ Sunny, 21°C/)).toBeVisible();
    expect(within(rows[0]!).getByText("Summarize the temperature clearly.")).toBeVisible();
    expect(traceCalls).toEqual(["/api/notable-events/mydata/row-traced/trace"]);

    // Toggle closed and open again: uses cache without refetching.
    await user.click(weatherSummary);
    await user.click(weatherSummary);
    expect(traceCalls).toEqual(["/api/notable-events/mydata/row-traced/trace"]);

    // Direct answer with thought renders its thought.
    await user.click(within(rows[1]!).getByText(/Reasoning · 600ms/));
    expect(await within(rows[1]!).findByText("Simple arithmetic needs no lookup.")).toBeVisible();

    // Direct answer without thought explains itself honestly rather than opening empty.
    await user.click(within(rows[2]!).getByText(/Reasoning · 400ms/));
    expect(
      await within(rows[2]!).findByText("Answered directly without calling any tools."),
    ).toBeVisible();

    client.clear();
  });

  it("handles 404, 401, and retryable 502 responses distinctly on trace expand", async () => {
    const user = userEvent.setup();
    let outageAttempts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input, "https://center.test");
        if (url.pathname === "/api/notable-events/mydata") {
          return springPage([
            {
              uuid: "row-missing",
              userCreatedAt: "2026-12-12T09:00:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "Missing trace", response: "Done." },
                vote: null,
                trace: { steps: 1, tools: [], totalMs: 200 },
              },
            },
            {
              uuid: "row-expired",
              userCreatedAt: "2026-12-12T08:50:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "Expired session", response: "Done." },
                vote: null,
                trace: { steps: 1, tools: [], totalMs: 200 },
              },
            },
            {
              uuid: "row-outage",
              userCreatedAt: "2026-12-12T08:40:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "Temporary outage", response: "Done." },
                vote: null,
                trace: { steps: 1, tools: [], totalMs: 200 },
              },
            },
          ]);
        }
        if (url.pathname === "/api/notable-events/mydata/row-missing/trace") {
          return Response.json(
            { ok: false, error: "No reasoning is saved for this entry." },
            { status: 404, headers: { "x-data-state": "live" } },
          );
        }
        if (url.pathname === "/api/notable-events/mydata/row-expired/trace") {
          return Response.json({ ok: false, reauthenticate: true }, { status: 401 });
        }
        if (url.pathname === "/api/notable-events/mydata/row-outage/trace") {
          outageAttempts += 1;
          if (outageAttempts === 1) {
            return Response.json({ ok: false, error: "The reasoning couldn’t be loaded." }, { status: 502 });
          }
          return Response.json(
            {
              ok: true,
              trace: {
                steps: [
                  {
                    kind: "answer",
                    name: "Respond",
                    source: "server",
                    thought: "Recovered after retry.",
                    input: "",
                    text: "Done.",
                    elapsed_ms: 200,
                  },
                ],
                total_ms: 200,
              },
            },
            { headers: { "x-data-state": "live" } },
          );
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DomainView domain="AI_MIC" />
      </QueryClientProvider>,
    );

    const rows = await screen.findAllByTestId("table-row");

    // 404: calm message, no retry button.
    await user.click(within(rows[0]!).getByText(/Reasoning/));
    expect(await within(rows[0]!).findByText("No reasoning is saved for this entry.")).toBeVisible();
    expect(within(rows[0]!).queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

    // 401: reconnect prompt, no outage retry button.
    await user.click(within(rows[1]!).getByText(/Reasoning/));
    expect(await within(rows[1]!).findByText(/Your session expired/i)).toBeVisible();
    expect(within(rows[1]!).queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

    // 502: outage with retry that recovers.
    await user.click(within(rows[2]!).getByText(/Reasoning/));
    const retry = await within(rows[2]!).findByRole("button", { name: "Try again" });
    await user.click(retry);
    expect(await within(rows[2]!).findByText("Recovered after retry.")).toBeVisible();

    client.clear();
  });

  it("points the wearer to Privacy & data when no rows have traces and saving reasoning is off", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input, "https://center.test");
        if (url.pathname === "/api/notable-events/mydata") {
          return springPage([
            {
              uuid: "row-1",
              userCreatedAt: "2026-12-11T08:00:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "Old question", response: "Old answer." },
                vote: null,
              },
            },
          ]);
        }
        if (url.pathname === "/api/settings/privacy") {
          return Response.json({
            state: "live",
            settings: [{ name: "traces", value: "off" }],
          });
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DomainView domain="AI_MIC" />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Old question")).toBeVisible();
    const link = await screen.findByRole("link", { name: /Privacy & data/i });
    expect(link).toHaveAttribute("href", "/settings/privacy");
    client.clear();
  });

  it("renders T3-style tool call cards with run metadata, parallel pairing, full Input/Output, warning states, and Expand all", async () => {
    const user = userEvent.setup();
    const longOutput =
      "Detailed weather observation from provider: Copenhagen is 21°C with clear skies, light breeze from the west at 8 km/h, humidity 48%, UV index 5, sunset at 21:42, and zero precipitation expected for the next twelve hours across the entire metropolitan area.";
    const longThought =
      "First I need to look up two independent facts in parallel so I can give a grounded spoken answer without burning an extra model round trip, checking both the weather in Copenhagen and the wearer's saved notes about packing lists for the weekend trip.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input, "https://center.test");
        if (url.pathname === "/api/notable-events/mydata") {
          return springPage([
            {
              uuid: "row-rich",
              userCreatedAt: "2026-12-12T10:00:00Z",
              data: {
                eventType: "humane.respond",
                eventData: { request: "Weather and packing notes?", response: "21°C and sunny." },
                vote: null,
                trace: { steps: 5, tools: ["weather", "recall_memory"], totalMs: 3000 },
              },
            },
          ]);
        }
        if (url.pathname === "/api/notable-events/mydata/row-rich/trace") {
          return Response.json(
            {
              ok: true,
              trace: {
                provider: "openai_compatible",
                model: "glm-5.4",
                effort: "medium",
                transport: "pin_bidi",
                steps: [
                  {
                    kind: "action",
                    name: "weather",
                    source: "server",
                    thought: longThought,
                    input: '{"place":"Copenhagen","units":"metric"}',
                    text: "",
                    elapsed_ms: 400,
                  },
                  {
                    kind: "action",
                    name: "recall_memory",
                    source: "server",
                    thought: "",
                    input: '{"query":"packing list"}',
                    text: "",
                    elapsed_ms: 420,
                  },
                  {
                    kind: "observation",
                    name: "weather",
                    source: "server",
                    thought: "",
                    input: "",
                    text: longOutput,
                    elapsed_ms: 1900,
                  },
                  {
                    kind: "observation",
                    name: "recall_memory",
                    source: "server",
                    thought: "",
                    input: "",
                    text: "Tool timed out after 15s",
                    elapsed_ms: 2200,
                  },
                  {
                    kind: "answer",
                    name: "Respond",
                    source: "server",
                    thought: "Answer with the weather that succeeded.",
                    input: "",
                    text: "21°C and sunny.",
                    elapsed_ms: 3000,
                  },
                ],
                total_ms: 3000,
              },
            },
            { headers: { "x-data-state": "live" } },
          );
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DomainView domain="AI_MIC" />
      </QueryClientProvider>,
    );

    const row = await screen.findByTestId("table-row");
    await user.click(within(row).getByText(/Reasoning · 2 tools · 3\.0s/));

    // Run metadata strip: model, effort, transport, and wall-clock breakdown.
    expect(await within(row).findByText("glm-5.4")).toBeVisible();
    expect(within(row).getByText(/medium/i)).toBeVisible();
    expect(within(row).getByText(/Pin \(streaming\)/i)).toBeVisible();
    expect(within(row).getByText(/Tools 1\.8s · Model 1\.2s/)).toBeVisible();

    // Two distinct collapsible tool call cards paired accurately across the parallel batch.
    const cards = within(row).getAllByTestId("tool-call-card");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByText("weather")).toBeVisible();
    expect(within(cards[0]!).getByText("Copenhagen")).toBeVisible();
    expect(within(cards[0]!).getByText("1.5s")).toBeVisible();
    expect(within(cards[0]!).getByTestId("tool-call-status")).toHaveAttribute("data-status", "ok");

    expect(within(cards[1]!).getByText("recall_memory")).toBeVisible();
    expect(within(cards[1]!).getByText(/packing list/)).toBeVisible();
    expect(within(cards[1]!).getByText("1.8s")).toBeVisible();
    expect(within(cards[1]!).getByTestId("tool-call-status")).toHaveAttribute("data-status", "warning");

    // Expand all opens both cards and shows full untruncated pretty JSON Input and full Output.
    await user.click(within(row).getByRole("button", { name: "Expand all" }));
    expect(within(cards[0]!).getByText("Input")).toBeVisible();
    expect(within(cards[0]!).getByText("Output")).toBeVisible();
    expect(within(cards[0]!).getByText(longOutput)).toBeVisible();
    expect(within(cards[0]!).getByText(/"units": "metric"/)).toBeVisible();
    expect(within(cards[1]!).getByText("Tool timed out after 15s")).toBeVisible();

    // Long thought expands to full text without truncation loss.
    const showMoreThought = within(row).getByRole("button", { name: "Show full reasoning" });
    await user.click(showMoreThought);
    expect(within(row).getByText(longThought)).toBeVisible();

    // Collapse all closes the tool cards again.
    await user.click(within(row).getByRole("button", { name: "Collapse all" }));
    expect(within(cards[0]!).queryByText("Input")).not.toBeInTheDocument();

    client.clear();
  });
});
