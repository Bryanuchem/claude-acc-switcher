// macOS Keychain access, through the same `security` program Claude Code uses.
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';

const NOT_FOUND = 44; // errSecItemNotFound, as reported by `security`
const STDIN_LIMIT = 4032; // `security -i` cuts longer lines short
const TIMEOUT = 10_000;

/** The Keychain account name Claude Code uses for its own entries. */
export function keychainUser(env = process.env) {
  let user;
  try {
    user = env.USER || os.userInfo().username;
  } catch { /* no user record */ }
  return user && /^[a-zA-Z0-9._-]+$/.test(user) ? user : 'claude-code-user';
}

function run(args, input) {
  return new Promise((resolve, reject) => {
    if (input === undefined) {
      execFile('security', args, { timeout: TIMEOUT, maxBuffer: 16 << 20 }, (err, stdout) => {
        if (err && typeof err.code !== 'number') reject(new Error('The macOS Keychain did not respond.'));
        else resolve({ code: err ? err.code : 0, stdout });
      });
      return;
    }
    const child = spawn('security', args, { stdio: ['pipe', 'ignore', 'ignore'], timeout: TIMEOUT });
    child.on('error', () => reject(new Error('The macOS Keychain did not respond.')));
    child.on('close', (code) => resolve({ code, stdout: '' }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// Errors here never include the command, because its arguments can hold a login.
const failure = (action, code) =>
  new Error(`Could not ${action} the macOS Keychain (code ${code}). Is it locked?`);

export async function readItem(service, account) {
  const { code, stdout } = await run(['find-generic-password', '-a', account, '-s', service, '-w']);
  if (code === NOT_FOUND) return null;
  if (code !== 0) throw failure('read', code);
  const text = stdout.trim();
  // `security` prints hex when the value holds non-ASCII characters. JSON never looks like hex.
  return /^([0-9a-f]{2})+$/i.test(text) ? Buffer.from(text, 'hex').toString('utf8') : text;
}

export async function writeItem(service, account, value) {
  const hex = Buffer.from(value, 'utf8').toString('hex');
  const command = `add-generic-password -U -a "${account}" -s "${service}" -X "${hex}"\n`;
  // Large values have to go through arguments. Claude Code does the same for the same reason.
  const { code } = command.length <= STDIN_LIMIT
    ? await run(['-i'], command)
    : await run(['add-generic-password', '-U', '-a', account, '-s', service, '-X', hex]);
  if (code !== 0) throw failure('write to', code);
}

export async function deleteItem(service, account) {
  const { code } = await run(['delete-generic-password', '-a', account, '-s', service]);
  if (code !== 0 && code !== NOT_FOUND) throw failure('delete from', code);
}
