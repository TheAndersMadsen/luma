import {
  COSMOS_ADMIN_ENABLED,
  COSMOS_WEBAPI,
  adminAuthHeaders,
  cosmosDeadlineSignal,
} from "@/server/cosmos";
import { isSameOriginRequest } from "@/server/auth";
import { SpotifyBridgeError } from "@/server/spotifyBridge";
import { boundedJsonBody } from "@/app/api/settings/services/spotify/routeSupport";
import { requireOperatorRequest } from "@/server/operator";

const path = "/demo-api/admin/integrations/test";

export async function POST(request: Request) {
  const session = await requireOperatorRequest();
  if (session instanceof Response) return session;
  if (!isSameOriginRequest(request)) {
    return Response.json({ error: "A same-origin request is required." }, { status: 403 });
  }
  if (!COSMOS_ADMIN_ENABLED || !COSMOS_WEBAPI) {
    return Response.json({ error: "Cosmos integration tests are unavailable." }, { status: 503 });
  }

  let body: unknown;
  try {
    body = await boundedJsonBody(request, {
      maxBytes: 64 * 1024,
      tooLargeMessage: "That test request is too large.",
    });
  } catch (error) {
    if (error instanceof SpotifyBridgeError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }

  try {
    const response = await fetch(`${COSMOS_WEBAPI}${path}`, {
      method: "POST",
      cache: "no-store",
      signal: cosmosDeadlineSignal(25_000),
      headers: {
        ...adminAuthHeaders(),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const contentType = response.headers.get("content-type") ?? "application/json";
    const isGatewayFailure = response.status === 502 || response.status === 503 || response.status === 504;
    // Cosmos reports an upstream provider's test failure (e.g. expired OS3
    // cookie or refused API key) as a JSON 502/503/504. Reverse proxies and
    // CDNs (like Cloudflare) replace 502/503/504 bodies with generic gateway
    // error pages, destroying Cosmos's actionable sentence. When Cosmos itself
    // answered with structured JSON `{ error }`, map the status to 422 so the
    // browser always receives the real diagnostic message intact.
    if (isGatewayFailure && contentType.toLowerCase().includes("application/json")) {
      const text = await response.text();
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (parsed && typeof parsed.error === "string" && parsed.error.length > 0) {
          return new Response(text, {
            status: 422,
            headers: {
              "content-type": contentType,
              "cache-control": "private, no-store",
            },
          });
        }
      } catch {
        // Fall through with original status if the upstream body wasn't valid JSON.
      }
      return new Response(text, {
        status: response.status,
        headers: {
          "content-type": contentType,
          "cache-control": "private, no-store",
        },
      });
    }
    return new Response(response.body, {
      status: response.status,
      headers: {
        "content-type": contentType,
        "cache-control": "private, no-store",
      },
    });
  } catch {
    return Response.json({ error: "Cosmos is unreachable." }, { status: 502 });
  }
}
