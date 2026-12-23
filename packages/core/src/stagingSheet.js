import crypto from 'node:crypto';
import { dayLabel, inMaster } from './nextStep.js';

/**
 * The team's staging sheet: an Excel table where branches queue for a staging
 * deploy, one row per repo of a ticket. Everything here is pure — excel.js
 * reads and writes the workbook, the agent's stagingService.js ties them.
 *
 * A row's life: Waiting (a slot is taken, nothing is deployed) → Selected
 * (merged into staging at the next deploy) → In Batch (deployed, QA tests it)
 * → QA Passed / QA Failed (no longer deployed); a failed one goes back to In
 * Batch once it is fixed.
 */

/** Columns, by their title (lower case, the first one that exists wins). */
export const SHEET_FIELDS = {
  no: ['no', 'no.', '#'],
  ticket: ['ticket id', 'ticket', 'jira key', 'jira', 'issue key', 'issue'],
  repo: ['repo', 'repository'],
  branch: ['branch'],
  assignee: ['assignee', 'developer', 'dev'],
  tester: ['tester', 'qa'],
  due: ['due date', 'due'],
  priority: ['priority'],
  status: ['status'],
  note: ['dev/qa note', 'qa note', 'note', 'notes', 'comment'],
};
/** Without these a sheet is not a staging sheet. */
export const SHEET_REQUIRED = ['ticket', 'repo', 'branch', 'assignee', 'status'];
/** How a column is called in the page. */
export const SHEET_LABELS = { ticket: 'Ticket ID', repo: 'Repo', branch: 'Branch', assignee: 'Assignee', tester: 'Tester', due: 'Due date', priority: 'Priority', status: 'Status', note: 'Note' };

/** The sheet's statuses, as they are written into it. */
export const STAGING_STATUS = { waiting: 'Waiting', selected: 'Selected', batch: 'In Batch', passed: 'QA Passed', failed: 'QA Failed', removed: 'Removed' };
/** Which status a row may be moved to from here, by csm. */
export const STAGING_MOVES = { waiting: ['selected'], selected: ['passed'], batch: ['passed'], failed: ['batch'] };
/** Rows still on their way: their due date / priority / tester are compared with Jira. */
const ACTIVE = ['waiting', 'selected', 'batch', 'failed'];

const squash = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const low = (v) => squash(v).toLowerCase();

/** @param {*} text @returns {'waiting'|'selected'|'batch'|'passed'|'failed'|'removed'|'other'} */
export function stagingKind(text) {
  const t = low(text);
  for (const [k, v] of Object.entries(STAGING_STATUS)) if (v.toLowerCase() === t) return k;
  if (t === 'qa fail') return 'failed';
  if (t === 'qa pass') return 'passed';
  return 'other';
}

const EPOCH = Date.UTC(1899, 11, 30); // Excel's day 0
/**
 * A date cell: a serial number, or text (2026/12/17, 2026-12-17).
 * @param {*} v @returns {string|null} YYYY-MM-DD
 */
export function cellDate(v) {
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(EPOCH + Math.floor(v) * 86400_000).toISOString().slice(0, 10);
  const m = /^(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})$/.exec(squash(v));
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}
/** @param {string} iso YYYY-MM-DD @returns {number} Excel's serial number */
export function dateCell(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - EPOCH) / 86400_000);
}

/** "17 Dec", with the year when it is not this one. */
export function shortDate(iso, now = Date.now()) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  const t = dayLabel(new Date(y, m - 1, d).getTime()).split(' ').slice(1).join(' ');
  return y === new Date(now).getFullYear() ? t : `${t} ${y}`;
}

/** Jira's priority in the sheet's words (it knows High, Medium and Low). @returns {string} '' when unknown */
export function sheetPriority(name) {
  const p = low(name);
  if (/^(highest|high|blocker|critical|urgent)$/.test(p)) return 'High';
  if (/^(medium|normal|major)$/.test(p)) return 'Medium';
  if (/^(lowest|low|minor|trivial)$/.test(p)) return 'Low';
  return '';
}

