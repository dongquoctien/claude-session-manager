import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectTask, parseTaskInput, keyFinder, findKey, routineOf, recordTaskHistory, removedOf, taskBranchOf, worktreeName, taskDue } from '../src/tasks.js';
import { normalizeSettings } from '../src/settings.js';

const settings = normalizeSettings({
  projectKeys: ['ELS', 'DBZ'],
  routines: [{ id: 'review', label: 'Review PR', commands: ['/review-pr', '/code-review'] }],
});
const ctx = (extra = {}) => ({ settings, ...extra });

test('only configured prefixes count (UTF-8, SHA-256, ISO-8601 never)', () => {
  const f = keyFinder(['ELS', 'DBZ']);
  assert.equal(findKey('Fix UTF-8 and SHA-256 in ISO-8601 dates', f), null);
  assert.equal(findKey('feature/els-0042-x', f), 'ELS-42');
  assert.equal(findKey('XELS-12 FOO-1', f), null);
  assert.equal(findKey('see DBZ-412.', f), 'DBZ-412');
  assert.equal(keyFinder([]), null);
});

test('order: branch > worktree > rename > command > prompt > AI title', () => {
  const base = { id: 's', branch: 'ELS-1-x', cwd: 'D:/w/ELS-2-y', customTitle: 'ELS-3', firstCommand: { name: '/todo', args: 'ELS-4' }, firstUserText: 'ELS-5', aiTitle: 'ELS-6' };
  assert.deepEqual(detectTask(base, ctx()), { key: 'ELS-1', source: 'branch', sure: true, routine: null, branchKeys: 0 });
  assert.equal(detectTask({ ...base, branch: 'develop' }, ctx()).source, 'worktree');
  assert.equal(detectTask({ ...base, branch: 'develop', cwd: 'D:/oh-api' }, ctx()).source, 'rename');
  const cmd = detectTask({ ...base, branch: 'develop', cwd: 'D:/oh-api', customTitle: null }, ctx());
  assert.equal(cmd.source, 'command');
  assert.equal(cmd.sure, true);
  const p = detectTask({ id: 's', branch: 'main', firstUserText: 'look at ELS-5 please', aiTitle: 'ELS-6' }, ctx());
  assert.equal(p.key, 'ELS-5');
  assert.equal(p.sure, false);
  assert.equal(detectTask({ id: 's', aiTitle: 'Investigate ELS-6 rounding' }, ctx()).source, 'aiTitle');
  assert.equal(detectTask({ id: 's', aiTitle: 'Nothing here' }, ctx()), null);
});

test('manual link wins; unlink means no task; dismissed guesses are skipped', () => {
  const s = { id: 's', branch: 'ELS-1-x', aiTitle: 'ELS-6 and ELS-7' };
  assert.equal(detectTask(s, ctx({ links: { s: 'DBZ-9' } })).key, 'DBZ-9');
  const un = detectTask(s, ctx({ links: { s: null } }));
  assert.equal(un.key, null);
  assert.equal(un.source, 'unlinked');
  const g = detectTask({ id: 's', aiTitle: 'ELS-6 and ELS-7' }, ctx({ dismissed: { s: ['ELS-6'] } }));
  assert.equal(g.key, 'ELS-7');
});

test('a conversation on 3+ task branches is not filed', () => {
  const s = { id: 's', branch: 'ELS-4990-cherrypick', branches: ['develop', 'ELS-1-a', 'ELS-2-b', 'ELS-4990-cherrypick'] };
  const t = detectTask(s, ctx());
  assert.equal(t.key, null);
  assert.equal(t.source, 'multi');
  assert.equal(t.branchKeys, 3);
  assert.equal(detectTask({ ...s, branches: ['ELS-1-a', 'ELS-4990-c'] }, ctx()).key, 'ELS-4990');
  assert.equal(detectTask(s, ctx({ links: { s: 'ELS-1' } })).key, 'ELS-1');
});

test('key sources can be turned off', () => {
  const off = normalizeSettings({ projectKeys: ['ELS'], keySources: { branch: false, aiTitle: false } });
  assert.equal(detectTask({ id: 's', branch: 'ELS-1', aiTitle: 'ELS-2' }, { settings: off }), null);
});

