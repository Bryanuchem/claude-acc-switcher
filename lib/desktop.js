// The Claude desktop app's own login, which is separate from Claude Code's.
//
// The app is signed in through claude.ai cookies, plus a few account keys in its config file. Both
// are encrypted for this computer, so they are saved and put back as they are, never decrypted.
// The app must be closed while they change: it holds them in memory and writes them back on exit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { UserError, readJson, writeJson, withLocks } from './files.js';

const HOSTS = ['.claude.ai', 'claude.ai'];
const COOKIES = ['sessionKey', 'sessionKeyLC', 'sessionKeyV3', 'sessionKeyV3LC', 'lastActiveOrg', 'routingHint'];
const SESSION = ['sessionKey', 'sessionKeyV3'];
const CONFIG = ['oauth:tokenCache', 'oauth:tokenCacheV2', 'oauth:staleSessionLatch', 'lastKnownAccountUuid', 'lastActiveOrgUuid'];
const MATCH = `host_key IN (${HOSTS.map(() => '?')}) AND name IN (${COOKIES.map(() => '?')})`;

const run = (file, args) => new Promise((resolve) => {
  execFile(file, args, { timeout: 40_000 }, (err, stdout) => resolve({ ok: !err, stdout: String(stdout) }));
});

/** Starts, stops and finds the real app. Tests use a stand-in. */
const macApp = {
  running: async () => (await run('pgrep', ['-x', 'Claude'])).ok,
  // A normal quit, so the app can save its state or warn about work in progress.
  quit: () => run('osascript', ['-e', 'tell application id "com.anthropic.claudefordesktop" to quit']),
  open: () => run('open', ['-b', 'com.anthropic.claudefordesktop']),
};

export class Desktop {
  constructor({ dir, env = process.env, home = os.homedir(), platform = process.platform, app = macApp } = {}) {
    this.saved = path.join(dir, 'desktop');
    this.lockDir = path.join(dir, '.desktop.lock');
    this.supported = platform === 'darwin';
    this.app = app;
    const data = env.CLAUDE_USER_DATA_DIR || path.join(home, 'Library', 'Application Support', 'Claude');
    this.configFile = path.join(data, 'config.json');
    this.cookieFile = path.join(data, 'Cookies');
  }

  installed() {
    return this.supported && fs.existsSync(this.cookieFile) && fs.existsSync(this.configFile);
  }

  /** The account and organization the app last reported. Safe to read while the app is open. */
  account() {
    const { lastKnownAccountUuid, lastActiveOrgUuid } = readJson(this.configFile) ?? {};
    return { lastKnownAccountUuid, lastActiveOrgUuid };
  }

  running() {
    return this.app.running();
  }

  async quit({ timeout = 30_000 } = {}) {
    await this.app.quit();
    for (const deadline = Date.now() + timeout; await this.app.running();) {
      if (Date.now() > deadline) {
        throw new UserError('The Claude desktop app did not close, so it was not switched. Quit it yourself, then run the same command again.');
      }
      await sleep(250);
    }
  }

  open() {
    return this.app.open();
  }

  async #cookies(fn) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(this.cookieFile);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  async #read() {
    const cookies = await this.#cookies((db) => {
      const query = db.prepare(`SELECT * FROM cookies WHERE ${MATCH}`);
      query.setReadBigInts(true); // cookie dates are too large for ordinary numbers
      return query.all(...HOSTS, ...COOKIES);
    });
    const config = readJson(this.configFile) ?? {};
    return { cookies, config: Object.fromEntries(CONFIG.filter((k) => k in config).map((k) => [k, config[k]])) };
  }

  async #apply({ cookies, config }) {
    const next = readJson(this.configFile) ?? {};
    for (const key of CONFIG) delete next[key];
    Object.assign(next, config);
    await this.#cookies((db) => {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`DELETE FROM cookies WHERE ${MATCH}`).run(...HOSTS, ...COOKIES);
        for (const row of cookies) {
          const columns = Object.keys(row);
          db.prepare(`INSERT INTO cookies (${columns.map((c) => `"${c}"`)}) VALUES (${columns.map(() => '?')})`)
            .run(...Object.values(row));
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    });
    await writeJson(this.configFile, next);
  }

  #file(accountUuid) {
    return path.join(this.saved, `${accountUuid.replace(/[^a-z0-9-]/gi, '_')}.json`);
  }

  #load(accountUuid) {
    const saved = readJson(this.#file(accountUuid));
    if (!saved) return null;
    const cookies = saved.cookies.map(unpack);
    // Chromium counts microseconds from the year 1601.
    const now = (BigInt(Date.now()) + 11_644_473_600_000n) * 1000n;
    const usable = cookies.some((c) => SESSION.includes(c.name) && (!c.has_expires || c.expires_utc > now));
    return usable ? { cookies, config: saved.config } : null;
  }

  /**
   * Switches the closed app to an account. Returns 'already', 'switched', or 'sign-in' when the
   * app has no saved login for that account yet and will ask for one when it opens.
   */
  async use(accountUuid) {
    fs.mkdirSync(this.saved, { recursive: true, mode: 0o700 });
    return withLocks([{ dir: this.lockDir, stale: 60_000 }], async () => {
      if (await this.app.running()) throw new UserError('Quit the Claude desktop app first.');
      const before = await this.#read();
      const signedIn = before.cookies.some((c) => SESSION.includes(c.name));
      const current = before.config.lastKnownAccountUuid;
      if (signedIn) {
        if (!current) {
          throw new UserError('Could not tell which account the Claude desktop app is using, so it was not switched. Open the app once, then try again.');
        }
        if (current === accountUuid) return 'already';
        await writeJson(this.#file(current), { version: 1, cookies: before.cookies.map(pack), config: before.config });
      }
      const target = this.#load(accountUuid);
      try {
        // Removing the cookies signs the app out here only. The saved login stays valid.
        await this.#apply(target ?? { cookies: [], config: {} });
      } catch (err) {
        await this.#apply(before).catch(() => {});
        throw new UserError(`The Claude desktop app was not switched: ${err.message}`);
      }
      return target ? 'switched' : 'sign-in';
    });
  }

  forget(accountUuid) {
    fs.rmSync(this.#file(accountUuid), { force: true });
  }
}

// JSON has no form for large integers or binary data.
const pack = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k,
  typeof v === 'bigint' ? { int: String(v) } : v instanceof Uint8Array ? { hex: Buffer.from(v).toString('hex') } : v]));
const unpack = (row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k,
  v?.int !== undefined ? BigInt(v.int) : v?.hex !== undefined ? Buffer.from(v.hex, 'hex') : v]));
