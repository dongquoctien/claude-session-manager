import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// A fake ~/.claude with task settings and a few conversations; Jira and gh are
// fakes injected through taskDeps (nothing leaves the machine).
const TOKEN = 'test-token-tasks';
let baseUrl;
let server;
let cfg;
const jiraCalls = [];
let repoDir;

const ID = {
  branch: 'b0000000-0000-4000-8000-000000000001',
  sub: 'b0000000-0000-4000-8000-000000000002',
  guess: 'b0000000-0000-4000-8000-000000000003',
  routine: 'b0000000-0000-4000-8000-000000000004',
  voc: 'b0000000-0000-4000-8000-000000000005',
  plain: 'b0000000-0000-4000-8000-000000000006',
  // ELS-9 was done in ELS-8's worktree (cd'd in, so every record says develop)
  work: 'b0000000-0000-4000-8000-000000000007',
  // a newer ELS-9 conversation that never left develop
  later: 'b0000000-0000-4000-8000-000000000008',
  // ELS-10: worked on its branch, then went back to develop
  back: 'b0000000-0000-4000-8000-000000000009',
};

function writeConv(slug, id, lines, ageMin = 1) {
  const folder = path.join(cfg, 'projects', slug);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((o) => JSON.stringify(o)).join('\n') + '\n');
  const t = new Date(Date.now() - ageMin * 60_000);
  fs.utimesSync(file, t, t);
}

