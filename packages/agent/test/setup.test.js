import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';
import { buildPack, checkPack, skillState, mergePack, looksSecret, commandSkills } from '../src/setupService.js';
import { normalizeSettings, AUTO_PRESETS } from '@csm/core';

// Set up csm + setup packs + the Auto / Claude routes, against a fake
// ~/.claude (CLAUDE_CONFIG_DIR). Claude Code's status and the Auto runner are
// faked: nothing is started, no real skill or setting is touched.
const TOKEN = 'test-token-setup';
let cfg;
let prev;
let server;
let baseUrl;

const skill = (name, files) => {
  const dir = path.join(cfg, 'skills', name);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
};
const api = async (p, body) => {
  const r = await fetch(baseUrl + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-csm-token': TOKEN, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-setup-'));
  prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.mkdirSync(path.join(cfg, 'projects'), { recursive: true });
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://team.example.net', jiraEmail: 'me@example.net', projectKeys: ['ABC'],
    taskCommand: '/todo {key}', githubRepos: ['o/api'], githubLogin: 'me-gh',
    staging: { workbook: 'https://x.sharepoint.com/a.xlsx', name: 'Me', testers: ['Q'] },
    plan: { files: ['C:\\plans\\{date}.md'] },
    comments: { fix: '/qa {key}' },
    auto: { items: Object.fromEntries(AUTO_PRESETS.rec.map((id) => [id, true])) },
  }));
  skill('todo', { 'SKILL.md': '---\nname: todo\n---\nWorks on a ticket. --auto too.\n', 'references/a.md': 'ref\n', '.env': 'SECRET=1\n', 'state/storage-state.json': '{}' });
  skill('qa', { 'SKILL.md': '---\nname: qa\n---\nQA\n' });
  skill('other', { 'SKILL.md': '---\nname: other\n---\n' });
  const { server: srv } = createServer({
    token: TOKEN, cacheMs: 0, installSchemes: false, branchHistory: false,
    taskDeps: { loadJiraToken: async () => null, ghStatus: async () => ({ installed: true, signedIn: true, login: 'me-gh', accounts: [] }), fetchMyPrs: async () => ({ ok: true, prs: [] }) },
    setupDeps: { claudeStatus: async () => ({ state: 'ok', bin: 'c', version: '2.1.358', onPath: true, shim: false, plan: 'max', features: { auto: true } }) },
    autoDeps: {
      status: async () => ({ state: 'none', bin: null, version: null, shim: false, features: { auto: false } }),
      run: async () => { throw new Error('must not run claude'); },
      openTab: () => ({ ok: true }),
      timer: false,
    },
  });
  server = srv;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((r) => server.close(r));
  if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  fs.rmSync(cfg, { recursive: true, force: true });
});

test('secret-looking files are never packed', () => {
  for (const p of ['.env', 'a/.env.prod', 'id_rsa', 'x/cookies.txt', 'auth-state.json', 'k.pem', 'c/credentials.json',
    'auth.json', '.auth/user.json', 'x/.mcp.json', 'net.har', '.htpasswd', '.pgpass', '.git-credentials', 'src/application-prod.yml',
    'cfg/application-local.properties', 'k.jks', 'p.ppk', 'vpn.ovpn', 'scripts/kubeconfig', '.aws/config', '.ssh/known_hosts', 'data.sqlite']) {
    assert.equal(looksSecret(p), true, p);
  }
  for (const p of ['SKILL.md', 'references/auto-mode.md', 'scripts/deploy_check.py', 'templates/done.md', 'assets/logo.png', 'references/application.md']) assert.equal(looksSecret(p), false, p);
});

test('a pack: team settings only, ticked skills without secrets, Auto only when asked', () => {
  const s = normalizeSettings(JSON.parse(fs.readFileSync(path.join(cfg, 'csm-settings.json'), 'utf8')));
  assert.deepEqual(commandSkills(s).sort(), ['qa', 'todo']);
  const pack = buildPack(s, { skills: ['todo', '../etc', 'nope'] }, '0.11.0');
  assert.equal(pack.csm, 'pack');
  assert.equal(pack.auto, null);
  assert.equal(pack.minCsm, '0.10.6');
  assert.deepEqual(pack.skills.map((k) => k.name), ['todo']);
  assert.deepEqual(pack.skills[0].files.map((f) => f.p).sort(), ['SKILL.md', 'references/a.md']);
  assert.deepEqual(pack.skipped.sort(), ['todo/.env', 'todo/state/storage-state.json']);
  const text = JSON.stringify(pack);
  for (const personal of ['me@example.net', 'me-gh', '"Me"', 'plans', 'SECRET']) assert.ok(!text.includes(personal), personal);
  assert.equal(pack.settings.jiraSite, 'https://team.example.net');
  assert.deepEqual(pack.settings.staging.testers, ['Q']);
  const withAuto = buildPack(s, { skills: [], auto: true });
  assert.equal(withAuto.auto.preset, 'rec');
  assert.equal(withAuto.minCsm, '0.11.0');
});

