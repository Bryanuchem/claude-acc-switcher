// Everything this tool knows about how Claude Code stores its login.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { UserError, readJson, writeJson, withLocks } from './files.js';
import { keychainUser, readItem, writeItem, deleteItem } from './keychain.js';

/** Environment variables that Claude Code prefers over the stored login. */
export const OVERRIDES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

export class ClaudeCode {
  constructor({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
    this.env = env;
    this.platform = platform;
    const custom = env.CLAUDE_CONFIG_DIR;
    this.dir = (custom || path.join(home, '.claude')).normalize('NFC');
    this.loginFile = path.join(this.dir, '.credentials.json');
    const legacy = path.join(this.dir, '.config.json');
    this.configFile = fs.existsSync(legacy) ? legacy : path.join(custom || home, '.claude.json');
    // A custom folder gets its own Keychain entry, named after a hash of its path.
    const suffix = custom ? `-${createHash('sha256').update(this.dir).digest('hex').slice(0, 8)}` : '';
    this.service = `Claude Code-credentials${suffix}`;
    this.user = keychainUser(env);
  }

  /** Holds the locks Claude Code takes to refresh a login, save a login, and save its config. */
  lock(fn) {
    fs.mkdirSync(this.dir, { recursive: true });
    return withLocks([
      { dir: path.join(this.dir, '.oauth_refresh.lock'), stale: 60_000 },
      { dir: `${fs.realpathSync(this.dir)}.lock`, stale: 60_000 },
      { dir: path.join(this.dir, '.storage-write.lock'), stale: 15_000 },
      { dir: `${this.configFile}.lock`, stale: 10_000 },
    ], fn);
  }

  /** The stored login document, and where it was found so it can be written back to the same place. */
  async readStore() {
    if (this.platform === 'darwin') {
      const text = await readItem(this.service, this.user);
      if (text !== null) {
        try {
          return { place: 'keychain', data: JSON.parse(text) };
        } catch {
          throw new UserError('The Claude Code login in the Keychain is unreadable. Nothing was changed.');
        }
      }
    }
    const data = readJson(this.loginFile);
    if (data) return { place: 'file', data };
    return { place: this.platform === 'darwin' ? 'keychain' : 'file', data: {} };
  }

  async writeStore({ place, data }) {
    if (place === 'file') return writeJson(this.loginFile, data);
    // Plain ASCII keeps `security` from printing the value back as hex.
    const text = JSON.stringify(data).replace(/[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    return writeItem(this.service, this.user, text);
  }

  async clearStore() {
    if (this.platform === 'darwin') await deleteItem(this.service, this.user);
    fs.rmSync(this.loginFile, { force: true });
  }

  /**
   * The account Claude Code is using now, or null when it is signed out. `profile` is null when
   * the details in the config file belong to a different account than the login does.
   */
  async current() {
    const { data } = await this.readStore();
    const oauth = data.claudeAiOauth;
    if (!oauth?.accessToken) return null;
    const profile = readJson(this.configFile)?.oauthAccount ?? {};
    const accountUuid = oauth.accountUuid ?? profile.accountUuid;
    const organizationUuid = oauth.organizationUuid ?? data.organizationUuid ?? profile.organizationUuid;
    if (!accountUuid) {
      throw new UserError('Claude Code is signed in, but its account details are missing. Start `claude` once, then try again.');
    }
    const matches = profile.accountUuid === accountUuid
      && (!profile.organizationUuid || !organizationUuid || profile.organizationUuid === organizationUuid);
    return {
      // One email can belong to a personal plan and a team, so the organization is part of the identity.
      id: `${accountUuid}_${organizationUuid ?? 'none'}`,
      login: { claudeAiOauth: oauth, organizationUuid: data.organizationUuid },
      profile: matches ? profile : null,
    };
  }

  /**
   * Makes `login` the active one. Call while holding the lock. Everything else is left alone:
   * MCP server logins share the same store, and settings and history are never touched.
   */
  async activate({ login, profile }) {
    const before = await this.readStore();
    const config = readJson(this.configFile) ?? {};

    const data = { ...before.data, ...login };
    if (login.organizationUuid === undefined) delete data.organizationUuid;
    const nextConfig = { ...config, oauthAccount: profile };
    delete nextConfig.cachedUsageUtilization; // the previous account's usage figures

    try {
      await this.writeStore({ place: before.place, data });
      const after = await this.readStore();
      if (after.data.claudeAiOauth?.accessToken !== login.claudeAiOauth.accessToken) {
        throw new Error('The new login did not save correctly.');
      }
      await writeJson(this.configFile, nextConfig);
    } catch (err) {
      try {
        await this.writeStore(before);
      } catch {
        throw new UserError(`${err.message} The previous login could not be restored either; run \`claude auth login\`.`);
      }
      throw new UserError(`${err.message} The previous account is still active.`);
    }
  }

  /** Names of settings that make Claude Code ignore the login this tool switches. */
  overrides() {
    let settings = null;
    try {
      settings = readJson(path.join(this.dir, 'settings.json'));
    } catch { /* Claude Code reports broken settings itself */ }
    const found = OVERRIDES.filter((name) => this.env[name] || settings?.env?.[name]);
    if (settings?.apiKeyHelper) found.push('apiKeyHelper');
    return found;
  }
}
