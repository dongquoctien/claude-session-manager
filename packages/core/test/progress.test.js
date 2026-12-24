import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskProgress, attachProgress, approvedEnough, envRoles } from '../src/progress.js';
import { normalizeSettings } from '../src/settings.js';

const settings = normalizeSettings({
  approvalsNeeded: 2,
  rules: {
    developBranch: 'develop', masterBranch: 'master',
    inProgress: ['In Progress'], merged: [], inReview: ['In Review'], ready: ['Ready for Prod'], released: ['Released'],
  },
  deploys: { envs: [
    { name: 'DEV', branch: 'develop', workflows: ['Deploy dev'] },
    { name: 'STG', branch: 'staging', workflows: ['Deploy stg'] },
    { name: 'PROD', branch: 'master', workflows: ['Deploy prod'] },
  ] },
});
const rules = settings.rules;
const o = { envs: settings.deploys.envs, approvalsNeeded: 2 };

const pr = (x) => ({ repo: 'o/api', number: 1, base: 'master', head: 'ABC-1-x', isDraft: false, state: 'OPEN', reviewDecision: null, unresolved: 0, approvedBy: [], url: '', ...x });
const cell = (env, branch, state, extra = {}) => ({ env, branch, release: branch === 'master', state, at: 1_700_000_000_000, of: 1, n: 1, repos: [{ repo: 'o/api', state, ...extra }] });
const t = (x) => ({ status: null, finished: false, prs: [], hasBranch: false, next: null, staging: null, deploy: null, ...x });
const ticks = (p, id) => p.phases.find((x) => x.id === id).steps.map((s) => s.st || '.').join(' ');
const cur = (p) => (p.phases.find((x) => x.state === 'cur') || {}).id || null;
const words = (segs) => segs.filter((x) => x.t).map((x) => x.t).join('');

test('nothing yet: investigating', () => {
  const p = taskProgress(t({ status: 'In Progress' }), rules, o);
  assert.equal(p.phase, 'dev');
  assert.equal(ticks(p, 'dev'), 'cur . . .');
  assert.equal(p.items[0].id, 'investigating');
});

test('on a branch, PR to develop open: coding', () => {
  const p = taskProgress(t({ status: 'In Progress', hasBranch: true, prs: [pr({ base: 'develop' })] }), rules, o);
  assert.equal(ticks(p, 'dev'), 'ok cur . .');
  assert.match(words(p.items[0].short), /PR to develop open/);
});

test('merged to develop and deployed on DEV: test it yourself', () => {
  const p = taskProgress(t({
    status: 'In Progress', hasBranch: true, prs: [pr({ base: 'develop', state: 'MERGED', closedAt: 1 })],
    deploy: { cells: [cell('DEV', 'develop', 'on')], step: null },
  }), rules, o);
  assert.equal(ticks(p, 'dev'), 'ok ok ok cur');
  assert.equal(p.items[0].id, 'devTest');
});

test('removed from DEV by a reset: red step and a bad item', () => {
  const p = taskProgress(t({
    status: 'In Progress', hasBranch: true, prs: [pr({ base: 'develop', state: 'MERGED' })],
    deploy: { cells: [cell('DEV', 'develop', 'gone', { lost: { at: 5, by: 'someone' } })], step: null },
  }), rules, o);
  assert.equal(ticks(p, 'dev'), 'ok ok x .');
  assert.equal(p.phases[0].bad, true);
  assert.equal(p.items[0].kind, 'bad');
});

test('QA testing on staging, DEV round skipped', () => {
  const p = taskProgress(t({
    status: 'In Review', hasBranch: true, prs: [pr({ base: 'staging', head: 'ABC-1-x-staging', state: 'MERGED', closedAt: 10 })],
    deploy: { cells: [cell('DEV', 'develop', 'none'), cell('STG', 'staging', 'on')], step: null },
    staging: { rows: [{ repo: 'api', status: 'In Batch', kind: 'batch', tester: 'Lena' }], step: null },
  }), rules, o);
  assert.equal(p.phase, 'stg');
  assert.equal(ticks(p, 'dev'), 'ok ok skip skip');
  assert.equal(ticks(p, 'stg'), 'ok ok ok cur');
  assert.match(words(p.items[0].short), /QA testing \(Lena\)/);
});

