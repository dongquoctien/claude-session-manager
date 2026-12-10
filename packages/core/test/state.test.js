import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { readState, writeState, updateState, toggleFavorite, favoriteSet, statePath } from '../src/state.js';

let cfg;
before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-state-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
});
after(() => {
  delete process.env.CLAUDE_CONFIG_DIR;
});

test('readState returns empty default when file is missing', () => {
  const s = readState();
  assert.deepEqual(s.favorites, []);
});

test('statePath honors CLAUDE_CONFIG_DIR', () => {
  assert.equal(statePath(), path.join(cfg, 'csm-state.json'));
});

test('writeState then readState round-trips', async () => {
  await writeState({ favorites: ['a', 'b'] });
  assert.deepEqual(readState().favorites, ['a', 'b']);
});

test('toggleFavorite adds then removes', async () => {
  await writeState({ favorites: [] });
  const on = await toggleFavorite('x');
  assert.equal(on, true);
  assert.ok(favoriteSet().has('x'));
  const off = await toggleFavorite('x');
  assert.equal(off, false);
  assert.ok(!favoriteSet().has('x'));
});

test('corrupt state file degrades to empty, never throws', () => {
  fs.writeFileSync(statePath(), 'not json {{{');
  assert.deepEqual(readState().favorites, []);
});

test('toggling a favorite keeps links, dismissed, taskHistory and unknown keys', async () => {
  fs.writeFileSync(statePath(), JSON.stringify({
    favorites: [],
    links: { s1: 'ELS-1', s2: null },
    dismissed: { s3: ['ELS-9'] },
    taskHistory: { 'ELS-1': { s1: { title: 't', cwd: null, firstAt: 1, lastAt: 2 } } },
    futureKey: { keep: true },
  }));
  await toggleFavorite('s1');
  const s = readState();
  assert.deepEqual(s.favorites, ['s1']);
  assert.deepEqual(s.links, { s1: 'ELS-1', s2: null });
  assert.deepEqual(s.dismissed, { s3: ['ELS-9'] });
  assert.equal(s.taskHistory['ELS-1'].s1.title, 't');
  assert.deepEqual(s.futureKey, { keep: true });
});

test('updateState runs changes one at a time (none lost)', async () => {
  await writeState({ favorites: [], links: {} });
  await Promise.all(Array.from({ length: 20 }, (_, i) => updateState((st) => { st.links[`s${i}`] = `ELS-${i + 1}`; })));
  assert.equal(Object.keys(readState().links).length, 20);
});
