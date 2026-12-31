import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeSettings } from '@csm/core';
import { createEnvDeployService, firstParents } from '../src/envDeployService.js';
import { headsUp, doneText, zonedTime } from '../../ui/public/envDeploy.js';

// Deploy STG: GitHub is faked; nothing is ever started for real.
process.env.CLAUDE_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-envdep-'));
const H = 3600_000;
const T0 = Date.parse('2026-12-31T08:00:00Z');
const run = (o) => ({ id: 1, wf: 1, name: 'stg-cd web', title: '', status: 'completed', conclusion: 'success', sha: 'aaa1111', created: T0 - 3 * H, queued: T0 - 3 * H, updated: T0 - 3 * H + 8 * 60_000, url: 'https://github.com/o/app/actions/runs/1', by: 'lena', ...o });
const settings = (over = {}) => normalizeSettings({
  projectKeys: ['ABC'], githubRepos: ['o/app'], rules: { developBranch: 'develop', masterBranch: 'main' },
  deploys: {
    envs: [{ name: 'DEV', branch: 'develop', workflows: ['dev-cd'] }, { name: 'STG', branch: 'staging', workflows: ['stg-cd'] }, { name: 'PROD', branch: 'main', workflows: ['release'] }],
    services: [{ folder: 'web', runs: ['web'] }, { folder: 'jobs', runs: ['jobs'] }], ...over,
  },
});

function world() {
  const w = {
    head: 'head1111', started: [], refuse: null, t: T0,
    runs: [run({}), run({ id: 2, wf: 2, name: 'stg-cd jobs' }), run({ id: 3, wf: 3, name: 'other' })],
    commits: [
      { oid: 'c1', msg: 'ABC-1 login', parents: ['aaa1111'] },
      { oid: 'c2', msg: "Merge branch 'XYZ-7-map' UTF-8", parents: ['c1', 'z'] },
      { oid: 'head1111', msg: 'tidy up', parents: ['c2'] },
    ],
    files: { c1: ['web/a.js'], c2: ['web/b.js'], head1111: ['web/c.js'] },
    all: ['web/a.js', 'web/b.js', 'web/c.js'],
  };
  w.reader = async () => ({
    error: null,
    heads: async (l) => new Map(l.map((x) => [`${x.repo}|${x.branch}`, w.head])),
    runs: async () => w.runs,
    since: async () => ({ commits: w.commits, files: w.all, behind: 0, truncated: false }),
    files: async (r, b, oid) => w.files[oid],
    dispatch: async (repo, wf, branch) => { if (w.refuse === wf) throw new Error('no'); w.started.push([repo, wf, branch]); },
  });
  w.svc = createEnvDeployService({
    deployReader: w.reader, now: () => w.t,
    taskService: { jiraCred: async () => ({}) },
    fetchOwners: async (c, keys) => new Map(keys.filter((k) => k !== 'UTF-8').map((k) => [k, { summary: `Title ${k}`, who: 'Lena' }])),
  });
  return w;
}

test('info: only services with a change, everybody\'s tickets, no false keys', async () => {
  const w = world();
  const r = await w.svc.info(settings());
  assert.deepEqual(r.items.map((x) => x.name), ['web'], 'jobs has no change, "other" is not a staging workflow');
  assert.deepEqual(r.items[0].keys, ['ABC-1', 'XYZ-7']);
  assert.equal(r.items[0].noKey, 1);
  assert.equal(r.items[0].minutes, 8);
  assert.equal(r.tickets['XYZ-7'].summary, 'Title XYZ-7');
  assert.deepEqual(w.started, [], 'reading starts nothing');
  assert.deepEqual(firstParents(w.commits, 'head1111').map((c) => c.oid), ['head1111', 'c2', 'c1']);
});

