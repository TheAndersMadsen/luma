// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The steps behind one Ai Mic answer, read for the row that opens them. How
 * this route could go wrong, written before it:
 *
 * 1. An expired session is answered as an outage, so the row offers a retry
 *    when only signing in again helps.
 * 2. "Cosmos kept none" is answered 200 with nothing in it, and the row opens
 *    onto an empty list.
 * 3. An outage is answered as "none kept", hiding reasoning that exists.
 * 4. Cosmos's internal path or status reaches the page in the body.
 */

const seams = vi.hoisted(() => ({ getEventTrace: vi.fn() }));

vi.mock("@/server/domain/events", () => ({
  NO_REASONING_KEPT: "No reasoning is saved for this entry.",
  getEventTrace: seams.getEventTrace,
}));

import { GET } from "./route";

const SAVED_RUN = {
  steps: [
    { kind: "action", name: "web_search", source: "server", thought: "Look it up.", input: '{"query":"AC/DC"}', text: "", elapsed_ms: 400 },
    { kind: "observation", name: "web_search", source: "server", thought: "", input: "", text: "Formed in Sydney in 1973.", elapsed_ms: 2100 },
    { kind: "answer", name: "Respond", source: "server", thought: "", input: "", text: "An Australian rock band.", elapsed_ms: 3900 },
  ],
  total_ms: 3900,
};

function read(id = "q-1") {
  return GET(new Request(`https://center.test/api/notable-events/mydata/${id}/trace`), {
    params: Promise.resolve({ id }),
  });
}

afterEach(() => vi.clearAllMocks());

describe("GET /api/notable-events/mydata/[id]/trace", () => {
  it("answers with the steps Cosmos kept for this entry", async () => {
    seams.getEventTrace.mockResolvedValue({ data: SAVED_RUN, state: "live" });

    const response = await read("q-1");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, trace: SAVED_RUN });
    expect(response.headers.get("x-data-state")).toBe("live");
    expect(seams.getEventTrace).toHaveBeenCalledWith("q-1");
  });

  it("says so when Cosmos kept none, instead of an empty success", async () => {
    seams.getEventTrace.mockResolvedValue({
      data: null,
      state: "live",
      degraded: "No reasoning is saved for this entry.",
    });

    const response = await read();

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      ok: false,
      error: "No reasoning is saved for this entry.",
    });
  });

  it("tells an expired session apart from an outage", async () => {
    seams.getEventTrace.mockResolvedValue({
      data: null,
      state: "degraded",
      fallback: "empty",
      degraded: "Reconnect to Center to continue.",
      reauthenticate: true,
    });

    const response = await read();

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ ok: false, reauthenticate: true });
  });

  it("reports an outage as one, with Cosmos's own words kept out of the body", async () => {
    seams.getEventTrace.mockResolvedValue({
      data: null,
      state: "degraded",
      fallback: "empty",
      degraded: "cosmos webapi error: /notable-events/event/q-1/trace -> 503",
    });

    const response = await read();

    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body).toEqual({ ok: false, error: "The reasoning couldn’t be loaded." });
    expect(JSON.stringify(body)).not.toContain("webapi");

    seams.getEventTrace.mockResolvedValue({ data: null, state: "absent", fallback: "empty" });
    expect((await read()).status).toBe(503);
  });
});
