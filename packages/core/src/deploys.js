/**
 * Deploys: is a task's work on each environment (Task settings › Deploys:
 * a name, the branch it is built from, the workflows that deploy it)?
 *
 * Environment branches other than the release branch are throwaway: they
 * are reset to the release branch (a force push) and the work branches are
 * merged into them again, so "it was merged yesterday" says nothing about
 * today. What is read instead, all through gh:
 *  - the commits on the branch that the release branch does not have
 *    (GraphQL `compare`, 100 a page, 1 point each): a key named in their
 *    first lines, or the head commit of one of the task's PRs (a branch
 *    stacked on another task's), is in that branch now;
 *  - the deploy runs (`actions/runs?branch=`): the newest successful run of
 *    each workflow was built from a commit; the same commits list, from
 *    that commit, says which keys it holds (kept per commit: a build made
 *    before a reset still runs what it ran);
 *  - the branch's force pushes (`activity?activity_type=force_push`): what a
 *    reset dropped = the commits of the head before it that the branch no
 *    longer has. A key there and not on the branch now was taken out.
 * The release branch is never reset, and a run builds its head when it is
 * created: a PR merged into it before that is in the build.
 *
 * Pure functions first (tested), the gh readers last.
 */

import { keysIn } from './tasks.js';
import { ghSession, runGh } from './github.js';

/** Cell states, the most pressing first (a task in several repos shows the first that applies). */
export const DEPLOY_STATES = ['fail', 'gone', 'behind', 'run', 'wait', 'on', 'in', 'master', 'none'];
const RANK = Object.fromEntries(DEPLOY_STATES.map((s, i) => [s, i]));
/** Commits read per branch (or per deployed commit) at most: 10 pages of 100. */
export const MAX_COMMITS = 1000;
/** A key taken out by a reset is remembered this long. */
export const LOST_KEEP_DAYS = 14;

const time = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };
const lc = (s) => String(s || '').toLowerCase();

/** @param {string[]} states @returns {string} */
export function worstState(states) {
  let best = 'none';
  for (const s of states) if (s in RANK && RANK[s] < RANK[best]) best = s;
  return best;
}

/**
 * Is a task already further along than the environment a reset took it out
 * of? Taken out of the first branch (develop) while it is in the staging
 * branch (merged there, deploying or deployed), or In Batch / QA Failed /
 * QA Passed in the staging sheet: QA tests it on staging, so merging it
 * into develop again is not needed. A reset of the staging branch itself
 * always matters.
 * @param {{ branch: string, release?: boolean }} cell  the cell it is gone from
 * @param {{ branch: string, release?: boolean, state: string }[]} cells  all of the task's cells
 * @param {{ kind: string }[]} rows  its rows in the staging sheet
 * @param {string} developBranch
 */
export function aheadOfReset(cell, cells, rows, developBranch) {
  if (!cell || cell.release || cell.branch !== developBranch) return false;
  const onStage = (cells || []).some((c) => !c.release && c.branch !== developBranch && ['on', 'run', 'wait', 'fail', 'behind'].includes(c.state));
  return onStage || (rows || []).some((r) => ['batch', 'passed', 'failed'].includes(r.kind));
}

/**
 * @typedef {Object} Commit
 * @property {string} oid
 * @property {string} msg       its first line
 * @property {number} at        committed (ms)
 * @property {string[]} parents
 * @property {number} [au]     written by its author (ms): kept by a rebase and a cherry-pick
 * @property {string} [diff]   "+3-1": the size of the change
 */

/** A GraphQL commit node → Commit. */
export function commitOf(n) {
  return {
    oid: String(n.oid || ''),
    msg: String(n.messageHeadline || ''),
    at: time(n.committedDate) || 0,
    au: time(n.authoredDate) || 0,
    diff: Number.isInteger(n.additions) && Number.isInteger(n.deletions) ? `+${n.additions}-${n.deletions}` : '',
    parents: n.parents && Array.isArray(n.parents.nodes) ? n.parents.nodes.map((p) => String(p.oid || '')).filter(Boolean) : [],
  };
}

/**
 * Per key, the newest commit that names it — or that is the head of one of
 * its PRs (`heads`: oid → keys).
 * @param {Commit[]} commits
 * @param {RegExp|null} finder  core/tasks.js keyFinder
 * @param {Map<string, string[]>} [heads]
 * @returns {Record<string, number>}
 */
