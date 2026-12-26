import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeSettings } from '@csm/core';
import { createCommentService } from '../src/commentService.js';
import { createServer } from '../src/server.js';

// Jira comments: read with GET (faked here), read by Claude (faked), turned
// into per-task data and activity events. The first pass only takes a snapshot.
const ME = { id: '557058:me', name: 'Dev' };
const KIM = { id: '712020:kim', name: 'Kim' };
const MAX = { id: '712020:max', name: 'Max' };
const H = 3600_000;
const T0 = Date.parse('2026-12-28T10:00:00');

let cfg;
before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-comments-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
});
after(() => { delete process.env.CLAUDE_CONFIG_DIR; });

const settingsOf = (x = {}) => normalizeSettings({
  jiraSite: 'https://x.atlassian.net', projectKeys: ['ABC'],
  comments: { people: [{ id: KIM.id, name: 'Kim', role: 'qa' }, { id: MAX.id, name: 'Max', role: 'planner' }], ...x },
});
const c = (id, by, at, text, mentions = []) => ({ id, by, at, text, mentions });
const dataOf = (updated = 'u1', extra = {}) => ({ tasks: { 'ABC-1': {
  key: 'ABC-1', issue: { key: 'ABC-1', summary: 'Mask e-mails', updated, reporter: MAX }, finished: false,
  runIn: { id: 'sess-1' }, ...extra,
} } });

function setup(o = {}) {
  let clock = o.clock || T0;
  const comments = { 'ABC-1': o.comments || [] };
  const readings = o.readings || {};
  const calls = { fetch: 0, upd: 0, read: [], events: [] };
  const upd = { value: o.updated || 'u1', fail: false };
  const svc = createCommentService({
    taskService: { jiraCred: async () => ({ site: 'https://x.atlassian.net', email: 'e', token: 't' }) },
    activity: { add: (ev) => calls.events.push(...ev) },
    fetchComments: async (_cred, key) => { calls.fetch += 1; return comments[key].map((x) => ({ ...x })); },
    fetchUpdated: async (_cred, keys) => {
      calls.upd += 1;
      if (upd.fail) throw new Error('Jira is down');
      return new Map(keys.map((k) => [k, upd.value]));
    },
    fetchMyself: async () => ME,
    searchUsers: async (_cred, q) => [{ id: '712020:new', name: `Found ${q}` }, { id: ME.id, name: 'Dev' }],
    readComment: async (x) => { calls.read.push(x); return readings[x.text] || null; },
    claudeAvailable: () => o.claude !== false,
    now: () => clock,
    file: path.join(cfg, `store-${Math.random().toString(36).slice(2)}.json`),
  });
  return { svc, comments, readings, calls, upd, tick: (ms) => { clock += ms; } };
}
const r = (x) => ({ result: 'none', ask: 'none', retest: false, env: null, summary: '', how: 'claude', cost: 0.01, ...x });

test('first pass: a snapshot (no events); a new failure later → qaFail, the task gets its round', async () => {
  const k = setup({
    comments: [c('1', ME, T0 - 5 * H, 'ready for your test', [KIM.id])],
    readings: { 'ready for your test': r({ retest: true }) },
  });
  const s = settingsOf();
  await k.svc.read(s, dataOf('u1'));
  assert.equal(k.calls.events.length, 0, 'nothing announced on the first pass');
  assert.equal(k.calls.read.length, 0, "the user's own comment is not read while no failure is open");

  k.tick(H);
  k.comments['ABC-1'].push(c('2', KIM, T0 + 30 * 60_000, 'Verify failed on STG: Send Email', [ME.id]));
  k.readings['Verify failed on STG: Send Email'] = r({ result: 'failed', ask: 'me', env: 'stg', summary: 'Send Email fails' });
  await k.svc.read(s, dataOf('u2'));
  assert.equal(k.calls.read.length, 1);
  assert.equal(k.calls.read[0].role, 'QA');
  assert.equal(k.calls.read[0].author, 'Kim');
  assert.deepEqual(k.calls.events.map((e) => [e.id, e.kind, e.key, e.by, e.text, e.ai]), [['jira:2', 'qaFail', 'ABC-1', 'Kim', 'Send Email fails', true]]);
  assert.equal(k.calls.events[0].url, 'https://x.atlassian.net/browse/ABC-1?focusedCommentId=2');

  const d = dataOf('u2');
  k.svc.attach(d, s, [{ id: 'sess-1', live: null }]);
  const cm = d.tasks['ABC-1'].comments;
  assert.equal(cm.rounds.length, 1);
  assert.equal(cm.rounds[0].result, 'failed');
  assert.equal(cm.rounds[0].env, 'stg');
  assert.equal(cm.fixing, false);
  assert.equal(cm.list[0].state, 'ask');
  assert.equal(cm.open, 1);
  assert.equal(d.comments.on, true);
});