test('routines from the first command, with or without a key', () => {
  assert.equal(routineOf({ name: '/code-review', args: '' }, settings.routines), 'review');
  const r = detectTask({ id: 's', branch: 'develop', firstCommand: { name: '/review-pr', args: '' } }, ctx());
  assert.equal(r.key, null);
  assert.equal(r.routine, 'review');
  const k = detectTask({ id: 's', branch: 'develop', firstCommand: { name: '/review-pr', args: 'ELS-5' } }, ctx());
  assert.equal(k.key, 'ELS-5');
  assert.equal(k.routine, 'review');
});

test('parseTaskInput takes a key or a Jira link', () => {
  assert.equal(parseTaskInput('els-120', ['ELS']), 'ELS-120');
  assert.equal(parseTaskInput('https://x.atlassian.net/browse/ELS-5120', ['ELS']), 'ELS-5120');
  assert.equal(parseTaskInput('https://x/jira/software/projects/ELS/boards/1?selectedIssue=ELS-7', ['ELS']), 'ELS-7');
  assert.equal(parseTaskInput('FOO-1', ['ELS']), null);
  assert.equal(parseTaskInput('FOO-1', []), 'FOO-1');
  assert.equal(parseTaskInput('', ['ELS']), null);
});

test('task history: records, updates, caps, and finds conversations Claude Code removed', () => {
  const h = {};
  const now = Date.UTC(2026, 11, 10);
  const day = 86400_000;
  assert.equal(recordTaskHistory(h, [
    { id: 'a', title: 'A', cwd: 'D:/x', mtime: now - 40 * day, task: { key: 'ELS-1' } },
    { id: 'b', title: 'B', cwd: null, mtime: now - day, task: { key: 'ELS-1' } },
    { id: 'c', title: 'C', cwd: null, mtime: now, task: null },
  ], now), true);
  assert.deepEqual(Object.keys(h['ELS-1']).sort(), ['a', 'b']);
  assert.equal(recordTaskHistory(h, [{ id: 'b', title: 'B', cwd: null, mtime: now - day + 1000, task: { key: 'ELS-1' } }], now), false);
  const gone = removedOf(h['ELS-1'], new Set(['b']), new Set());
  assert.deepEqual(gone.map((g) => g.id), ['a']);
  assert.deepEqual(removedOf(h['ELS-1'], new Set(['b']), new Set(['a'])), []);
  h['ELS-2'] = { old: { title: 'o', cwd: null, firstAt: 0, lastAt: now - 400 * day } };
  recordTaskHistory(h, [], now);
  assert.equal(h['ELS-2'], undefined);
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `s${i}`, title: 't', cwd: null, mtime: now - i * 1000, task: { key: 'ELS-3' } }));
  recordTaskHistory(h, many, now);
  assert.equal(Object.keys(h['ELS-3']).length, 50);
  assert.ok(h['ELS-3'].s0 && !h['ELS-3'].s59);
});

test('a text naming 3+ tasks (a pasted list, a daily report) files under none of them', () => {
  const list = '01/ ELS-10 Implement the thing 02/ ELS-11 Fix it 03/ DBZ-12 Check';
  assert.equal(detectTask({ id: 's', firstCommand: { name: '/report', args: list } }, ctx()), null);
  assert.equal(detectTask({ id: 's', firstUserText: `Due dates: ${list}` }, ctx()), null);
  // …but a later source still counts, and two keys are still one subject.
  assert.equal(detectTask({ id: 's', firstCommand: { name: '/report', args: list }, aiTitle: 'Investigate ELS-11' }, ctx()).key, 'ELS-11');
  assert.equal(detectTask({ id: 's', firstUserText: 'ELS-5 relates to ELS-6' }, ctx()).key, 'ELS-5');
});

test('worktreeName: the folder right after a worktree(s) folder, nothing else', () => {
  assert.equal(worktreeName('D:\\Code\\oh-api\\.claude\\worktree\\ELS-200-queues\\queue-api'), 'ELS-200-queues');
  assert.equal(worktreeName('/home/u/app/.claude/worktrees/feat-x'), 'feat-x');
  assert.equal(worktreeName('/d/app/.worktrees/ELS-1-a'), 'ELS-1-a');
  assert.equal(worktreeName('D:\\Code\\oh-api\\verify\\ELS-300-shots'), null, 'a folder named for a task is not a worktree');
  assert.equal(worktreeName('D:\\Code\\worktree'), null);
  assert.equal(worktreeName(null), null);
});

