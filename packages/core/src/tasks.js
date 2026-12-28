import path from 'node:path';

/**
 * Tie a conversation to a Jira task, from what csm can see on this machine.
 *
 * Order (first hit wins): a manual link > the git branch > the worktree folder
 * name > the `/rename` title > the arguments of the first slash command
 * (all "sure") > the first prompt > the AI title (both a "guess", shown with
 * Confirm / x). Only the prefixes in `settings.projectKeys` count, so
 * "UTF-8" or "SHA-256" in a title are never taken for a task.
 */

/** Shape of a task key once found. */
export const TASK_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;

/** A conversation whose branches carried this many different keys is not filed. */
export const MULTI_TASK_BRANCHES = 3;

/** @param {string} s @returns {string} */
function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex finding a configured key anywhere in a text (case-insensitive, not
 * glued to other letters/digits). Null when no prefix is configured.
 * @param {string[]} projectKeys
 * @returns {RegExp|null}
 */
export function keyFinder(projectKeys) {
  const prefixes = (projectKeys || []).filter((p) => /^[A-Z][A-Z0-9]{1,9}$/.test(p));
  if (!prefixes.length) return null;
  return new RegExp(`(?<![A-Za-z0-9])(${prefixes.map(escapeRe).join('|')})-(\\d{1,7})(?![0-9])`, 'gi');
}

/**
 * First configured key in `text`, upper-cased; null when there is none.
 * @param {string|null|undefined} text
 * @param {RegExp|null} finder from {@link keyFinder}
 * @param {Set<string>} [skip] keys to pass over (dismissed guesses)
 * @returns {string|null}
 */
export function findKey(text, finder, skip) {
  if (!text || !finder) return null;
  finder.lastIndex = 0;
  let m;
  while ((m = finder.exec(text))) {
    const key = `${m[1].toUpperCase()}-${Number(m[2])}`;
    if (TASK_KEY_RE.test(key) && !(skip && skip.has(key))) return key;
  }
  return null;
}

/**
 * Every distinct configured key in a list of texts (branch names).
 * @param {Iterable<string>} texts
 * @param {RegExp|null} finder
 * @returns {Set<string>}
 */
export function keysIn(texts, finder) {
  const out = new Set();
  if (!finder) return out;
  for (const t of texts) {
    finder.lastIndex = 0;
    let m;
    while ((m = finder.exec(t))) out.add(`${m[1].toUpperCase()}-${Number(m[2])}`);
  }
  return out;
}

/**
 * Normalize what the user typed or pasted (a key, or a Jira link such as
 * https://site/browse/ELS-12 or ...?selectedIssue=ELS-12) to a key. Only the
 * configured prefixes are accepted when any are configured.
 * @param {*} input
 * @param {string[]} [projectKeys]
 * @returns {string|null}
 */
export function parseTaskInput(input, projectKeys) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s || s.length > 500) return null;
  const finder = projectKeys && projectKeys.length
    ? keyFinder(projectKeys)
    : /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,7})(?![0-9])/g;
  return findKey(s, finder);
}

/**
 * @typedef {Object} TaskInfo
 * @property {string|null} key      task the conversation is filed under (null = No task)
 * @property {string|null} source   linked | branch | worktree | rename | command | prompt | aiTitle | unlinked
 * @property {boolean} sure         false = a guess (Confirm / x)
 * @property {string|null} routine  id of the routine it was started as
 * @property {number} branchKeys    different task keys seen on its branches
 */

/**
 * @typedef {Object} DetectInput
 * @property {string} id
 * @property {string|null} [branch]         latest branch
 * @property {string|null} [cwd]
 * @property {string|null} [customTitle]    /rename title
 * @property {string|null} [aiTitle]
 * @property {string|null} [firstUserText]
 * @property {{name: string, args: string}|null} [firstCommand]
 * @property {string[]|null} [branches]     every branch seen in the transcript (null = not read yet)
 */

/**
 * Which task a conversation belongs to.
 * @param {DetectInput} s
 * @param {Object} ctx
 * @param {import('./settings.js').Settings} ctx.settings
 * @param {Record<string, string|null>} [ctx.links]
 * @param {Record<string, string[]>} [ctx.dismissed]
 * @param {RegExp|null} [ctx.finder]  keyFinder(settings.projectKeys), reused across a scan
 * @returns {TaskInfo|null} null when there is nothing to show
 */