test('fixing: the conversation that did the work is busy, prompted after the failure', async () => {
  const k = setup({ comments: [c('2', KIM, T0 - H, 'Verify failed on STG')], readings: { 'Verify failed on STG': r({ result: 'failed', env: 'stg' }) } });
  const s = settingsOf();
  await k.svc.read(s, dataOf());
  const d = dataOf();
  k.svc.attach(d, s, [{ id: 'sess-1', live: { status: 'busy', promptedAt: T0 - 10 * 60_000 } }]);
  assert.equal(d.tasks['ABC-1'].comments.fixing, true);
  const d2 = dataOf();
  k.svc.attach(d2, s, [{ id: 'sess-1', live: { status: 'busy', promptedAt: T0 - 2 * H } }]);
  assert.equal(d2.tasks['ABC-1'].comments.fixing, false, 'prompted before the failure: not this fix');
});

test("the user's answer closes a question; their re-test request marks the round", async () => {
  const k = setup({
    comments: [
      c('2', KIM, T0 - 3 * H, 'Fails on STG', [ME.id]),
      c('3', ME, T0 - 2 * H, 'Fixed, please verify again'),
    ],
    readings: { 'Fails on STG': r({ result: 'failed', ask: 'me', env: 'stg' }), 'Fixed, please verify again': r({ retest: true }) },
  });
  const s = settingsOf();
  await k.svc.read(s, dataOf());
  assert.equal(k.calls.read.length, 2, "the user's own comment is read after a failure");
  const d = dataOf();
  k.svc.attach(d, s, []);
  const cm = d.tasks['ABC-1'].comments;
  assert.equal(cm.list[0].state, 'answered');
  assert.equal(cm.list[0].answeredAt, T0 - 2 * H);
  assert.equal(cm.rounds[0].retestAt, T0 - 2 * H);
  assert.equal(cm.open, 0);
});

test('a planner asks: an ask with their role, a due time in working hours', async () => {
  const k = setup({ comments: [c('4', MAX, T0 - H, 'Should cancelled rows show it?')], readings: { 'Should cancelled rows show it?': r({ ask: 'me', summary: 'Cancelled rows?' }) } });
  const s = settingsOf({ replyHours: 4 });
  await k.svc.read(s, dataOf());
  const d = dataOf();
  k.svc.attach(d, s, []);
  const it = d.tasks['ABC-1'].comments.list[0];
  assert.equal(it.state, 'ask');
  assert.equal(it.role, 'Planner');
  assert.equal(it.qa, false);
  assert.equal(it.due, T0 - H + 4 * H);
  assert.equal(d.tasks['ABC-1'].comments.rounds.length, 0, "only QA's results are rounds");
});

