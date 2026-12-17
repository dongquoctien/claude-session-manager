import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffActivity, groupEvents, notifyKind, pruneEvents, ACTIVITY_KEEP_DAYS } from '../src/ghActivity.js';

const H = 3600_000;
const T0 = Date.parse('2026-12-16T09:00:00Z');

/** One of the user's open PRs, as github.js parsePrs gives it. */
function myPr(over = {}) {
  return {
    repo: 'o/api', number: 12, title: 'ABC-1 Add the thing', url: 'https://github.com/o/api/pull/12',
    base: 'main', head: 'ABC-1-thing', isDraft: false, state: 'OPEN', key: 'ABC-1', labels: [],
    approvals: [], dismissed: null, discussion: [], ...over,
  };
}
/** Another person's PR the user reviewed (github.js parseReviewedPrs). */
function revPr(over = {}) {
  return {
    repo: 'o/api', number: 30, title: 'ABC-9 Their change', url: 'https://github.com/o/api/pull/30',
    base: 'main', head: 'ABC-9-x', isDraft: false, state: 'OPEN', key: 'ABC-9', author: 'carol', labels: [],
    headSha: 'bbb', myReviewSha: 'aaa', threads: [], ...over,
  };
}
const review = (n, by, at, threads = [], st = 'blk') => ({ kind: 'review', by, at, text: `review ${n}`, url: `u/r${n}`, st, reply: null, threads });
const thread = (n, by, at, o = {}) => ({ kind: 'thread', by, at, text: `thread ${n}`, url: `u/t${n}`, loc: 'A.java:3', path: 'src/A.java', st: 'blk', resolvedBy: null, reply: null, replies: 0, ...o });
const rThread = (n, comments, o = {}) => ({ id: `u/rt${n}`, url: `u/rt${n}`, path: 'src/B.java', loc: 'B.java:9', resolved: false, resolvedBy: null, comments, ...o });
const c = (by, at, n, o = {}) => ({ by, bot: false, at, url: `u/c${n}`, text: `comment ${n}`, ...o });

const opts = (now, o = {}) => ({ me: 'Me', now, skipLabels: [], ...o });

test('the first check only takes a snapshot: nothing from before is announced', () => {
  const pr = myPr({ discussion: [review(1, 'bob', T0 - H)], approvals: [{ by: 'dave', at: T0 - H, url: 'u/a1' }] });
  const r = diffActivity(null, { mine: [pr], reviewed: [] }, opts(T0));
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.snap.prs['o/api#12'].facts.sort(), ['a:u/a1', 'c:u/r1']);
  // the same again: still nothing
  const again = diffActivity(r.snap, { mine: [pr], reviewed: [] }, opts(T0 + 2 * 60_000));
  assert.deepEqual(again.events, []);
});

test('a review with its threads, from one person, is one event; what blocks the merge wins', () => {
  const s0 = diffActivity(null, { mine: [myPr()], reviewed: [] }, opts(T0)).snap;
  const pr = myPr({
    discussion: [
      review(2, 'bob', T0 + 60_000, [thread(1, 'bob', T0 + 60_000), thread(2, 'bob', T0 + 60_000)]),
      { kind: 'comment', by: 'erin', at: T0 + 30_000, text: 'nice', url: 'u/k1', st: 'note', reply: null },
    ],
  });
  const { events } = diffActivity(s0, { mine: [pr], reviewed: [] }, opts(T0 + 2 * 60_000));
  assert.equal(events.length, 2);
  const bob = events.find((e) => e.by === 'bob');
  assert.equal(bob.kind, 'comment');
  assert.equal(bob.sub, 'review');
  assert.equal(bob.count, 3);
  assert.equal(bob.blocking, true);
  assert.equal(bob.url, 'u/r2');
  assert.equal(bob.mine, true);
  assert.equal(bob.key, 'ABC-1');
  const erin = events.find((e) => e.by === 'erin');
  assert.equal(erin.sub, 'conv');
  assert.equal(erin.blocking, false);
});

