#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buildPack, listConversations, readConversations, TEMPLATE, writeNew } from '../lib/context-bridge.js';

const HELP = `Portable context for your own ChatGPT and Codex accounts (no auth handling).
  context-bridge template --out project-context.md
  context-bridge list --export conversations.json
  context-bridge pack --note project-context.md --out handoff.md
  context-bridge pack --export conversations.json --conversation ID --out handoff.md
Repeat --note, --export, or --conversation to select more sources.
Review the output manually before providing it to another account.
`;

try {
  const { values: v, positionals: [command, ...more] } = parseArgs({
    allowPositionals: true,
    options: { help: { type: 'boolean', short: 'h' }, note: { type: 'string', multiple: true, default: [] },
      export: { type: 'string', multiple: true, default: [] }, conversation: { type: 'string', multiple: true, default: [] },
      out: { type: 'string' } }
  });
  if (!command || v.help || command === 'help') console.log(HELP);
  else if (more.length) throw new Error('Unexpected positional argument.');
  else if (command === 'list') {
    if (!v.export.length || v.out || v.note.length || v.conversation.length) throw new Error('List accepts explicit export files only.');
    for (const file of v.export) for (const entry of listConversations(readConversations(file))) {
      console.log(JSON.stringify(entry));
    }
  } else if (command === 'template') {
    if (!v.out || v.export.length || v.note.length || v.conversation.length) throw new Error('Template requires --out only.');
    writeNew(v.out, TEMPLATE);
    console.log('Created a new context template.');
  } else if (command === 'pack') {
    if (!v.out) throw new Error('Pack requires --out.');
    const pack = buildPack({ notes: v.note, exports: v.export, ids: v.conversation });
    writeNew(v.out, pack);
    console.log('Created a new context pack. Review it before sharing.');
  } else throw new Error('Unknown command.');
} catch (err) {
  // Avoid printing parser errors that may contain user input or private paths.
  console.error(err.code ? 'Error: operation failed; check file existence, permissions, and arguments.' : 'Error: ' + err.message);
  process.exitCode = 1;
}
