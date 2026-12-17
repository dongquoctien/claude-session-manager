import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrs, fetchMyPrs, ghStatus, ghAccounts, reviewInfo as reviewInfoOf, parseReviewedPrs, fetchReviewedPrs, parseProbe, probeActivity } from '../src/github.js';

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

test('open PRs: who approved, approvals a push dismissed, and what is still unanswered', async () => {
  const { reviewInfo } = await import('../src/github.js');
  const at = (d, h) => `2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00Z`;
  const node = {
    author: { login: 'Me' },
    reviewDecision: 'REVIEW_REQUIRED',
    labels: { nodes: [{ name: 'VOC' }] },
    reviewRequests: { totalCount: 3 },
    reviews: { nodes: [
      { state: 'APPROVED', submittedAt: at(1, 1), url: 'r1', body: 'Automated review found nothing to fix. <!-- marker -->', author: { __typename: 'User', login: 'alice' } },
      { state: 'DISMISSED', submittedAt: at(2, 1), url: 'r2', body: '', author: { __typename: 'User', login: 'bob' } },
      { state: 'COMMENTED', submittedAt: at(3, 1), url: 'r3', body: 'Old question', author: { __typename: 'User', login: 'carol' } },
      { state: 'COMMENTED', submittedAt: at(4, 1), url: 'r4', body: '', author: { __typename: 'User', login: 'me' } },
      { state: 'COMMENTED', submittedAt: at(5, 1), url: 'r5', body: '**Verdict: needs-attention.**\n\n| Severity | x |', author: { __typename: 'User', login: 'carol' } },
      { state: 'COMMENTED', submittedAt: at(5, 2), url: 'r6', body: '', author: { __typename: 'User', login: 'dave' } },
      { state: 'PENDING', submittedAt: null, url: 'r7', body: 'draft', author: { __typename: 'User', login: 'erin' } },
      { state: 'COMMENTED', submittedAt: at(6, 1), url: 'r8', body: 'Coverage 80%', author: { __typename: 'Bot', login: 'codecov' } },
    ] },
    comments: { nodes: [
      { createdAt: at(2, 2), url: 'c1', body: 'answered already', author: { __typename: 'User', login: 'frank' } },
      { createdAt: at(6, 3), url: 'c2', body: 'One more thing', author: { __typename: 'User', login: 'frank' } },
      { createdAt: at(6, 4), url: 'c3', body: 'deployed', author: { __typename: 'Bot', login: 'ci[bot]' } },
    ] },
    timelineItems: { nodes: [{ createdAt: at(2, 1), previousReviewState: 'APPROVED', review: { author: { login: 'bob' } } }] },
  };
  const r = reviewInfo(node);
  assert.deepEqual(r.labels, ['VOC']);
  assert.equal(r.requested, 3);
  assert.deepEqual(r.approvedBy, ['alice']);
  assert.deepEqual(r.dismissed, { by: ['bob'], at: Date.parse(at(2, 1)) });
  assert.deepEqual(r.toAnswer.map((c) => [c.kind, c.by, c.url]), [['review', 'carol', 'r5']],
    'after my last reply; no bots, no empty or approval bodies, no Conversation comments (frank c2 holds no merge)');
  assert.equal(r.toAnswer[0].text, 'Verdict: needs-attention. Severity x');
  assert.equal(r.lastOtherAt, Date.parse(at(6, 3)), 'a Conversation comment still counts as someone speaking');
  // A note posted from a person's account ("nothing to fix") is not a review to answer.
  const note = { createdAt: at(7, 1), url: 'c4', body: 'Automated pre-merge review found nothing to fix in this PR.\n<!-- review-job draft-clean -->', author: { __typename: 'User', login: 'gina' } };
  assert.deepEqual(reviewInfo({ ...node, comments: { nodes: [...node.comments.nodes, note] } }).toAnswer.map((c) => c.url), ['r5']);
  // My own reply in the Conversation tab answers the review before it.
  const reply = { createdAt: at(5, 3), url: 'c5', body: 'Fixed in abc123', author: { __typename: 'User', login: 'Me' } };
  assert.deepEqual(reviewInfo({ ...node, comments: { nodes: [...node.comments.nodes, reply] } }).toAnswer, []);
  assert.equal(reviewInfo({ ...node, reviewDecision: 'APPROVED' }).dismissed, null, 'still approved: the dismissal does not matter');
  const prs = parsePrs({ data: { search: { nodes: [{ number: 5, title: 't', url: 'u', isDraft: false, state: 'OPEN', headRefName: 'ELS-5-x', baseRefName: 'master', repository: { nameWithOwner: 'o/r' }, ...node }] } } }, ['ELS']);
  assert.equal(prs[0].toAnswer.length, 1);
  assert.equal(parsePrs(sample, ['ELS'])[0].toAnswer, undefined, 'closed-search nodes carry none');
});

