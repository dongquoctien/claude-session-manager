import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// The desktop app's start screen: /api/startup reads every source side by
// side. Jira, gh and Excel are faked; each fake waits until it is let go.
const TOKEN = 'test-token-startup';
let cfg;
let clock;
const order = [];
/** @type {Record<string, (v?: any) => void>} */
let go;
/** @type {Record<string, any>} */
let answer;
const held = (name, value) => new Promise((resolve, reject) => {
  order.push(name);
  go[name] = () => { const v = answer[name]; if (v instanceof Error) reject(v); else resolve(v === undefined ? value : v); };
});
const servers = [];

async function boot(settings = {}) {
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://x.atlassian.net', jiraEmail: 'me@example.com', projectKeys: ['ABC'], githubRepos: ['o/api'],
    jiraFilters: [{ id: '10', command: '/do', run: 'new' }],
    rules: { inReview: ['In Review'] },
    staging: { workbook: 'https://acme-my.sharepoint.com/personal/team/Documents/Q.xlsx', name: 'Sam', testers: [], every: 15 },
    ...settings,
  }));
  const issue = (key) => ({ key, summary: key, status: 'In Review', type: 'Task', statusCategory: 'indeterminate', subtask: false, parent: null, links: [] });
  const { server } = createServer({
    token: TOKEN, cacheMs: 0, installSchemes: false, wtSettingsFiles: [],
    taskDeps: {
      now: () => clock, firstWaitMs: 2000,
      loadJiraToken: async () => ({ token: 'x', email: 'me@example.com' }),
      fetchIssues: async (_c, keys) => { asked.push([...keys]); await held(`jira${asked.length}`); return new Map(keys.filter((k) => k !== 'ABC-404').map((k) => [k, issue(k)])); },
      searchFilter: () => held('filter', []),
      fetchFilter: async () => ({ name: 'Mine' }),
      fetchTicketFacts: async () => new Map(),
      fetchPersonFields: async () => [],
      fetchMyPrs: () => held('github', { ok: true, prs: [{ repo: 'o/api', number: 7, key: 'ABC-9', head: 'ABC-9-x', base: 'main', title: 'x', url: 'https://github.com/o/api/pull/7', state: 'OPEN', isDraft: true, reviewDecision: null, unresolved: 0, labels: [], closedAt: null }] }),
    },
    stagingDeps: {
      now: () => clock,
      readSheet: () => held('sheet', { ok: true, sheet: 'Q', last: 3, rows: [
        { row: 2, no: 1, ticket: 'ABC-1', repo: 'api', branch: 'ABC-1-x', assignee: 'Sam', tester: '', due: '', priority: '', status: 'Waiting', note: '' },
        { row: 3, no: 2, ticket: 'ABC-2', repo: 'api', branch: 'ABC-2-x', assignee: 'Sam', tester: '', due: '', priority: '', status: 'QA Passed', note: '' },
      ] }),
      branchPushState: async () => null,
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, method = 'GET') => (await fetch(base + p, { method, headers: { 'x-csm-token': TOKEN }, ...(method === 'POST' ? { body: '{}' } : {}) })).json();
  const until = async (test) => { for (let i = 0; i < 200; i++) { const v = await call('/api/startup'); if (test(v)) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error('never'); };
  const released = async (name) => { for (let i = 0; i < 200 && !go[name]; i++) await new Promise((r) => setTimeout(r, 10)); go[name](); };
  return { base, call, until, released };
}
let asked = [];
const by = (v) => Object.fromEntries(v.sources.map((s) => [s.id, s]));

before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-startup-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  const dir = path.join(cfg, 'projects', 'D--api');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'e0000000-0000-4000-8000-000000000001';
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' }, cwd: cfg, gitBranch: 'ABC-1-x', sessionId: id })}\n`);
});
beforeEach(() => {
  clock = Date.parse('2026-12-18T05:00:00Z');
  for (const f of ['csm-jira-cache.json', 'csm-staging.json']) fs.rmSync(path.join(cfg, f), { force: true });
  order.length = 0; go = {}; answer = {}; asked = [];
});
after(() => { for (const s of servers) s.close(); fs.rmSync(cfg, { recursive: true, force: true }); });