test('start: only what was shown, on the staging branch, and not twice', async () => {
  const w = world();
  const s = settings();
  await assert.rejects(w.svc.start(s, { picks: ['o/app#1'] }), /old/, 'nothing was shown yet');
  await w.svc.info(s);
  await assert.rejects(w.svc.start(s, { picks: ['o/app#3'] }), /Tick/);
  await assert.rejects(w.svc.start(s, { picks: [] }), /Tick/);
  w.head = 'moved111';
  await assert.rejects(w.svc.start(s, { picks: ['o/app#1'] }), /merged into staging meanwhile/);
  w.head = 'head1111';
  w.runs = [run({ id: 9, status: 'in_progress', conclusion: null, created: T0 }), ...w.runs];
  await assert.rejects(w.svc.start(s, { picks: ['o/app#1'] }), /being deployed already/);
  w.runs = w.runs.slice(1);
  assert.deepEqual(w.started, []);
  const st = await w.svc.start(s, { picks: ['o/app#1'], branch: 'main', repo: 'x/y' });
  assert.deepEqual(w.started, [['o/app', 1, 'staging']], 'branch and repo of the request are ignored');
  assert.equal(st.last.done, null);
  w.t = T0 + 60_000;
  w.runs = [run({ id: 10, status: 'in_progress', conclusion: null, queued: T0 + 5000, created: T0 + 5000, url: 'https://github.com/o/app/actions/runs/10' }), ...w.runs];
  assert.equal((await w.svc.status(s)).last.items[0].state, 'running');
  w.t = T0 + 10 * 60_000;
  w.runs[0] = { ...w.runs[0], status: 'completed', conclusion: 'success', updated: T0 + 9 * 60_000 };
  const end = (await w.svc.status(s)).last;
  assert.equal(end.items[0].state, 'ok');
  assert.equal(end.done, T0 + 9 * 60_000);
  assert.deepEqual(end.keys, ['ABC-1', 'XYZ-7']);
  w.t += 7 * H;
  assert.equal((await w.svc.status(s)).last, null, 'gone after some hours');
});

test('never the release branch; off without a staging environment', async () => {
  const w = world();
  const only = settings({ envs: [{ name: 'DEV', branch: 'develop', workflows: ['dev-cd'] }, { name: 'PROD', branch: 'main', workflows: ['release'] }] });
  await assert.rejects(w.svc.info(only), /Task settings/);
  await assert.rejects(w.svc.start(only, { picks: ['o/app#1'] }), /Task settings/);
  assert.equal((await w.svc.status(only)).env, null);
  assert.deepEqual(w.started, []);
});

test('the messages', () => {
  const zones = [{ name: 'AAA', tz: 'Asia/Ho_Chi_Minh' }, { name: 'BBB', tz: 'Asia/Seoul' }];
  const items = [{ repo: 'o/app', name: 'web', keys: ['ABC-1'], state: 'ok' }];
  const text = headsUp({ env: 'STG', items, tickets: { 'ABC-1': { summary: 'Login', who: 'Lena' } }, start: T0, minutes: 10, zones, affects: [{ run: 'web', who: 'admin testers.' }], me: 'Kim' });
  assert.equal(text, ['Heads-up:', '- What: STG deploy — app (web)', '  - ABC-1 — Login — Lena',
    '- Where / when: STG, 2026-12-31 15:00-15:10 AAA (17:00-17:10 BBB), ~10 minutes',
    '- Who is affected: admin testers. Requests can fail for a short time while the service restarts.', '- Contact: Kim'].join('\n'));
  assert.equal(doneText({ env: 'STG', items, keys: ['ABC-1'], done: T0 }, zones), 'Done: STG deploy of app (web) finished at 15:00 AAA (17:00 BBB). ABC-1 is on STG.');
  assert.match(zonedTime(T0, null, []), /^\d\d:\d\d$/);
});

test('settings: chat link, zones, who is affected', () => {
  const d = settings({ chat: 'https://chat.example.com/x', zones: [{ name: 'CET', tz: 'Europe/Paris' }, { name: 'X', tz: 'No/Where' }], affects: [{ run: 'web', who: 'testers' }, { run: '', who: 'x' }] }).deploys;
  assert.equal(d.chat, 'https://chat.example.com/x');
  assert.deepEqual(d.zones, [{ name: 'CET', tz: 'Europe/Paris' }]);
  assert.deepEqual(d.affects, [{ run: 'web', who: 'testers' }]);
  assert.equal(settings({ chat: 'javascript:alert(1)' }).deploys.chat, '');
});
