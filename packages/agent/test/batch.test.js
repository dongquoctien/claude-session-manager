import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeSettings, readState } from '@csm/core';
import { createBatchService } from '../src/batchService.js';

let cfg;
const was = process.env.CLAUDE_CONFIG_DIR;
before(() => { cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-batch-')); process.env.CLAUDE_CONFIG_DIR = cfg; });
after(() => { if (was === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = was; fs.rmSync(cfg, { recursive: true, force: true }); });

const HEX = 'ab'.repeat(32);
const settings = normalizeSettings({
  projectKeys: ['ABC'], githubRepos: ['o/app'],
  rules: { masterBranch: 'main', ready: ['Ready'], commands: { prPost: '/post {key}' } },
  deploys: { envs: [{ name: 'STG', branch: 'staging', workflows: ['stg'] }, { name: 'PROD', branch: 'main', workflows: [] }], askQa: '/ask {key} {env}' },
  batch: { post: '/post {keys} {rebase} {where}' },
});
const task = (key, status = 'In Review') => ({ key, issue: { status, summary: `${key} sum` }, prs: [{ repo: 'o/app', number: 1, base: 'main', state: 'OPEN', url: 'https://github.com/o/app/pull/1', labels: [] }] });

function svc(tasks, facts) {
  const events = [];
  const data = { tasks: Object.fromEntries(tasks.map((t) => [t.key, t])) };
  return { data, events, s: createBatchService({ tasks: () => data, activity: { add: (l) => events.push(...l) }, fetchPrFacts: facts || (async () => new Map()), now: () => 1000 }) };
}

test('one command, from the settings; only known keys and an id out of the link', () => {
  const { s } = svc([task('ABC-1'), task('ABC-2')]);
  const post = (o) => s.command(settings, { action: 'post', keys: ['ABC-1', 'ABC-2', 'ABC-9', '; rm'], ...o });
  assert.equal(post({ rebase: true, where: 'thread', thread: `https://chat.example/x#m${HEX}` }).command, `/post ABC-1 ABC-2 --rebase --thread=${HEX}`);
  assert.equal(post({ where: 'room' }).command, '/post ABC-1 ABC-2 --room');
  assert.equal(post({ where: 'thread', thread: '' }).command, '/post ABC-1 ABC-2');
  assert.equal(post({ where: 'thread', thread: 'a b; c' }).command, null);
  assert.equal(s.command(settings, { action: 'askQa', keys: ['ABC-1'], env: 'STG' }).command, '/ask ABC-1 STG');
  assert.equal(s.command(settings, { action: 'askQa', keys: ['ABC-1'], env: 'nope' }).command, null);
  assert.equal(s.command(settings, { action: 'other', keys: ['ABC-1'] }).command, null);
  assert.equal(s.command(settings, { action: 'post', keys: ['__proto__', 'constructor'] }).command, null);
});

test('the dialog is told what the command has a place for, and when GitHub fails', async () => {
  const { s } = svc([task('ABC-1', 'Ready')], async () => { throw new Error('offline'); });
  const r = await s.info(settings, { action: 'post', keys: ['ABC-1'] });
  assert.deepEqual([r.error, r.takes, r.items[0].tick], ['offline', { rebase: true, where: true }, false]);
  const plain = normalizeSettings({ ...settings, batch: {} });
  assert.deepEqual((await s.info(plain, { action: 'post', keys: ['ABC-1'] })).takes, { rebase: false, where: false });
});

test('watch: told once when the ticket becomes ready', async () => {
  const { s, data, events } = svc([task('ABC-1'), task('ABC-2', 'Ready')]);
  assert.deepEqual(await s.watch(settings, ['ABC-1', 'ABC-2'], true), { watching: ['ABC-1'], ready: ['ABC-2'] });
  s.attach(data, settings);
  assert.deepEqual([data.tasks['ABC-1'].watched, events.length], [true, 0]);
  data.tasks['ABC-1'] = task('ABC-1', 'Ready');
  s.attach(data, settings);
  assert.deepEqual(events.map((e) => [e.kind, e.key, e.number]), [['ready', 'ABC-1', 1]]);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(readState().watch, {});
  s.attach(data, settings);
  assert.equal(events.length, 1);
});