/**
 * The tester of a ticket: the one of `testers` who is its Reporter or one of
 * its co-workers (`people`, display names). None or two of them → ''.
 * @param {string[]} people @param {string[]} testers
 */
export function testerOf(people, testers) {
  const words = new Set((people || []).flatMap((p) => low(p).split(/[^\p{L}\p{N}]+/u)).filter(Boolean));
  const hit = (testers || []).filter((t) => low(t).split(/[^\p{L}\p{N}]+/u).filter(Boolean).every((w) => words.has(w)));
  return hit.length === 1 ? hit[0] : '';
}

/** A repo as the sheet writes it: the last part of owner/name. */
export const repoName = (v) => squash(v).split('/').pop();

/**
 * @typedef {Object} StagingRow  one row of the user's, as the page gets it
 * @property {string} id        ticket|repo|branch|status: what finds it again
 * @property {number} row       its number when it was read (shown only)
 * @property {string|null} key  ticket key
 * @property {string} repo @property {string} branch @property {string} tester
 * @property {string|null} due  YYYY-MM-DD
 * @property {string} priority @property {string} status @property {string} note
 * @property {ReturnType<typeof stagingKind>} kind
 * @property {boolean} dup      another row of the user's says the same: csm can't tell them apart
 * @property {Record<string, string|number>} raw  its cells as read
 */

const KEY_IN = /(?:^|[^A-Za-z0-9])([A-Z][A-Z0-9]{1,9}-\d{1,7})(?![0-9])/;
/** @param {*} v @returns {string|null} the (first) ticket key of a cell */
export function cellKey(v) {
  const m = KEY_IN.exec(squash(v).toUpperCase());
  return m ? m[1] : null;
}

/**
 * The rows whose Assignee is `name`.
 * @param {import('./excel.js').SheetRow[]} rows @param {string} name
 * @returns {StagingRow[]}
 */
export function myStagingRows(rows, name) {
  const me = low(name);
  if (!me) return [];
  const out = (rows || []).filter((r) => low(r.assignee) === me).map((r) => ({
    id: [r.ticket, r.repo, r.branch, r.status].map(low).join('|'),
    row: r.row,
    key: cellKey(r.ticket),
    repo: repoName(r.repo),
    branch: squash(r.branch),
    tester: squash(r.tester),
    due: cellDate(r.due),
    priority: squash(r.priority),
    status: squash(r.status),
    note: squash(r.note).slice(0, 300),
    kind: stagingKind(r.status),
    dup: false,
    raw: { ticket: r.ticket, repo: r.repo, branch: r.branch, assignee: r.assignee, tester: r.tester, due: r.due, priority: r.priority, status: r.status },
  }));
  const n = new Map();
  for (const r of out) n.set(r.id, (n.get(r.id) || 0) + 1);
  for (const r of out) r.dup = n.get(r.id) > 1;
  return out;
}

/**
 * Which repos of a ticket have a row, anybody's: a row a colleague added for
 * it must not be suggested again.
 * @param {import('./excel.js').SheetRow[]} rows
 * @returns {Record<string, string[]>} ticket key → repo names, lower case
 */
export function listedRepos(rows) {
  const out = {};
  for (const r of rows || []) {
    const key = cellKey(r.ticket);
    const repo = low(repoName(r.repo));
    if (!key || !repo) continue;
    if (!out[key]) out[key] = [];
    if (!out[key].includes(repo)) out[key].push(repo);
  }
  return out;
}

/**
 * What differs from Jira on a row still on its way. Tester only when the
 * cell is empty: a name somebody typed stays.
 * @param {StagingRow} row
 * @param {{ due: string|null, priority: string|null, tester: string }|null} jira
 * @returns {{ due?: string, priority?: string, tester?: string }}
 */
export function stagingDiffs(row, jira) {
  const out = {};
  if (!jira || !ACTIVE.includes(row.kind)) return out;
  if (jira.due && jira.due !== row.due) out.due = jira.due;
  const p = sheetPriority(jira.priority);
  if (p && p !== row.priority) out.priority = p;
  if (jira.tester && !row.tester) out.tester = jira.tester;
  return out;
}