test('Claude off: the rules — a QA comment "replied", never a failure', async () => {
  const k = setup({ claude: false, comments: [c('5', KIM, T0 - H, 'Verify failed on STG')] });
  const s = settingsOf();
  await k.svc.read(s, dataOf());
  assert.equal(k.calls.read.length, 0);
  const d = dataOf();
  k.svc.attach(d, s, []);
  const it = d.tasks['ABC-1'].comments.list[0];
  assert.equal(it.rules, true);
  assert.equal(it.result, 'none');
  assert.equal(it.state, 'ask');
  assert.equal(it.env, 'stg', 'the environment from its words');
  assert.equal(d.tasks['ABC-1'].comments.rounds.length, 0);
});

test('a failed reading is tried again after an hour; meanwhile the rules', async () => {
  const k = setup({ comments: [c('6', KIM, T0 - H, 'hmm')] });
  const s = settingsOf();
  await k.svc.read(s, dataOf());
  assert.equal(k.calls.read.length, 1);
  await k.svc.read(s, dataOf('u2'));
  assert.equal(k.calls.read.length, 1, 'not again within the hour');
  const d = dataOf('u2');
  k.svc.attach(d, s, []);
  assert.equal(d.tasks['ABC-1'].comments.list[0].rules, true);
  k.tick(2 * H);
  await k.svc.read(s, dataOf('u3'));
  assert.equal(k.calls.read.length, 2);
});

test('comments are read again only when the ticket changed', async () => {
  const k = setup({ comments: [c('7', KIM, T0 - H, 'x')], readings: { x: r({}) } });
  const s = settingsOf();
  await k.svc.read(s, dataOf('u1'));
  await k.svc.read(s, dataOf('u1'));
  assert.equal(k.calls.fetch, 1);
  await k.svc.read(s, dataOf('u2'));
  assert.equal(k.calls.fetch, 2);
  await k.svc.read(s, dataOf('u2'), { force: true });
  assert.equal(k.calls.fetch, 3);
});

/** maybeRead, waiting for the pass it started (if any). */
async function maybe(k, s, d) {
  k.svc.maybeRead(s, d);
  const started = k.svc.isRunning();
  if (started) await k.svc.read(s, d);
  return started;
}

test('when Jira is refreshed (every: 0): a pass when the task data shows a change; Jira not asked', async () => {
  const k = setup({ comments: [c('7', KIM, T0 - H, 'x')], readings: { x: r({}) } });
  const s = settingsOf();
  assert.equal(await maybe(k, s, dataOf('u1')), true);
  k.tick(60_000);
  assert.equal(await maybe(k, s, dataOf('u1')), false, 'nothing changed');
  assert.equal(await maybe(k, s, dataOf('u2')), true);
  assert.equal(k.calls.fetch, 2);
  assert.equal(k.calls.upd, 0);
});

test('every N minutes: its own clock, Jira asked which tickets changed', async () => {
  const k = setup({ comments: [c('7', KIM, T0 - H, 'x')], readings: { x: r({}) } });
  const s = settingsOf({ every: 5 });
  assert.equal(await maybe(k, s, dataOf('old')), true, 'the first pass at once');
  assert.deepEqual([k.calls.upd, k.calls.fetch], [1, 1]);
  k.tick(60_000);
  assert.equal(await maybe(k, s, dataOf('newer')), false, 'not before the 5 minutes, whatever the task data says');
  k.tick(4 * 60_000);
  assert.equal(await maybe(k, s, dataOf('old')), true);
  assert.deepEqual([k.calls.upd, k.calls.fetch], [2, 1], 'Jira says nothing changed: no comments read');
  k.upd.value = 'u2';
  k.tick(5 * 60_000);
  assert.equal(await maybe(k, s, dataOf('old')), true);
  assert.deepEqual([k.calls.upd, k.calls.fetch], [3, 2], 'changed on Jira, though the task data is older');
  k.upd.fail = true;
  k.tick(5 * 60_000);
  assert.equal(await maybe(k, s, dataOf('u3')), true);
  assert.equal(k.calls.fetch, 3, "Jira's answer failed: the task data's updated is used");
  const d = dataOf('u3');
  k.svc.attach(d, s, []);
  assert.equal(d.comments.every, 5);
  assert.equal(d.comments.error, 'Jira is down');
});