test('approvals, a dismissed approval, and the user’s own comments', () => {
  const s0 = diffActivity(null, { mine: [myPr()], reviewed: [] }, opts(T0)).snap;
  const pr = myPr({
    approvals: [{ by: 'dave', at: T0 + 60_000, url: 'u/a2' }],
    dismissed: { by: ['frank'], at: T0 + 90_000 },
    discussion: [thread(3, 'me', T0 + 60_000, { reply: { by: 'ME', at: T0 + 70_000, url: 'u/t3r' } })],
  });
  const { events } = diffActivity(s0, { mine: [pr], reviewed: [] }, opts(T0 + 2 * 60_000));
  assert.deepEqual(events.map((e) => [e.kind, e.sub, e.by]).sort(), [['approve', 'dismissed', 'frank'], ['approve', null, 'dave']].sort());
});

test('a reply in a thread on the user’s PR, and a thread there resolved by the reviewer', () => {
  const t = thread(4, 'bob', T0 - H);
  const s0 = diffActivity(null, { mine: [myPr({ discussion: [t] })], reviewed: [] }, opts(T0)).snap;
  const pr = myPr({ discussion: [{ ...t, st: 'done', resolvedBy: 'bob', reply: { by: 'bob', at: T0 + 60_000, url: 'u/t4r' } }] });
  const { events } = diffActivity(s0, { mine: [pr], reviewed: [] }, opts(T0 + 2 * 60_000));
  assert.deepEqual(events.map((e) => [e.kind, e.sub, e.by]).sort(), [['comment', 'reply', 'bob'], ['resolve', null, 'bob']]);
  // resolved by the user: nothing
  const own = myPr({ discussion: [{ ...t, st: 'done', resolvedBy: 'me' }] });
  assert.deepEqual(diffActivity(s0, { mine: [own], reviewed: [] }, opts(T0 + 2 * 60_000)).events, []);
});

test('merged: into master by someone else is told; by the user is not; into develop only listed', () => {
  const open = [myPr({ number: 1 }), myPr({ number: 2 }), myPr({ number: 3 })];
  const s0 = diffActivity(null, { mine: open, reviewed: [] }, opts(T0)).snap;
  const merged = (n, base, by) => ({ ...myPr({ number: n, base }), state: 'MERGED', closedAt: T0 + 60_000, mergedBy: by, labels: undefined, discussion: undefined, approvals: undefined });
  const { events } = diffActivity(s0, { mine: [merged(1, 'main', 'lead'), merged(2, 'main', 'me'), merged(3, 'develop', 'lead')], reviewed: [] }, opts(T0 + 2 * 60_000));
  assert.deepEqual(events.map((e) => [e.number, e.kind, e.by]).sort(), [[1, 'merge', 'lead'], [3, 'merge', 'lead']]);
  assert.equal(notifyKind(events.find((e) => e.number === 1), 'main'), 'merge');
  assert.equal(notifyKind(events.find((e) => e.number === 3), 'main'), null, 'develop: in the list only');
});

test('a PR new to the snapshot: only what came after the last check', () => {
  const s0 = diffActivity(null, { mine: [], reviewed: [] }, opts(T0)).snap;
  // merged an hour before the last check: not new; merged after it: new
  const pr = (n, at) => ({ ...myPr({ number: n }), state: 'MERGED', closedAt: at, mergedBy: 'lead' });
  const { events } = diffActivity(s0, { mine: [pr(5, T0 - H), pr(6, T0 + 60_000)], reviewed: [] }, opts(T0 + 2 * 60_000));
  assert.deepEqual(events.map((e) => e.number), [6]);
});

