import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createAutoService, parseBackgrounded, folderTrusted } from '../src/autoService.js';
import { normalizeSettings, readDay, ticketFile, resultsFile, autoDir, AUTO_PRESETS } from '../../core/src/index.js';
import { itemsOf as items } from '../../core/src/auto.js';

// Auto against a fake ~/.claude (CLAUDE_CONFIG_DIR): claude is a fake runner,
// the live registry a Map, nothing is started and no tab opens.
let cfg;
let prevCfg;
before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-auto-svc-'));
  prevCfg = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
});
after(() => {
  if (prevCfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevCfg;
  fs.rmSync(cfg, { recursive: true, force: true });
});

const ID = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;

function harness(o = {}) {
  const settings = normalizeSettings({
    projectKeys: ['ABC'], taskCommand: '/todo {key}', comments: { fix: '/qa-verdict {key}' },
    rules: { masterBranch: 'main', developBranch: 'develop', commands: { feedback: '/pr-feedback {key}' } },
    deploys: { envs: [{ name: 'DEV', branch: 'develop', workflows: ['DEV-CD'] }, { name: 'STG', branch: 'staging', workflows: ['STG-CD'] }, { name: 'PROD', branch: 'main', workflows: ['PROD-CD'] }] },
    auto: { items: items(AUTO_PRESETS.rec), showTab: false, prepAtOnce: 1, ...(o.auto || {}) },
  });
  const calls = [];
  const liveMap = new Map();
  let n = 0;
  const run = async (bin, args, opt) => {
    calls.push({ args, cwd: opt && opt.cwd });
    if (args[0] === '--bg') {
      n++;
      const id = ID(n);
      liveMap.set(id, { status: 'busy' });
      return { code: 0, stdout: `backgrounded · ${id.slice(0, 8)} · x\n`, stderr: '' };
    }
    if (args[0] === 'stop') { for (const [k] of liveMap) if (k.startsWith(args[1])) liveMap.delete(k); return { code: 0, stdout: `stopped ${args[1]}`, stderr: '' }; }
    return { code: 0, stdout: '[]', stderr: '' };
  };
  const tabs = [];
  const svc = createAutoService({
    readSettings: () => settings,
    getSessions: async () => [],
    taskService: { startFolder: () => o.folder === undefined ? cfg : o.folder, issueOf: () => null, prsOfKey: () => [{ head: 'ABC-1-fix', repo: 'o/r' }] },
    taskData: async () => o.data || { tasks: {} },
    activity: { add: (e) => { (o.events || []).push(...e); return e.length; } },
    run,
    openTab: (x) => { tabs.push(x); return { ok: true }; },
    status: async () => o.status || { state: 'ok', bin: 'C:\\claude.exe', shim: false, version: '2.1.358', features: { auto: true } },
    live: () => liveMap,
    trusted: () => (o.trusted === undefined ? true : o.trusted),
    timer: false,
  });
  return { svc, calls, liveMap, tabs, settings };
}

const result = (line) => fs.appendFileSync(resultsFile(), `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
const reset = () => { fs.rmSync(autoDir(), { recursive: true, force: true }); };

test('parseBackgrounded / folderTrusted', () => {
  assert.equal(parseBackgrounded('Starting background service…\nbackgrounded · 41fafa63 · ABC-1 · auto\n'), '41fafa63');
  assert.equal(parseBackgrounded('Error: nope'), null);
  const f = path.join(cfg, 'cj.json');
  fs.writeFileSync(f, JSON.stringify({ projects: { 'D:/Code/api': { hasTrustDialogAccepted: true }, 'D:\\Code\\web': { hasTrustDialogAccepted: false } } }));
  assert.equal(folderTrusted('D:\\Code\\api', f), true);
  assert.equal(folderTrusted('D:\\Code\\api\\.claude\\worktrees\\x', f), true);
  assert.equal(folderTrusted('D:\\Code\\web', f), false);
  assert.equal(folderTrusted('D:\\Code\\web', path.join(cfg, 'missing.json')), null);
});

test('a day: prep lane → planned → DEV lane → watching → a QA round with its card lock', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1' }, { key: 'ABC-2', mode: 'approve' }], on: true });
  await h.svc.tick();
  // prepAtOnce = 1: one ticket investigates
  let bg = h.calls.filter((c) => c.args[0] === '--bg');
  assert.equal(bg.length, 1);
  assert.deepEqual(bg[0].args.slice(0, 6), ['--bg', '--name', 'ABC-1 · auto', '--permission-mode', 'auto', '--settings']);
  assert.equal(bg[0].args.at(-1), '/todo ABC-1 --auto --phase=investigate');
  assert.ok(!bg[0].args.includes('--dangerously-skip-permissions'));
  // the ticket file names the session (the guard finds it) and splits the checklist
  let doc = JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8'));
  assert.equal(doc.do.length, 14);
  assert.deepEqual(doc.sessions, [ID(1)]);
  assert.deepEqual(doc.scope.branches, ['ABC-1-fix']);
  // guard files are there
  for (const f of ['guard.mjs', 'guard-config.json', 'auto.json']) assert.ok(fs.existsSync(path.join(autoDir(), f)), f);
  const conf = JSON.parse(fs.readFileSync(path.join(autoDir(), 'auto.json'), 'utf8'));
  assert.equal(conf.hooks.PreToolUse[0].hooks[0].onFailure, 'block');
  const gc = JSON.parse(fs.readFileSync(path.join(autoDir(), 'guard-config.json'), 'utf8'));
  assert.equal(gc.release, 'main');
  assert.equal(gc.stgBranch, 'staging');
  assert.deepEqual(gc.workflows.release, ['PROD-CD']);

  // investigate done, session idle → planned → implement is sent (stop + resume)
  h.liveMap.set(ID(1), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
  let info = await h.svc.info();
  assert.equal(info.tickets[0].state, 'planned');
  await h.svc.tick();
  bg = h.calls.filter((c) => c.args[0] === '--bg');
  const impl = bg.find((c) => c.args.at(-1) === '/todo ABC-1 --auto --phase=implement');
  assert.ok(impl, 'implement sent');
  assert.ok(impl.args.includes('--resume') && impl.args[impl.args.indexOf('--resume') + 1] === ID(1));
  assert.ok(h.calls.some((c) => c.args[0] === 'stop' && c.args[1] === ID(1).slice(0, 8)), 'stopped before the resume');
  // ABC-2 started meanwhile in the preparing lane (approve mode: everything asks)
  const t2 = bg.find((c) => c.args.at(-1) === '/todo ABC-2 --auto --phase=investigate');
  assert.ok(t2);
  assert.deepEqual(JSON.parse(fs.readFileSync(ticketFile('ABC-2'), 'utf8')).do, []);
  info = await h.svc.info();
  assert.equal(info.devLane, 'ABC-1');

  // ABC-2 planned too, but the DEV lane is busy → it waits
  const id2 = readDay().tickets.find((t) => t.key === 'ABC-2').sessionId;
  h.liveMap.set(id2, { status: 'idle' });
  result({ key: 'ABC-2', phase: 'investigate', outcome: 'done' });
  const before = h.calls.length;
  await h.svc.tick();
  assert.ok(!h.calls.slice(before).some((c) => c.args.at(-1) === '/todo ABC-2 --auto --phase=implement'), 'one ticket in the DEV lane');

  // ABC-1 finishes the DEV work → watching; QA fails it → a QA round
  const id1 = readDay().tickets.find((t) => t.key === 'ABC-1').sessionId;
  h.liveMap.set(id1, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'comment', outcome: 'done' });
  info = await h.svc.info();
  assert.equal(info.tickets.find((t) => t.key === 'ABC-1').state, 'watching');
});

test('watching: QA failure starts one round, never twice for the same comment; finished stops it', async () => {
  reset();
  const events = [];
  const data = { tasks: { 'ABC-1': { progress: { phase: 'stg', items: [{ id: 'qaFix', commentId: '10234' }] }, prs: [] } } };
  const h = harness({ data, events });
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick(); // investigate
  const day = readDay();
  h.liveMap.set(day.tickets[0].sessionId, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
  await h.svc.tick(); // implement
  const id = readDay().tickets[0].sessionId;
  h.liveMap.set(id, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'comment', outcome: 'done' });
  await h.svc.tick(); // → qa round
  const qa = h.calls.filter((c) => c.args.at(-1) === '/qa-verdict ABC-1 --auto');
  assert.equal(qa.length, 1);
  const doc = JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8'));
  assert.equal(doc.phase, 'qa');
  assert.deepEqual(doc.round.comments, ['10234']);
  assert.equal(doc.round.n, 1);
  assert.ok(events.some((e) => e.kind === 'auto' && e.what === 'round'));
  // round done, same comment still there → no second round
  const id2 = readDay().tickets[0].sessionId;
  h.liveMap.set(id2, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'qa', outcome: 'done', card: { round: 1, decision: 'approved' } });
  await h.svc.tick();
  assert.equal(h.calls.filter((c) => c.args.at(-1) === '/qa-verdict ABC-1 --auto').length, 1);
  // approved + nothing to answer → stops watching
  data.tasks['ABC-1'] = { progress: { phase: 'pr', items: [{ id: 'approved' }] }, prs: [] };
  await h.svc.tick();
  const t = readDay().tickets[0];
  assert.equal(t.step, 'stopped');
  assert.match(t.note, /approved/);
});

test('refusals: no Claude, old Claude, untrusted folder, no folder, busy session', async () => {
  reset();
  let h = harness({ status: { state: 'none', bin: null, features: { auto: false } } });
  await h.svc.edit({ add: [{ key: 'ABC-1' }] });
  let r = await h.svc.send('ABC-1', 'investigate');
  assert.equal(r.needClaude, true);
  h = harness({ status: { state: 'ok', bin: 'c', shim: false, version: '2.1.200', features: { auto: false } } });
  r = await h.svc.send('ABC-1', 'investigate');
  assert.match(r.error, /2\.1\.233/);
  h = harness({ trusted: false });
  r = await h.svc.send('ABC-1', 'investigate');
  assert.ok(r.needTrust);
  h = harness({ folder: null });
  r = await h.svc.send('ABC-1', 'investigate');
  assert.ok(r.needFolder);
  assert.equal(h.calls.filter((c) => c.args[0] === '--bg').length, 0, 'nothing started');
  h = harness();
  r = await h.svc.send('ABC-1', 'investigate');
  assert.ok(r.ok);
  r = await h.svc.send('ABC-1', 'implement');
  assert.match(r.error, /working/);
});

test('a waiting ticket gets its tab once per quarter hour and an event', async () => {
  reset();
  const events = [];
  const h = harness({ events });
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  const id = readDay().tickets[0].sessionId;
  h.liveMap.set(id, { status: 'waiting', waitingFor: 'permission prompt' });
  await h.svc.tick();
  await h.svc.tick();
  assert.equal(h.tabs.length, 1);
  assert.equal(h.tabs[0].id8, id.slice(0, 8));
  assert.equal(events.filter((e) => e.what === 'waiting').length, 1);
});

test('stop, then remove takes the ticket file away', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1' }] });
  await h.svc.send('ABC-1', 'investigate');
  assert.ok((await h.svc.stop('ABC-1')).ok);
  assert.equal(readDay().tickets[0].step, 'stopped');
  await h.svc.edit({ remove: ['ABC-1'] });
  assert.equal(readDay().tickets.length, 0);
  assert.ok(!fs.existsSync(ticketFile('ABC-1')));
});
