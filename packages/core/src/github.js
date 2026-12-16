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

const PR_FIELDS = 'number title url isDraft state headRefName baseRefName mergedAt closedAt repository { nameWithOwner }';

/**
 * Open PRs also bring who reviewed them and when, so the page can say what
 * still needs an answer: GitHub's reviewDecision and unresolved threads miss
 * a review whose findings are only in its summary (a real "needs-attention"
 * review stayed unanswered for days). Conversation comments never need one,
 * but the PR details list them with the rest. Each review thread brings its
 * first comment (the finding, and the review it came with) and its last one
 * (the reply).
 */
const OPEN_QUERY = `query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes { ... on PullRequest { ${PR_FIELDS} reviewDecision
      author { login }
      labels(first: 20) { nodes { name } }
      reviewRequests(first: 1) { totalCount }
      reviewThreads(first: 100) { nodes { isResolved path line originalLine resolvedBy { login }
        start: comments(first: 1) { nodes { createdAt url body author { __typename login } pullRequestReview { url } } }
        last: comments(last: 1) { totalCount nodes { createdAt url author { login } } } } }
      reviews(last: 50) { nodes { state submittedAt url body author { __typename login } } }
      comments(last: 50) { nodes { createdAt url body author { __typename login } } }
      timelineItems(last: 20, itemTypes: [REVIEW_DISMISSED_EVENT]) { nodes { ... on ReviewDismissedEvent { createdAt previousReviewState review { author { login } } } } }
      pushes: timelineItems(last: 1, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) { nodes { ... on HeadRefForcePushedEvent { createdAt } } }
      commits(last: 1) { nodes { commit { committedDate } } }
    } }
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
    exec('gh', args, { timeout: deps.timeoutMs || 20000, windowsHide: true, maxBuffer: 32 << 20, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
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
    const time = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };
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
      ...(n.mergedAt || n.closedAt ? { closedAt: time(n.mergedAt) || time(n.closedAt) } : {}),
      ...(n.reviews || n.comments ? reviewInfo(n) : {}),
    });
  }
  return out;
}

/** A comment's text for one line: no Markdown marks, HTML comments or extra spaces. */
function plain(s, max = 240) {
  const t = String(s || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[*_`#>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Who reviewed an open PR, and what is still unanswered. The author is the
 * user (the search is author:@me). Answered = the user commented or replied
 * on the PR after it (a reply in a thread is a review of theirs too). Bots
 * are left out. An approval's note needs no answer.
 *
 * To answer = what stands in the way of the merge: reviews that commented or
 * requested changes with a summary (unresolved threads are counted by the
 * caller). A Conversation comment never does: GitHub doesn't hold a merge on
 * one and there is nothing to resolve. A review job's "nothing to fix" note
 * on a draft is one (posted from a person's account, so not a bot), and in
 * 100 real PRs the only other one asked for nothing.
 *
 * The last push = the newest force push, else the head commit's time (a
 * rebase sets it; GitHub has no time for a plain push). An approval GitHub
 * still counts but was given before it is in `approvedBefore`: a repo that
 * dismisses stale approvals keeps them when the push left the PR's diff as
 * it was (a rebase: verified on a real PR), one that doesn't keeps them
 * whatever changed.
 * @param {*} n  a PullRequest node of OPEN_QUERY
 * @returns {{ labels: string[], requested: number, approvedBy: string[],
 *   pushedAt: number|null, approvedBefore: { by: string, at: number }[],
 *   dismissed: { by: string[], at: number|null }|null,
 *   toAnswer: { kind: 'review', by: string, at: number, text: string, url: string }[],
 *   lastOtherAt: number|null }}
 */
