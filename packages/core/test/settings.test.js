import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  normalizeSettings, readSettings, writeSettings, defaultSettings, buildFirstCommand, cleanCommand, settingsPath,
} from '../src/settings.js';

let cfg;
before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-settings-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
});
after(() => { delete process.env.CLAUDE_CONFIG_DIR; });

test('defaults hold nothing company-specific', () => {
  const d = defaultSettings();
  assert.equal(d.jiraSite, '');
  assert.deepEqual(d.projectKeys, []);
  assert.deepEqual(d.routines, []);
  assert.deepEqual(d.githubRepos, []);
  assert.ok(Object.values(d.rules.commands).every((c) => c === ''));
});

test('missing or corrupt file -> defaults', () => {
  assert.deepEqual(readSettings(), defaultSettings());
  fs.writeFileSync(settingsPath(), '{oops');
  assert.deepEqual(readSettings(), defaultSettings());
});

test('jira site: https origin only', () => {
  assert.equal(normalizeSettings({ jiraSite: 'https://x.atlassian.net/browse/A-1' }).jiraSite, 'https://x.atlassian.net');
  assert.equal(normalizeSettings({ jiraSite: 'http://x.atlassian.net' }).jiraSite, '');
  assert.equal(normalizeSettings({ jiraSite: 'https://user:pw@x.atlassian.net' }).jiraSite, '');
  assert.equal(normalizeSettings({ jiraSite: 'javascript:alert(1)' }).jiraSite, '');
});

test('lists are validated, de-duplicated and capped', () => {
  const s = normalizeSettings({
    projectKeys: ['ELS', 'els', 'ELS', 'TOOLONGPREFIX1', 'D', 'A1B'],
    githubRepos: ['owner/repo', 'bad repo', 'a/b/c', 'owner/repo'],
    finishedStatuses: ['Done', '', 42, 'Closed'],
    refreshMinutes: 999,
  });
  assert.deepEqual(s.projectKeys, ['ELS', 'A1B']);
  assert.deepEqual(s.githubRepos, ['owner/repo']);
  assert.deepEqual(s.finishedStatuses, ['Done', 'Closed']);
  assert.equal(s.refreshMinutes, 60);
});

test('commands: slash command + plain args only', () => {
  assert.equal(cleanCommand('/todo-ticket {key}'), '/todo-ticket {key}');
  assert.equal(cleanCommand('/plugin:cmd ELS-1'), '/plugin:cmd ELS-1');
  assert.equal(cleanCommand('todo'), '');
  assert.equal(cleanCommand('--dangerously-skip-permissions'), '');
  assert.equal(cleanCommand('/x "; rm -rf'), '');
  assert.equal(cleanCommand('/x a;b'), '');
  assert.equal(cleanCommand('/x $(whoami)'), '');
  assert.equal(cleanCommand('/x `id`'), '');
});

test('routines need a label and at least one valid command; ids are unique', () => {
  const s = normalizeSettings({ routines: [
    { label: 'Review PR', commands: ['/review', 'nope'] },
    { label: 'Review PR', commands: ['/review2'] },
    { label: '', commands: ['/x'] },
    { label: 'Empty', commands: ['bad'] },
  ] });
  assert.deepEqual(s.routines.map((r) => r.id), ['review-pr', 'review-pr-2']);
  assert.deepEqual(s.routines[0].commands, ['/review']);
});

test('buildFirstCommand: built from settings, the page only picks the kind', () => {
  const s = normalizeSettings({
    taskCommand: '/todo-ticket {key}',
    routines: [{ id: 'deploy', label: 'Deployment', commands: ['/deployment'] }],
    rules: { commands: { prPost: '/pr-post {key}' } },
  });
  assert.equal(buildFirstCommand(s, { kind: 'todo' }, 'ELS-12'), '/todo-ticket ELS-12');
  assert.equal(buildFirstCommand(s, { kind: 'todo' }, null), null);
  assert.equal(buildFirstCommand(s, { kind: 'routine', id: 'deploy' }, null), '/deployment');
  assert.equal(buildFirstCommand(s, { kind: 'rule', id: 'prPost', key: 'DBZ-4' }, null), '/pr-post DBZ-4');
  assert.equal(buildFirstCommand(s, { kind: 'rule', id: 'feedback' }, 'ELS-1'), null);
  assert.equal(buildFirstCommand(s, { kind: 'rule', id: '__proto__' }, 'ELS-1'), null);
  assert.equal(buildFirstCommand(s, { kind: 'free', text: '/evil' }, 'ELS-1'), null);
  assert.equal(buildFirstCommand(s, { kind: 'todo', key: 'ELS-1; rm' }, null), null);
});

test('writeSettings validates before saving (unknown fields such as a token are dropped)', async () => {
  const saved = await writeSettings({ jiraSite: 'https://a.example.com', projectKeys: ['ELS'], token: 'secret' });
  assert.equal(saved.jiraSite, 'https://a.example.com');
  const raw = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
  assert.equal(raw.token, undefined);
  assert.deepEqual(readSettings().projectKeys, ['ELS']);
});
