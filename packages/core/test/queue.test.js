import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQueue, queueSessionKeys, dueLabel } from '../src/queue.js';

// Fake keys only (the repo is public).
const NOW = new Date(2030, 5, 12, 10, 0).getTime(); // Wed Jun 12 2030, local time
const day = (offset) => {
  const d = new Date(2030, 5, 12 + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const issue = (key, extra = {}) => ({
  key, project: key.split('-')[0], summary: `Summary ${key}`, status: 'To Do', statusCategory: 'new',
  type: 'Task', priority: 'Medium', due: null, parent: null, ...extra,
});
const filters = [
  { id: '100', name: 'Team requests', command: '/fix {key}', run: 'resume', session: 'Requests' },
  { id: '200', name: 'Mine overdue', command: '', run: 'new', session: '' },
  { id: '300', name: 'Mine this week', command: '', run: 'new', session: '' },
];

test('dueLabel reads the due date against the local day', () => {
  assert.deepEqual(dueLabel(day(-2), NOW), { days: -2, text: 'overdue 2 days', cls: 'over' });
  assert.deepEqual(dueLabel(day(-1), NOW), { days: -1, text: 'overdue 1 day', cls: 'over' });
  assert.deepEqual(dueLabel(day(0), NOW), { days: 0, text: 'due today', cls: 'today' });
  assert.deepEqual(dueLabel(day(1), NOW), { days: 1, text: 'due tomorrow', cls: '' });
  assert.equal(dueLabel(day(2), NOW).text, 'due Fri');
  assert.equal(dueLabel(day(30), NOW).text, 'due Jul 12');
  assert.equal(dueLabel(null, NOW), null);
  assert.equal(dueLabel('12/06/2030', NOW), null);
});

test('queueSessionKeys counts the task, its roll-up and every key in branches / folders', () => {
  const sessions = [
    { id: 'a', file: 'a', task: { key: 'ABC-2' }, branch: 'develop', cwd: 'D:\\repo' },
    { id: 'b', file: 'b', task: null, branch: 'ABC-5-fix', cwd: 'D:\\repo' },
    { id: 'c', file: 'c', task: { key: 'multi' }, branch: 'develop', cwd: 'D:\\repo' },
    { id: 'd', file: 'd', task: null, branch: 'main', cwd: 'D:\\repo\\.claude\\worktree\\ABC-7-x' },
  ];
  const m = queueSessionKeys(sessions, {
    projectKeys: ['ABC'],
    rollup: (k) => (k === 'ABC-2' ? 'ABC-1' : k),
    branchesOf: (f) => (f === 'c' ? ['ABC-10-a', 'ABC-11-b', 'ABC-12-c'] : null),
  });
  assert.equal(m.get('ABC-2'), 1);
  assert.equal(m.get('ABC-1'), 1, 'the parent of a sub-task counts');
  assert.equal(m.get('ABC-5'), 1);
  assert.equal(m.get('ABC-11'), 1, 'a VOC session counts for every branch it worked on');
  assert.equal(m.get('ABC-7'), 1, 'worktree folder');
  assert.equal(m.has('UTF-8'), false);
});

test('buildQueue: each ticket once, in the first filter it is in; why the others are not listed', () => {
  const results = new Map([
    ['100', { name: 'Team requests', issues: [issue('ABC-1', { due: day(3) })], at: NOW }],
    ['200', { issues: [
      issue('ABC-2', { due: day(-2), priority: 'High' }),
      issue('REQ-9', { due: day(-1), type: 'Request' }),
      issue('ABC-3', { due: day(-4) }),
      issue('ABC-4', { due: day(0), parent: 'ABC-40' }),
    ], at: NOW }],
    ['300', { issues: [issue('ABC-2', { due: day(-2), priority: 'High' }), issue('ABC-5'), issue('ABC-6', { due: day(-1), priority: 'Highest' })], error: 'HTTP 500', at: NOW }],
  ]);
  const q = buildQueue({
    filters,
    results,
    sessionKeys: new Map([['ABC-3', 2]]),
    started: { 'ABC-5': { at: NOW - 1000 } },
    hidden: { 'ABC-6': NOW + 3600_000 },
    skipProjects: ['REQ'],
    now: NOW,
  });
  assert.deepEqual(q.items.map((x) => x.key), ['ABC-2', 'ABC-4', 'ABC-1'], 'overdue first, then due soon');
  const two = q.items.find((x) => x.key === 'ABC-2');
  assert.deepEqual(two.in, ['200', '300']);
  assert.equal(two.filter, '200');
  assert.equal(two.dueLabel.cls, 'over');
  const why = Object.fromEntries(q.others.map((x) => [x.key, x.why]));
  assert.deepEqual(why, { 'ABC-3': 'sessions', 'REQ-9': 'skipped', 'ABC-6': 'hidden', 'ABC-5': 'started' });
  assert.equal(q.others.find((x) => x.key === 'ABC-3').sessions, 2);
  assert.equal(q.filters[0].name, 'Team requests');
  assert.equal(q.filters[1].name, 'Mine overdue', 'falls back to the saved name');
  assert.equal(q.filters[2].error, 'HTTP 500');
  assert.deepEqual(q.filters.map((f) => [f.total, f.count]), [[1, 1], [4, 2], [3, 1]]);
  assert.ok(q.members['200'].includes('ABC-40'), 'members include the parent a sub-task rolls up into');
});

test('buildQueue: same due date → priority, then filter order; hideStarted off lists them', () => {
  const results = new Map([
    ['100', { issues: [issue('ABC-9', { due: day(1) })] }],
    ['200', { issues: [issue('ABC-8', { due: day(1), priority: 'Highest' }), issue('ABC-7', { due: day(1) })] }],
  ]);
  const q = buildQueue({ filters, results, sessionKeys: new Map([['ABC-9', 1]]), hideStarted: false, now: NOW });
  assert.deepEqual(q.items.map((x) => x.key), ['ABC-8', 'ABC-9', 'ABC-7']);
  assert.equal(q.others.length, 0);
});

test('buildQueue: an expired "hide until tomorrow" lists the ticket again; removed sessions count', () => {
  const results = new Map([['200', { issues: [issue('ABC-1'), issue('ABC-2')] }]]);
  const q = buildQueue({
    filters, results, sessionKeys: new Map(), hidden: { 'ABC-1': NOW - 1 },
    history: { 'ABC-2': { 'some-session-id': { title: 'x' } } }, now: NOW,
  });
  assert.deepEqual(q.items.map((x) => x.key), ['ABC-1']);
  assert.equal(q.others[0].why, 'sessions');
});

test('buildQueue: "Done in another conversation" is not listed (its own sessions win); hideStarted off lists it', () => {
  const results = new Map([['200', { issues: [issue('ABC-1'), issue('ABC-2'), issue('ABC-3')] }]]);
  const doneIn = { 'ABC-1': { id: 's1', title: 'Big batch' }, 'ABC-2': { id: 's1', title: 'Big batch' } };
  const q = buildQueue({ filters, results, sessionKeys: new Map([['ABC-2', 1]]), doneIn, now: NOW });
  assert.deepEqual(q.items.map((x) => x.key), ['ABC-3']);
  const by = Object.fromEntries(q.others.map((x) => [x.key, x]));
  assert.equal(by['ABC-1'].why, 'doneIn');
  assert.equal(by['ABC-1'].via, 'Big batch');
  assert.equal(by['ABC-2'].why, 'sessions');
  assert.equal(buildQueue({ filters, results, sessionKeys: new Map(), doneIn, hideStarted: false, now: NOW }).others.length, 0);
});
