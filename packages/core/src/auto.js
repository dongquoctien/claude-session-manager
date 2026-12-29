/**
 * Auto: the tickets the user picks for the day run in Claude sessions of
 * their own, in the background, and ask only what the checklist leaves open.
 *
 * How a ticket runs (verified on Claude Code 2.1.358):
 *  - `claude --bg --name "<KEY> · auto" --permission-mode auto --settings
 *    <csm-auto/auto.json> "<task command> --auto --phase=investigate"` in the
 *    ticket's folder. With `auto.bypass` the mode is `bypassPermissions`:
 *    Claude Code asks nothing by itself. Either way csm's guard (autoGuard.js,
 *    a PreToolUse hook from auto.json) keeps the session to its ticket: its
 *    "deny" and "ask" both still work under bypass.
 *  - A background session is in `~/.claude/sessions` like any other
 *    (`kind: "bg"`): the live list sees it, `status` busy / idle / waiting.
 *  - It takes no new prompt while it runs, even idle ("That session is
 *    running in the background … run `claude stop` first"). The next step is
 *    `claude stop <id>` + `claude --bg --resume <id> "<command>"`, which goes
 *    on with the same conversation under a NEW id (printed as
 *    `backgrounded · <id8> · <name>`; `--session-id` is ignored there).
 *  - A hook answering "ask" stops a background session on a permission prompt
 *    (`waiting`, "permission prompt"): the user answers in an attached tab
 *    (`claude attach <id>`). That is the round card's hard lock on a push.
 *
 * The contract with the skills (files under `<config>/csm-auto/`):
 *  - `tickets/<KEY>.json` — written by csm before each step: the checklist
 *    split into `do` (no question) and `ask`, the phase, the round, the
 *    ticket's scope. The guard reads it too.
 *  - `results.jsonl` — appended by the skills: one line per phase / round
 *    (`{key, phase, outcome, at, note?, card?}`).
 *  - `day.json` — today's list (csm only).
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { configDir, projectsDir } from './paths.js';

/**
 * The checklist, in the order of the work. `on` = ticked in Recommended.
 * Labels are generic: the commands that do the work come from the settings.
 */
export const AUTO_GROUPS = [
  { id: 'understand', label: 'Understand the ticket', src: 'Task command · first step', items: [
    { id: 'skipConfirm', label: 'Skip “Is my understanding right?”', hint: 'off: you confirm how it read the ticket', on: false },
    { id: 'planComment', label: 'Comment that work started, with the plan', hint: 'one comment, no @mention', on: true },
    { id: 'toProgress', label: 'Move the ticket to In Progress', on: true },
    { id: 'schedule', label: 'Fill the schedule fields', hint: 'off: asked while it prepares', on: false },
  ] },
  { id: 'dev', label: 'Code and DEV', src: 'Task command · one ticket at a time', items: [
    { id: 'worktree', label: 'Work in a worktree', hint: 'your checkout stays as it is', on: true },
    { id: 'push', label: 'Commit and push the ticket branch', on: true },
    { id: 'devDeploy', label: 'PR to the first branch, merge, run its deploy', hint: 'one ticket at a time', on: true },
    { id: 'testData', label: 'Create test data on DEV', hint: 'off: asked when it needs some', on: false },
    { id: 'devComment', label: 'Comment the DEV result (cases, values, screenshots)', hint: 'one comment', on: true },
    { id: 'toReview', label: 'Move the ticket to In Review', on: true },
    { id: 'report', label: 'Write the local report', on: true },
  ] },
  { id: 'sheet', label: 'Staging queue', src: 'csm', items: [
    { id: 'sheet', label: 'Staging sheet: add the row, back to In Batch after a fix', hint: 'QA sees the batch', on: true },
  ] },
  { id: 'stg', label: 'Onto STG directly', src: 'Task command', items: [
    { id: 'stgPr', label: 'PR to the staging branch', on: false },
    { id: 'stgMerge', label: 'Merge into the staging branch', on: false },
    { id: 'stgDeploy', label: 'Run the STG deploy', hint: 'replaces what QA is testing now', on: false },
    { id: 'askQa', label: 'Ask QA to verify, once STG holds the build', hint: 'working hours only', on: false },
  ] },
  { id: 'qa', label: 'QA rounds', src: 'Fix command (Jira comments)', card: true, items: [
    { id: 'qaJudge', label: 'Read and judge QA’s comments and bug tickets', on: true },
    { id: 'qaFix', label: 'Fix a real bug of this ticket on this computer (no push)', hint: 'then one card', on: true },
    { id: 'qaDraft', label: 'Draft the replies', on: true },
  ] },
  { id: 'pr', label: 'PR and review', src: 'Open PR · PR feedback commands', card: true, items: [
    { id: 'prOpen', label: 'Open the PR to the release branch (draft)', hint: 'off: asked at the end', on: false },
    { id: 'prFix', label: 'Fix real defects reviewers found, on this computer (no push)', hint: 'real defects of this PR only', on: true },
    { id: 'prDraft', label: 'Draft replies to review comments', on: true },
    { id: 'prReady', label: 'At Ready: take the draft off and ask for review', hint: 'only when the ticket is ready to release', on: false },
  ] },
];

