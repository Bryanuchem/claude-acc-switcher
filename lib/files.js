// JSON files and locks.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/** An error whose message is meant for the user. */
export class UserError extends Error {}

/** Returns the parsed object, or null if the file does not exist. Throws if it is not a JSON object. */
export function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  let value;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    // Deliberately drops the parser's message: it can quote file contents, which may be a login.
    throw new UserError(`${path.basename(file)} is not valid JSON. Nothing was changed.`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new UserError(`${path.basename(file)} does not contain a JSON object. Nothing was changed.`);
  }
  return value;
}

/** Replaces a file in one step, so a crash or a concurrent reader never sees half of it. */
export async function writeJson(file, value) {
  let target = file;
  try {
    target = fs.realpathSync(file); // keep a symlinked file a symlink
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, target);
        return;
      } catch (err) {
        // Windows refuses the rename while another program has the file open.
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || attempt >= 10) throw err;
        await sleep(50 * (attempt + 1));
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * Takes a lock the way Claude Code does (the `proper-lockfile` convention): the lock is a
 * directory, and one whose modification time is older than `stale` was left by a dead process.
 */
async function acquire({ dir, stale }, timeout) {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs > stale) {
        fs.rmdirSync(dir);
        continue;
      }
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    if (Date.now() > deadline) {
      throw new UserError('Claude Code is busy updating its login. Nothing was changed; try again in a moment.');
    }
    await sleep(100);
  }
}

/** Runs `fn` while holding every lock, taken in order and released in reverse. */
export async function withLocks(locks, fn, { timeout = 15_000 } = {}) {
  const held = [];
  // Claude Code treats a lock as abandoned once its time stops moving, so keep it fresh.
  const heartbeat = setInterval(() => {
    const now = new Date();
    for (const dir of held) {
      try { fs.utimesSync(dir, now, now); } catch { /* released or taken over */ }
    }
  }, 3_000);
  try {
    for (const lock of locks) {
      await acquire(lock, timeout);
      held.push(lock.dir);
    }
    return await fn();
  } finally {
    clearInterval(heartbeat);
    for (const dir of held.reverse()) {
      try { fs.rmdirSync(dir); } catch { /* already gone */ }
    }
  }
}