const CHIP_ORDER = ['failed', 'waiting', 'selected', 'batch', 'other', 'passed', 'removed'];
/**
 * The chip of a task: the status that needs the most attention, and how many
 * of its repos are in it.
 * @param {StagingRow[]} rows
 * @returns {{ kind: string, label: string, n: number, of: number, tester: string }|null}
 */
export function stagingChip(rows) {
  if (!rows.length) return null;
  const live = rows.some((r) => r.kind !== 'removed') ? rows.filter((r) => r.kind !== 'removed') : rows;
  const kind = CHIP_ORDER.find((k) => live.some((r) => r.kind === k));
  const repos = (list) => new Set(list.map((r) => low(r.repo))).size;
  const testers = [...new Set(live.map((r) => r.tester).filter(Boolean))];
  const first = live.find((r) => r.kind === kind);
  return { kind, label: STAGING_STATUS[kind] || first.status || 'No status', n: repos(live.filter((r) => r.kind === kind)), of: repos(live), tester: testers.length === 1 ? testers[0] : '' };
}

const BRANCH_OK = /^[A-Za-z0-9][\w./+#@-]{0,200}$/;
/**
 * The repos a task has PRs in, with the branch that goes into the sheet: the
 * one the PR to master comes from, else the one the PR to develop (or to
 * staging) comes from without its "-develop" / "-staging" ending (a copy of
 * the branch made for that PR). PRs borrowed from another task's branch
 * (`via`) are that task's.
 *
 * A PR "to staging" (`stagedAt`, `stagedInto`): into one of `o.stageBranches`
 * (the deploy environments' branches), or from such a copy branch into any
 * other one — a staging batch branch. Work can reach staging that way without
 * ever going through develop; it used to get no "take a slot" reminder.
 * @param {import('./nextStep.js').TaskPr[]} prs
 * @param {{ masterBranch: string, developBranch: string }} rules
 * @param {{ stageBranches?: string[] }} [o]
 * @returns {{ repo: string, branch: string, developAt: number|null, stagedAt: number|null, stagedInto: string|null, master: 'OPEN'|'MERGED'|null }[]}
 */
export function taskRepos(prs, rules, o = {}) {
  const dev = low(rules.developBranch);
  const stages = new Set((o.stageBranches || []).map(low).filter((b) => b && b !== low(rules.masterBranch) && b !== dev));
  const tails = [...new Set([`-${dev}`, '-staging', ...[...stages].map((b) => `-${b}`)])];
  const copy = (head) => tails.find((t) => low(head).endsWith(t)) || '';
  const by = new Map();
  for (const p of prs || []) {
    if (p.via || p.state === 'CLOSED' || !p.head) continue;
    const repo = repoName(p.repo);
    const k = repo.toLowerCase();
    if (!by.has(k)) by.set(k, { repo, toMaster: [], toDevelop: [], toStage: [] });
    if (p.base === rules.masterBranch) by.get(k).toMaster.push(p);
    else if (p.base === rules.developBranch) by.get(k).toDevelop.push(p);
    else if (stages.has(low(p.base)) || copy(p.head)) by.get(k).toStage.push(p);
  }
  const out = [];
  const newest = (list) => list.slice().sort((a, b) => b.number - a.number)[0];
  const at = (list) => (list.length ? Math.max(...list.map((p) => p.closedAt || 1)) : null);
  for (const r of by.values()) {
    const m = newest(r.toMaster);
    const d = newest(r.toDevelop) || newest(r.toStage);
    if (!m && !d) continue;
    let branch = (m || d).head;
    const tail = m ? '' : copy(branch);
    if (tail) branch = branch.slice(0, -tail.length);
    if (!BRANCH_OK.test(branch)) continue;
    const staged = r.toStage.filter((p) => p.state === 'MERGED');
    const last = staged.slice().sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0))[0];
    out.push({
      repo: r.repo,
      branch,
      developAt: at(r.toDevelop.filter((p) => p.state === 'MERGED')),
      stagedAt: at(staged),
      stagedInto: last ? last.base : null,
      master: m ? (m.state === 'MERGED' ? 'MERGED' : 'OPEN') : null,
    });
  }
  return out;
}