test('"Selected" in the sheet is not on staging yet', () => {
  const p = taskProgress(t({ status: 'In Review', hasBranch: true, staging: { rows: [{ repo: 'api', status: 'Selected', kind: 'selected' }], step: null } }), rules, o);
  assert.equal(ticks(p, 'stg'), 'cur . . .');
});

test('QA Failed in the sheet: its step comes first, the bar shows the fail', () => {
  const p = taskProgress(t({
    status: 'In Review', hasBranch: true, prs: [pr({ base: 'staging', head: 'ABC-1-x-staging', state: 'MERGED', closedAt: 10 })],
    deploy: { cells: [cell('STG', 'staging', 'on')], step: null },
    staging: { rows: [{ repo: 'api', status: 'QA Failed', kind: 'failed' }], step: { id: 'stgFailed', kind: 'action', text: [{ t: 'QA failed' }], label: 'Back to In Batch' } },
    next: { id: 'askReview', kind: 'action', text: [{ t: 'x' }] },
  }), rules, o);
  assert.equal(ticks(p, 'stg'), 'ok ok ok x');
  assert.equal(p.items[0].id, 'stgFailed');
  assert.equal(p.items[0].src, 'staging');
});

test('review comments while QA tests: the PR phase is flagged, the feedback comes first', () => {
  const p = taskProgress(t({
    status: 'In Review', hasBranch: true,
    prs: [pr({ isDraft: true, unresolved: 3 }), pr({ number: 2, base: 'staging', head: 'ABC-1-x-staging', state: 'MERGED', closedAt: 10 })],
    deploy: { cells: [cell('STG', 'staging', 'on')], step: null },
    next: { id: 'feedback', kind: 'action', text: [{ t: 'Answer' }] },
  }), rules, o);
  assert.equal(cur(p), 'stg');
  assert.equal(ticks(p, 'pr'), '. w .');
  assert.equal(p.phases.find((x) => x.id === 'pr').flag, 1);
  assert.equal(p.items[0].id, 'feedback');
  assert.equal(words(p.items[0].short), '3 comments to answer · api #1');
});

test('ready, out of draft: approvals counted per PR against the setting', () => {
  const asks = [{ at: 9, to: '' }];
  const p = taskProgress(t({
    status: 'Ready for Prod', hasBranch: true,
    prs: [pr({ approvedBy: ['a'], reviewDecision: 'APPROVED', asks }), pr({ repo: 'o/web', number: 7, approvedBy: ['a', 'b'], asks })],
  }), rules, o);
  assert.equal(p.phase, 'pr');
  assert.equal(ticks(p, 'pr'), 'ok ok cur');
  const st = p.phases.find((x) => x.id === 'pr').steps[2];
  assert.equal(st.label, 'Approved 2 of 2');
  assert.equal(st.sub, 'Review 1/2');
  assert.equal(words(st.note), 'api #1 1/2 · web #7 2/2');
});

test('2 approvals on every PR: the PR phase is done', () => {
  const p = taskProgress(t({ status: 'Ready for Prod', prs: [pr({ approvedBy: ['a', 'b'], asks: [{ at: 1 }] })] }), rules, o);
  assert.equal(ticks(p, 'pr'), 'ok ok ok');
  assert.equal(p.items[0].id, 'approved');
});

test('approvedEnough: GitHub\'s decision only counts when one is needed', () => {
  assert.equal(approvedEnough(pr({ reviewDecision: 'APPROVED' }), 1), true);
  assert.equal(approvedEnough(pr({ reviewDecision: 'APPROVED', approvedBy: ['a'] }), 2), false);
  assert.equal(approvedEnough(pr({ approvedBy: ['a', 'b'] }), 2), true);
});

test('merged to master, on PROD, still Ready for Prod: ask QA to check PROD', () => {
  const p = taskProgress(t({
    status: 'Ready for Prod', prs: [pr({ state: 'MERGED', closedAt: 50, approvedBy: ['a', 'b'] })],
    deploy: { cells: [cell('PROD', 'master', 'on')], step: null },
  }), rules, o);
  assert.equal(p.phase, 'prod');
  assert.equal(ticks(p, 'prod'), 'ok ok cur .');
  assert.equal(p.items[0].id, 'prodAsk');
  assert.match(words(p.items[0].short), /move to Released, ask QA/);
});

