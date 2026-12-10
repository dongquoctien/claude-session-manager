import { execFile } from 'node:child_process';
import { keyFinder, findKey } from './tasks.js';

/**
 * The user's own pull requests, read with the GitHub CLI they are already
 * signed in to (`gh`). Read-only: one `gh api graphql` query per refresh.
 */

const QUERY = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title url isDraft state headRefName baseRefName reviewDecision
        repository { nameWithOwner }
        reviewThreads(first: 100) { nodes { isResolved } }
      }
    }
  }
}`;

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
 * The user's PRs in these repos updated in the last `days` days.
 * @param {{ repos: string[], projectKeys: string[], days?: number }} opts
 * @returns {Promise<{ ok: boolean, prs: ReturnType<typeof parsePrs>, error?: string }>}
 */
export async function fetchMyPrs(opts, deps = {}) {
  const repos = (opts.repos || []).filter((r) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r));
  if (!repos.length) return { ok: true, prs: [] };
  const since = new Date(Date.now() - (opts.days || 60) * 86400_000).toISOString().slice(0, 10);
  const q = `is:pr author:@me updated:>=${since} ${repos.map((r) => `repo:${r}`).join(' ')}`;
  const r = await runGh(['api', 'graphql', '-f', `query=${QUERY}`, '-f', `q=${q}`], deps);
  if (!r.ok) return { ok: false, prs: [], error: r.error };
  try {
    return { ok: true, prs: parsePrs(JSON.parse(r.stdout), opts.projectKeys || []) };
  } catch {
    return { ok: false, prs: [], error: 'gh returned something unexpected' };
  }
}