/** PRs merged into develop longer ago than this no longer suggest a new row. */
export const ADD_MAX_DAYS = 30;

/** @param {{ known: boolean, ahead: number, dirty: number, noRemote: boolean }|null|undefined} g @returns {string} '' when pushed (or not known) */
export function notPushed(g) {
  if (!g || !g.known) return '';
  if (g.noRemote) return 'its branch is not pushed yet';
  if (g.ahead) return `${g.ahead} commit${g.ahead === 1 ? ' is' : 's are'} not pushed yet`;
  if (g.dirty) return `${g.dirty} changed file${g.dirty === 1 ? ' is' : 's are'} not committed yet`;
  return '';
}

/** A repo's work in master: every PR to it from there merged, at least one. */
export function repoInMaster(prs, repo, master) {
  const mine = (prs || []).filter((p) => !p.via && low(repoName(p.repo)) === low(repo));
  return inMaster(mine, master, null);
}

const isIn = (status, list) => !!status && (list || []).some((x) => low(x) === low(status));
const b = (t) => ({ t, b: true });
/** "a", "a and b", "a, b and c" as text pieces, names bold. */
function listSegs(names) {
  return names.flatMap((n, i) => [...(i ? [{ t: i === names.length - 1 ? ' and ' : ', ' }] : []), b(n)]);
}

/**
 * @typedef {Object} StagingStep
 * @property {string} id        stgFailed | stgClose | stgSelect | stgPush | stgAdd
 * @property {'action'|'remind'|'info'} kind
 * @property {{ t: string, b?: boolean, code?: boolean }[]} text
 * @property {string|null} label   its button (null = none)
 * @property {{ id: string, set: string }[]} [changes]  what the button changes
 * @property {string[]} [add]      repos the button adds rows for
 */

/**
 * What the sheet asks of the user for one task, the most pressing first.
 * @param {Object} t
 * @param {string|null} t.status     Jira status (null = unknown)
 * @param {boolean} t.finished
 * @param {StagingRow[]} t.rows      the user's rows of it
 * @param {string[]} t.listed        repos (lower case) with a row, anybody's
 * @param {import('./nextStep.js').TaskPr[]} t.prs
 * @param {boolean} [t.skip]         "Not needed on staging"
 * @param {(repo: string, branch: string) => any} [t.git]  branchPushState, when known
 * @param {import('./settings.js').Rules} rules
 * @param {{ now?: number, skipLabels?: string[] }} [o]
 * @returns {StagingStep|null}
 */
