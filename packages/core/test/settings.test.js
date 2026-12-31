import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  normalizeSettings, readSettings, writeSettings, defaultSettings, buildFirstCommand, cleanCommand, settingsPath,
  cleanFilterId, cleanSchemeName, CSM_SCHEMES,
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
  assert.equal(normalizeSettings({}).githubLogin, '', 'default: gh\'s active account');
  assert.equal(normalizeSettings({ githubLogin: ' work-me ' }).githubLogin, 'work-me');
  for (const bad of ['-me', 'a b', 'me;rm', 'x'.repeat(40), 42]) assert.equal(normalizeSettings({ githubLogin: bad }).githubLogin, '', String(bad));
  assert.equal(s.refreshMinutes, 60);
  assert.deepEqual([undefined, 2, 15, 999, 0, 'x'].map((v) => normalizeSettings({ refreshMinutes: 2, prMinutes: v }).prMinutes), [10, 5, 15, 60, 10, 10], 'GitHub has its own interval');
  assert.equal(normalizeSettings({ refreshMinutes: 2, prMinutes: 15 }).refreshMinutes, 2);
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

test('Jira filters: ids from links, deduped, commands checked, run mode and session name', () => {
  const s = normalizeSettings({
    jiraFilters: [
      { id: 'https://x.atlassian.net/issues/?filter=0123&jql=y', name: 'Requests', command: '/fix-it {key}', run: 'resume', session: 'Requests' },
      { id: 123, name: 'dup' },
      { id: '456', name: 'Overdue', command: 'rm -rf /', run: 'bogus' },
      { id: 'not a filter' },
      ...Array.from({ length: 12 }, (_, i) => ({ id: String(1000 + i) })),
    ],
  });
  assert.equal(s.jiraFilters.length, 10, 'at most 10');
  assert.deepEqual(s.jiraFilters[0], { id: '123', name: 'Requests', command: '/fix-it {key}', run: 'resume', session: 'Requests' });
  assert.deepEqual(s.jiraFilters[1], { id: '456', name: 'Overdue', command: '', run: 'new', session: '' });
  assert.equal(cleanFilterId('https://x.atlassian.net/issues/?filter=12345'), '12345');
  assert.equal(cleanFilterId(42), '42');
  assert.equal(cleanFilterId('filter=1;drop'), '');
  assert.equal(cleanFilterId('../filter/1'), '');
});

test('queue + terminal options: defaults and validation', () => {
  const d = defaultSettings();
  assert.deepEqual([d.jiraFilters, d.skipProjects, d.queueHideStarted, d.queueInMenu, d.terminalColors], [[], [], true, true, 'follow']);
  assert.deepEqual(d.terminalSchemes, CSM_SCHEMES);
  assert.equal(d.terminalTabs, false, 'a window per session, as before');
  assert.equal(normalizeSettings({ terminalTabs: true }).terminalTabs, true);
  assert.equal(normalizeSettings({ terminalTabs: 'yes' }).terminalTabs, false, 'not a boolean → default');
  const s = normalizeSettings({
    skipProjects: ['req', 'REQ', 'bad key', 'X'], queueHideStarted: false, queueInMenu: 'yes',
    terminalColors: 'neon', terminalSchemes: { dark: 'One Half Dark', light: 'x"; calc' },
  });
  assert.deepEqual(s.skipProjects, ['REQ']);
  assert.equal(s.queueHideStarted, false);
  assert.equal(s.queueInMenu, true, 'not a boolean → default');
  assert.equal(s.terminalColors, 'follow');
  assert.deepEqual(s.terminalSchemes, { dark: 'One Half Dark', light: CSM_SCHEMES.light });
  assert.equal(cleanSchemeName('Campbell Powershell'), 'Campbell Powershell');
  assert.equal(cleanSchemeName('a;b'), '');
});

