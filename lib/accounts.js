// Saved accounts, and the commands that work on them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { UserError, readJson, writeJson, withLocks } from './files.js';
import { readItem, writeItem, deleteItem } from './keychain.js';
import { ClaudeCode, OVERRIDES } from './claude.js';

export class Accounts {
  constructor({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
    this.env = env;
    this.home = home;
    this.platform = platform;
    this.claude = new ClaudeCode({ env, home, platform });
    this.dir = env.CLAUDE_ACC_DIR || path.join(home, '.claude-acc');
    this.indexFile = path.join(this.dir, 'accounts.json');
    this.service = env.CLAUDE_ACC_DIR
      ? `claude-acc-${createHash('sha256').update(this.dir).digest('hex').slice(0, 8)}`
      : 'claude-acc';
  }

  // Names and profiles live in accounts.json. Logins live in the Keychain on macOS, and in a
  // private file elsewhere, which is also how Claude Code keeps its own.

  list() {
    return readJson(this.indexFile)?.accounts ?? [];
  }

  find(ref) {
    const accounts = this.list();
    const match = accounts.find((a) => sameName(a.name, ref))
      ?? (/^\d+$/.test(ref) ? accounts[Number(ref) - 1] : undefined);
    if (!match) {
      const names = accounts.map((a) => a.name).join(', ');
      throw new UserError(`No saved account called "${ref}".${names ? ` Saved: ${names}.` : ''}`);
    }
    return match;
  }

  #saveIndex(accounts) {
    return writeJson(this.indexFile, { version: 1, accounts });
  }

