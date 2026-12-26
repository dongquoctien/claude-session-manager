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
const calls = { read: 0, write: [], books: [], facts: [], dl: [], signIn: [], signOut: 0, slept: 0 };
let readFails = null;
/** How the workbook closed at the next read (a dialog csm had to close = changes Excel could not upload). */
let closeInfo = null;
let onWrite = null;
let git = {};
// The desktop app's SharePoint download: not signed in until a test signs
// in. dlTable: what SharePoint holds (null: the same as the sheet).
let webState = 'signin';
let dlTable = null;
let onSleep = null;
const clone = (x) => JSON.parse(JSON.stringify(x));
/** A write as excel.js makes it: cells of rows found by what they hold, new rows at the bottom. */
function apply(ops) {
  for (const e of ops.edits || []) table.find((r) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => r[k] === e.match[k]))[e.field] = e.to;
  const added = (ops.adds || []).map((a) => { const row = last() + 1; table.push(R(row, a)); return { repo: a.repo, row }; });
  return { ok: true, cells: (ops.edits || []).length, added, ms: 5 };
}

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
      sleep: async (ms) => { calls.slept++; clock += ms; if (onSleep) onSleep(); },
      download: async (url) => {
        calls.dl.push(url);
        if (webState !== 'ok') return { ok: false, code: webState, error: webState === 'signin' ? 'not signed in to SharePoint' : 'SharePoint answered 500' };
        return { ok: true, buf: Buffer.from(JSON.stringify(dlTable || table)), ms: 3 };
      },
      readXlsx: (buf) => { const rows = JSON.parse(String(buf)); return { ok: true, sheet: 'QUEUE', last: Math.max(...rows.map((x) => x.row)), rows, close: null }; },
      signIn: async (url) => { calls.signIn.push(url); webState = 'ok'; return { ok: true }; },
      signOut: async () => { calls.signOut++; webState = 'signin'; },
      branchPushState: async (folder, branch) => git[branch] || { known: true, ahead: 0, dirty: 0, noRemote: false },
      resolveShareLink: async (l) => {
        if (l !== LINK) return { ok: false, code: 'link', error: 'This is a sharing link: open it once.' };
        calls.read++;
        return { ok: true, workbook: FILE, read: { ok: true, sheet: 'QUEUE', last: last(), rows: JSON.parse(JSON.stringify(table)), ms: 5 } };
      },
      readSheet: async (book) => {
        calls.read++;
        calls.books.push(book);
        return readFails || { ok: true, sheet: 'QUEUE', last: last(), rows: JSON.parse(JSON.stringify(table)), ms: 5, close: closeInfo };
      },
      writeSheet: async (book, ops) => {
        assert.equal(book, FILE, 'writes go to the file itself');
        calls.write.push(ops);
        if (onWrite) return onWrite(ops);
        return apply(ops);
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
  assert.equal(s.staging.link, LINK, 'and the link is kept, to check writes on the shared file through');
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
  assert.deepEqual(w.body, { ok: true, cells: 2, uploaded: null, verified: 'shared', shared: true, on: 'link' });
  assert.deepEqual(calls.write[0].edits.map((e) => [e.field, e.from, e.to]), [['status', 'Waiting', 'Selected'], ['due', dateCell('2026-12-24'), dateCell('2026-12-17')]], 'text and row numbers of the request are ignored');
  assert.equal(calls.read, reads + 2, 'the shared file through its link, then this computer\'s copy');
  assert.equal(calls.books.at(-2), `${LINK}?download=1`);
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

test('changes Excel could not upload stop every write until a read closes the workbook cleanly', async () => {
  const n = calls.write.length;
  const c = { id: 'abc-1|api|abc-1-fix|qa failed', set: 'batch' };
  closeInfo = { dialog: 'Performing cleanup', dismissed: true, cleared: false };
  await api('/api/staging/refresh', {});
  const d = await tasks();
  assert.equal(d.staging.pending.mine, false);
  assert.equal(d.staging.checks, 'shared');
  const p = await api('/api/staging/plan', { changes: [c] });
  assert.equal(p.status, 409);
  assert.match(p.body.error, /could not upload to the shared file yet .*Nothing was written/);
  assert.equal((await api('/api/staging/add?key=ABC-1')).status, 409, 'no new row either');
  assert.ok(!fs.readFileSync(path.join(cfg, 'csm-staging.json'), 'utf8').includes('sharepoint'), 'kept on disk without the address');

  closeInfo = { dialog: 'Performing cleanup', dismissed: false, cleared: true };
  await api('/api/staging/refresh', {});
  assert.equal((await tasks()).staging.pending, null, 'the upload went through while it closed');

  // A write of csm's own that Excel could not upload: held too, and said so.
  const { tok } = (await api('/api/staging/plan', { changes: [c] })).body.changes[0];
  onWrite = (ops) => {
    for (const e of ops.edits) table.find((r) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => r[k] === e.match[k]))[e.field] = e.to;
    closeInfo = { dialog: 'Performing cleanup', dismissed: true, cleared: false }; // the read after it meets it again
    return { ok: true, cells: ops.edits.length, added: [], ms: 5, uploaded: false };
  };
  const reads = calls.read;
  const w = await api('/api/staging/write', { changes: [{ ...c, tok }] });
  onWrite = null;
  assert.deepEqual(w.body, { ok: true, cells: 1, uploaded: false, verified: 'local', shared: null, on: 'excel' });
  assert.equal(calls.read, reads + 1, 'the shared file is not read for a write that never reached it');
  assert.equal((await tasks()).staging.pending.mine, true);
  assert.match((await api('/api/staging/plan', { changes: [{ id: 'abc-1|api|abc-1-fix|in batch', take: 'due' }] })).body.error, /csm's last write/);
  closeInfo = null;
  await api('/api/staging/refresh', {});
  assert.equal((await tasks()).staging.pending, null);
  assert.equal(calls.write.length, n + 1);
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
  assert.deepEqual(r.body, { ok: true, added: [{ repo: 'admin', row: 5 }], uploaded: null, verified: 'shared', shared: true, on: 'link' });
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

test('signed in to SharePoint in the desktop app: downloaded, no Excel reads, writes checked on the shared file', async () => {
  const x = () => calls.read;
  let d = await tasks();
  assert.deepEqual(d.staging.web, { can: true, state: 'signin', error: null, signIn: true }, 'not signed in: the page offers Sign in');
  assert.equal(d.staging.source, 'excel');

  let n = x();
  const s = await api('/api/staging/signin', {});
  assert.deepEqual(s.body, { ok: true, read: true, source: 'web' });
  assert.deepEqual(calls.signIn, [FILE], 'the saved workbook\'s address, nothing from the request');
  assert.equal(x(), n, 'read downloaded, not through Excel');
  d = await tasks();
  assert.deepEqual([d.staging.source, d.staging.web.state, d.staging.checks], ['web', 'ok', 'shared']);
  assert.ok(!fs.readFileSync(path.join(cfg, 'csm-staging.json'), 'utf8').includes('sharepoint'), 'kept without the address');

  // Read every minute while it downloads (the page asks every 15s), not every 15.
  const dl = calls.dl.length;
  await tasks();
  await settle();
  assert.equal(calls.dl.length, dl, 'not due yet');
  table.find((r) => r.ticket === 'ABC-3').status = 'QA Passed';
  clock += 2 * MIN;
  await tasks();
  await settle();
  assert.equal(calls.dl.length, dl + 1);
  assert.equal((await tasks()).tasks['ABC-3'].staging.chip.label, 'QA Passed');
  assert.equal(x(), n);
  table.find((r) => r.ticket === 'ABC-3').status = 'In Batch';

  // A write is checked on the shared file once Excel's upload lands (the 2nd download here): no Excel read after it.
  table.push(R(5, { ticket: 'ABC-1', repo: 'admin', branch: 'ABC-1-ui' }));
  await api('/api/staging/refresh', {});
  const cid = 'abc-1|admin|abc-1-ui|waiting';
  const { tok } = (await api('/api/staging/plan', { changes: [{ id: cid, set: 'selected' }] })).body.changes[0];
  onWrite = (ops) => {
    dlTable = clone(table); // SharePoint as it was
    for (const e of ops.edits) table.find((r) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => r[k] === e.match[k]))[e.field] = e.to;
    let polls = 0;
    onSleep = () => { if (++polls === 1) dlTable = null; };
    return { ok: true, cells: ops.edits.length, added: [], ms: 5, uploaded: true };
  };
  n = x();
  const books = calls.books.length;
  let w = await api('/api/staging/write', { changes: [{ id: cid, set: 'selected', tok }] });
  onWrite = null;
  onSleep = null;
  assert.deepEqual(w.body, { ok: true, cells: 1, uploaded: true, verified: 'shared', shared: true, on: 'web' });
  assert.equal(x(), n, 'no Excel read after the write');
  assert.equal(calls.books.length, books, 'nor the sharing link');
  assert.equal((await tasks()).tasks['ABC-1'].staging.rows.find((r) => r.repo === 'admin').status, 'Selected');

  // SharePoint never shows it: 30s, then this computer's Excel copy (the link would only be the same file again).
  git = {};
  table.find((r) => r.repo === 'admin').status = 'QA Failed';
  await api('/api/staging/refresh', {});
  const { tok: tok2 } = (await api('/api/staging/plan', { changes: [{ id: 'abc-1|admin|abc-1-ui|qa failed', set: 'batch' }] })).body.changes[0];
  onWrite = (ops) => {
    dlTable = clone(table);
    for (const e of ops.edits) table.find((r) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => r[k] === e.match[k]))[e.field] = e.to;
    return { ok: true, cells: ops.edits.length, added: [], ms: 5, uploaded: true };
  };
  const slept = calls.slept;
  n = x();
  w = await api('/api/staging/write', { changes: [{ id: 'abc-1|admin|abc-1-ui|qa failed', set: 'batch', tok: tok2 }] });
  onWrite = null;
  assert.deepEqual(w.body, { ok: true, cells: 1, uploaded: true, verified: 'local', shared: false, on: 'excel', late: true });
  assert.equal(calls.slept - slept, 14, 'downloaded 15 times, 2s apart');
  assert.equal(x(), n + 1, 'then Excel once');
  // Excel saved it but has not uploaded it: held, so the same change is not
  // offered and written again on top of a copy the team does not have.
  let held = (await tasks()).staging.pending;
  assert.deepEqual([held.mine, held.waiting], [true, true]);
  const again = await api('/api/staging/plan', { changes: [{ id: 'abc-1|admin|abc-1-ui|in batch', take: 'due' }] });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /could not upload to the shared file yet/);
  // Still not on SharePoint a minute later: held, read by download (no Excel).
  clock += 2 * MIN;
  n = x();
  await tasks();
  await settle();
  assert.equal((await tasks()).staging.pending.waiting, true);
  assert.equal(x(), n, 'downloaded, not Excel');
  // The upload went: the next download shows it and nothing is held any more.
  dlTable = null;
  clock += 2 * MIN;
  await tasks();
  await settle();
  assert.equal((await tasks()).staging.pending, null, 'cleared by the download');
  assert.equal(x(), n, 'no Excel for that either');

  // Signed out (or the cookies expired): Excel reads, and the page offers Sign in again.
  webState = 'signin';
  n = x();
  await api('/api/staging/refresh', {});
  d = await tasks();
  assert.equal(x(), n + 1);
  assert.deepEqual([d.staging.source, d.staging.web.state], ['excel', 'signin']);
  webState = 'error';
  await api('/api/staging/refresh', {});
  assert.deepEqual((await tasks()).staging.web, { can: true, state: 'error', error: 'SharePoint answered 500', signIn: true });
  webState = 'ok';
  await api('/api/staging/refresh', {});
  assert.equal((await tasks()).staging.source, 'web');

  // Changes Excel could not upload: a download can't tell when they went; Refresh asks Excel.
  const { tok: tok3 } = (await api('/api/staging/plan', { changes: [{ id: 'abc-1|admin|abc-1-ui|in batch', take: 'due' }] })).body.changes[0];
  onWrite = (ops) => {
    for (const e of ops.edits) table.find((r) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => r[k] === e.match[k]))[e.field] = e.to;
    closeInfo = { dialog: 'Performing cleanup', dismissed: true, cleared: false }; // Excel meets it again after
    return { ok: true, cells: ops.edits.length, added: [], ms: 5, uploaded: false };
  };
  const dl2 = calls.dl.length;
  w = await api('/api/staging/write', { changes: [{ id: 'abc-1|admin|abc-1-ui|in batch', take: 'due', tok: tok3 }] });
  onWrite = null;
  assert.equal(w.body.uploaded, false);
  assert.equal(w.body.on, 'excel', 'never "checked on the shared file" for a write that did not reach it');
  assert.equal(calls.dl.length, dl2, 'not downloaded for it');
  assert.equal((await tasks()).staging.pending.mine, true);
  clock += 2 * MIN;
  await tasks();
  await settle();
  assert.equal(calls.dl.length, dl2, 'while held, read every 15 minutes (only Excel can clear it)');
  await api('/api/staging/refresh', {});
  assert.equal((await tasks()).staging.pending.mine, true, 'Excel still holds it');
  closeInfo = null; // the user let Excel finish
  n = x();
  await api('/api/staging/refresh', {});
  assert.equal(x(), n + 1, 'Refresh asks Excel');
  assert.equal((await tasks()).staging.pending, null, 'which closed it cleanly');

  // Excel refuses a write because its copy is not what the download showed
  // (a row csm added that Excel never uploaded): it says so, and reads
  // through Excel, which tells whether it holds changes it never uploaded.
  table.find((r) => r.repo === 'admin').due = ''; // so Jira's date can be taken again
  await api('/api/staging/refresh', {});
  const p4 = (await api('/api/staging/plan', { changes: [{ id: 'abc-1|admin|abc-1-ui|in batch', take: 'due' }] })).body;
  assert.ok(p4.changes && p4.changes.length, JSON.stringify(p4));
  const { tok: tok4 } = p4.changes[0];
  assert.equal((await tasks()).staging.source, 'web');
  onWrite = (ops) => ({ ok: false, code: 'changed', error: ops.edits[0].id });
  closeInfo = { dialog: 'Performing cleanup', dismissed: true, cleared: false };
  n = x();
  w = await api('/api/staging/write', { changes: [{ id: 'abc-1|admin|abc-1-ui|in batch', take: 'due', tok: tok4 }] });
  onWrite = null;
  assert.equal(w.status, 409);
  assert.match(w.body.error, /Nothing was written.*holds an earlier change it has not uploaded yet/);
  await settle();
  assert.equal(x(), n + 1, 'read again through Excel');
  held = (await tasks()).staging.pending;
  assert.deepEqual([!!held, held.mine], [true, false], 'Excel met its upload dialog: held');
  closeInfo = null;
  await api('/api/staging/refresh', {});
  assert.equal((await tasks()).staging.pending, null);

  // Sign out: forgotten, Sign in offered again.
  assert.deepEqual((await api('/api/staging/signout', {})).body, { ok: true });
  assert.equal(calls.signOut, 1);
  assert.equal((await tasks()).staging.web.state, 'signin');
  table = table.filter((r) => r.repo !== 'admin');
  await api('/api/staging/refresh', {});
});

