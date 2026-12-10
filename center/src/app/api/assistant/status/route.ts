import { COSMOS_WEBAPI, COSMOS_WEBAPI_ENABLED, cosmosDeadlineSignal } from "@/server/cosmos";
import { sourceHeaders } from "@/server/headers";

/**
 * GET /api/assistant/status, the assistant's readiness, proxied from the ai-bus
 * assistant surface (`/assistant/status`). Reports whether a language model and speech
 * are configured for this deployment, plus the live gRPC mesh behind it.
 *
 * Three different situations, three different states on the wire, so the Ai Mic
 * surfaces can tell them apart: no assistant is configured here (absent, a
 * retry cannot help), the backend did not answer (degraded, a retry might), and
 * it answered (live).
 */
export async function GET() {
  if (!COSMOS_WEBAPI_ENABLED) {
    return Response.json(
      {
        assistant: false,
        speech: false,
        model: "not configured",
        provider_authority: "unknown",
        tools: [],
      },
      {
        headers: sourceHeaders({
          state: "absent",
          fallback: "empty",
          degraded: "Assistant is not configured.",
        }),
      },
    );
  }
  try {
    const res = await fetch(`${COSMOS_WEBAPI}/assistant/status`, {
      cache: "no-store",
      signal: cosmosDeadlineSignal(),
    });
    // An upstream error is "it isn't answering", not "there is no assistant",
    // passing the error body straight through made a 500 look like a
    // deployment that simply has no model configured.
    if (!res.ok) {
      return Response.json(
        {
          assistant: false,
          speech: false,
          model: "unreachable",
          provider_authority: "unknown",
          tools: [],
        },
        {
          status: 503,
          headers: sourceHeaders({
            state: "degraded",
            fallback: "empty",
            degraded: "Assistant is unavailable.",
          }),
        },
      );
    }
    const raw = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") {
      return Response.json(
        {
          assistant: false,
          speech: false,
          model: "unreachable",
          provider_authority: "unknown",
          tools: [],
        },
        {
          status: 503,
          headers: sourceHeaders({
            state: "degraded",
            fallback: "empty",
            degraded: "Assistant is unavailable.",
          }),
        },
      );
    }
    const tools = Array.isArray(raw.tools)
      ? raw.tools.flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const tool = entry as Record<string, unknown>;
          return typeof tool.name === "string" &&
            typeof tool.live === "boolean" &&
            typeof tool.needs === "string"
            ? [{ name: tool.name, live: tool.live, needs: tool.needs }]
            : [];
        })
      : [];
    return Response.json(
      {
        assistant: Boolean(raw.assistant),
        speech: Boolean(raw.speech),
        model: typeof raw.model === "string" ? raw.model : "unknown",
        provider_authority: raw.provider_authority === "cosmos" ? "cosmos" : "unknown",
        tools,
      },
      {
        status: res.status,
        headers: sourceHeaders({ state: "live" }),
      },
    );
  } catch {
    return Response.json(
      {
        assistant: false,
        speech: false,
        model: "unreachable",
        provider_authority: "unknown",
        tools: [],
      },
      {
        status: 503,
        headers: sourceHeaders({
          state: "degraded",
          fallback: "empty",
          degraded: "Assistant is unavailable.",
        }),
      },
    );
  }
}
