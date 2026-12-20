import { AUTH_ENABLED, AuthUnavailableError, isSameOriginRequest } from "@/server/auth";
import {
  COSMOS_WEBAPI,
  COSMOS_WEBAPI_ENABLED,
  SessionExpiredError,
  webapiHeaders,
} from "@/server/cosmos";
import { logWarn } from "@/server/log";
import { RequestBodyError, readBoundedText } from "@/server/requestBody";
import { sessionExpiredResponse } from "@/server/routeErrors";

const MAX_ASSISTANT_PROMPT_BYTES = 32 * 1024;
const ASSISTANT_HEADERS_TIMEOUT_MS = Number(process.env.COSMOS_DEADLINE_MS ?? 15_000);

/**
 * POST /api/assistant/stream, drive one assistant turn and stream every step as
 * it happens. A passthrough to the ai-bus `Understand` loop
 * (`/assistant/stream`): the interstitial cue, each tool call and its
 * observation, then the spoken answer, the same loop a Pin runs, in the Center.
 *
 * Cosmos records the answered turn in the wearer's history itself, under the
 * Center chat originator: My Data › Ai Mic lists it marked "Typed in Center",
 * where search and Forget reach it, and a Pin's history restore leaves it out.
 * This route only relays the stream. It writes nothing.
 */
export async function POST(request: Request) {
  // A turn runs, and is recorded, as the wearer: only Center's own chat may
  // start one.
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "A same-origin request is required." }, { status: 403 });
  }
  if (!COSMOS_WEBAPI_ENABLED) {
    return Response.json({ error: "The assistant is not configured." }, { status: 503 });
  }
  let body: string;
  try {
    body = await readBoundedText(request, {
      maxBytes: MAX_ASSISTANT_PROMPT_BYTES,
      tooLargeMessage: "That assistant request is too large.",
    });
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }

  let identity: Record<string, string>;
  try {
    identity = await webapiHeaders();
  } catch (error) {
    if (error instanceof SessionExpiredError) return sessionExpiredResponse();
    if (error instanceof AuthUnavailableError) {
      return Response.json(
        { error: error.message, authUnavailable: true },
        { status: 503, headers: { "retry-after": "5" } },
      );
    }
    logWarn("assistant: could not resolve the caller's identity", error);
    identity = {};
  }
  if (AUTH_ENABLED && Object.keys(identity).length === 0) {
    return Response.json({ error: "Not authenticated.", reauthenticate: true }, { status: 401 });
  }

  // Bound the wait for response headers without cutting off an active SSE turn,
  // while propagating client disconnects so Cosmos stops executing cancelled turns.
  const headerDeadline = new AbortController();
  const timer = setTimeout(
    () => headerDeadline.abort(new DOMException("assistant stream timed out", "TimeoutError")),
    ASSISTANT_HEADERS_TIMEOUT_MS,
  );
  let upstream: Response | null;
  try {
    upstream = await fetch(`${COSMOS_WEBAPI}/assistant/stream`, {
      method: "POST",
      headers: { ...identity, "content-type": "application/json" },
      body,
      signal: AbortSignal.any([request.signal, headerDeadline.signal]),
    }).catch(() => null);
  } finally {
    clearTimeout(timer);
  }

  if (!upstream || !upstream.ok || !upstream.body) {
    await upstream?.body?.cancel().catch(() => undefined);
    return Response.json({ error: "The assistant could not answer." }, { status: 502 });
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      // Reverse proxies buffer a proxied response by default, which holds the
      // whole turn back until it ends. nginx and its derivatives honour this
      // header to disable that per response.
      "x-accel-buffering": "no",
      "x-data-state": "live",
    },
  });
}