export function detectTask(s, ctx) {
  const { settings } = ctx;
  const finder = ctx.finder !== undefined ? ctx.finder : keyFinder(settings.projectKeys);
  const routine = routineOf(s.firstCommand, settings.routines);
  const branchKeys = s.branches ? keysIn(s.branches, finder).size : 0;
  const base = { routine, branchKeys };

  const links = ctx.links || {};
  if (Object.prototype.hasOwnProperty.call(links, s.id)) {
    const k = links[s.id];
    if (k === null) return { key: null, source: 'unlinked', sure: true, ...base };
    if (typeof k === 'string' && TASK_KEY_RE.test(k)) return { key: k, source: 'linked', sure: true, ...base };
  }
  if (!finder) return routine ? { key: null, source: null, sure: true, ...base } : null;

  const skip = new Set(Array.isArray(ctx.dismissed && ctx.dismissed[s.id]) ? ctx.dismissed[s.id] : []);
  const on = settings.keySources || {};
  /** @type {[string, string|null|undefined, boolean, string][]} */
  const candidates = [
    ['branch', s.branch, true, 'branch'],
    ['worktree', s.cwd ? path.basename(s.cwd) : null, true, 'worktree'],
    ['rename', s.customTitle, true, 'rename'],
    ['command', s.firstCommand ? s.firstCommand.args : null, true, 'prompt'],
    ['prompt', s.firstUserText, false, 'prompt'],
    ['aiTitle', s.aiTitle, false, 'aiTitle'],
  ];
  for (const [source, text, sure, toggle] of candidates) {
    if (on[toggle] === false) continue;
    const key = findKey(text, finder, skip);
    if (!key) continue;
    // A text naming several tasks (a pasted list, a daily report) is not
    // about the first one it happens to mention.
    if (keysIn([text], finder).size >= MULTI_TASK_BRANCHES) continue;
    // A conversation that sat on several task branches (VOC, cherry-picks…)
    // is not filed automatically — it would land under whichever came last.
    if (branchKeys >= MULTI_TASK_BRANCHES) return { key: null, source: 'multi', sure: true, ...base };
    return { key, source, sure, ...base };
  }
  if (routine || branchKeys >= MULTI_TASK_BRANCHES) {
    return { key: null, source: branchKeys >= MULTI_TASK_BRANCHES ? 'multi' : null, sure: true, ...base };
  }
  return null;
}

/**
 * Worktree a folder is in: the path segment right after a `worktree`,
 * `worktrees` or `.worktrees` folder (Claude Code puts its own in
 * `.claude/worktrees/<name>`). Null for any other folder.
 * @param {string|null|undefined} cwd
 * @returns {string|null}
 */
export function worktreeName(cwd) {
  if (!cwd) return null;
  const parts = String(cwd).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) if (/^\.?worktrees?$/i.test(parts[i])) return parts[i + 1];
  return null;
}

/**
 * The branch a conversation filed under a task did that task's work on, for
 * when the branch it ended on says nothing about the task — it went back to
 * develop after opening the PRs (8 of 27 task conversations, measured), or
 * it cd'd into the task's worktree, where Claude Code keeps writing the
 * branch it was started on. A branch from its history wins over a worktree
 * folder; among several (`X`, `X-develop`, `X-staging`) the one the others
 * extend, else the first seen.
 * @param {{ branch?: string|null, branches?: string[]|null, cwds?: string[]|null }} s
 * @param {string[]} keys  the task's keys
 * @returns {{ name: string, via: 'branch'|'worktree' }|null}
 *   null when the latest branch already names the task, or nothing does
 */
export function taskBranchOf(s, keys) {
  const res = (keys || []).filter((k) => TASK_KEY_RE.test(k)).map((k) => new RegExp(`(^|[^A-Za-z0-9])${escapeRe(k)}(?![0-9])`, 'i'));
  const names = (x) => typeof x === 'string' && res.some((re) => re.test(x));
  if (!res.length || names(s.branch)) return null;
  const pick = (list) => {
    const c = [...new Set(list.filter(names))];
    let best = null;
    let most = -1;
    for (const x of c) {
      const n = c.filter((y) => y !== x && y.toLowerCase().startsWith(x.toLowerCase())).length;
      if (n > most) { best = x; most = n; }
    }
    return best;
  };
  const b = pick(s.branches || []);
  if (b) return { name: b, via: 'branch' };
  const w = pick((s.cwds || []).map(worktreeName));
  return w ? { name: w, via: 'worktree' } : null;
}