test('open PRs: every comment for the PR details, marked blocking / answered / no answer needed', async () => {
  const { reviewInfo } = await import('../src/github.js');
  const at = (d, h) => `2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00Z`;
  const user = (login) => ({ __typename: 'User', login });
  const thread = (o) => ({
    isResolved: o.resolved, path: o.path, line: o.line ?? null, originalLine: o.orig ?? null, resolvedBy: o.resolvedBy ? { login: o.resolvedBy } : null,
    start: { nodes: [{ createdAt: o.at, url: o.url, body: o.body, author: o.author, pullRequestReview: o.review ? { url: o.review } : null }] },
    last: { totalCount: o.count || 1, nodes: [o.last || { createdAt: o.at, url: o.url, author: o.author }] },
  });
  const node = {
    author: { login: 'Me' },
    reviews: { nodes: [
      { state: 'APPROVED', submittedAt: at(1, 1), url: 'r1', body: 'Nothing to fix.', author: user('alice') },
      { state: 'DISMISSED', submittedAt: at(2, 1), url: 'r2', body: '', author: user('bob') },
      { state: 'COMMENTED', submittedAt: at(3, 1), url: 'r3', body: 'Old question', author: user('carol') },
      { state: 'COMMENTED', submittedAt: at(4, 1), url: 'r4', body: '', author: user('me') },
      { state: 'CHANGES_REQUESTED', submittedAt: at(5, 1), url: 'r5', body: '**Verdict: needs-attention.**', author: user('carol') },
      { state: 'COMMENTED', submittedAt: at(5, 2), url: 'r6', body: '', author: user('dave') },
    ] },
    comments: { nodes: [
      { createdAt: at(2, 2), url: 'c1', body: 'answered already', author: user('frank') },
      { createdAt: at(6, 3), url: 'c2', body: 'Nothing to fix on this draft', author: user('frank') },
      { createdAt: at(6, 4), url: 'c3', body: 'deployed', author: { __typename: 'Bot', login: 'ci[bot]' } },
    ] },
    reviewThreads: { nodes: [
      thread({ resolved: false, path: 'src/main/Foo.java', line: 155, at: at(5, 1), url: 't1', body: 'MEDIUM · fix — no test', author: user('carol'), review: 'r5',
        count: 3, last: { createdAt: at(5, 4), url: 't1-3', author: user('Me') } }),
      thread({ resolved: true, resolvedBy: 'dave', path: 'Bar.ts', line: null, orig: 12, at: at(5, 2), url: 't2', body: 'nit: naming', author: user('dave'), review: 'r6' }),
      thread({ resolved: false, path: 'x.sql', at: at(6, 2), url: 't3', body: 'Lint: trailing space', author: { __typename: 'Bot', login: 'linter[bot]' }, review: 'r9' }),
    ] },
  };
  const d = reviewInfo(node).discussion;
  assert.deepEqual(d.map((x) => [x.kind, x.url, x.st]), [
    ['comment', 'c2', 'note'],
    ['thread', 't3', 'blk'],
    ['thread', 't2', 'done'],
    ['review', 'r5', 'blk'],
    ['review', 'r3', 'done'],
    ['comment', 'c1', 'done'],
    ['approval', 'r1', 'note'],
  ], 'newest first; no bots (except a bot thread, which still holds the merge), no empty reviews, nothing of mine');
  const r5 = d.find((x) => x.url === 'r5');
  assert.equal(r5.text, 'Verdict: needs-attention.');
  assert.deepEqual(r5.threads.map((t) => [t.url, t.loc, t.path, t.st, t.replies]), [['t1', 'Foo.java:155', 'src/main/Foo.java', 'blk', 2]],
    'a thread sits inside the review it came with');
  assert.deepEqual(r5.threads[0].reply, { by: 'Me', at: Date.parse(at(5, 4)), url: 't1-3' }, 'a thread: its last comment');
  assert.equal(r5.blocking, true);
  const t2 = d.find((x) => x.url === 't2');
  assert.equal(t2.loc, 'Bar.ts:12', 'an outdated thread keeps its original line');
  assert.equal(t2.resolvedBy, 'dave');
  assert.equal(t2.reply, null, 'nobody answered in it');
  assert.equal(t2.threads, undefined, 'a thread of a review with no summary stands alone');
  // A review or comment: my first review / comment after it.
  assert.deepEqual(d.find((x) => x.url === 'r3').reply, { by: 'me', at: Date.parse(at(4, 1)), url: 'r4', kind: 'review' });
  assert.deepEqual(d.find((x) => x.url === 'c1').reply, { by: 'me', at: Date.parse(at(4, 1)), url: 'r4', kind: 'review' });
  assert.equal(d.find((x) => x.url === 'c2').blocking, false, 'a Conversation comment never blocks');
  // Answering the review keeps it blocking while its thread is unresolved.
  const answered = reviewInfo({ ...node, comments: { nodes: [...node.comments.nodes, { createdAt: at(5, 5), url: 'c9', body: 'done', author: user('Me') }] } }).discussion;
  const r5b = answered.find((x) => x.url === 'r5');
  assert.equal(r5b.st, 'done');
  assert.equal(r5b.reply.url, 'c9');
  assert.equal(r5b.blocking, true, 'its thread still is');
  assert.equal(answered.find((x) => x.url === 'c2').st, 'note', 'a comment after my answer still needs none');
  assert.equal(answered.find((x) => x.url === 'c2').reply, null);
});

