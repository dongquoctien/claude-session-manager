import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';
import { updateBranchHistory } from '@csm/core';

// Today's plan against a fake ~/.claude: the day's list is a file in a temp
// folder, Jira is a fake injected through taskDeps, nothing is launched
// (dryRun) and the Windows Terminal fragment is not written.
const TOKEN = 'test-token-plan';
let baseUrl;
let server;
let cfg;
let repoDir;
let planDir;

const ID = {
  started: 'e0000000-0000-4000-8000-000000000001', // started with /todo, on ABC-2's branch, today
  old: 'e0000000-0000-4000-8000-000000000002',     // ABC-1, three days ago
  other: 'e0000000-0000-4000-8000-000000000003',   // no task, today
  typed: 'e0000000-0000-4000-8000-000000000004',   // no task, today, ABC-3 + ABC-5 typed in a later prompt
};

function writeConv(slug, id, lines, ageMin = 1) {
  const folder = path.join(cfg, 'projects', slug);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((o) => JSON.stringify(o)).join('\n') + '\n');
  const t = new Date(Date.now() - ageMin * 60_000);
  fs.utimesSync(file, t, t);
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

const LIST = `Plan – 1. ABC-99 is only mentioned here

1. ABC-1 (Medium) Fix the login redirect: 90%. Today: QA re-runs it.
2. ABC-2 Monthly report: 40%. Today: the numbers.
- ABC-5 A sub-ticket of the report: 10%. Today: nothing.
3. ABC-3 Not started at all. Today: plan it.

Off my list:
- ABC-4 – done.`;

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-plan-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-plan-repo-'));
  planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-plan-files-'));
  fs.mkdirSync(path.join(planDir, 'drafts'));
  fs.writeFileSync(path.join(planDir, 'drafts', `${today()}-morning.md`), LIST);
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://example.atlassian.net',
    jiraEmail: 'me@example.com',
    projectKeys: ['ABC'],
    taskCommand: '/todo {key}',
    plan: {
      files: [path.join(planDir, 'posts', '{date}-morning.md'), path.join(planDir, 'drafts', '{date}-morning.md')],
      remind: true,
      remindAt: '15:00',
    },
  }));
  writeConv('D--repo', ID.started, [
    { type: 'user', message: { content: '<command-name>/todo</command-name>\n<command-args>ABC-2</command-args>' }, cwd: repoDir, gitBranch: 'ABC-2-report' },
  ], 2);
  writeConv('D--repo', ID.old, [
    { type: 'user', message: { content: 'fix the login' }, cwd: repoDir, gitBranch: 'ABC-1-login' },
  ], 3 * 24 * 60);
  writeConv('D--repo', ID.other, [
    { type: 'user', message: { content: 'a VOC batch' }, cwd: repoDir, gitBranch: 'develop' },
  ], 1);

  const { server: srv } = createServer({
    token: TOKEN,
    cacheMs: 0,
    installSchemes: false,
    branchHistory: false,
    taskDeps: {
      firstWaitMs: 2000,
      loadJiraToken: async () => ({ email: 'me@example.com', token: 'fake' }),
      fetchIssues: async (cred, keys) => new Map(keys.map((k) => [k, {
        key: k, summary: `Jira summary of ${k}`, status: 'In Progress', statusCategory: 'indeterminate', type: 'Task', priority: k === 'ABC-3' ? 'High' : 'Medium', subtask: false, parent: null, links: [],
      }])),
      fetchMyPrs: async () => ({ ok: true, prs: [] }),
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'me' }),
    },
  });
  server = srv;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  delete process.env.CLAUDE_CONFIG_DIR;
  for (const d of [cfg, repoDir, planDir]) fs.rmSync(d, { recursive: true, force: true });
});

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: { 'x-csm-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('the plan: read from the first file that exists, each ticket with its state', async () => {
  const { status, body } = await api('/api/plan');
  assert.equal(status, 200);
  assert.equal(body.source.kind, 'file');
  assert.equal(body.source.index, 1, 'posts/ is not there: the draft is read');
  assert.equal(body.source.folder, 'drafts');
  assert.deepEqual(body.files.map((f) => f.exists), [false, true]);
  const by = Object.fromEntries(body.items.map((i) => [i.key, i]));
  assert.deepEqual(body.items.map((i) => i.key), ['ABC-1', 'ABC-2', 'ABC-5', 'ABC-3']);
  assert.equal(by['ABC-1'].state, 'old');
  assert.equal(by['ABC-1'].target.id, ID.old);
  assert.equal(by['ABC-2'].state, 'today');
  assert.equal(by['ABC-5'].parent, 'ABC-2');
  assert.equal(by['ABC-3'].state, 'none');
  assert.equal(by['ABC-3'].command, '/todo ABC-3');
  assert.equal(by['ABC-3'].issue.priority, 'High', 'Jira was asked about the plan\'s keys');
  assert.equal(body.folder, repoDir, 'Start goes where /todo was last started');
  assert.deepEqual(body.after, [{ heading: 'Off my list', keys: ['ABC-4'] }]);
  assert.deepEqual(body.counts, { all: 4, notStarted: 3, noSession: 2, live: 0, today: 1, parked: 0 });
  assert.equal(body.bySession[ID.started], 'ABC-2');
  assert.equal(body.bySession[ID.other], undefined);
});