/** Ask GET jobs until the job has ended. */
async function jobEnd(id) {
  for (let i = 0; i < 100; i++) {
    const j = (await api('/api/staging/jobs')).body.jobs.find((x) => x.id === id);
    if (!j || j.state === 'done' || j.state === 'failed') return j;
    await settle();
  }
  throw new Error('the job never ended');
}

test('writes run in the background: answered at once, the task busy until the write ends', async () => {
  await api('/api/staging/refresh', {});
  let d = await tasks();
  assert.equal(d.tasks['ABC-1'].staging.step.id, 'stgAdd');
  // Excel takes its time: the write waits until the test lets it go.
  let release;
  const gate = new Promise((r) => { release = r; });
  onWrite = async (ops) => { await gate; onWrite = null; return apply(ops); };
  const r = await api('/api/staging/add', { key: 'ABC-1', repos: ['admin'], status: 'waiting', tester: '', background: true });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.job.what, 'Add ABC-1 (admin) as Waiting');
  await settle();
  d = await tasks();
  assert.deepEqual(d.tasks['ABC-1'].staging.busy, { what: 'Add ABC-1 (admin) as Waiting', state: 'writing' });
  assert.deepEqual([d.tasks['ABC-1'].staging.step.id, d.tasks['ABC-1'].staging.step.label], ['stgWriting', null], 'no Add offered meanwhile');
  assert.deepEqual(d.staging.jobs.map((j) => [j.what, j.state]), [['Add ABC-1 (admin) as Waiting', 'writing']]);
  assert.match((await api('/api/staging/add?key=ABC-1')).body.error, /writing ABC-1 to the staging sheet right now/);
  assert.ok(!(await api('/api/staging/bulk')).body.tasks.some((t) => t.key === 'ABC-1'), 'nor in Update the staging sheet');
  assert.equal((await api('/api/staging/jobs')).body.jobs.find((j) => j.id === r.body.job.id).state, 'writing');
  release();
  const j = await jobEnd(r.body.job.id);
  assert.equal(j.state, 'done');
  assert.deepEqual(j.result, { ok: true, added: [{ repo: 'admin', row: 5 }], uploaded: null, verified: 'shared', shared: true, on: 'link' });
  d = await tasks();
  assert.equal(d.tasks['ABC-1'].staging.busy, undefined);
  assert.deepEqual(d.staging.jobs, []);
  assert.equal(d.tasks['ABC-1'].staging.rows.find((x) => x.repo === 'admin').status, 'Waiting');
});

