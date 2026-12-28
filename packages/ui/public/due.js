/**
 * Due dates in the list: a task's Jira due date on its card (Task settings ›
 * Cards › Due date) and the Due filter (Filters › Due). The agent sends each
 * task's `due` = `{ date: 'YYYY-MM-DD', key }` (the task's own, else the
 * earliest of its unfinished sub-tasks'); everything here is counted against
 * the page's clock, so "due today" turns into "overdue 1 day" at midnight
 * without asking the agent.
 *
 * Overdue counts until the task is finished (Task settings › finished
 * statuses), whatever phase it is in: the user's choice. A finished task gets
 * no chip and is in no bucket of the filter.
 *
 * Pure (no DOM): tested from desktop/test/due.test.js.
 */

const DAY = 86_400_000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** The local calendar day of a time, as a day number. */
const localDay = (ms) => {
  const d = new Date(ms);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
};

/**
 * Days from today (local) to a YYYY-MM-DD date: 0 today, 1 tomorrow, -2 two
 * days ago. Null for anything else.
 * @param {unknown} iso @param {number} [now]
 */
export function daysUntil(iso, now = Date.now()) {
  if (typeof iso !== 'string' || !ISO.test(iso)) return null;
  const [y, m, d] = iso.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return Math.round(Date.UTC(y, m - 1, d) / DAY) - localDay(now);
}

/**
 * The chip of a due date, worded like the "From Jira" rows: "overdue 3
 * days" (red), "due today" (amber), "due tomorrow", "due Wed" (this week),
 * "due Jan 5", "due Jan 5, 2028" (another year, more than ~5 months away).
 * @param {unknown} iso @param {number} [now]
 * @returns {{ days: number, text: string, cls: ''|'over'|'today', long: string }|null}
 */
export function dueChip(iso, now = Date.now()) {
  const days = daysUntil(iso, now);
  if (days === null) return null;
  const [y, m, d] = /** @type {string} */ (iso).split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const long = date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const ago = days < 0 ? ` (${-days} day${days === -1 ? '' : 's'} ago)` : days === 0 ? ' (today)' : days === 1 ? ' (tomorrow)' : ` (in ${days} days)`;
  const out = (text, cls) => ({ days, text, cls, long: `${long}${ago}` });
  if (days < 0) return out(`overdue ${-days} day${days === -1 ? '' : 's'}`, 'over');
  if (days === 0) return out('due today', 'today');
  if (days === 1) return out('due tomorrow', '');
  if (days < 7) return out(`due ${date.toLocaleDateString('en-US', { weekday: 'short' })}`, '');
  const far = y !== new Date(now).getFullYear() && days > 150;
  return out(`due ${date.toLocaleDateString('en-US', far ? { month: 'short', day: 'numeric', year: 'numeric' } : { month: 'short', day: 'numeric' })}`, '');
}

/** The Due filter's values, in the order they are offered. */
export const DUE_BUCKETS = [
  { value: 'over', label: 'Overdue' },
  { value: 'today', label: 'Due today' },
  { value: 'week', label: 'Next 7 days' },
  { value: 'later', label: 'Later' },
  { value: 'none', label: 'No due date' },
];
const LABEL = Object.fromEntries(DUE_BUCKETS.map((b) => [b.value, b.label]));

/**
 * The Due filter bucket of a task: null when there is no task or it is
 * finished (no due date matters then), 'none' when it has no due date.
 * @param {{ finished?: boolean, due?: { date: string }|null }|null|undefined} t
 * @param {number} [now]
 * @returns {'over'|'today'|'week'|'later'|'none'|null}
 */
export function dueBucket(t, now = Date.now()) {
  if (!t || t.finished) return null;
  const days = t.due ? daysUntil(t.due.date, now) : null;
  if (days === null) return 'none';
  if (days < 0) return 'over';
  if (days === 0) return 'today';
  return days <= 7 ? 'week' : 'later';
}

/** Does a task pass the Due filter value ('' = any)? */
export function matchesDue(t, v, now = Date.now()) {
  if (!v) return true;
  return dueBucket(t, now) === v;
}

/**
 * The Due filter's options for these conversations, each with how many of
 * them are in it (like the Jira status filter: conversations, not tasks).
 * Every bucket is offered, an empty one too: "Overdue (0)" is worth seeing.
 * @param {object[]} sessions
 * @param {(s: any) => any} taskOf  a conversation → its task info, or null
 * @param {number} [now]
 */
export function dueOptions(sessions, taskOf, now = Date.now()) {
  const n = Object.fromEntries(DUE_BUCKETS.map((b) => [b.value, 0]));
  for (const s of sessions) {
    const b = dueBucket(taskOf(s), now);
    if (b) n[b]++;
  }
  return [{ value: '', label: 'Any due date' }, ...DUE_BUCKETS.map((b) => ({ value: b.value, label: `${b.label} (${n[b.value]})` }))];
}

/** A Due filter value in words ('' for none). */
export const dueLabel = (v) => LABEL[v] || '';
