import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stagingKind, cellDate, dateCell, shortDate, sheetPriority, testerOf, cellKey, myStagingRows, listedRepos,
  stagingDiffs, stagingChip, taskRepos, notPushed, repoInMaster, stagingStep, stagingMissing, stagingChange,
} from '../src/stagingSheet.js';

const NOW = Date.parse('2026-12-18T05:00:00Z');
const DAY = 86400_000;
const rules = { developBranch: 'develop', masterBranch: 'master', inProgress: ['In Progress'], merged: ['Merged'], inReview: ['In Review'], ready: ['Ready for Prod'] };
const R = (o = {}) => ({ row: 2, ticket: 'ABC-1', repo: 'api', branch: 'ABC-1-fix', assignee: 'Sam', tester: '', due: '', priority: '', status: 'Waiting', note: '', ...o });
const mine = (...list) => myStagingRows(list.map((o, i) => R({ row: i + 2, ...o })), 'Sam');
const pr = (o = {}) => ({ repo: 'acme/api', number: 1, base: 'master', head: 'ABC-1-fix', state: 'OPEN', labels: [], closedAt: null, ...o });
const said = (s) => s.text.map((x) => x.t).join('');
const step = (o, opts = {}) => stagingStep({ status: 'In Review', finished: false, rows: [], listed: [], prs: [], ...o }, rules, { now: NOW, ...opts });
const pushed = () => ({ known: true, ahead: 0, dirty: 0, noRemote: false });

test('statuses, whatever their case or spacing', () => {
  assert.deepEqual(['Waiting', 'selected', ' In  Batch ', 'QA Passed', 'QA Fail', 'qa pass', 'Removed', 'Hold', ''].map(stagingKind),
    ['waiting', 'selected', 'batch', 'passed', 'failed', 'passed', 'removed', 'other', 'other']);
});

test('date cells: serial numbers and text, both ways', () => {
  assert.equal(cellDate(dateCell('2026-12-17')), '2026-12-17');
  assert.equal(dateCell('2026-01-01'), 46023);
  assert.equal(cellDate(46023.6), '2026-01-01', 'the time of day is dropped');
  assert.equal(cellDate('2026/2/5'), '2026-02-05');
  for (const v of ['', 'soon', 12, null]) assert.equal(cellDate(v), null);
  assert.equal(shortDate('2026-12-17', NOW), '17 Dec');
  assert.equal(shortDate('2027-01-04', NOW), '4 Jan 2027');
});

test('Jira priorities in the words the sheet knows', () => {
  assert.deepEqual(['Highest', 'High', 'Medium', 'Lowest', 'Whenever', null].map(sheetPriority), ['High', 'High', 'Medium', 'Low', '', '']);
});

test('the tester: exactly one of the names, whole words only', () => {
  assert.equal(testerOf(['Pat Doe', 'Kim Lee'], ['Kim', 'Holly']), 'Kim');
  assert.equal(testerOf(['Kimberly Lee'], ['Kim']), '', 'not a part of another name');
  assert.equal(testerOf(['Kim Lee', 'Holly Q'], ['Kim', 'Holly']), '', 'two: not for csm to choose');
  assert.equal(testerOf([], ['Kim']), '');
});

test('only rows with the name in Assignee; twins are marked', () => {
  const rows = myStagingRows([R(), R({ row: 3, assignee: 'Lee' }), R({ row: 4, assignee: ' SAM ', repo: 'acme/admin' }), R({ row: 5, assignee: 'Sammy' })], 'sam');
  assert.deepEqual(rows.map((r) => [r.row, r.repo, r.dup]), [[2, 'api', false], [4, 'admin', false]]);
  assert.deepEqual(myStagingRows([R()], ''), [], 'no name: no row is mine');
  assert.deepEqual(mine({}, {}).map((r) => r.dup), [true, true]);
  assert.equal(cellKey('https://x.example/browse/abc-12'), 'ABC-12');
  assert.deepEqual(listedRepos([R(), R({ assignee: 'Lee', repo: 'admin' }), R({ ticket: '' })]), { 'ABC-1': ['api', 'admin'] });
});

