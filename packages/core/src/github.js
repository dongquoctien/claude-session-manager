import { execFile } from 'node:child_process';
import { keyFinder, findKey } from './tasks.js';

/**
 * The user's own pull requests, read with the GitHub CLI they are already
 * signed in to (`gh`). Read-only `gh api graphql` searches.
 *
 * A search returns at most 100 results a page, in "best match" order unless
 * told otherwise. One page used to be all we read: with 656 PRs in 60 days,
 * 556 were dropped at random, so tasks showed no PR and a wrong next step
 * ("no PR to master yet" while one was open). Now: every open PR (with its
 * review threads) in one search, then the closed / merged ones newest first,
 * page after page, up to the 1,000 a GitHub search can return. One closed
 * search per repo, run side by side, and without `reviewDecision` (GitHub
 * computes it per PR: 2.4s a page with it, 1.4s without): 657 PRs took 28s
 * in one sequential search, a few seconds this way.
 *
 * Whose PRs: `author:@me` is whoever gh's ACTIVE account is. Someone signed
 * in to gh with two accounts who switches to the other one (to push to a
 * personal repo) used to get that account's PRs: every task said "no PR to
 * master yet" until they switched back. With a login in the settings, each
 * search runs with that account's token (`gh auth token --user`, passed as
 * GH_TOKEN in the child's environment) whatever the active account is. The
 * token stays in memory for the searches; never written, logged or returned.
 */

const PR_FIELDS = 'number title url isDraft state headRefName baseRefName repository { nameWithOwner }';

const OPEN_QUERY = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes { ... on PullRequest { ${PR_FIELDS} reviewDecision reviewThreads(first: 100) { nodes { isResolved } } } }
  }
}`;

const CLOSED_QUERY = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${PR_FIELDS} } }
  }
}`;

/** GitHub search stops at 1,000 results = 10 pages of 100 (per repo here). */
const MAX_PAGES = 10;

/** A GitHub login. */
export const GH_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * Run gh. Never throws.
 * @param {string[]} args
 * @param {{ execFile?: Function, timeoutMs?: number }} [deps]
 * @param {NodeJS.ProcessEnv|null} [env]  the child's environment (GH_TOKEN), else ours
 * @returns {Promise<{ ok: boolean, stdout: string, error?: string, missing?: boolean }>}
 */
function runGh(args, deps = {}, env = null) {
  const exec = deps.execFile || execFile;
  return new Promise((resolve) => {
    exec('gh', args, { timeout: deps.timeoutMs || 20000, windowsHide: true, maxBuffer: 8 << 20, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
      if (err) {
        const missing = err.code === 'ENOENT';
        resolve({ ok: false, stdout: String(stdout || ''), missing, error: missing ? 'gh is not installed' : String(stderr || err.message || err).trim().slice(0, 300) });
      } else {
        resolve({ ok: true, stdout: String(stdout || '') });
      }
    });
  });
}

/**
 * The accounts gh is signed in with on github.com (`gh auth status --json
 * hosts`, which has no tokens without --show-token). [] when gh is older
 * than that option or fails.
 * @returns {Promise<{ login: string, active: boolean, ok: boolean }[]>}
 */
export async function ghAccounts(deps = {}) {
  const r = await runGh(['auth', 'status', '--hostname', 'github.com', '--json', 'hosts'], deps);
  if (!r.ok) return [];
  try {
    const list = JSON.parse(r.stdout).hosts['github.com'];
    return (Array.isArray(list) ? list : [])
      .filter((a) => a && typeof a.login === 'string' && GH_LOGIN_RE.test(a.login))
      .map((a) => ({ login: a.login, active: !!a.active, ok: a.state === 'success' }));
  } catch {
    return [];
  }
}

/**
 * Is gh installed and signed in? Which account is active, which others are
 * signed in (Task settings › Pull requests of)?
 * @returns {Promise<{ installed: boolean, signedIn: boolean, login?: string, accounts?: { login: string, active: boolean, ok: boolean }[], error?: string }>}
 */
export async function ghStatus(deps = {}) {
  const [r, accounts] = await Promise.all([runGh(['api', 'user', '--jq', '.login'], deps), ghAccounts(deps)]);
  if (r.ok) return { installed: true, signedIn: true, login: r.stdout.trim(), accounts };
  if (r.missing) return { installed: false, signedIn: false, error: r.error };
  return { installed: true, signedIn: false, accounts, error: r.error };
}

