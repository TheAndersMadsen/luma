import { NO_REASONING_KEPT, getEventTrace } from "@/server/domain/events";
import { sourceHeaders } from "@/server/headers";
import { sessionExpiredResponse } from "@/server/routeErrors";
import { NextResponse } from "next/server";

type Context = { params: Promise<{ id: string }> };

/**
 * GET /api/notable-events/mydata/{id}/trace, how the assistant reached one
 * Ai Mic answer: the steps Cosmos kept for it, through Cosmos
 * `GET /notable-events/event/{id}/trace` for the signed-in wearer.
 *
 * `{ok: true, trace}` holds the saved run. 404 means Cosmos answered that it
 * holds none for this entry, 401 that the wearer must sign in again, 502 that
 * Cosmos did not answer and 503 that none is configured. The row branches on
 * the status, never on the sentence, and Cosmos's own failure prose stays in
 * the provenance header.
 */
export async function GET(_request: Request, context: Context) {
  const { id } = await context.params;
  const result = await getEventTrace(id);
  if (result.reauthenticate) return sessionExpiredResponse({ ok: false });
  const headers = sourceHeaders(result);
  if (result.state === "live" && result.data) {
    return NextResponse.json({ ok: true, trace: result.data }, { headers });
  }
  if (result.state === "live") {
    return NextResponse.json({ ok: false, error: NO_REASONING_KEPT }, { status: 404, headers });
  }
  return NextResponse.json(
    { ok: false, error: "The reasoning couldn’t be loaded." },
    { status: result.state === "degraded" ? 502 : 503, headers },
  );
}
