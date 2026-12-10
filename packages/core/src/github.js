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

/**
 * Run gh. Never throws.
 * @param {string[]} args
 * @returns {Promise<{ ok: boolean, stdout: string, error?: string, missing?: boolean }>}
 */
function runGh(args, deps = {}) {
  const exec = deps.execFile || execFile;
  return new Promise((resolve) => {
    exec('gh', args, { timeout: deps.timeoutMs || 20000, windowsHide: true, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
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
 * Is gh installed and signed in? Which account?
 * @returns {Promise<{ installed: boolean, signedIn: boolean, login?: string, error?: string }>}
 */
export async function ghStatus(deps = {}) {
  const r = await runGh(['api', 'user', '--jq', '.login'], deps);
  if (r.ok) return { installed: true, signedIn: true, login: r.stdout.trim() };
  if (r.missing) return { installed: false, signedIn: false, error: r.error };
  return { installed: true, signedIn: false, error: r.error };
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
 * @param {{ repos: string[], projectKeys: string[], days?: number }} opts
 * @returns {Promise<{ ok: boolean, prs: ReturnType<typeof parsePrs>, error?: string }>}
 */
export async function fetchMyPrs(opts, deps = {}) {
  const repos = (opts.repos || []).filter((r) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r));
  if (!repos.length) return { ok: true, prs: [] };
  const keys = opts.projectKeys || [];
  const scope = repos.map((r) => `repo:${r}`).join(' ');
  const since = new Date(Date.now() - (opts.days || 60) * 86400_000).toISOString().slice(0, 10);
  const ask = async (query, q, after) => {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `q=${q}`];
    if (after) args.push('-f', `after=${after}`);
    const r = await runGh(args, deps);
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
    return { ok: true, prs: open.concat(...closed) };
  } catch (err) {
    return { ok: false, prs: [], error: String(err && err.message ? err.message : err) };
  }
}
