import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("../", import.meta.url));
const srcDir = path.join(rootDir, "src");

async function walk(dir, predicate) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await walk(full, predicate)));
    } else if (predicate(full)) {
      files.push(full);
    }
  }
  return files;
}

const read = (rel) => readFile(path.join(rootDir, rel), "utf8");

test("Memories frontpage has no New note chrome and uses middot separators", async () => {
  const [dashboard, css] = await Promise.all([
    read("src/components/DashboardView.tsx"),
    read("src/components/memories.module.css"),
  ]);

  assert.doesNotMatch(dashboard, /\/notes\/new|New note|PlusIcon/);
  assert.doesNotMatch(dashboard, /\s•\s/);
  assert.doesNotMatch(css, /\.quickAction\b/);
  assert.doesNotMatch(css, /\.controlsBar\b/);
});

test("Center stylesheets use canonical design tokens with no pill or fractional-font drift", async () => {
  const cssFiles = await walk(srcDir, (file) => file.endsWith(".css"));
  const globals = await read("src/app/globals.css");

  for (const token of [
    "--luma-radius-pill:",
    "--luma-title-page:",
    "--luma-title-section:",
    "--luma-panel-pad-x:",
    "--luma-row-pad-y:",
  ]) {
    assert.match(globals, new RegExp(token), `globals.css must define ${token}`);
  }

  for (const file of cssFiles) {
    const rel = path.relative(rootDir, file);
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(
      text,
      /border-radius:\s*100px\b/,
      `${rel} should use var(--luma-radius-pill) instead of 100px`,
    );
    assert.doesNotMatch(
      text,
      /font-size:\s*\d+\.\d+px\b/,
      `${rel} should avoid fractional pixel font sizes`,
    );
  }
});

test("Stylesheets reset default heading/paragraph margins and avoid duplicate .deviceCode rules", async () => {
  const [views, services, install, captureDetail] = await Promise.all([
    read("src/components/views.module.css"),
    read("src/app/settings/account/services/services.module.css"),
    read("src/app/settings/pin/install/install.module.css"),
    read("src/components/captureDetail.module.css"),
  ]);

  assert.match(views, /\.overviewStatValue\s*\{[^}]*margin:\s*0\b/s);
  assert.match(views, /\.noteTitle\s*\{[^}]*margin:\s*0\b/s);
  assert.match(views, /\.noteText\s*\{[^}]*margin:\s*0\b/s);
  assert.match(services, /\.providerNote\s*\{[^}]*margin:\s*0\b/s);
  assert.match(install, /\.copy\s*\{[^}]*margin:\s*0\b/s);
  assert.match(install, /\.dialogCopy\s*\{[^}]*margin:\s*0\b/s);
  assert.match(install, /\.requirementCopy\s*\{[^}]*margin:\s*0\b/s);
  assert.match(captureDetail, /\.infoNote\s*\{[^}]*margin:\s*0\b/s);

  const topLevelDeviceCodeMatches = services.match(/^\.deviceCode\s*\{/gm) ?? [];
  assert.equal(
    topLevelDeviceCodeMatches.length,
    1,
    "services.module.css must declare top-level .deviceCode only once",
  );
});

test("Page and Settings headings and circular link triggers stay consistent", async () => {
  const [pageCss, settingsCss, wifiCss, pairingsCss, terminalCss, notesView, settingsFrame] =
    await Promise.all([
      read("src/components/page.module.css"),
      read("src/app/settings/settings.module.css"),
      read("src/app/wifi/wifi.module.css"),
      read("src/app/admin/pairings/pairings.module.css"),
      read("src/app/admin/pin/terminal/terminal.module.css"),
      read("src/app/notes/NotesView.tsx"),
      read("src/app/settings/SettingsFrame.tsx"),
    ]);

  assert.match(pageCss, /var\(--luma-title-page\)/);
  assert.match(settingsCss, /var\(--luma-title-page\)/);
  assert.match(settingsCss, /var\(--luma-title-section\)/);
  assert.match(wifiCss, /var\(--luma-title-section\)/);
  assert.match(pairingsCss, /var\(--luma-title-page\)/);
  assert.match(terminalCss, /var\(--luma-title-page\)/);

  // Circular links apply the circular class directly to <Link> so :focus-visible is round.
  assert.doesNotMatch(notesView, /<span className=\{[^}]*circularButton/);
  assert.doesNotMatch(settingsFrame, /<span className=\{[^}]*circularButton/);
});