test('what differs from Jira: rows on their way only, a typed tester stays', () => {
  const jira = { due: '2026-12-17', priority: 'Highest', tester: 'Kim' };
  const [a, b, c] = mine({ due: dateCell('2026-12-24'), priority: 'Medium' }, { repo: 'admin', tester: 'Holly', priority: 'High', due: dateCell('2026-12-17') }, { repo: 'web', status: 'QA Passed' });
  assert.deepEqual(stagingDiffs(a, jira), { due: '2026-12-17', priority: 'High', tester: 'Kim' });
  assert.deepEqual(stagingDiffs(b, jira), {});
  assert.deepEqual(stagingDiffs(c, jira), {}, 'finished rows are history');
  assert.deepEqual(stagingDiffs(a, { due: null, priority: null, tester: '' }), {}, 'an empty Jira field clears nothing');
});

test('the chip: what needs the most attention, and in how many repos', () => {
  assert.equal(stagingChip([]), null);
  assert.deepEqual(stagingChip(mine({ status: 'QA Passed', tester: 'Kim' }, { repo: 'admin', status: 'QA Failed', tester: 'Kim' })), { kind: 'failed', label: 'QA Failed', n: 1, of: 2, tester: 'Kim' });
  assert.equal(stagingChip(mine({ status: 'Removed' }, { repo: 'admin', status: 'In Batch' })).of, 1);
  assert.equal(stagingChip(mine({ status: 'Hold' })).label, 'Hold');
});

test('the branch of a repo: from the PR to master, else the develop one without its copy ending', () => {
  const got = taskRepos([
    pr({ number: 2, base: 'develop', head: 'ABC-1-fix-develop', state: 'MERGED', closedAt: NOW - DAY }),
    pr({ number: 3, repo: 'acme/admin', base: 'develop', head: 'ABC-1-ui-develop', state: 'MERGED', closedAt: NOW }),
    pr({ number: 4 }),
    pr({ number: 5, repo: 'acme/web', state: 'CLOSED' }),
    pr({ number: 6, repo: 'acme/other', via: 'ABC-2-x' }),
    pr({ number: 7, repo: 'acme/odd', head: '=cmd|x' }),
  ], rules);
  assert.deepEqual(got, [
    { repo: 'api', branch: 'ABC-1-fix', developAt: NOW - DAY, stagedAt: null, stagedInto: null, master: 'OPEN' },
    { repo: 'admin', branch: 'ABC-1-ui', developAt: NOW, stagedAt: null, stagedInto: null, master: null },
  ]);
  assert.ok(!repoInMaster([pr({ state: 'OPEN' })], 'api', 'master'));
  assert.ok(repoInMaster([pr({ state: 'MERGED', closedAt: NOW })], 'API', 'master'));
});

test('merged into develop, no row yet: take a slot', () => {
  const dev = pr({ base: 'develop', state: 'MERGED', closedAt: NOW - DAY });
  const s = step({ status: 'Merged', prs: [dev] });
  assert.equal(s.id, 'stgAdd');
  assert.deepEqual(s.add, ['api']);
  assert.equal(step({ status: 'Merged', prs: [dev], listed: ['api'] }), null, 'a colleague added the row');
  assert.equal(step({ status: 'Merged', prs: [dev], skip: true }), null, 'not needed on staging');
  assert.equal(step({ status: 'Ready for Prod', prs: [dev] }), null, 'too late for staging');
  assert.equal(step({ status: 'Merged', prs: [{ ...dev, closedAt: NOW - 40 * DAY }] }), null, 'an old task');
  assert.equal(step({ status: 'Merged', prs: [{ ...dev, labels: ['Data-Fix'] }] }, { skipLabels: ['data-fix'] }), null);
  assert.equal(step({ status: 'Merged', prs: [pr({ base: 'develop' })] }), null, 'not merged into develop yet');
  assert.deepEqual(stagingMissing({ prs: [pr({ state: 'MERGED' })], listed: [] }, rules), [], 'already in master');
});

