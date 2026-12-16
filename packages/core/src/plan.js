import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keyFinder, keysIn, TASK_KEY_RE } from './tasks.js';

/**
 * "Today's plan": the tickets the user listed for the day (a morning post
 * saved as a file, or text pasted into the page), checked against the
 * conversations — which have none, which are open, which were worked on
 * today. The file is only ever read. Where it lives is a local setting
 * (`plan.files`), never in the code: the repo is public.
 */

/** Biggest plan file read (bytes): a day's list is a few KB. */
export const PLAN_MAX_BYTES = 256 * 1024;
/** Only these files are read (a plan is text; never a config or a key file). */
export const PLAN_EXTENSIONS = ['.md', '.txt'];

/** @param {number} n */
const pad = (n) => String(n).padStart(2, '0');

/**
 * The local calendar date of `ms` as YYYY-MM-DD (the user's today, not UTC's).
 * @param {number} [ms]
 */
export function localDate(ms = Date.now()) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * A plan file path as saved in the settings: `{date}` is today, a leading
 * `~` the home folder. Null when it is not a full path to a .md / .txt file.
 * @param {string} tpl
 * @param {string} date  YYYY-MM-DD
 * @returns {string|null}
 */
export function planFilePath(tpl, date) {
  let p = String(tpl || '').trim().replace(/^"(.*)"$/, '$1').replaceAll('{date}', date);
  if (!p) return null;
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) return null;
  // Windows: a drive or a UNC path (a bare \x would mean "the agent's drive").
  if (process.platform === 'win32' && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(p)) return null;
  if (!PLAN_EXTENSIONS.includes(path.extname(p).toLowerCase())) return null;
  return path.normalize(p);
}

/**
 * @typedef {Object} PlanSource
 * @property {'file'|'paste'} kind
 * @property {number} index     which file of the list (0-based; -1 = pasted)
 * @property {string|null} path
 * @property {number} at        file mtime / time pasted (ms)
 * @property {string} text
 */

/**
 * The first file of the list that exists today, read. Null when none does.
 * @param {string[]} files  templates from the settings
 * @param {string} date
 * @returns {{ source: PlanSource|null, files: { path: string|null, exists: boolean }[] }}
 */
export function readPlanFile(files, date) {
  const list = [];
  let source = null;
  (files || []).forEach((tpl, index) => {
    const p = planFilePath(tpl, date);
    let st = null;
    try { st = p ? fs.statSync(p) : null; } catch { st = null; }
    const exists = !!(st && st.isFile());
    list.push({ path: p, exists });
    if (source || !exists || st.size > PLAN_MAX_BYTES) return;
    try {
      source = { kind: 'file', index, path: p, at: st.mtimeMs, text: fs.readFileSync(p, 'utf8') };
    } catch { /* unreadable: try the next one */ }
  });
  return { source, files: list };
}

/**
 * @typedef {Object} PlanItem
 * @property {number} n           its number in the post (sub-tickets: their parent's)
 * @property {string} key
 * @property {string} summary     the text after the key, minus a leading (…) and the %
 * @property {number|null} pct    "…: 60%." in the post
 * @property {string} today       the text after "Today:"
 * @property {string|null} parent key of the item it is listed under (a sub-ticket)
 */

const MARKER_RE = /^\s*(?:\d{1,3}[.)/]|[-*+•])\s/;

/**
 * Read a day's list. A line that STARTS with a task key — after `1.` / `1)` /
 * `01/` or `-` / `*` / `+` — is a ticket; a bulleted one under a numbered one is
 * its sub-ticket. Keys further in a line are mentions, not tickets. The list
 * ends at the first heading line (no list marker) ending in `:` that comes
 * after a ticket, e.g. "Off my list:"; tickets after it are not counted.
 * Only the configured project keys count.
 * @param {string} text
 * @param {string[]} projectKeys
 * @returns {{ items: PlanItem[], after: { heading: string, keys: string[] }[], mentions: string[],
 *             lines: { text: string, kind: 'item'|'sub'|'after'|'other' }[] }}
 */
