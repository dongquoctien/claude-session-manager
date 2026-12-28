/**
 * Are ALL of a task's commits on an environment, not just one of them?
 *
 * "On STG" used to mean: some commit of the task is in the build. After QA
 * finds a bug the fix is pushed to the work branch, and the environment kept
 * its tick although the fix was not merged there. So the work branch's own
 * commits are looked up one by one in the environment's branch. They are
 * rarely the same commits: a work branch is rebased, and goes into staging as
 * cherry-picks. What survives both is the author's time and the first line;
 * the size of the change tells a commit that was amended since. Verified on
 * 15 real branches: every cherry-pick kept author time, first line and size.
 *
 * Pure. agent/src/deployService.js reads the commits.
 */

const lc = (s) => String(s || '').toLowerCase();

/**
 * @typedef {import('./deploys.js').Commit} Commit
 * @typedef {{ w: Commit, e: Commit|null, how: 'sha'|'pick'|'msg'|'changed'|null }} Match
 *   e = the environment's copy of it; how: the same commit, a copy (author time
 *   + first line), a commit with the same first line, or a copy of an OLDER
 *   version of it (amended since: not there yet); null = nothing like it there
 */

const isMerge = (c) => (c.parents || []).length > 1;

/**
 * Pair a work branch's commits with an environment's (one to one). Merge
 * commits are left out on both sides.
 * @param {Commit[]} work  what the work branch has and the release branch doesn't
 * @param {Commit[]} env   the same for the environment's branch
 * @returns {Match[]}  in the order of `work`
 */
export function matchWork(work, env) {
  const mine = (work || []).filter((c) => !isMerge(c));
  const theirs = (env || []).filter((c) => !isMerge(c));
  const byOid = new Map((env || []).map((c) => [c.oid, c]));
  /** @type {Match[]} */
  const out = mine.map((w) => ({ w, e: null, how: null }));
  const used = new Set();
  const take = (m, e, how) => { m.e = e; m.how = how; used.add(e.oid); };
  const each = (fn) => { for (const m of out) if (!m.how) fn(m); };
  const index = (key) => {
    const by = new Map();
    for (const e of theirs) { const k = key(e); if (k) by.set(k, [...(by.get(k) || []), e]); }
    return (w) => { const k = key(w); return k ? (by.get(k) || []).filter((e) => !used.has(e.oid)) : []; };
  };
  each((m) => { const e = byOid.get(m.w.oid); if (e) take(m, e, 'sha'); });
  const sameSize = (a, b) => !a.diff || !b.diff || a.diff === b.diff;
  // Author time + first line: a cherry-pick. Another size, and the work
  // branch's one is the newer: amended after it was copied.
  const copies = index((c) => (c.au ? `${c.au}|${c.msg}` : ''));
  each((m) => {
    const list = copies(m.w);
    const e = list.find((x) => sameSize(m.w, x)) || list[0];
    if (e) take(m, e, sameSize(m.w, e) || e.at >= m.w.at ? 'pick' : 'changed');
  });
  // Reworded: the author time and the size are the same.
  const timed = index((c) => (c.au && c.diff ? `${c.au}|${c.diff}` : ''));
  each((m) => { const e = timed(m.w)[0]; if (e) take(m, e, 'pick'); });
  // Made again by hand (a note that conflicted): the first line only.
  const named = index((c) => lc(c.msg).trim());
  each((m) => { const e = named(m.w)[0]; if (e) take(m, e, 'msg'); });
  return out;
}

/** Is this one of a match list on the environment? */
export const isThere = (m) => !!m.how && m.how !== 'changed';

/**
 * A branch made to carry a task into an environment ("<branch>-staging"),
 * or an environment's own branch: never where the work is done.
 * @param {string} head @param {string[]} branches  the environments' branches
 */
export function isCopyBranch(head, branches) {
  const h = lc(head);
  return ['develop', 'staging', ...(branches || [])].some((b) => h === lc(b) || h.endsWith(`-${lc(b)}`));
}

/**
 * The branches a task's work is on in one repo: the heads of its open PRs to
 * the release branch; none yet → the branch of its newest PR into an
 * environment. Released (its PR to the release branch merged, none open) →
 * none: nothing to follow any more.
 * @param {any[]} prs @param {string} repo
 * @param {{ release: string, branches: string[] }} o
 * @returns {string[]}
 */
export function workBranchesOf(prs, repo, o) {
  const mine = (prs || []).filter((p) => p && !p.via && p.head && lc(p.repo) === lc(repo) && p.state !== 'CLOSED' && p.head !== o.release);
  const toRelease = mine.filter((p) => p.base === o.release);
  const open = toRelease.filter((p) => p.state === 'OPEN' && !isCopyBranch(p.head, o.branches));
  if (open.length) return [...new Set(open.map((p) => p.head))];
  if (toRelease.length) return [];
  const last = mine.filter((p) => !isCopyBranch(p.head, o.branches)).sort((a, b) => b.number - a.number)[0];
  return last ? [last.head] : [];
}

const isDoc = (f) => /\.(md|mdx|txt)$/i.test(f);
/** Tests run in CI, never on an environment. */
const isTest = (f) => /(^|\/)(src\/test|tests?|__tests__|e2e)\//i.test(f) || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(f);
const inFolder = (file, folder) => { const f = lc(file); const d = lc(folder).replace(/\/+$/, ''); return f === d || f.startsWith(`${d}/`); };

/**
 * Does a commit change nothing that is deployed? Documents or tests only, or (in a
 * repo whose services are set up, Task settings › Deploys: the branch touches
 * one of their folders) none of those folders. A progress note pushed after
 * the fix must not read as "not on staging".
 * @param {string[]|null|undefined} files  null = not known
 * @param {{ folder: string, runs: string[] }[]} services
 * @param {string[]|null|undefined} branchFiles  what its whole branch changes
 */
export function isQuiet(files, services, branchFiles) {
  if (!Array.isArray(files) || !files.length) return false;
  if (files.every((f) => isDoc(f) || isTest(f))) return true;
  const served = (f) => (services || []).some((s) => inFolder(f, s.folder));
  // A file at the top (a build file) can change any of them.
  return (branchFiles || []).some(served) && files.every((f) => isDoc(f) || (f.includes('/') && !served(f)));
}

/**
 * Which deploy workflows a change needs: the services of the folders it
 * touches. null = not known (no service set up for them): then any deploy
 * with the commit counts, as before.
 * @param {string[]|null|undefined} files
 * @param {{ folder: string, runs: string[] }[]} services
 * @param {string[]} names  the environment's workflow names
 * @returns {string[]|null}
 */
export function neededWorkflows(files, services, names) {
  if (!Array.isArray(files) || !files.length) return null;
  const words = (services || []).filter((s) => files.some((f) => inFolder(f, s.folder))).flatMap((s) => s.runs.map(lc));
  const need = (names || []).filter((n) => words.some((w) => lc(n).includes(w)));
  return need.length ? need : null;
}