test('merged straight into staging (or a staging batch branch), no row yet: add it as Selected', () => {
  // Seen on real data: "<branch>-staging" PRs merged into a batch branch, and
  // one into staging itself, PRs to master still drafts, nothing into develop
  // and no row in the sheet: the task was on staging with no reminder.
  const toMaster = pr({ number: 9, isDraft: true });
  const batch = pr({ number: 10, head: 'ABC-1-fix-staging', base: 'batch/20261223-1', state: 'MERGED', closedAt: NOW - 3600_000 });
  const s = step({ prs: [toMaster, batch] });
  assert.equal(s.id, 'stgAdd');
  assert.equal(s.status, 'selected');
  assert.equal(s.label, 'Add as Selected');
  assert.deepEqual(s.add, ['api']);
  assert.equal(s.text.map((x) => x.t).join(''), 'Merged to batch/20261223-1, with no row in the staging sheet yet.');
  assert.ok(s.text.some((x) => x.code && x.t === 'batch/20261223-1'));
  // Into an environment's branch (Task settings › Deploys), whatever the head.
  const env = pr({ number: 11, head: 'ABC-1-fix-qa', base: 'staging', state: 'MERGED', closedAt: NOW - DAY });
  assert.equal(step({ prs: [toMaster, env] }), null, 'staging is not a known environment branch here');
  assert.equal(step({ prs: [toMaster, env] }, { stageBranches: ['develop', 'staging', 'master'] }).status, 'selected');
  // The branch written is the PR to master's; without one, the copy's minus "-staging".
  assert.equal(taskRepos([batch], rules)[0].branch, 'ABC-1-fix');
  assert.equal(taskRepos([toMaster, batch], rules)[0].branch, 'ABC-1-fix');
  // Not this: a PR into another task's branch (a stacked PR, no copy ending),
  // a merge 40 days ago, a row somebody added, Ready for Prod.
  assert.equal(step({ prs: [toMaster, pr({ number: 12, base: 'ABC-2-other', state: 'MERGED', closedAt: NOW })] }), null);
  assert.equal(step({ prs: [toMaster, { ...batch, closedAt: NOW - 40 * DAY }] }), null);
  assert.equal(step({ prs: [toMaster, batch], listed: ['api'] }), null);
  assert.equal(step({ status: 'Ready for Prod', prs: [toMaster, batch] }), null);
  // Merged into develop only: still a reserved slot (Waiting).
  const dev = step({ prs: [toMaster, pr({ number: 13, head: 'ABC-1-fix-develop', base: 'develop', state: 'MERGED', closedAt: NOW })] });
  assert.equal(dev.status, 'waiting');
  assert.equal(dev.label, 'Add as Waiting');
  // Two repos, one of them on staging: both named.
  const two = step({ prs: [toMaster, batch, pr({ number: 14, repo: 'acme/web', head: 'ABC-1-ui-develop', base: 'develop', state: 'MERGED', closedAt: NOW })] });
  assert.deepEqual(two.add, ['api', 'web']);
  assert.equal(two.text.map((x) => x.t).join(''), 'Merged to batch/20261223-1, and api and web have no row in the staging sheet yet.');
});