/**
 * Routine id for a first command (`/review-pr` matches a routine listing it).
 * @param {{name: string}|null|undefined} cmd
 * @param {import('./settings.js').Routine[]} routines
 * @returns {string|null}
 */
export function routineOf(cmd, routines) {
  if (!cmd || !cmd.name || !Array.isArray(routines)) return null;
  const name = cmd.name.toLowerCase();
  for (const r of routines) {
    if (r.commands.some((c) => c.split(' ')[0].toLowerCase() === name)) return r.id;
  }
  return null;
}

const YEAR_MS = 365 * 86400_000;
const HISTORY_PER_TASK = 50;
const HOUR_MS = 3600_000;

/**
 * Fold the current scan into `taskHistory` (task key -> session id -> short
 * record), so a conversation Claude Code later deletes (its 30-day cleanup)
 * still shows as a line under its task. Mutates `history`; returns whether
 * anything changed (so the caller only writes the file then). Records older
 * than a year are dropped; at most 50 per task are kept.
 * @param {Record<string, Record<string, import('./state.js').TaskHistoryEntry>>} history
 * @param {{ id: string, title: string, cwd: string|null, mtime: number, task: TaskInfo|null }[]} sessions
 * @param {number} [now]
 * @returns {boolean}
 */
export function recordTaskHistory(history, sessions, now = Date.now()) {
  let changed = false;
  for (const s of sessions) {
    const key = s.task && s.task.key;
    if (!key) continue;
    const bucket = history[key] || (history[key] = {});
    const cur = bucket[s.id];
    if (!cur) {
      bucket[s.id] = { title: s.title, cwd: s.cwd || null, firstAt: s.mtime, lastAt: s.mtime };
      changed = true;
    } else if (cur.title !== s.title || cur.cwd !== (s.cwd || null) || s.mtime - cur.lastAt > HOUR_MS) {
      Object.assign(cur, { title: s.title, cwd: s.cwd || null, lastAt: Math.max(cur.lastAt, s.mtime) });
      changed = true;
    }
  }
  for (const [key, bucket] of Object.entries(history)) {
    if (!bucket || typeof bucket !== 'object') { delete history[key]; changed = true; continue; }
    let ids = Object.keys(bucket);
    for (const id of ids) {
      const e = bucket[id];
      if (!e || typeof e.lastAt !== 'number' || now - e.lastAt > YEAR_MS) { delete bucket[id]; changed = true; }
    }
    ids = Object.keys(bucket);
    if (ids.length > HISTORY_PER_TASK) {
      ids.sort((a, b) => bucket[b].lastAt - bucket[a].lastAt);
      for (const id of ids.slice(HISTORY_PER_TASK)) delete bucket[id];
      changed = true;
    }
    if (!Object.keys(bucket).length) { delete history[key]; changed = true; }
  }
  return changed;
}

/**
 * Conversations of a task that are gone from disk and NOT in csm's trash —
 * i.e. removed by Claude Code itself.
 * @param {Record<string, import('./state.js').TaskHistoryEntry>|undefined} bucket
 * @param {Set<string>} presentIds  ids in the current scan
 * @param {Set<string>} trashedIds  ids in csm's trash
 * @returns {import('./state.js').TaskHistoryEntry[] & { id?: string }[]}
 */
export function removedOf(bucket, presentIds, trashedIds) {
  if (!bucket) return [];
  return Object.entries(bucket)
    .filter(([id]) => !presentIds.has(id) && !trashedIds.has(id))
    .map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => b.lastAt - a.lastAt);
}

/**
 * A task's due date: its own Jira due date, else the earliest of its
 * unfinished sub-tasks' (the keys filed under it). Done sub-tasks no longer
 * set a date for the task.
 * @param {string} rk  the task's key
 * @param {{ due?: string|null }|null|undefined} issue  the task's own issue
 * @param {Iterable<string>} keys  every key filed under the task
 * @param {(key: string) => ({ key: string, due?: string|null, status?: string|null }|undefined|null)} issueOf
 * @param {(status: string|null|undefined) => boolean} isFinished
 * @returns {{ date: string, key: string }|null}
 */
export function taskDue(rk, issue, keys, issueOf, isFinished) {
  if (issue && issue.due) return { date: issue.due, key: rk };
  const sub = [...keys].filter((k) => k !== rk).map(issueOf)
    .filter((i) => i && i.due && !isFinished(i.status))
    .sort((a, b) => String(a.due).localeCompare(String(b.due)))[0];
  return sub ? { date: String(sub.due), key: sub.key } : null;
}
