import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// Review requests: the log of when a PR was sent for review, the steps it
// gives (ask for review / ask again), open PRs that need the user but have
// no conversation here, and "Asked again" from the page.
const TOKEN = 'test-token-reviews';
const MON = new Date(2026, 11, 14, 10, 0).getTime(); // Mon 14 Dec, local
const THU = new Date(2026, 11, 10, 10, 0).getTime();
let clock = MON;
let baseUrl;
let server;
let cfg;
const fetches = [];

const pr = (o) => ({ repo: 'o/App', number: 1, title: 't', url: 'https://github.com/o/App/pull/1', base: 'main', head: 'x', isDraft: false, state: 'OPEN', reviewDecision: 'REVIEW_REQUIRED', unresolved: 0, labels: [], approvedBy: [], dismissed: null, toAnswer: [], lastOtherAt: null, ...o });
let prList = [
  // ABC-1 has a conversation; asked once on Thursday, no review since.
  pr({ number: 7, url: 'https://github.com/o/App/pull/7', head: 'ABC-1-fix', key: 'ABC-1' }),
  // ABC-9: no conversation, a comment to answer -> its own group.
  pr({ number: 9, url: 'https://github.com/o/App/pull/9', head: 'ABC-9-x', key: 'ABC-9', toAnswer: [{ kind: 'comment', by: 'rev', at: THU, text: 'why?', url: 'c' }] }),
  // ABC-8: a data fix (skipped label) -> nothing, even with a comment.
  pr({ number: 8, url: 'https://github.com/o/App/pull/8', head: 'ABC-8-x', key: 'ABC-8', labels: ['VOC'], toAnswer: [{ kind: 'comment', by: 'rev', at: THU, text: 'ok', url: 'c' }] }),
  // ABC-6: no conversation, nothing to do (a draft) -> no group.
  pr({ number: 6, url: 'https://github.com/o/App/pull/6', head: 'ABC-6-x', key: 'ABC-6', isDraft: true }),
  pr({ number: 5, state: 'MERGED', url: 'https://github.com/o/App/pull/5', head: 'ABC-5-x', key: 'ABC-5' }),
];

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-reviews-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    projectKeys: ['ABC'],
    githubRepos: ['o/App'],
    skipPrLabels: ['voc'],
    reviewRemindDays: 2,
    rules: { masterBranch: 'main', ready: ['Ready'], commands: { prPost: '/post {key}', feedback: '/answer {key}' } },
  }));
  fs.writeFileSync(path.join(cfg, 'csm-review-log.jsonl'), `${JSON.stringify({ pr: 'https://github.com/o/app/pull/7', at: new Date(THU).toISOString(), to: 'team room' })}\n`);
  const folder = path.join(cfg, 'projects', 'D--app');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'c0000000-0000-4000-8000-000000000001.jsonl'),
    JSON.stringify({ type: 'user', message: { content: 'fix it' }, cwd: cfg, gitBranch: 'ABC-1-fix' }) + '\n');
  // Another conversation, filed under nothing: not where ABC-9's step runs.
  const work = path.join(cfg, 'work', 'review');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(folder, 'c0000000-0000-4000-8000-000000000002.jsonl'),
    JSON.stringify({ type: 'user', message: { content: 'look at the comment' }, cwd: work, gitBranch: 'develop' }) + '\n');
  const { server: srv } = createServer({
    token: TOKEN,
    cacheMs: 0,
    installSchemes: false,
    branchHistory: false,
    taskDeps: {
      now: () => clock,
      firstWaitMs: 2000,
      loadJiraToken: async () => null,
      fetchMyPrs: async (opts) => {
        fetches.push(opts.openOnly ? 'open' : 'all');
        return { ok: true, prs: opts.openOnly ? prList.filter((p) => p.state === 'OPEN') : prList };
      },
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'me', accounts: [] }),
    },
  });
  server = srv;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.rmSync(cfg, { recursive: true, force: true });
});

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: { 'x-csm-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('open PRs carry their review requests; 2 working days with no review -> ask again', async () => {
  const { body } = await api('/api/tasks');
  const t = body.tasks['ABC-1'];
  assert.deepEqual(t.prs[0].asks, [{ at: THU, to: 'team room' }]);
  assert.equal(t.next.id, 'askAgain');
  assert.equal(t.next.kind, 'remind');
  assert.equal(t.next.command, '/post ABC-1');
});