test('checkPack refuses what is not a pack, a bad path, a skill without SKILL.md', () => {
  assert.throws(() => checkPack({ csm: 'settings' }), /Not a csm setup pack/);
  const base = { csm: 'pack', version: 1, settings: {} };
  assert.throws(() => checkPack({ ...base, skills: [{ name: 'x', files: [{ p: '../evil', b64: '' }] }] }), /not valid/);
  assert.throws(() => checkPack({ ...base, skills: [{ name: 'x', files: [{ p: 'C:/evil', b64: '' }] }] }), /not valid/);
  assert.throws(() => checkPack({ ...base, skills: [{ name: '../x', files: [] }] }), /not valid/);
  assert.throws(() => checkPack({ ...base, skills: [{ name: 'x', files: [{ p: 'a.md', b64: '' }] }] }), /no SKILL\.md/);
  // a hand-made pack's secret-looking file is dropped, not installed
  const pk = checkPack({ ...base, skills: [{ name: 'x', files: [{ p: 'SKILL.md', b64: 'eA==' }, { p: '.env', b64: 'eA==' }] }] });
  assert.deepEqual(pk.skills[0].files.map((f) => f.p), ['SKILL.md']);
});

test('mergePack keeps personal fields, and the Jira site while a token is stored', () => {
  const cur = normalizeSettings({ jiraSite: 'https://mine.example.net', jiraEmail: 'me@x', githubLogin: 'me', plan: { files: ['C:\\a.md'] }, staging: { name: 'Me', workbook: 'https://x.sharepoint.com/old.xlsx' } });
  const team = normalizeSettings({ jiraSite: 'https://team.example.net', projectKeys: ['ABC'], taskCommand: '/t {key}', staging: { workbook: 'https://x.sharepoint.com/new.xlsx', testers: ['Q'] } });
  const kept = mergePack(cur, team, true);
  assert.equal(kept.jiraSite, 'https://mine.example.net');
  assert.equal(kept.jiraEmail, 'me@x');
  assert.equal(kept.githubLogin, 'me');
  assert.deepEqual(kept.plan.files, ['C:\\a.md']);
  assert.equal(kept.staging.name, 'Me');
  assert.equal(kept.staging.workbook, 'https://x.sharepoint.com/new.xlsx');
  assert.deepEqual(kept.projectKeys, ['ABC']);
  assert.equal(mergePack(cur, team, false).jiraSite, 'https://team.example.net');
  // a token stored for no site yet (saved before the site was typed): the pack still cannot pick where it goes
  const noSite = normalizeSettings({ jiraEmail: 'me@x' });
  assert.equal(mergePack(noSite, team, true).jiraSite, '');
});