test('dismiss: only another person\'s comment in the store; undo takes it back', async () => {
  const k = setup({
    comments: [c('8', KIM, T0 - H, 'q?', [ME.id]), c('9', ME, T0 - 30 * 60_000, 'mine')],
    readings: { 'q?': r({ ask: 'me' }) },
  });
  const s = settingsOf();
  await k.svc.read(s, dataOf());
  assert.equal(await k.svc.dismiss('9'), false, "the user's own comment");
  assert.equal(await k.svc.dismiss('404'), false);
  // '8' is answered by '9' already; dismissing still works and is reported.
  assert.equal(await k.svc.dismiss('8'), true);
  let d = dataOf();
  k.svc.attach(d, s, []);
  assert.equal(d.tasks['ABC-1'].comments.list.find((x) => x.id === '8').dismissed, true);
  assert.equal(await k.svc.dismiss('8', true), true);
  d = dataOf();
  k.svc.attach(d, s, []);
  assert.equal(d.tasks['ABC-1'].comments.list.find((x) => x.id === '8').dismissed, false);
});

test('people: seen on the tickets with their role; a search leaves the user out', async () => {
  const k = setup({ comments: [c('10', KIM, T0 - H, 'a'), c('11', ME, T0, 'b')], readings: { a: r({}) } });
  const s = settingsOf();
  await k.svc.read(s, dataOf());
  const p = await k.svc.people(s);
  assert.equal(p.me, 'Dev');
  assert.deepEqual(p.people.map((x) => [x.name, x.role, x.n]), [['Kim', 'qa', 1], ['Max', 'planner', 1]]);
  const f = await k.svc.people(s, 'lee');
  assert.deepEqual(f.people.map((x) => x.name), ['Found lee']);
});

test('off (no Jira site, or switched off): nothing attached', async () => {
  const k = setup({});
  const d = dataOf();
  k.svc.attach(d, normalizeSettings({ comments: { on: true } }), []);
  assert.equal(d.tasks['ABC-1'].comments, undefined);
  assert.equal(d.comments, undefined);
  assert.equal(k.svc.on(settingsOf({ on: false })), false);
});

test('routes: 409 while off; dismiss takes a comment id only', async () => {
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({ projectKeys: ['ABC'] }));
  fs.mkdirSync(path.join(cfg, 'projects'), { recursive: true });
  const TOKEN = 'test-token-comments';
  const { server } = createServer({
    token: TOKEN, cacheMs: 0, installSchemes: false, branchHistory: false,
    taskDeps: { loadJiraToken: async () => null },
    commentDeps: { fetchComments: async () => { throw new Error('no network in tests'); }, readComment: async () => null, claudeAvailable: () => false },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (p, init = {}) => fetch(base + p, { ...init, headers: { 'x-csm-token': TOKEN, 'content-type': 'application/json' } });
  try {
    assert.equal((await call('/api/comments/people')).status, 409);
    fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({ projectKeys: ['ABC'], jiraSite: 'https://x.atlassian.net' }));
    assert.equal((await call('/api/comments/dismiss', { method: 'POST', body: JSON.stringify({ id: '../x' }) })).status, 400);
    assert.equal((await call('/api/comments/dismiss', { method: 'POST', body: JSON.stringify({ id: '123' }) })).status, 404);
    const p = await call('/api/comments/people');
    assert.equal(p.status, 200);
    assert.deepEqual((await p.json()).people, []);
    assert.equal((await call('/api/comments/nope')).status, 404);
    assert.equal((await fetch(`${base}/api/comments/people`)).status, 401, 'the token is still needed');
  } finally {
    await new Promise((res) => server.close(res));
  }
});
