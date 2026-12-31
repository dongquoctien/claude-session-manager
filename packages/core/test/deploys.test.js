import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  worstState, keyDates, ancestorsIn, runOf, workflowsOf, matchesWorkflow, envCell, prodCell, droppedKeys, deployReader,
  keyFinder, normalizeSettings, buildFirstCommand,
} from '../src/index.js';

const finder = keyFinder(['ABC']);
const H = 3600_000;
const c = (oid, msg, at, ...parents) => ({ oid, msg, at, parents });
const run = (o) => ({ id: 1, wf: 1, name: 'deploy-dev web', title: 'deploy-dev web', status: 'completed', conclusion: 'success', sha: 'x', created: 0, queued: 0, updated: 0, url: '', ...o });

test('worstState: the most pressing state of several repos', () => {
  assert.equal(worstState(['on', 'none']), 'on');
  assert.equal(worstState(['on', 'gone', 'wait']), 'gone');
  assert.equal(worstState(['on', 'fail', 'gone']), 'fail');
  assert.equal(worstState([]), 'none');
});

test('keyDates: the newest commit naming each key, and PR heads', () => {
  const list = [
    c('a1', "Merge branch 'ABC-1-login' into develop", 10),
    c('a2', 'ABC-1: fix the button', 30),
    c('a3', 'ABC-2 rename (#12)', 20),
    c('a4', 'no key here, UTF-8 and SHA-256', 40),
    c('a5', 'work on a stacked branch', 50),
  ];
  assert.deepEqual(keyDates(list, finder), { 'ABC-1': 30, 'ABC-2': 20 });
  assert.deepEqual(keyDates(list, finder, new Map([['a5', ['ABC-3']]])), { 'ABC-1': 30, 'ABC-2': 20, 'ABC-3': 50 });
  assert.deepEqual(keyDates(list, null), {});
});

test('ancestorsIn: what a build reaches inside the branch-only commits', () => {
  // m = a merge of b (work) into a; c came after the build.
  const list = [c('a', 'one', 1, 'base'), c('b', 'ABC-7 work', 2, 'base'), c('m', 'merge', 3, 'a', 'b'), c('n', 'ABC-8 later', 4, 'm')];
  assert.deepEqual(ancestorsIn(list, 'm').map((x) => x.oid).sort(), ['a', 'b', 'm']);
  assert.deepEqual(ancestorsIn(list, 'n').map((x) => x.oid).sort(), ['a', 'b', 'm', 'n']);
  assert.deepEqual(ancestorsIn(list, 'zzz'), []);
});

test('runOf / workflowsOf: one workflow per id, its newest successful run', () => {
  const r = runOf({ id: 9, workflow_id: 5, name: 'release api v1.2.0', display_title: 'release api v1.2.0', status: 'completed', conclusion: 'success', head_sha: 'abc', created_at: '2026-12-20T10:00:00Z', run_started_at: '2026-12-20T10:05:00Z', updated_at: '2026-12-20T10:20:00Z', html_url: 'https://github.com/o/app/actions/runs/9' });
  assert.equal(r.wf, 5);
  assert.equal(r.queued, Date.parse('2026-12-20T10:00:00Z'));
  assert.equal(r.created, Date.parse('2026-12-20T10:05:00Z'));
  assert.equal(runOf({ id: 1 }), null);
  assert.equal(runOf({ id: 1, head_sha: 'a', html_url: 'https://evil.example/x' }).url, '');
  assert.ok(matchesWorkflow('Deploy-DEV web', ['deploy-dev']), 'case does not matter');
  assert.ok(!matchesWorkflow('deploy-test web', ['deploy-dev']));
  const runs = [
    run({ id: 1, wf: 5, name: 'release api v1.1.0', created: 1, conclusion: 'success' }),
    run({ id: 2, wf: 5, name: 'release api v1.2.0', created: 3, conclusion: 'failure' }),
    run({ id: 3, wf: 5, name: 'release api latest', created: 2, conclusion: 'success' }),
    run({ id: 4, wf: 6, name: 'release web', created: 2, status: 'in_progress', conclusion: null }),
    run({ id: 5, wf: 7, name: 'Lint', created: 2 }),
  ];
  const ws = workflowsOf(runs, ['release']);
  assert.equal(ws.length, 2);
  const api = ws.find((w) => w.ok && w.ok.wf === 5);
  assert.equal(api.ok.id, 3);
  assert.equal(api.name, 'release api latest');
  assert.deepEqual(api.runs.map((x) => x.id), [2, 3, 1]);
  assert.equal(ws.find((w) => w.name === 'release web').ok, null);
});