export const AUTO_ITEMS = AUTO_GROUPS.flatMap((g) => g.items.map((i) => ({ ...i, group: g.id })));
export const AUTO_IDS = AUTO_ITEMS.map((i) => i.id);

/** Careful: the code and DEV work only — every comment, status and reply asks. */
const CAREFUL = ['worktree', 'push', 'devDeploy', 'report'];
const STG = ['stgPr', 'stgMerge', 'stgDeploy', 'askQa'];

/** @type {Record<string, string[]>} preset → ticked ids */
export const AUTO_PRESETS = {
  careful: CAREFUL,
  rec: AUTO_ITEMS.filter((i) => i.on).map((i) => i.id),
  stg: [...AUTO_ITEMS.filter((i) => i.on).map((i) => i.id), ...STG],
};
export const PRESET_NAMES = { careful: 'Careful', rec: 'Recommended', stg: 'Up to STG', custom: 'Custom' };

/** @param {string[]} ids @returns {Record<string, boolean>} */
export function itemsOf(ids) {
  return Object.fromEntries(AUTO_IDS.map((id) => [id, ids.includes(id)]));
}

/** The preset a set of ticks equals, else 'custom'. */
export function presetOf(items) {
  for (const [p, ids] of Object.entries(AUTO_PRESETS)) {
    if (AUTO_IDS.every((id) => !!items[id] === ids.includes(id))) return p;
  }
  return 'custom';
}

/** Settings defaults: a new user starts Careful (widened step by step). */
export function defaultAuto() {
  return {
    items: itemsOf(AUTO_PRESETS.careful),
    watch: true,
    mentionHours: true,
    maxRounds: 3,
    showTab: true,
    waitWhileUsed: true,
    bypass: false,
    prepAtOnce: 2,
    domains: [],
  };
}