export function keyDates(commits, finder, heads) {
  /** @type {Record<string, number>} */
  const out = {};
  const put = (k, at) => { if (!(out[k] >= at)) out[k] = at; };
  for (const c of commits) {
    if (finder) for (const k of keysIn([c.msg], finder)) put(k, c.at);
    const h = heads && heads.get(c.oid);
    if (h) for (const k of h) put(k, c.at);
  }
  return out;
}

/**
 * The commits of `list` that `start` reaches (itself included), following
 * parents inside the list only (the list = what the branch has and the
 * release branch doesn't, so the rest is shared anyway).
 * @param {Commit[]} list @param {string} start
 * @returns {Commit[]}  empty when `start` is not in the list
 */
export function ancestorsIn(list, start) {
  const by = new Map(list.map((c) => [c.oid, c]));
  if (!by.has(start)) return [];
  const seen = new Set([start]);
  const out = [];
  const todo = [start];
  while (todo.length) {
    const c = by.get(todo.pop());
    out.push(c);
    for (const p of c.parents) if (by.has(p) && !seen.has(p)) { seen.add(p); todo.push(p); }
  }
  return out;
}

/**
 * @typedef {Object} Run
 * @property {number} id
 * @property {number|null} wf   the workflow's id (its runs can carry their own names)
 * @property {string} name      the run's name (a run-name with a version, else the workflow's)
 * @property {string} title     the run's title (often carries a version)
 * @property {string} status    queued | in_progress | completed | …
 * @property {string|null} conclusion  success | failure | cancelled | …
 * @property {string} sha       the commit it built
 * @property {number} created   started (the latest attempt)
 * @property {number} queued    created (the first attempt: a re-run keeps the commit it had)
 * @property {number} updated
 * @property {string} url
 */

/** A REST workflow run → Run (null when it is not one). */
export function runOf(r) {
  if (!r || typeof r.id !== 'number' || typeof r.head_sha !== 'string') return null;
  return {
    id: r.id,
    wf: typeof r.workflow_id === 'number' ? r.workflow_id : null,
    name: String(r.name || ''),
    title: String(r.display_title || r.name || ''),
    status: String(r.status || ''),
    conclusion: r.conclusion ? String(r.conclusion) : null,
    sha: r.head_sha,
    created: time(r.run_started_at) || time(r.created_at) || 0,
    queued: time(r.created_at) || time(r.run_started_at) || 0,
    updated: time(r.updated_at) || time(r.created_at) || 0,
    url: /^https:\/\/github\.com\//.test(r.html_url || '') ? r.html_url : '',
    by: r.actor && typeof r.actor.login === 'string' ? r.actor.login : null,
  };
}

/** A deploy workflow's name without the words they all start with ("deploy-dev api" → "api"). */
export function serviceName(name, prefixes) {
  const n = String(name || '').trim();
  const p = (prefixes || []).filter((x) => x && lc(n).startsWith(lc(x).trim())).sort((a, b) => b.length - a.length)[0];
  return (p && n.slice(p.trim().length).replace(/^[\s:·-]+/, '')) || n;
}

/** Does a workflow name start with one of the prefixes (case-insensitive)? */
export function matchesWorkflow(name, prefixes) {
  const n = lc(name).trim();
  return (prefixes || []).some((p) => p && n.startsWith(lc(p).trim()));
}

/**
 * The runs of the deploy workflows, per workflow (by id: a run-name can put
 * a version in each run's name), newest first.
 * @param {Run[]} runs @param {string[]} prefixes
 * @returns {{ name: string, ok: Run|null, runs: Run[] }[]}  ok = its newest successful run;
 *   name = that run's name (else the newest run's)
 */
