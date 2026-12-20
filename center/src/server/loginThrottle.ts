/**
 * Failed password sign-ins, counted per account and per network address.
 *
 * Keycloak's own brute-force lockout answers a locked account exactly like a
 * wrong password ("Invalid user credentials"), so on its own it would tell the
 * owner nothing. Center counts the attempts it forwards, keeps the wrong
 * passwords, and, past the limit, says plainly how long to wait instead of
 * asking Keycloak again. Process-local, like every other Center limit: one
 * Center container serves one deployment.
 */

export const LOGIN_WINDOW_SECONDS = 15 * 60;
export const ACCOUNT_FAILURE_LIMIT = 5;
export const ADDRESS_FAILURE_LIMIT = 20;
const MAX_TRACKED_KEYS = 4_096;

const failures = new Map<string, number[]>();
const inFlight = new Map<string, Set<LoginAttempt>>();

export type LoginThrottle =
  | { allowed: true }
  | { allowed: false; scope: "account" | "address"; retryAfterSeconds: number };

function accountKey(account: string): string {
  return `account:${account.trim().toLowerCase()}`;
}

function addressKey(address: string): string {
  return `address:${address}`;
}

function recent(key: string, now: number): number[] {
  const windowStart = now - LOGIN_WINDOW_SECONDS * 1_000;
  const existing = failures.get(key);
  if (!existing) return [];
  const kept = existing.filter((at) => at > windowStart);
  if (kept.length === existing.length) return existing;
  if (kept.length) failures.set(key, kept);
  else failures.delete(key);
  return kept;
}

function activeTimestamps(key: string, now: number): number[] {
  const windowStart = now - LOGIN_WINDOW_SECONDS * 1_000;
  const settled = recent(key, now);
  const pending = inFlight.get(key);
  if (!pending || pending.size === 0) return settled;
  const combined = [...settled];
  for (const attempt of pending) {
    if (attempt.at > windowStart) combined.push(attempt.at);
  }
  combined.sort((a, b) => a - b);
  return combined;
}

function waitFor(key: string, limit: number, now: number): number | null {
  const kept = activeTimestamps(key, now);
  // The attempt that tipped the count ages out first.
  const tipping = kept[kept.length - limit];
  if (kept.length < limit || tipping === undefined) return null;
  const freedAt = tipping + LOGIN_WINDOW_SECONDS * 1_000;
  return Math.max(1, Math.ceil((freedAt - now) / 1_000));
}

const OVERFLOW_ACCOUNT_KEY = "account:__overflow__";
const OVERFLOW_ADDRESS_KEY = "address:__overflow__";

function trackedKeyFor(key: string, now: number): string {
  if (failures.has(key)) return key;
  if (failures.size >= MAX_TRACKED_KEYS) {
    const windowStart = now - LOGIN_WINDOW_SECONDS * 1_000;
    for (const [candidate, timestamps] of failures) {
      if (!timestamps.some((at) => at > windowStart)) {
        failures.delete(candidate);
      }
    }
  }
  if (failures.size >= MAX_TRACKED_KEYS) {
    return key.startsWith("account:") ? OVERFLOW_ACCOUNT_KEY : OVERFLOW_ADDRESS_KEY;
  }
  return key;
}

/** Whether a sign-in for `account` from `address` may be tried now. */
export function loginThrottle(address: string, account: string, now = Date.now()): LoginThrottle {
  const acct = accountKey(account);
  const addr = addressKey(address);
  const acctTarget = failures.has(acct) || failures.size < MAX_TRACKED_KEYS ? acct : OVERFLOW_ACCOUNT_KEY;
  const addrTarget = failures.has(addr) || failures.size < MAX_TRACKED_KEYS ? addr : OVERFLOW_ADDRESS_KEY;
  const accountWait = waitFor(acctTarget, ACCOUNT_FAILURE_LIMIT, now);
  if (accountWait !== null) return { allowed: false, scope: "account", retryAfterSeconds: accountWait };
  const addressWait = waitFor(addrTarget, ADDRESS_FAILURE_LIMIT, now);
  if (addressWait !== null) return { allowed: false, scope: "address", retryAfterSeconds: addressWait };
  return { allowed: true };
}

export interface LoginAttempt {
  readonly address: string;
  readonly account: string;
  readonly at: number;
}

/**
 * Count one sign-in for both the account and the address before Keycloak is
 * asked. Kept in `inFlight` separately from settled `failures` so parallel
 * requests count against the limit immediately without a concurrent sign-in
 * erasing an in-flight wrong-password attempt.
 */
export function beginLoginAttempt(address: string, account: string, now = Date.now()): LoginAttempt {
  const attempt: LoginAttempt = { address, account, at: now };
  for (const key of [accountKey(account), addressKey(address)]) {
    let set = inFlight.get(key);
    if (!set) {
      set = new Set();
      inFlight.set(key, set);
    }
    set.add(attempt);
  }
  return attempt;
}

function releaseInFlight(key: string, attempt: LoginAttempt): void {
  const set = inFlight.get(key);
  if (!set) return;
  set.delete(attempt);
  if (set.size === 0) inFlight.delete(key);
}

/**
 * A wrong password is recorded into settled `failures`. Any other answer only
 * releases the in-flight slot: a sign-in clears prior settled failures for the
 * account without touching concurrent in-flight attempts.
 *
 * When `MAX_TRACKED_KEYS` unexpired keys are already tracked, new keys spill
 * into a shared overflow bucket instead of evicting existing active entries,
 * so spraying decoy usernames can never reset a victim's failure count.
 */
export function settleLoginAttempt(
  attempt: LoginAttempt,
  outcome: "wrong-password" | "signed-in" | "not-counted",
): void {
  const acct = accountKey(attempt.account);
  const addr = addressKey(attempt.address);
  releaseInFlight(acct, attempt);
  releaseInFlight(addr, attempt);
  if (outcome === "wrong-password") {
    for (const rawKey of [acct, addr]) {
      const targetKey = trackedKeyFor(rawKey, attempt.at);
      const kept = recent(targetKey, attempt.at);
      failures.set(targetKey, [...kept, attempt.at]);
    }
    return;
  }
  if (outcome === "signed-in") {
    failures.delete(acct);
  }
}

/** The login route's answer to a throttled attempt. */
export function loginThrottleResponse(throttle: Extract<LoginThrottle, { allowed: false }>): {
  status: 429;
  error: string;
  retryAfterSeconds: number;
} {
  const minutes = Math.ceil(throttle.retryAfterSeconds / 60);
  const wait = minutes <= 1 ? "a minute" : `${minutes} minutes`;
  return {
    status: 429,
    error: throttle.scope === "account"
      ? `Too many wrong passwords for this account. Wait ${wait}, then try again.`
      : `Too many failed sign-ins from your network. Wait ${wait}, then try again.`,
    retryAfterSeconds: throttle.retryAfterSeconds,
  };
}