export function parsePlan(text, projectKeys) {
  const finder = keyFinder(projectKeys);
  const out = { items: [], after: [], mentions: [], lines: [] };
  if (!finder || typeof text !== 'string') return out;
  const prefixes = new Set(projectKeys);
  const seen = new Set();
  const mentions = new Set();
  /** @type {PlanItem|null} */
  let numberedParent = null;
  let seq = 0;
  /** @type {{ heading: string, keys: string[] }|null} */
  let after = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const m = /^\s*(?:(\d{1,3})[.)/]|[-*+•])\s+(?:\*\*)?([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,7})\b(?:\*\*)?(.*)$/.exec(line);
    const key = m ? `${m[2].toUpperCase()}-${Number(m[3])}` : null;
    const isItem = !!(m && prefixes.has(m[2].toUpperCase()) && TASK_KEY_RE.test(key));
    if (!after && !isItem && out.items.length && /:\s*$/.test(line) && !MARKER_RE.test(line)) {
      after = { heading: line.trim().replace(/:\s*$/, '').replace(/^[#*\s]+|\*+$/g, '').trim(), keys: [] };
      out.after.push(after);
      out.lines.push({ text: line.trim(), kind: 'after' });
      continue;
    }
    if (after) {
      if (isItem && !after.keys.includes(key)) after.keys.push(key);
      out.lines.push({ text: line.trim(), kind: 'after' });
      continue;
    }
    if (!isItem) {
      for (const k of keysIn([line], finder)) mentions.add(k);
      out.lines.push({ text: line.trim(), kind: 'other' });
      continue;
    }
    const numbered = m[1] !== undefined;
    const sub = !numbered && !!numberedParent;
    out.lines.push({ text: line.trim(), kind: sub ? 'sub' : 'item' });
    const rest = m[4] || '';
    for (const k of keysIn([rest], finder)) if (k !== key) mentions.add(k);
    if (seen.has(key)) continue;
    seen.add(key);
    // "<key> (meta) summary: 60%. Today: what happens today"
    const t = /\bToday\s*:\s*/i.exec(rest);
    let head = t ? rest.slice(0, t.index) : rest;
    const today = t ? rest.slice(t.index + t[0].length).trim() : '';
    head = head.replace(/^\s*[–—:-]?\s*/, '').replace(/^\([^)]*\)\s*/, '');
    let pct = null;
    const p = /[:,–—-]?\s*(\d{1,3})\s*%\s*[.;,]?\s*$/.exec(head);
    if (p) {
      pct = Math.min(100, Number(p[1]));
      head = head.slice(0, p.index);
    }
    const summary = head.replace(/[\s:–—-]+$/, '').trim();
    if (numbered) seq = Number(m[1]);
    else if (!sub) seq += 1;
    const item = { n: sub ? numberedParent.n : seq, key, summary, pct, today, parent: sub ? numberedParent.key : null };
    out.items.push(item);
    if (numbered) numberedParent = item;
  }
  const itemKeys = new Set(out.items.map((i) => i.key));
  const afterKeys = new Set(out.after.flatMap((a) => a.keys));
  out.mentions = [...mentions].filter((k) => !itemKeys.has(k) && !afterKeys.has(k));
  return out;
}

/**
 * Lines of a plan text marked the way {@link parsePlan} reads them, for the
 * settings preview: a few of each kind, in file order, cut short.
 * @param {string} text
 * @param {string[]} projectKeys
 * @param {number} [max]
 * @returns {{ text: string, kind: 'item'|'sub'|'after'|'other' }[]}
 */