  #loginFile(id) {
    return path.join(this.dir, 'logins', `${id.replace(/[^a-z0-9_-]/gi, '_')}.json`);
  }

  async #readLogin(id) {
    if (this.platform !== 'darwin') return readJson(this.#loginFile(id));
    const text = await readItem(this.service, id);
    return text === null ? null : JSON.parse(text);
  }

  async #writeLogin(id, login) {
    if (this.platform === 'darwin') return writeItem(this.service, id, JSON.stringify(login));
    fs.mkdirSync(path.dirname(this.#loginFile(id)), { recursive: true, mode: 0o700 });
    return writeJson(this.#loginFile(id), login);
  }

  /** Saves or updates one account. `name` is only needed for a new account, or to rename one. */
  async #store({ id, login, profile }, name) {
    const accounts = this.list();
    let entry = accounts.find((a) => a.id === id);
    if (name && accounts.some((a) => a !== entry && sameName(a.name, name))) {
      throw new UserError(`"${name}" is already used by a different account. Choose another name.`);
    }
    if (!profile && !entry) {
      throw new UserError('The Claude Code login and its account details do not match. Start `claude` once, then try again.');
    }
    await this.#writeLogin(id, login);
    if (!entry) {
      entry = { id };
      accounts.push(entry);
    }
    entry.name = name ?? entry.name;
    entry.profile = profile ?? entry.profile;
    entry.plan = login.claudeAiOauth.subscriptionType ?? null;
    entry.loginEndsAt = login.claudeAiOauth.refreshTokenExpiresAt ?? null;
    await this.#saveIndex(accounts);
    return entry;
  }

  #lock(fn) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return withLocks([{ dir: path.join(this.dir, '.lock'), stale: 60_000 }], () => this.claude.lock(fn));
  }

  /**
   * Copies the active login back into its saved slot. Claude Code replaces its tokens as it runs,
   * so the saved copy goes out of date while an account is in use.
   */
  async #keepCurrent() {
    const current = await this.claude.current();
    // Without a refresh token the login is dead, and must not replace a saved one that may work.
    if (!current?.login.claudeAiOauth.refreshToken) return { current: null };
    const saved = this.list().some((a) => a.id === current.id);
    const entry = await this.#store(current, saved ? undefined : this.#freeName(current.profile?.emailAddress));
    return { current, autoSaved: saved ? null : entry };
  }

  #freeName(email) {
    let base = (email ?? '').split('@')[0].replace(/[^a-z0-9._-]/gi, '-').replace(/^[^a-z0-9]+/i, '').slice(0, 28);
    if (!base || /^\d+$/.test(base)) base = `account${base}`;
    const taken = this.list();
    let name = base;
    for (let n = 2; taken.some((a) => sameName(a.name, name)); n++) name = `${base}-${n}`;
    return name;
  }

  async activeId() {
    return (await this.claude.current())?.id ?? null;
  }

  /** Saves the account Claude Code is using now. Saving it again under a new name renames it. */
  async save(name) {
    checkName(name);
    return this.#lock(async () => {
      const current = await this.claude.current();
      if (!current?.login.claudeAiOauth.refreshToken) {
        throw new UserError(`Claude Code is signed out. Use \`claude-acc add ${name}\` to log in.`);
      }
      return this.#store(current, name);
    });
  }

  async use(ref) {
    return this.#lock(async () => {
      const target = this.find(ref);
      const { current, autoSaved } = await this.#keepCurrent();
      if (current?.id === target.id && current.profile) return { account: target, changed: false };
      const login = await this.#readLogin(target.id);
      const oauth = login?.claudeAiOauth;
      if (!oauth?.refreshToken || (oauth.refreshTokenExpiresAt && oauth.refreshTokenExpiresAt < Date.now())) {
        throw new UserError(`The saved login for "${target.name}" has ended. Run \`claude-acc add ${target.name}\` to log in again.`);
      }
      await this.claude.activate({ login, profile: target.profile });
      return { account: target, changed: true, autoSaved };
    });
  }

  /**
   * Logs in to another account. The login happens in a temporary Claude Code folder, so the
   * active account stays signed in.
   */
  async add(name, { email, login = browserLogin } = {}) {
    checkName(name);
    if (email && !/^[\w.+-]+@[\w.-]+$/.test(email)) throw new UserError(`"${email}" is not a valid email address.`);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = fs.mkdtempSync(path.join(this.dir, 'login-'));
    const env = { ...this.env, CLAUDE_CONFIG_DIR: tmp };
    for (const key of [...OVERRIDES, 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CLAUDECODE']) delete env[key];
    const sandbox = new ClaudeCode({ env, home: this.home, platform: this.platform });
    try {
      await login({ env, email, platform: this.platform });
      const fresh = await sandbox.current();
      if (!fresh?.login.claudeAiOauth.refreshToken || !fresh.profile) {
        throw new UserError('The login did not finish. Nothing was saved.');
      }
      return await this.#lock(async () => {
        const named = this.list().find((a) => sameName(a.name, name));
        if (named && named.id !== fresh.id) {
          throw new UserError(`"${named.name}" is ${named.profile.emailAddress}, but the browser logged in as a different account or organization (${fresh.profile.emailAddress}). Nothing was saved. Switch accounts on claude.ai first, or choose another name.`);
        }
        const duplicate = !named && this.list().some((a) => a.id === fresh.id);
        const active = await this.activeId();
        const account = await this.#store(fresh, duplicate ? undefined : name);
        // Otherwise the next switch would save the old login over this new one.
        if (active === fresh.id) await this.claude.activate(fresh);
        return { account, duplicate };
      });
    } finally {
      await sandbox.clearStore().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  /** Forgets a saved account. Does not sign it out, in Claude Code or anywhere else. */
  async remove(ref) {
    return this.#lock(async () => {
      const target = this.find(ref);
      if (this.platform === 'darwin') await deleteItem(this.service, target.id);
      else fs.rmSync(this.#loginFile(target.id), { force: true });
      await this.#saveIndex(this.list().filter((a) => a.id !== target.id));
      return target;
    });
  }
}

const sameName = (a, b) => a.toLowerCase() === String(b).toLowerCase();

function checkName(name) {
  if (!name || !/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(name)) {
    throw new UserError('Give the account a short name, such as "work" (letters, numbers, dots and dashes).');
  }
  if (/^\d+$/.test(name)) throw new UserError('A name cannot be only a number, because numbers pick accounts from the list.');
}

function browserLogin({ env, email, platform }) {
  const args = ['auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])];
  return new Promise((resolve, reject) => {
    // Ctrl-C reaches `claude` too. Stay alive long enough to clean up after it.
    const ignore = () => {};
    process.on('SIGINT', ignore);
    const done = (settle, value) => { process.off('SIGINT', ignore); settle(value); };
    // On Windows an npm install of Claude Code is a .cmd file, which only a shell can start.
    const child = platform === 'win32'
      ? spawn(['claude', ...args].join(' '), { env, stdio: 'inherit', shell: true })
      : spawn('claude', args, { env, stdio: 'inherit' });
    child.on('error', (err) => done(reject, err.code === 'ENOENT'
      ? new UserError('The `claude` command was not found. Install Claude Code first.') : err));
    child.on('close', (code) => (code === 0 ? done(resolve)
      : done(reject, new UserError('The login was cancelled or failed. Nothing was saved.'))));
  });
}