test('open PRs: approvals still counted but given before the last push', async () => {
  const { reviewInfo } = await import('../src/github.js');
  const at = (d, h) => Date.parse(`2026-12-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:00:00Z`);
  const iso = (d, h) => new Date(at(d, h)).toISOString();
  const user = (login) => ({ __typename: 'User', login });
  const node = {
    author: { login: 'me' },
    reviewDecision: 'APPROVED',
    reviews: { nodes: [
      { state: 'APPROVED', submittedAt: iso(9, 10), body: '', author: user('alice') },
      { state: 'APPROVED', submittedAt: iso(9, 11), body: '', author: user('bob') },
      { state: 'APPROVED', submittedAt: iso(14, 5), body: '', author: user('carol') },
      { state: 'COMMENTED', submittedAt: iso(14, 6), body: '', author: user('bob') },
    ] },
    pushes: { nodes: [{ createdAt: iso(14, 4) }] },
    commits: { nodes: [{ commit: { committedDate: iso(14, 3) } }] },
  };
  const r = reviewInfo(node);
  assert.deepEqual(r.approvedBy, ['alice', 'bob', 'carol']);
  assert.equal(r.pushedAt, at(14, 4), 'the force push, newer than the rebased head commit');
  assert.deepEqual(r.approvedBefore, [{ by: 'alice', at: at(9, 10) }, { by: 'bob', at: at(9, 11) }], 'a comment after the push is not a new approval');
  // approved again after the push
  const again = { ...node, reviews: { nodes: [...node.reviews.nodes, { state: 'APPROVED', submittedAt: iso(14, 7), body: '', author: user('alice') }] } };
  assert.deepEqual(reviewInfo(again).approvedBefore.map((a) => a.by), ['bob']);
  // no force push: the head commit's time
  const plain = reviewInfo({ ...node, pushes: { nodes: [] }, commits: { nodes: [{ commit: { committedDate: iso(12, 0) } }] } });
  assert.equal(plain.pushedAt, at(12, 0));
  assert.deepEqual(plain.approvedBefore.map((a) => a.by), ['alice', 'bob']);
  // neither: nothing to compare with
  const none = reviewInfo({ ...node, pushes: undefined, commits: undefined });
  assert.equal(none.pushedAt, null);
  assert.deepEqual(none.approvedBefore, []);
});

test('fetchMyPrs openOnly: just the open search', async () => {
  const calls = [];
  const execFile = (cmd, args, opts, cb) => { calls.push(args.find((x) => x.startsWith('q='))); cb(null, JSON.stringify(sample), ''); };
  const r = await fetchMyPrs({ repos: ['o/oh-api', 'o/web'], projectKeys: ['ELS'], openOnly: true }, { execFile });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /is:open/);
});