export function planPreviewLines(text, projectKeys, max = 8) {
  const limit = { other: 1, item: 2, sub: 1, after: 2 };
  const used = { other: 0, item: 0, sub: 0, after: 0 };
  const out = [];
  for (const l of parsePlan(text, projectKeys).lines) {
    if (used[l.kind] >= limit[l.kind]) continue;
    used[l.kind] += 1;
    out.push({ text: l.text.length > 110 ? `${l.text.slice(0, 107)}…` : l.text, kind: l.kind });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Keys a conversation counts for: the task it is filed under (and the one it
 * rolls up into), and every key in the branches / folders it worked on.
 * @param {import('./scanner.js').Session} s
 * @param {RegExp|null} finder
 * @param {{ rollup?: (key: string) => string, branchesOf?: (file: string) => string[]|null, cwdsOf?: (file: string) => string[]|null }} o
 * @returns {Set<string>}
 */
export function sessionKeys(s, finder, o = {}) {
  const keys = new Set();
  const k = s.task && s.task.key;
  if (k) {
    keys.add(k);
    if (o.rollup) keys.add(o.rollup(k));
  }
  if (finder) {
    const texts = [s.branch, s.cwd, ...((o.branchesOf && o.branchesOf(s.file)) || []), ...((o.cwdsOf && o.cwdsOf(s.file)) || [])]
      .filter((t) => typeof t === 'string' && t);
    for (const x of keysIn(texts, finder)) keys.add(x);
  }
  return keys;
}

const LIVE_RANK = { waiting: 3, busy: 2, idle: 1 };

/** "Done in another conversation" marks kept, at most (the oldest go first). */
export const DONE_IN_MAX = 500;

/**
 * @typedef {Object} DoneInMark  a ticket's work was done in this conversation
 * @property {string} id   session id
 * @property {number} at   when it was marked (ms)
 */

/**
 * The "Done in another conversation" marks of the state: ticket key → mark.
 * Kept across days (`doneIn`): the work was done there, and From Jira must
 * not offer the ticket again tomorrow. Up to 0.9.1 they were today's only
 * (`planDay.doneIn`); those are read too, whatever their day. Pure.
 * @param {*} st  csm-state
 * @returns {Record<string, DoneInMark>}
 */
export function doneInMarks(st) {
  const out = {};
  const legacy = st && st.planDay && typeof st.planDay === 'object' ? st.planDay.doneIn : null;
  for (const src of [legacy, st && st.doneIn]) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const [key, m] of Object.entries(src)) {
      if (!m || typeof m.id !== 'string' || !Number.isFinite(m.at)) continue;
      if (!out[key] || out[key].at <= m.at) out[key] = { id: m.id, at: m.at };
    }
  }
  return out;
}

/**
 * Marks to write back: at most {@link DONE_IN_MAX}, the newest kept.
 * @param {Record<string, DoneInMark>} marks
 * @returns {Record<string, DoneInMark>}
 */
export function capDoneIn(marks) {
  const list = Object.entries(marks).sort((a, b) => b[1].at - a[1].at).slice(0, DONE_IN_MAX);
  return Object.fromEntries(list);
}

/**
 * @typedef {Object} PlanDay  what the user marked in the popup, for one day (state)
 * @property {string} date
 * @property {string[]} parked                      "Nothing for me today"
 * @property {string[]} [dismissed]                 conversations whose suggestion was closed (✕)
 */

/**
 * Each ticket of the plan with its state today:
 *  - `live`: a conversation of it is open (its most urgent status);
 *  - `today`: one was active today, none is open;
 *  - `old`: it has conversations, none active today;
 *  - `none`: no conversation at all.
 * A ticket's conversations: its own (see {@link sessionKeys}), its
 * sub-tickets' in the post, and the one marked "Done in another
 * conversation" (marked today: counts as worked today).
 * @param {Object} o
 * @param {PlanItem[]} o.items
 * @param {import('./scanner.js').Session[]} o.sessions
 * @param {string[]} o.projectKeys
 * @param {(key: string) => string} [o.rollup]
 * @param {(file: string) => string[]|null} [o.branchesOf]
 * @param {(file: string) => string[]|null} [o.cwdsOf]
 * @param {PlanDay|null} [o.day]
 * @param {Record<string, DoneInMark>} [o.doneIn]  from {@link doneInMarks}
 * @param {number} [o.now]
 */
