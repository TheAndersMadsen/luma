import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "bun:test";

const ROOT = path.resolve(import.meta.dir, "../../..");

function readNumericConstant(relativePath, pattern) {
  const source = fs.readFileSync(path.join(ROOT, relativePath), "utf8");
  const match = pattern.exec(source);
  assert.ok(match, `expected ${pattern} in ${relativePath}`);
  return Number(match[1].replaceAll("_", ""));
}

test("Spotify settings body ceiling matches across Center adapter, Pin bridge, and Pin runtime policy", () => {
  const adapterLimit = readNumericConstant(
    "center/adapters/spotify/src/adapter.mjs",
    /const MAX_SETTINGS_BODY_BYTES = ([0-9_]+);/u,
  );
  const bridgeLimit = readNumericConstant(
    "pin/bridge/src/main.rs",
    /const MAX_SPOTIFY_SETTINGS_BODY_BYTES: usize = ([0-9_]+);/u,
  );
  const policyLimit = readNumericConstant(
    "pin/runtime/core/src/remote_center/policy.rs",
    /pub const MAX_SPOTIFY_SETTINGS_BODY_BYTES: u64 = ([0-9_]+);/u,
  );

  assert.equal(adapterLimit, 1024);
  assert.equal(bridgeLimit, adapterLimit, "Pin bridge limit must match Spotify adapter");
  assert.equal(policyLimit, adapterLimit, "Pin runtime policy limit must match Spotify adapter");
});
