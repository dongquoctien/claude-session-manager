import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// "From Jira" (saved Jira filters → tickets with no session yet), terminal
// colours and the trash routes, against a fake ~/.claude. Jira is a fake
// injected through taskDeps; nothing leaves the machine, nothing is launched
// (dryRun), and the Windows Terminal fragment is not written (installSchemes).
const TOKEN = 'test-token-queue';
let baseUrl;
let server;
let cfg;
let repoDir;
const searched = [];

const ID = {
  requests: 'd0000000-0000-4000-8000-000000000001', // renamed "Requests": filter 100 resumes it
  todo: 'd0000000-0000-4000-8000-000000000002', // started with /todo in the main checkout
  done: 'd0000000-0000-4000-8000-000000000003', // worked on ABC-3's branch
};

function writeConv(slug, id, lines, ageMin = 1) {
  const folder = path.join(cfg, 'projects', slug);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${id}.jsonl`);
  fs.writeFileSync(file, lines.map((o) => JSON.stringify(o)).join('\n') + '\n');
  const t = new Date(Date.now() - ageMin * 60_000);
  fs.utimesSync(file, t, t);
}

const issue = (key, extra = {}) => ({
  key, project: key.split('-')[0], summary: `Summary of ${key}`, status: 'To Do', statusCategory: 'new',
  type: 'Task', priority: 'Medium', due: null, parent: null, ...extra,
});
const FILTERS = {
  100: { name: 'Team requests', issues: [issue('ABC-1'), issue('REQ-5')] },
  200: { name: 'Mine overdue', issues: [issue('ABC-2', { due: '2020-01-01' }), issue('ABC-3')] },
};

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-queue-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-queue-repo-'));
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://example.atlassian.net',
    jiraEmail: 'me@example.com',
    projectKeys: ['ABC'],
    taskCommand: '/todo {key}',
    jiraFilters: [
      { id: '100', name: 'Team requests', command: '/req-fix {key}', run: 'resume', session: 'Requests' },
      { id: '200', name: 'Mine overdue', command: '', run: 'new', session: '' },
    ],
    skipProjects: ['REQ'],
  }));
  writeConv('D--repo', ID.requests, [
    { type: 'user', message: { content: 'requests of the day' }, cwd: repoDir, gitBranch: 'develop' },
    { type: 'custom-title', customTitle: 'Requests' },
  ], 5);
  writeConv('D--repo', ID.todo, [
    { type: 'user', message: { content: '<command-name>/todo</command-name>\n<command-args>ABC-0</command-args>' }, cwd: repoDir, gitBranch: 'ABC-0-x' },
  ], 10);
  writeConv('D--repo', ID.done, [
    { type: 'user', message: { content: 'fix it' }, cwd: repoDir, gitBranch: 'ABC-3-fix' },
  ], 20);

  const { server: srv } = createServer({
    token: TOKEN,
    cacheMs: 0,
    installSchemes: false,
    taskDeps: {
      firstWaitMs: 2000,
      loadJiraToken: async () => ({ email: 'me@example.com', token: 'fake' }),
      fetchIssues: async () => new Map(),
      fetchMyPrs: async () => ({ ok: true, prs: [] }),
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'me' }),
      searchFilter: async (cred, id) => { searched.push({ site: cred.site, id }); return FILTERS[id].issues; },
      fetchFilter: async (cred, id) => {
        if (!FILTERS[id]) throw Object.assign(new Error('HTTP 404'), { status: 404 });
        return { id, name: FILTERS[id].name };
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
});

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: { 'x-csm-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const readState = () => {
  try { return JSON.parse(fs.readFileSync(path.join(cfg, 'csm-state.json'), 'utf8')); } catch { return {}; }
};

test('the queue lists the tickets with no session; skipped / with sessions are "not listed"', async () => {
  const { status, body } = await api('/api/tasks?queue=1');
  assert.equal(status, 200);
  const q = body.queue;
  assert.ok(q && q.at, 'filters were read');
  assert.ok(searched.every((s) => s.site === 'https://example.atlassian.net'));
  assert.deepEqual(q.items.map((x) => x.key), ['ABC-2', 'ABC-1'], 'overdue first');
  assert.equal(q.items[0].command, '/todo ABC-2', 'no filter command → the task command');
  assert.equal(q.items[1].command, '/req-fix ABC-1');
  assert.deepEqual(Object.fromEntries(q.others.map((x) => [x.key, x.why])), { 'REQ-5': 'skipped', 'ABC-3': 'sessions' });
  const [f100, f200] = q.filters;
  assert.equal(f100.target.id, ID.requests, 'resumes the session renamed "Requests"');
  assert.equal(f200.target, null);
  assert.equal(f200.folder, repoDir, 'where /todo was last started');
  assert.ok(q.members['100'].includes('REQ-5'));
});

test('summary=1 carries the queue for the floating button\'s menu', async () => {
  const { body } = await api('/api/tasks?summary=1');
  assert.equal(body.queue.inMenu, true);
  assert.equal(body.queue.count, 2);
  assert.deepEqual(body.queue.items.map((x) => [x.key, x.command]), [['ABC-2', '/todo ABC-2'], ['ABC-1', '/req-fix ABC-1']]);
  assert.equal(body.queue.filters[0].target.id, ID.requests);
});

test('start: resume the named session with the command, or a new session in the folder (dry run)', async () => {
  const r1 = await api('/api/queue/start', { method: 'POST', body: { filter: '100', key: 'ABC-1', dryRun: true, terminal: 'powershell' } });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.dryRun, true);
  assert.equal(r1.body.command, '/req-fix ABC-1');
  const flat = JSON.stringify(r1.body.args);
  assert.ok(flat.includes(ID.requests) && flat.includes('--resume') && flat.includes('/req-fix ABC-1'));

  const r2 = await api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-2', dryRun: true, terminal: 'powershell' } });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.firstCommand, '/todo ABC-2');
  assert.equal(r2.body.cwd, repoDir);
  assert.equal(r2.body.taskKey, 'ABC-2');
  assert.match(r2.body.name, /^ABC-2 Summary of ABC-2/);

  // "New session instead" for a resume filter
  const r3 = await api('/api/queue/start', { method: 'POST', body: { filter: '100', key: 'ABC-1', mode: 'new', dryRun: true, terminal: 'powershell' } });
  assert.equal(r3.body.firstCommand, '/req-fix ABC-1');
  assert.equal(r3.body.cwd, repoDir);

  assert.equal(readState().queueStarted, undefined, 'a dry run records nothing');
});

test('start refuses a ticket that is not in that filter, or a filter not in the settings', async () => {
  assert.equal((await api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-1', dryRun: true } })).status, 404);
  assert.equal((await api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-99', dryRun: true } })).status, 404);
  assert.equal((await api('/api/queue/start', { method: 'POST', body: { filter: '999', key: 'ABC-2', dryRun: true } })).status, 404);
  assert.equal((await api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-2; calc', dryRun: true } })).status, 404);
});

test('the terminal colours follow the page theme (Windows Terminal only)', async () => {
  const r = await api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-2', dryRun: true, terminal: 'wt', theme: 'light' } });
  assert.equal(r.status, 200);
  if (r.body.terminal === 'wt') {
    const a = r.body.args;
    assert.equal(a[a.indexOf('--colorScheme') + 1], 'CSM Light');
    const settingsFile = a[a.indexOf('--settings') + 1];
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { theme: 'auto' });
    assert.ok(settingsFile.startsWith(cfg));
  }
  // the page reports its theme; the floating button's menu uses it
  assert.equal((await api('/api/ui-theme', { method: 'POST', body: { theme: 'dark' } })).body.theme, 'dark');
  assert.equal((await api('/api/ui-theme', { method: 'POST', body: { theme: 'neon' } })).body.theme, 'dark');
  const d = await api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-2', dryRun: true, terminal: 'wt' } });
  if (d.body.terminal === 'wt') {
    assert.equal(d.body.args[d.body.args.indexOf('--colorScheme') + 1], 'CSM Dark');
    const sf = d.body.args[d.body.args.indexOf('--settings') + 1];
    assert.deepEqual(JSON.parse(fs.readFileSync(sf, 'utf8')), { theme: 'auto' }, 'dark too: claude matches the tab it is in');
  }
  // Terminal colours from the button's menu
  assert.equal((await api('/api/settings/terminal', { method: 'POST', body: { terminalColors: 'off' } })).status, 200);
  const off = await api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-2', dryRun: true, terminal: 'wt', theme: 'light' } });
  assert.ok(!off.body.args.includes('--colorScheme'));
  assert.ok(!off.body.args.includes('--settings'), 'off: claude keeps the user\'s own theme');
  assert.equal((await api('/api/settings/terminal', { method: 'POST', body: { terminalColors: 'neon' } })).status, 400);
  const s = await api('/api/settings');
  assert.equal(s.body.settings.terminalColors, 'off');
  assert.equal(s.body.settings.jiraFilters.length, 2, 'the rest of the settings is kept');
  assert.ok(s.body.terminal && 'wt' in s.body.terminal && 'installed' in s.body.terminal);
  assert.equal(s.body.terminal.uiTheme, 'dark');
  await api('/api/settings/terminal', { method: 'POST', body: { terminalColors: 'follow' } });
});

test('sessions as tabs of one Windows Terminal window (button menu / Task settings › App)', async () => {
  const start = () => api('/api/queue/start', { method: 'POST', body: { filter: '200', key: 'ABC-2', dryRun: true, terminal: 'wt' } });
  const before = await start();
  if (before.body.terminal === 'wt') assert.ok(!before.body.args.includes('-w'), 'off by default: a window each');
  const on = await api('/api/settings/terminal', { method: 'POST', body: { terminalTabs: true } });
  assert.equal(on.status, 200);
  assert.equal(on.body.terminalTabs, true);
  assert.equal(on.body.terminalColors, 'follow', 'the colours are kept');
  const r = await start();
  if (r.body.terminal === 'wt') {
    assert.deepEqual(r.body.args.slice(0, 2), ['-w', 'csm']);
    assert.ok(r.body.args.includes('new-tab'));
  }
  // with the colours off it is still a tab
  await api('/api/settings/terminal', { method: 'POST', body: { terminalColors: 'off' } });
  const off = await start();
  if (off.body.terminal === 'wt') assert.deepEqual(off.body.args.slice(0, 2), ['-w', 'csm']);
  assert.equal((await api('/api/settings/terminal', { method: 'POST', body: { terminalTabs: 'yes' } })).status, 400);
  assert.equal((await api('/api/settings/terminal', { method: 'POST', body: {} })).status, 400);
  assert.equal((await api('/api/settings/terminal', { method: 'POST', body: { terminalTabs: false, terminalColors: 'follow' } })).status, 200);
  const s = await api('/api/settings');
  assert.equal(s.body.settings.terminalTabs, false);
  assert.equal(s.body.settings.terminalColors, 'follow');
  assert.equal(s.body.settings.jiraFilters.length, 2, 'the rest of the settings is kept');
});

test('hide until tomorrow, then list it again', async () => {
  const h = await api('/api/queue/hide', { method: 'POST', body: { key: 'ABC-2' } });
  assert.equal(h.status, 200);
  assert.ok(h.body.until > Date.now());
  let q = (await api('/api/tasks')).body.queue;
  assert.deepEqual(q.items.map((x) => x.key), ['ABC-1']);
  assert.equal(q.others.find((x) => x.key === 'ABC-2').why, 'hidden');
  await api('/api/queue/hide', { method: 'POST', body: { key: 'ABC-2', hide: false } });
  q = (await api('/api/tasks')).body.queue;
  assert.deepEqual(q.items.map((x) => x.key), ['ABC-2', 'ABC-1']);
  assert.equal((await api('/api/queue/hide', { method: 'POST', body: { key: 'ABC-77' } })).status, 404);
});

test('"Done in another conversation" (Today\'s plan) keeps a ticket off the queue, across days; undone from here', async () => {
  const file = path.join(cfg, 'csm-state.json');
  const saved = readState();
  try {
    // ABC-1 marked today; ABC-2 marked on another day by 0.9.1 (planDay).
    fs.writeFileSync(file, JSON.stringify({
      ...saved,
      doneIn: { 'ABC-1': { id: ID.done, at: Date.now() } },
      planDay: { date: '2000-01-01', parked: [], doneIn: { 'ABC-2': { id: ID.requests, at: Date.now() - 86400_000 } } },
    }));
    let q = (await api('/api/tasks')).body.queue;
    assert.deepEqual(q.items.map((x) => x.key), []);
    const by = Object.fromEntries(q.others.map((x) => [x.key, x]));
    assert.equal(by['ABC-1'].why, 'doneIn');
    assert.equal(by['ABC-1'].via, 'fix it');
    assert.equal(by['ABC-2'].why, 'doneIn', 'the old day\'s mark still counts');
    assert.equal(by['ABC-2'].via, 'Requests');

    // Undo from From Jira: the ticket is in no plan, but it is marked.
    assert.equal((await api('/api/plan/done-in', { method: 'POST', body: { keys: ['ABC-1'], id: null } })).status, 200);
    assert.equal((await api('/api/plan/done-in', { method: 'POST', body: { keys: ['ABC-9'], id: null } })).status, 404, 'not marked, not in the plan');
    assert.equal((await api('/api/plan/done-in', { method: 'POST', body: { keys: ['ABC-1'], id: ID.done } })).status, 404, 'marking needs the plan');
    const st = readState();
    assert.deepEqual(Object.keys(st.doneIn), ['ABC-2'], 'the 0.9.1 mark moved to doneIn');
    assert.equal(st.planDay.doneIn, undefined);
    q = (await api('/api/tasks')).body.queue;
    assert.deepEqual(q.items.map((x) => x.key), ['ABC-1']);

    // A mark whose conversation is gone counts for nothing.
    fs.writeFileSync(file, JSON.stringify({ ...readState(), doneIn: { 'ABC-2': { id: 'd0000000-0000-4000-8000-00000000dead', at: Date.now() } } }));
    q = (await api('/api/tasks')).body.queue;
    assert.deepEqual(q.items.map((x) => x.key), ['ABC-2', 'ABC-1']);
  } finally {
    fs.writeFileSync(file, JSON.stringify(saved));
  }
});

test('a filter\'s name from its link (saved site + stored token)', async () => {
  const ok = await api(`/api/jira/filter?id=${encodeURIComponent('https://example.atlassian.net/issues/?filter=200')}`);
  assert.deepEqual(ok.body, { ok: true, id: '200', name: 'Mine overdue' });
  const missing = await api('/api/jira/filter?id=4040');
  assert.equal(missing.body.ok, false);
  assert.match(missing.body.error, /No filter 4040/);
  assert.equal((await api('/api/jira/filter?id=abc')).status, 400);
});

test('trash: stats, and "delete for good" only for whole days ≥ 1', async () => {
  const t = await api('/api/trash?days=30');
  assert.deepEqual([t.body.count, t.body.older, t.body.days], [0, 0, 30]);
  assert.equal((await api('/api/trash/empty', { method: 'POST', body: { olderThanDays: 0 } })).status, 400);
  assert.equal((await api('/api/trash/empty', { method: 'POST', body: { olderThanDays: 1.5 } })).status, 400);
  const e = await api('/api/trash/empty', { method: 'POST', body: { olderThanDays: 30 } });
  assert.equal(e.status, 200);
  assert.equal(e.body.removed, 0);
});
