import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePlan, planPreviewLines, planStates, planSuggestions, planFilePath, readPlanFile, localDate, doneInMarks, capDoneIn, DONE_IN_MAX } from '../src/plan.js';
import { normalizeSettings } from '../src/settings.js';

const KEYS = ['ABC', 'XY'];

const POST = `Plan – Sam – 2026-03-02

1. ABC-10 (Medium, due 8 Mar) Fix the login redirect when the session expired: 90%. Today: QA re-runs TC01 on STG (ABC-77).

2. ABC-11 (High, no due date) Monthly report: 85%. Today: answer the open questions.

3. XY-5 (Medium) Bugs from the review (from Kim): 65%. Today: the XY-7 fix goes to STG.
- XY-6 (Medium, due 15 Mar) Reject a vendor-only token: 60%. Today: Kim re-checks.
- XY-7 Open the detail on a double-click: 70%. Today: STG then a re-check.

4. ABC-12 Remove stale cache entries – 40%

Off my list:
- ABC-9 – done after yesterday's report.
- XY-1 – handed over.`;

test('parsePlan: numbered items, sub-tickets, summary / % / Today text', () => {
  const p = parsePlan(POST, KEYS);
  assert.deepEqual(p.items.map((i) => [i.n, i.key, i.parent]), [
    [1, 'ABC-10', null], [2, 'ABC-11', null], [3, 'XY-5', null], [3, 'XY-6', 'XY-5'], [3, 'XY-7', 'XY-5'], [4, 'ABC-12', null],
  ]);
  const first = p.items[0];
  assert.equal(first.summary, 'Fix the login redirect when the session expired');
  assert.equal(first.pct, 90);
  assert.equal(first.today, 'QA re-runs TC01 on STG (ABC-77).');
  assert.equal(p.items[4].summary, 'Open the detail on a double-click');
  assert.equal(p.items[5].summary, 'Remove stale cache entries');
  assert.equal(p.items[5].pct, 40);
  assert.equal(p.items[5].today, '');
});

test('parsePlan: the list ends at a heading ending in ":"; keys inside a line are mentions', () => {
  const p = parsePlan(POST, KEYS);
  assert.deepEqual(p.after, [{ heading: 'Off my list', keys: ['ABC-9', 'XY-1'] }]);
  assert.deepEqual(p.mentions, ['ABC-77']);
  assert.ok(!p.items.some((i) => i.key === 'ABC-9'));
});

test('parsePlan: only configured prefixes; a heading before the first item does not end the list', () => {
  const p = parsePlan('My tasks:\n- UTF-8 cleanup\n- ABC-1 first\n- QQ-2 not ours\n* ABC-2 second: 10%', KEYS);
  assert.deepEqual(p.items.map((i) => [i.n, i.key, i.parent]), [[1, 'ABC-1', null], [2, 'ABC-2', null]]);
  assert.equal(p.items[1].pct, 10);
  assert.deepEqual(parsePlan('1. ABC-1 x', []).items, []);
  assert.deepEqual(parsePlan(null, KEYS).items, []);
});

test('parsePlan: a key listed twice counts once; leading zeros and lower case are normalised', () => {
  const p = parsePlan('1. abc-010 one\n2. ABC-10 again', KEYS);
  assert.deepEqual(p.items.map((i) => i.key), ['ABC-10']);
});

test('planPreviewLines: a few lines of each kind, in file order', () => {
  const lines = planPreviewLines(POST, KEYS);
  assert.deepEqual(lines.map((l) => l.kind), ['other', 'item', 'item', 'sub', 'after', 'after']);
  assert.match(lines[4].text, /^Off my list:/);
});

test('planFilePath: {date}, ~, only full .md / .txt paths', () => {
  const home = os.homedir();
  assert.equal(planFilePath('~/plans/{date}-morning.md', '2026-03-02'), path.join(home, 'plans', '2026-03-02-morning.md'));
  assert.equal(planFilePath('relative/{date}.md', '2026-03-02'), null);
  assert.equal(planFilePath(path.join(home, 'x.json'), '2026-03-02'), null);
  assert.equal(planFilePath('', '2026-03-02'), null);
  assert.equal(planFilePath(`"${path.join(home, 'a.txt')}"`, 'd'), path.join(home, 'a.txt'));
});