export function stagingStep(t, rules, o = {}) {
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const git = (r) => (t.git ? t.git(r.repo, r.branch) : null);
  const rows = t.rows.filter((r) => !r.dup);
  const who = (list) => [...new Set(list.map((r) => r.repo))];

  if (!t.finished) {
    const failed = rows.filter((r) => r.kind === 'failed');
    if (failed.length) {
      const blocked = failed.map((r) => ({ r, why: notPushed(git(r)) })).filter((x) => x.why);
      const testers = [...new Set(failed.map((r) => r.tester).filter(Boolean))];
      const back = failed.filter((r) => !blocked.some((x) => x.r === r));
      return {
        id: 'stgFailed',
        kind: 'action',
        text: [b('QA Failed'), { t: ' on staging: ' }, ...listSegs(who(failed)), { t: testers.length ? ` (${testers.join(', ')}). ` : '. ' },
          ...(blocked.length
            ? [b(blocked[0].r.repo), { t: `: ${blocked[0].why}. Push the fix, then put the row back ` }, b('In Batch'), { t: '.' }]
            : [{ t: 'Fix and push it, then put the row back ' }, b('In Batch'), { t: '.' }])],
        label: back.length ? 'Back to In Batch' : null,
        changes: back.map((r) => ({ id: r.id, set: 'batch' })),
      };
    }
  }

  // Its work is in master (or the ticket is finished), and the row is still
  // collected: staging keeps getting a branch that is already released.
  const held = rows.filter((r) => r.kind === 'selected' || r.kind === 'batch')
    .map((r) => ({ r, m: repoInMaster(t.prs, r.repo, rules.masterBranch) }))
    .filter((x) => x.m || (t.finished && !t.prs.some((p) => !p.via && p.state === 'OPEN' && p.base === rules.masterBranch && low(repoName(p.repo)) === low(x.r.repo))));
  if (held.length) {
    const first = held[0];
    const n = held.length;
    const labels = [...new Set(held.map((x) => STAGING_STATUS[x.r.kind]))];
    return {
      id: 'stgClose',
      kind: 'remind',
      text: [...listSegs(who(held.map((x) => x.r))),
        { t: first.m ? ` ${n === 1 ? 'is' : 'are'} in ${rules.masterBranch}${first.m.at ? ` since ${dayLabel(first.m.at).split(' ').slice(1).join(' ')}` : ''}, but ${n === 1 ? 'its row is' : 'their rows are'} still `
          : `: the ticket is ${t.status || 'finished'}, but ${n === 1 ? 'its row is' : 'their rows are'} still ` },
        b(labels.join(' / ')), { t: `: ${n === 1 ? 'it keeps' : 'they keep'} being merged into staging.` }],
      label: 'Set to QA Passed',
      changes: held.map((x) => ({ id: x.r.id, set: 'passed' })),
    };
  }
  if (t.finished) return null;

  const waiting = rows.filter((r) => r.kind === 'waiting');
  if (waiting.length && isIn(t.status, rules.inReview)) {
    const blocked = waiting.map((r) => ({ r, why: notPushed(git(r)) })).filter((x) => x.why);
    if (blocked.length) {
      return {
        id: 'stgPush',
        kind: 'info',
        text: [b(t.status), { t: ', but ' }, ...blocked.slice(0, 2).flatMap((x, i) => [...(i ? [{ t: '; ' }] : []), b(x.r.repo), { t: `: ${x.why}` }]),
          { t: '. Push it, then set the row to ' }, b('Selected'), { t: '.' }],
        label: null,
      };
    }
    const sure = waiting.every((r) => { const g = git(r); return g && g.known; });
    return {
      id: 'stgSelect',
      kind: 'action',
      text: [b(t.status), { t: sure ? ` and ${waiting.length === 1 ? 'its branch is' : 'its branches are'} pushed. Queue it for the next staging deploy.`
        : `. Queue it for the next staging deploy once ${waiting.length === 1 ? 'its branch is' : 'its branches are'} pushed (csm found no folder here to check).` }],
      label: 'Set to Selected',
      changes: waiting.map((r) => ({ id: r.id, set: 'selected' })),
    };
  }

  if (t.skip || isIn(t.status, rules.ready)) return null;
  const recent = (ms) => !!ms && now - ms < ADD_MAX_DAYS * 86400_000;
  const add = stagingMissing(t, rules, o).filter((r) => recent(r.developAt) || recent(r.stagedAt));
  if (add.length) {
    const some = rows.length > 0;
    const review = isIn(t.status, rules.inReview);
    // Already merged into a staging branch: it is being collected, so the row
    // it should have says Selected (the user's call), not just a reserved slot.
    const staged = add.filter((r) => recent(r.stagedAt)).sort((a, b) => b.stagedAt - a.stagedAt)[0];
    return {
      id: 'stgAdd',
      kind: 'action',
      text: staged
        ? [{ t: 'Merged to ' }, { t: staged.stagedInto, code: true }, { t: some || add.length > 1 ? `, and ` : ', with ' },
          ...(some || add.length > 1 ? [...listSegs(add.map((r) => r.repo)), { t: ` ${add.length === 1 ? 'has' : 'have'} no row in the staging sheet yet.` }] : [{ t: 'no row in the staging sheet yet.' }])]
        : some
          ? [...listSegs(add.map((r) => r.repo)), { t: ` ${add.length === 1 ? 'has' : 'have'} no row in the staging sheet yet. Take a slot.` }]
          : review
            ? [b(t.status), { t: ', with no row in the staging sheet yet. Take a slot.' }]
            : [{ t: 'Merged to ' }, { t: rules.developBranch, code: true }, { t: ', with no row in the staging sheet yet. Take a slot.' }],
      label: staged ? 'Add as Selected' : 'Add as Waiting',
      status: staged ? 'selected' : 'waiting',
      add: add.map((r) => r.repo),
    };
  }
  return null;
}

