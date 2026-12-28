import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeSettings } from '@csm/core';
import { createDeployService } from '../src/deployService.js';

// Deploys: a fake gh reader stands for GitHub (nothing leaves the machine).
const H = 3600_000;
const T0 = Date.parse('2026-12-20T03:00:00Z');
const c = (oid, msg, at, ...parents) => ({ oid, msg, at, parents });
const okRun = (o) => ({ id: 1, wf: 1, name: 'deploy-dev web', title: 'deploy-dev web', status: 'completed', conclusion: 'success', sha: 'x', created: 0, queued: 0, updated: 0, url: 'https://github.com/o/app/actions/runs/1', ...o });

const settings = normalizeSettings({
  projectKeys: ['ABC'],
  githubRepos: ['o/app'],
  rules: { masterBranch: 'main', inReview: ['In Review'] },
  deploys: {
    envs: [
      { name: 'DEV', branch: 'develop', workflows: ['deploy-dev'] },
      { name: 'PROD', branch: 'main', workflows: ['release'] },
    ],
    remerge: '/open-pr-to {branch}',
  },
});

/** The world as GitHub would answer it; tests change it between reads. */
function world() {
  const w = {
    head: 'h1',
    develop: [c('d1', "Merge branch 'ABC-1-login' into develop", T0 - 5 * H, 'm0', 'w1'), c('w1', 'ABC-1 login', T0 - 6 * H, 'm0'), c('d2', 'ABC-2 other', T0 - 4 * H, 'd1')],
    pushes: [],
    dropped: {},
    runs: { develop: [okRun({ sha: 'd2', created: T0 - 3 * H, queued: T0 - 3 * H, updated: T0 - 2.5 * H })], main: [okRun({ id: 9, wf: 9, name: 'release web', sha: 'p1', created: T0 - 10 * H, queued: T0 - 10 * H, updated: T0 - 9 * H })] },
    calls: [],
  };
  w.reader = async () => ({
    error: null,
    heads: async (list) => { w.calls.push('heads'); return new Map(list.map((x) => [`${x.repo}|${x.branch}`, x.branch === 'develop' ? w.head : null])); },
    compare: async (repo, base, head) => {
      w.calls.push(`compare ${base}...${head}`);
      if (head === 'develop') return { commits: w.develop, ahead: w.develop.length, truncated: false };
      if (w.dropped[head]) return { commits: w.dropped[head], ahead: 1, truncated: false };
      return { commits: [], ahead: 0, truncated: false };
    },
    runs: async (repo, branch) => { w.calls.push(`runs ${branch}`); return w.runs[branch] || []; },
    forcePushes: async () => { w.calls.push('pushes'); return w.pushes; },
  });
  return w;
}

function svc(w, clock, events) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-deploys-'));
  const s = createDeployService({
    deployReader: w.reader,
    now: () => clock.t,
    file: path.join(dir, 'csm-deploys.json'),
    activity: { add: (list) => { events.push(...list); return list.length; } },
  });
  return { s, dir };
}

const task = (key, o = {}) => ({ key, keys: [key], prs: [], finished: false, issue: { status: 'In Review', summary: `${key} summary` }, next: null, ...o });

test('on DEV with its last change; PROD gets what was merged before a run started', async () => {
  const w = world();
  const clock = { t: T0 };
  const events = [];
  const { s } = svc(w, clock, events);
  await s.read(settings);
  assert.equal(s.error(), null);
  const data = {
    actionable: 0,
    tasks: {
      'ABC-1': task('ABC-1'),
      'ABC-3': task('ABC-3', { prs: [{ repo: 'o/app', number: 3, base: 'main', state: 'MERGED', closedAt: T0 - 12 * H, mergeSha: 'ms3', url: 'https://github.com/o/app/pull/3' }] }),
      'ABC-4': task('ABC-4', { prs: [{ repo: 'o/app', number: 4, base: 'main', state: 'MERGED', closedAt: T0 - 8 * H, mergeSha: 'ms4' }] }),
    },
  };
  s.attach(data, settings);
  const one = data.tasks['ABC-1'].deploy;
  assert.deepEqual(one.cells.map((x) => [x.env, x.state]), [['DEV', 'on'], ['PROD', 'none']]);
  assert.equal(one.cells[0].at, T0 - 2.5 * H);
  assert.equal(one.cells[0].repos[0].newest, T0 - 5 * H);
  assert.equal(one.step, null);
  // Merged into main 12h ago: the PROD run created 10h ago has it; ABC-4 (8h ago) waits.
  assert.deepEqual(data.tasks['ABC-3'].deploy.cells.map((x) => x.state), ['master', 'on']);
  assert.deepEqual(data.tasks['ABC-4'].deploy.cells.map((x) => x.state), ['master', 'wait']);
  assert.ok(data.deploys.envs[1].release);
  assert.deepEqual(events, []);
});