test('released status: waiting for done; finished: everything ticked', () => {
  const a = taskProgress(t({ status: 'Released', finished: true, prs: [pr({ state: 'MERGED' })] }), rules, o);
  assert.equal(a.phase, 'prod');
  assert.equal(ticks(a, 'prod'), 'ok ok ok cur');
  const b = taskProgress(t({ status: 'Done', finished: true }), rules, o);
  assert.equal(b.phase, 'done');
  assert.ok(b.phases.every((x) => x.state === 'done' && x.steps.every((s) => s.st === 'ok')));
  assert.equal(b.items.length, 0);
});

test('a deploy failing on staging: an item with the run link', () => {
  const p = taskProgress(t({
    status: 'In Review', prs: [pr({ base: 'staging', head: 'ABC-1-x-staging', state: 'MERGED', closedAt: 1 })],
    deploy: { cells: [cell('STG', 'staging', 'fail', { failing: { n: 2, since: 1, name: 'Deploy stg', at: 3, url: 'https://github.com/o/api/actions/runs/1' } })], step: null },
  }), rules, o);
  assert.equal(ticks(p, 'stg'), 'ok x . .');
  assert.equal(p.items[0].id, 'stgFail');
  assert.equal(p.items[0].url, 'https://github.com/o/api/actions/runs/1');
});

test('no Jira status: the phase is guessed from what was merged', () => {
  const p = taskProgress(t({ prs: [pr({ base: 'staging', head: 'ABC-1-x-staging', state: 'MERGED', closedAt: 1 })] }), rules, o);
  assert.equal(p.phase, 'stg');
});

test('environment roles by branch, default names without deploys', () => {
  const r = envRoles(settings.deploys.envs, rules);
  assert.deepEqual([r.dev.name, r.stg.name, r.prod.name], ['DEV', 'STG', 'PROD']);
  assert.deepEqual(envRoles([], rules).names, { dev: 'DEV', stg: 'STG', prod: 'PROD' });
});

test('attachProgress adds progress to every task', () => {
  const data = { tasks: { 'ABC-1': { key: 'ABC-1', issue: { status: 'In Progress' }, prs: [], finished: false, next: null } } };
  attachProgress(data, settings);
  assert.equal(data.tasks['ABC-1'].progress.phase, 'dev');
  assert.equal(data.approvalsNeeded, 2);
});

test('GitHub set up but not read yet: progress says so (pending)', () => {
  const data = { configured: { github: true }, github: { okAt: null }, tasks: { 'ABC-1': { key: 'ABC-1', issue: { status: 'In Progress' }, prs: [], finished: false } } };
  attachProgress(data, settings);
  assert.equal(data.tasks['ABC-1'].progress.pending, true);
  data.github.okAt = 1;
  attachProgress(data, settings);
  assert.equal(data.tasks['ABC-1'].progress.pending, undefined);
});

test('removed from DEV while QA tests on staging: DEV stays done, the note says why', () => {
  const p = taskProgress(t({
    status: 'In Review', hasBranch: true, prs: [pr({ base: 'staging', head: 'ABC-1-x-staging', state: 'MERGED', closedAt: 10 })],
    deploy: { cells: [cell('DEV', 'develop', 'gone', { lost: { at: 5, by: 'someone' } }), cell('STG', 'staging', 'on')], step: null },
  }), rules, o);
  assert.equal(ticks(p, 'dev'), 'ok ok ok ok');
  assert.match(words(p.phases[0].steps[2].note), /not needed: it is on STG/);
  assert.equal(p.items[0].id, 'qaTesting');
});

test('in progress, removed from DEV by a reset: Merge again is the DEV line', () => {
  const p = taskProgress(t({
    status: 'In Progress', hasBranch: true, prs: [pr({ base: 'develop', state: 'MERGED', closedAt: 10 })],
    deploy: { cells: [cell('DEV', 'develop', 'gone', { lost: { at: 5, by: 'someone' } }), cell('STG', 'staging', 'none')], step: { id: 'remerge', env: 'DEV', branch: 'develop', command: '/open-pr-to develop', text: [] } },
  }), rules, o);
  assert.equal(cur(p), 'dev');
  assert.equal(p.phases[0].steps[2].st, 'x');
  assert.equal(p.items[0].id, 'remerge');
  assert.equal(p.items[0].label, 'Merge again');
  assert.equal(p.items.filter((x) => x.id === 'devGone').length, 0, 'said once');
});
