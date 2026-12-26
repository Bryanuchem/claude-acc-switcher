// Tests use a made-up desktop profile, never the real one.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Desktop } from '../lib/desktop.js';

// The app's real table layout.
const SCHEMA = `CREATE TABLE cookies(creation_utc INTEGER NOT NULL,host_key TEXT NOT NULL,top_frame_site_key TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,encrypted_value BLOB NOT NULL,path TEXT NOT NULL,expires_utc INTEGER NOT NULL,is_secure INTEGER NOT NULL,is_httponly INTEGER NOT NULL,last_access_utc INTEGER NOT NULL,has_expires INTEGER NOT NULL,is_persistent INTEGER NOT NULL,priority INTEGER NOT NULL,samesite INTEGER NOT NULL,source_scheme INTEGER NOT NULL,source_port INTEGER NOT NULL,last_update_utc INTEGER NOT NULL,source_type INTEGER NOT NULL,has_cross_site_ancestor INTEGER NOT NULL);
CREATE UNIQUE INDEX cookies_unique_index ON cookies(host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port)`;
const chromeTime = (ms) => (BigInt(ms) + 11_644_473_600_000n) * 1000n;
const DAY = 86_400_000;

describe('desktop app', () => {
  let root, desktop, open, quits;

  const sql = (fn) => { const db = new DatabaseSync(desktop.cookieFile); try { return fn(db); } finally { db.close(); } };
  const cookie = (name, text, { host = '.claude.ai', expires = Date.now() + 28 * DAY } = {}) => sql((db) => {
    db.prepare('INSERT OR REPLACE INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      chromeTime(Date.now()) + 7n, host, '', name, '', Buffer.from([0x76, 0x31, 0x30, 0, 255, ...Buffer.from(text)]), '/',
      chromeTime(expires), 1, 1, chromeTime(Date.now()), 1, 1, 1, 0, 2, 443, chromeTime(Date.now()), 0, 0);
  });
  const rows = () => sql((db) => {
    const q = db.prepare('SELECT * FROM cookies ORDER BY host_key, name');
    q.setReadBigInts(true);
    return q.all().map((r) => ({ ...r }));
  });
  const config = () => JSON.parse(fs.readFileSync(desktop.configFile, 'utf8'));
  function signIn(who, options) {
    for (const name of ['sessionKey', 'sessionKeyV3', 'lastActiveOrg']) cookie(name, `${name}-${who}`, options);
    fs.writeFileSync(desktop.configFile, JSON.stringify({ ...config(), 'oauth:tokenCacheV2': `cache-${who}`, lastKnownAccountUuid: who, lastActiveOrgUuid: `org-${who}` }));
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acc-desktop-'));
    const data = path.join(root, 'data');
    fs.mkdirSync(data);
    open = false;
    quits = true;
    const app = { running: async () => open, quit: async () => { if (quits) open = false; }, open: async () => { open = true; } };
    desktop = new Desktop({ dir: path.join(root, 'acc'), env: { CLAUDE_USER_DATA_DIR: data }, platform: 'darwin', app });
    sql.call(null, (db) => db.exec(SCHEMA));
    fs.writeFileSync(desktop.configFile, JSON.stringify({ locale: 'en', windowControlsZoomFactor: 1 }));
    cookie('anthropic-device-id', 'device');
    cookie('sessionKey', 'other-site', { host: '.example.com' });
    signIn('ann');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('asks for a sign-in the first time, then restores each login exactly', async () => {
    const annRows = rows();
    const annConfig = config();

    assert.equal(await desktop.use('bob'), 'sign-in');
    assert.deepEqual(rows().map((r) => `${r.host_key} ${r.name}`), ['.claude.ai anthropic-device-id', '.example.com sessionKey']);
    assert.deepEqual(config(), { locale: 'en', windowControlsZoomFactor: 1 });

    signIn('bob');
    const bobRows = rows();
    assert.equal(await desktop.use('ann'), 'switched');
    assert.deepEqual(rows(), annRows);
    assert.deepEqual(config(), annConfig);

    assert.equal(await desktop.use('bob'), 'switched');
    assert.deepEqual(rows(), bobRows);
    assert.equal(await desktop.use('bob'), 'already');
  });

  test('asks for a sign-in when the saved login has expired', async () => {
    signIn('ann', { expires: Date.now() - DAY });
    await desktop.use('bob');
    signIn('bob');
    assert.equal(await desktop.use('ann'), 'sign-in');
  });

  test('changes nothing while the app is open', async () => {
    open = true;
    const before = rows();
    await assert.rejects(desktop.use('bob'), /Quit the Claude desktop app/);
    assert.deepEqual(rows(), before);
  });

  test('gives up if the app will not close', async () => {
    open = true;
    quits = false;
    await assert.rejects(desktop.quit({ timeout: 100 }), /did not close/);
  });

  test('will not discard a login it cannot identify', async () => {
    const { lastKnownAccountUuid, ...rest } = config();
    fs.writeFileSync(desktop.configFile, JSON.stringify(rest));
    const before = rows();
    await assert.rejects(desktop.use('bob'), /Could not tell which account/);
    assert.deepEqual(rows(), before);
  });

  test('puts everything back if the config cannot be saved', async () => {
    const before = [rows(), config()];
    const real = fs.renameSync;
    let failed = false;
    fs.renameSync = (from, to) => {
      if (path.basename(to) === 'config.json' && !failed) { failed = true; throw new Error('disk full'); }
      return real(from, to);
    };
    try {
      await assert.rejects(desktop.use('bob'), /not switched: disk full/);
    } finally {
      fs.renameSync = real;
    }
    assert.deepEqual([rows(), config()], before);
  });

  test('keeps saved logins private', async () => {
    await desktop.use('bob');
    const file = path.join(desktop.saved, 'ann.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  });
});