/**
 * The repos of a task with no row in the sheet (anybody's), not in master
 * yet. PRs with a skipped label (data fixes, no staging round) don't count.
 * @param {{ prs: any[], listed: string[] }} t
 * @param {import('./settings.js').Rules} rules
 * @param {{ skipLabels?: string[] }} [o]
 */
export function stagingMissing(t, rules, o = {}) {
  const skip = (o.skipLabels || []).map(low);
  const prs = (t.prs || []).filter((p) => !(p.labels || []).some((l) => skip.includes(low(l))));
  return taskRepos(prs, rules, o).filter((r) => r.master !== 'MERGED' && !t.listed.includes(r.repo.toLowerCase()));
}

/**
 * One change of one cell, ready to show and to write.
 * @typedef {Object} StagingChange
 * @property {string} id  the row @property {string} [set] @property {string} [take]
 * @property {string|null} key @property {string} repo @property {number} row
 * @property {string} field @property {string} column
 * @property {string} from @property {string} to     as shown
 * @property {string} why
 * @property {string} tok    of what was shown: a write with another value behind it is refused
 */

/**
 * Turn "set this row to Selected" / "take the due date from Jira" into the
 * cell it changes, with its old and new value.
 * @param {StagingRow} row
 * @param {{ set?: string, take?: string }} pick
 * @param {{ diffs: { due?: string, priority?: string, tester?: string }, why?: string, now?: number }} ctx
 * @returns {{ change: StagingChange, edit: { id: string, match: Record<string, string>, field: string, from: string|number, to: string|number } } | { error: string }}
 */
export function stagingChange(row, pick, ctx) {
  if (row.dup) return { error: `${row.key || row.repo} is in the sheet twice with the same repo, branch and status: csm can't tell the two rows apart.` };
  let field;
  let to;
  let toText;
  let fromText;
  let why = ctx.why || '';
  if (pick.set !== undefined) {
    if (!(STAGING_MOVES[row.kind] || []).includes(pick.set)) return { error: `${row.key || row.repo} (${row.repo}) is ${row.status || 'without a status'}: it can't be set to ${STAGING_STATUS[pick.set] || 'that'}.` };
    field = 'status';
    to = STAGING_STATUS[pick.set];
    toText = to;
    fromText = row.status;
  } else {
    field = ['due', 'priority', 'tester'].includes(pick.take) ? pick.take : null;
    if (!field || !ctx.diffs[field]) return { error: `${row.key || row.repo} (${row.repo}): ${SHEET_LABELS[field] || 'that cell'} is the same as Jira now.` };
    to = field === 'due' ? dateCell(ctx.diffs.due) : ctx.diffs[field];
    toText = field === 'due' ? shortDate(ctx.diffs.due, ctx.now) : ctx.diffs[field];
    fromText = field === 'due' ? (row.due ? shortDate(row.due, ctx.now) : squash(row.raw.due)) : row[field];
    why = field === 'tester' ? 'Reporter or co-worker in Jira' : 'Same as Jira';
  }
  const from = row.raw[field] ?? '';
  const text = (v) => squash(v);
  const edit = {
    id: row.id,
    match: Object.fromEntries(['ticket', 'repo', 'branch', 'assignee', 'status'].map((k) => [k, String(row.raw[k] ?? '').trim()])),
    field,
    from: typeof from === 'string' ? from.trim() : from,
    to,
  };
  const tok = crypto.createHash('sha256').update(JSON.stringify([row.id, field, text(from), text(to)])).digest('base64url').slice(0, 16);
  return {
    change: { id: row.id, ...(pick.set !== undefined ? { set: pick.set } : { take: pick.take }), key: row.key, repo: row.repo, row: row.row, field, column: SHEET_LABELS[field], from: fromText, to: toText, why, tok },
    edit,
  };
}