test('summary=1 is what the floating button needs', async () => {
  const { body } = await api('/api/plan?summary=1');
  assert.equal(body.hasList, true);
  assert.equal(body.remind, '15:00');
  assert.deepEqual(body.noSession, ['ABC-5', 'ABC-3']);
  assert.equal(body.items, undefined);
});

test('start: only a ticket of today\'s list, the command is built by the agent (dry run)', async () => {
  const r = await api('/api/plan/start', { method: 'POST', body: { key: 'ABC-3', dryRun: true, terminal: 'powershell' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.dryRun, true);
  assert.equal(r.body.firstCommand, '/todo ABC-3');
  assert.equal(r.body.cwd, repoDir);
  assert.equal(r.body.taskKey, 'ABC-3');
  assert.match(r.body.name, /^ABC-3 Jira summary of ABC-3/);
  const no = await api('/api/plan/start', { method: 'POST', body: { key: 'ABC-4', dryRun: true } });
  assert.equal(no.status, 404, 'Off my list is not a ticket of the plan');
  const bad = await api('/api/plan/start', { method: 'POST', body: { key: 'ABC-3; calc', dryRun: true } });
  assert.equal(bad.status, 404);
});

test('"Nothing for me today" and "Done in another conversation" change the counts; the mark is kept across days', async () => {
  let r = await api('/api/plan/park', { method: 'POST', body: { key: 'ABC-3', on: true } });
  assert.equal(r.status, 200);
  r = await api('/api/plan/done-in', { method: 'POST', body: { key: 'ABC-5', id: ID.other } });
  assert.equal(r.status, 200);
  assert.equal(r.body.id, ID.other);
  const { body } = await api('/api/plan');
  const by = Object.fromEntries(body.items.map((i) => [i.key, i]));
  assert.equal(by['ABC-3'].parked, true);
  assert.equal(by['ABC-5'].state, 'today');
  assert.equal(body.counts.parked, 1);
  assert.equal(body.counts.noSession, 0);
  assert.equal(body.bySession[ID.other], 'ABC-2', 'the marked conversation shows under the top ticket');
  const st = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-state.json'), 'utf8'));
  assert.equal(st.planDay.date, today());
  assert.deepEqual(st.planDay.parked, ['ABC-3']);
  assert.equal(st.planDay.doneIn, undefined, 'not a mark of the day');
  assert.equal(st.doneIn['ABC-5'].id, ID.other, 'kept outside planDay');
  // refused: not in the plan, or not a scanned conversation
  assert.equal((await api('/api/plan/park', { method: 'POST', body: { key: 'ABC-4' } })).status, 404);
  assert.equal((await api('/api/plan/done-in', { method: 'POST', body: { key: 'ABC-1', id: '../../x' } })).status, 404);
  // undo both
  await api('/api/plan/park', { method: 'POST', body: { key: 'ABC-3', on: false } });
  await api('/api/plan/done-in', { method: 'POST', body: { key: 'ABC-5', id: null } });
  const again = (await api('/api/plan')).body;
  assert.equal(again.counts.parked, 0);
  assert.equal(again.items.find((i) => i.key === 'ABC-5').state, 'none');
});

test('check: what the files being typed give today; only full .md / .txt paths', async () => {
  const { body } = await api('/api/plan/check', { method: 'POST', body: { files: [path.join(planDir, 'drafts', '{date}-morning.md'), 'relative.md', path.join(cfg, 'csm-settings.json')] } });
  assert.deepEqual(body.files.map((f) => [f.valid, f.exists, f.count]), [[true, true, 4], [false, false, null], [false, false, null]]);
  assert.equal(body.used, 0);
  assert.ok(body.preview.some((l) => l.kind === 'item'));
  assert.ok(body.preview.some((l) => l.kind === 'after'));
});

test('paste: with no file for today, a pasted list is used until midnight', async () => {
  const settingsFile = path.join(cfg, 'csm-settings.json');
  const saved = fs.readFileSync(settingsFile, 'utf8');
  try {
    const s = JSON.parse(saved);
    s.plan.files = [path.join(planDir, 'none', '{date}.md')];
    fs.writeFileSync(settingsFile, JSON.stringify(s));
    let { body } = await api('/api/plan');
    assert.equal(body.source, null);
    assert.equal(body.canPaste, true);
    const r = await api('/api/plan/paste', { method: 'POST', body: { text: '- ABC-7 pasted one\n- ABC-8 and two' } });
    assert.equal(r.body.count, 2);
    ({ body } = await api('/api/plan'));
    assert.equal(body.source.kind, 'paste');
    assert.deepEqual(body.items.map((i) => i.key), ['ABC-7', 'ABC-8']);
    await api('/api/plan/paste', { method: 'POST', body: { text: '' } });
    ({ body } = await api('/api/plan'));
    assert.equal(body.source, null);
  } finally {
    fs.writeFileSync(settingsFile, saved);
  }
});

test('suggestion: a conversation of today where keys of tickets not started today were typed; counted only when asked, several at once', async () => {
  const file = path.join(cfg, 'projects', 'D--repo', `${ID.typed}.jsonl`);
  writeConv('D--repo', ID.typed, [
    { type: 'user', timestamp: new Date().toISOString(), message: { content: 'check the QA bugs' }, cwd: repoDir, gitBranch: 'develop' },
    { type: 'user', timestamp: new Date().toISOString(), message: { content: 'now ABC-3 and ABC-5, then ABC-4' }, cwd: repoDir, gitBranch: 'develop' },
  ], 1);
  await updateBranchHistory([{ file, size: fs.statSync(file).size }]); // the background pass (off in these tests)
  let { body } = await api('/api/plan');
  assert.deepEqual(body.suggestions.map((s) => [s.id, s.keys, s.dismissed]), [[ID.typed, ['ABC-5', 'ABC-3'], false]], 'in the order of the list; ABC-4 is off the list');
  assert.equal(body.suggestions[0].typed['ABC-3'].n, 1);
  assert.equal(body.items.find((i) => i.key === 'ABC-3').state, 'none', 'a typed key alone counts nothing');

  // refused: a key not in the plan, a malformed one, too many
  assert.equal((await api('/api/plan/done-in', { method: 'POST', body: { keys: ['ABC-3', 'ABC-4'], id: ID.typed } })).status, 404);
  assert.equal((await api('/api/plan/done-in', { method: 'POST', body: { keys: ['ABC-3', 'x;y'], id: ID.typed } })).status, 400);
  assert.equal((await api('/api/plan/done-in', { method: 'POST', body: { keys: Array.from({ length: 101 }, (_, i) => `ABC-${i}`), id: ID.typed } })).status, 400);

  const r = await api('/api/plan/done-in', { method: 'POST', body: { keys: ['ABC-5', 'ABC-3'], id: ID.typed } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.keys, ['ABC-5', 'ABC-3']);
  ({ body } = await api('/api/plan'));
  assert.equal(body.items.find((i) => i.key === 'ABC-3').state, 'today');
  assert.equal(body.items.find((i) => i.key === 'ABC-5').via, 'check the QA bugs');
  assert.deepEqual(body.suggestions, [], 'nothing left to suggest');

  // undo both at once; then ✕ keeps it listed but marked for today
  await api('/api/plan/done-in', { method: 'POST', body: { keys: ['ABC-5', 'ABC-3'], id: null } });
  assert.equal((await api('/api/plan/dismiss', { method: 'POST', body: { id: ID.typed } })).status, 200);
  assert.equal((await api('/api/plan/dismiss', { method: 'POST', body: { id: '../x' } })).status, 404);
  ({ body } = await api('/api/plan'));
  assert.deepEqual(body.suggestions.map((s) => [s.id, s.dismissed]), [[ID.typed, true]]);
  const st = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-state.json'), 'utf8'));
  assert.deepEqual(st.planDay.dismissed, [ID.typed]);
});

test('never suggest: kept across days, listed in Task settings, undone one by one or all at once', async () => {
  // (the suggestion test above wrote ID.typed's typed keys into the branch cache)
  const before = (await api('/api/plan')).body.suggestions.map((s) => s.id);
  assert.ok(before.includes(ID.typed));
  assert.equal((await api('/api/plan/never', { method: 'POST', body: { id: '../x', on: true } })).status, 404, 'a scanned id only');
  assert.equal((await api('/api/plan/never', { method: 'POST', body: { id: ID.typed, on: true } })).status, 200);
  assert.ok(!(await api('/api/plan')).body.suggestions.some((s) => s.id === ID.typed), 'not suggested any more');
  let st = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-state.json'), 'utf8'));
  assert.deepEqual(st.planNever, [ID.typed], 'outside planDay: kept tomorrow too');
  // Task settings lists it with its title
  const { body: chk } = await api('/api/plan/check', { method: 'POST', body: { files: [] } });
  assert.deepEqual(chk.never, [{ id: ID.typed, title: 'check the QA bugs' }]);
  // undo: only an id of the list
  assert.equal((await api('/api/plan/never', { method: 'POST', body: { id: ID.other, on: false } })).status, 404);
  assert.equal((await api('/api/plan/never', { method: 'POST', body: { id: ID.typed, on: false } })).status, 200);
  assert.ok((await api('/api/plan')).body.suggestions.some((s) => s.id === ID.typed));
  // all at once
  await api('/api/plan/never', { method: 'POST', body: { id: ID.typed, on: true } });
  assert.equal((await api('/api/plan/never', { method: 'POST', body: { all: true } })).status, 200);
  st = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-state.json'), 'utf8'));
  assert.deepEqual(st.planNever, []);
});