test('a PR the user reviewed: their comment resolved by the author, replies after it', () => {
  const mineC = c('me', T0 - 2 * H, 1);
  const before = revPr({ threads: [rThread(1, [mineC]), rThread(2, [mineC]), rThread(3, [c('zed', T0 - H, 9)])] });
  const s0 = diffActivity(null, { mine: [], reviewed: [before] }, opts(T0)).snap;
  const after = revPr({
    threads: [
      rThread(1, [mineC, c('carol', T0 + 60_000, 2)], { resolved: true, resolvedBy: 'carol' }),
      rThread(2, [mineC, c('ci[bot]', T0 + 60_000, 3, { bot: true })], { resolved: true, resolvedBy: 'carol' }),
      rThread(3, [c('zed', T0 - H, 9)], { resolved: true, resolvedBy: 'carol' }), // not the user's
    ],
  });
  const { events } = diffActivity(s0, { mine: [], reviewed: [after] }, opts(T0 + 2 * 60_000));
  const res = events.find((e) => e.kind === 'resolve');
  assert.equal(res.count, 2, 'two of the user’s threads, one event');
  assert.equal(res.by, 'carol');
  assert.equal(res.mine, false);
  assert.equal(res.author, 'carol');
  assert.equal(res.changesUrl, 'https://github.com/o/api/pull/30/files/aaa..bbb');
  const rep = events.filter((e) => e.kind === 'reply');
  assert.equal(rep.length, 1, 'the bot’s reply is left out');
  assert.equal(rep[0].text, 'comment 2');
  assert.equal(rep[0].quote, 'comment 1');
  // unresolved and resolved again later: told once
  const s1 = diffActivity(s0, { mine: [], reviewed: [after] }, opts(T0 + 2 * 60_000)).snap;
  const reopened = revPr({ threads: [rThread(1, [mineC], { resolved: false })] });
  const s2 = diffActivity(s1, { mine: [], reviewed: [reopened] }, opts(T0 + 4 * 60_000)).snap;
  const again = diffActivity(s2, { mine: [], reviewed: [revPr({ threads: [rThread(1, [mineC], { resolved: true, resolvedBy: 'carol' })] })] }, opts(T0 + 6 * 60_000));
  assert.deepEqual(again.events.filter((e) => e.kind === 'resolve'), []);
});

test('a reviewed PR merged by someone else; by the user it is not told', () => {
  const s0 = diffActivity(null, { mine: [], reviewed: [revPr({ number: 31 }), revPr({ number: 32 })] }, opts(T0)).snap;
  const m = (n, by) => revPr({ number: n, state: 'MERGED', closedAt: T0 + 60_000, mergedBy: by });
  const { events } = diffActivity(s0, { mine: [], reviewed: [m(31, 'lead'), m(32, 'ME')] }, opts(T0 + 2 * 60_000));
  assert.deepEqual(events.map((e) => [e.number, e.kind]), [[31, 'reviewedMerge']]);
});

test('a PR with a skipped label tells nothing, also once merged (no labels then)', () => {
  const pr = myPr({ labels: ['data-fix'] });
  const s0 = diffActivity(null, { mine: [pr], reviewed: [] }, opts(T0, { skipLabels: ['Data-Fix'] })).snap;
  assert.equal(s0.prs['o/api#12'].skip, true);
  const busy = myPr({ labels: ['data-fix'], approvals: [{ by: 'dave', at: T0 + 60_000, url: 'u/a9' }] });
  assert.deepEqual(diffActivity(s0, { mine: [busy], reviewed: [] }, opts(T0 + 60_000, { skipLabels: ['data-fix'] })).events, []);
  const merged = { ...myPr(), labels: undefined, state: 'MERGED', closedAt: T0 + 90_000, mergedBy: 'lead' };
  assert.deepEqual(diffActivity(s0, { mine: [merged], reviewed: [] }, opts(T0 + 2 * 60_000, { skipLabels: ['data-fix'] })).events, []);
});

test('a source not read this time keeps its snapshot; old entries go after 14 days', () => {
  const rv = revPr({ threads: [rThread(1, [c('me', T0 - H, 1)])] });
  const s0 = diffActivity(null, { mine: [myPr()], reviewed: [rv] }, opts(T0)).snap;
  const s1 = diffActivity(s0, { mine: [myPr()], reviewed: null }, opts(T0 + 60_000)).snap;
  assert.ok(s1.prs['o/api#30'], 'kept while the reviewed search failed');
  const later = T0 + (ACTIVITY_KEEP_DAYS + 1) * 86400_000;
  const s2 = diffActivity(s1, { mine: [myPr()], reviewed: [] }, opts(later)).snap;
  assert.equal(s2.prs['o/api#30'], undefined);
  assert.ok(s2.prs['o/api#12']);
});

test('groupEvents keeps merges apart; pruneEvents keeps 14 days, newest first', () => {
  const e = (seq, at, o = {}) => ({ id: `x${seq}`, seq, kind: 'merge', repo: 'o/a', number: seq, by: 'x', at, seenAt: at, count: 1, ...o });
  assert.equal(groupEvents([e(1, 1), e(2, 2, { number: 1 })]).length, 2);
  const now = T0;
  const kept = pruneEvents([e(1, now - 15 * 86400_000), e(2, now - 86400_000), e(3, now)], now);
  assert.deepEqual(kept.map((x) => x.seq), [3, 2]);
});