test('fetchMyPrs: the open search asks for `first` PRs (a number, -F), 100 by default', async () => {
  const ns = [];
  const execFile = (cmd, args, opts, cb) => {
    const i = args.indexOf('-F');
    if (args.some((x) => /is:open/.test(x))) ns.push(i > 0 ? args[i + 1] : null);
    cb(null, JSON.stringify(sample), '');
  };
  await fetchMyPrs({ repos: ['o/r'], projectKeys: ['ABC'], openOnly: true }, { execFile });
  await fetchMyPrs({ repos: ['o/r'], projectKeys: ['ABC'], openOnly: true, first: 27 }, { execFile });
  await fetchMyPrs({ repos: ['o/r'], projectKeys: ['ABC'], openOnly: true, first: 5000 }, { execFile });
  assert.deepEqual(ns, ['n=100', 'n=27', 'n=100']);
});

test('parsePrs: who merged a merged PR; reviewInfo: every approval; a bot\'s thread is marked', () => {
  const merged = parsePrs({ data: { search: { nodes: [
    { number: 3, title: 't', url: 'u', state: 'MERGED', headRefName: 'ABC-3', baseRefName: 'master', mergedAt: '2026-12-16T08:00:00Z', mergedBy: { login: 'lead' }, repository: { nameWithOwner: 'o/r' } },
    { number: 4, title: 't', url: 'u', state: 'CLOSED', headRefName: 'ABC-4', baseRefName: 'master', closedAt: '2026-12-16T08:00:00Z', mergedBy: null, repository: { nameWithOwner: 'o/r' } },
  ] } } }, ['ABC']);
  assert.equal(merged[0].mergedBy, 'lead');
  assert.equal('mergedBy' in merged[1], false);
  const at = (h) => `2026-12-16T${String(h).padStart(2, '0')}:00:00Z`;
  const info = reviewInfoOf({
    author: { login: 'me' },
    reviews: { nodes: [
      { state: 'APPROVED', submittedAt: at(1), url: 'r1', body: '', author: { login: 'alice' } },
      { state: 'APPROVED', submittedAt: at(2), url: 'r2', body: '', author: { login: 'alice' } },
      { state: 'APPROVED', submittedAt: at(3), url: 'r3', body: '', author: { __typename: 'Bot', login: 'ci' } },
    ] },
    reviewThreads: { nodes: [{ isResolved: false, path: 'a/B.java', line: 3, start: { nodes: [{ createdAt: at(4), url: 't1', body: 'lint', author: { __typename: 'Bot', login: 'lint' } }] }, last: { totalCount: 1, nodes: [] } }] },
  });
  assert.deepEqual(info.approvals.map((a) => [a.by, a.url]), [['alice', 'r1'], ['alice', 'r2']]);
  assert.equal(info.discussion.find((d) => d.kind === 'thread').bot, true);
});

const reviewedSample = { data: {
  viewer: { login: 'Me' },
  search: { nodes: [{
    number: 30, title: 'ABC-9 their change', url: 'https://github.com/o/r/pull/30', isDraft: false, state: 'OPEN',
    headRefName: 'ABC-9-x', baseRefName: 'master', headRefOid: 'bbb', repository: { nameWithOwner: 'o/r' },
    author: { login: 'carol' }, labels: { nodes: [{ name: 'backend' }] },
    reviews: { nodes: [
      { submittedAt: '2026-12-15T01:00:00Z', author: { login: 'me' }, commit: { oid: 'aaa0' } },
      { submittedAt: '2026-12-15T03:00:00Z', author: { login: 'me' }, commit: { oid: 'aaa' } },
      { submittedAt: '2026-12-15T04:00:00Z', author: { login: 'dan' }, commit: { oid: 'ccc' } },
    ] },
    reviewThreads: { nodes: [
      { isResolved: true, path: 'src/a/B.java', line: null, originalLine: 9, resolvedBy: { login: 'carol' }, comments: { nodes: [
        { createdAt: '2026-12-15T03:00:00Z', url: 'c1', body: '**[HIGH]** Fix the <b>lock</b>', author: { login: 'me' } },
        { createdAt: '2026-12-15T05:00:00Z', url: 'c2', body: 'Done', author: { __typename: 'User', login: 'carol' } },
        { createdAt: '2026-12-15T05:01:00Z', url: 'c3', body: 'bot note', author: { __typename: 'Bot', login: 'ci' } },
      ] } },
      { isResolved: false, path: 'x', comments: { nodes: [] } },
    ] },
  }, {}] },
} };