export function planStates(o) {
  const now = o.now ?? Date.now();
  const today = localDate(now);
  const day = o.day && o.day.date === today ? o.day : { date: today, parked: [] };
  const doneIn = o.doneIn || {};
  const finder = keyFinder(o.projectKeys);
  /** @type {Map<string, import('./scanner.js').Session[]>} */
  const byKey = new Map();
  for (const s of o.sessions) {
    for (const k of sessionKeys(s, finder, o)) {
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(s);
    }
  }
  const byId = new Map(o.sessions.map((s) => [s.id, s]));
  const subsOf = new Map();
  for (const it of o.items) if (it.parent) subsOf.set(it.parent, [...(subsOf.get(it.parent) || []), it.key]);

  const items = o.items.map((it) => {
    const own = new Map();
    for (const k of [it.key, ...(subsOf.get(it.key) || [])]) for (const s of byKey.get(k) || []) own.set(`${s.id}|${s.projectSlug}`, s);
    const mark = doneIn[it.key];
    const marked = mark ? byId.get(mark.id) : null;
    if (marked) own.set(`${marked.id}|${marked.projectSlug}`, marked);
    const list = [...own.values()].sort((a, b) => b.mtime - a.mtime);
    const live = list.filter((s) => s.live).sort((a, b) => (LIVE_RANK[b.live.status] || 0) - (LIVE_RANK[a.live.status] || 0) || b.mtime - a.mtime);
    const workedToday = list.filter((s) => localDate(s.mtime) === today);
    let state = 'none';
    let last = null;
    if (live.length) { state = 'live'; last = live[0].mtime; }
    else if (workedToday.length) { state = 'today'; last = workedToday[0].mtime; }
    else if (marked && localDate(mark.at) === today) { state = 'today'; last = mark.at; }
    else if (list.length) { state = 'old'; last = list[0].mtime; }
    // Resume / Switch goes to: the open one, else the newest whose folder exists.
    const target = live[0] || list.find((s) => s.cwdExists) || null;
    return {
      ...it,
      state,
      live: live.length ? (live[0].live.status || 'idle') : null,
      last,
      count: list.length,
      via: marked ? marked.title : null,
      viaAt: marked ? mark.at : null,
      parked: day.parked.includes(it.key),
      target: target ? { id: target.id, slug: target.projectSlug, title: target.title, cwd: target.cwd, live: !!target.live } : null,
      sessions: list.map((s) => s.id),
    };
  });
  const counted = items.filter((i) => !i.parked);
  const counts = {
    all: counted.length,
    notStarted: counted.filter((i) => i.state === 'none' || i.state === 'old').length,
    noSession: counted.filter((i) => i.state === 'none').length,
    live: counted.filter((i) => i.state === 'live').length,
    today: counted.filter((i) => i.state === 'today').length,
    parked: items.length - counted.length,
  };
  return { items, counts };
}

/**
 * Conversations active today (or open now) in whose prompts the user typed
 * keys of planned tickets that are not started today: the popup's "count
 * them" suggestion and the order of the Done-in picker. Never counted on its
 * own: a key in a prompt is not proof of work (a status check names keys
 * too), so the user confirms. Parked tickets are left out; a conversation
 * whose suggestion was closed today is kept (the picker still lists it) but
 * marked `dismissed`. Left out entirely: conversations started with a
 * routine (recurring checks name many keys) and the ones the user chose
 * "Never suggest" for (`o.never`): a daily report conversation types the
 * day's keys every morning — mentions, not work.
 * @param {Object} o
 * @param {ReturnType<typeof planStates>['items']} o.items
 * @param {import('./scanner.js').Session[]} o.sessions
 * @param {(file: string) => Record<string, { n: number, at: number }>|null} o.typedOf
 * @param {PlanDay|null} [o.day]
 * @param {string[]} [o.never]  session ids never suggested
 * @param {number} [o.now]
 * @returns {PlanSuggestion[]}  most keys first, then newest
 */
export function planSuggestions(o) {
  const now = o.now ?? Date.now();
  const today = localDate(now);
  const day = o.day && o.day.date === today ? o.day : null;
  const dismissed = new Set((day && Array.isArray(day.dismissed) && day.dismissed) || []);
  const never = new Set(Array.isArray(o.never) ? o.never : []);
  const open = o.items.filter((i) => !i.parked && (i.state === 'none' || i.state === 'old')).map((i) => i.key);
  if (!open.length) return [];
  /** @type {PlanSuggestion[]} */
  const out = [];
  for (const s of o.sessions) {
    if (!(s.live || localDate(s.mtime) === today)) continue;
    if (never.has(s.id) || (s.task && s.task.routine)) continue;
    const typed = o.typedOf(s.file);
    if (!typed) continue;
    const keys = open.filter((k) => typed[k]); // in the order of the list
    if (!keys.length) continue;
    out.push({
      id: s.id,
      slug: s.projectSlug,
      title: s.title,
      cwd: s.cwd,
      branch: s.branch || null,
      task: (s.task && s.task.key) || null,
      mtime: s.mtime,
      live: !!s.live,
      keys,
      typed: Object.fromEntries(keys.map((k) => [k, typed[k]])),
      dismissed: dismissed.has(s.id),
    });
  }
  return out.sort((a, b) => b.keys.length - a.keys.length || b.mtime - a.mtime);
}

/**
 * @typedef {Object} PlanSuggestion
 * @property {string} id
 * @property {string} slug
 * @property {string} title
 * @property {string} cwd
 * @property {string|null} branch
 * @property {string|null} task     the key it is filed under
 * @property {number} mtime
 * @property {boolean} live
 * @property {string[]} keys        planned tickets not started today that the user typed there
 * @property {Record<string, { n: number, at: number }>} typed  prompts naming each, the last one's time
 * @property {boolean} dismissed    its suggestion was closed today
 */