export function reviewInfo(n) {
  const me = String((n.author && n.author.login) || '').toLowerCase();
  const time = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };
  const isBot = (a) => !a || a.__typename === 'Bot' || /\[bot\]$/i.test(a.login || '');
  const reviews = (n.reviews && Array.isArray(n.reviews.nodes) ? n.reviews.nodes : [])
    .filter((r) => r && r.state !== 'PENDING' && time(r.submittedAt) != null && !isBot(r.author))
    .map((r) => ({ by: r.author.login, state: r.state, at: time(r.submittedAt), url: r.url || '', body: r.body || '' }))
    .sort((a, b) => a.at - b.at);
  const comments = (n.comments && Array.isArray(n.comments.nodes) ? n.comments.nodes : [])
    .filter((c) => c && time(c.createdAt) != null && !isBot(c.author))
    .map((c) => ({ by: c.author.login, at: time(c.createdAt), url: c.url || '', body: c.body || '' }));
  const mine = (x) => x.by.toLowerCase() === me;
  const myLast = Math.max(0, ...reviews.filter(mine).map((r) => r.at), ...comments.filter(mine).map((c) => c.at));
  // Each reviewer's latest approval / change request / dismissal.
  const decided = new Map();
  const decidedAt = new Map();
  for (const r of reviews) {
    if (!mine(r) && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(r.state)) { decided.set(r.by, r.state); decidedAt.set(r.by, r.at); }
  }
  const approvedBy = [...decided].filter(([, s]) => s === 'APPROVED').map(([by]) => by);
  const nodes = (x) => (x && Array.isArray(x.nodes) ? x.nodes : []);
  const pushTimes = [
    ...nodes(n.pushes).map((e) => e && time(e.createdAt)),
    ...nodes(n.commits).map((c) => c && c.commit && time(c.commit.committedDate)),
  ].filter((t) => t != null);
  const pushedAt = pushTimes.length ? Math.max(...pushTimes) : null;
  const approvedBefore = pushedAt == null ? [] : approvedBy
    .map((by) => ({ by, at: decidedAt.get(by) }))
    .filter((a) => a.at < pushedAt);
  const events = (n.timelineItems && Array.isArray(n.timelineItems.nodes) ? n.timelineItems.nodes : []).filter((e) => e && e.review && e.review.author);
  const wasApproval = (by) => {
    const ev = events.filter((e) => e.review.author.login === by);
    return !ev.length || ev.some((e) => e.previousReviewState === 'APPROVED');
  };
  const dismissedBy = [...decided].filter(([by, s]) => s === 'DISMISSED' && wasApproval(by)).map(([by]) => by);
  const dismissedAt = Math.max(0, ...events.filter((e) => dismissedBy.includes(e.review.author.login)).map((e) => time(e.createdAt) || 0));
  const toAnswer = reviews
    .filter((r) => !mine(r) && (r.state === 'COMMENTED' || r.state === 'CHANGES_REQUESTED') && r.body.trim() && r.at > myLast)
    .map((r) => ({ kind: 'review', by: r.by, at: r.at, text: plain(r.body), url: r.url }))
    .sort((a, b) => b.at - a.at).slice(0, 10);
  const others = [...reviews, ...comments].filter((x) => !mine(x)).map((x) => x.at);
  return {
    labels: (n.labels && Array.isArray(n.labels.nodes) ? n.labels.nodes : []).map((l) => l && l.name).filter((x) => typeof x === 'string'),
    requested: (n.reviewRequests && Number(n.reviewRequests.totalCount)) || 0,
    approvedBy,
    pushedAt,
    approvedBefore,
    dismissed: dismissedBy.length && n.reviewDecision !== 'APPROVED' ? { by: dismissedBy, at: dismissedAt || null } : null,
    toAnswer,
    lastOtherAt: others.length ? Math.max(...others) : null,
    discussion: discussionOf(n, { reviews, comments, mine, myLast, time, isBot }),
  };
}

/** Items in the PR details that block nothing, at most. */
const MAX_DISCUSSION = 30;

/**
 * @typedef {Object} PrThread  a review thread (comments on a line of code)
 * @property {'thread'} kind
 * @property {string} by          who started it
 * @property {number} at
 * @property {string} text        its first comment, for one line
 * @property {string} url         that comment
 * @property {string} loc         "File.java:155" (file name and line)
 * @property {string} path        the file's path in the repo
 * @property {'blk'|'done'} st    unresolved: blocks the merge / resolved
 * @property {string|null} resolvedBy
 * @property {{ by: string, at: number|null, url: string }|null} reply  its last comment, when not the first
 * @property {number} replies     comments after the first
 */

/**
 * @typedef {Object} PrComment  one entry of the PR details
 * @property {'review'|'comment'|'approval'|'dismissed'|'thread'} kind
 * @property {string} by
 * @property {number} at
 * @property {string} text
 * @property {string} url
 * @property {'blk'|'done'|'note'} st  blocks the merge / answered or resolved / needs no answer
 * @property {{ by: string, at: number|null, url: string, kind?: string }|null} reply
 *           a thread: its last comment; a review or comment: the user's first
 *           comment or review after it (GitHub records no "reply to" for those)
 * @property {PrThread[]} [threads]  a review's threads
 * @property {boolean} blocking      it, or one of its threads, blocks the merge
 */

