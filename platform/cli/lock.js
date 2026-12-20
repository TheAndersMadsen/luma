'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Signal 0 answers whether a pid could still exist; only its error code matters.
function processIsLive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function lockHolder(file) {
  let contents;
  try {
    contents = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { pid: null, contents: null, missing: true };
    throw error;
  }
  const pid = /^(\d+):/u.exec(contents)?.[1];
  return { pid: pid === undefined ? null : Number(pid), contents, missing: false };
}

// Takes over `file` from its dead owner, whose exact lock contents were
// `stale`. Contenders serialize through `${file}.steal`, created exclusively,
// and the one holding it replaces the lock only if it still holds `stale`: two
// contenders that both saw the dead owner cannot both win, and neither can
// replace a lock a live process took in the meantime. Returns false to retry.
function stealStaleLock(file, stale, contents, contentionMessage) {
  const sentinel = `${file}.steal`;
  try {
    fs.writeFileSync(sentinel, contents, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stealer = lockHolder(sentinel);
    if (stealer.missing || (stealer.pid !== null && processIsLive(stealer.pid))) return false;
    throw new Error(`${contentionMessage}; if no matching operation is running, remove stale locks ${file} and ${sentinel}`);
  }
  try {
    if (lockHolder(file).contents !== stale) return false;
    const stolen = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
    try {
      fs.writeFileSync(stolen, contents, { mode: 0o600 });
      fs.renameSync(stolen, file);
    } finally {
      fs.rmSync(stolen, { force: true });
    }
    return true;
  } finally {
    fs.rmSync(sentinel, { force: true });
  }
}

/**
 * Acquires `file` exclusively with owner contents `${pid}:${token}` and returns
 * a `release()` callback that removes `file` only if this process still owns it.
 * A SIGKILL'd owner's lock is taken over by at most one contender.
 */
function acquireAtomicLock(file, contentionMessage) {
  const token = crypto.randomBytes(32).toString('hex');
  const contents = `${process.pid}:${token}`;
  for (;;) {
    let owned = false;
    try {
      fs.writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
      owned = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (owned) break;
    const holder = lockHolder(file);
    if (holder.missing) continue; // released between our claim and the read
    if (holder.pid !== null && processIsLive(holder.pid)) {
      throw new Error(`${contentionMessage}; the lock ${file} is held by live process ${holder.pid}`);
    }
    if (holder.pid === null) {
      throw new Error(`${contentionMessage}; if no matching operation is running, remove stale lock ${file}`);
    }
    if (stealStaleLock(file, holder.contents, contents, contentionMessage)) break;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    let current = null;
    try {
      current = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (current === contents) fs.unlinkSync(file);
  };
}

/**
 * Runs synchronous `action()` while holding `file`.
 */
function withAtomicLock(file, contentionMessage, action) {
  const release = acquireAtomicLock(file, contentionMessage);
  try {
    return action();
  } finally {
    release();
  }
}

module.exports = {
  acquireAtomicLock,
  lockHolder,
  processIsLive,
  stealStaleLock,
  withAtomicLock,
};