test('every source starts at once, each is ticked when it is in, and the list is complete after', async () => {
  const a = await boot();
  assert.deepEqual(await a.call('/api/startup'), { done: true, sources: [] }, 'nothing asked yet');
  const first = await a.call('/api/startup', 'POST');
  assert.deepEqual(first.sources.map((s) => s.id), ['conversations', 'jira', 'github', 'staging']);
  assert.equal(first.done, false);
  let v = await a.until((x) => by(x).conversations.state === 'ok');
  assert.equal(by(v).conversations.n, 1);
  for (const name of ['filter', 'jira1', 'sheet']) await a.released(name);
  v = await a.until((x) => by(x).jira.state === 'ok' && by(x).staging.state === 'ok');
  assert.equal(by(v).jira.n, 1);
  assert.equal(by(v).staging.n, 1, 'rows still on their way, not the finished one');
  assert.equal(by(v).github.state, 'run', 'the sheet did not wait for GitHub');
  assert.equal(v.done, false);
  await a.released('github');
  await a.released('jira2'); // the ticket only the open PR names
  v = await a.until((x) => x.done);
  assert.equal(by(v).github.n, 1);
  assert.deepEqual(asked, [['ABC-1'], ['ABC-9']]);

  const n = order.length;
  const t = await a.call('/api/tasks');
  assert.equal(t.tasks['ABC-1'].staging.chip.label, 'Waiting');
  assert.equal(order.length, n, 'nothing is read a second time');
  await a.call('/api/startup', 'POST');
  v = await a.until((x) => x.done);
  assert.equal(order.length, n, 'nor when the page starts again: it is not due');
  assert.equal(by(v).github.n, 1);
});

test('a source that fails says so, with the time of its last data; the others go on', async () => {
  const a = await boot();
  answer = { jira1: new Error('timeout'), github: { ok: false, error: 'gh: not signed in' }, sheet: { ok: false, code: 'open', error: 'no such file' } };
  await a.call('/api/startup', 'POST');
  for (const name of ['filter', 'jira1', 'sheet', 'github']) await a.released(name);
  const v = by(await a.until((x) => x.done));
  assert.equal(v.conversations.state, 'ok');
  assert.deepEqual([v.jira.state, v.jira.at, v.jira.error], ['bad', null, 'timeout']);
  assert.deepEqual([v.github.state, v.github.at], ['bad', null]);
  assert.equal(v.staging.state, 'bad');
  assert.match(v.staging.error, /couldn't open the workbook/);
});

test('only what is set up is listed, and a ticket Jira does not know does not keep it going', async () => {
  const a = await boot({ jiraSite: '', githubRepos: [], jiraFilters: [], staging: {} });
  await a.call('/api/startup', 'POST');
  const v = await a.until((x) => x.done);
  assert.deepEqual(v.sources.map((s) => s.id), ['conversations']);
  assert.deepEqual(order, []);

  const b = await boot({ jiraFilters: [], staging: {} });
  answer = { github: { ok: true, prs: [{ repo: 'o/api', number: 8, key: 'ABC-404', head: 'ABC-404-x', base: 'main', title: 'x', url: 'https://github.com/o/api/pull/8', state: 'OPEN', isDraft: true, unresolved: 0, labels: [], closedAt: null }] } };
  await b.call('/api/startup', 'POST');
  for (const name of ['jira1', 'github', 'jira2']) await b.released(name);
  await b.until((x) => x.done);
  assert.equal(asked.length, 2);
});

test('the page showing its tasks reads the sheet beside GitHub, not after it', async () => {
  const a = await boot();
  const t = a.call('/api/tasks');
  for (const name of ['sheet', 'filter', 'jira1']) await a.released(name);
  assert.ok(order.includes('github'));
  await new Promise((r) => setTimeout(r, 50));
  await a.released('github');
  assert.equal((await t).tasks['ABC-1'].staging.chip.label, 'Waiting');
});

test('opened before GitHub is in: what was read shows at once, and no step claims there is no PR', async () => {
  const a = await boot();
  await a.call('/api/startup', 'POST');
  for (const name of ['sheet', 'filter', 'jira1']) await a.released(name);
  await a.until((x) => by(x).jira.state === 'ok' && by(x).staging.state === 'ok');
  const t0 = Date.now();
  let t = await a.call('/api/tasks?now=1');
  assert.ok(Date.now() - t0 < 1000, 'GitHub is not waited for (firstWaitMs is 2s here)');
  assert.equal(t.tasks['ABC-1'].issue.status, 'In Review');
  assert.equal(t.tasks['ABC-1'].staging.chip.label, 'Waiting');
  assert.equal(t.tasks['ABC-1'].next, null, 'the PRs are not known yet');
  await a.released('github');
  await a.released('jira2');
  await a.until((x) => x.done);
  t = await a.call('/api/tasks');
  assert.equal(t.tasks['ABC-1'].next.id, 'openPrMaster', 'now they are: it has none');
});

test('/api/startup needs the token', async () => {
  const a = await boot();
  assert.equal((await fetch(`${a.base}/api/startup`, { method: 'POST' })).status, 401);
});
