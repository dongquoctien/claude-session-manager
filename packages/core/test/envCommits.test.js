import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchWork, isThere, isCopyBranch, workBranchesOf, isQuiet, neededWorkflows, envCell, normalizeSettings, buildFirstCommand, buildBatchCommand, threadIdOf } from '@csm/core';

const c = (oid, msg, au, diff = '+1-0', at = au, parents = ['p']) => ({ oid, msg, au, at, diff, parents });
const hows = (m) => m.map((x) => x.how);

test('matchWork: same commit, cherry-pick, same first line, not there; merges left out', () => {
  const work = [c('a', 'ABC-1 one', 10), c('b', 'ABC-1 two', 20), c('d', 'note', 30, '+9-4'), c('f', 'ABC-1 fix', 40), c('m', 'Merge main', 50, '', 50, ['x', 'y'])];
  const env = [c('a', 'ABC-1 one', 10), c('b2', 'ABC-1 two', 20, '+1-0', 25), c('d2', 'note', 31, '+5-4'), c('z', 'ABC-9 other', 41), c('m2', 'Merge main', 50, '', 50, ['x', 'y'])];
  const m = matchWork(work, env);
  assert.deepEqual(hows(m), ['sha', 'pick', 'msg', null]);
  assert.deepEqual(m.filter((x) => !isThere(x)).map((x) => x.w.oid), ['f']);
});

test('matchWork: amended after it was copied is not there; copied after a conflict is', () => {
  const amended = matchWork([c('a2', 'ABC-1 one', 10, '+5-2', 99)], [c('a1', 'ABC-1 one', 10, '+3-2', 50)]);
  assert.deepEqual(hows(amended), ['changed']);
  assert.equal(isThere(amended[0]), false);
  assert.deepEqual(hows(matchWork([c('a', 'ABC-1 one', 10, '+5-2', 40)], [c('e', 'ABC-1 one', 10, '+3-2', 50)])), ['pick']);
});

test('matchWork: one environment commit stands for one work commit only', () => {
  assert.deepEqual(hows(matchWork([c('a', 'fix', 10), c('b', 'fix', 20)], [c('x', 'fix', 10)])), ['pick', null]);
});

test('workBranchesOf: the open PR to the release branch; a copy branch never; released = none', () => {
  const o = { release: 'main', branches: ['develop', 'staging', 'main'] };
  const p = (number, base, head, state = 'OPEN') => ({ repo: 'o/app', number, base, head, state });
  assert.ok(isCopyBranch('ABC-1-x-staging', o.branches));
  assert.deepEqual(workBranchesOf([p(1, 'develop', 'ABC-1-x-develop', 'MERGED'), p(2, 'main', 'ABC-1-x')], 'O/App', o), ['ABC-1-x']);
  assert.deepEqual(workBranchesOf([p(1, 'main', 'ABC-1-x', 'MERGED'), p(2, 'staging', 'ABC-1-x', 'MERGED')], 'o/app', o), []);
  assert.deepEqual(workBranchesOf([p(1, 'develop', 'ABC-1-x', 'MERGED')], 'o/app', o), ['ABC-1-x']);
  assert.deepEqual(workBranchesOf([p(1, 'main', 'ABC-1-x')], 'o/web', o), []);
});

test('isQuiet / neededWorkflows: notes ask for nothing, a folder asks for its services', () => {
  const services = [{ folder: 'web-api', runs: ['in', 'batch'] }, { folder: 'hotel', runs: ['hotel'] }];
  assert.ok(isQuiet(['work/PLAN.md'], []));
  assert.ok(isQuiet(['work/x.png', 'README.md'], services, ['web-api/A.java']));
  assert.ok(!isQuiet(['web-api/A.java', 'work/x.md'], services, ['web-api/A.java']));
  assert.ok(!isQuiet(['pom.xml'], services, ['web-api/A.java']), 'a build file at the top can change any service');
  assert.ok(!isQuiet(['src/a.js'], services, ['src/a.js']), 'a repo no service is set for');
  assert.ok(!isQuiet(null, services));
  const names = ['deploy app-in', 'deploy app-batch', 'deploy app-hotel'];
  assert.deepEqual(neededWorkflows(['web-api/A.java', 'work/x.md'], services, names), names.slice(0, 2));
  assert.equal(neededWorkflows(['common/B.java'], services, names), null);
});

