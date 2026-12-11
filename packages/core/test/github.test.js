import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrs, fetchMyPrs, ghStatus, ghAccounts } from '../src/github.js';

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

test('fetchMyPrs with a login: that account\'s token from gh goes to every search as GH_TOKEN, and nowhere else', async () => {
  const TOKEN = 'gho_FAKE_token_for_the_test';
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push({ args, env: opts.env || null });
    if (args[0] === 'auth' && args[1] === 'token') return cb(null, `${TOKEN}\n`, '');
    if (args.some((x) => /is:open/.test(x))) return cb(null, JSON.stringify(sample), '');
    return cb(null, JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [] } } }), '');
  };
  const r = await fetchMyPrs({ repos: ['o/r'], projectKeys: ['ELS', 'DBZ'], login: 'work-me' }, { execFile });
  assert.equal(r.ok, true);
  assert.equal(r.login, 'work-me');
  assert.deepEqual(calls[0].args, ['auth', 'token', '--hostname', 'github.com', '--user', 'work-me']);
  const searches = calls.slice(1);
  assert.equal(searches.length, 2);
  assert.ok(searches.every((c) => c.env && c.env.GH_TOKEN === TOKEN), 'every search runs as that account');
  assert.ok(searches.every((c) => !c.args.some((a) => a.includes(TOKEN))), 'never on the command line');
  assert.ok(!JSON.stringify(r).includes(TOKEN), 'never in the result');
});

test('fetchMyPrs with a login gh has no sign-in for: signedOut, no search; a malformed login is ignored', async () => {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push(args);
    if (args[0] === 'auth') { const e = new Error('exit 1'); return cb(e, '', 'no oauth token found for github.com account gone'); }
    return cb(null, JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [] } } }), '');
  };
  const r = await fetchMyPrs({ repos: ['o/r'], projectKeys: ['ELS'], login: 'gone' }, { execFile });
  assert.equal(r.ok, false);
  assert.equal(r.signedOut, true);
  assert.match(r.error, /not signed in as gone: run gh auth login and sign in as gone/);
  assert.equal(calls.length, 1, 'no search without the token');
  calls.length = 0;
  const ok = await fetchMyPrs({ repos: ['o/r'], projectKeys: ['ELS'], login: 'bad login; x' }, { execFile });
  assert.equal(ok.ok, true);
  assert.ok(calls.every((a) => a[0] === 'api'), 'the active account, as without a login');
});

test('ghAccounts / ghStatus: the accounts gh is signed in with (no tokens asked for)', async () => {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push(args);
    if (args[0] === 'auth') return cb(null, JSON.stringify({ hosts: { 'github.com': [
      { active: true, login: 'work-me', state: 'success', tokenSource: 'keyring' },
      { active: false, login: 'home-me', state: 'success', tokenSource: 'keyring' },
      { active: false, login: 'old-me', state: 'error' },
      { login: 'bad login' },
    ] } }), '');
    return cb(null, 'work-me\n', '');
  };
  assert.deepEqual(await ghAccounts({ execFile }), [
    { login: 'work-me', active: true, ok: true }, { login: 'home-me', active: false, ok: true }, { login: 'old-me', active: false, ok: false },
  ]);
  assert.ok(!calls.flat().includes('--show-token'));
  const st = await ghStatus({ execFile });
  assert.equal(st.login, 'work-me');
  assert.equal(st.accounts.length, 3);
  // gh too old for --json: no accounts, still signed in
  const old = (cmd, args, opts, cb) => (args[0] === 'auth' ? cb(new Error('unknown flag: --json'), '', 'unknown flag: --json') : cb(null, 'me\n', ''));
  assert.deepEqual(await ghStatus({ execFile: old }), { installed: true, signedIn: true, login: 'me', accounts: [] });
});
