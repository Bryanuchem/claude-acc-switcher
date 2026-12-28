import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildPack, transcript, writeNew, listConversations, readConversations } from '../lib/context-bridge.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exp = path.join(dir, 'conversations.json');
  const note = path.join(dir, 'note.md');
  const message = (role, text, metadata = {}) => ({ author: { role }, content: { content_type: 'text', parts: [text] }, metadata });
  const chosen = { id: 'alpha', title: 'Selected', current_node: 'a', mapping: {
    root: { parent: null, message: message('system', 'private-system') },
    u: { parent: 'root', message: message('user', 'Build a website') },
    hidden: { parent: 'u', message: message('assistant', 'hidden-content', { is_visually_hidden_from_conversation: true }) },
    a: { parent: 'hidden', message: message('assistant', 'Ready for review') },
    other: { parent: 'u', message: message('assistant', 'discarded branch') }
  }};
  const excluded = { id: 'beta', title: 'Other', current_node: 'x', mapping: { x: { parent: null, message: message('user', 'unselected content') } } };
  fs.writeFileSync(exp, JSON.stringify([chosen, excluded]));
  fs.writeFileSync(note, 'Decision: use Next.js.');
  return { dir, exp, note, chosen };
}
test('lists only titles and IDs', t => {
  const { exp } = fixture(t);
  assert.deepEqual(listConversations(readConversations(exp)), [{id:'alpha',title:'Selected'},{id:'beta',title:'Other'}]);
});
test('packs only selected visible active branch text and notes', t => {
  const { exp, note } = fixture(t);
  const pack = buildPack({ notes:[note], exports:[exp], ids:['alpha'] });
  for (const phrase of ['Build a website','Ready for review','Decision: use Next.js.']) assert.ok(pack.includes(phrase));
  for (const phrase of ['private-system','discarded branch','hidden-content','unselected content']) assert.ok(!pack.includes(phrase));
});
test('fails on missing ID or unselected exports', t => {
  const { exp } = fixture(t);
  assert.throws(() => buildPack({exports:[exp],ids:['missing']}));
  assert.throws(() => buildPack({exports:[exp]}));
});
test('detects malformed/cyclic branch', t => {
  const { chosen } = fixture(t);
  chosen.mapping.root.parent = 'a';
  assert.throws(() => transcript(chosen));
});
test('never overwrites an existing output, rejects unexpected file type', t => {
  const { dir, note } = fixture(t);
  assert.throws(() => writeNew(note,'overwritten'));
  assert.equal(fs.readFileSync(note,'utf8'), 'Decision: use Next.js.');
  assert.throws(() => writeNew(path.join(dir,'data.json'),'x'));
  const out = path.join(dir,'out.md');
  writeNew(out,'hello');
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
});
test('CLI end-to-end using explicit selected files only', t => {
  const { dir, exp, note } = fixture(t);
  const out = path.join(dir,'handoff.md');
  const r = spawnSync(process.execPath, ['bin/context-bridge.js','pack','--export',exp,'--conversation','alpha','--note',note,'--out',out], {encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  assert.match(fs.readFileSync(out,'utf8'), /Ready for review/);
  assert.doesNotMatch(r.stdout, /Ready for review/);
});