test('envCell: on only when every service it needs has it; behind keeps what it was', () => {
  const run = (o) => ({ id: 1, status: 'completed', conclusion: 'success', created: 0, queued: 0, updated: 0, url: '', ...o });
  const ok = run({ created: 20, queued: 20, updated: 25 });
  const old = run({ created: 5, queued: 5, updated: 8 });
  const w = (name, has, r, need) => ({ name, ok: r, runs: [r], has, need });
  const base = { newest: 10, lost: null, inMaster: false, configured: true };
  assert.equal(envCell({ ...base, workflows: [w('in', 10, ok, true), w('hotel', null, old, false)] }).state, 'on');
  const half = envCell({ ...base, workflows: [w('in', 10, ok, true), w('batch', null, old, true)] });
  assert.equal(half.state, 'wait');
  assert.deepEqual(half.lacking, ['batch']);
  assert.equal(envCell({ ...base, workflows: [w('in', 10, ok), w('batch', null, old)] }).state, 'on', 'no service set up: any deploy counts');
  const b = envCell({ ...base, workflows: [w('in', 10, ok)], missing: 2 });
  assert.deepEqual([b.state, b.was, b.since], ['behind', 'on', 25]);
  assert.equal(envCell({ ...base, inMaster: true, workflows: [w('in', 10, ok)], missing: 2 }).state, 'on');
});

test('batch commands: only keys and choices, words of an empty choice left out', () => {
  const s = normalizeSettings({
    projectKeys: ['ABC'],
    rules: { commands: { prPost: '/ask-review {key}' } },
    batch: { post: '/ask-review {keys} {rebase} {where}', sections: ['Test evidence'] },
    deploys: { envs: [{ name: 'STG', branch: 'staging', workflows: ['x'] }], askQa: '/ask-qa {key} {env}', services: [{ folder: '/web-api/', runs: ['in'] }, { folder: '../x', runs: ['in'] }, { folder: 'y', runs: [] }] },
  });
  assert.deepEqual(s.deploys.services, [{ folder: 'web-api', runs: ['in'] }]);
  assert.deepEqual(s.batch.sections, ['Test evidence']);
  assert.equal(buildBatchCommand(s, { id: 'post', keys: ['ABC-1', 'ABC-2', 'ABC-1'] }), '/ask-review ABC-1 ABC-2');
  const id = 'a'.repeat(64);
  assert.equal(buildBatchCommand(s, { id: 'post', keys: ['ABC-1'], rebase: true, thread: id }), `/ask-review ABC-1 --rebase --thread=${id}`);
  assert.equal(buildBatchCommand(s, { id: 'post', keys: ['ABC-1'], room: true }), '/ask-review ABC-1 --room');
  assert.equal(buildBatchCommand(s, { id: 'post', keys: ['ABC-1'], thread: 'x; rm' }), null);
  assert.equal(buildBatchCommand(s, { id: 'post', keys: ['nope'] }), null);
  assert.equal(buildBatchCommand(s, { id: 'askQa', keys: ['ABC-1', 'ABC-2'], env: 'STG' }), '/ask-qa ABC-1 ABC-2 STG');
  assert.equal(buildBatchCommand(s, { id: 'askQa', keys: ['ABC-1'], env: 'nope' }), null);
  assert.equal(buildFirstCommand(s, { kind: 'rule', id: 'askQa', key: 'ABC-1', env: 'STG' }, 'ABC-1'), '/ask-qa ABC-1 STG');
  assert.equal(buildBatchCommand(s, { id: 'post', keys: Array.from({ length: 13 }, (_, i) => `ABC-${i + 1}`) }), null);
});

test('threadIdOf: the id in a pasted link, never the link', () => {
  const hex = '0123456789abcdef'.repeat(4);
  assert.equal(threadIdOf(`https://chat.example.com/#/room/${'f'.repeat(32)}?m=1#m${hex}`), hex);
  assert.equal(threadIdOf(hex), hex);
  assert.equal(threadIdOf('https://chat.example.com/archives/C1/p1700000000000'), 'p1700000000000');
  assert.equal(threadIdOf(''), null);
  assert.equal(threadIdOf('two words'), null);
});

test('tests and documents are not deployed: such a commit is quiet', () => {
  assert.equal(isQuiet(['web/src/test/java/ATest.java', 'README.md'], [], []), true);
  assert.equal(isQuiet(['web/app/a.spec.ts'], [], []), true);
  assert.equal(isQuiet(['web/src/test/java/ATest.java', 'web/src/main/java/A.java'], [], []), false);
  assert.equal(isQuiet(['web/src/main/java/testing/Contest.java'], [], []), false);
});
