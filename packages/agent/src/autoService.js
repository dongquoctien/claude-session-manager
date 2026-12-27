/**
 * Auto (core/auto.js): today's tickets, each in a background Claude session
 * of its own, moved along two lanes.
 *  - Preparing lane: up to `prepAtOnce` tickets investigate at once (Phase
 *    0–1: read, plan, the starting comment). Then the session ends its turn.
 *  - DEV lane: ONE ticket at a time codes, pushes, deploys DEV and reports —
 *    the team shares one first branch and one DEV environment.
 *  - Watching: a ticket whose DEV result is in gets a QA round when QA fails
 *    it (Jira comments) and a review round when its PR has comments to answer
 *    (GitHub), at most `maxRounds`, each ending on ONE approval card in the
 *    session; it stops at Approved + nothing to answer, or when the task is done.
 * Rounds run in the DEV lane too (a fix is pushed and deployed).
 *
 * csm never types into a session: a step is `claude stop` + `claude --bg
 * --resume <id> "<command>"` (a background session takes no prompt while it
 * runs), only when the session is idle and the user has not prompted it in
 * the last 10 minutes ("Wait while you use the conversation").
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  readDay, updateDay, ticketDoc, writeTicket, removeTicket, stepCommand, autoName, autoDir, readResults, lastResult,
  AUTO_MAX_TICKETS, AUTO_MODES, AUTO_MIN_VERSION, claudeStatus, liveSessionMap, launchEnv, findWindowsTerminal, wtEscape,
} from '@csm/core';

const GUARD_SRC = fileURLToPath(new URL('../../core/src/autoGuard.js', import.meta.url));
export const AUTO_WINDOW = 'csm-auto';
const USED_MS = 10 * 60_000;
const TAB_AGAIN_MS = 15 * 60_000;
const TICK_MS = 15_000;

/** `backgrounded · 41fafa63 · <name>` → '41fafa63'. */
export function parseBackgrounded(out) {
  const m = /backgrounded\s*·\s*([0-9a-f]{8})\b/i.exec(String(out || ''));
  return m ? m[1].toLowerCase() : null;
}

/** Is the folder (or one above it) trusted by Claude Code? Reads only `hasTrustDialogAccepted`. */
export function folderTrusted(folder, file = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json')) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const want = norm(folder);
  for (const [k, v] of Object.entries((j && j.projects) || {})) {
    if (!v || v.hasTrustDialogAccepted !== true) continue;
    const n = norm(k);
    if (want === n || want.startsWith(`${n}/`)) return true;
  }
  return false;
}

/** Run the claude CLI with an argv (never a shell). */
function runClaude(bin, args, o = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(bin, args, { cwd: o.cwd, env: launchEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return resolve({ code: -1, stdout: '', stderr: String(e.message || e) }); }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, o.timeoutMs || 60_000);
    child.stdout.on('data', (d) => { if (out.length < 100_000) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 20_000) err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: String(e.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }); });
  });
}

/** A tab of the csm-auto window attached to a background session. */
function openAttachTab({ bin, cwd, id8, title }) {
  const wt = findWindowsTerminal();
  if (!wt) return { ok: false, error: 'Opening the session needs Windows Terminal.' };
  const args = ['-w', AUTO_WINDOW, 'new-tab', '--title', title, '-d', cwd, '--', bin, 'attach', id8].map(wtEscape);
  const child = spawn(wt, args, { detached: true, stdio: 'ignore', windowsHide: false, env: launchEnv() });
  child.unref();
  return { ok: true };
}

/** `node` for the hook: on PATH, else this process when it IS node. */
function nodeForHook() {
  try {
    const r = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const p = r.status === 0 ? String(r.stdout).split(/\r?\n/)[0].trim() : '';
    if (p) return p;
  } catch { /* fall through */ }
  return process.versions.electron ? null : process.execPath;
}

/**
 * @param {Object} deps
 * @param {() => any} deps.readSettings
 * @param {() => Promise<any[]>} deps.getSessions
 * @param {{ startFolder: Function, issueOf: Function, prsOfKey: Function }} deps.taskService
 * @param {() => Promise<any>} [deps.taskData]   full /api/tasks data (progress attached)
 * @param {{ add: (e: any[]) => number }} [deps.activity]
 * @param {Function} [deps.run]       claude CLI runner (tests)
 * @param {Function} [deps.openTab]   attach tab opener (tests)
 * @param {Function} [deps.status]    claudeStatus (tests)
 * @param {Function} [deps.live]      live session map (tests)
 * @param {Function} [deps.trusted]   folderTrusted (tests)
 * @param {() => number} [deps.now]
 * @param {boolean} [deps.timer=true]
 */