test('buildFirstCommand: a "From Jira" ticket uses its filter\'s command, else the task command', () => {
  const s = normalizeSettings({
    projectKeys: ['ABC'],
    taskCommand: '/todo-ticket',
    jiraFilters: [
      { id: '1', name: 'Requests', command: '/plugin:fix {key} --quick', run: 'resume', session: 'Requests' },
      { id: '2', name: 'Mine' },
    ],
  });
  assert.equal(buildFirstCommand(s, { kind: 'filter', id: '1', key: 'REQ-12' }, null), '/plugin:fix REQ-12 --quick');
  assert.equal(buildFirstCommand(s, { kind: 'filter', id: '2', key: 'ABC-7' }, null), '/todo-ticket ABC-7', 'key added at the end');
  assert.equal(buildFirstCommand(s, { kind: 'filter', id: '3', key: 'ABC-7' }, null), null, 'unknown filter');
  assert.equal(buildFirstCommand(s, { kind: 'filter', id: '2', key: 'abc-7; rm' }, null), null, 'not a key');
  const none = normalizeSettings({ jiraFilters: [{ id: '2' }] });
  assert.equal(buildFirstCommand(none, { kind: 'filter', id: '2', key: 'ABC-7' }, null), null, 'no command anywhere');
});

test('review requests: remind after 0–10 working days (default 2); labels to leave out', async () => {
  const { normalizeSettings: norm, buildFirstCommand: build } = await import('../src/settings.js');
  assert.equal(norm({}).reviewRemindDays, 2);
  assert.equal(norm({ reviewRemindDays: 0 }).reviewRemindDays, 0);
  assert.equal(norm({ reviewRemindDays: 99 }).reviewRemindDays, 10);
  assert.equal(norm({ reviewRemindDays: 'x' }).reviewRemindDays, 2);
  assert.deepEqual(norm({ skipPrLabels: ['VOC', ' VOC ', '', 'x'.repeat(51), 'data fix'] }).skipPrLabels, ['VOC', 'data fix']);
  const s = norm({ rules: { commands: { prPost: '/pr-post {key}' } } });
  for (const id of ['askReview', 'askAgain', 'reapprove']) assert.equal(build(s, { kind: 'rule', id, key: 'ELS-1' }, 'ELS-1'), '/pr-post ELS-1', id);
  assert.equal(build(s, { kind: 'rule', id: 'constructor', key: 'ELS-1' }, 'ELS-1'), null);
});

test('activity: interval 1–30 minutes, a flag per kind; anything else keeps the default', () => {
  const d = defaultSettings().activity;
  assert.equal(d.every, 2);
  assert.equal(d.notify.reviewedMerge, false, 'a PR you reviewed merged: listed, no notification');
  assert.equal(d.notify.comment, true);
  assert.equal(d.list.reviewedMerge, true);
  const a = normalizeSettings({ activity: { every: 0.2, notify: { merge: false, comment: 'yes', nope: true }, list: { reply: false } } }).activity;
  assert.equal(a.every, 1);
  assert.equal(a.notify.merge, false);
  assert.equal(a.notify.comment, true);
  assert.equal('nope' in a.notify, false);
  assert.equal(a.list.reply, false);
  assert.equal(normalizeSettings({ activity: { every: 99 } }).activity.every, 30);
  assert.equal(normalizeSettings({ activity: 'x' }).activity.every, 2);
});

test('staging sheet: a SharePoint workbook or a full path, names that are no formulas', () => {
  const w = (v) => normalizeSettings({ staging: { workbook: v } }).staging.workbook;
  assert.equal(w('https://acme-my.sharepoint.com/:x:/g/personal/team/AbC?e=x1&nav=y#z'), 'https://acme-my.sharepoint.com/:x:/g/personal/team/AbC');
  assert.equal(w('https://acme.sharepoint.com/sites/t/Shared%20Documents/Queue.xlsx?web=1'), 'https://acme.sharepoint.com/sites/t/Shared%20Documents/Queue.xlsx');
  assert.equal(w('C:\\Data\\Queue tệp.xlsx'), 'C:\\Data\\Queue tệp.xlsx');
  for (const bad of ['http://acme.sharepoint.com/a.xlsx', 'https://example.com/a.xlsx', 'https://acme.sharepoint.com.evil.com/a.xlsx', 'https://u:p@acme.sharepoint.com/a.xlsx', 'https://acme.sharepoint.com/_layouts/15/Doc.aspx', 'Queue.xlsx', 'C:\\Data\\run.exe', '']) assert.equal(w(bad), '', bad);
  const s = normalizeSettings({ staging: { name: '=HYPERLINK("x")', testers: ['Kim', '+1', 'Kim', 'Đặng Hà'], every: 1 } }).staging;
  assert.deepEqual([s.name, s.testers, s.every], ['', ['Kim', 'Đặng Hà'], 5]);
  assert.deepEqual(normalizeSettings({}).staging, { workbook: '', link: '', name: '', testers: [], every: 15 });
});