const issues = {
  'ELS-5120': { key: 'ELS-5120', summary: 'Cancellation fee shows the wrong currency', status: 'Ready for Prod', type: 'Story', subtask: false, parent: null, links: [] },
  'ELS-5121': { key: 'ELS-5121', summary: 'DEV QA', status: 'Done', due: '2026-01-05', type: 'Sub-task', subtask: true, parent: { key: 'ELS-5120', summary: 'Cancellation fee shows the wrong currency', status: 'Ready for Prod', type: 'Story' }, links: [] },
  'ELS-7': { key: 'ELS-7', summary: 'Rounding', status: 'In Progress', type: 'Bug', subtask: false, parent: null, links: [] },
  'ELS-9': { key: 'ELS-9', summary: 'Follow-up', status: 'In Progress', due: '2030-01-05', type: 'Bug', subtask: false, parent: null, links: [] },
};

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-tasks-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-repo-'));
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://example.atlassian.net',
    jiraEmail: 'me@example.com',
    projectKeys: ['ELS'],
    taskCommand: '/todo-ticket {key}',
    routines: [{ id: 'review', label: 'Review PR', commands: ['/review-pr'] }],
    finishedStatuses: ['Done'],
    githubRepos: ['o/oh-api'],
    rules: { masterBranch: 'master', ready: ['Ready for Prod'], commands: { prPost: '/pr-post {key}', openPrMaster: '/open-pr {key}' } },
  }));
  const cwd = repoDir;
  writeConv('D--oh-api', ID.branch, [
    { type: 'user', message: { content: 'fix the fee' }, cwd, gitBranch: 'ELS-5120-cancel-fee' },
    { type: 'ai-title', aiTitle: 'Cancel fee currency' },
  ], 1);
  writeConv('D--oh-admin', ID.sub, [
    { type: 'user', message: { content: 'verify on DEV' }, cwd, gitBranch: 'master' },
    { type: 'custom-title', customTitle: 'ELS-5121 DEV QA' },
  ], 5);
  writeConv('D--oh-api', ID.guess, [
    { type: 'user', message: { content: 'look at rounding' }, cwd, gitBranch: 'develop' },
    { type: 'ai-title', aiTitle: 'Investigate ELS-7 rounding' },
  ], 10);
  writeConv('D--oh-api', ID.routine, [
    { type: 'user', message: { content: '<command-name>/review-pr</command-name>\n<command-args></command-args>' }, cwd, gitBranch: 'develop' },
    { type: 'user', message: { content: 'go' } },
  ], 20);
  writeConv('D--oh-api', ID.voc, [
    { type: 'user', message: { content: 'voc' }, cwd, gitBranch: 'ELS-1-a' },
    { type: 'user', message: { content: 'x' }, gitBranch: 'ELS-2-b' },
    { type: 'user', message: { content: 'y' }, gitBranch: 'ELS-3-c' },
  ], 30);
  writeConv('D--oh-api', ID.plain, [
    { type: 'user', message: { content: 'hello' }, cwd, gitBranch: 'main' },
  ], 40);
  const wt = path.join(repoDir, '.claude', 'worktree', 'ELS-8-shared-fix');
  writeConv('D--oh-api', ID.work, [
    { type: 'user', message: { content: 'fix it' }, cwd, gitBranch: 'develop' },
    { type: 'user', message: { content: 'go on' }, cwd: wt, gitBranch: 'develop' },
    { type: 'custom-title', customTitle: 'ELS-9' },
  ], 50);
  writeConv('D--oh-api', ID.later, [
    { type: 'user', message: { content: 'open the PR' }, cwd, gitBranch: 'develop' },
    { type: 'custom-title', customTitle: 'ELS-9 open PR' },
  ], 45);
  writeConv('D--oh-api', ID.back, [
    { type: 'user', message: { content: 'build it' }, cwd, gitBranch: 'ELS-10-feature' },
    { type: 'user', message: { content: 'cherry-pick' }, cwd, gitBranch: 'ELS-10-feature-develop' },
    { type: 'user', message: { content: 'done' }, cwd, gitBranch: 'develop' },
    { type: 'custom-title', customTitle: 'ELS-10' },
  ], 60);

  const { server: srv } = createServer({
    token: TOKEN,
    cacheMs: 0,
    taskDeps: {
      firstWaitMs: 2000,
      loadJiraToken: async () => ({ email: 'me@example.com', token: 'fake' }),
      fetchIssues: async (cred, keys) => {
        jiraCalls.push({ site: cred.site, keys });
        return new Map(keys.filter((k) => issues[k]).map((k) => [k, issues[k]]));
      },
      fetchMyPrs: async () => ({ ok: true, prs: [
        { repo: 'o/oh-api', number: 1890, title: 't', url: 'u', base: 'master', head: 'ELS-5120-x', isDraft: true, state: 'OPEN', reviewDecision: null, unresolved: 0, key: 'ELS-5120' },
        { repo: 'o/oh-api', number: 2119, title: 'ELS-8 fix', url: 'u', base: 'master', head: 'ELS-8-shared-fix', isDraft: false, state: 'MERGED', reviewDecision: null, unresolved: 0, key: 'ELS-8' },
        { repo: 'o/oh-api', number: 2120, title: 'ELS-8 fix', url: 'u', base: 'develop', head: 'ELS-8-shared-fix-develop', isDraft: false, state: 'MERGED', reviewDecision: null, unresolved: 0, key: 'ELS-8' },
      ] }),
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
});

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: { 'x-csm-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const byId = (list, id) => list.find((s) => s.id === id);

test('/api/sessions: every row says which task it belongs to', async () => {
  const { body } = await api('/api/sessions');
  assert.deepEqual(byId(body.sessions, ID.branch).task, { key: 'ELS-5120', source: 'branch', sure: true, routine: null, branchKeys: 0 });
  assert.equal(byId(body.sessions, ID.sub).task.source, 'rename');
  assert.equal(byId(body.sessions, ID.guess).task.sure, false);
  assert.equal(byId(body.sessions, ID.routine).task.routine, 'review');
  assert.equal(byId(body.sessions, ID.plain).task, null);
});

test('/api/tasks: grouped, sub-task rolled up, next step, routines; Jira only for task keys', async () => {
  const { status, body } = await api('/api/tasks');
  assert.equal(status, 200);
  assert.ok(jiraCalls.length >= 1);
  assert.ok(jiraCalls.every((c) => c.site === 'https://example.atlassian.net'));
  assert.ok(!jiraCalls.flatMap((c) => c.keys).includes('ELS-1'), 'the VOC conversation is not filed');
  assert.equal(body.rollup['ELS-5121'], 'ELS-5120');
  const t = body.tasks['ELS-5120'];
  assert.deepEqual(t.keys.sort(), ['ELS-5120', 'ELS-5121']);
  assert.equal(t.issue.status, 'Ready for Prod');
  assert.equal(t.next.id, 'prPost');
  assert.equal(t.next.command, '/pr-post ELS-5120');
  assert.equal(t.prs.length, 1);
  assert.equal(body.actionable, 1);
  assert.equal(body.routines[0].id, 'review');
  assert.equal(body.routines[0].last.id, ID.routine);
  assert.ok(!JSON.stringify(body).includes('fake'), 'no token in the answer');
  const sum = await api('/api/tasks?summary=1');
  assert.equal(sum.body.actionable, 1);
});

test('/api/tasks: each task carries its Jira due date; a Done sub-task\'s sets none', async () => {
  const { body } = await api('/api/tasks');
  assert.deepEqual(body.tasks['ELS-9'].due, { date: '2030-01-05', key: 'ELS-9' });
  assert.equal(body.tasks['ELS-5120'].due, null, 'no date of its own, and its only sub-task is Done');
  assert.equal(body.tasks['ELS-9'].issue.due, '2030-01-05');
});

test('search matches the task key and its Jira status', async () => {
  const byKey = await api('/api/sessions?q=els-5120');
  assert.ok(byId(byKey.body.sessions, ID.branch));
  const byStatus = await api('/api/sessions?q=' + encodeURIComponent('ready for prod'));
  assert.ok(byId(byStatus.body.sessions, ID.branch));
  assert.ok(!byId(byStatus.body.sessions, ID.plain));
});

test('link / unlink: only scanned ids, only configured keys', async () => {
  assert.equal((await api('/api/task/link', { method: 'POST', body: { id: 'nope', key: 'ELS-1' } })).status, 404);
  const bad = await api('/api/task/link', { method: 'POST', body: { id: ID.plain, key: 'FOO-1' } });
  assert.equal(bad.status, 400);
  const ok = await api('/api/task/link', { method: 'POST', body: { id: ID.plain, key: 'https://example.atlassian.net/browse/ELS-9' } });
  assert.deepEqual(ok.body, { ok: true, id: ID.plain, key: 'ELS-9' });
  let s = byId((await api('/api/sessions')).body.sessions, ID.plain);
  assert.equal(s.task.key, 'ELS-9');
  assert.equal(s.task.source, 'linked');
  await api('/api/task/link', { method: 'POST', body: { id: ID.branch, key: null } });
  s = byId((await api('/api/sessions')).body.sessions, ID.branch);
  assert.equal(s.task.key, null);
  assert.equal(s.task.source, 'unlinked');
  await api('/api/task/link', { method: 'POST', body: { id: ID.branch, key: 'ELS-5120' } });
});

test('confirm and dismiss a guess', async () => {
  const d = await api('/api/task/dismiss', { method: 'POST', body: { id: ID.guess } });
  assert.equal(d.body.key, 'ELS-7');
  assert.equal(byId((await api('/api/sessions')).body.sessions, ID.guess).task, null);
  assert.equal((await api('/api/task/confirm', { method: 'POST', body: { id: ID.guess } })).status, 409);
  const st = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-state.json'), 'utf8'));
  assert.deepEqual(st.dismissed[ID.guess], ['ELS-7']);
  // Linking again clears the dismissal.
  await api('/api/task/link', { method: 'POST', body: { id: ID.guess, key: 'ELS-7' } });
  assert.equal(byId((await api('/api/sessions')).body.sessions, ID.guess).task.key, 'ELS-7');
});

test('settings: validated on save, never return a token', async () => {
  const g = await api('/api/settings?gh=1');
  assert.equal(g.body.settings.jiraSite, 'https://example.atlassian.net');
  assert.equal(typeof g.body.hasJiraToken, 'boolean');
  assert.equal(g.body.gh.signedIn, true);
  assert.ok(!('token' in g.body.settings));
  const saved = await api('/api/settings', { method: 'POST', body: { settings: { ...g.body.settings, jiraSite: 'http://insecure.example.com', taskCommand: 'rm -rf /' } } });
  assert.equal(saved.body.settings.jiraSite, '');
  assert.equal(saved.body.settings.taskCommand, '');
  await api('/api/settings', { method: 'POST', body: { settings: g.body.settings } });
  assert.equal((await api('/api/jira/test', { method: 'POST', body: { site: 'http://x.y' } })).status, 400);
  // The stored token is never sent to a site that is only being typed.
  const other = await api('/api/jira/test', { method: 'POST', body: { site: 'https://other.example.com', email: 'me@example.com' } });
  assert.equal(other.status, 400);
  assert.match(other.body.error, /only sent to https:\/\/example\.atlassian\.net/);
});

test('/api/new: task linked, first command built from settings (never free text)', async () => {
  const r = await api('/api/new', { method: 'POST', body: { cwd: repoDir, taskKey: 'ELS-5120', firstCommand: { kind: 'todo' }, dryRun: true, terminal: 'powershell' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.firstCommand, '/todo-ticket ELS-5120');
  assert.equal(r.body.taskKey, 'ELS-5120');
  assert.match(r.body.args.join(' '), /'\/todo-ticket ELS-5120'$/);
  const free = await api('/api/new', { method: 'POST', body: { cwd: repoDir, firstCommand: { kind: 'text', text: '/evil' }, dryRun: true } });
  assert.equal(free.status, 400);
  const badKey = await api('/api/new', { method: 'POST', body: { cwd: repoDir, taskKey: 'X; rm', dryRun: true } });
  assert.equal(badKey.status, 400);
  const plain = await api('/api/new', { method: 'POST', body: { cwd: repoDir, dryRun: true, terminal: 'powershell' } });
  assert.equal(plain.body.firstCommand, null);
});

test('/api/routine/open resumes the routine\'s latest session (dry run); unknown -> 404', async () => {
  const r = await api('/api/routine/open', { method: 'POST', body: { routineId: 'review', dryRun: true, terminal: 'powershell' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.id, ID.routine);
  assert.equal((await api('/api/routine/open', { method: 'POST', body: { routineId: 'nope' } })).status, 404);
});

test('/api/task/preview shows the issue and how many conversations it has', async () => {
  const r = await api('/api/task/preview?key=' + encodeURIComponent('els-5120'));
  assert.equal(r.body.key, 'ELS-5120');
  assert.equal(r.body.issue.summary, 'Cancellation fee shows the wrong currency');
  assert.ok(r.body.sessions >= 1);
  assert.equal((await api('/api/task/preview?key=nope')).status, 400);
});

test('a conversation that sat on 3+ task branches ends up unfiled once its branches are read', async () => {
  let s;
  for (let i = 0; i < 30; i++) {
    s = byId((await api('/api/sessions')).body.sessions, ID.voc);
    if (s.task && s.task.source === 'multi') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(s.task.key, null);
  assert.equal(s.task.source, 'multi');
  assert.equal(s.task.branchKeys, 3);
});

/** Poll until the background branch / folder history pass has run. */
async function settle(check) {
  for (let i = 0; i < 40; i++) {
    const v = await check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

test('a task conversation back on develop shows the branch its work was done on', async () => {
  const s = await settle(async () => {
    const x = byId((await api('/api/sessions')).body.sessions, ID.back);
    return x && x.taskBranch ? x : null;
  });
  assert.equal(s.branch, 'develop');
  assert.deepEqual(s.taskBranch, { name: 'ELS-10-feature', via: 'branch' }, 'the branch the others extend, not its -develop copy');
  assert.equal(byId((await api('/api/sessions')).body.sessions, ID.branch).taskBranch, null, 'its branch already names the task');
});

test('a task with no PR of its own gets the PRs of the worktree branch it was done in; its next step runs in that conversation', async () => {
  const t = await settle(async () => {
    const x = (await api('/api/tasks')).body.tasks['ELS-9'];
    return x && x.prs.length ? x : null;
  });
  assert.deepEqual(t.prs.map((p) => [p.number, p.via]), [[2119, 'ELS-8-shared-fix'], [2120, 'ELS-8-shared-fix']]);
  assert.equal(t.runIn.id, ID.work, 'the conversation that worked in a worktree, not the newer one on develop');
  assert.equal(t.runIn.title, 'ELS-9');
  assert.equal(t.runIn.live, false);
  // A task that has PRs of its own never borrows.
  assert.ok((await api('/api/tasks')).body.tasks['ELS-5120'].prs.every((p) => !p.via));
});

test('/api/open runs a next step in an existing conversation: resumed with the command built from settings', async () => {
  const r = await api('/api/open', { method: 'POST', body: { id: ID.work, command: { kind: 'rule', id: 'openPrMaster', key: 'ELS-9' }, dryRun: true, terminal: 'powershell' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.command, '/open-pr ELS-9');
  assert.ok(r.body.args.join(' ').includes('--resume'));
  assert.match(r.body.args[r.body.args.length - 1], /\/open-pr ELS-9/);
  const plain = await api('/api/open', { method: 'POST', body: { id: ID.work, dryRun: true, terminal: 'powershell' } });
  assert.ok(!plain.body.args.join(' ').includes('/open-pr'), 'no command unless asked for');
  assert.equal(plain.body.command, undefined);
  for (const command of [
    { kind: 'rule', id: 'nope', key: 'ELS-9' },
    { kind: 'rule', id: 'openPrMaster', key: 'X; rm -rf' },
    { kind: 'text', text: '/evil' },
    { kind: 'todo', key: 'ELS-9' },
  ]) {
    const bad = await api('/api/open', { method: 'POST', body: { id: ID.work, command, dryRun: true } });
    assert.equal(bad.status, 400, JSON.stringify(command));
  }
});

test('/api/settings/check: a settings file checked as on a save, nothing written', async () => {
  const file = path.join(cfg, 'csm-settings.json');
  const before = fs.readFileSync(file, 'utf8');
  const got = await api('/api/settings');
  assert.match(got.body.version, /^\d+\.\d+\.\d+/, 'the version goes into an exported file');
  const r = await api('/api/settings/check', { method: 'POST', body: { settings: {
    jiraSite: 'http://plain.example.com', projectKeys: ['ABC', 'not a key'], approvalsNeeded: 9,
    rules: 'odd', deploys: { envs: 'odd' }, plan: null, unknownField: 1,
  } } });
  assert.equal(r.status, 200);
  assert.equal(r.body.settings.jiraSite, '', 'only https sites');
  assert.deepEqual(r.body.settings.projectKeys, ['ABC']);
  assert.equal(r.body.settings.approvalsNeeded, 5);
  assert.equal(typeof r.body.settings.rules.commands, 'object', 'odd parts come back as defaults');
  assert.ok(!('unknownField' in r.body.settings));
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'nothing written');
  for (const settings of [null, [], 'x']) assert.equal((await api('/api/settings/check', { method: 'POST', body: { settings } })).status, 400);
});