export function workflowsOf(runs, prefixes) {
  const by = new Map();
  for (const r of runs) {
    if (!r || !matchesWorkflow(r.name, prefixes)) continue;
    const id = r.wf != null ? r.wf : r.name;
    if (!by.has(id)) by.set(id, []);
    by.get(id).push(r);
  }
  return [...by.values()].map((list) => {
    list.sort((a, b) => b.created - a.created);
    const ok = list.find((r) => r.status === 'completed' && r.conclusion === 'success') || null;
    return { name: (ok || list[0]).name, ok, runs: list };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * @typedef {Object} CellWorkflow
 * @property {string} name
 * @property {Run|null} ok
 * @property {Run[]} runs
 * @property {number|boolean|null} has  the newest commit of the task in the build of
 *   `ok` (release branch: whether its merge is in it); null: none / not known
 * @property {boolean} [need]  the change needs this service deployed (envCommits.js
 *   neededWorkflows); no workflow marked = any one of them is enough
 */

/**
 * The deploys of a change that is on a branch since T: which builds have it,
 * and what is going on for the ones that must have it and don't.
 * @param {any} res @param {CellWorkflow[]} ws @param {number} T
 * @param {(w: CellWorkflow) => boolean} holds @param {boolean} configured
 */
function deployed(res, ws, T, holds, configured) {
  const must = ws.filter((w) => w.need);
  for (const w of ws) {
    if (!holds(w)) continue;
    res.latest.push(w.name);
    if (w.ok && !(must.length && !w.need) && !(res.at >= w.ok.updated)) res.at = w.ok.updated;
  }
  const lacking = must.filter((w) => !holds(w));
  if (must.length ? !lacking.length : res.latest.length) {
    res.state = 'on';
    // Since when: the first good run after it, of the last service that got it.
    const first = (w) => Math.min(...w.runs.filter((r) => r.status === 'completed' && r.conclusion === 'success' && r.queued >= T).map((r) => r.updated), w.ok ? w.ok.updated : Infinity);
    const times = (must.length ? must : ws.filter(holds)).map(first).filter(Number.isFinite);
    if (times.length) res.since = must.length ? Math.max(...times) : Math.min(...times);
    return;
  }
  if (must.length) { res.lacking = lacking.map((w) => w.name); res.at = null; }
  // Runs started after its newest change: running, or all of them failed.
  for (const w of must.length ? lacking : ws) {
    const after = w.runs.filter((r) => r.created >= T);
    const run = after.find((r) => r.status !== 'completed');
    if (run && !(res.running && res.running.created >= run.created)) res.running = run;
    const done = after.filter((r) => r.status === 'completed');
    if (done.length && !done.some((r) => r.conclusion === 'success')) {
      const n = (res.failing ? res.failing.n : 0) + done.length;
      const since = Math.min(res.failing ? res.failing.since : Infinity, ...done.map((r) => r.created));
      const last = res.failing && res.failing.last.created > done[0].created ? res.failing.last : done[0];
      res.failing = { n, since, last };
    }
  }
  res.state = res.running ? 'run' : res.failing ? 'fail' : configured && ws.length ? 'wait' : 'in';
}

const emptyCell = () => ({ state: 'none', at: null, since: null, latest: [], older: [], lacking: [], running: null, failing: null, stillRuns: false });

/**
 * Where one repo's environment stands for one task (not the release branch).
 * @param {Object} o
 * @param {number|null} o.newest     newest commit of the task on the branch (null: not on it)
 * @param {{ at: number, by: string|null, since: number|null }|null} o.lost  taken out by a reset
 * @param {boolean} o.inMaster       its PR to the release branch (this repo) is merged
 * @param {CellWorkflow[]} o.workflows
 * @param {boolean} o.configured     the environment has deploy workflows
 * @param {number} [o.missing]       commits of its work branch that are not on the branch:
 *        `behind`, with what it would be otherwise in `was`
 * @returns {{ state: string, was?: string, at: number|null, since: number|null, latest: string[], older: string[],
 *   lacking: string[], running: Run|null, failing: { n: number, since: number, last: Run }|null, stillRuns: boolean }}
 *   at = the newest deploy with it, since = the first; lacking = services it needs whose build doesn't have it
 */
export function envCell(o) {
  const res = emptyCell();
  const ws = o.workflows || [];
  if (o.newest == null) {
    // Taken out by a reset: a build from before it may still run it.
    res.stillRuns = ws.some((w) => w.has != null);
    if (o.inMaster) res.state = 'master';
    else if (o.lost) res.state = 'gone';
    return res;
  }
  const T = o.newest;
  for (const w of ws) if (w.has != null && w.has < T) res.older.push(w.name);
  deployed(res, ws, T, (w) => w.has != null && w.has >= T, o.configured);
  if (o.missing > 0 && !o.inMaster) {
    res.was = res.state;
    // Deploys that fail come first: merging more won't get it there.
    if (res.state !== 'fail') res.state = 'behind';
  }
  return res;
}

/**
 * Where the release environment stands for one repo of a task.
 * @param {Object} o
 * @param {{ number: number, sha: string|null, at: number|null, url?: string }|null} o.merged  its newest merged PR to the release branch
 * @param {CellWorkflow[]} o.workflows
 * @param {boolean} o.configured
 */
export function prodCell(o) {
  const res = emptyCell();
  if (!o.merged) return res;
  deployed(res, o.workflows || [], o.merged.at || 0, (w) => !!w.has, o.configured);
  return res;
}

/**
 * What a reset dropped: keys of the commits it removed that the branch
 * doesn't have any more.
 * @param {Commit[]} dropped  commits of the head before the reset that the branch no longer has
 * @param {Record<string, number>} present  keyDates of the branch now
 * @param {RegExp|null} finder
 * @returns {Record<string, { since: number }>}  since = the oldest dropped commit naming it
 */
export function droppedKeys(dropped, present, finder) {
  /** @type {Record<string, { since: number }>} */
  const out = {};
  if (!finder) return out;
  for (const c of dropped) {
    for (const k of keysIn([c.msg], finder)) {
      if (k in present) continue;
      if (!out[k] || c.at < out[k].since) out[k] = { since: c.at };
    }
  }
  return out;
}

/** "a/b|develop" */
export const branchRef = (repo, branch) => `${lc(repo)}|${branch}`;

// ------------------------------------------------------------------ gh

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/;

const COMPARE_QUERY = `query($o: String!, $n: String!, $base: String!, $head: String!, $before: String) {
  repository(owner: $o, name: $n) { ref(qualifiedName: $base) { compare(headRef: $head) {
    aheadBy status
    commits(last: 100, before: $before) { pageInfo { hasPreviousPage startCursor }
      nodes { oid messageHeadline committedDate authoredDate additions deletions parents(first: 2) { nodes { oid } } } }
  } } }
}`;

/**
 * A gh reader for deploys: one session (the account of Task settings ›
 * Pull requests of), GraphQL + REST. Throws on a gh failure.
 * @param {{ repos: string[], login?: string|null }} opts
 * @param {{ execFile?: Function }} [deps]
 */
export async function deployReader(opts, deps = {}) {
  const s = await ghSession(opts, deps);
  if (s.error) return { error: s.error };
  const rest = async (path) => {
    const r = await runGh(['api', '-H', 'Accept: application/vnd.github+json', path], deps, s.env);
    if (!r.ok) throw new Error(r.error || 'gh failed');
    try { return JSON.parse(r.stdout); } catch { throw new Error('gh returned something unexpected'); }
  };
  const split = (repo) => { const [o, n] = repo.split('/'); return { o, n }; };

  return {
    error: null,
    /**
     * Head commit of each branch, in one query (1 point).
     * @param {{ repo: string, branch: string }[]} list
     * @returns {Promise<Map<string, string|null>>}  branchRef → oid (null: no such branch)
     */
    async heads(list) {
      const ok = list.filter((x) => REPO_RE.test(x.repo) && BRANCH_RE.test(x.branch));
      const out = new Map();
      if (!ok.length) return out;
      const repos = [...new Set(ok.map((x) => x.repo))];
      const parts = repos.map((repo, i) => {
        const { o, n } = split(repo);
        const refs = ok.filter((x) => x.repo === repo).map((x, j) => `b${j}: ref(qualifiedName: "refs/heads/${x.branch}") { target { oid } }`).join(' ');
        return `r${i}: repository(owner: "${o}", name: "${n}") { ${refs} }`;
      });
      const d = await s.ask(`query { ${parts.join(' ')} }`, {});
      repos.forEach((repo, i) => {
        const r = d && d.data ? d.data[`r${i}`] : null;
        ok.filter((x) => x.repo === repo).forEach((x, j) => {
          const t = r && r[`b${j}`] && r[`b${j}`].target;
          out.set(branchRef(repo, x.branch), t && typeof t.oid === 'string' ? t.oid : null);
        });
      });
      return out;
    },
    /**
     * The commits `head` (a branch or a commit) has and `base` (a branch)
     * doesn't, newest pages first, at most MAX_COMMITS.
     * @returns {Promise<{ commits: Commit[], ahead: number, truncated: boolean }|null>}  null: no such branch
     */
    async compare(repo, base, head) {
      if (!REPO_RE.test(repo) || !BRANCH_RE.test(base) || !(BRANCH_RE.test(head) || SHA_RE.test(head))) return null;
      const { o, n } = split(repo);
      const commits = [];
      let before = null;
      let ahead = 0;
      for (let page = 0; page < MAX_COMMITS / 100; page++) {
        const d = await s.ask(COMPARE_QUERY, { o, n, base: `refs/heads/${base}`, head: SHA_RE.test(head) ? head : `refs/heads/${head}`, before });
        const c = d && d.data && d.data.repository && d.data.repository.ref && d.data.repository.ref.compare;
        if (!c) return page ? { commits, ahead, truncated: true } : null;
        ahead = c.aheadBy || 0;
        const nodes = c.commits && Array.isArray(c.commits.nodes) ? c.commits.nodes : [];
        for (const x of nodes) commits.push(commitOf(x));
        const pi = c.commits && c.commits.pageInfo;
        if (!pi || !pi.hasPreviousPage || !nodes.length) return { commits, ahead, truncated: false };
        before = pi.startCursor;
      }
      return { commits, ahead, truncated: commits.length < ahead };
    },
    /**
     * The files a branch changes against `base` (its own commits), or one
     * commit's (`base` null): at most 300, one REST call.
     * @returns {Promise<string[]>}
     */
    async files(repo, base, head) {
      if (!REPO_RE.test(repo) || !(BRANCH_RE.test(head) || SHA_RE.test(head)) || (base && !BRANCH_RE.test(base))) return [];
      const d = await rest(base ? `repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1` : `repos/${repo}/commits/${head}`);
      return (d && Array.isArray(d.files) ? d.files : []).map((f) => String((f && f.filename) || '')).filter(Boolean).slice(0, 300);
    },
    /**
     * What a branch has that a build doesn't: commits (≤ 250) and files (≤ 300), one REST call.
     * @returns {Promise<{ commits: { oid: string, msg: string, parents: string[] }[], files: string[], behind: number, truncated: boolean }|null>}
     */
    async since(repo, sha, branch) {
      if (!REPO_RE.test(repo) || !SHA_RE.test(sha) || !BRANCH_RE.test(branch)) return null;
      const d = await rest(`repos/${repo}/compare/${sha}...${encodeURIComponent(branch)}`);
      const commits = (d && Array.isArray(d.commits) ? d.commits : []).map((c) => ({
        oid: String(c.sha || ''), msg: String((c.commit && c.commit.message) || '').split('\n')[0],
        parents: (Array.isArray(c.parents) ? c.parents : []).map((p) => String(p.sha || '')),
      }));
      return { commits, files: (Array.isArray(d.files) ? d.files : []).map((f) => String(f.filename || '')).filter(Boolean), behind: Number(d.behind_by) || 0, truncated: (Number(d.ahead_by) || 0) > commits.length };
    },
    /** Start a workflow on a branch (`gh workflow run`): the only write here. */
    async dispatch(repo, wf, branch) {
      if (!REPO_RE.test(repo) || !Number.isInteger(wf) || !BRANCH_RE.test(branch)) throw new Error('not a workflow');
      const r = await runGh(['workflow', 'run', String(wf), '--repo', repo, '--ref', branch], deps, s.env);
      if (!r.ok) throw new Error(r.error || 'gh failed');
    },
    /** The newest workflow runs on a branch (one REST call). @returns {Promise<Run[]>} */
    async runs(repo, branch) {
      if (!REPO_RE.test(repo) || !BRANCH_RE.test(branch)) return [];
      const d = await rest(`repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100&exclude_pull_requests=true`);
      return (d && Array.isArray(d.workflow_runs) ? d.workflow_runs : []).map(runOf).filter(Boolean);
    },
    /**
     * The branch's latest force pushes, newest first.
     * @returns {Promise<{ at: number, by: string|null, before: string, after: string }[]>}
     */
    async forcePushes(repo, branch) {
      if (!REPO_RE.test(repo) || !BRANCH_RE.test(branch)) return [];
      const d = await rest(`repos/${repo}/activity?ref=${encodeURIComponent(`refs/heads/${branch}`)}&activity_type=force_push&per_page=5`);
      return (Array.isArray(d) ? d : [])
        .map((x) => ({ at: time(x.timestamp) || 0, by: x.actor && typeof x.actor.login === 'string' ? x.actor.login : null, before: String(x.before || ''), after: String(x.after || '') }))
        .filter((x) => x.at && SHA_RE.test(x.before))
        .sort((a, b) => b.at - a.at);
    },
  };
}
