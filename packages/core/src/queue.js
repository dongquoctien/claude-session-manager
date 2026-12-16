import { keyFinder } from './tasks.js';
import { sessionKeys } from './plan.js';

/**
 * "From Jira": the tickets of the user's saved Jira filters (Task settings)
 * that have no conversation yet, each with a button that starts one. Pure:
 * the agent fetches the filters (jira.js searchFilter) and hands the results
 * in; nothing here reads a file or the network.
 */

const PRIORITY_RANK = { highest: 0, high: 1, medium: 2, low: 3, lowest: 4 };
const DAY = 86400_000;

/**
 * Keys that already have a conversation, with how many: the task a
 * conversation is filed under (also a guess, as the Tasks layout files it,
 * and the parent a sub-task rolls up into), and every key in the branches /
 * folders it worked on (a VOC session works on many tickets' branches and is
 * filed under none).
 * @param {import('./scanner.js').Session[]} sessions
 * @param {{ projectKeys: string[], rollup?: (key: string) => string,
 *           branchesOf?: (file: string) => string[]|null, cwdsOf?: (file: string) => string[]|null }} o
 * @returns {Map<string, number>}
 */
export function queueSessionKeys(sessions, o) {
  const finder = keyFinder(o.projectKeys);
  const out = new Map();
  for (const s of sessions) {
    for (const x of sessionKeys(s, finder, o)) out.set(x, (out.get(x) || 0) + 1);
  }
  return out;
}

/**
 * Local calendar day of `ms` as days since the epoch (so "today" is the
 * user's today, not UTC's).
 * @param {number} ms
 */
function localDay(ms) {
  const d = new Date(ms);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
}

/**
 * How a Jira due date reads: "overdue 2 days", "due today", "due tomorrow",
 * "due Fri" (this week), "due Dec 20".
 * @param {string|null} due  YYYY-MM-DD
 * @param {number} [now]
 * @returns {{ days: number, text: string, cls: 'over'|'today'|'' }|null}
 */
export function dueLabel(due, now = Date.now()) {
  if (!due || !/^\d{4}-\d{2}-\d{2}$/.test(due)) return null;
  const [y, m, d] = due.split('-').map(Number);
  const days = Math.round(Date.UTC(y, m - 1, d) / DAY) - localDay(now);
  if (days < 0) return { days, text: `overdue ${-days} day${days === -1 ? '' : 's'}`, cls: 'over' };
  if (days === 0) return { days, text: 'due today', cls: 'today' };
  if (days === 1) return { days, text: 'due tomorrow', cls: '' };
  const date = new Date(y, m - 1, d);
  if (days < 7) return { days, text: `due ${date.toLocaleDateString('en-US', { weekday: 'short' })}`, cls: '' };
  return { days, text: `due ${date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`, cls: '' };
}

/**
 * @typedef {Object} QueueItem
 * @property {string} key
 * @property {string} project
 * @property {string} summary
 * @property {string|null} status
 * @property {string|null} statusCategory
 * @property {string|null} type
 * @property {string|null} priority
 * @property {string|null} due
 * @property {{ days: number, text: string, cls: string }|null} dueLabel
 * @property {string|null} parent
 * @property {string[]} in       ids of the filters it is in (settings order)
 * @property {string} filter     the first of them: its command and run mode apply
 * @property {string} [why]      not listed: 'skipped' | 'hidden' | 'sessions' | 'doneIn' | 'started'
 * @property {number} [sessions] conversations it already has
 * @property {string} [via]      'doneIn': the title of the conversation it was done in
 * @property {number} [until]    hidden until (ms)
 */

/**
 * The queue: every ticket of the filters, once, listed or with why not.
 * @param {Object} o
 * @param {import('./settings.js').JiraFilter[]} o.filters   settings order
 * @param {Map<string, { name?: string, issues?: import('./jira.js').QueueIssue[], error?: string|null, at?: number }>} o.results
 * @param {Map<string, number>} o.sessionKeys    from {@link queueSessionKeys}
 * @param {Record<string, { id: string, title: string }>} [o.doneIn]  "Done in another conversation"
 *        (Today's plan), only marks whose conversation is in the scan: its
 *        work happened in a conversation that names it nowhere
 * @param {Record<string, { at: number }>} [o.started]  started from the queue (state)
 * @param {Record<string, number>} [o.hidden]   "hide until tomorrow" (state): key -> until
 * @param {Record<string, object>} [o.history]  state.taskHistory (removed conversations count too)
 * @param {string[]} [o.skipProjects]
 * @param {boolean} [o.hideStarted=true]
 * @param {number} [o.now]
 * @returns {{ filters: { id: string, name: string, run: string, session: string, error: string|null, at: number|null, total: number, count: number }[],
 *             items: QueueItem[], others: QueueItem[], members: Record<string, string[]> }}
 */
export function buildQueue(o) {
  const now = o.now ?? Date.now();
  const hideStarted = o.hideStarted !== false;
  const skip = new Set(o.skipProjects || []);
  /** @type {Map<string, QueueItem>} */
  const byKey = new Map();
  const members = {};
  const filters = [];
  for (const f of o.filters) {
    const r = o.results.get(f.id) || {};
    const issues = Array.isArray(r.issues) ? r.issues : [];
    // Membership for the "Jira filters" list filter: the tickets and the
    // tasks their sub-tasks roll up into.
    members[f.id] = [...new Set(issues.flatMap((i) => (i.parent ? [i.key, i.parent] : [i.key])))];
    filters.push({
      id: f.id,
      name: r.name || f.name || `Filter ${f.id}`,
      run: f.run,
      session: f.session,
      error: r.error || null,
      at: r.at || null,
      total: issues.length,
      count: 0,
    });
    for (const i of issues) {
      const e = byKey.get(i.key);
      if (e) {
        if (!e.in.includes(f.id)) e.in.push(f.id);
        continue;
      }
      byKey.set(i.key, { ...i, dueLabel: dueLabel(i.due, now), in: [f.id], filter: f.id });
    }
  }

  const items = [];
  const others = [];
  for (const it of byKey.values()) {
    const n = o.sessionKeys.get(it.key) || 0;
    const removed = Object.keys((o.history && o.history[it.key]) || {}).length;
    const until = o.hidden && o.hidden[it.key];
    if (skip.has(it.project)) others.push({ ...it, why: 'skipped' });
    else if (until && until > now) others.push({ ...it, why: 'hidden', until });
    else if (hideStarted && (n || removed)) others.push({ ...it, why: 'sessions', sessions: Math.max(n, removed) });
    else if (hideStarted && o.doneIn && o.doneIn[it.key]) others.push({ ...it, why: 'doneIn', via: o.doneIn[it.key].title });
    else if (hideStarted && o.started && o.started[it.key]) others.push({ ...it, why: 'started' });
    else items.push(it);
  }

  const order = (x) => o.filters.findIndex((f) => f.id === x.filter);
  const prio = (x) => (x.priority && x.priority.toLowerCase() in PRIORITY_RANK ? PRIORITY_RANK[x.priority.toLowerCase()] : 2);
  const due = (x) => (x.dueLabel ? x.dueLabel.days : Infinity);
  const cmp = (a, b) => due(a) - due(b) || prio(a) - prio(b) || order(a) - order(b) || a.key.localeCompare(b.key, 'en', { numeric: true });
  items.sort(cmp);
  others.sort(cmp);
  for (const f of filters) f.count = items.filter((x) => x.in.includes(f.id)).length;
  return { filters, items, others, members };
}