test('in review: Selected once everything is pushed', () => {
  const rows = mine({}, { repo: 'admin' });
  const s = step({ rows, git: pushed });
  assert.equal(s.id, 'stgSelect');
  assert.deepEqual(s.changes, rows.map((r) => ({ id: r.id, set: 'selected' })));
  const late = step({ rows, git: (repo) => (repo === 'api' ? { known: true, ahead: 2, dirty: 0, noRemote: false } : pushed()) });
  assert.equal(late.id, 'stgPush');
  assert.equal(late.label, null, 'nothing to press');
  assert.match(said(late), /api: 2 commits are not pushed yet/);
  assert.match(said(step({ rows })), /no folder here to check/, 'no folder to check: says so');
  assert.equal(step({ status: 'Merged', rows }), null, 'still on DEV: Waiting is right');
  assert.equal(notPushed({ known: true, ahead: 0, dirty: 1, noRemote: false }), '1 changed file is not committed yet');
  assert.equal(notPushed(null), '');
});

test('QA Failed comes first, and goes back only when the fix is pushed', () => {
  const rows = mine({ status: 'QA Failed', tester: 'Kim' }, { repo: 'admin' });
  const s = step({ rows, git: pushed });
  assert.equal(s.id, 'stgFailed');
  assert.match(said(s), /QA Failed on staging: api \(Kim\)/);
  assert.deepEqual(s.changes, [{ id: rows[0].id, set: 'batch' }]);
  const late = step({ rows, git: () => ({ known: true, ahead: 0, dirty: 3, noRemote: false }) });
  assert.equal(late.label, null);
});

test('in master while its row is still collected: close it', () => {
  const rows = mine({ status: 'In Batch' }, { repo: 'admin', status: 'Selected' });
  const merged = pr({ state: 'MERGED', closedAt: Date.parse('2026-12-14T05:00:00Z') });
  const s = step({ rows, prs: [merged, pr({ repo: 'acme/admin', number: 2 })] });
  assert.equal(s.id, 'stgClose');
  assert.equal(s.kind, 'remind');
  assert.deepEqual(s.changes, [{ id: rows[0].id, set: 'passed' }], 'admin is not in master');
  assert.equal(step({ finished: true, status: 'Done', rows, prs: [] }).changes.length, 2, 'the ticket is finished');
  assert.equal(step({ finished: true, status: 'Done', rows: mine({ status: 'QA Passed' }) }), null);
});

test('rows that are there twice are never changed', () => {
  const rows = mine({ status: 'QA Failed' }, { status: 'QA Failed' });
  assert.equal(step({ rows, git: pushed }), null);
  assert.match(stagingChange(rows[0], { set: 'batch' }, { diffs: {} }).error, /twice/);
});

test('a change: the cell as read, its new value, and a token of both', () => {
  const [w, p] = mine({ due: dateCell('2026-12-24'), priority: 'Medium' }, { repo: 'admin', status: 'QA Passed' });
  const s = stagingChange(w, { set: 'selected' }, { diffs: {}, why: 'x', now: NOW });
  assert.deepEqual(s.edit, { id: w.id, match: { ticket: 'ABC-1', repo: 'api', branch: 'ABC-1-fix', assignee: 'Sam', status: 'Waiting' }, field: 'status', from: 'Waiting', to: 'Selected' });
  const d = stagingChange(w, { take: 'due' }, { diffs: { due: '2026-12-17' }, now: NOW });
  assert.deepEqual([d.change.from, d.change.to, d.edit.from, d.edit.to], ['24 Dec', '17 Dec', dateCell('2026-12-24'), dateCell('2026-12-17')]);
  assert.notEqual(d.change.tok, stagingChange(w, { take: 'due' }, { diffs: { due: '2026-12-18' }, now: NOW }).change.tok, 'Jira changed meanwhile');
  assert.ok(stagingChange(w, { set: 'passed' }, { diffs: {} }).error, 'Waiting never jumps to QA Passed');
  assert.ok(stagingChange(p, { set: 'batch' }, { diffs: {} }).error, 'QA\'s result is QA\'s');
  assert.ok(stagingChange(w, { take: 'note' }, { diffs: { note: 'x' } }).error, 'only due, priority and tester');
});
