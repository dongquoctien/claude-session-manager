import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';
import { dateCell } from '@csm/core';

// The team's staging sheet. Excel, Jira, GitHub and git are faked: the sheet
// is the `table` below, and a write changes it the way excel.js does.
const TOKEN = 'test-token-staging';
const MIN = 60_000;
let clock = Date.parse('2026-12-18T05:00:00Z');
const T0 = clock;
const LINK = 'https://acme-my.sharepoint.com/:x:/g/personal/team/AbC';
const FILE = 'https://acme-my.sharepoint.com/personal/team/Documents/Q.xlsx';
let baseUrl;
let server;
let cfg;
const calls = { read: 0, write: [], books: [], facts: [] };
let readFails = null;
let onWrite = null;
let git = {};

const R = (row, o) => ({ row, no: row - 1, ticket: 'ABC-1', repo: 'api', branch: 'ABC-1-fix', assignee: 'Sam', tester: '', due: '', priority: '', status: 'Waiting', note: '', ...o });
let table = [
  R(2, { due: dateCell('2026-12-24'), priority: 'Medium' }),
  R(3, { ticket: 'ABC-2', branch: 'ABC-2-x', assignee: 'Lee', note: 'a colleague\'s private note' }),
  R(4, { ticket: 'ABC-3', branch: 'ABC-3-x', status: 'In Batch' }),
];
const last = () => Math.max(...table.map((r) => r.row));
const pr = (o) => ({ repo: 'o/api', title: '', url: `https://github.com/${o.repo || 'o/api'}/pull/${o.number}`, base: 'main', isDraft: true, state: 'OPEN', reviewDecision: null, unresolved: 0, labels: [], approvals: [], dismissed: null, discussion: [], closedAt: null, ...o });
const prs = [
  pr({ number: 1, key: 'ABC-1', head: 'ABC-1-fix' }),
  pr({ number: 2, key: 'ABC-1', head: 'ABC-1-ui-develop', repo: 'o/admin', base: 'develop', state: 'MERGED', closedAt: T0 - 3600_000 }),
  pr({ number: 3, key: 'ABC-3', head: 'ABC-3-x', state: 'MERGED', closedAt: T0 - 86400_000 }),
];
const status = { 'ABC-1': 'In Review', 'ABC-3': 'Ready for Prod' };

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-staging-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://x.atlassian.net', jiraEmail: 'me@example.com', projectKeys: ['ABC'], githubRepos: ['o/api', 'o/admin'],
    rules: { developBranch: 'develop', masterBranch: 'main', inReview: ['In Review'], ready: ['Ready for Prod'], merged: ['Merged'] },
    staging: { workbook: LINK, name: 'Sam', testers: ['Kim', 'Holly'], every: 15 },
  }));
  const dir = path.join(cfg, 'projects', 'D--api');
  fs.mkdirSync(dir, { recursive: true });
  [['ABC-1', 1, 'api'], ['ABC-1', 2, 'admin'], ['ABC-3', 3, 'api']].forEach(([key, n, repo]) => {
    const id = `d0000000-0000-4000-8000-00000000000${n}`;
    const cwd = path.join(cfg, 'code', repo);
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' }, cwd, gitBranch: `${key}-fix`, sessionId: id })}\n`);
  });
  const { server: srv } = createServer({
    token: TOKEN, cacheMs: 0, installSchemes: false, branchHistory: false,
    taskDeps: {
      now: () => clock, firstWaitMs: 2000,
      loadJiraToken: async () => ({ token: 'x', email: 'me@example.com' }),
      fetchIssues: async (c, keys) => new Map(keys.filter((k) => status[k]).map((k) => [k, { key: k, summary: `Summary ${k}`, status: status[k], type: 'Task', statusCategory: 'indeterminate', subtask: false, parent: null, links: [] }])),
      fetchMyPrs: async () => ({ ok: true, prs }),
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'me', accounts: [] }),
      fetchPersonFields: async () => ['customfield_1'],
      fetchTicketFacts: async (c, keys) => { calls.facts.push(keys); return new Map(keys.map((k) => [k, { due: '2026-12-17', priority: 'High', people: ['Kim Lee'] }])); },
    },
    activityDeps: { probeActivity: async () => ({ ok: false }) },
    stagingDeps: {
      now: () => clock,
      branchPushState: async (folder, branch) => git[branch] || { known: true, ahead: 0, dirty: 0, noRemote: false },
      resolveShareLink: async (l) => {
        if (l !== LINK) return { ok: false, code: 'link', error: 'This is a sharing link: open it once.' };
        calls.read++;
        return { ok: true, workbook: FILE, read: { ok: true, sheet: 'QUEUE', last: last(), rows: JSON.parse(JSON.stringify(table)), ms: 5 } };
      },
      readSheet: async (book) => {
        calls.read++;
        calls.books.push(book);
        return readFails || { ok: true, sheet: 'QUEUE', last: last(), rows: JSON.parse(JSON.stringify(table)), ms: 5 };
      },
      writeSheet: async (book, ops) => {
        assert.equal(book, FILE, 'writes go to the file itself');
        calls.write.push(ops);
        if (onWrite) return onWrite(ops);
        for (const e of ops.edits || []) table.find((r) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => r[k] === e.match[k]))[e.field] = e.to;
        const added = (ops.adds || []).map((a) => { const row = last() + 1; table.push(R(row, a)); return { repo: a.repo, row }; });
        return { ok: true, cells: (ops.edits || []).length, added, ms: 5 };
      },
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