test('parseReviewedPrs: threads with their comments, the user\'s last review commit, the viewer', () => {
  const { me, prs } = parseReviewedPrs(reviewedSample, ['ABC']);
  assert.equal(me, 'Me');
  assert.equal(prs.length, 1);
  const p = prs[0];
  assert.equal(p.key, 'ABC-9');
  assert.equal(p.author, 'carol');
  assert.deepEqual(p.labels, ['backend']);
  assert.equal(p.headSha, 'bbb');
  assert.equal(p.myReviewSha, 'aaa', 'the newest review of the user, case-insensitive login');
  assert.equal(p.threads.length, 1, 'a thread with no comment is dropped');
  const t = p.threads[0];
  assert.equal(t.id, 'c1');
  assert.equal(t.loc, 'B.java:9');
  assert.equal(t.resolvedBy, 'carol');
  assert.equal(t.comments[0].text, '[HIGH] Fix the lock');
  assert.deepEqual(t.comments.map((c) => c.bot), [false, false, true]);
});

test('fetchReviewedPrs: the open and the recently merged PRs the user reviewed, not their own; as the chosen account', async () => {
  const TOKEN = 'gho_FAKE_for_reviewed';
  const calls = [];
  const execFile = (cmd, args, opts, cb) => {
    calls.push({ args, env: opts.env || null });
    if (args[0] === 'auth') return cb(null, TOKEN, '');
    cb(null, JSON.stringify(/is:open/.test(args.join(' ')) ? reviewedSample : { data: { viewer: { login: 'Me' }, search: { nodes: [] } } }), '');
  };
  const r = await fetchReviewedPrs({ repos: ['o/r', 'bad; repo'], projectKeys: ['ABC'], login: 'work-me' }, { execFile });
  assert.equal(r.ok, true);
  assert.equal(r.me, 'Me');
  assert.equal(r.prs.length, 1);
  const qs = calls.filter((c) => c.args[0] === 'api').map((c) => c.args.find((x) => x.startsWith('q=')));
  assert.equal(qs.length, 2);
  assert.ok(qs.every((q) => /reviewed-by:@me -author:@me/.test(q) && / repo:o\/r$/.test(q)));
  assert.ok(qs.some((q) => /is:merged .*merged:>=\d{4}-\d{2}-\d{2}/.test(q)));
  assert.ok(calls.filter((c) => c.args[0] === 'api').every((c) => c.env && c.env.GH_TOKEN === TOKEN && !c.args.some((a) => a.includes(TOKEN))));
  assert.ok(!JSON.stringify(r).includes(TOKEN));
  assert.ok(!calls.some((c) => c.args.some((a) => /mutation/.test(a))));
});

test('parseProbe / probeActivity: one cheap search, a fingerprint per PR', async () => {
  const fpNode = (n, o = {}) => ({ number: n, state: 'OPEN', isDraft: false, headRefOid: 'h', reviewDecision: null, repository: { nameWithOwner: 'O/R' },
    reviews: { totalCount: 1 }, comments: { totalCount: 0 }, reviewThreads: { totalCount: 2, nodes: [{ isResolved: true }, { isResolved: false }] }, ...o });
  const data = { data: { viewer: { login: 'me' },
    mine: { issueCount: 2, nodes: [fpNode(1), fpNode(2, { isDraft: true })] },
    rev: { issueCount: 1, nodes: [fpNode(30)] },
    revMerged: { nodes: [{ number: 31, state: 'MERGED', repository: { nameWithOwner: 'o/r' } }] } } };
  const p = parseProbe(data);
  assert.equal(p.me, 'me');
  assert.equal(p.mineCount, 2);
  assert.deepEqual(Object.keys(p.mine), ['o/r#1', 'o/r#2']);
  assert.equal(p.mine['o/r#1'], 'OPEN||h||1|0|2|1');
  assert.notEqual(p.mine['o/r#1'], p.mine['o/r#2']);
  assert.deepEqual(p.revMerged, ['o/r#31']);
  const calls = [];
  const execFile = (cmd, args, opts, cb) => { calls.push(args); cb(null, JSON.stringify(data), ''); };
  const r = await probeActivity({ repos: ['o/r'] }, { execFile });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 1);
  const vars = calls[0].filter((a) => /^(mine|rev|revMerged)=/.test(a));
  assert.deepEqual(vars.map((v) => v.split('=')[0]), ['mine', 'rev', 'revMerged']);
  assert.match(vars[0], /^mine=is:pr is:open author:@me repo:o\/r$/);
  const failing = (cmd, args, opts, cb) => cb(new Error('x'), '', 'API rate limit exceeded');
  const bad = await probeActivity({ repos: ['o/r'] }, { execFile: failing });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /rate limit/);
});