/**
 * The environment for gh calls made as `login`: ours + GH_TOKEN = that
 * account's token from gh's own store. null when gh has none for it.
 * @param {string} login
 * @returns {Promise<NodeJS.ProcessEnv|null>}
 */
async function envFor(login, deps) {
  const r = await runGh(['auth', 'token', '--hostname', 'github.com', '--user', login], deps);
  const token = r.ok ? r.stdout.trim() : '';
  if (!token || /\s/.test(token)) return null;
  return { ...process.env, GH_TOKEN: token };
}

/**
 * Parse the GraphQL answer into PRs, each tied to the task key in its branch
 * name (else in its title).
 * @param {*} data
 * @param {string[]} projectKeys
 * @returns {(import('./nextStep.js').TaskPr & { key: string|null, title: string })[]}
 */
export function parsePrs(data, projectKeys) {
  const finder = keyFinder(projectKeys);
  const nodes = data && data.data && data.data.search && Array.isArray(data.data.search.nodes) ? data.data.search.nodes : [];
  const out = [];
  for (const n of nodes) {
    if (!n || typeof n.number !== 'number' || !n.repository) continue;
    const threads = n.reviewThreads && Array.isArray(n.reviewThreads.nodes) ? n.reviewThreads.nodes : [];
    out.push({
      repo: n.repository.nameWithOwner,
      number: n.number,
      title: n.title || '',
      url: n.url || '',
      base: n.baseRefName || '',
      head: n.headRefName || '',
      isDraft: !!n.isDraft,
      state: n.state || 'OPEN',
      reviewDecision: n.reviewDecision || null,
      unresolved: threads.filter((t) => t && t.isResolved === false).length,
      key: findKey(n.headRefName, finder) || findKey(n.title, finder),
    });
  }
  return out;
}

/**
 * The user's PRs in these repos: every open one, plus the closed / merged
 * ones updated in the last `days` days. All or nothing: if a page fails the
 * caller keeps what it had (a partial list would invent "no PR yet" steps).
 * With `login`, the PRs of that gh account whatever the active one is
 * (signedOut when gh has no sign-in for it).
 * @param {{ repos: string[], projectKeys: string[], days?: number, login?: string|null }} opts
 * @returns {Promise<{ ok: boolean, prs: ReturnType<typeof parsePrs>, login?: string, signedOut?: boolean, error?: string }>}
 */
export async function fetchMyPrs(opts, deps = {}) {
  const repos = (opts.repos || []).filter((r) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r));
  if (!repos.length) return { ok: true, prs: [] };
  const login = opts.login && GH_LOGIN_RE.test(opts.login) ? opts.login : null;
  let env = null;
  if (login) {
    env = await envFor(login, deps);
    if (!env) return { ok: false, prs: [], login, signedOut: true, error: `gh is not signed in as ${login}: run gh auth login and sign in as ${login}` };
  }
  const keys = opts.projectKeys || [];
  const scope = repos.map((r) => `repo:${r}`).join(' ');
  const since = new Date(Date.now() - (opts.days || 60) * 86400_000).toISOString().slice(0, 10);
  const ask = async (query, q, after) => {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `q=${q}`];
    if (after) args.push('-f', `after=${after}`);
    const r = await runGh(args, deps, env);
    if (!r.ok) throw new Error(r.error || 'gh failed');
    try { return JSON.parse(r.stdout); } catch { throw new Error('gh returned something unexpected'); }
  };
  try {
    const closedIn = async (repo) => {
      const out = [];
      let after = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const data = await ask(CLOSED_QUERY, `is:pr is:closed author:@me updated:>=${since} sort:updated-desc repo:${repo}`, after);
        out.push(...parsePrs(data, keys));
        const info = data && data.data && data.data.search && data.data.search.pageInfo;
        if (!info || !info.hasNextPage || !info.endCursor) break;
        after = info.endCursor;
      }
      return out;
    };
    const [open, ...closed] = await Promise.all([
      ask(OPEN_QUERY, `is:pr is:open author:@me ${scope}`).then((d) => parsePrs(d, keys)),
      ...repos.map(closedIn),
    ]);
    return { ok: true, prs: open.concat(...closed), ...(login ? { login } : {}) };
  } catch (err) {
    return { ok: false, prs: [], ...(login ? { login } : {}), error: String(err && err.message ? err.message : err) };
  }
}