test('readPlanFile: the first file that exists today is read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-plan-'));
  try {
    fs.mkdirSync(path.join(dir, 'drafts'));
    fs.writeFileSync(path.join(dir, 'drafts', '2026-03-02.md'), POST);
    const files = [path.join(dir, 'posts', '{date}.md'), path.join(dir, 'drafts', '{date}.md')];
    const r = readPlanFile(files, '2026-03-02');
    assert.deepEqual(r.files.map((f) => f.exists), [false, true]);
    assert.equal(r.source.index, 1);
    assert.equal(r.source.text, POST);
    assert.equal(readPlanFile(files, '2026-03-03').source, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const NOW = new Date(2026, 2, 2, 14, 0).getTime();
const HOUR = 3600_000;
const sess = (id, o = {}) => ({ id, projectSlug: 'p', title: `t-${id}`, cwd: 'C:\\code\\app', cwdExists: true, branch: null, file: id, mtime: NOW - HOUR, live: null, task: null, ...o });

test('planStates: none / old / today / live, sub-tickets and branch history count', () => {
  const { items } = parsePlan(POST, KEYS);
  const sessions = [
    sess('a', { task: { key: 'ABC-10' }, mtime: NOW - 30 * HOUR }),                        // old
    sess('b', { task: { key: 'ABC-11' }, live: { status: 'idle' } }),                         // live
    sess('c', { task: { key: 'ABC-11' }, live: { status: 'waiting' }, mtime: NOW - 2 * HOUR }),
    sess('d', { branch: 'feature/XY-6-token' }),                                              // today, for XY-6 and XY-5
    sess('e', { task: { key: 'ZZ' }, cwd: 'C:\\code\\.claude\\worktrees\\ABC-12-cache', cwdExists: false }),
  ];
  const r = planStates({ items, sessions, projectKeys: KEYS, now: NOW });
  const by = Object.fromEntries(r.items.map((i) => [i.key, i]));
  assert.equal(by['ABC-10'].state, 'old');
  assert.equal(by['ABC-11'].state, 'live');
  assert.equal(by['ABC-11'].live, 'waiting');             // the most urgent of the open ones
  assert.equal(by['ABC-11'].target.id, 'c');
  assert.equal(by['XY-6'].state, 'today');
  assert.equal(by['XY-5'].state, 'today');                // its sub-ticket's conversation counts
  assert.equal(by['XY-7'].state, 'none');
  assert.equal(by['ABC-12'].state, 'today');              // a worktree folder named after it
  assert.equal(by['ABC-12'].target, null);                // ...whose folder is gone: nothing to resume
  assert.deepEqual(r.counts, { all: 6, notStarted: 2, noSession: 1, live: 1, today: 3, parked: 0 });
});

test('planStates: "Nothing for me today" is for today; "Done in another conversation" stays, worked today only the day it was marked', () => {
  const { items } = parsePlan(POST, KEYS);
  const other = sess('voc', { title: 'VOC', mtime: NOW - 40 * HOUR });
  const day = { date: localDate(NOW), parked: ['ABC-12'] };
  const doneIn = { 'XY-7': { id: 'voc', at: NOW - HOUR } };
  const r = planStates({ items, sessions: [other], projectKeys: KEYS, day, doneIn, now: NOW });
  const by = Object.fromEntries(r.items.map((i) => [i.key, i]));
  assert.equal(by['ABC-12'].parked, true);
  assert.equal(by['XY-7'].state, 'today');
  assert.equal(by['XY-7'].via, 'VOC');
  assert.equal(by['XY-7'].viaAt, NOW - HOUR);
  assert.equal(by['XY-7'].last, NOW - HOUR);
  assert.equal(r.counts.parked, 1);
  assert.equal(r.counts.all, 5);
  // Yesterday's "nothing for me today" is forgotten.
  const old = planStates({ items, sessions: [other], projectKeys: KEYS, day: { ...day, date: '2000-01-01' }, doneIn, now: NOW });
  assert.equal(old.counts.parked, 0);
  // A mark of an earlier day: the conversation still counts, but not as today's work.
  const later = planStates({ items, sessions: [other], projectKeys: KEYS, doneIn: { 'XY-7': { id: 'voc', at: NOW - 30 * HOUR } }, now: NOW });
  const x7 = later.items.find((i) => i.key === 'XY-7');
  assert.equal(x7.state, 'old');
  assert.equal(x7.via, 'VOC');
  assert.equal(x7.last, NOW - 40 * HOUR);
  // ...and is active today → worked today.
  const active = planStates({ items, sessions: [{ ...other, mtime: NOW - HOUR }], projectKeys: KEYS, doneIn: { 'XY-7': { id: 'voc', at: NOW - 30 * HOUR } }, now: NOW });
  assert.equal(active.items.find((i) => i.key === 'XY-7').state, 'today');
  // A mark whose conversation is gone counts for nothing.
  const gone = planStates({ items, sessions: [], projectKeys: KEYS, doneIn, now: NOW });
  assert.equal(gone.items.find((i) => i.key === 'XY-7').state, 'none');
  assert.equal(gone.items.find((i) => i.key === 'XY-7').via, null);
});

test('doneInMarks: kept marks + the 0.9.1 ones of planDay (any day), newest wins; capDoneIn keeps the newest', () => {
  const st = {
    doneIn: { 'AB-1': { id: 'a', at: 5 }, 'AB-2': { id: 'b', at: 1 }, 'AB-3': { id: 7, at: 1 }, 'AB-4': null },
    planDay: { date: '2000-01-01', doneIn: { 'AB-2': { id: 'c', at: 9 }, 'AB-5': { id: 'd', at: 2 }, 'AB-6': { id: 'e' } } },
  };
  assert.deepEqual(doneInMarks(st), { 'AB-1': { id: 'a', at: 5 }, 'AB-2': { id: 'c', at: 9 }, 'AB-5': { id: 'd', at: 2 } });
  assert.deepEqual(doneInMarks({}), {});
  assert.deepEqual(doneInMarks({ doneIn: [1], planDay: null }), {});
  const many = Object.fromEntries(Array.from({ length: DONE_IN_MAX + 3 }, (_, i) => [`AB-${i}`, { id: 's', at: i }]));
  const kept = capDoneIn(many);
  assert.equal(Object.keys(kept).length, DONE_IN_MAX);
  assert.ok(!('AB-0' in kept) && !('AB-2' in kept) && 'AB-3' in kept, 'the oldest go first');
});

test('settings: plan files are full .md / .txt paths, remindAt is HH:MM', () => {
  const s = normalizeSettings({ plan: { files: ['C:\\p\\{date}.md', 'C:\\p\\x.json', 42, 'C:\\p\\{date}.md', '~/a.txt'], remind: true, remindAt: '9:00', showButton: false } });
  assert.deepEqual(s.plan.files, ['C:\\p\\{date}.md', '~/a.txt']);
  assert.equal(s.plan.remind, true);
  assert.equal(s.plan.remindAt, '15:00');
  assert.equal(s.plan.showButton, false);
  assert.deepEqual(normalizeSettings({}).plan, { files: [], remind: false, remindAt: '15:00', showButton: true });
});

test('planSuggestions: today\'s conversations where keys of tickets not started today were typed, most first', () => {
  const { items } = parsePlan(POST, KEYS);
  const sessions = [
    sess('work', { title: 'Big fix', task: { key: 'ZZ-1' }, file: 'w' }),                     // active today
    sess('chat', { file: 'c', live: { status: 'idle' }, mtime: NOW - 50 * HOUR }),              // open, old
    sess('old', { file: 'o', mtime: NOW - 30 * HOUR }),                                          // not today: never
    sess('done', { task: { key: 'ABC-10' }, file: 'd' }),                                         // ABC-10 worked today
  ];
  const typed = {
    w: { 'XY-6': { n: 2, at: 1 }, 'XY-7': { n: 1, at: 2 }, 'ABC-12': { n: 1, at: 3 }, 'ABC-10': { n: 4, at: 4 }, 'ZZ-9': { n: 1, at: 5 } },
    c: { 'ABC-12': { n: 1, at: 6 } },
    o: { 'XY-6': { n: 9, at: 7 }, 'XY-7': { n: 9, at: 7 }, 'ABC-11': { n: 9, at: 7 }, 'ABC-12': { n: 9, at: 7 } },
  };
  const day = { date: localDate(NOW), parked: ['XY-7'], doneIn: {}, dismissed: ['chat'] };
  const st = planStates({ items, sessions, projectKeys: KEYS, day, now: NOW });
  const r = planSuggestions({ items: st.items, sessions, typedOf: (f) => typed[f] || null, day, now: NOW });
  assert.deepEqual(r.map((s) => [s.id, s.keys, s.dismissed]), [
    ['work', ['XY-6', 'ABC-12'], false],   // list order; ABC-10 is worked today, XY-7 parked, ZZ-9 not in the plan
    ['chat', ['ABC-12'], true],            // closed today: still listed (the picker shows it), marked
  ]);
  assert.deepEqual(r[0].typed['XY-6'], { n: 2, at: 1 });
  assert.equal(r[0].task, 'ZZ-1');
  // Nothing open → nothing suggested.
  const all = st.items.map((i) => ({ ...i, state: 'today' }));
  assert.deepEqual(planSuggestions({ items: all, sessions, typedOf: (f) => typed[f] || null, day, now: NOW }), []);
});

test('planSuggestions: conversations marked "never suggest" and routine ones are left out', () => {
  const { items } = parsePlan(POST, KEYS);
  const sessions = [
    sess('report', { title: 'Daily report', file: 'r' }),                                  // types the day's keys
    sess('check', { title: 'PR checks', file: 'k', task: { key: null, routine: 'pr' } }),  // started with a routine
    sess('work', { title: 'Big fix', file: 'w' }),
  ];
  const typed = { r: { 'ABC-11': { n: 1, at: 1 }, 'ABC-12': { n: 1, at: 1 }, 'XY-6': { n: 1, at: 1 } }, k: { 'ABC-11': { n: 3, at: 2 }, 'ABC-12': { n: 3, at: 2 } }, w: { 'XY-6': { n: 1, at: 3 }, 'XY-7': { n: 1, at: 3 } } };
  const day = { date: localDate(NOW), parked: [], doneIn: {}, dismissed: [] };
  const st = planStates({ items, sessions, projectKeys: KEYS, day, now: NOW });
  const ids = (never) => planSuggestions({ items: st.items, sessions, typedOf: (f) => typed[f] || null, day, never, now: NOW }).map((s) => s.id);
  assert.deepEqual(ids(undefined), ['report', 'work']);   // the report names more keys: it would be on top
  assert.deepEqual(ids(['report']), ['work']);
  assert.deepEqual(ids('report'), ['report', 'work']);    // not a list: ignored
});

test('parsePlan: "01/ KEY" numbering counts like "1. KEY"', () => {
  const p = parsePlan('Plan – 2026-03-02\n\n01/ ABC-10 Fix the login: 90%\n02/ XY-5 Bugs from the review\n- XY-6 Reject a token\n12/03 ABC-11 is a date, not an item\n\nOff my list:\n03/ ABC-12 handed over', KEYS);
  assert.deepEqual(p.items.map((i) => [i.n, i.key, i.parent, i.pct]), [[1, 'ABC-10', null, 90], [2, 'XY-5', null, null], [2, 'XY-6', 'XY-5', null]]);
  assert.deepEqual(p.after, [{ heading: 'Off my list', keys: ['ABC-12'] }]);
  assert.ok(p.mentions.includes('ABC-11'));
});