const DOMAIN_RE = /^(?=.{1,100}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

/** @param {*} raw @returns {ReturnType<typeof defaultAuto>} */
export function normalizeAuto(raw) {
  const out = defaultAuto();
  const r = raw && typeof raw === 'object' ? raw : {};
  if (typeof r.preset === 'string' && r.preset !== 'custom' && AUTO_PRESETS[r.preset] && !(r.items && typeof r.items === 'object')) {
    out.items = itemsOf(AUTO_PRESETS[r.preset]);
  }
  if (r.items && typeof r.items === 'object') for (const id of AUTO_IDS) if (typeof r.items[id] === 'boolean') out.items[id] = r.items[id];
  for (const k of ['watch', 'mentionHours', 'showTab', 'waitWhileUsed', 'bypass']) if (typeof r[k] === 'boolean') out[k] = r[k];
  const mr = Number(r.maxRounds);
  if (Number.isFinite(mr)) out.maxRounds = Math.min(9, Math.max(1, Math.round(mr)));
  const pa = Number(r.prepAtOnce);
  if (Number.isFinite(pa)) out.prepAtOnce = Math.min(4, Math.max(1, Math.round(pa)));
  const doms = Array.isArray(r.domains) ? r.domains : [];
  out.domains = [...new Set(doms.map((d) => String(d).trim().toLowerCase()).filter((d) => DOMAIN_RE.test(d)))].slice(0, 20);
  return out;
}

// ---------------------------------------------------------------- files

export function autoDir() {
  return path.join(configDir(), 'csm-auto');
}
export function ticketFile(key) {
  return path.join(autoDir(), 'tickets', `${key}.json`);
}
/** What csm did with each ticket (sent, stopped, told…): the ticket's log and the history. */
export function autoLogFile() {
  return path.join(autoDir(), 'log.jsonl');
}
export function resultsFile() {
  return path.join(autoDir(), 'results.jsonl');
}
export function dayFile() {
  return path.join(autoDir(), 'day.json');
}

const KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;
export const AUTO_MAX_TICKETS = 12;
export const AUTO_MODES = ['auto', 'approve'];
export const PHASES = ['investigate', 'implement', 'qa', 'review'];

/** Local YYYY-MM-DD. */
export function localDay(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * @typedef {Object} AutoTicket
 * @property {string} key
 * @property {'auto'|'approve'} mode
 * @property {string} addedAt
 * @property {'queued'|'investigate'|'implement'|'qa'|'review'|'stopped'} [step]  what csm last sent
 * @property {string|null} [sessionId]   the conversation's id now (changes on every resume)
 * @property {string[]} [sessions]       every id it had
 * @property {string|null} [cwd]
 * @property {string|null} [sentAt]      when the step was sent
 * @property {number} [rounds]           fix rounds done (QA + review)
 * @property {string|null} [tabAt]       when an attach tab was last opened
 * @property {string[]} [sigs]           rounds already started (a QA comment, a review's newest comment)
 * @property {string[]} [told]           events already sent for a step
 * @property {string|null} [note]
 * @property {string|null} [next]        queued: the step it starts with (null = investigate)
 * @property {string|null} [marked]      "Mark done": the `sentAt` of the step the user finished
 * @property {string|null} [skipped]     "Skip": the `sentAt` of the failed step that no longer holds the DEV lane
 */

/** @param {*} raw @returns {{ date: string, on: boolean, tickets: AutoTicket[] }} */
export function normalizeDay(raw, today = localDay()) {
  const r = raw && typeof raw === 'object' ? raw : {};
  // Yesterday's list is kept: tickets go on until they are done or removed.
  // The switch is not: Auto never starts anything on a day it was not turned on
  // (a computer started the next morning must not pick up where it left off).
  const newDay = r.date !== today;
  const out = { date: today, on: r.on === true && r.date === today, tickets: /** @type {AutoTicket[]} */ ([]) };
  for (const t of Array.isArray(r.tickets) ? r.tickets : []) {
    if (!t || !KEY_RE.test(t.key) || out.tickets.some((x) => x.key === t.key)) continue;
    // Finished on an earlier day (released, approved, taken off watching): off the list.
    if (newDay && t.step === 'stopped' && t.sessionId && !t.stoppedFrom) continue;
    // a full id, or the 8-char one claude prints before it lists the session
    const idOk = (s) => typeof s === 'string' && (/^[0-9a-f-]{36}$/i.test(s) || /^[0-9a-f]{8}$/i.test(s));
    const ids = (Array.isArray(t.sessions) ? t.sessions : []).filter(idOk).slice(-20);
    out.tickets.push({
      key: t.key,
      mode: AUTO_MODES.includes(t.mode) ? t.mode : 'auto',
      addedAt: typeof t.addedAt === 'string' ? t.addedAt : new Date().toISOString(),
      step: ['queued', 'stopped', ...PHASES].includes(t.step) ? t.step : 'queued',
      sessionId: idOk(t.sessionId) ? t.sessionId : null,
      sessions: ids,
      cwd: typeof t.cwd === 'string' ? t.cwd : null,
      sentAt: typeof t.sentAt === 'string' ? t.sentAt : null,
      rounds: Number.isInteger(t.rounds) && t.rounds >= 0 ? t.rounds : 0,
      tabAt: typeof t.tabAt === 'string' ? t.tabAt : null,
      sigs: (Array.isArray(t.sigs) ? t.sigs : []).filter((x) => typeof x === 'string' && x.length <= 120).slice(-20),
      note: typeof t.note === 'string' ? t.note.slice(0, 200) : null,
      stoppedFrom: ['investigate', 'implement', 'qa', 'review'].includes(t.stoppedFrom) ? t.stoppedFrom : null,
      next: ['implement', 'qa', 'review'].includes(t.next) ? t.next : null,
      marked: typeof t.marked === 'string' ? t.marked : null,
      skipped: typeof t.skipped === 'string' ? t.skipped : null,
      // what was already told about a step (`<what>:<sentAt>`), so it is told once
      told: (Array.isArray(t.told) ? t.told : []).filter((x) => typeof x === 'string' && x.length <= 80).slice(-10),
    });
    if (out.tickets.length >= AUTO_MAX_TICKETS) break;
  }
  return out;
}

export function readDay() {
  try { return normalizeDay(JSON.parse(fs.readFileSync(dayFile(), 'utf8'))); } catch { return normalizeDay(null); }
}

let writing = Promise.resolve();
/**
 * Change the day list (serialized, tmp + rename).
 * @param {(d: ReturnType<typeof normalizeDay>) => void} fn
 */
export function updateDay(fn) {
  const run = writing.then(async () => {
    const d = readDay();
    fn(d);
    const file = dayFile();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(normalizeDay(d), null, 2), 'utf8');
    await fsp.rename(tmp, file);
    return normalizeDay(d);
  });
  writing = run.catch(() => {});
  return run;
}

/**
 * What a ticket's session may do: the ticket file the skills and the guard read.
 * @param {{ key: string, mode: 'auto'|'approve', phase: string, round?: {n: number, from: string, comments: string[]}|null, auto: ReturnType<typeof defaultAuto>, scope: Object, sessions: string[] }} o
 */
export function ticketDoc(o) {
  const ticked = o.mode === 'auto' ? AUTO_IDS.filter((id) => o.auto.items[id]) : [];
  return {
    v: 1,
    key: o.key,
    mode: o.mode,
    do: ticked,
    ask: AUTO_IDS.filter((id) => !ticked.includes(id)),
    phase: o.phase,
    round: o.round || null,
    maxRounds: o.auto.maxRounds,
    mentionHours: o.auto.mentionHours ? { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' } : null,
    scope: o.scope,
    sessions: o.sessions.slice(-20),
    // Being started in this folder, its id not known yet: the guard takes
    // this ticket for a new session there (one at a time, < 2 min).
    launching: o.launching || null,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Write a file csm keeps READ-ONLY (the guard, its config, the ticket
 * files): a session that tries to change one with a plain write fails even
 * where the guard could not read its command. csm lifts the flag, writes
 * (tmp + rename) and sets it again.
 * @param {string} file @param {string} text
 */
export async function writeLocked(file, text) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  try { await fsp.chmod(file, 0o644); } catch { /* new */ }
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, file);
  try { await fsp.chmod(file, 0o444); } catch { /* best effort */ }
}

/** @param {string} file */
export async function removeLocked(file) {
  try { await fsp.chmod(file, 0o644); } catch { /* gone */ }
  await fsp.rm(file, { force: true });
}

/** @param {string} key @param {Object} doc */
export async function writeTicket(key, doc) {
  const text = JSON.stringify(doc, null, 2);
  await writeLocked(ticketFile(key), text);
  return text;
}

/** @param {string} key */
export async function removeTicket(key) {
  await removeLocked(ticketFile(key));
}

/**
 * The command of a step, from the settings (the page never sends text).
 * @param {Object} settings  normalized settings
 * @param {string} key
 * @param {'investigate'|'implement'|'qa'|'review'} phase
 * @returns {string|null}
 */
export function stepCommand(settings, key, phase) {
  if (!KEY_RE.test(key)) return null;
  const tpl = phase === 'qa' ? settings.comments && settings.comments.fix
    : phase === 'review' ? settings.rules && settings.rules.commands && settings.rules.commands.feedback
      : settings.taskCommand;
  if (!tpl) return null;
  const base = tpl.includes('{key}') ? tpl.replaceAll('{key}', key) : `${tpl} ${key}`;
  const extra = phase === 'investigate' || phase === 'implement' ? ` --auto --phase=${phase}` : ' --auto';
  const cmd = `${base}${extra}`;
  return /^\/[A-Za-z0-9][\w:.-]*( [\w{}:.,/#@=+-]+)*$/.test(cmd) && cmd.length <= 200 ? cmd : null;
}

/** The session name of a ticket (its `/rename`, shown in the list). */
export function autoName(key) {
  return `${key} · auto`;
}

// ---------------------------------------------------------------- results

const OUTCOMES = ['done', 'waiting', 'failed', 'stopped'];
const RESULT_PHASES = ['investigate', 'implement', 'verify', 'report', 'comment', 'qa', 'review'];

/**
 * One line of results.jsonl, checked (the skills write it).
 * @param {string} line
 */
export function parseResult(line) {
  let j;
  try { j = JSON.parse(line); } catch { return null; }
  if (!j || !KEY_RE.test(j.key) || !RESULT_PHASES.includes(j.phase) || !OUTCOMES.includes(j.outcome)) return null;
  const at = Date.parse(j.at);
  if (!Number.isFinite(at)) return null;
  const card = j.card && typeof j.card === 'object' && ['approved', 'edited', 'stopped'].includes(j.card.decision)
    ? { round: Number.isInteger(j.card.round) ? j.card.round : null, decision: j.card.decision } : null;
  return { key: j.key, phase: j.phase, outcome: j.outcome, at, note: typeof j.note === 'string' ? j.note.slice(0, 200) : null, card };
}

let resultsCache = { mtime: 0, size: 0, list: /** @type {NonNullable<ReturnType<typeof parseResult>>[]} */ ([]) };
/** The last 512 KB of results.jsonl, parsed (mtime cache). */
export function readResults(file = resultsFile()) {
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  if (st.mtimeMs === resultsCache.mtime && st.size === resultsCache.size) return resultsCache.list;
  const from = Math.max(0, st.size - 512 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(st.size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const lines = buf.toString('utf8').split(/\r?\n/);
    if (from > 0) lines.shift();
    const list = lines.map(parseResult).filter(Boolean);
    resultsCache = { mtime: st.mtimeMs, size: st.size, list: /** @type {any} */ (list) };
    return resultsCache.list;
  } finally { fs.closeSync(fd); }
}

/**
 * The newest result of a ticket after a time, optionally of some phases.
 * @param {ReturnType<typeof readResults>} list
 */
export function lastResult(list, key, sinceMs = 0, phases = null) {
  let best = null;
  for (const r of list) {
    if (r.key !== key || r.at < sinceMs || (phases && !phases.includes(r.phase))) continue;
    if (!best || r.at >= best.at) best = r;
  }
  return best;
}

const BG_TAIL = 8 * 1024 * 1024;
const BG_MAX_MS = 60 * 60_000;
/** @type {Map<string, { stamp: string, ids: Map<string, number> }>} */
const bgCache = new Map();

/**
 * The background work a transcript started and has not heard back from: id →
 * when it started. A turn that ends on one (a deploy watched, a sub-agent) is
 * not over: Claude Code wakes the session when it finishes.
 * @param {string} text  JSONL
 */
export function backgroundOf(text) {
  const open = new Map();
  for (const l of String(text).split('\n')) {
    if (l.includes('"backgroundTaskId"') || l.includes('"isAsync"')) {
      let j = null;
      try { j = JSON.parse(l); } catch { /* cut off by the tail */ }
      const r = j && j.type === 'user' ? j.toolUseResult : null;
      const id = r && typeof r === 'object' ? r.backgroundTaskId || (r.isAsync === true ? r.agentId : null) : null;
      const at = j ? Date.parse(j.timestamp) : NaN;
      if (typeof id === 'string' && Number.isFinite(at)) { open.set(id, at); continue; }
    }
    if (open.size && l.includes('<task-id>')) for (const m of l.matchAll(/<task-id>([\w-]+)<\/task-id>/g)) open.delete(m[1]);
  }
  return open;
}

/** Is a session waiting for background work of its own, started after `sinceMs` and at most an hour ago? */
export function waitsForBackground(sessionId, sinceMs, now = Date.now()) {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId || '')) return false;
  let fd = null;
  try {
    const root = projectsDir();
    const file = fs.readdirSync(root).map((d) => path.join(root, d, `${sessionId}.jsonl`)).find((f) => fs.existsSync(f));
    if (!file) return false;
    const s = fs.statSync(file);
    const stamp = `${file}|${s.size}|${s.mtimeMs}`;
    let c = bgCache.get(sessionId);
    if (!c || c.stamp !== stamp) {
      const len = Math.min(s.size, BG_TAIL);
      const buf = Buffer.alloc(len);
      fd = fs.openSync(file, 'r');
      fs.readSync(fd, buf, 0, len, s.size - len);
      c = { stamp, ids: backgroundOf(buf.toString('utf8')) };
      if (bgCache.size > 50) bgCache.clear();
      bgCache.set(sessionId, c);
    }
    return [...c.ids.values()].some((at) => at >= sinceMs && now - at < BG_MAX_MS);
  } catch { return false; } finally { if (fd != null) try { fs.closeSync(fd); } catch { /* closed */ } }
}

const LOG_DAYS = 60;
const LOG_MAX = 1024 * 1024;
const LOG_WHAT = ['added', 'removed', 'sent', 'stopped', 'waiting', 'idle', 'paused', 'failed', 'ended', 'limit', 'finished', 'marked', 'skipped', 'on', 'off'];

/** One line of log.jsonl, checked. @param {string} line */
export function parseLog(line) {
  let j;
  try { j = JSON.parse(line); } catch { return null; }
  if (!j || !(j.key === '' || KEY_RE.test(j.key)) || !LOG_WHAT.includes(j.what) || !Number.isFinite(j.at)) return null;
  return {
    at: j.at, key: j.key, what: j.what,
    phase: PHASES.includes(j.phase) ? j.phase : null,
    round: Number.isInteger(j.round) ? j.round : null,
    text: typeof j.text === 'string' ? j.text.slice(0, 200) : null,
    // 'sent': the conversation the step went on from (its transcript is all in the new one)
    ...(typeof j.from === 'string' && /^[0-9a-f-]{36}$/i.test(j.from) ? { from: j.from } : {}),
  };
}

/** Add lines to log.jsonl; past 1 MB only the last 60 days are kept. */
export async function appendLog(entries) {
  const file = autoLogFile();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.appendFile(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''), 'utf8');
  const st = await fsp.stat(file);
  if (st.size <= LOG_MAX) return;
  const text = readLog().slice(-4000).map((e) => `${JSON.stringify(e)}\n`).join('');
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, text, 'utf8');
  await fsp.rename(tmp, file);
}

/** log.jsonl of the last 60 days, oldest first. */
export function readLog(now = Date.now()) {
  let text;
  try { text = fs.readFileSync(autoLogFile(), 'utf8'); } catch { return []; }
  const from = now - LOG_DAYS * 86_400_000;
  return text.split(/\r?\n/).map(parseLog).filter((e) => e && e.at >= from);
}

/** Inside Mon–Fri 09:00–18:00, local. */
export function inMentionHours(ms = Date.now()) {
  const d = new Date(ms);
  const day = d.getDay();
  const min = d.getHours() * 60 + d.getMinutes();
  return day >= 1 && day <= 5 && min >= 9 * 60 && min < 18 * 60;
}
