import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const APP_DIR = fileURLToPath(new URL("../src/app", import.meta.url));
const { isProtectedPageRequest } = await import("../src/middleware.ts");
const { isOperatorPath } = await import("../src/server/auth.ts");

/**
 * Every App Router page that is intentionally reachable without a signed-in
 * wearer session. Every other `src/app/.../page.tsx` MUST be matched by
 * `isProtectedPageRequest` or `isOperatorPath` so new pages (like `/health`)
 * can never silently fall into public cache headers and skip authentication.
 */
const EXPLICIT_PUBLIC_ROUTES = new Set([
  "/",
  "/login",
  "/wifi",
  "/humane.center/share/capture/[uuid]",
]);

async function listPageRoutes(dir, prefix = "") {
  const entries = await readdir(dir, { withFileTypes: true });
  const routes = [];
  for (const entry of entries) {
    // Skip private folders (`_foo`) and Next.js parallel-route slots (`@slot`).
    if (entry.name.startsWith("_") || entry.name.startsWith("@")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "api") continue;
      // Route groups `(foo)` do not add a URL segment.
      const segment = entry.name.startsWith("(") && entry.name.endsWith(")")
        ? prefix
        : `${prefix}/${entry.name}`;
      routes.push(...(await listPageRoutes(full, segment)));
    } else if (entry.name === "page.tsx") {
      routes.push(prefix || "/");
    }
  }
  return routes;
}

function samplePath(route) {
  return route.replace(/\[\.\.\.[^\]]+\]/gu, "sample").replace(/\[[^\]]+\]/gu, "sample");
}

test("every App Router page.tsx is classified as protected, operator, or explicitly public", async () => {
  const routes = (await listPageRoutes(APP_DIR)).sort();
  assert.ok(routes.length > 10, "expected to discover App Router pages");

  const unclassified = [];
  for (const route of routes) {
    if (EXPLICIT_PUBLIC_ROUTES.has(route)) continue;
    const pathname = samplePath(route);
    if (!isProtectedPageRequest(pathname) && !isOperatorPath(pathname)) {
      unclassified.push(`${route} (sample: ${pathname})`);
    }
  }
  assert.deepEqual(
    unclassified,
    [],
    `Unclassified pages fall through middleware into public cache headers: ${unclassified.join(", ")}`,
  );
});
