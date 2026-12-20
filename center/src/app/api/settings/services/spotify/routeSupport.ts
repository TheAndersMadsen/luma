import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import type { SpotifyStatus } from "@/lib/contracts/music";
import {
  AUTH_ENABLED,
  SESSION_COOKIE,
  isSameOriginRequest,
  verifySession,
  type Session,
} from "@/server/auth";
import { SessionExpiredError } from "@/server/cosmos";
import { MusicAccountError } from "@/server/musicAccounts";
import {
  SpotifyBridgeError,
  isSpotifyUnavailableError,
  unavailableSpotifyStatus,
} from "@/server/spotifyBridge";
import { SIGN_IN_AGAIN } from "@/server/routeErrors";
import { RequestBodyError, readBoundedJson } from "@/server/requestBody";

const PRIVATE_HEADERS = { "cache-control": "private, no-store" } as const;
const MAX_SETTINGS_BODY_BYTES = 2 * 1024;
const SETTINGS_BODY_TIMEOUT_MS = 3_000;

type BoundedJsonBodyOptions = {
  maxBytes?: number;
  tooLargeMessage?: string;
};

export async function requireSpotifySession(): Promise<Session | NextResponse> {
  if (!AUTH_ENABLED) {
    return NextResponse.json(
      { error: "Login is not configured on this deployment." },
      { status: 503, headers: PRIVATE_HEADERS },
    );
  }
  const jar = await cookies();
  const session = await verifySession(jar.get(SESSION_COOKIE)?.value);
  return (
    session ??
    NextResponse.json(
      { error: "Not authenticated." },
      { status: 401, headers: PRIVATE_HEADERS },
    )
  );
}

export function requireSameOrigin(request: Request): NextResponse | null {
  return isSameOriginRequest(request)
    ? null
    : NextResponse.json(
        { error: "A same-origin request is required." },
        { status: 403, headers: PRIVATE_HEADERS },
      );
}

export async function boundedJsonBody(
  request: Request,
  options: BoundedJsonBodyOptions = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? MAX_SETTINGS_BODY_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64 * 1024) {
    throw new SpotifyBridgeError("invalid_response", 500, "The request limit is invalid.");
  }
  try {
    return await readBoundedJson(request, {
      maxBytes,
      timeoutMs: SETTINGS_BODY_TIMEOUT_MS,
      tooLargeMessage: options.tooLargeMessage ?? "Spotify settings are too large.",
      timeoutMessage: "Spotify settings took too long to send.",
    });
  } catch (error) {
    if (error instanceof RequestBodyError) {
      throw new SpotifyBridgeError("invalid_response", error.status, error.message);
    }
    throw error;
  }
}

export function spotifyJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: PRIVATE_HEADERS });
}

export function spotifyError(
  error: unknown,
  statusRead = false,
  providers?: SpotifyStatus["providers"],
  activeProvider?: SpotifyStatus["active_provider"],
): NextResponse {
  if (statusRead && isSpotifyUnavailableError(error)) {
    const code = error instanceof SpotifyBridgeError ? error.code : "adapter_unavailable";
    const reason =
      code === "bridge_not_configured" || code === "bridge_misconfigured"
        ? "not_configured"
        : code === "pin_not_paired" || code === "pin_binding_invalid"
          ? "pin_not_paired"
          : code === "roster_unavailable" || code === "wrong_owner"
            ? "pairing_unconfirmed"
            : code === "invalid_response"
              ? "pin_update_required"
              : "pin_unavailable";
    const fallbackSetup =
      code === "adapter_unavailable" ||
      code === "bridge_not_configured" ||
      code === "bridge_misconfigured";
    return spotifyJson({
      ...unavailableSpotifyStatus(reason),
      ...(activeProvider ? { active_provider: activeProvider } : {}),
      ...(providers ? { providers } : {}),
      fallback_setup: fallbackSetup,
    });
  }
  if (error instanceof SessionExpiredError) {
    return spotifyJson({ error: SIGN_IN_AGAIN, reauthenticate: true }, 401);
  }
  if (error instanceof SpotifyBridgeError || error instanceof MusicAccountError) {
    return spotifyJson({ error: error.message }, error.status);
  }
  return spotifyJson({ error: "Music services could not be reached." }, 503);
}
