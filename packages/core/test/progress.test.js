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

// ------------------------------------------------------------- Jira comments

const H = 3600_000;
const NOW = Date.parse('2026-12-28T10:00:00');
const onStg = (x) => t({
  status: 'In Review', hasBranch: true, prs: [pr({ base: 'staging', head: 'ABC-1-x-staging', state: 'MERGED', closedAt: 10 })],
  deploy: { cells: [cell('STG', 'staging', 'on')], step: null },
  ...x,
});
const round = (x) => ({ env: 'stg', result: 'failed', at: NOW - 2 * H, by: 'Kim', summary: 'Send Email fails', ai: true, url: 'https://x.atlassian.net/browse/ABC-1?focusedCommentId=9', ...x });
const ask = (x) => ({ id: '7', by: 'Kim', role: 'QA', qa: true, at: NOW - H, env: null, state: 'ask', due: NOW + 3 * H, summary: 'Should a cancelled row show the mark?', url: 'https://x.atlassian.net/browse/ABC-1?focusedCommentId=7', ...x });
const oc = { ...o, now: NOW, cmd: (id) => (id === 'qaFix' ? '/verdict ABC-1' : id === 'qaReply' ? '/verdict ABC-1' : null) };

test('QA failed on STG (a comment): red step, Fix first, round counted', () => {
  const p = taskProgress(onStg({ comments: { rounds: [round({ at: NOW - 30 * H }), round({ at: NOW - 2 * H })], list: [] } }), rules, oc);
  assert.equal(ticks(p, 'stg'), 'ok ok ok x');
  const it = p.items[0];
  assert.equal(it.id, 'qaFix');
  assert.equal(it.kind, 'bad');
  assert.equal(it.command, '/verdict ABC-1');
  assert.equal(it.link, 'https://x.atlassian.net/browse/ABC-1?focusedCommentId=9');
  assert.match(words(it.short), /^QA failed · round 2 · KimSend Email fails$/);
  assert.ok(it.short.some((x) => x.ai), "Claude's reading is marked");
  assert.deepEqual(p.phases.find((x) => x.id === 'stg').rounds.map((r) => r.n), [1, 2]);
  assert.ok(!p.items.some((x) => x.id === 'qaTesting'));
});

test('no command set: Fix opens the comment in Jira', () => {
  const p = taskProgress(onStg({ comments: { rounds: [round()], list: [] } }), rules, { ...o, now: NOW });
  assert.equal(p.items[0].label, 'Open in Jira');
  assert.equal(p.items[0].url, 'https://x.atlassian.net/browse/ABC-1?focusedCommentId=9');
});

test('the user asked for a re-test: QA is testing the next round', () => {
  const p = taskProgress(onStg({ comments: { rounds: [round({ retestAt: NOW - H })], list: [] } }), rules, oc);
  assert.equal(ticks(p, 'stg'), 'ok ok ok cur');
  assert.ok(!p.items.some((x) => x.id === 'qaFix'));
});

test('being fixed in the conversation: an info line, not a red one', () => {
  const p = taskProgress(onStg({ comments: { rounds: [round()], list: [], fixing: true } }), rules, oc);
  const it = p.items.find((x) => x.src === 'comments');
  assert.equal(it.id, 'qaFixing');
  assert.equal(it.kind, 'wait');
  assert.equal(it.look, 'info');
});

test('QA passed on STG: the step is ticked', () => {
  const p = taskProgress(onStg({ comments: { rounds: [round(), round({ result: 'passed', at: NOW - H })], list: [] } }), rules, oc);
  assert.equal(ticks(p, 'stg'), 'ok ok ok ok');
  assert.ok(!p.items.some((x) => x.id === 'qaFix'));
});

test('a question for the user: due time, reply command for QA, late turns red', () => {
  let p = taskProgress(onStg({ comments: { rounds: [], list: [ask()] } }), rules, oc);
  let it = p.items.find((x) => x.src === 'comments');
  assert.equal(it.id, 'qaReply');
  assert.equal(it.kind, 'remind');
  assert.equal(it.due, NOW + 3 * H);
  assert.equal(it.dueState, '');
  assert.equal(it.phase, 'stg');
  assert.match(words(it.short), /^Kim asked you/);
  p = taskProgress(onStg({ comments: { rounds: [], list: [ask({ due: NOW + 0.5 * H })] } }), rules, oc);
  assert.equal(p.items.find((x) => x.src === 'comments').dueState, 'soon');
  p = taskProgress(onStg({ comments: { rounds: [], list: [ask({ due: NOW - H })] } }), rules, oc);
  it = p.items.find((x) => x.src === 'comments');
  assert.equal(it.kind, 'bad');
  assert.equal(it.dueState, 'late');
});

test('someone who is not QA asks: no command, Open in Jira, their role shown', () => {
  const p = taskProgress(onStg({ comments: { rounds: [], list: [ask({ qa: false, role: 'Planner', by: 'Max' })] } }), rules, oc);
  const it = p.items.find((x) => x.src === 'comments');
  assert.equal(it.id, 'jiraAsk');
  assert.equal(it.command, undefined);
  assert.equal(it.label, 'Open in Jira');
  assert.ok(it.short.some((x) => x.role === 'Planner'));
});

