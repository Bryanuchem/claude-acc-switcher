// Tests use made-up logins in temporary folders, never the real one.
// On macOS every case also runs against the real Keychain, under throwaway entry names.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Accounts } from '../lib/accounts.js';
import { ClaudeCode } from '../lib/claude.js';
import { withLocks } from '../lib/files.js';

const DAY = 86_400_000;

function person(key, { org = `org-${key}`, plan = 'pro', version = 1, endsAt = Date.now() + 30 * DAY } = {}) {
  return {
    store: {
      claudeAiOauth: {
        accessToken: `access-${key}-${version}`,
        refreshToken: `refresh-${key}-${version}`,
        expiresAt: Date.now() + DAY,
        refreshTokenExpiresAt: endsAt,
        scopes: ['user:inference', 'user:profile'],
        subscriptionType: plan,
        accountUuid: `acct-${key}`,
        organizationUuid: org,
      },
      organizationUuid: org,
    },
    profile: { accountUuid: `acct-${key}`, organizationUuid: org, emailAddress: `${key}@example.com`, organizationName: `Org ${key}` },
  };
}

const platforms = process.platform === 'darwin' ? ['darwin', 'linux'] : [process.platform];

for (const platform of platforms) {
  describe(`store: ${platform === 'darwin' ? 'Keychain' : 'file'}`, () => {
    let root, accounts, claude;

    // Big enough to need the large-value path, with non-ASCII text, like a real store.
    const mcpOAuth = { 'server|1': { token: 'x'.repeat(6000), label: 'Zoë 日本' } };

    async function signIn({ store, profile }) {
      const { place, data } = await claude.readStore();
      await claude.writeStore({ place, data: { ...data, ...store } });
      const config = JSON.parse(fs.readFileSync(claude.configFile, 'utf8'));
      fs.writeFileSync(claude.configFile, JSON.stringify({ ...config, oauthAccount: profile }));
    }
    const live = async () => (await claude.readStore()).data;
    const config = () => JSON.parse(fs.readFileSync(claude.configFile, 'utf8'));
    const loginAs = (who) => async ({ env }) => {
      const other = new ClaudeCode({ env, platform });
      await other.writeStore({ place: platform === 'darwin' ? 'keychain' : 'file', data: who.store });
      fs.writeFileSync(other.configFile, JSON.stringify({ oauthAccount: who.profile }));
    };

    beforeEach(async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acc-test-'));
      const env = { USER: process.env.USER, CLAUDE_CONFIG_DIR: path.join(root, 'claude'), CLAUDE_ACC_DIR: path.join(root, 'acc') };
      fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
      accounts = new Accounts({ env, home: root, platform });
      claude = accounts.claude;
      fs.writeFileSync(claude.configFile, JSON.stringify({ projects: { keep: 1 }, cachedUsageUtilization: { old: 1 } }));
      await claude.writeStore({ place: platform === 'darwin' ? 'keychain' : 'file', data: { mcpOAuth } });
      await signIn(person('ann'));
    });

    afterEach(async () => {
      for (const a of accounts.list()) await accounts.remove(a.name);
      await claude.clearStore();
      fs.rmSync(root, { recursive: true, force: true });
    });

    test('switches the login and leaves everything else alone', async () => {
      await accounts.save('work');
      await accounts.add('home', { login: loginAs(person('bob')) });
      assert.equal((await live()).claudeAiOauth.accessToken, 'access-ann-1', 'adding must not switch');

      const result = await accounts.use('home');
      assert.equal(result.changed, true);
      const now = await live();
      assert.equal(now.claudeAiOauth.accessToken, 'access-bob-1');
      assert.equal(now.organizationUuid, 'org-bob');
      assert.deepEqual(now.mcpOAuth, mcpOAuth);
      assert.equal(config().oauthAccount.emailAddress, 'bob@example.com');
      assert.deepEqual(config().projects, { keep: 1 });
      assert.equal(config().cachedUsageUtilization, undefined);

      await accounts.use('1');
      assert.equal((await live()).claudeAiOauth.accessToken, 'access-ann-1');
      assert.equal((await accounts.use('WORK')).changed, false);
    });

    test('keeps tokens that Claude Code refreshed while the account was active', async () => {
      await accounts.save('work');
      await accounts.add('home', { login: loginAs(person('bob')) });
      await signIn(person('ann', { version: 2 }));
      await accounts.use('home');
      await accounts.use('work');
      assert.equal((await live()).claudeAiOauth.refreshToken, 'refresh-ann-2');
    });

    test('never loses an unsaved login', async () => {
      await accounts.add('home', { login: loginAs(person('bob')) });
      const { autoSaved } = await accounts.use('home');
      assert.equal(autoSaved.name, 'ann');
      await accounts.use('ann');
      assert.equal((await live()).claudeAiOauth.accessToken, 'access-ann-1');
    });

    test('treats one email in two organizations as two accounts', async () => {
      await accounts.save('personal');
      await accounts.add('team', { login: loginAs(person('ann', { org: 'org-team', plan: 'team', version: 9 })) });
      assert.equal(accounts.list().length, 2);
      await accounts.use('team');
      assert.equal((await live()).organizationUuid, 'org-team');
    });

    test('refuses an ended login and stays on the current account', async () => {
      await accounts.save('work');
      await accounts.add('old', { login: loginAs(person('bob', { endsAt: Date.now() - DAY })) });
      await assert.rejects(accounts.use('old'), /has ended/);
      assert.equal((await live()).claudeAiOauth.accessToken, 'access-ann-1');
    });

    test('a signed-out login does not replace a good saved one', async () => {
      await accounts.save('work');
      const dead = person('ann');
      dead.store.claudeAiOauth.refreshToken = '';
      await signIn(dead);
      assert.equal((await accounts.use('work')).changed, true);
      assert.equal((await live()).claudeAiOauth.refreshToken, 'refresh-ann-1');
    });

    test('logging in again to the active account updates it in place', async () => {
      await accounts.save('work');
      await accounts.add('work', { login: loginAs(person('ann', { version: 5 })) });
      assert.equal((await live()).claudeAiOauth.accessToken, 'access-ann-5');
      assert.deepEqual((await live()).mcpOAuth, mcpOAuth);
    });

    test('refuses to overwrite a saved account with a different one', async () => {
      await accounts.save('work');
      await assert.rejects(accounts.add('work', { login: loginAs(person('bob')) }), /different account/);
      assert.equal(accounts.list().length, 1);
    });

    test('a failed login leaves nothing behind', async () => {
      await assert.rejects(accounts.add('home', { login: async () => { throw new Error('cancelled'); } }), /cancelled/);
      assert.deepEqual(fs.readdirSync(accounts.dir), []);
    });

    test('puts the old login back if the config cannot be saved', async () => {
      await accounts.save('work');
      await accounts.add('home', { login: loginAs(person('bob')) });
      const before = await live();
      const real = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (path.basename(to) === '.claude.json') throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        return real(from, to);
      };
      try {
        await assert.rejects(accounts.use('home'), /previous account is still active/);
      } finally {
        fs.renameSync = real;
      }
      assert.deepEqual(await live(), before);
      assert.equal(config().oauthAccount.emailAddress, 'ann@example.com');
    });

    test('changes nothing when the config file is damaged', async () => {
      await accounts.save('work');
      await accounts.add('home', { login: loginAs(person('bob')) });
      fs.writeFileSync(claude.configFile, '{"secret": broken');
      await assert.rejects(accounts.use('home'), (err) => /not valid JSON/.test(err.message) && !/secret/.test(err.message));
      assert.equal((await live()).claudeAiOauth.accessToken, 'access-ann-1');
    });

    test('keeps logins out of the readable index, and files private', async () => {
      await accounts.save('work');
      assert.doesNotMatch(fs.readFileSync(accounts.indexFile, 'utf8'), /access-|refresh-/);
      if (process.platform !== 'win32') {
        for (const name of fs.readdirSync(accounts.dir, { recursive: true })) {
          assert.equal(fs.statSync(path.join(accounts.dir, name)).mode & 0o077, 0, name);
        }
      }
    });

    test('rejects bad names', async () => {
      for (const name of ['', '3', '../x', 'a b', '-x']) await assert.rejects(accounts.save(name));
    });
  });
}

describe('locks', () => {
  let dir;
  beforeEach(() => { dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acc-lock-')), 'x.lock'); });
  afterEach(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true }));

  test('waits for a live lock, then gives up without running', async () => {
    fs.mkdirSync(dir);
    let ran = false;
    await assert.rejects(withLocks([{ dir, stale: 60_000 }], () => { ran = true; }, { timeout: 200 }), /busy/);
    assert.equal(ran, false);
    assert.ok(fs.existsSync(dir), "must not remove someone else's lock");
  });

  test('takes over an abandoned lock and releases it', async () => {
    fs.mkdirSync(dir);
    fs.utimesSync(dir, new Date(0), new Date(0));
    assert.equal(await withLocks([{ dir, stale: 1000 }], () => 'ran'), 'ran');
    assert.equal(fs.existsSync(dir), false);
  });
});