async function api(pathname, body) {
  const res = await fetch(baseUrl + pathname, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-csm-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const tasks = async () => (await api('/api/tasks')).body;
const settle = () => new Promise((r) => setTimeout(r, 60));
const id1 = 'abc-1|api|abc-1-fix|waiting';

test('the button\'s own polling never starts Excel; a page that shows the tasks does', async () => {
  await api('/api/tasks?summary=1');
  await settle();
  assert.equal(calls.read, 0);
  await tasks();
  await settle();
  assert.equal(calls.read, 1);
  await tasks();
  await settle();
  assert.equal(calls.read, 1, 'read a moment ago');
  const s = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-settings.json'), 'utf8'));
  assert.equal(s.staging.workbook, FILE, 'the sharing link was replaced by the file\'s own address');
  assert.deepEqual([s.staging.name, s.projectKeys], ['Sam', ['ABC']], 'and nothing else');
  clock += 16 * MIN;
  await tasks();
  await settle();
  assert.equal(calls.read, 2);
});

test('a task has its rows, what differs from Jira, and its step; nobody else\'s rows are sent or kept', async () => {
  const d = await tasks();
  const t = d.tasks['ABC-1'];
  assert.equal(t.staging.chip.label, 'Waiting');
  assert.deepEqual(t.staging.rows[0].diffs, { due: '17 Dec', priority: 'High', tester: 'Kim' });
  assert.deepEqual(t.staging.rows[0].sets, ['selected']);
  assert.equal(t.staging.step.id, 'stgSelect');
  assert.deepEqual(t.staging.missing, ['admin']);
  assert.equal(d.tasks['ABC-3'].staging.step.id, 'stgClose');
  assert.match(d.tasks['ABC-3'].staging.rows[0].why, /^In main since 17 Dec/);
  assert.ok(d.actionable >= 2);
  assert.ok(!JSON.stringify(d).includes('colleague'));
  const saved = fs.readFileSync(path.join(cfg, 'csm-staging.json'), 'utf8');
  assert.ok(!saved.includes('colleague') && !saved.includes('Lee') && !saved.includes('sharepoint'), 'nor kept on disk');
  assert.ok(calls.facts.every((k) => !k.includes('ABC-2')), 'nor asked about');
});

test('plan → write: the cell is written with its old value, then the sheet is read again', async () => {
  const plan = await api('/api/staging/plan', { changes: [{ id: id1, set: 'selected' }, { id: id1, take: 'due' }] });
  assert.equal(plan.status, 200);
  assert.deepEqual(plan.body.changes.map((c) => [c.column, c.from, c.to]), [['Status', 'Waiting', 'Selected'], ['Due date', '24 Dec', '17 Dec']]);
  assert.equal(plan.body.changes[0].why, 'Its branch is pushed');
  git = { 'ABC-1-fix': { known: false, ahead: 0, dirty: 0, noRemote: false } };
  assert.match((await api('/api/staging/plan', { changes: [{ id: id1, set: 'selected' }] })).body.changes[0].why, /^Not checked/, 'never claims what it could not see');
  git = {};
  const [a, b] = plan.body.changes;
  assert.equal((await api('/api/staging/write', { changes: [{ id: id1, set: 'selected', tok: 'other' }] })).status, 409);
  assert.equal((await api('/api/staging/write', { changes: [{ id: id1, set: 'selected' }] })).status, 409, 'not shown first');
  assert.equal(calls.write.length, 0);
  const reads = calls.read;
  const w = await api('/api/staging/write', { changes: [{ id: id1, set: 'selected', tok: a.tok, to: 'QA Passed', row: 3 }, { id: id1, take: 'due', tok: b.tok }] });
  assert.deepEqual(w.body, { ok: true, cells: 2, verified: true });
  assert.deepEqual(calls.write[0].edits.map((e) => [e.field, e.from, e.to]), [['status', 'Waiting', 'Selected'], ['due', dateCell('2026-12-24'), dateCell('2026-12-17')]], 'text and row numbers of the request are ignored');
  assert.equal(calls.read, reads + 1);
  assert.equal((await tasks()).tasks['ABC-1'].staging.chip.label, 'Selected');
});

test('never: a colleague\'s row, a step the row is not ready for, or a branch not pushed', async () => {
  const n = calls.write.length;
  const refused = async (c) => { const r = await api('/api/staging/plan', { changes: [c] }); assert.equal(r.status, 409, JSON.stringify(c)); return r.body.error; };
  await refused({ id: 'abc-2|api|abc-2-x|waiting', set: 'selected' });
  await refused({ id: 'abc-1|api|abc-1-fix|selected', set: 'batch' });
  await refused({ id: 'abc-1|api|abc-1-fix|selected', set: 'passed' });
  await refused({ id: 'abc-1|api|abc-1-fix|selected', take: 'note' });
  table[0].status = 'QA Failed';
  git = { 'ABC-1-fix': { known: true, ahead: 2, dirty: 0, noRemote: false } };
  await api('/api/staging/refresh', {});
  assert.match(await refused({ id: 'abc-1|api|abc-1-fix|qa failed', set: 'batch' }), /2 commits are not pushed yet/);
  git = {};
  assert.equal((await api('/api/staging/plan', { changes: [{ id: 'abc-1|api|abc-1-fix|qa failed', set: 'batch' }] })).status, 200, 'git is asked again, not the cache');
  assert.equal((await api('/api/staging/plan', { changes: [] })).status, 400);
  assert.equal(calls.write.length, n);
});

test('somebody changed the cell meanwhile: nothing is written, and it says whose row', async () => {
  const c = { id: 'abc-1|api|abc-1-fix|qa failed', set: 'batch' };
  const { tok } = (await api('/api/staging/plan', { changes: [c] })).body.changes[0];
  onWrite = (ops) => ({ ok: false, code: 'changed', error: ops.edits[0].id });
  const r = await api('/api/staging/write', { changes: [{ ...c, tok }] });
  onWrite = null;
  assert.equal(r.status, 409);
  assert.match(r.body.error, /changed ABC-1 \(api\).*Nothing was written/);
  onWrite = () => ({ ok: false, code: 'readonly', error: 'x' });
  assert.match((await api('/api/staging/write', { changes: [{ ...c, tok }] })).body.error, /read-only\. Nothing was written/);
  onWrite = () => ({ ok: false, code: 'timeout', error: 'Open the workbook to see.' });
  assert.ok(!/Nothing was written/.test((await api('/api/staging/write', { changes: [{ ...c, tok }] })).body.error), 'not known: not claimed');
  onWrite = null;
  await settle();
});

test('a new row: repo, branch, dates and tester come from GitHub, Jira and the settings', async () => {
  const d = (await api('/api/staging/add?key=ABC-1')).body;
  assert.deepEqual(d.rows.map((r) => [r.repo, r.branch, r.ticket, r.row]), [['admin', 'ABC-1-ui', 'ABC-1', 5]]);
  assert.deepEqual([d.due.text, d.priority, d.tester, d.testers], ['17 Dec', 'High', 'Kim', ['Kim', 'Holly']]);
  for (const bad of [{ repos: ['api'] }, { repos: [] }, { status: 'passed' }, { tester: '=cmd()' }]) {
    assert.equal((await api('/api/staging/add', { key: 'ABC-1', repos: ['admin'], status: 'waiting', tester: '', ...bad })).status, 400, JSON.stringify(bad));
  }
  assert.equal((await api('/api/staging/add', { key: 'ABC-9', repos: ['admin'], status: 'waiting' })).status, 404);
  git = { 'ABC-1-ui': { known: true, ahead: 0, dirty: 0, noRemote: true } };
  assert.equal((await api('/api/staging/add', { key: 'ABC-1', repos: ['admin'], status: 'selected', tester: '' })).status, 409, 'Selected needs a pushed branch');
  const r = await api('/api/staging/add', { key: 'ABC-1', repos: ['admin'], status: 'waiting', tester: 'Holly', branch: 'evil' });
  git = {};
  assert.deepEqual(r.body, { ok: true, added: [{ repo: 'admin', row: 5 }], verified: true });
  assert.deepEqual(calls.write.at(-1).adds, [{ ticket: 'ABC-1', repo: 'admin', branch: 'ABC-1-ui', assignee: 'Sam', tester: 'Holly', due: dateCell('2026-12-17'), priority: 'High', status: 'Waiting' }]);
  assert.equal((await api('/api/staging/add?key=ABC-1')).status, 409, 'every repo has a row now');
});

test('"not needed on staging" takes the suggestion away, and back', async () => {
  table = table.filter((r) => r.ticket !== 'ABC-1');
  await api('/api/staging/refresh', {});
  assert.equal((await tasks()).tasks['ABC-1'].staging.step.id, 'stgAdd');
  await api('/api/staging/skip', { key: 'ABC-1', skip: true });
  const s = (await tasks()).tasks['ABC-1'].staging;
  assert.deepEqual([s.step, s.skip, s.chip.label], [null, true, 'Not needed']);
  await api('/api/staging/skip', { key: 'ABC-1', skip: false });
  assert.equal((await tasks()).tasks['ABC-1'].staging.step.id, 'stgAdd');
  assert.equal((await api('/api/staging/skip', { key: '../x' })).status, 400);
});

test('a failed read keeps the last rows and says why', async () => {
  readFails = { ok: false, code: 'open', error: 'Microsoft Excel cannot access the file.' };
  const r = await api('/api/staging/refresh', {});
  assert.equal(r.status, 502);
  const d = await tasks();
  readFails = null;
  assert.match(d.staging.error, /couldn't open the workbook/);
  assert.equal(d.tasks['ABC-3'].staging.chip.label, 'In Batch');
});

test('Test in the settings opens what is typed, only a workbook, and never changes it', async () => {
  const n = calls.write.length;
  const ok = (await api('/api/staging/test', { workbook: 'https://acme.sharepoint.com/sites/t/Q.xlsx?web=1', name: 'sam' })).body;
  assert.deepEqual([ok.ok, ok.sheet, ok.mine, ok.names], [true, 'QUEUE', 1, []]);
  assert.equal(calls.books.at(-1), 'https://acme.sharepoint.com/sites/t/Q.xlsx');
  assert.deepEqual((await api('/api/staging/test', { workbook: 'C:\\x\\Q.xlsx', name: 'Nobody' })).body.names.sort(), ['Lee', 'Sam']);
  assert.equal((await api('/api/staging/test', { workbook: 'https://evil.example/Q.xlsx', name: 'Sam' })).status, 400);
  assert.equal((await api('/api/staging/test', { workbook: `${LINK}?e=1`, name: 'Sam' })).body.workbook, FILE);
  assert.match((await api('/api/staging/test', { workbook: `${LINK}x`, name: 'Sam' })).body.error, /^This is a sharing link/);
  assert.equal(calls.write.length, n);
});

test('not set up: no rows, no reads, nothing to write', async () => {
  const f = path.join(cfg, 'csm-settings.json');
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.writeFileSync(f, JSON.stringify({ ...s, staging: {} }));
  const n = calls.read;
  clock += 60 * MIN;
  const d = await tasks();
  await settle();
  assert.equal(d.staging, null);
  assert.equal(d.tasks['ABC-1'].staging, undefined);
  assert.equal(calls.read, n);
  assert.equal((await api('/api/staging/write', { changes: [{ id: id1, set: 'selected', tok: 'x' }] })).status, 409);
});