test('staging sheet: the link to check writes through is a sharing link, nothing else', () => {
  const l = (v) => normalizeSettings({ staging: { link: v } }).staging.link;
  assert.equal(l('https://acme-my.sharepoint.com/:x:/g/personal/team/AbC?e=x1'), 'https://acme-my.sharepoint.com/:x:/g/personal/team/AbC');
  for (const bad of ['https://acme.sharepoint.com/sites/t/Queue.xlsx', 'C:\\Data\\Queue.xlsx', 'https://example.com/:x:/g/a', 42, '']) assert.equal(l(bad), '', String(bad));
});

test('Jira comments: on, Claude on, 4 working hours; people with a role; commands cleaned', () => {
  const d = defaultSettings();
  assert.deepEqual(d.comments, { on: true, claude: true, every: 0, replyHours: 4, people: [], fix: '', reply: '' });
  assert.equal(d.activity.notify.qaFail, true);
  assert.equal(d.activity.notify.jiraAsk, true);
  assert.equal(d.activity.notify.qaPass, false, 'a pass: listed, no notification');
  assert.equal(d.activity.notify.jiraMention, false);
  assert.equal(d.activity.list.qaPass, true);
  const c = normalizeSettings({ comments: {
    on: false, claude: 'yes', replyHours: 99,
    people: [
      { id: '712020:aaaa', name: 'Kim', role: 'qa' },
      { id: '712020:aaaa', name: 'Kim again', role: 'planner' },
      { id: 'bad id!', name: 'X', role: 'qa' },
      { id: '712020:bbbb', name: 'Max', role: 'boss' },
      { id: '712020:cccc', name: 'Lee', role: 'planner' },
    ],
    fix: '/verdict {key}', reply: 'rm -rf /; echo',
  } }).comments;
  assert.equal(c.on, false);
  assert.equal(c.claude, true, 'a bad value keeps the default');
  assert.equal(c.replyHours, 40);
  assert.deepEqual(c.people, [{ id: '712020:aaaa', name: 'Kim', role: 'qa' }, { id: '712020:cccc', name: 'Lee', role: 'planner' }]);
  assert.equal(c.fix, '/verdict {key}');
  assert.equal(c.reply, '');
  assert.equal(normalizeSettings({ comments: { replyHours: 0 } }).comments.replyHours, 1);
  // Check for new comments: one of the offered minutes, else when Jira is refreshed (0).
  assert.equal(normalizeSettings({ comments: { every: 10 } }).comments.every, 10);
  assert.equal(normalizeSettings({ comments: { every: 7 } }).comments.every, 0);
  assert.equal(normalizeSettings({ comments: { every: '5' } }).comments.every, 5);
  assert.equal(normalizeSettings({ comments: { every: -1 } }).comments.every, 0);
});

test('buildFirstCommand: QA failed → Fix, QA asked → Reply, from the settings', () => {
  const s = normalizeSettings({ taskPrefixes: ['ABC'], comments: { fix: '/verdict {key}', reply: '/answer {key}' } });
  assert.equal(buildFirstCommand(s, { kind: 'rule', id: 'qaFix', key: 'ABC-7' }, 'ABC-7'), '/verdict ABC-7');
  assert.equal(buildFirstCommand(s, { kind: 'rule', id: 'qaReply', key: 'ABC-7' }, 'ABC-7'), '/answer ABC-7');
  const none = normalizeSettings({ taskPrefixes: ['ABC'] });
  assert.equal(buildFirstCommand(none, { kind: 'rule', id: 'qaFix', key: 'ABC-7' }, 'ABC-7'), null);
});