test('a reset that takes a ticket out: removed, "merge it again", told once', async () => {
  const w = world();
  const clock = { t: T0 };
  const events = [];
  const { s } = svc(w, clock, events);
  await s.read(settings); // the first read: no reset in the last 14 days
  // An hour later develop is reset to main and only ABC-2 is merged again.
  clock.t = T0 + H;
  w.head = 'h2';
  w.develop = [c('e1', 'ABC-2 other', T0 + 0.5 * H, 'm1')];
  w.pushes = [{ at: T0 + 0.25 * H, by: 'lead', before: 'oldhead', after: 'm1' }];
  w.dropped.oldhead = [c('d1', "Merge branch 'ABC-1-login' into develop", T0 - 5 * H, 'm0', 'w1'), c('d2', 'ABC-2 other', T0 - 4 * H, 'd1')];
  await s.read({ ...settings, deploys: { ...settings.deploys, every: 0 } });
  assert.ok(w.calls.includes('compare develop...oldhead'), 'what the reset dropped is read from the head before it');
  const data = { actionable: 0, tasks: { 'ABC-1': task('ABC-1', { next: { id: 'qaTesting', kind: 'info', text: [] } }), 'ABC-2': task('ABC-2') } };
  s.attach(data, settings);
  const t1 = data.tasks['ABC-1'];
  assert.equal(t1.deploy.cells[0].state, 'gone');
  assert.deepEqual(t1.deploy.cells[0].repos[0].lost, { at: T0 + 0.25 * H, by: 'lead', since: T0 - 5 * H });
  assert.equal(t1.deploy.cells[0].repos[0].stillRuns, true, 'the last DEV build is from before the reset');
  assert.equal(t1.deploy.step.id, 'remerge');
  assert.equal(t1.deploy.step.command, '/open-pr-to develop');
  assert.equal(t1.next, null, '"QA is testing" gives way');
  assert.equal(data.actionable, 1);
  assert.equal(s.remergeBranch('ABC-1'), 'develop');
  assert.equal(s.remergeBranch('ABC-1', 'develop'), 'develop');
  assert.equal(s.remergeBranch('ABC-1', 'main'), 'develop', 'never a branch it was not taken out of');
  assert.deepEqual(t1.deploy.remerge, [{ env: 'DEV', branch: 'develop', command: '/open-pr-to develop' }]);
  assert.equal(data.tasks['ABC-2'].deploy.cells[0].state, 'wait', 'merged again, not deployed since');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'reset');
  assert.equal(events[0].key, 'ABC-1');
  assert.equal(events[0].base, 'develop');
  assert.equal(events[0].by, 'lead');
  assert.match(events[0].url, /^https:\/\/github\.com\/o\/app\/activity\?ref=refs%2Fheads%2Fdevelop$/);
  // Shown again: not told again.
  s.attach({ actionable: 0, tasks: { 'ABC-1': task('ABC-1') } }, settings);
  assert.equal(events.length, 1);
  // Merged again: no longer removed, no step.
  clock.t = T0 + 2 * H;
  w.head = 'h3';
  w.develop = [...w.develop, c('e2', "Merge branch 'ABC-1-login' into develop", T0 + 1.5 * H, 'e1', 'w1')];
  await s.read({ ...settings, deploys: { ...settings.deploys, every: 0 } });
  const again = { actionable: 0, tasks: { 'ABC-1': task('ABC-1') } };
  s.attach(again, settings);
  assert.equal(again.tasks['ABC-1'].deploy.cells[0].state, 'wait');
  assert.equal(again.tasks['ABC-1'].deploy.step, null);
  assert.equal(s.remergeBranch('ABC-1'), null);
});