test('order: a QA failure, then questions (the one due first), then the rest', () => {
  const p = taskProgress(onStg({ comments: {
    rounds: [round()],
    list: [ask({ id: '8', due: NOW + 5 * H, by: 'Later' }), ask({ id: '7', due: NOW + 2 * H, by: 'Sooner' })],
  } }), rules, oc);
  const ids = p.items.filter((x) => x.src === 'comments').map((x) => x.commentId || x.id);
  assert.deepEqual(ids, ['qaFix', '7', '8']);
  assert.equal(p.items[0].id, 'qaFix');
});

test('without Claude: "replied" / "mentions you", never a failure', () => {
  const p = taskProgress(onStg({ comments: { rounds: [], list: [ask({ rules: true, replied: true, mentions: false, summary: '', text: 'Verify failed on STG' })] } }), rules, oc);
  assert.match(words(p.items.find((x) => x.src === 'comments').short), /^Kim replied · Verify failed on STG/);
  assert.equal(ticks(p, 'stg'), 'ok ok ok cur');
});

test('a finished task shows no comment items', () => {
  const p = taskProgress(onStg({ finished: true, status: 'Done', comments: { rounds: [round()], list: [ask()] } }), rules, oc);
  assert.ok(!p.items.some((x) => x.src === 'comments'));
});

test('a failure that also asks the user: one Fix, no second Reply for it', () => {
  const p = taskProgress(onStg({ comments: { rounds: [round({ id: '9' })], list: [ask({ id: '9', summary: 'Fails; what now?' }), ask({ id: '10' })] } }), rules, oc);
  const its = p.items.filter((x) => x.src === 'comments');
  assert.deepEqual(its.map((x) => [x.id, x.commentId]), [['qaFix', '9'], ['qaReply', '10']]);
});

// ---- the fix after QA's failure: is it on staging?
const stgWith = (state, commits, extra = {}, step = null) => onStg({
  comments: { rounds: [round({ at: NOW - 5 * H })], list: [] },
  deploy: { cells: [{ ...cell('STG', 'staging', state), since: null, commits, ...extra }], step },
});
const askCmd = { ...oc, cmd: (id, env) => (id === 'askQa' ? `/ask-qa ABC-1 ${env}` : oc.cmd(id)) };

test('fix pushed, not on staging: merge it again, not "fix it"', () => {
  const step = { id: 'remerge', kind: 'remind', env: 'STG', branch: 'staging', behind: 2, text: [{ t: 'x' }], command: '/open staging' };
  const p = taskProgress(stgWith('behind', { have: 1, total: 3, behind: 2, workAt: NOW - H }, {}, step), rules, askCmd);
  assert.equal(p.items[0].id, 'remerge');
  assert.match(words(p.items[0].short), /Fix pushed · 2 new commits not on STG/);
  assert.ok(!p.items.some((x) => x.id === 'qaFix' || x.id === 'qaTesting'));
  assert.equal(p.phases.find((x) => x.id === 'stg').steps[1].st, 'w');
});

test('fix merged, deploying → wait; deployed → ask QA with the command of that environment', () => {
  const c = { have: 3, total: 3, behind: 0, workAt: NOW - 2 * H };
  let p = taskProgress(stgWith('wait', c), rules, askCmd);
  assert.equal(p.items[0].id, 'fixDeploying');
  p = taskProgress(stgWith('on', c, { since: NOW - H }), rules, askCmd);
  assert.deepEqual([p.items[0].id, p.items[0].command, p.items[0].env, p.items[0].kind], ['askQa', '/ask-qa ABC-1 STG', 'STG', 'action']);
  assert.match(words(p.items[0].short), /Fix on STG · all 3 commits · ask QA to test again/);
});

test('no commit since the failure: still "fix it"', () => {
  const p = taskProgress(stgWith('on', { have: 3, total: 3, behind: 0, workAt: NOW - 9 * H }, { since: NOW - 8 * H }), rules, askCmd);
  assert.equal(p.items[0].id, 'qaFix');
});

test('commits missing with no QA failure: one line, a plain reminder', () => {
  const step = { id: 'remerge', kind: 'remind', env: 'STG', branch: 'staging', behind: 1, text: [{ t: 'x' }], command: '/open staging' };
  const p = taskProgress(onStg({ deploy: { cells: [{ ...cell('STG', 'staging', 'behind'), commits: { have: 1, total: 2, behind: 1, workAt: NOW } }], step } }), rules, askCmd);
  assert.deepEqual(p.items.map((x) => [x.id, x.kind]), [['remerge', 'remind']]);
  assert.equal(words(p.items[0].short), '1 new commit not on STG');
});

test('team chat: where it was posted, how many PRs were not', () => {
  const at = Date.UTC(2026, 0, 5);
  const asked = { asks: [{ at, to: 'dev thread', post: { room: 'dev', thread: { short: 'Deploy 31/12' } } }] };
  const line = (p) => p.items[0].short.map((x) => x.t || '@').join('');
  const next = { id: 'askReview', kind: 'action', chat: 'dev', text: [{ t: 'x' }] };
  let p = taskProgress(t({ status: 'Ready for Prod', hasBranch: true, prs: [pr({})], next }), rules, o);
  assert.equal(line(p), 'Not posted in dev yet');
  assert.equal(p.items[0].label, 'Post PR');
  p = taskProgress(t({ status: 'Ready for Prod', hasBranch: true, prs: [pr({ ...asked }), pr({ number: 9 })], next }), rules, o);
  assert.equal(line(p), '1 of 2 PRs posted');
  p = taskProgress(t({ status: 'Ready for Prod', hasBranch: true, prs: [pr({ ...asked })] }), rules, o);
  assert.match(line(p), /^Posted in Deploy 31\/12 ·@ · 0 of \d approvals?$/);
});