test('envCell: deployed with its last change, an older one, deploying, failing, waiting', () => {
  const ok = run({ updated: 50 * H, created: 49 * H });
  const base = { newest: 40 * H, lost: null, inMaster: false, configured: true };
  let x = envCell({ ...base, workflows: [{ name: 'deploy-dev web', ok, runs: [ok], has: 40 * H }] });
  assert.equal(x.state, 'on');
  assert.equal(x.at, 50 * H);
  assert.deepEqual(x.latest, ['deploy-dev web']);
  // The build has an older commit of the task only, a run started after it is going.
  const going = run({ id: 2, status: 'in_progress', conclusion: null, created: 41 * H });
  x = envCell({ ...base, workflows: [{ name: 'deploy-dev web', ok, runs: [going, ok], has: 30 * H }] });
  assert.equal(x.state, 'run');
  assert.deepEqual(x.older, ['deploy-dev web']);
  // Every run since its last change failed.
  const f1 = run({ id: 3, conclusion: 'failure', created: 41 * H });
  const f2 = run({ id: 4, conclusion: 'cancelled', created: 42 * H });
  x = envCell({ ...base, workflows: [{ name: 'stg pipeline', ok: run({ updated: 20 * H, created: 19 * H }), runs: [f2, f1], has: null }] });
  assert.equal(x.state, 'fail');
  assert.equal(x.failing.n, 2);
  assert.equal(x.failing.since, 41 * H);
  assert.equal(x.failing.last.id, 4);
  // Nothing ran since.
  x = envCell({ ...base, workflows: [{ name: 'deploy-dev web', ok: run({ created: 10 * H }), runs: [run({ created: 10 * H })], has: null }] });
  assert.equal(x.state, 'wait');
  // No deploy workflows set up: merged only.
  assert.equal(envCell({ ...base, configured: false, workflows: [] }).state, 'in');
});

test('envCell: not on the branch — removed by a reset, in the release branch, or never there', () => {
  const lost = { at: 5 * H, by: 'lead', since: 1 * H };
  const old = run({ updated: 4 * H });
  let x = envCell({ newest: null, lost, inMaster: false, configured: true, workflows: [{ name: 'w', ok: old, runs: [old], has: 2 * H }] });
  assert.equal(x.state, 'gone');
  assert.equal(x.stillRuns, true, 'a build from before the reset still has it');
  assert.equal(envCell({ newest: null, lost, inMaster: true, configured: true, workflows: [] }).state, 'master');
  assert.equal(envCell({ newest: null, lost: null, inMaster: false, configured: true, workflows: [] }).state, 'none');
});

test('prodCell: merged before a run started → in that build', () => {
  const ok = run({ name: 'release api', queued: 20 * H, created: 20 * H, updated: 21 * H });
  const merged = { number: 4, sha: 'm', at: 10 * H };
  let x = prodCell({ merged, configured: true, workflows: [{ name: 'release api', ok, runs: [ok], has: true }] });
  assert.equal(x.state, 'on');
  assert.equal(x.at, 21 * H);
  x = prodCell({ merged: { ...merged, at: 30 * H }, configured: true, workflows: [{ name: 'release api', ok, runs: [ok], has: false }] });
  assert.equal(x.state, 'wait');
  const going = run({ id: 7, status: 'queued', conclusion: null, created: 31 * H });
  x = prodCell({ merged: { ...merged, at: 30 * H }, configured: true, workflows: [{ name: 'release api', ok, runs: [going, ok], has: false }] });
  assert.equal(x.state, 'run');
  assert.equal(prodCell({ merged: null, configured: true, workflows: [] }).state, 'none');
  assert.equal(prodCell({ merged, configured: false, workflows: [] }).state, 'in');
});

