import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// Quiet mode: no source outside is read by itself; a click still reads.
// Every reader is a fake that only counts.
let cfg;
let clock = new Date(2027, 0, 2, 10).getTime(); // a Saturday
const calls = [];
const servers = [];
const count = (name, v) => async () => { calls.push(name); return typeof v === 'function' ? v() : v; };

async function boot(days) {
  fs.rmSync(path.join(cfg, 'csm-state.json'), { force: true });
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://x.atlassian.net', jiraEmail: 'me@example.com', projectKeys: ['ABC'], githubRepos: ['o/api'],
    jiraFilters: [{ id: '10', command: '/do', run: 'new' }],
    chat: { site: 'https://chat.example.com', rooms: ['Team'] },
    staging: { workbook: 'https://acme-my.sharepoint.com/personal/team/Documents/Q.xlsx', name: 'Sam', testers: [], every: 15 },
    deploys: { envs: [{ name: 'DEV', branch: 'develop', workflows: ['dev'] }] },
    quiet: { days },
  }));
  const no = { ok: false, error: 'fake' };
  const { server } = createServer({
    token: 't', cacheMs: 0, installSchemes: false, wtSettingsFiles: [], quietNow: () => clock,
    taskDeps: {
      firstWaitMs: 2000, loadJiraToken: async () => ({ token: 'x', email: 'me@example.com' }),
      fetchIssues: count('jira', () => new Map()), searchFilter: count('filter', () => []), fetchFilter: async () => ({ name: 'Mine' }),
      fetchTicketFacts: async () => new Map(), fetchPersonFields: async () => [],
      fetchMyPrs: count('github', { ok: true, prs: [] }),
    },
    chatDeps: { get: count('chat', { messages: [] }), loadToken: () => 'x', readSends: async () => [] },
    stagingDeps: { readSheet: count('sheet', no), branchPushState: async () => null },
    deployDeps: { deployReader: () => { calls.push('deploys'); throw new Error('fake'); } },
    activityDeps: { probeActivity: count('activity', no) },
    commentDeps: { fetchComments: count('comments', () => []), fetchMyself: count('comments', { id: 'me' }), searchUsers: async () => [], readComment: count('claude', null), claudeAvailable: () => false },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (p, body) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'x-csm-token': 't' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, ...(await r.json()) };
  };
}
const settle = () => new Promise((r) => setTimeout(r, 120));

before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-quiet-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  const dir = path.join(cfg, 'projects', 'D--api');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'e0000000-0000-4000-8000-000000000001';
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' }, cwd: cfg, gitBranch: 'ABC-1-x', sessionId: id })}\n`);
});
after(() => { for (const s of servers) s.close(); fs.rmSync(cfg, { recursive: true, force: true }); });

test('a quiet day: nothing is read by itself, the conversations are listed', async () => {
  const call = await boot([0, 6]);
  calls.length = 0;
  await call('/api/startup', {});
  for (const p of ['/api/tasks', '/api/tasks?summary=1', '/api/tasks?refresh=ABC-1', '/api/plan?summary=1', '/api/activity?summary=1']) assert.equal((await call(p)).status, 200);
  await settle();
  assert.deepEqual(calls, []);
  const start = await call('/api/startup');
  assert.equal(start.done, true);
  assert.deepEqual(start.sources.map((s) => s.id), ['conversations']);
  const t = await call('/api/tasks');
  assert.equal(t.quiet.on, true);
  assert.equal(t.quiet.by, 'days');
  assert.equal((await call('/api/tasks?summary=1')).quiet, true);
  assert.equal((await call('/api/sessions')).sessions.length, 1);
});

test('Read now reads every source once and stays quiet', async () => {
  const call = await boot([0, 6]);
  calls.length = 0;
  await call('/api/tasks?force=1');
  await settle();
  for (const s of ['jira', 'github', 'filter', 'sheet', 'deploys', 'chat']) assert.ok(calls.includes(s), s);
  const n = calls.length;
  await call('/api/tasks');
  await settle();
  assert.equal(calls.length, n);
});

test('the switch: off reads again, on stops it; only true / false is taken', async () => {
  const call = await boot([0, 6]);
  assert.equal((await call('/api/quiet', { on: 'x' })).status, 400);
  const off = await call('/api/quiet', { on: false });
  assert.equal(off.on, false);
  assert.ok(off.until);
  calls.length = 0;
  await call('/api/tasks');
  await call('/api/activity');
  await settle();
  for (const s of ['jira', 'github', 'sheet', 'deploys', 'activity']) assert.ok(calls.includes(s), s);
  const work = await boot([]);
  assert.equal((await work('/api/quiet')).on, false);
  assert.deepEqual([(await work('/api/quiet', { on: true })).on, (await work('/api/settings')).quiet.by], [true, 'switch']);
  calls.length = 0;
  await work('/api/tasks');
  await settle();
  assert.deepEqual(calls, []);
});
