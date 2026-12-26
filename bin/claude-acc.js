#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { Accounts } from '../lib/accounts.js';
import { Desktop } from '../lib/desktop.js';
import { UserError } from '../lib/files.js';

const HELP = `Switch between your Claude Code accounts without logging in again.

  claude-acc                 choose an account from a list
  claude-acc use <name>      switch to an account (its number in the list works too)
                             (--desktop closes and reopens the desktop app without asking,
                             --no-desktop leaves it alone)
  claude-acc list            show saved accounts; * marks the active one
  claude-acc save <name>     save the account you are signed in to now
  claude-acc add <name>      log in to another account once and save it
                             (--email <address> fills in the login page)
  claude-acc remove <name>   forget a saved account

A switch applies to Claude Code in terminals, VS Code and Cursor, and on macOS to the Claude
desktop app too. The app asks you to sign in the first time you switch it to each account.`;

const accounts = new Accounts();
const desktop = new Desktop({ dir: accounts.dir });

// Node prints a notice about its built-in SQLite, which means nothing to someone switching accounts.
const { emitWarning } = process;
process.emitWarning = (warning, ...rest) => {
  if (!String(warning).includes('SQLite')) emitWarning.call(process, warning, ...rest);
};

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } catch (err) {
    if (err.name !== 'AbortError') throw err;
    return null; // Ctrl-C or Ctrl-D
  } finally {
    rl.close();
  }
}

function describe(a) {
  const plan = a.plan ? a.plan[0].toUpperCase() + a.plan.slice(1) : '';
  return [a.profile.emailAddress, plan, ['team', 'enterprise'].includes(a.plan) ? a.profile.organizationName : '']
    .filter(Boolean).join(' · ');
}

async function printList() {
  const saved = accounts.list();
  if (!saved.length) {
    console.log('No saved accounts yet. Save the one you are using with `claude-acc save <name>`.');
    return [];
  }
  const active = await accounts.activeId();
  const width = Math.max(...saved.map((a) => a.name.length));
  saved.forEach((a, i) => {
    let note = '';
    // The active account's saved date can be out of date, so only judge the others.
    if (a.loginEndsAt && a.id !== active) {
      const days = Math.floor((a.loginEndsAt - Date.now()) / 86_400_000);
      if (days < 0) note = `  (login ended: run \`claude-acc add ${a.name}\`)`;
      else if (days < 7) note = `  (login ends in ${days < 1 ? 'less than a day' : `${days} day${days === 1 ? '' : 's'}`})`;
    }
    console.log(`${a.id === active ? '*' : ' '} ${i + 1}  ${a.name.padEnd(width)}  ${describe(a)}${note}`);
  });
  if (active && !saved.some((a) => a.id === active)) {
    console.log('\nThe account in use now is not saved. Save it with `claude-acc save <name>`.');
  }
  return saved;
}

async function use(ref, options) {
  const { account, changed, autoSaved } = await accounts.use(ref);
  if (autoSaved) console.log(`Saved the account you were using as "${autoSaved.name}".`);
  console.log(changed
    ? `Switched to ${account.name} (${describe(account)}).\nNew sessions use it now. If an open session does not follow within a minute, restart it.`
    : `${account.name} is already active.`);
  const overrides = accounts.claude.overrides();
  if (overrides.length) {
    console.warn(`Warning: ${overrides.join(', ')} is set, so Claude Code may ignore the account you choose here.`);
  }
  await useDesktop(account, options);
}

async function useDesktop(account, choice) {
  if (choice === false || !desktop.installed()) return;
  const { accountUuid, organizationUuid } = account.profile;
  const sameLogin = () => {
    const { lastActiveOrgUuid } = desktop.account();
    if (organizationUuid && lastActiveOrgUuid && lastActiveOrgUuid !== organizationUuid) {
      console.log(`Desktop app: already signed in as ${account.profile.emailAddress}. Choose ${account.profile.organizationName ?? 'the organization'} from the account menu in the app.`);
    }
  };
  const wasOpen = await desktop.running();
  if (wasOpen) {
    if (desktop.account().lastKnownAccountUuid === accountUuid) return sameLogin();
    if (!choice) {
      if (!process.stdin.isTTY) {
        console.log(`Desktop app: not switched, because it is open. Run \`claude-acc use ${account.name} --desktop\` to close, switch and reopen it.`);
        return;
      }
      const answer = await ask('The Claude desktop app is open. Close, switch and reopen it? This stops anything it is doing. [y/N] ');
      if (!/^y(es)?$/i.test(answer ?? '')) {
        console.log('Desktop app: not switched.');
        return;
      }
    }
    await desktop.quit();
  }
  try {
    const result = await desktop.use(accountUuid);
    if (result === 'already') sameLogin();
    if (result === 'switched') console.log(`Desktop app: switched to ${account.name}.`);
    if (result === 'sign-in') {
      console.log(`Desktop app: sign in as ${account.profile.emailAddress} when it opens. After that, switching remembers it.`);
    }
  } finally {
    if (wasOpen) await desktop.open();
  }
}

async function choose() {
  const saved = await printList();
  if (!saved.length || !process.stdin.isTTY) return;
  const answer = await ask('\nSwitch to (number or name, Enter to cancel): ');
  if (answer) await use(answer);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    allowNegative: true,
    options: { help: { type: 'boolean', short: 'h' }, email: { type: 'string' }, desktop: { type: 'boolean' } },
  });
  const [command, name, ...extra] = positionals;
  if (values.help || command === 'help') return console.log(HELP);
  if (extra.length) throw new UserError('Too many arguments. See `claude-acc --help`.');
  if (values.email && command !== 'add') throw new UserError('--email only works with `add`.');
  if (values.desktop !== undefined && command !== 'use') throw new UserError('--desktop only works with `use`.');
  if (['use', 'remove'].includes(command) && !name) throw new UserError(`Which account? Try \`claude-acc ${command} <name>\`.`);

  switch (command) {
    case undefined: return choose();
    case 'list': await printList(); return;
    case 'use': return use(name, values.desktop);
    case 'save': {
      const account = await accounts.save(name);
      return console.log(`Saved ${describe(account)} as "${account.name}".`);
    }
    case 'add': {
      console.log('Your browser will open. Make sure it logs in to the account you want to add,\nwhich may not be the one claude.ai is signed in to now.\n');
      const { account, duplicate } = await accounts.add(name, { email: values.email });
      return console.log(duplicate
        ? `\nThat account is already saved as "${account.name}", so its login was updated instead.`
        : `\nSaved ${describe(account)} as "${account.name}". Switch to it with \`claude-acc use ${account.name}\`.`);
    }
    case 'remove': {
      const account = await accounts.remove(name);
      // Another saved organization of the same person still needs the desktop login.
      if (!accounts.list().some((a) => a.profile.accountUuid === account.profile.accountUuid)) desktop.forget(account.profile.accountUuid);
      return console.log(`Removed "${account.name}" from this tool. If it is the active account, Claude Code stays signed in to it.`);
    }
    default: throw new UserError(`Unknown command "${command}". See \`claude-acc --help\`.`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