test('droppedKeys: what a reset took out and the branch does not have again', () => {
  const dropped = [c('x1', "Merge branch 'ABC-5-a' into develop", 3 * H), c('x2', 'ABC-5 more', 5 * H), c('x3', "Merge branch 'ABC-6-b' into develop", 4 * H)];
  assert.deepEqual(droppedKeys(dropped, { 'ABC-6': 9 * H }, finder), { 'ABC-5': { since: 3 * H } });
  assert.deepEqual(droppedKeys(dropped, {}, null), {});
});

test('settings: deploy environments are checked, the "merge it again" command takes {branch}', () => {
  const s = normalizeSettings({
    rules: { masterBranch: 'main' },
    deploys: {
      envs: [
        { name: 'DEV', branch: 'develop', workflows: ['deploy-dev', ' ', 'dev pipeline'] },
        { name: 'STG', branch: 'staging', workflows: 'deploy-test, stg pipeline' },
        { name: 'dev', branch: 'other', workflows: [] }, // same name
        { name: 'X', branch: 'develop', workflows: [] }, // same branch
        { name: 'bad name with spaces!', branch: 'b', workflows: [] },
        { name: 'Q', branch: 'a;b', workflows: [] },
        { name: 'PROD', branch: 'main', workflows: ['release'] },
        { name: 'E4', branch: 'e4', workflows: [] },
        { name: 'E5', branch: 'e5', workflows: [] },
      ],
      remerge: '/open-pr-to {branch}',
      every: 999,
    },
  });
  assert.deepEqual(s.deploys.envs.map((e) => e.name), ['DEV', 'STG', 'PROD', 'E4']);
  assert.deepEqual(s.deploys.envs[0].workflows, ['deploy-dev', 'dev pipeline']);
  assert.deepEqual(s.deploys.envs[1].workflows, ['deploy-test', 'stg pipeline']);
  assert.equal(s.deploys.every, 60);
  assert.deepEqual(normalizeSettings({}).deploys, { envs: [], remerge: '', askQa: '', services: [], every: 5, chat: '', zones: [], affects: [] });
  assert.equal(normalizeSettings({ deploys: { remerge: '/x "$(rm)"' } }).deploys.remerge, '');

  assert.equal(buildFirstCommand(s, { kind: 'rule', id: 'remerge', key: 'ABC-1', branch: 'staging' }, 'ABC-1'), '/open-pr-to staging');
  assert.equal(buildFirstCommand(s, { kind: 'rule', id: 'remerge', key: 'ABC-1', branch: 'nope' }, 'ABC-1'), null, 'only an environment branch');
  const k = normalizeSettings({ ...s, deploys: { ...s.deploys, remerge: '/merge-again {key} {branch}' } });
  assert.equal(buildFirstCommand(k, { kind: 'rule', id: 'remerge', key: 'ABC-1', branch: 'develop' }, 'ABC-1'), '/merge-again ABC-1 develop');
  assert.equal(buildFirstCommand(normalizeSettings({}), { kind: 'rule', id: 'remerge', key: 'ABC-1', branch: 'develop' }, 'ABC-1'), null);
});

/** A fake gh: GraphQL by query text, REST by path. */
function fakeGh(answer) {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push(args);
    const out = answer(args);
    if (out instanceof Error) cb(out, '', out.message);
    else cb(null, JSON.stringify(out), '');
  };
  return { calls, execFile };
}

