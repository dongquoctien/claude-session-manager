import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrs, fetchMyPrs, ghStatus } from '../src/github.js';

const sample = { data: { search: { nodes: [
  { number: 1890, title: 'ELS-5120 fix', url: 'u1', isDraft: true, state: 'OPEN', headRefName: 'ELS-5120-cancel-fee', baseRefName: 'master', reviewDecision: null, repository: { nameWithOwner: 'o/oh-api' }, reviewThreads: { nodes: [{ isResolved: true }] } },
  { number: 1866, title: 'Null region', url: 'u2', isDraft: false, state: 'OPEN', headRefName: 'feature/els-5077-null', baseRefName: 'develop', reviewDecision: 'CHANGES_REQUESTED', repository: { nameWithOwner: 'o/oh-api' }, reviewThreads: { nodes: [{ isResolved: false }, { isResolved: false }, { isResolved: true }] } },
  { number: 7, title: 'DBZ-412 in title only', url: 'u3', isDraft: false, state: 'MERGED', headRefName: 'fix-dates', baseRefName: 'main', reviewDecision: 'APPROVED', repository: { nameWithOwner: 'o/frontend' }, reviewThreads: { nodes: [] } },
  {},
] } } };

test('parsePrs ties each PR to the key in its branch, else its title', () => {
  const prs = parsePrs(sample, ['ELS', 'DBZ']);
  assert.deepEqual(prs.map((p) => p.key), ['ELS-5120', 'ELS-5077', 'DBZ-412']);
  assert.equal(prs[1].unresolved, 2);
  assert.equal(prs[0].isDraft, true);
  assert.equal(prs[2].base, 'main');
});

test('fetchMyPrs: one gh api graphql call, read-only, repos validated', async () => {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => { calls.push([cmd, args]); cb(null, JSON.stringify(sample), ''); };
  const r = await fetchMyPrs({ repos: ['o/oh-api', 'bad repo; rm'], projectKeys: ['ELS'] }, { execFile });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'gh');
  assert.deepEqual(calls[0][1].slice(0, 2), ['api', 'graphql']);
  const q = calls[0][1].find((a) => a.startsWith('q='));
  assert.match(q, /is:pr author:@me updated:>=\d{4}-\d{2}-\d{2} repo:o\/oh-api$/);
  assert.ok(!calls[0][1].some((a) => /mutation/.test(a)));
});

test('no repos -> no call; gh missing -> reported, not thrown', async () => {
  let n = 0;
  const execFile = (c, a, o, cb) => { n++; const e = new Error('spawn gh ENOENT'); e.code = 'ENOENT'; cb(e, '', ''); };
  assert.deepEqual(await fetchMyPrs({ repos: [] }, { execFile }), { ok: true, prs: [] });
  assert.equal(n, 0);
  const r = await fetchMyPrs({ repos: ['o/r'] }, { execFile });
  assert.equal(r.ok, false);
  assert.match(r.error, /not installed/);
  assert.deepEqual(await ghStatus({ execFile }), { installed: false, signedIn: false, error: 'gh is not installed' });
});