test('a reset found at the first read is not announced when it is old; finished tasks get no step', async () => {
  const w = world();
  const clock = { t: T0 };
  const events = [];
  const { s } = svc(w, clock, events);
  w.develop = [c('e1', 'ABC-2 other', T0 - 2 * H, 'm1')];
  w.pushes = [{ at: T0 - 30 * H, by: 'lead', before: 'oldhead', after: 'm1' }];
  w.dropped.oldhead = [c('d1', 'ABC-1 login', T0 - 50 * H, 'm0'), c('d9', 'ABC-9 done', T0 - 40 * H, 'm0')];
  await s.read(settings);
  const data = { actionable: 0, tasks: { 'ABC-1': task('ABC-1'), 'ABC-9': task('ABC-9', { finished: true, issue: { status: 'Done' } }) } };
  s.attach(data, settings);
  assert.equal(data.tasks['ABC-1'].deploy.cells[0].state, 'gone');
  assert.equal(data.tasks['ABC-1'].deploy.step.id, 'remerge');
  assert.equal(data.tasks['ABC-9'].deploy.step, null);
  assert.deepEqual(events, [], 'a day-old reset seen for the first time is shown, not notified');
  assert.equal(data.deploys.resets[0].by, 'lead');
  // In progress: tested on DEV by its author, so merging it again is a step too; another status is not.
  const st = normalizeSettings({ ...settings, rules: { ...settings.rules, inProgress: ['In Progress'] } });
  const byStatus = (status) => {
    const d = { actionable: 0, tasks: { 'ABC-1': task('ABC-1', { issue: { status } }) } };
    s.attach(d, st);
    return d.tasks['ABC-1'].deploy.step;
  };
  assert.equal(byStatus('In Progress').id, 'remerge');
  assert.equal(byStatus('To Do'), null);
});

test('a branch stacked on another task\'s: its PR head on the branch counts', async () => {
  const w = world();
  w.develop = [c('s1', 'work without a key', T0 - 7 * H, 'm0'), c('d1', "Merge branch 'ABC-5-base' into develop", T0 - 5 * H, 'm0', 's1')];
  w.runs.develop = [okRun({ sha: 'd1', created: T0 - 4 * H, updated: T0 - 3.5 * H })];
  const clock = { t: T0 };
  const { s } = svc(w, clock, []);
  await s.read(settings);
  const data = { actionable: 0, tasks: { 'ABC-6': task('ABC-6', { prs: [{ repo: 'o/app', number: 6, base: 'ABC-5-base', state: 'MERGED', headSha: 's1', closedAt: T0 - 6 * H }] }) } };
  s.attach(data, settings);
  const cell = data.tasks['ABC-6'].deploy.cells[0];
  assert.equal(cell.state, 'on');
  assert.equal(cell.repos[0].via, 'ABC-5-base');
});

