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

test('fetchMyPrs: open PRs in one search, closed ones per repo, newest first, every page', async () => {
  const calls = [];
  const pr = (n, state, base = 'master') => ({ number: n, title: `ELS-${n} x`, url: 'u', isDraft: false, state, headRefName: `ELS-${n}-b`, baseRefName: base, repository: { nameWithOwner: 'o/oh-api' } });
  const execFile = (cmd, args, opts, cb) => {
    calls.push([cmd, args]);
    const q = args.find((x) => x.startsWith('q='));
    const after = (args.find((x) => x.startsWith('after=')) || '').slice(6);
    if (/is:open/.test(q)) return cb(null, JSON.stringify(sample), '');
    // closed, o/oh-api: two pages (the second only with the cursor); o/web: one
    if (/repo:o\/oh-api$/.test(q) && !after) return cb(null, JSON.stringify({ data: { search: { pageInfo: { hasNextPage: true, endCursor: 'C1' }, nodes: [pr(1, 'MERGED'), pr(2, 'CLOSED')] } } }), '');
    if (/repo:o\/oh-api$/.test(q) && after === 'C1') return cb(null, JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false, endCursor: 'C2' }, nodes: [pr(3, 'MERGED', 'develop')] } } }), '');
    return cb(null, JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [] } } }), '');
  };
  const r = await fetchMyPrs({ repos: ['o/oh-api', 'bad repo; rm', 'o/web'], projectKeys: ['ELS', 'DBZ'] }, { execFile });
  assert.equal(r.ok, true);
  assert.deepEqual(r.prs.map((p) => p.number).sort((x, y) => x - y), [1, 2, 3, 7, 1866, 1890]);
  assert.ok(calls.every(([cmd, args]) => cmd === 'gh' && args[0] === 'api' && args[1] === 'graphql'));
  assert.ok(!calls.some(([, args]) => args.some((x) => /mutation/.test(x))));
  const qs = calls.map(([, args]) => args.find((x) => x.startsWith('q=')));
  assert.equal(qs.filter((q) => /is:open/.test(q)).length, 1);
  assert.match(qs.find((q) => /is:open/.test(q)), /^q=is:pr is:open author:@me repo:o\/oh-api repo:o\/web$/);
  const closed = qs.filter((q) => /is:closed/.test(q));
  assert.equal(closed.length, 3, 'oh-api twice (two pages), web once');
  assert.ok(closed.every((q) => /updated:>=\d{4}-\d{2}-\d{2} sort:updated-desc repo:o\/(oh-api|web)$/.test(q)));
  assert.ok(!qs.some((q) => /bad repo/.test(q)));
});

test('fetchMyPrs: a failed page fails the whole fetch (no partial list)', async () => {
  const execFile = (cmd, args, opts, cb) => {
    if (args.some((x) => x.startsWith('after='))) { const e = new Error('rate limited'); return cb(e, '', 'API rate limit exceeded'); }
    if (args.some((x) => /is:open/.test(x))) return cb(null, JSON.stringify(sample), '');
    return cb(null, JSON.stringify({ data: { search: { pageInfo: { hasNextPage: true, endCursor: 'C1' }, nodes: [] } } }), '');
  };
  const r = await fetchMyPrs({ repos: ['o/r'], projectKeys: ['ELS'] }, { execFile });
  assert.equal(r.ok, false);
  assert.deepEqual(r.prs, []);
  assert.match(r.error, /rate limit/);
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