/**
 * Every comment of an open PR for its details, each marked: `blk` = blocks
 * the merge (an unresolved thread — the repos require every thread resolved
 * — or a review with a summary the user has not answered: the same as
 * "to answer"), `done` = answered / resolved, `note` = needs no answer (a
 * Conversation comment, an approval's note). A thread sits inside the review
 * it came with; threads of a review with no summary, of the user or of a bot
 * (still blocking while unresolved) stand alone. Newest first.
 * @returns {PrComment[]}
 */
function discussionOf(n, o) {
  const { reviews, comments, mine, myLast, time, isBot } = o;
  const nodes = (x) => (x && Array.isArray(x.nodes) ? x.nodes : []);
  const yours = [...reviews.filter(mine).map((r) => ({ ...r, kind: 'review' })), ...comments.filter(mine).map((c) => ({ ...c, kind: 'comment' }))]
    .sort((a, b) => a.at - b.at);
  const answerAfter = (at) => {
    const x = yours.find((y) => y.at > at);
    return x ? { by: x.by, at: x.at, url: x.url, kind: x.kind } : null;
  };
  const items = [];
  const byReview = new Map();
  for (const r of reviews) {
    if (mine(r)) continue;
    const text = plain(r.body);
    if (r.state === 'APPROVED' || r.state === 'DISMISSED') {
      if (text) items.push({ kind: r.state === 'APPROVED' ? 'approval' : 'dismissed', by: r.by, at: r.at, text, url: r.url, st: 'note', reply: null });
      continue;
    }
    if (r.state !== 'COMMENTED' && r.state !== 'CHANGES_REQUESTED') continue;
    if (!r.body.trim()) continue; // no summary: its threads stand alone (same test as toAnswer)
    const answered = r.at <= myLast;
    const item = { kind: 'review', by: r.by, at: r.at, text: text || '(no text)', url: r.url, st: answered ? 'done' : 'blk', reply: answered ? answerAfter(r.at) : null, threads: [] };
    byReview.set(r.url, item);
    items.push(item);
  }
  for (const c of comments) {
    if (mine(c)) continue;
    const answered = c.at <= myLast;
    items.push({ kind: 'comment', by: c.by, at: c.at, text: plain(c.body), url: c.url, st: answered ? 'done' : 'note', reply: answered ? answerAfter(c.at) : null });
  }
  for (const t of nodes(n.reviewThreads)) {
    const first = t && nodes(t.start)[0];
    if (!first || time(first.createdAt) == null) continue;
    const last = nodes(t.last)[0];
    const count = (t.last && Number(t.last.totalCount)) || 1;
    const path = String(t.path || '');
    const line = t.line ?? t.originalLine;
    const thread = {
      kind: 'thread',
      by: (first.author && first.author.login) || 'ghost',
      at: time(first.createdAt),
      text: plain(first.body),
      url: first.url || '',
      loc: `${path.split('/').pop()}${line ? `:${line}` : ''}`,
      path,
      st: t.isResolved ? 'done' : 'blk',
      resolvedBy: (t.resolvedBy && t.resolvedBy.login) || null,
      reply: count > 1 && last && last.url !== first.url ? { by: (last.author && last.author.login) || 'ghost', at: time(last.createdAt), url: last.url || '' } : null,
      replies: Math.max(0, count - 1),
    };
    const parent = !isBot(first.author) && first.pullRequestReview && byReview.get(first.pullRequestReview.url);
    if (parent) parent.threads.push(thread);
    else items.push({ ...thread, threads: undefined });
  }
  for (const it of items) {
    if (it.threads) it.threads.sort((a, b) => a.at - b.at);
    it.blocking = it.st === 'blk' || (it.threads || []).some((t) => t.st === 'blk');
  }
  // Whatever blocks the merge is never cut; the rest, newest first, up to the cap.
  let rest = 0;
  return items.sort((a, b) => b.at - a.at).filter((it) => it.blocking || rest++ < MAX_DISCUSSION);
}

/**
 * The user's PRs in these repos: every open one, plus the closed / merged
 * ones updated in the last `days` days. All or nothing: if a page fails the
 * caller keeps what it had (a partial list would invent "no PR yet" steps).
 * With `login`, the PRs of that gh account whatever the active one is
 * (signedOut when gh has no sign-in for it). `openOnly`: just the open ones
 * (one search: what changes right after a PR command ran).
 * @param {{ repos: string[], projectKeys: string[], days?: number, login?: string|null, openOnly?: boolean }} opts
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
      ...(opts.openOnly ? [] : repos.map(closedIn)),
    ]);
    return { ok: true, prs: open.concat(...closed), ...(login ? { login } : {}) };
  } catch (err) {
    return { ok: false, prs: [], ...(login ? { login } : {}), error: String(err && err.message ? err.message : err) };
  }
}