test('routes: skills, export, preview (new / same / diff), apply with a backup outside skills, done', async () => {
  let r = await api('/api/setup/skills');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.skills.filter((k) => k.used).map((k) => k.name).sort(), ['qa', 'todo']);
  assert.equal(r.body.skills.find((k) => k.name === 'todo').auto, true);
  r = await api('/api/setup/export', { skills: ['todo', 'qa'], auto: false });
  assert.equal(r.status, 200);
  const pack = r.body.pack;
  assert.equal(pack.app && typeof pack.app, 'string');
  // the recipient's computer: qa differs, todo is the same but for its own secrets (→ same), a new one
  fs.writeFileSync(path.join(cfg, 'skills', 'qa', 'SKILL.md'), '---\nname: qa\n---\nmine\n');
  fs.writeFileSync(path.join(cfg, 'skills', 'qa', '.env'), 'MINE=1\n');
  pack.skills.push({ name: 'fresh', files: [{ p: 'SKILL.md', b64: Buffer.from('---\nname: fresh\n---\n').toString('base64') }] });
  r = await api('/api/setup/preview', { pack });
  assert.equal(r.status, 200);
  const st = Object.fromEntries(r.body.skills.map((k) => [k.name, k.state]));
  assert.deepEqual(st, { todo: 'same', qa: 'diff', fresh: 'new' });
  assert.equal(r.body.settings.siteKept, false);
  r = await api('/api/setup/apply', { pack, settings: false, skills: ['qa', 'fresh'] });
  assert.equal(r.status, 200);
  assert.ok(r.body.backups && r.body.backups.startsWith(path.join(cfg, 'csm-skill-backups')));
  assert.equal(fs.readFileSync(path.join(r.body.backups, 'qa', 'SKILL.md'), 'utf8'), '---\nname: qa\n---\nmine\n');
  assert.equal(fs.readFileSync(path.join(cfg, 'skills', 'qa', 'SKILL.md'), 'utf8'), '---\nname: qa\n---\nQA\n');
  assert.ok(fs.existsSync(path.join(cfg, 'skills', 'fresh', 'SKILL.md')));
  assert.equal(fs.readFileSync(path.join(cfg, 'skills', 'qa', '.env'), 'utf8'), 'MINE=1\n', 'its own .env stays');
  assert.ok(fs.existsSync(path.join(cfg, 'skills', 'todo', '.env')), 'todo was not ticked: untouched');
  assert.ok(!fs.readdirSync(path.join(cfg, 'skills')).some((n) => n.startsWith('.csm') || n === 'csm-skill-backups'));
  r = await api('/api/setup/preview', { pack });
  assert.equal(r.body.skills.find((k) => k.name === 'qa').state, 'same');
  // a pack naming a skill twice: installed once, each replaced copy kept in its own backup
  fs.writeFileSync(path.join(cfg, 'skills', 'qa', 'SKILL.md'), '---\nname: qa\n---\nmine again\n');
  const twice = { ...pack, skills: [...pack.skills, pack.skills.find((k) => k.name === 'qa')] };
  r = await api('/api/setup/apply', { pack: twice, settings: false, skills: ['qa'] });
  assert.equal(r.status, 200);
  assert.equal(r.body.installed.filter((i) => i.name === 'qa').length, 1);
  assert.equal(fs.readFileSync(path.join(r.body.backups, 'qa', 'SKILL.md'), 'utf8'), '---\nname: qa\n---\nmine again\n');
  // settings + the pack's Auto checklist only when ticked
  const autoPack = { ...pack, auto: { items: Object.fromEntries(AUTO_PRESETS.careful.map((id) => [id, true])) } };
  r = await api('/api/setup/apply', { pack: autoPack, settings: false, skills: [], autoItems: false });
  assert.equal(r.body.settings, null);
  r = await api('/api/setup/apply', { pack: autoPack, settings: false, skills: [], autoItems: true });
  assert.equal(Object.entries(r.body.settings.auto.items).filter(([, v]) => v).length, AUTO_PRESETS.careful.length);
  assert.equal(r.body.settings.jiraEmail, 'me@example.net', 'settings: false keeps everything else');
  r = await api('/api/setup/check');
  assert.equal(r.status, 200);
  assert.equal(r.body.done, false);
  assert.equal(r.body.computer.claude.state, 'ok');
  assert.equal(r.body.parts.commands.done, true);
  assert.deepEqual(r.body.auto.skills.map((k) => k.name), ['todo', 'qa']);
  r = await api('/api/setup/done', { done: true });
  assert.equal(r.status, 200);
  assert.equal((await api('/api/setup/check')).body.done, true);
  assert.equal((await api('/api/setup/preview', { pack: { csm: 'nope' } })).status, 400);
});

test('Auto routes: key checks, list, nothing starts without Claude Code', async () => {
  let r = await api('/api/auto');
  assert.equal(r.status, 200);
  assert.equal(r.body.claude.state, 'none');
  r = await api('/api/auto/edit', { add: [{ key: 'abc-7' }, { key: 'XYZ-1' }, { key: 'rm -rf' }] });
  assert.deepEqual(r.body.tickets.map((t) => t.key), ['ABC-7']);
  r = await api('/api/auto/start', { key: 'ABC-7' });
  assert.equal(r.status, 409);
  assert.equal(r.body.needClaude, true);
  r = await api('/api/auto/start', { key: 'nope' });
  assert.equal(r.status, 400);
  r = await api('/api/auto/edit', { mode: { key: 'ABC-7', mode: 'approve' } });
  assert.equal(r.body.tickets[0].mode, 'approve');
  r = await api('/api/auto/edit', { remove: ['ABC-7'] });
  assert.equal(r.body.tickets.length, 0);
  r = await api('/api/settings');
  assert.ok(r.body.autoChecklist.groups.length >= 5);
  assert.deepEqual(Object.keys(r.body.autoChecklist.presets), ['careful', 'rec', 'stg']);
});