test('settled answers are kept: a restart reads only what moved', async () => {
  const w = world();
  const clock = { t: T0 };
  const { s, dir } = svc(w, clock, []);
  await s.read(settings);
  const file = path.join(dir, 'csm-deploys.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.heads['o/app|develop'], 'h1');
  assert.ok(Array.isArray(saved.commits['o/app|develop'].c2));
  const again = createDeployService({ deployReader: w.reader, now: () => clock.t, file });
  w.calls.length = 0;
  await again.read(settings);
  assert.ok(!w.calls.some((x) => x.startsWith('compare')), 'the same head: its commits are not read again');
  assert.ok(w.calls.includes('runs develop'));
  const data = { actionable: 0, tasks: { 'ABC-1': task('ABC-1') } };
  again.attach(data, settings);
  assert.equal(data.tasks['ABC-1'].deploy.cells[0].state, 'on');
});

test('not set up: nothing is read or attached', async () => {
  const w = world();
  const { s } = svc(w, { t: T0 }, []);
  const off = normalizeSettings({ projectKeys: ['ABC'], githubRepos: ['o/app'] });
  await s.read(off);
  assert.deepEqual(w.calls, []);
  const data = { actionable: 0, tasks: { 'ABC-1': task('ABC-1') } };
  s.attach(data, off);
  assert.equal(data.deploys, null);
  assert.equal(data.tasks['ABC-1'].deploy, undefined);
});

test('today\'s plan tickets with no task here get their cells too (no step)', async () => {
  const w = world();
  const { s } = svc(w, { t: T0 }, []);
  await s.read(settings);
  const data = { actionable: 0, tasks: { 'ABC-2': task('ABC-2') } };
  s.attach(data, settings, { extra: [{ key: 'ABC-1', prs: [] }, { key: 'ABC-2', prs: [] }, { key: 'ABC-77', prs: [] }] });
  assert.deepEqual(Object.keys(data.deploys.extra), ['ABC-1'], 'a task of its own, or nowhere on the branches: nothing extra');
  assert.deepEqual(data.deploys.extra['ABC-1'].cells.map((x) => x.state), ['on', 'none']);
  assert.equal(data.deploys.extra['ABC-1'].step, null);
});

test('HTTP: /api/deploys/refresh, and "merge it again" only for a branch the task was taken out of', async () => {
  const { createServer } = await import('../src/server.js');
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-deploys-http-'));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  const base = { projectKeys: ['ABC'], githubRepos: ['o/app'], rules: { masterBranch: 'main', inReview: ['In Review'] } };
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify(base));
  const id = 'd0000000-0000-4000-8000-000000000001';
  const folder = path.join(cfg, 'projects', 'D--app');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${id}.jsonl`), [
    { type: 'user', message: { content: 'work on it' }, cwd: cfg, gitBranch: 'ABC-1-login' },
  ].map((o) => JSON.stringify(o)).join('\n') + '\n');
  const w = world();
  w.develop = [c('e1', 'ABC-2 other', Date.now() - 2 * H, 'm1')];
  w.pushes = [{ at: Date.now() - H, by: 'lead', before: 'oldhead', after: 'm1' }];
  w.dropped.oldhead = [c('d1', 'ABC-1 login', Date.now() - 5 * H, 'm0')];
  const TOKEN = 'test-token-deploys';
  const { server } = createServer({
    token: TOKEN, cacheMs: 0, installSchemes: false, branchHistory: false, wtSettingsFiles: [],
    taskDeps: {
      loadJiraToken: async () => null,
      fetchMyPrs: async () => ({ ok: true, prs: [] }),
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'me', accounts: [] }),
    },
    activityDeps: { probeActivity: async () => ({ ok: false, error: 'off' }) },
    deployDeps: { deployReader: w.reader },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const api = async (p, o = {}) => {
    const r = await fetch(url + p, { method: o.method || 'GET', headers: { 'x-csm-token': TOKEN, 'content-type': 'application/json' }, body: o.body ? JSON.stringify(o.body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  try {
    assert.equal((await api('/api/deploys/refresh', { method: 'POST', body: {} })).status, 409, 'not set up');
    fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({ ...base, deploys: settings.deploys }));
    const r = await api('/api/deploys/refresh', { method: 'POST', body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.error, null);
    const tasks = (await api('/api/tasks')).body;
    assert.equal(tasks.tasks['ABC-1'].deploy.cells[0].state, 'gone');
    // The progress bar has it too: its "merge it again" step is the thing to do now.
    const pg = tasks.tasks['ABC-1'].progress;
    assert.deepEqual(pg.phases.map((x) => x.id), ['dev', 'stg', 'pr', 'prod']);
    assert.equal(pg.items[0].id, 'remerge');
    assert.equal(pg.items[0].src, 'deploy');
    const open = (command) => api('/api/open', { method: 'POST', body: { id, command, dryRun: true, terminal: 'powershell' } });
    let o = await open({ kind: 'rule', id: 'remerge', key: 'ABC-1' });
    assert.equal(o.status, 200);
    assert.equal(o.body.command, '/open-pr-to develop');
    o = await open({ kind: 'rule', id: 'remerge', key: 'ABC-1', branch: 'main' });
    assert.equal(o.body.command, '/open-pr-to develop', 'a branch it was not taken out of is ignored');
    assert.equal((await open({ kind: 'rule', id: 'remerge', key: 'ABC-2' })).status, 400, 'nothing to merge again');
  } finally {
    server.closeAllConnections();
    server.close();
    process.env.CLAUDE_CONFIG_DIR = before;
  }
});

test('a fix pushed after the merge: behind, then on with all of it (told once); notes and "not needed" ask nothing', async () => {
  const old = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-deploys-cfg-'));
  try {
    const w = world();
    const wc = (oid, msg, at) => ({ oid, msg, at, au: at, diff: '+1-0', parents: ['m0'] });
    w.work = { tip1: [wc('w1', 'ABC-1 login', T0 - 6 * H)], tip2: [wc('w1', 'ABC-1 login', T0 - 6 * H), wc('w2', 'ABC-1 fix', T0 - 1 * H), wc('w3', 'ABC-1 note', T0 - 0.9 * H)] };
    w.develop = [c('w1', 'ABC-1 login', T0 - 6 * H, 'm0')];
    w.runs.develop = [okRun({ sha: 'w1', created: T0 - 3 * H, queued: T0 - 3 * H, updated: T0 - 2.5 * H })];
    const base = w.reader;
    w.reader = async () => {
      const r = await base();
      return { ...r, compare: async (repo, b, head) => (w.work[head] ? { commits: w.work[head], ahead: 1, truncated: false } : r.compare(repo, b, head)),
        files: async (repo, b, head) => { w.calls.push(`files ${head}`); return head === 'w3' ? ['notes/x.md'] : ['src/a.js']; } };
    };
    const clock = { t: T0 };
    const events = [];
    const { s } = svc(w, clock, events);
    const st = { ...settings, rules: { ...settings.rules, inProgress: ['In Progress'], inReview: [] }, deploys: { ...settings.deploys, every: 0 } };
    const get = async (sha) => {
      const data = { actionable: 0, tasks: { 'ABC-1': task('ABC-1', { issue: { status: 'In Progress', summary: 'x' }, prs: [{ repo: 'o/app', number: 5, base: 'main', head: 'ABC-1-login', headSha: sha, state: 'OPEN' }] }) } };
      s.attach(data, st);
      return data.tasks['ABC-1'].deploy;
    };
    await s.read(st);
    await get('tip1');
    await s.read(st); // the attach said which branches to read
    let d = await get('tip1');
    assert.deepEqual([d.cells[0].state, d.cells[0].commits.have, d.cells[0].commits.total], ['on', 1, 1]);
    assert.equal(d.step, null);
    await get('tip2');
    await s.read(st);
    d = await get('tip2');
    assert.equal(d.cells[0].state, 'behind');
    assert.equal(d.cells[0].repos[0].was, 'on');
    assert.deepEqual(d.cells[0].repos[0].commits.missing.map((x) => x.oid), ['w2'], 'the note is not a missing fix');
    assert.deepEqual([d.step.id, d.step.behind, d.step.command], ['remerge', 1, '/open-pr-to develop']);
    assert.equal(s.remergeBranch('ABC-1', 'develop'), 'develop');
    assert.deepEqual(events, []);
    // Not needed: quiet until the work branch moves; taken back.
    await s.skip('ABC-1', d.cells[0]);
    d = await get('tip2');
    assert.deepEqual([d.cells[0].state, d.step, d.cells[0].repos[0].commits.skipped], ['on', null, true]);
    await s.skip('ABC-1', d.cells[0], true);
    d = await get('tip2');
    assert.equal(d.cells[0].state, 'behind');
    // Cherry-picked and deployed.
    clock.t = T0 + H;
    w.head = 'h2';
    w.develop = [...w.develop, { ...wc('e2', 'ABC-1 fix', T0 - 1 * H), at: T0 + 0.2 * H, parents: ['w1'] }];
    w.runs.develop = [okRun({ id: 2, sha: 'e2', created: T0 + 0.3 * H, queued: T0 + 0.3 * H, updated: T0 + 0.5 * H }), ...w.runs.develop];
    await s.read(st);
    d = await get('tip2');
    assert.equal(d.cells[0].state, 'on');
    assert.equal(d.cells[0].since, T0 + 0.5 * H);
    await get('tip2');
    assert.deepEqual(events.map((e) => [e.kind, e.key, e.env]), [['fixOn', 'ABC-1', 'DEV']]);
  } finally {
    if (old === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = old;
  }
});