export function createAutoService(deps) {
  const now = deps.now || Date.now;
  const run = deps.run || runClaude;
  const openTab = deps.openTab || openAttachTab;
  const status = deps.status || (() => claudeStatus());
  const live = deps.live || (() => liveSessionMap());
  const trusted = deps.trusted || folderTrusted;
  /** Keys with a step being sent (no second one meanwhile). */
  const busy = new Set();
  let timer = null;
  let lastError = null;
  let ticking = false;

  // -------------------------------------------------------------- files

  /** guard.mjs, guard-config.json and auto.json, from the settings. */
  async function ensureFiles(settings) {
    const dir = autoDir();
    await fsp.mkdir(path.join(dir, 'tickets'), { recursive: true });
    const guard = path.join(dir, 'guard.mjs');
    const src = fs.readFileSync(GUARD_SRC, 'utf8');
    let have = '';
    try { have = fs.readFileSync(guard, 'utf8'); } catch { /* new */ }
    if (have !== src) await fsp.writeFile(guard, src, 'utf8');
    const envs = (settings.deploys && settings.deploys.envs) || [];
    const rel = settings.rules.masterBranch;
    const first = settings.rules.developBranch;
    const stgEnv = envs.find((e) => e.branch !== rel && e.branch !== first) || null;
    const host = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return null; } };
    const domains = [...new Set([
      host(settings.jiraSite),
      'github.com', 'githubusercontent.com',
      host(settings.staging && settings.staging.workbook),
      ...(settings.auto.domains || []),
    ].filter(Boolean))];
    const cfg = {
      release: rel,
      first,
      stgBranch: stgEnv ? stgEnv.branch : null,
      workflows: {
        dev: (envs.find((e) => e.branch === first) || { workflows: [] }).workflows,
        stg: stgEnv ? stgEnv.workflows : [],
        release: (envs.find((e) => e.branch === rel) || { workflows: [] }).workflows,
      },
      releaseEnv: (envs.find((e) => e.branch === rel) || { name: null }).name,
      domains,
    };
    await fsp.writeFile(path.join(dir, 'guard-config.json'), JSON.stringify(cfg, null, 2), 'utf8');
    const node = nodeForHook();
    if (!node) throw Object.assign(new Error('Auto needs Node.js on this computer for its guard (node was not found on PATH).'), { code: 'NO_NODE' });
    const hook = { type: 'command', command: node, args: [guard], timeout: 10, onFailure: 'block' };
    const conf = { hooks: { PreToolUse: [{ matcher: '^(Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit)$|^mcp__', hooks: [hook] }] } };
    const file = path.join(dir, 'auto.json');
    await fsp.writeFile(file, JSON.stringify(conf, null, 2), 'utf8');
    return { file, cfg };
  }

  /** The ticket's scope for the guard and the skills. */
  function scopeOf(key) {
    const prs = (deps.taskService.prsOfKey ? deps.taskService.prsOfKey(key) : []) || [];
    const branches = [...new Set(prs.map((p) => p.head).filter((b) => typeof b === 'string' && b))].slice(0, 10);
    const repos = [...new Set(prs.map((p) => p.repo).filter(Boolean))].slice(0, 10);
    return { issue: key, related: [], branches, repos };
  }

  async function writeDoc(t, settings, phase, round) {
    await writeTicket(t.key, ticketDoc({ key: t.key, mode: t.mode, phase, round: round || null, auto: settings.auto, scope: scopeOf(t.key), sessions: t.sessions || [] }));
  }

  // -------------------------------------------------------------- state

  /**
   * What a ticket is doing now, from what csm sent, the session's registry
   * entry and the skills' result lines.
   */
  function stateOf(t, liveMap, results) {
    const l = t.sessionId ? liveMap.get(t.sessionId) : null;
    const since = t.sentAt ? Date.parse(t.sentAt) - 5000 : 0;
    const phases = t.step === 'implement' ? ['implement', 'verify', 'report', 'comment'] : t.step === 'investigate' ? ['investigate'] : [t.step];
    const res = lastResult(results, t.key, since, phases);
    const base = { live: l ? { status: l.status || null, waitingFor: l.waitingFor || null, promptedAt: l.promptedAt || null } : null, result: res };
    if (t.step === 'queued') return { ...base, state: 'queued' };
    if (t.step === 'stopped') return { ...base, state: 'stopped' };
    if (l && l.status === 'waiting') return { ...base, state: 'waiting' };
    if (l && l.status === 'busy') return { ...base, state: 'working' };
    if (res && res.outcome === 'failed') return { ...base, state: 'failed' };
    if (res && res.outcome === 'stopped') return { ...base, state: 'stopped' };
    // The turn is over (not busy, not waiting) and the last line says done.
    if (res && res.outcome === 'done') {
      if (t.step === 'investigate') return { ...base, state: 'planned' };
      if (res.card && res.card.decision === 'stopped') return { ...base, state: 'stopped' };
      return { ...base, state: 'watching' };
    }
    // No result yet: still starting, or the turn ended on a question typed as text.
    if (!l && t.sentAt && now() - Date.parse(t.sentAt) < 60_000) return { ...base, state: 'working' };
    return { ...base, state: l ? 'idle' : 'ended' };
  }

  const inDevLane = (t, st) => ['implement', 'qa', 'review'].includes(t.step) && ['working', 'waiting', 'idle'].includes(st.state);

  /** Everything the page shows. */
  async function info() {
    const settings = deps.readSettings();
    const day = readDay();
    const liveMap = live();
    const results = readResults();
    const cs = await status();
    const tickets = day.tickets.map((t) => {
      const st = stateOf(t, liveMap, results);
      const issue = deps.taskService.issueOf ? deps.taskService.issueOf(t.key) : null;
      return {
        key: t.key, mode: t.mode, step: t.step, state: st.state, live: st.live,
        result: st.result ? { phase: st.result.phase, outcome: st.result.outcome, at: st.result.at, note: st.result.note } : null,
        summary: issue ? issue.summary : null, status: issue ? issue.status : null,
        sessionId: t.sessionId, rounds: t.rounds, note: t.note, sentAt: t.sentAt,
        start: startPhase(t, st.state),
      };
    });
    const devLane = tickets.find((x) => inDevLane(x, x)) || null;
    return {
      on: day.on,
      tickets,
      devLane: devLane ? devLane.key : null,
      claude: { state: cs.state, version: cs.version, auto: cs.features.auto, shim: cs.shim },
      ready: !!settings.taskCommand,
      error: lastError,
      max: AUTO_MAX_TICKETS,
    };
  }

  // -------------------------------------------------------------- actions

  async function needClaude() {
    const cs = await status();
    if (!cs.bin || cs.state === 'none') return { error: 'Claude Code is not installed on this computer.', needClaude: true };
    if (cs.state === 'signedout') return { error: 'Claude Code is not signed in (claude auth login).', needClaude: true };
    if (cs.shim) return { error: 'Auto needs the native Claude Code install (not the npm shim).', needClaude: true };
    if (!cs.features.auto) return { error: `Auto needs Claude Code ${AUTO_MIN_VERSION} or newer (claude update).`, needClaude: true };
    return { bin: cs.bin };
  }

  /** Add tickets / change their mode / take them off. Keys are checked by the caller. */
  async function edit({ add = [], remove = [], mode = null, on = null }) {
    for (const key of remove) {
      const t = readDay().tickets.find((x) => x.key === key);
      if (t && t.sessionId && live().get(t.sessionId)) await stopSession(t).catch(() => {});
      await removeTicket(key).catch(() => {});
    }
    const d = await updateDay((d) => {
      d.tickets = d.tickets.filter((t) => !remove.includes(t.key));
      for (const a of add) {
        if (d.tickets.length >= AUTO_MAX_TICKETS || d.tickets.some((t) => t.key === a.key)) continue;
        d.tickets.push({ key: a.key, mode: AUTO_MODES.includes(a.mode) ? a.mode : 'auto', addedAt: new Date(now()).toISOString(), step: 'queued', sessions: [], sessionId: null, cwd: null, sentAt: null, rounds: 0, tabAt: null, note: null });
      }
      if (mode && AUTO_MODES.includes(mode.mode)) {
        const t = d.tickets.find((x) => x.key === mode.key);
        if (t) t.mode = mode.mode;
      }
      if (typeof on === 'boolean') d.on = on;
    });
    if (d.on) arm();
    return d;
  }

  async function stopSession(t) {
    const cs = await status();
    if (!cs.bin || !t.sessionId) return;
    await run(cs.bin, ['stop', t.sessionId.slice(0, 8)], { timeoutMs: 30_000 });
  }

  /** Learn the full id of a session just backgrounded. */
  async function fullId(bin, id8) {
    for (let i = 0; i < 10; i++) {
      for (const [id] of live()) if (id.startsWith(id8)) return id;
      const r = await run(bin, ['agents', '--json'], { timeoutMs: 20_000 });
      try {
        const hit = JSON.parse(r.stdout).find((a) => typeof a.sessionId === 'string' && a.sessionId.startsWith(id8));
        if (hit) return hit.sessionId;
      } catch { /* try again */ }
      await new Promise((res) => setTimeout(res, 500));
    }
    return null;
  }

  /**
   * Send a ticket its next step (or start it).
   * @param {string} key
   * @param {'investigate'|'implement'|'qa'|'review'} phase
   * @param {{ round?: any, by?: 'user'|'csm' }} [o]
   */
  async function send(key, phase, o = {}) {
    if (busy.has(key)) return { error: `${key}: a step is already being sent.` };
    busy.add(key);
    try {
      const settings = deps.readSettings();
      const day = readDay();
      const t = day.tickets.find((x) => x.key === key);
      if (!t) return { error: `${key} is not in today's Auto list.` };
      const need = await needClaude();
      if (need.error) return need;
      const command = stepCommand(settings, key, phase);
      if (!command) return { error: phase === 'qa' ? 'Set the Fix command in Task settings › Notify › Jira comments first.' : phase === 'review' ? 'Set the PR feedback command in Task settings › Next step first.' : 'Set the task command in Task settings › Tasks first.' };
      const l = t.sessionId ? live().get(t.sessionId) : null;
      if (l && l.status === 'busy') return { error: `${key} is working — the next step goes in when it is idle.` };
      if (l && l.status === 'waiting') return { error: `${key} waits for you in its tab.` };
      let cwd = t.cwd;
      if (!cwd) {
        const all = await deps.getSessions();
        cwd = deps.taskService.startFolder(settings, null, all);
      }
      if (!cwd) return { error: 'No folder to start it in yet: start one task from csm first (New session).', needFolder: true };
      if (trusted(cwd) === false) return { error: `Claude Code has not been trusted in ${cwd} yet: open Claude there once and answer its question.`, needTrust: cwd };
      const { file } = await ensureFiles(settings);
      await writeDoc(t, settings, phase, o.round);
      if (l) await stopSession(t);
      const args = ['--bg', '--name', autoName(key), '--permission-mode', 'auto', '--settings', file,
        ...(t.sessionId ? ['--resume', t.sessionId] : []), command];
      const r = await run(need.bin, args, { cwd, timeoutMs: 90_000 });
      const id8 = parseBackgrounded(`${r.stdout}\n${r.stderr}`);
      if (!id8) {
        const msg = (r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-1)[0] || 'claude did not start';
        lastError = { key, at: now(), text: msg.slice(0, 200) };
        return { error: `${key}: ${msg.slice(0, 200)}` };
      }
      const id = (await fullId(need.bin, id8)) || null;
      const sessions = [...(t.sessions || []), ...(id ? [id] : [])];
      const sentAt = new Date(now()).toISOString();
      await updateDay((d) => {
        const x = d.tickets.find((y) => y.key === key);
        if (!x) return;
        Object.assign(x, { step: phase, sessionId: id, sessions, cwd, sentAt, note: null });
        if (o.round) {
          x.rounds = (x.rounds || 0) + 1;
          if (o.round.sig) x.sigs = [...(x.sigs || []), o.round.sig].slice(-20);
        }
      });
      // The guard finds the session by id: the ticket file names it now.
      await writeDoc({ ...t, sessions }, settings, phase, o.round);
      lastError = null;
      if (settings.auto.showTab && id) await tab(key, { quiet: true });
      return { ok: true, key, phase, sessionId: id, command };
    } finally {
      busy.delete(key);
    }
  }

  async function stop(key) {
    const t = readDay().tickets.find((x) => x.key === key);
    if (!t) return { error: `${key} is not in today's Auto list.` };
    await stopSession(t).catch(() => {});
    await updateDay((d) => {
      const x = d.tickets.find((y) => y.key === key);
      if (x) { if (x.step !== 'stopped' && x.step !== 'queued') x.stoppedFrom = x.step; x.step = 'stopped'; x.note = 'stopped by you'; }
    });
    return { ok: true };
  }

  /** Open (or bring back) the ticket's tab. */
  async function tab(key, o = {}) {
    const t = readDay().tickets.find((x) => x.key === key);
    if (!t || !t.sessionId || !t.cwd) return { error: `${key} has no session yet.` };
    const cs = await status();
    if (!cs.bin) return { error: 'Claude Code is not installed on this computer.' };
    const r = openTab({ bin: cs.bin, cwd: t.cwd, id8: t.sessionId.slice(0, 8), title: `${key} · auto` });
    if (r.ok) await updateDay((d) => { const x = d.tickets.find((y) => y.key === key); if (x) x.tabAt = new Date(now()).toISOString(); });
    return r;
  }

  // -------------------------------------------------------------- the loop

  /** Activity events (bell + Windows toasts): kind `auto`. */
  /** A step that could not be sent: the ticket stops, saying why; Start sends it again. */
  async function park(key, phase, why) {
    await updateDay((d) => {
      const x = d.tickets.find((y) => y.key === key);
      if (x) { x.step = 'stopped'; x.stoppedFrom = phase; x.note = String(why).slice(0, 200); }
    });
  }

  /** What Start sends a ticket now: null = nothing (it is working, waiting or watching). */
  function startPhase(t, state) {
    if (t.step === 'queued') return 'investigate';
    if (state === 'planned') return 'implement';
    // Stopped with a session and no phase to go back to = watching ended (done).
    if (t.step === 'stopped') return t.stoppedFrom || (t.sessionId ? null : 'investigate');
    if (state === 'failed' || state === 'ended') return ['investigate', 'implement', 'qa', 'review'].includes(t.step) ? t.step : null;
    return null;
  }

  function tell(key, what, text) {
    if (!deps.activity) return;
    const at = now();
    const issue = deps.taskService.issueOf ? deps.taskService.issueOf(key) : null;
    // mine + auto: the bell's own tab, never "PRs I reviewed".
    deps.activity.add([{ id: `auto:${key}:${what}:${Math.floor(at / 60_000)}`, kind: 'auto', key, what, text, at, title: (issue && issue.summary) || '', mine: true, auto: true }]);
  }

  /**
   * One pass: start what the lanes have room for, send the next steps,
   * open a tab when a ticket waits, start rounds while watching.
   */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const day = readDay();
      if (!day.on || !day.tickets.length) return;
      const settings = deps.readSettings();
      const cs = await status();
      if (!cs.features.auto) return;
      const liveMap = live();
      const results = readResults();
      const list = day.tickets.map((t) => ({ t, st: stateOf(t, liveMap, results) }));
      const used = (st) => settings.auto.waitWhileUsed && st.live && st.live.promptedAt && now() - Number(st.live.promptedAt) < USED_MS;

      // A ticket waits for the user: show its tab (once per quarter hour) and tell.
      for (const { t, st } of list) {
        if (st.state !== 'waiting') continue;
        const last = t.tabAt ? Date.parse(t.tabAt) : 0;
        if (now() - last > TAB_AGAIN_MS) {
          await tab(t.key, { quiet: true });
          tell(t.key, 'waiting', `${t.key} waits for you${st.live && st.live.waitingFor ? ` (${st.live.waitingFor})` : ''}`);
        }
      }

      // DEV lane: one at a time.
      const devBusy = list.some(({ t, st }) => inDevLane(t, st));
      if (!devBusy) {
        const next = list.find(({ st }) => st.state === 'planned' && !used(st));
        if (next) {
          const r = await send(next.t.key, 'implement', { by: 'csm' });
          if (r.error) {
            await park(next.t.key, 'implement', r.error);
            tell(next.t.key, 'failed', `${next.t.key}: the DEV step could not start: ${r.error}`);
          }
        } else if (settings.auto.watch) {
          const data = deps.taskData ? await deps.taskData().catch(() => null) : null;
          for (const { t, st } of list) {
            if (st.state !== 'watching' || used(st) || !data) continue;
            const task = data.tasks && data.tasks[t.key];
            const r = roundFor(t, task);
            if (!r) continue;
            if (r.finished) {
              await updateDay((d) => { const x = d.tickets.find((y) => y.key === t.key); if (x) { x.step = 'stopped'; x.stoppedFrom = null; x.note = r.finished; } });
              tell(t.key, 'done', `${t.key}: ${r.finished} — Auto stopped watching`);
              continue;
            }
            if ((t.rounds || 0) >= settings.auto.maxRounds) {
              if (t.note !== 'loop limit') {
                await updateDay((d) => { const x = d.tickets.find((y) => y.key === t.key); if (x) x.note = 'loop limit'; });
                tell(t.key, 'limit', `${t.key}: ${settings.auto.maxRounds} fix rounds done — over to you`);
              }
              continue;
            }
            const out = await send(t.key, r.phase, { round: { n: (t.rounds || 0) + 1, from: r.phase, comments: r.comments, sig: r.sig }, by: 'csm' });
            if (out.error) {
              await park(t.key, r.phase, out.error);
              tell(t.key, 'failed', `${t.key}: the ${r.phase === 'qa' ? 'QA' : 'review'} round could not start: ${out.error}`);
            }
            if (out.ok) tell(t.key, 'round', `${t.key}: ${r.phase === 'qa' ? 'QA failed it' : 'review comments'} — round ${(t.rounds || 0) + 1} started, its card will ask you`);
            break; // one round at a time (DEV lane)
          }
        }
      }

      // Preparing lane.
      const preparing = list.filter(({ t, st }) => t.step === 'investigate' && ['working', 'waiting', 'idle'].includes(st.state)).length;
      let room = Math.max(0, settings.auto.prepAtOnce - preparing);
      for (const { t } of list) {
        if (room <= 0) break;
        if (t.step !== 'queued') continue;
        const r = await send(t.key, 'investigate', { by: 'csm' });
        if (r.error) {
          // Parked (Start tries again): trying every 15s would repeat the same error.
          await park(t.key, 'investigate', r.error);
          tell(t.key, 'failed', `${t.key} could not start: ${r.error}`);
          if (r.needClaude || r.needFolder) break;
        }
        room--;
      }
    } catch (e) {
      lastError = { key: null, at: now(), text: String((e && e.message) || e).slice(0, 200) };
    } finally {
      ticking = false;
    }
  }

  /**
   * The round a watched ticket needs now, or that watching is over.
   * @returns {{ phase: 'qa'|'review', comments: string[], sig: string }|{ finished: string }|null}
   */
  function roundFor(t, task) {
    if (!task) return null;
    const p = task.progress || {};
    if (task.finished || p.phase === 'done') return { finished: 'the task is done' };
    if (p.phase === 'prod') return { finished: 'merged into the release branch' };
    const items = p.items || [];
    if (items.some((i) => i.id === 'approved') && !items.some((i) => i.id === 'feedback' || i.id === 'qaFix')) return { finished: 'approved, nothing to answer' };
    const qa = items.find((i) => i.id === 'qaFix' && i.commentId);
    if (qa) {
      const sig = `qa:${t.key}:${qa.commentId}`;
      if (!(t.sigs || []).includes(sig)) return { phase: 'qa', comments: [String(qa.commentId)], sig };
    }
    if (items.some((i) => i.id === 'feedback')) {
      const open = (task.prs || []).filter((x) => x.state === 'OPEN');
      const lastAt = Math.max(0, ...open.flatMap((x) => (x.toAnswer || []).map((c) => c.at || 0)));
      const sig = `review:${t.key}:${lastAt}`;
      if (lastAt && !(t.sigs || []).includes(sig)) return { phase: 'review', comments: [], sig };
    }
    return null;
  }

  function arm() {
    if (timer || deps.timer === false) return;
    timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
    if (timer.unref) timer.unref();
  }
  if (readDay().on) arm();

  return {
    info, edit, send, stop, tab, tick, ensureFiles, stateOf, roundFor,
    close() { if (timer) clearInterval(timer); timer = null; },
  };
}