test('deployReader: heads in one query, commits newest page first, runs and force pushes', async () => {
  const pages = [
    { aheadBy: 3, status: 'DIVERGED', commits: { pageInfo: { hasPreviousPage: true, startCursor: 'C1' }, nodes: [{ oid: 'n2', messageHeadline: 'ABC-2 b', committedDate: '2026-12-20T10:00:00Z', parents: { nodes: [{ oid: 'n1' }] } }, { oid: 'n3', messageHeadline: 'ABC-3 c', committedDate: '2026-12-21T10:00:00Z', parents: { nodes: [{ oid: 'n2' }] } }] } },
    { aheadBy: 3, status: 'DIVERGED', commits: { pageInfo: { hasPreviousPage: false, startCursor: 'C0' }, nodes: [{ oid: 'n1', messageHeadline: 'ABC-1 a', committedDate: '2026-12-19T10:00:00Z', parents: { nodes: [{ oid: 'm0' }] } }] } },
  ];
  const gh = fakeGh((args) => {
    const q = args.find((a) => a.startsWith('query=')) || '';
    const path = args.find((a) => a.startsWith('repos/')) || '';
    if (q.includes('target { oid }')) return { data: { r0: { b0: { target: { oid: 'h-dev' } }, b1: null } } };
    if (q.includes('compare(headRef')) return { data: { repository: { ref: { compare: args.includes('before=C1') ? pages[1] : pages[0] } } } };
    if (path.includes('/actions/runs')) return { workflow_runs: [{ id: 1, workflow_id: 2, name: 'deploy-dev web', status: 'completed', conclusion: 'success', head_sha: 'n3', created_at: '2026-12-21T11:00:00Z', updated_at: '2026-12-21T11:10:00Z' }] };
    if (path.includes('/activity')) return [{ timestamp: '2026-12-15T07:48:00Z', actor: { login: 'lead' }, before: 'aaaaaaa1', after: 'bbbbbbb2' }, { timestamp: 'x', before: 'nope' }];
    return new Error('unexpected');
  });
  const r = await deployReader({ repos: ['o/app'] }, { execFile: gh.execFile });
  assert.equal(r.error, null);
  const heads = await r.heads([{ repo: 'o/app', branch: 'develop' }, { repo: 'o/app', branch: 'staging' }, { repo: 'bad; repo', branch: 'x' }]);
  assert.equal(heads.get('o/app|develop'), 'h-dev');
  assert.equal(heads.get('o/app|staging'), null);
  assert.equal(heads.size, 2);
  const cmp = await r.compare('o/app', 'main', 'develop');
  assert.deepEqual(cmp.commits.map((x) => x.oid), ['n2', 'n3', 'n1']);
  assert.equal(cmp.truncated, false);
  assert.deepEqual(cmp.commits[0].parents, ['n1']);
  assert.equal(await r.compare('o/app', 'main', 'not a branch;'), null);
  const runs = await r.runs('o/app', 'develop');
  assert.equal(runs[0].sha, 'n3');
  assert.ok(gh.calls.some((a) => a.includes('repos/o/app/actions/runs?branch=develop&per_page=100&exclude_pull_requests=true')));
  const pushes = await r.forcePushes('o/app', 'develop');
  assert.deepEqual(pushes, [{ at: Date.parse('2026-12-15T07:48:00Z'), by: 'lead', before: 'aaaaaaa1', after: 'bbbbbbb2' }]);
  // Text in the query only ever comes from checked repo and branch names.
  assert.ok(gh.calls.every((a) => !a.join(' ').includes('bad; repo')));
});

test('aheadOfReset: out of develop while on staging needs no new merge; a staging reset always matters', async () => {
  const { aheadOfReset } = await import('../src/deploys.js');
  const dev = { branch: 'develop', state: 'gone' };
  const stg = (state) => ({ branch: 'staging', state });
  const prod = { branch: 'main', release: true, state: 'none' };
  assert.equal(aheadOfReset(dev, [dev, stg('on'), prod], [], 'develop'), true, 'deployed on staging');
  assert.equal(aheadOfReset(dev, [dev, stg('wait'), prod], [], 'develop'), true, 'merged into staging, not deployed yet');
  assert.equal(aheadOfReset(dev, [dev, stg('none'), prod], [], 'develop'), false, 'not on staging');
  assert.equal(aheadOfReset(dev, [dev, stg('none')], [{ kind: 'batch' }], 'develop'), true, 'In Batch in the sheet');
  assert.equal(aheadOfReset(dev, [dev, stg('none')], [{ kind: 'selected' }], 'develop'), false, '"Selected" only waits for a batch');
  assert.equal(aheadOfReset(stg('gone'), [dev, stg('gone')], [{ kind: 'batch' }], 'develop'), false, 'a staging reset');
});