test('taskBranchOf: the branch its work was done on when it ended back on develop', () => {
  const s = { branch: 'develop', branches: ['develop', 'ELS-100-fix-develop', 'ELS-100-fix', 'ELS-100-fix-staging'] };
  assert.deepEqual(taskBranchOf(s, ['ELS-100']), { name: 'ELS-100-fix', via: 'branch' }, 'the one the others extend');
  assert.equal(taskBranchOf({ ...s, branch: 'ELS-100-fix' }, ['ELS-100']), null, 'already on it');
  assert.deepEqual(taskBranchOf({ branch: 'develop', branches: ['ELS-1-b', 'ELS-1-a'] }, ['ELS-1']), { name: 'ELS-1-b', via: 'branch' }, 'none extends another: first seen');
  assert.equal(taskBranchOf({ branch: 'develop', branches: ['ELS-12-x'] }, ['ELS-1']), null, 'ELS-12 is not ELS-1');
  assert.equal(taskBranchOf({ branch: 'develop', branches: ['develop'] }, []), null);
});

test('taskBranchOf: a worktree folder of the task when no branch says it', () => {
  const cwds = ['D:\\Code\\app', 'D:\\Code\\app\\.claude\\worktree\\DBZ-42-market', 'D:\\Code\\app\\verify\\DBZ-42-shots'];
  assert.deepEqual(taskBranchOf({ branch: 'master', branches: ['master'], cwds }, ['DBZ-42']), { name: 'DBZ-42-market', via: 'worktree' });
  assert.equal(taskBranchOf({ branch: 'develop', cwds: ['D:\\a\\.claude\\worktree\\ELS-8-other'] }, ['ELS-9']), null, 'another task\'s worktree is not this task\'s branch');
  assert.deepEqual(taskBranchOf({ branch: 'develop', branches: ['ELS-9-fix'], cwds: ['/x/worktrees/ELS-9-wt'] }, ['ELS-9']), { name: 'ELS-9-fix', via: 'branch' }, 'a branch wins over a folder');
});

test('taskDue: the task\'s own due date, else the earliest unfinished sub-task\'s', () => {
  const issues = {
    'ABC-1': { key: 'ABC-1', due: '2026-12-22', status: 'In Progress' },
    'ABC-2': { key: 'ABC-2', due: '2026-12-10', status: 'Done' },
    'ABC-3': { key: 'ABC-3', due: '2026-12-18', status: 'In Progress' },
    'ABC-4': { key: 'ABC-4', due: '2026-12-15', status: 'IN REVIEW' },
    'ABC-5': { key: 'ABC-5', due: null, status: 'To Do' },
  };
  const of = (k) => issues[k];
  const fin = (s) => s === 'Done';
  // Its own date wins, even when a sub-task's is earlier.
  assert.deepEqual(taskDue('ABC-1', issues['ABC-1'], ['ABC-1', 'ABC-3', 'ABC-4'], of, fin), { date: '2026-12-22', key: 'ABC-1' });
  // None of its own: the earliest sub-task that is not finished (ABC-2 is Done).
  assert.deepEqual(taskDue('ABC-9', { due: null }, ['ABC-9', 'ABC-2', 'ABC-3', 'ABC-4', 'ABC-5'], of, fin), { date: '2026-12-15', key: 'ABC-4' });
  assert.deepEqual(taskDue('ABC-9', null, ['ABC-9', 'ABC-3'], of, fin), { date: '2026-12-18', key: 'ABC-3' });
  // Only finished or undated sub-tasks, or none at all: no date.
  assert.equal(taskDue('ABC-9', { due: null }, ['ABC-9', 'ABC-2', 'ABC-5'], of, fin), null);
  assert.equal(taskDue('ABC-9', undefined, new Set(['ABC-9', 'ABC-7']), of, fin), null);
});
