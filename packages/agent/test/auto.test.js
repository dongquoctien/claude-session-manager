import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createAutoService, parseBackgrounded, folderTrusted, guardOfConf, GUARD_MATCHER } from '../src/autoService.js';
import { normalizeSettings, readDay, updateDay, ticketFile, resultsFile, autoDir, AUTO_PRESETS } from '../../core/src/index.js';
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
/** The guard file csm wrote (its name carries its hash). */
const guardFile = () => {
  const names = fs.readdirSync(autoDir()).filter((n) => /^guard-[0-9a-f]{12}\.mjs$/.test(n));
  assert.equal(names.length, 1, 'one guard file');
  return path.join(autoDir(), names[0]);
};

function harness(o = {}) {
  const settings = normalizeSettings({
    projectKeys: ['ABC'], taskCommand: '/todo {key}', comments: { fix: '/qa-verdict {key}' },
    rules: { masterBranch: 'main', developBranch: 'develop', commands: { feedback: '/pr-feedback {key}' } },
    deploys: { envs: [{ name: 'DEV', branch: 'develop', workflows: ['DEV-CD'] }, { name: 'STG', branch: 'staging', workflows: ['STG-CD'] }, { name: 'PROD', branch: 'main', workflows: ['PROD-CD'] }] },
    auto: { items: items(AUTO_PRESETS.dev), showTab: false, prepAtOnce: 1, ...(o.auto || {}) },
  });
  const calls = [];
  const liveMap = new Map();
  let n = 0;
  const run = async (bin, args, opt) => {
    calls.push({ args, cwd: opt && opt.cwd });
    if (args[0] === '--bg') {
      n++;
      const id = ID(n);
      if (o.onBg) o.onBg(args);
      if (!o.unlisted) liveMap.set(id, { status: 'busy' });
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
    sleep: async () => {},
    timer: false,
    ...(o.sheet ? { sheet: o.sheet } : {}),
    isQuiet: () => !!o.quiet,
    ...(o.clock ? { now: () => o.clock.now } : {}),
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

test('bypass on: the session starts in bypassPermissions, with the same guard', async () => {
  reset();
  const h = harness({ auto: { bypass: true } });
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  const { args } = h.calls.find((c) => c.args[0] === '--bg');
  assert.deepEqual(args.slice(3, 6), ['--permission-mode', 'bypassPermissions', '--settings']);
  const conf = JSON.parse(fs.readFileSync(args[6], 'utf8'));
  assert.ok(guardOfConf(JSON.stringify(conf), autoDir()), 'the guard is still the only thing in it');
  for (const t of ['Monitor', 'WebFetch', 'RemoteTrigger', 'Bash', 'mcp__x__y']) assert.match(t, new RegExp(conf.hooks.PreToolUse[0].matcher));
});

test('quiet mode: nothing new is sent, what waits is still told; off again it goes on', async () => {
  reset();
  const o = { quiet: false, events: [] };
  const h = harness(o);
  await h.svc.edit({ add: [{ key: 'ABC-1' }, { key: 'ABC-2' }], on: true });
  await h.svc.tick();
  const bg = () => h.calls.filter((c) => c.args[0] === '--bg').length;
  assert.equal(bg(), 1);
  o.quiet = true;
  h.liveMap.set(ID(1), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'failed', note: 'no access' });
  await h.svc.tick();
  assert.equal(bg(), 1);
  assert.ok(o.events.some((e) => e.key === 'ABC-1' && e.what === 'failed'));
  assert.equal((await h.svc.info()).quiet, true);
  o.quiet = false;
  await h.svc.tick();
  assert.equal(bg(), 2);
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
  assert.ok(!bg[0].args.includes('bypassPermissions'), 'only when the user turned it on');
  // the ticket file names the session (the guard finds it) and splits the checklist
  let doc = JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8'));
  assert.ok(doc.do.includes('qaFix') && doc.ask.includes('prOpen'));
  assert.deepEqual(doc.sessions, [ID(1)]);
  assert.deepEqual(doc.scope.branches, ['ABC-1-fix']);
  // guard files are there
  for (const f of ['guard-config.json', 'auto.json']) assert.ok(fs.existsSync(path.join(autoDir(), f)), f);
  const conf = JSON.parse(fs.readFileSync(path.join(autoDir(), 'auto.json'), 'utf8'));
  assert.equal(conf.hooks.PreToolUse[0].hooks[0].onFailure, 'block');
  assert.equal(conf.hooks.PreToolUse[0].matcher, GUARD_MATCHER);
  assert.ok(/Read\|Grep/.test(GUARD_MATCHER), 'secrets read through the Read / Grep tools are checked too');
  // its name and the loader carry the file's hash
  const gf = guardFile();
  const sum = crypto.createHash('sha256').update(fs.readFileSync(gf)).digest('hex');
  assert.ok(path.basename(gf).includes(sum.slice(0, 12)));
  assert.deepEqual(guardOfConf(fs.readFileSync(path.join(autoDir(), 'auto.json'), 'utf8'), autoDir()), { file: gf, sum });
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

test('a question asked minutes after the step began is told at once, without a second tab', async () => {
  reset();
  const events = [];
  const clock = { now: Date.now() };
  const h = harness({ events, clock });
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  const id = readDay().tickets[0].sessionId;
  await h.svc.tab('ABC-1'); // opened with the step
  const n = h.tabs.length;
  const told = () => events.filter((e) => e.what === 'waiting').length;
  const at = clock.now + 60_000;
  h.liveMap.set(id, { status: 'waiting', waitingFor: 'input needed', since: at });
  clock.now = at + 5_000;
  await h.svc.tick();
  assert.equal(told(), 0, 'somebody may be answering it');
  clock.now = at + 25_000;
  await h.svc.tick();
  await h.svc.tick();
  assert.deepEqual([told(), h.tabs.length], [1, n]);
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

test('a session claude has not listed yet: its 8-char id names it, the full id comes later', async () => {
  reset();
  let launching = null;
  const h = harness({ unlisted: true, onBg: () => { launching = JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8')).launching; } });
  await h.svc.edit({ add: [{ key: 'ABC-1' }] });
  const r = await h.svc.send('ABC-1', 'investigate');
  assert.ok(r.ok);
  assert.ok(launching && launching.cwd === cfg, 'the guard can take this ticket for the new session while it starts');
  let t = readDay().tickets[0];
  assert.equal(t.sessionId, ID(1).slice(0, 8));
  const doc = JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8'));
  assert.deepEqual(doc.sessions, [ID(1).slice(0, 8)]);
  assert.equal(doc.launching, null);
  // its state is found by the short id; the next tick learns the full one
  h.liveMap.set(ID(1), { status: 'busy' });
  assert.equal((await h.svc.info()).tickets[0].state, 'working');
  await h.svc.edit({ on: true });
  await h.svc.tick();
  t = readDay().tickets[0];
  assert.equal(t.sessionId, ID(1));
  assert.deepEqual(JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8')).sessions, [ID(1)]);
  // Stop reaches it
  await h.svc.stop('ABC-1');
  assert.ok(h.calls.some((c) => c.args[0] === 'stop' && c.args[1] === ID(1).slice(0, 8)));
});

test('a resume never starts a fresh conversation when the full id is unknown', async () => {
  reset();
  const h = harness({ unlisted: true });
  await h.svc.edit({ add: [{ key: 'ABC-1' }] });
  await h.svc.send('ABC-1', 'investigate');
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
  const r = await h.svc.send('ABC-1', 'implement');
  assert.match(r.error, /cannot be found/);
  assert.equal(h.calls.filter((c) => c.args[0] === '--bg').length, 1, 'nothing started without --resume');
});

test('stuck tickets: a turn that ends with no result, a session gone, a skill that stopped', async () => {
  reset();
  const events = [];
  const h = harness({ events });
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  const id = readDay().tickets[0].sessionId;
  // idle with no result line for long enough → its tab and one event
  h.liveMap.set(id, { status: 'idle', since: Date.now() - 5 * 60_000 });
  await h.svc.tick();
  await h.svc.tick();
  assert.equal(events.filter((e) => e.what === 'waiting').length, 1);
  assert.equal(h.tabs.length, 1);
  // the session is gone (a minute after the step was sent) → told once, Start sends the step again
  h.liveMap.delete(id);
  const { updateDay } = await import('../../core/src/index.js');
  await updateDay((d) => { d.tickets[0].sentAt = new Date(Date.now() - 2 * 60_000).toISOString(); });
  await h.svc.tick();
  await h.svc.tick();
  assert.equal(events.filter((e) => e.what === 'failed' && /ended/.test(e.text)).length, 1);
  assert.equal((await h.svc.info()).tickets[0].start, 'investigate');
  // the skill said it stopped → Start offers that phase again (not a dead end)
  h.liveMap.set(id, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'stopped' });
  const info = await h.svc.info();
  assert.equal(info.tickets[0].state, 'stopped');
  assert.equal(info.tickets[0].start, 'investigate');
});

test('review rounds: inline threads with no summary count; a round started by hand is not sent again', async () => {
  reset();
  const pr = (at, extra = {}) => ({ state: 'OPEN', toAnswer: [], unresolved: 1, discussion: [{ kind: 'thread', st: 'blk', at, by: 'lena' }], ...extra });
  const data = { tasks: { 'ABC-1': { keys: ['ABC-1', 'ABC-3'], progress: { phase: 'stg', items: [{ id: 'feedback' }] }, prs: [pr(1000)] } }, rollup: { 'ABC-3': 'ABC-1' } };
  const h = harness({ data });
  assert.ok(h.svc.roundFor({ key: 'ABC-1', sigs: [] }, data.tasks['ABC-1']).phase === 'review', 'a thread alone starts a round');
  assert.equal(h.svc.taskOf(data, 'ABC-3'), data.tasks['ABC-1'], 'a sub-task finds its parent\'s task');
  // started by hand from a parked review round: the comments there now count as handled
  await h.svc.edit({ add: [{ key: 'ABC-1' }] });
  await h.svc.send('ABC-1', 'investigate');
  await h.svc.stop('ABC-1');
  const { updateDay } = await import('../../core/src/index.js');
  await updateDay((d) => { d.tickets[0].stoppedFrom = 'review'; });
  const r = await h.svc.start('ABC-1');
  assert.ok(r.ok, JSON.stringify(r));
  const t = readDay().tickets[0];
  assert.equal(t.rounds, 1);
  assert.ok(t.sigs.some((s) => s.startsWith('review:ABC-1:1000')), 'the comment it was started for is marked');
  assert.equal(h.svc.roundFor(t, data.tasks['ABC-1']), null, 'not sent again by itself');
  // a new thread → a new signature → a new round
  data.tasks['ABC-1'].prs = [pr(2000, { unresolved: 2 })];
  assert.equal(h.svc.roundFor(t, data.tasks['ABC-1']).phase, 'review');
});

test('guard files: read-only on disk, and a changed one stops Auto', async () => {
  reset();
  const events = [];
  const h = harness({ events });
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  for (const f of [path.basename(guardFile()), 'guard-config.json', 'auto.json', path.join('tickets', 'ABC-1.json')]) {
    assert.equal(fs.statSync(path.join(autoDir(), f)).mode & 0o200, 0, `${f} is read-only`);
  }
  const conf = JSON.parse(fs.readFileSync(path.join(autoDir(), 'auto.json'), 'utf8'));
  assert.equal(conf.hooks.PreToolUse[0].hooks[0].args[0], '-e', 'through the loader');
  // csm rewrites its own files (read-only is no obstacle to csm)
  await h.svc.stop('ABC-1');
  await h.svc.send('ABC-1', 'investigate');
  // a session widens its own checklist → Auto stops everything and puts it back
  const f = ticketFile('ABC-1');
  fs.chmodSync(f, 0o644);
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  doc.do = [...doc.do, 'stgDeploy', 'prReady'];
  fs.writeFileSync(f, JSON.stringify(doc));
  await h.svc.tick();
  const t = readDay().tickets[0];
  assert.equal(t.step, 'stopped');
  assert.match(t.note, /tickets\/ABC-1\.json was changed/);
  assert.ok(events.some((e) => e.what === 'failed' && /changed/.test(e.text)));
  assert.ok(!JSON.parse(fs.readFileSync(f, 'utf8')).do.includes('stgDeploy'), 'put back');
  // an emptied guard too
  await h.svc.start('ABC-1');
  const g = guardFile();
  fs.chmodSync(g, 0o644);
  fs.writeFileSync(g, '');
  await h.svc.tick();
  assert.match(readDay().tickets[0].note, /guard-[0-9a-f]{12}\.mjs was changed/);
  assert.ok(fs.readFileSync(g, 'utf8').length > 20_000, 'restored');
  // one changed byte is enough (the hash, not the look)
  await h.svc.start('ABC-1');
  fs.chmodSync(g, 0o644);
  fs.writeFileSync(g, fs.readFileSync(g, 'utf8').replace('never push to', 'never pushes to'));
  await h.svc.tick();
  assert.match(readDay().tickets[0].note, /guard-[0-9a-f]{12}\.mjs was changed/);
  // auto.json switching the hooks off, or allowing things, is a change too
  await h.svc.start('ABC-1');
  const a = path.join(autoDir(), 'auto.json');
  const conf2 = JSON.parse(fs.readFileSync(a, 'utf8'));
  fs.chmodSync(a, 0o644);
  fs.writeFileSync(a, JSON.stringify({ ...conf2, disableAllHooks: true }));
  await h.svc.tick();
  assert.match(readDay().tickets[0].note, /auto\.json was changed/);
  assert.ok(!('disableAllHooks' in JSON.parse(fs.readFileSync(a, 'utf8'))), 'put back');
});

test('guard files of other versions: kept while a session may use them, then removed', async () => {
  reset();
  const h = harness();
  fs.mkdirSync(autoDir(), { recursive: true });
  const old = path.join(autoDir(), 'guard-0123456789ab.mjs');
  const recent = path.join(autoDir(), 'guard-ba9876543210.mjs');
  const legacy = path.join(autoDir(), 'guard.mjs');
  for (const f of [old, recent, legacy]) fs.writeFileSync(f, 'x');
  const past = new Date(Date.now() - 3 * 24 * 3600_000);
  fs.utimesSync(old, past, past);
  fs.utimesSync(legacy, past, past);
  fs.chmodSync(old, 0o444);
  await h.svc.ensureFiles(normalizeSettings({}));
  assert.ok(!fs.existsSync(old), 'an old one goes (read-only is no obstacle)');
  assert.ok(!fs.existsSync(legacy));
  assert.ok(fs.existsSync(recent), 'a recent one stays');
  const mine = fs.readdirSync(autoDir()).filter((n) => /^guard-[0-9a-f]{12}\.mjs$/.test(n) && n !== path.basename(recent));
  assert.equal(mine.length, 1, 'and this version\'s guard is written');
});

test('guardOfConf: only csm\'s own shape of settings file', () => {
  const dir = path.join(os.tmpdir(), 'x', 'csm-auto');
  const file = path.join(dir, 'guard-0123456789ab.mjs');
  const loader = (sum) => `eval(Buffer.from('${Buffer.from(`if(h!==${JSON.stringify(sum)})no()`).toString('base64')}','base64').toString())`;
  const sum = 'a'.repeat(64);
  const conf = (o = {}) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: GUARD_MATCHER, hooks: [{ type: 'command', command: 'node', args: ['-e', loader(sum), file], timeout: 15, onFailure: 'block', ...o }] }] } });
  assert.deepEqual(guardOfConf(conf(), dir), { file, sum });
  assert.equal(guardOfConf(conf({ onFailure: 'allow' }), dir), null);
  assert.equal(guardOfConf(conf({ args: ['-e', loader(sum), path.join(os.tmpdir(), 'elsewhere', 'guard-0123456789ab.mjs')] }), dir), null, 'a guard outside csm-auto');
  assert.equal(guardOfConf(conf({ args: ['-e', loader(sum), path.join(dir, 'evil.mjs')] }), dir), null);
  assert.equal(guardOfConf(JSON.stringify({ ...JSON.parse(conf()), permissions: { allow: ['Bash'] } }), dir), null);
  const two = JSON.parse(conf());
  two.hooks.PreToolUse.push(two.hooks.PreToolUse[0]);
  assert.equal(guardOfConf(JSON.stringify(two), dir), null);
  const narrow = JSON.parse(conf());
  narrow.hooks.PreToolUse[0].matcher = '^Write$';
  assert.equal(guardOfConf(JSON.stringify(narrow), dir), null, 'a matcher that leaves Bash out');
  assert.equal(guardOfConf('not json', dir), null);
});

test('only one csm on this computer moves Auto along', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  fs.mkdirSync(autoDir(), { recursive: true });
  // another live process holds the lock (this test's parent: alive, not us)
  fs.writeFileSync(path.join(autoDir(), 'agent.lock'), JSON.stringify({ pid: process.ppid, at: Date.now() }));
  await h.svc.tick();
  assert.equal(h.calls.filter((c) => c.args[0] === '--bg').length, 0);
  // a stale lock is taken over
  fs.writeFileSync(path.join(autoDir(), 'agent.lock'), JSON.stringify({ pid: process.ppid, at: Date.now() - 5 * 60_000 }));
  await h.svc.tick();
  assert.equal(h.calls.filter((c) => c.args[0] === '--bg').length, 1);
});

test('a run that ends waiting on something outside it: Paused, keeps the DEV lane, told once', async () => {
  reset();
  const events = [];
  const h = harness({ events });
  await h.svc.edit({ add: [{ key: 'ABC-1' }, { key: 'ABC-2' }], on: true });
  await h.svc.tick();
  const id1 = readDay().tickets.find((t) => t.key === 'ABC-1').sessionId;
  h.liveMap.set(id1, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
  await h.svc.tick(); // ABC-1 implements
  const id1b = readDay().tickets.find((t) => t.key === 'ABC-1').sessionId;
  h.liveMap.set(id1b, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'comment', outcome: 'waiting', note: 'held @mention until 09:00' });
  const id2 = readDay().tickets.find((t) => t.key === 'ABC-2').sessionId;
  h.liveMap.set(id2, { status: 'idle' });
  result({ key: 'ABC-2', phase: 'investigate', outcome: 'done' });
  await h.svc.tick();
  await h.svc.tick();
  const info = await h.svc.info();
  const a = info.tickets.find((t) => t.key === 'ABC-1');
  assert.equal(a.state, 'paused');
  assert.equal(a.start, 'implement', 'Start sends the step again');
  assert.equal(info.devLane, 'ABC-1', 'its DEV work is not finished: the lane stays taken');
  assert.ok(!h.calls.some((c) => c.args.at(-1) === '/todo ABC-2 --auto --phase=implement'));
  assert.equal(events.filter((e) => e.key === 'ABC-1' && /paused: held @mention/.test(e.text)).length, 1);
});

test('DEV passed, the rest waits (STG, QA): the lane is free and the ticket is watched', async () => {
  reset();
  const events = [];
  const h = harness({ events });
  await h.svc.edit({ add: [{ key: 'ABC-1' }, { key: 'ABC-2' }], on: true });
  await h.svc.tick();
  const idOf = (k) => readDay().tickets.find((t) => t.key === k).sessionId;
  h.liveMap.set(idOf('ABC-1'), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
  await h.svc.tick();
  h.liveMap.set(idOf('ABC-1'), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'verify', outcome: 'done' });
  result({ key: 'ABC-1', phase: 'implement', outcome: 'waiting', note: 'STG merge waits' });
  h.liveMap.set(idOf('ABC-2'), { status: 'idle' });
  result({ key: 'ABC-2', phase: 'investigate', outcome: 'done' });
  await h.svc.tick();
  await h.svc.tick();
  const a = (await h.svc.info()).tickets.find((t) => t.key === 'ABC-1');
  assert.equal(a.state, 'watching');
  assert.equal(a.lane, 'watch');
  assert.ok(h.calls.some((c) => c.args.at(-1) === '/todo ABC-2 --auto --phase=implement'), 'the next ticket goes on');
  assert.equal(events.filter((e) => e.key === 'ABC-1' && /passed on DEV; the rest waits: STG merge waits/.test(e.text)).length, 1);
});

test('DEV checked, then a question: sent again with the answer it waits, the lane is free', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  const ago = (m) => new Date(Date.now() - m * 60_000).toISOString();
  const file = path.join(cfg, 'csm-auto', 'day.json');
  const put = (o) => { const d = JSON.parse(fs.readFileSync(file, 'utf8')); Object.assign(d.tickets[0], { step: 'implement', addedAt: ago(60), sentAt: ago(1), ...o }); fs.writeFileSync(file, JSON.stringify(d)); };
  h.liveMap.set(readDay().tickets[0].sessionId, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'verify', outcome: 'done', at: ago(10) });
  result({ key: 'ABC-1', phase: 'implement', outcome: 'waiting', note: 'waits for the next deploy' });
  const state = async () => (await h.svc.info()).tickets[0].state;
  put({ answers: [] });
  assert.equal(await state(), 'paused', 'no answer in between: a check from an earlier send says nothing');
  put({ answers: [{ q: 'Deploy now?', a: 'Later', phase: 'implement', at: ago(5) }] });
  assert.equal(await state(), 'watching');
});

test('a turn that ended on its own background command is still working, not silent', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  const id = readDay().tickets[0].sessionId;
  h.liveMap.set(id, { status: 'idle' });
  const dir = path.join(cfg, 'projects', 'D--repo');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${id}.jsonl`);
  const line = (o) => fs.appendFileSync(f, JSON.stringify({ timestamp: new Date().toISOString(), ...o }) + '\n');
  const state = async () => { const t = (await h.svc.info()).tickets[0]; return `${t.state} ${t.background}`; };
  assert.notEqual(await state(), 'working true');
  line({ type: 'user', toolUseResult: { backgroundTaskId: 'b100' } });
  assert.equal(await state(), 'working true');
  line({ type: 'user', message: { content: '<task-notification><task-id>b100</task-id></task-notification>' } });
  assert.notEqual(await state(), 'working true', 'it was told: the next turn is its own');
  line({ type: 'user', timestamp: new Date(Date.now() - 3600e3 * 2).toISOString(), toolUseResult: { isAsync: true, agentId: 'a1' } });
  assert.notEqual(await state(), 'working true', 'from before this step');
  fs.rmSync(path.join(cfg, 'projects'), { recursive: true });
});

test('an earlier session that runs again is stopped (idle, not prompted), at most twice', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  h.liveMap.set(ID(1), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
  await h.svc.tick(); // → implement, a new session
  assert.equal(readDay().tickets[0].sessionId, ID(2));
  assert.deepEqual((await h.svc.info()).older, [ID(1)], 'the page folds it');
  const stops = () => h.calls.filter((c) => c.args[0] === 'stop' && c.args[1] === ID(1).slice(0, 8)).length;
  const n = stops();
  h.liveMap.set(ID(1), { status: 'busy' });
  await h.svc.tick();
  assert.equal(stops(), n, 'a working one is left alone');
  h.liveMap.set(ID(1), { status: 'idle', promptedAt: Date.now() + 60_000 });
  await h.svc.tick();
  assert.equal(stops(), n, 'one the user talks to is left alone');
  for (let i = 0; i < 4; i++) { h.liveMap.set(ID(1), { status: 'idle' }); await h.svc.tick(); }
  assert.equal(stops(), n + 2);
  assert.ok(h.liveMap.has(ID(2)), 'the ticket\'s own session goes on');
});

test('the DEV lane waits for a failed ticket: skip, mark done, start again', async () => {
  reset();
  const h = harness({ auto: { prepAtOnce: 2 } });
  await h.svc.edit({ add: [{ key: 'ABC-1' }, { key: 'ABC-2' }], on: true });
  await h.svc.tick();
  for (const k of ['ABC-1', 'ABC-2']) {
    h.liveMap.set(readDay().tickets.find((t) => t.key === k).sessionId, { status: 'idle' });
    result({ key: k, phase: 'investigate', outcome: 'done' });
  }
  await h.svc.tick();
  const t1 = () => readDay().tickets.find((t) => t.key === 'ABC-1');
  h.liveMap.set(t1().sessionId, { status: 'idle' });
  result({ key: 'ABC-1', phase: 'implement', outcome: 'failed', note: 'deploy failed' });
  await h.svc.tick();
  const sent2 = () => h.calls.some((c) => c.args.at(-1) === '/todo ABC-2 --auto --phase=implement');
  assert.ok(!sent2(), 'half of ABC-1 may be on DEV');
  let i = await h.svc.info();
  assert.equal(i.devLane, 'ABC-1');
  assert.ok(i.tickets[0].devStopped);
  assert.ok((await h.svc.skip('ABC-1')).ok);
  await h.svc.tick();
  assert.ok(sent2());
  assert.ok((await h.svc.markDone('ABC-1')).ok);
  i = await h.svc.info();
  assert.equal(i.tickets[0].state, 'watching');
  assert.deepEqual(i.count, { done: 1, all: 2 });
  // stopping a watched ticket ends it; it leaves the list the next day
  await h.svc.stop('ABC-1');
  assert.equal((await h.svc.info()).tickets[0].lane, 'done');
  const { normalizeDay } = await import('../../core/src/auto.js');
  assert.deepEqual(normalizeDay(readDay(), '2099-01-01').tickets.map((t) => t.key), ['ABC-2']);
  assert.ok(h.svc.history('ABC-1').some((e) => e.what === 'result' && e.outcome === 'failed'));
});

test('edit: order, a ticket QA failed starts with the QA command, again puts a stopped one back', async () => {
  reset();
  const data = { tasks: { 'ABC-3': { progress: { phase: 'stg', items: [{ id: 'qaFix', commentId: '77' }] }, prs: [] } } };
  const h = harness({ data });
  await h.svc.edit({ add: [{ key: 'ABC-1' }, { key: 'ABC-3', mode: 'approve', from: 'qa' }], order: ['ABC-3', 'ABC-1'] });
  assert.deepEqual(readDay().tickets.map((t) => t.key), ['ABC-3', 'ABC-1']);
  await h.svc.edit({ on: true });
  await h.svc.tick();
  assert.ok(h.calls.some((c) => c.args.at(-1) === '/qa-verdict ABC-3 --auto'));
  const t3 = readDay().tickets[0];
  assert.equal(t3.rounds, 1);
  assert.ok(t3.sigs.includes('qa:ABC-3:77'), 'the same comment starts no second round');
  await h.svc.stop('ABC-3');
  await h.svc.edit({ again: ['ABC-3'] });
  assert.equal(readDay().tickets[0].step, 'queued');
  assert.equal(readDay().tickets[0].next, 'qa');
});

test('start over: the session is stopped, the ticket begins again in a new conversation, in its place', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1', mode: 'approve' }, { key: 'ABC-2' }], on: true });
  await h.svc.tick();
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
  h.liveMap.set(ID(1), { status: 'idle' });
  await h.svc.edit({ on: false });
  assert.equal((await h.svc.info()).tickets[0].restart, true);
  assert.equal((await h.svc.info()).tickets[1].restart, false, 'never started: nothing to start over');
  assert.match((await h.svc.restart('ABC-2')).error, /nothing to start over/);
  assert.equal((await h.svc.restart('ABC-9')).status, 404);

  assert.deepEqual(await h.svc.restart('ABC-1'), { ok: true });
  assert.ok(h.calls.some((c) => c.args[0] === 'stop' && c.args[1] === ID(1).slice(0, 8)));
  const day = readDay();
  assert.equal(day.on, true);
  assert.deepEqual(day.tickets.map((t) => [t.key, t.mode, t.step, t.sessionId]), [['ABC-1', 'approve', 'queued', null], ['ABC-2', 'auto', 'queued', null]]);
  await h.svc.tick();
  const last = h.calls.filter((c) => c.args[0] === '--bg').at(-1).args;
  assert.equal(last.at(-1), '/todo ABC-1 --auto --phase=investigate');
  assert.ok(!last.includes('--resume'), 'a new conversation');
});

test('start over is refused when its session does not stop, or DEV has passed', async () => {
  reset();
  const h = harness();
  await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
  await h.svc.tick();
  const del = h.liveMap.delete.bind(h.liveMap);
  h.liveMap.delete = () => false;
  assert.match((await h.svc.restart('ABC-1')).error, /could not be stopped/);
  assert.equal(readDay().tickets[0].step, 'investigate', 'nothing changed');
  h.liveMap.delete = del;
  await updateDay((d) => { d.tickets[0].step = 'implement'; });
  h.liveMap.set(ID(1), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'verify', outcome: 'done' });
  assert.match((await h.svc.restart('ABC-1')).error, /past DEV/);
});

test('set aside: questions free the lane, the answer goes into the ticket file and the step goes on', async () => {
  reset();
  const events = [];
  const h = harness({ events });
  await h.svc.edit({ add: [{ key: 'ABC-1' }, { key: 'ABC-2' }], on: true });
  await h.svc.tick();
  h.liveMap.set(ID(1), { status: 'idle' });
  const questions = [{ q: 'Which scope?', item: 'scope', options: [{ label: 'Three routes', go: true }, { label: 'All' }] }, { q: 'Merge to staging now?', item: 'stgMerge', options: [{ label: 'Merge', go: true }, { label: 'Not now' }] }];
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'question', questions });
  await h.svc.tick();
  let i = await h.svc.info();
  const t = i.tickets[0];
  assert.equal(t.state, 'asks');
  assert.equal(t.lane, 'aside');
  assert.equal(t.questions.length, 2);
  assert.equal(events.filter((e) => e.what === 'asks').length, 1);
  assert.equal(h.calls.filter((c) => c.args[0] === '--bg').length, 2, 'the other ticket started meanwhile');
  assert.equal(i.tickets[1].state, 'working');
  await h.svc.tick();
  assert.equal(events.filter((e) => e.what === 'asks').length, 1, 'told once');

  // refused: an old question, a question left open, an option that is not there
  assert.equal((await h.svc.answer([{ key: 'ABC-1', at: 5, picks: [{ option: 0 }, { option: 0 }] }])).status, 409);
  assert.equal((await h.svc.answer([{ key: 'ABC-1', at: t.result.at, picks: [{ option: 0 }] }])).status, 400);
  assert.equal((await h.svc.answer([{ key: 'ABC-1', at: t.result.at, picks: [{ option: 0 }, { option: 7 }] }])).status, 400);
  assert.equal((await h.svc.answer([{ key: 'ABC-2', at: t.result.at, picks: [] }])).status, 409);
  assert.equal(readDay().tickets[0].step, 'investigate', 'nothing changed');

  const r = await h.svc.answer([{ key: 'ABC-1', at: t.result.at, picks: [{ text: 'Only two\n$(rm) routes' }, { option: 0 }] }]);
  assert.deepEqual(r, { ok: true, keys: ['ABC-1'] });
  h.liveMap.set(ID(2), { status: 'idle' });
  result({ key: 'ABC-2', phase: 'investigate', outcome: 'done' });
  await h.svc.tick();
  const sent = h.calls.filter((c) => c.args[0] === '--bg' && c.args[2].startsWith('ABC-1')).at(-1);
  assert.ok(sent.args.includes('--resume'));
  assert.equal(sent.args.at(-1), '/todo ABC-1 --auto --phase=investigate', 'the answer is never in the command');
  const doc = JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8'));
  assert.deepEqual(doc.answers.map((a) => [a.q, a.a]), [['Which scope?', 'Only two $(rm) routes'], ['Merge to staging now?', 'Merge']]);
  assert.ok(doc.do.includes('stgMerge') && doc.do.includes('stgPr'), 'a yes counts for this step');
  assert.equal(h.svc.tampered(h.settings, readDay()), null);
  // … and not for the next one
  h.liveMap.set([...h.liveMap.keys()].at(-1), { status: 'idle' });
  await h.svc.stop('ABC-2');
  result({ key: 'ABC-1', phase: 'investigate', outcome: 'done', at: new Date(Date.now() + 1000).toISOString() });
  await h.svc.tick();
  assert.equal(readDay().tickets[0].step, 'implement');
  assert.ok(JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8')).ask.includes('stgMerge'));
  assert.ok(h.svc.history('ABC-1').some((e) => e.what === 'answered'));
});

test('an answered round goes on as the same round', async () => {
  reset();
  const data = { tasks: { 'ABC-1': { key: 'ABC-1', progress: { phase: 'stg', items: [{ id: 'qaFix', commentId: '9' }] }, prs: [] } } };
  const h = harness({ data });
  await h.svc.edit({ add: [{ key: 'ABC-1', from: 'qa' }], on: true });
  await h.svc.tick();
  assert.equal(readDay().tickets[0].rounds, 1);
  h.liveMap.set(ID(1), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'qa', outcome: 'question', questions: [{ q: 'Two fixes?', options: [{ label: 'A' }] }] });
  const at = (await h.svc.info()).tickets[0].result.at;
  await h.svc.answer([{ key: 'ABC-1', at, picks: [{ option: 0 }] }]);
  await h.svc.tick();
  const t = readDay().tickets[0];
  assert.equal(t.step, 'qa');
  assert.equal(t.rounds, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(ticketFile('ABC-1'), 'utf8')).round.comments, ['9']);
});

test('the staging sheet: only when set to Do it, a failed row only after its round, each once', async () => {
  const task = { key: 'ABC-1', progress: { phase: 'stg', items: [] }, prs: [], staging: { step: { id: 'stgAdd' } } };
  const run = async (sheet) => {
    reset();
    const did = [];
    const h = harness({ data: { tasks: { 'ABC-1': task } }, sheet: async (k, s) => { did.push([k, s]); return { what: 'x' }; }, auto: { items: { ...items(AUTO_PRESETS.dev), sheet } } });
    await h.svc.edit({ add: [{ key: 'ABC-1' }], on: true });
    await h.svc.tick();
    h.liveMap.set(ID(1), { status: 'idle' });
    result({ key: 'ABC-1', phase: 'investigate', outcome: 'done' });
    await h.svc.tick();
    assert.deepEqual(did, [], 'not before DEV is done');
    h.liveMap.set(ID(2), { status: 'idle' });
    result({ key: 'ABC-1', phase: 'verify', outcome: 'done' });
    await h.svc.tick();
    await h.svc.tick();
    return { h, did };
  };
  assert.deepEqual((await run('ask')).did, []);
  const { h, did } = await run('do');
  assert.deepEqual(did, [['ABC-1', 'stgAdd']]);
  // QA failed it: nothing until the round for it is finished
  task.staging.step = { id: 'stgFailed' };
  await h.svc.tick();
  assert.equal(did.length, 1, 'the fix does not exist yet');
  task.progress.items = [{ id: 'qaFix', commentId: '5' }];
  await h.svc.tick();
  assert.equal(readDay().tickets[0].step, 'qa');
  assert.equal(did.length, 1);
  h.liveMap.set(ID(3), { status: 'idle' });
  result({ key: 'ABC-1', phase: 'qa', outcome: 'done', at: new Date(Date.now() + 1000).toISOString() });
  await h.svc.tick();
  await h.svc.tick();
  assert.deepEqual(did, [['ABC-1', 'stgAdd'], ['ABC-1', 'stgFailed']]);
});
