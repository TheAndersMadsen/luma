'use strict';

const child = require('node:child_process');
const path = require('node:path');

// Bounded parallel runner for independent Bun acceptance test files. Each file
// runs in its own fresh Bun process (avoiding oven-sh/bun#32251) under a hard
// whole-process timeout, with per-file buffered output flushed on completion so
// logs never interleave across workers.
const TIMEOUT_MS = 180_000;

function parseArguments(argv) {
  let concurrency = 1;
  const files = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--concurrency') {
      concurrency = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    files.push(arg);
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4) {
    throw new Error(`pool concurrency must be an integer from 1 through 4: ${concurrency}`);
  }
  return { concurrency, files };
}

function runOne(file) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const args = ['test', '--isolate', '--parallel=1', '--timeout=120000', file];
    const proc = child.spawn('bun', args, {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch {}
    }, TIMEOUT_MS);
    proc.stdout.on('data', (chunk) => chunks.push({ stream: 'stdout', chunk }));
    proc.stderr.on('data', (chunk) => chunks.push({ stream: 'stderr', chunk }));
    proc.on('error', (error) => {
      clearTimeout(timer);
      resolve({ file, ok: false, status: 1, error, chunks, elapsedMs: Number(process.hrtime.bigint() - started) / 1e6, timedOut });
    });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      const ok = !timedOut && signal === null && code === 0;
      resolve({
        file,
        ok,
        status: code ?? 1,
        signal,
        chunks,
        elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
        timedOut,
      });
    });
  });
}

function flushResult(result) {
  for (const { stream, chunk } of result.chunks) {
    (stream === 'stdout' ? process.stdout : process.stderr).write(chunk);
  }
  const seconds = (result.elapsedMs / 1000).toFixed(2);
  const label = `platform ${path.basename(result.file)}`;
  if (result.ok) {
    process.stdout.write(`[timing] ${label}: ${seconds}s\n`);
    return;
  }
  const detail = result.timedOut
    ? `timed out after ${TIMEOUT_MS}ms`
    : result.error
      ? result.error.message
      : result.signal
        ? `terminated by ${result.signal}`
        : `exited with status ${result.status}`;
  process.stderr.write(`[failed] ${label} (${seconds}s): ${detail}\n`);
}

async function main() {
  const { concurrency, files } = parseArguments(process.argv.slice(2));
  let cursor = 0;
  const failures = [];
  const workerCount = Math.min(concurrency, files.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < files.length) {
      const file = files[cursor];
      cursor += 1;
      const result = await runOne(file);
      flushResult(result);
      if (!result.ok) failures.push(result);
    }
  });
  await Promise.all(workers);
  if (failures.length > 0) {
    process.stderr.write(
      `[failed] ${failures.length} platform acceptance file(s) failed: ${failures.map((item) => path.basename(item.file)).join(', ')}\n`,
    );
    process.exit(1);
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