test('"Update the staging sheet": what every task asks for, and the ticked part in ONE write', async () => {
  const b = (await api('/api/staging/bulk')).body;
  assert.deepEqual(b.tasks.map((t) => t.key), ['ABC-1', 'ABC-3']);
  const [t1, t3] = b.tasks;
  assert.deepEqual(t1.add.rows.map((r) => [r.repo, r.branch, r.rec]), [['api', 'ABC-1-fix', false]], 'a repo with no row: offered, not ticked (the step does not ask for it)');
  assert.deepEqual([t1.add.status, t1.add.tester, t1.add.priority, t1.add.due.text], ['waiting', 'Kim', 'High', '17 Dec']);
  assert.deepEqual(t1.changes.map((c) => [c.repo, c.column, c.to, c.rec]), [['admin', 'Status', 'Selected', true], ['admin', 'Tester', 'Kim', false]], 'the step\'s change ticked, Jira\'s difference not');
  assert.deepEqual(t3.changes.map((c) => [c.column, c.rec]), [['Status', true], ['Due date', false], ['Priority', false], ['Tester', false]]);
  assert.equal(b.next, 6);
  assert.ok(!JSON.stringify(b).includes('colleague') && !JSON.stringify(b).includes('ABC-2'), 'nobody else\'s rows');

  const pick = (c) => ({ id: c.id, ...(c.set !== undefined ? { set: c.set } : { take: c.take }), tok: c.tok });
  const n = calls.write.length;
  assert.equal((await api('/api/staging/bulk', {})).status, 400);
  assert.equal((await api('/api/staging/bulk', { changes: [{ ...pick(t1.changes[0]), tok: 'other' }] })).status, 409);
  assert.equal((await api('/api/staging/bulk', { adds: [{ key: 'ABC-1', repos: ['api'], status: 'passed' }] })).status, 400);
  assert.equal((await api('/api/staging/bulk', { adds: [{ key: 'ABC-1', repos: ['api'], status: 'waiting' }, { key: 'ABC-1', repos: ['api'], status: 'waiting' }] })).status, 400);
  assert.equal(calls.write.length, n);

  const w = await api('/api/staging/bulk', {
    adds: [{ key: 'ABC-1', repos: ['api'], status: 'waiting', tester: 'Holly', branch: 'evil' }],
    changes: [pick(t1.changes[0]), pick(t3.changes[0]), pick(t3.changes[1])],
  });
  assert.deepEqual(w.body, { ok: true, cells: 3, added: [{ repo: 'api', row: 6 }], uploaded: null, verified: 'shared', shared: true, on: 'link' });
  assert.equal(calls.write.length, n + 1, 'one write for all of it');
  const ops = calls.write.at(-1);
  assert.deepEqual(ops.edits.map((e) => [e.match.ticket, e.field, e.to]), [['ABC-1', 'status', 'Selected'], ['ABC-3', 'status', 'QA Passed'], ['ABC-3', 'due', dateCell('2026-12-17')]]);
  assert.deepEqual(ops.adds, [{ ticket: 'ABC-1', repo: 'api', branch: 'ABC-1-fix', assignee: 'Sam', tester: 'Holly', due: dateCell('2026-12-17'), priority: 'High', status: 'Waiting' }]);
  const d = await tasks();
  assert.deepEqual(d.tasks['ABC-1'].staging.rows.map((r) => [r.repo, r.status]), [['admin', 'Selected'], ['api', 'Waiting']]);
  assert.equal(d.tasks['ABC-3'].staging.chip.label, 'QA Passed');

  // In the background, refused by Excel: the job says why, as a write would.
  const again = (await api('/api/staging/bulk')).body.tasks.find((t) => t.key === 'ABC-1');
  const sel = again.changes.find((c) => c.set === 'selected');
  onWrite = (o) => ({ ok: false, code: 'changed', error: o.edits[0].id });
  const r = await api('/api/staging/bulk', { changes: [pick(sel)], background: true });
  assert.equal(r.status, 202);
  assert.equal(r.body.job.what, 'Change 1 cell (1 task)');
  const j = await jobEnd(r.body.job.id);
  onWrite = null;
  assert.deepEqual([j.state, j.status], ['failed', 409]);
  assert.match(j.error, /Somebody changed ABC-1 \(api\) since it was read\. Nothing was written/);
  await settle();
  table = table.filter((x) => x.ticket !== 'ABC-1' && x.ticket !== 'ABC-3').concat([R(4, { ticket: 'ABC-3', branch: 'ABC-3-x', status: 'In Batch' })]);
  await api('/api/staging/refresh', {});
});