test('an open PR with no conversation gets a group only when it needs the user (not a skipped label)', async () => {
  const { body } = await api('/api/tasks');
  const o = body.tasks['ABC-9'];
  assert.ok(o, 'ABC-9 has its own group');
  assert.equal(o.orphan, true);
  assert.equal(o.next.id, 'feedback');
  assert.equal(o.next.command, '/answer ABC-9');
  assert.equal(o.runIn, null, 'no conversation names ABC-9');
  assert.equal(body.tasks['ABC-8'], undefined, 'skipped label');
  assert.equal(body.tasks['ABC-6'], undefined, 'nothing to do');
  assert.equal(body.actionable, 2, 'ask again on ABC-1 + answer on ABC-9');
  const s = await api('/api/tasks?summary=1');
  assert.equal(s.body.actionable, 2);
});

test('"Asked again": only an open PR of the user; Undo only a request in the log', async () => {
  assert.equal((await api('/api/pr/asked', { method: 'POST', body: { repo: 'o/App', number: 5 } })).status, 404, 'merged');
  assert.equal((await api('/api/pr/asked', { method: 'POST', body: { repo: 'evil/x', number: 7 } })).status, 404);
  assert.equal((await api('/api/pr/asked', { method: 'POST', body: { repo: 'o/App', number: '7; rm' } })).status, 404);
  clock = MON + 60_000;
  const r = await api('/api/pr/asked', { method: 'POST', body: { repo: 'o/app', number: 7 } });
  assert.equal(r.status, 200);
  const lines = fs.readFileSync(path.join(cfg, 'csm-review-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.at(-1).pr, 'https://github.com/o/App/pull/7', 'the URL GitHub gave, not the request');
  assert.equal(lines.at(-1).to, 'marked in csm');
  let t = (await api('/api/tasks')).body.tasks['ABC-1'];
  assert.equal(t.prs[0].asks.length, 2);
  assert.equal(t.next, null, 'asked today: no reminder');
  assert.equal((await api('/api/pr/asked', { method: 'POST', body: { repo: 'o/App', number: 7, cancel: 12345 } })).status, 404);
  assert.equal((await api('/api/pr/asked', { method: 'POST', body: { repo: 'o/App', number: 7, cancel: r.body.at } })).status, 200);
  t = (await api('/api/tasks')).body.tasks['ABC-1'];
  assert.equal(t.prs[0].asks.length, 1);
  assert.equal(t.next.id, 'askAgain');
});

test('a task conversation going idle re-reads the open PRs only (at most every 20s); a PR gone -> everything', async () => {
  const before = fetches.length;
  await api('/api/tasks?refresh=ABC-1');
  assert.deepEqual(fetches.slice(before), ['open']);
  await api('/api/tasks?refresh=ABC-1');
  assert.deepEqual(fetches.slice(before), ['open'], 'within 20s of the last read');
  prList = prList.map((p) => (p.number === 9 ? { ...p, state: 'MERGED' } : p));
  clock += 30_000;
  await api('/api/tasks?refresh=ABC-1');
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fetches.slice(before), ['open', 'open', 'all'], 'ABC-9 merged: read the closed ones too');
  const { body } = await api('/api/tasks');
  assert.equal(body.tasks['ABC-9'], undefined, 'merged: nothing to answer any more');
});

test('settings say how many review requests are recorded', async () => {
  const { body } = await api('/api/settings');
  assert.equal(body.reviewLog.count, 1);
  assert.equal(body.reviewLog.prs, 1);
  assert.equal(body.settings.reviewRemindDays, 2);
  assert.deepEqual(body.settings.skipPrLabels, ['voc']);
});
