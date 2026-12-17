import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// GitHub activity: a cheap probe each check; the user's PRs and the PRs they
// reviewed are read again only when the probe saw a change; the first check
// only takes a snapshot. gh is faked: nothing leaves the machine.
const TOKEN = 'test-token-activity';
const T0 = Date.parse('2026-12-16T09:00:00Z');
const MIN = 60_000;
let clock = T0;
let baseUrl;
let server;
let cfg;

const calls = { probe: 0, mine: [], reviewed: 0 };
let fpMine = { 'o/app#7': 'a', 'o/app#8': 'a' };
let fpRev = { 'o/app#30': 'a' };
let revMerged = [];

const pr7 = (o = {}) => ({
  repo: 'o/app', number: 7, title: 'ABC-1 fix', url: 'https://github.com/o/app/pull/7', base: 'main', head: 'ABC-1-fix',
  isDraft: false, state: 'OPEN', reviewDecision: null, unresolved: 0, key: 'ABC-1', labels: [], approvals: [], dismissed: null, discussion: [], ...o,
});
const pr8 = (o = {}) => ({ ...pr7({ number: 8, url: 'https://github.com/o/app/pull/8', title: 'ABC-2 more', key: 'ABC-2', head: 'ABC-2-x' }), ...o });
let mine = [pr7(), pr8()];
const mineC = { by: 'work-me', bot: false, at: T0 - 3600_000, url: 'c/1', text: 'Please lock the row' };
let reviewed = [{
  repo: 'o/app', number: 30, title: 'ABC-9 theirs', url: 'https://github.com/o/app/pull/30', base: 'main', head: 'ABC-9-x',
  isDraft: false, state: 'OPEN', key: 'ABC-9', author: 'carol', labels: [], headSha: 'bbb', myReviewSha: 'aaa',
  threads: [{ id: 'c/1', url: 'c/1', path: 'src/B.java', loc: 'B.java:9', resolved: false, resolvedBy: null, comments: [mineC] }],
}];

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-activity-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    projectKeys: ['ABC'],
    githubRepos: ['o/app'],
    githubLogin: 'work-me',
    rules: { masterBranch: 'main' },
  }));
  fs.mkdirSync(path.join(cfg, 'projects'), { recursive: true });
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
        calls.mine.push({ openOnly: !!opts.openOnly, first: opts.first, login: opts.login });
        return { ok: true, prs: opts.openOnly ? mine.filter((p) => p.state === 'OPEN') : mine };
      },
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'work-me', accounts: [] }),
    },
    activityDeps: {
      now: () => clock,
      probeActivity: async (opts) => {
        calls.probe++;
        assert.equal(opts.login, 'work-me');
        return { ok: true, me: 'work-me', mine: fpMine, mineCount: Object.keys(fpMine).length, rev: fpRev, revCount: Object.keys(fpRev).length, revMerged };
      },
      fetchReviewedPrs: async (opts) => {
        calls.reviewed++;
        assert.equal(opts.login, 'work-me');
        return { ok: true, me: 'work-me', prs: reviewed };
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

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: { 'x-csm-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const check = async (mins = 3) => { clock += mins * MIN; return (await api('/api/activity/check', { method: 'POST' })).body; };

test('the first check reads everything and only takes a snapshot', async () => {
  const v = await check(0);
  assert.equal(v.configured, true);
  assert.equal(v.me, 'work-me');
  assert.deepEqual(v.events, []);
  assert.equal(v.error, null);
  assert.equal(calls.probe, 1);
  assert.deepEqual(calls.mine, [{ openOnly: false, first: 12, login: 'work-me' }], 'sized to what the user has: 2 open + 10');
  assert.equal(calls.reviewed, 1);
  const stored = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-github-activity.json'), 'utf8'));
  assert.equal(stored.me, 'work-me');
  assert.ok(stored.snap.prs['o/app#7']);
  assert.ok(stored.snap.prs['o/app#30']);
});

test('nothing changed: only the probe runs', async () => {
  const v = await check();
  assert.deepEqual(v.events, []);
  assert.equal(calls.probe, 2);
  assert.equal(calls.mine.length, 1, 'no PR search');
  assert.equal(calls.reviewed, 1);
});

test('an approval, a review and a resolved comment of the user\'s: told, each with what it needs', async () => {
  const at = clock + MIN;
  mine = [pr7({
    approvals: [{ by: 'dave', at, url: 'r/a1' }],
    discussion: [{ kind: 'review', by: 'bob', at, text: `<img src=x onerror=alert(1)> ${'x'.repeat(400)}`, url: 'r/b1', st: 'blk', reply: null, threads: [] }],
  }), pr8()];
  fpMine = { 'o/app#7': 'b', 'o/app#8': 'a' };
  reviewed = [{ ...reviewed[0], threads: [{ ...reviewed[0].threads[0], resolved: true, resolvedBy: 'carol' }] }];
  fpRev = { 'o/app#30': 'b' };
  const v = await check();
  assert.deepEqual(calls.mine.at(-1), { openOnly: true, first: 12, login: 'work-me' }, 'only the open PRs again');
  assert.equal(calls.reviewed, 2);
  assert.deepEqual(v.events.map((e) => e.kind).sort(), ['approve', 'comment', 'resolve']);
  assert.equal(v.unread, 3);
  assert.ok(v.events.every((e) => e.toast && !e.read && Number.isInteger(e.seq)));
  const res = v.events.find((e) => e.kind === 'resolve');
  assert.equal(res.by, 'carol');
  assert.equal(res.mine, false);
  assert.equal(res.changesUrl, 'https://github.com/o/app/pull/30/files/aaa..bbb');
  const com = v.events.find((e) => e.kind === 'comment');
  assert.equal(com.blocking, true);
  assert.equal(com.text.length, 300, 'other people\'s text: capped, sent as it is (the page shows it as text)');
});

test('mark read: one event by id, then all; an unknown id changes nothing', async () => {
  const list = (await api('/api/activity')).body.events;
  let r = await api('/api/activity/read', { method: 'POST', body: { ids: ['nope', 42] } });
  assert.equal(r.body.unread, 3);
  r = await api('/api/activity/read', { method: 'POST', body: { ids: [list[0].id] } });
  assert.equal(r.body.unread, 2);
  r = await api('/api/activity/read', { method: 'POST', body: { all: true } });
  assert.equal(r.body.unread, 0);
  const s = (await api('/api/activity?summary=1')).body;
  assert.equal(s.unread, 0);
  assert.ok(s.events.every((e) => e.read));
});

test('merged into main by the lead: the full PR list is read again and it is told; into develop: listed, no notification', async () => {
  const at = clock + MIN;
  mine = [
    { ...pr7(), state: 'MERGED', closedAt: at, mergedBy: 'lead', discussion: undefined, approvals: undefined, labels: undefined },
    { ...pr8({ base: 'develop' }), state: 'MERGED', closedAt: at, mergedBy: 'lead', discussion: undefined, approvals: undefined, labels: undefined },
  ];
  fpMine = {};
  const v = await check();
  assert.equal(calls.mine.at(-1).openOnly, false, 'a PR left the open ones: everything again');
  const merges = v.events.filter((e) => e.kind === 'merge');
  assert.deepEqual(merges.map((e) => [e.number, e.base, e.toast]).sort(), [[7, 'main', true], [8, 'develop', false]]);
});

test('Notify me / In the list per kind, and the interval: checked, one field at a time', async () => {
  let r = await api('/api/settings/activity', { method: 'POST', body: { kind: 'merge', notify: false } });
  assert.equal(r.status, 200);
  assert.equal(r.body.activity.notify.merge, false);
  assert.ok((await api('/api/activity')).body.events.filter((e) => e.kind === 'merge').every((e) => !e.toast));
  r = await api('/api/settings/activity', { method: 'POST', body: { kind: 'merge', list: false } });
  assert.ok(!(await api('/api/activity')).body.events.some((e) => e.kind === 'merge'), 'hidden from the list');
  r = await api('/api/settings/activity', { method: 'POST', body: { kind: 'merge', notify: true } });
  const sum = (await api('/api/activity?summary=1')).body;
  const m = sum.events.filter((e) => e.kind === 'merge');
  assert.ok(m.length > 0 && m.every((e) => e.listed === false), 'not in the list, still there for a Windows notification');
  assert.equal(sum.unread, (await api('/api/activity')).body.unread, 'the count is the list\'s');
  await api('/api/settings/activity', { method: 'POST', body: { kind: 'merge', notify: false } });
  assert.ok(!(await api('/api/activity?summary=1')).body.events.some((e) => e.kind === 'merge'), 'neither: not sent at all');
  assert.equal((await api('/api/settings/activity', { method: 'POST', body: { kind: 'nope', list: false } })).status, 400);
  assert.equal((await api('/api/settings/activity', { method: 'POST', body: { every: 0 } })).status, 400);
  r = await api('/api/settings/activity', { method: 'POST', body: { every: 5 } });
  assert.equal(r.body.activity.every, 5);
  const saved = JSON.parse(fs.readFileSync(path.join(cfg, 'csm-settings.json'), 'utf8'));
  assert.equal(saved.githubLogin, 'work-me', 'the rest of the settings untouched');
  assert.equal(saved.activity.list.merge, false);
});

test('asking for the list checks again only once the interval has passed', async () => {
  const n = calls.probe;
  clock += 2 * MIN; // interval is 5 now
  await api('/api/activity');
  assert.equal(calls.probe, n);
  clock += 4 * MIN;
  await api('/api/activity');
  await new Promise((r) => setTimeout(r, 50)); // it runs in the background
  assert.equal(calls.probe, n + 1);
});