test('Test in the settings opens what is typed, only a workbook, and never changes it', async () => {
  const n = calls.write.length;
  const ok = (await api('/api/staging/test', { workbook: 'https://acme.sharepoint.com/sites/t/Q.xlsx?web=1', name: 'sam' })).body;
  assert.deepEqual([ok.ok, ok.sheet, ok.mine, ok.names, ok.web], [true, 'QUEUE', 1, [], { state: 'signin', error: 'not signed in to SharePoint' }]);
  assert.equal(calls.books.at(-1), 'https://acme.sharepoint.com/sites/t/Q.xlsx');
  webState = 'ok';
  assert.deepEqual((await api('/api/staging/test', { workbook: 'https://acme.sharepoint.com/sites/t/Q.xlsx', name: 'sam' })).body.web, { state: 'same', ms: 3 }, 'downloaded, the same as Excel read');
  dlTable = [R(2)];
  assert.equal((await api('/api/staging/test', { workbook: 'https://acme.sharepoint.com/sites/t/Q.xlsx', name: 'sam' })).body.web.state, 'differs');
  dlTable = null;
  webState = 'signin';
  assert.equal((await api('/api/staging/test', { workbook: 'C:\\x\\Q.xlsx', name: 'sam' })).body.web, undefined, 'a file here is not downloaded');
  assert.deepEqual((await api('/api/staging/test', { workbook: 'C:\\x\\Q.xlsx', name: 'Nobody' })).body.names.sort(), ['Lee', 'Sam']);
  assert.equal((await api('/api/staging/test', { workbook: 'https://evil.example/Q.xlsx', name: 'Sam' })).status, 400);
  const viaLink = (await api('/api/staging/test', { workbook: `${LINK}?e=1`, name: 'Sam' })).body;
  assert.deepEqual([viaLink.workbook, viaLink.link], [FILE, LINK], 'the address to save, and the link to check writes through');
  const both = (await api('/api/staging/test', { workbook: FILE, link: `${LINK}?e=2`, name: 'Sam' })).body;
  assert.equal(both.linkOk, true, 'a link typed beside the address is read: it leads to the same rows');
  assert.equal(calls.books.at(-1), `${LINK}?download=1`);
  assert.equal((await api('/api/staging/test', { workbook: FILE, link: 'https://acme.sharepoint.com/sites/t/Q.xlsx', name: 'Sam' })).status, 400);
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
