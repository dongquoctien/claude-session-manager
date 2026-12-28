/**
 * GitHub activity: what other people did on the user's PRs and on the PRs
 * the user reviewed — comments, approvals, merges, the user's comments
 * resolved or answered. gh has no feed of that for a set of repos, and
 * GitHub records no time for a resolved thread, so each check is compared
 * with the last one: a snapshot of what was already there (per PR, the ids
 * of what was seen + which threads were resolved).
 *
 * Pure. The agent (activityService.js) fetches, keeps the file and serves.
 *
 * Rules (each one a test):
 *  - the first check (no snapshot, or another account) only takes the
 *    snapshot: nothing from before is announced;
 *  - a PR already in the snapshot: anything not seen before is new; a PR new
 *    to it: only what happened after the last check (else adding a repo
 *    would announce its whole history);
 *  - a thread counts as resolved now when it was unresolved at the last
 *    check (or is new and its last comment came after it);
 *  - bots and the user's own actions are left out, and PRs with a skipped
 *    label (Task settings › skip labels);
 *  - one person's several comments on one PR in one check are one event.
 */

/**
 * What the user can be told about (Task settings › GitHub activity). `reset`
 * is not GitHub activity on a PR: a reset of an environment's branch took a
 * ticket of theirs out of it (agent/src/deployService.js adds those). The
 * `fixOn`: a deploy brought all of a ticket's commits to an environment;
 * `ready`: a ticket they watch reached a "ready to release" status. The
 * last ones are Jira comments on the user's tickets (agent/src/commentService.js):
 * QA reports a failure, someone asks the user something, QA passes, a
 * mention that asks nothing.
 */
export const ACTIVITY_KINDS = ['comment', 'approve', 'merge', 'resolve', 'reply', 'reviewedMerge', 'reset', 'fixOn', 'ready', 'qaFail', 'jiraAsk', 'qaPass', 'jiraMention', 'auto'];
/** Jira comment kinds (Task settings › Jira comments has their rows). */
export const JIRA_KINDS = ['qaFail', 'jiraAsk', 'qaPass', 'jiraMention'];
/** Kinds with no Windows notification until the user turns it on. */
export const QUIET_KINDS = ['reviewedMerge', 'qaPass', 'jiraMention'];
/** Events are kept this long, at most this many. */
export const ACTIVITY_KEEP_DAYS = 14;
export const ACTIVITY_MAX_EVENTS = 200;
/** Ids remembered per PR, threads per PR. */
const MAX_FACTS = 400;
const MAX_THREADS = 300;

const lc = (s) => String(s || '').toLowerCase();
const refOf = (repo, number) => `${lc(repo)}#${Number(number)}`;

/**
 * @typedef {Object} Fact  something on a PR that has an id (seen or not)
 * @property {string} id
 * @property {string} kind        comment | approve | merge | reply | reviewedMerge
 * @property {string|null} [sub]  comment: review | thread | reply | conv; approve: dismissed
 * @property {number|null} at     when it happened (GitHub's time)
 * @property {string|null} [by]
 * @property {string} [text]
 * @property {string} [url]
 * @property {string} [loc]
 * @property {boolean} [blocking]
 */

/**
 * @typedef {Object} ThreadState  a review thread whose resolution matters
 * @property {string} id          its first comment's URL
 * @property {boolean} resolved
 * @property {string|null} resolvedBy
 * @property {number|null} lastAt  its newest comment
 * @property {string} text
 * @property {string} url
 * @property {string} loc
 */

/**
 * What is on one of the user's own PRs (from github.js parsePrs: open ones
 * carry `discussion` / `approvals` / `dismissed`; merged ones `mergedBy`).
 * @param {*} pr
 * @param {string} me  lower-case login
 * @returns {{ facts: Fact[], threads: ThreadState[] }}
 */
export function factsOfMine(pr, me) {
  const facts = [];
  const threads = [];
  const other = (by) => !!by && lc(by) !== me;
  if (pr.state === 'MERGED') {
    // Merged by the user: they know. mergedBy null = a deleted account.
    if (!pr.mergedBy || other(pr.mergedBy)) facts.push({ id: `m:${refOf(pr.repo, pr.number)}`, kind: 'merge', at: pr.closedAt ?? null, by: pr.mergedBy || null });
  }
  const thr = [];
  for (const it of Array.isArray(pr.discussion) ? pr.discussion : []) {
    if (!it || !it.url) continue;
    if (it.kind === 'review') {
      if (other(it.by)) facts.push({ id: `c:${it.url}`, kind: 'comment', sub: 'review', at: it.at, by: it.by, text: it.text, url: it.url, blocking: it.st === 'blk' });
      for (const t of it.threads || []) thr.push(t);
    } else if (it.kind === 'comment') {
      if (other(it.by)) facts.push({ id: `c:${it.url}`, kind: 'comment', sub: 'conv', at: it.at, by: it.by, text: it.text, url: it.url, blocking: false });
    } else if (it.kind === 'thread' && !it.bot) {
      thr.push(it);
    }
  }
  for (const t of thr) {
    if (!t || !t.url) continue;
    if (other(t.by)) facts.push({ id: `c:${t.url}`, kind: 'comment', sub: 'thread', at: t.at, by: t.by, text: t.text, url: t.url, loc: t.loc, blocking: t.st === 'blk' });
    const r = t.reply;
    if (r && r.url && r.url !== t.url && other(r.by) && r.at != null) {
      facts.push({ id: `c:${r.url}`, kind: 'comment', sub: 'reply', at: r.at, by: r.by, text: t.text, url: r.url, loc: t.loc, blocking: t.st === 'blk' });
    }
    threads.push({ id: t.url, resolved: t.st === 'done', resolvedBy: t.resolvedBy || null, lastAt: Math.max(t.at || 0, (r && r.at) || 0) || null, text: t.text, url: t.url, loc: t.loc || '' });
  }
  for (const a of Array.isArray(pr.approvals) ? pr.approvals : []) {
    if (a && a.url && other(a.by)) facts.push({ id: `a:${a.url}`, kind: 'approve', at: a.at, by: a.by, url: a.url });
  }
  const d = pr.dismissed;
  if (d && Array.isArray(d.by) && d.by.length) {
    facts.push({ id: `d:${refOf(pr.repo, pr.number)}:${d.by.map(lc).sort().join(',')}:${d.at || 0}`, kind: 'approve', sub: 'dismissed', at: d.at ?? null, by: d.by.join(', ') });
  }
  return { facts, threads };
}

/**
 * What matters on another person's PR the user reviewed: replies after the
 * user's last comment in a thread, the threads the user wrote in (resolved
 * by someone else?), the merge.
 * @param {import('./github.js').ReviewedPr} pr
 * @param {string} me  lower-case login
 * @returns {{ facts: Fact[], threads: ThreadState[] }}
 */
export function factsOfReviewed(pr, me) {
  const facts = [];
  const threads = [];
  const other = (by) => !!by && lc(by) !== me;
  if (pr.state === 'MERGED' && (!pr.mergedBy || other(pr.mergedBy))) {
    facts.push({ id: `rm:${refOf(pr.repo, pr.number)}`, kind: 'reviewedMerge', at: pr.closedAt ?? null, by: pr.mergedBy || null });
  }
  for (const t of Array.isArray(pr.threads) ? pr.threads : []) {
    const cs = Array.isArray(t.comments) ? t.comments : [];
    let mine = -1;
    cs.forEach((c, i) => { if (lc(c.by) === me) mine = i; });
    if (mine < 0) continue; // not a thread of the user's
    for (const c of cs.slice(mine + 1)) {
      if (c.url && !c.bot && other(c.by)) facts.push({ id: `p:${c.url}`, kind: 'reply', at: c.at, by: c.by, text: c.text, url: c.url, loc: t.loc, quote: cs[mine].text });
    }
    const first = cs.find((c) => lc(c.by) === me) || cs[0];
    threads.push({ id: t.id, resolved: !!t.resolved, resolvedBy: t.resolvedBy || null, lastAt: cs.length ? cs[cs.length - 1].at : null, text: first.text, url: first.url || t.url, loc: t.loc || '' });
  }
  return { facts, threads };
}

/**
 * @typedef {Object} ActivityEvent
 * @property {string} id
 * @property {string} kind       comment | approve | merge | resolve | reply | reviewedMerge | reset
 * @property {string|null} sub
 * @property {boolean} mine      on one of the user's PRs (else one they reviewed)
 * @property {string} repo
 * @property {number} number
 * @property {string} title
 * @property {string} prUrl
 * @property {string} base
 * @property {string|null} key
 * @property {string|null} author  a reviewed PR's author
 * @property {string|null} by
 * @property {number} at         when it happened (a resolution: when it was seen)
 * @property {number} seenAt
 * @property {string} url
 * @property {string} text
 * @property {string} loc
 * @property {boolean} blocking
 * @property {number} count      grouped: how many (comments by one person, threads resolved)
 * @property {string|null} changesUrl  a reviewed PR: what changed since the user's last review
 */

/**
 * Compare this check's PRs with the last snapshot.
 * @param {{ at: number, prs: Record<string, { facts: string[], threads: Record<string, 0|1>, at: number, skip?: boolean }> }|null} prev
 * @param {{ mine: any[]|null, reviewed: import('./github.js').ReviewedPr[]|null }} cur
 *   null = not read this time (a failed fetch): its PRs keep their snapshot
 * @param {{ me: string, now: number, skipLabels?: string[] }} opts
 * @returns {{ snap: { at: number, prs: Record<string, any> }, events: ActivityEvent[] }}
 */
export function diffActivity(prev, cur, opts) {
  const me = lc(opts.me);
  const now = opts.now;
  const skipLabels = new Set((opts.skipLabels || []).map(lc));
  const prevAt = prev ? prev.at : null;
  const prevPrs = (prev && prev.prs) || {};
  const prs = {};
  const raw = [];
  const keepFrom = now - ACTIVITY_KEEP_DAYS * 86400_000;

  const handle = (pr, mine) => {
    if (!pr || typeof pr.number !== 'number' || !pr.repo) return;
    const ref = refOf(pr.repo, pr.number);
    const old = prevPrs[ref] || null;
    const { facts, threads } = mine ? factsOfMine(pr, me) : factsOfReviewed(pr, me);
    // A merged PR of the user's has no labels in the list: what it had while open counts.
    const skip = Array.isArray(pr.labels) ? pr.labels.some((l) => skipLabels.has(lc(l))) : !!(old && old.skip);
    const seen = new Set(old ? old.facts : []);
    const was = (old && old.threads) || {};
    const fresh = (at) => at != null && at > prevAt && at >= keepFrom;
    if (prev && !skip) {
      for (const f of facts) {
        if (seen.has(f.id)) continue;
        // A PR already in the snapshot: not seen = new (an old time is fine:
        // GitHub's search can lag). New to it: only what came after the last check.
        if (old ? (f.at == null || f.at >= keepFrom) : fresh(f.at)) raw.push(eventOf(pr, mine, f, now));
      }
      for (const t of threads) {
        if (!t.resolved || !t.resolvedBy || lc(t.resolvedBy) === me || seen.has(`r:${t.id}`)) continue;
        const before = was[t.id];
        if (before === 0 || (before === undefined && fresh(t.lastAt))) {
          raw.push(eventOf(pr, mine, { id: `r:${t.id}`, kind: 'resolve', at: null, by: t.resolvedBy, text: t.text, url: t.url, loc: t.loc }, now));
        }
      }
    }
    const ids = old ? [...old.facts] : [];
    const add = (id) => { if (!seen.has(id)) { seen.add(id); ids.push(id); } };
    for (const f of facts) add(f.id);
    for (const t of threads) if (t.resolved) add(`r:${t.id}`);
    const thr = { ...was };
    for (const t of threads) { delete thr[t.id]; thr[t.id] = t.resolved ? 1 : 0; }
    const thrKeys = Object.keys(thr);
    for (const k of thrKeys.slice(0, Math.max(0, thrKeys.length - MAX_THREADS))) delete thr[k];
    prs[ref] = { facts: ids.slice(-MAX_FACTS), threads: thr, at: now, ...(skip ? { skip: true } : {}) };
  };

  for (const pr of cur.mine || []) handle(pr, true);
  for (const pr of cur.reviewed || []) handle(pr, false);
  // PRs not in this check (merged long ago, out of the search, or a failed
  // fetch) keep their snapshot for a while: one may come back.
  for (const [ref, v] of Object.entries(prevPrs)) {
    if (!prs[ref] && v && v.at >= keepFrom) prs[ref] = v;
  }
  return { snap: { at: now, prs }, events: groupEvents(raw) };
}

/** @returns {ActivityEvent} */
function eventOf(pr, mine, f, now) {
  const changes = !mine && f.kind === 'resolve' && pr.myReviewSha && pr.headSha && pr.myReviewSha !== pr.headSha
    ? `${pr.url}/files/${pr.myReviewSha}..${pr.headSha}` : null;
  return {
    id: f.id,
    kind: f.kind,
    sub: f.sub || null,
    mine,
    repo: pr.repo,
    number: pr.number,
    title: pr.title || '',
    prUrl: pr.url || '',
    base: pr.base || '',
    key: pr.key || null,
    author: mine ? null : pr.author || null,
    by: f.by || null,
    at: f.at ?? now,
    seenAt: now,
    url: f.url || pr.url || '',
    text: f.text || '',
    loc: f.loc || '',
    blocking: !!f.blocking,
    count: 1,
    changesUrl: changes,
    ...(f.quote ? { quote: f.quote } : {}),
  };
}

/** Which comment stands for a group: a review's summary, then what blocks, then the newest. */
const RANK = { review: 0, thread: 1, reply: 2, conv: 3 };

/**
 * One person's several comments on one PR in one check are one event (a
 * review with its threads, or a reply in each of three threads); so are the
 * threads one person resolved. Order: newest first.
 * @param {ActivityEvent[]} list
 * @returns {ActivityEvent[]}
 */
export function groupEvents(list) {
  const out = [];
  const byKey = new Map();
  for (const e of list) {
    const k = `${e.kind}|${lc(e.repo)}#${e.number}|${lc(e.by)}`;
    const g = byKey.get(k);
    if (!g || e.kind === 'merge' || e.kind === 'reviewedMerge') { byKey.set(k, e); out.push(e); continue; }
    g.count += 1;
    g.blocking = g.blocking || e.blocking;
    const better = (RANK[e.sub] ?? 9) < (RANK[g.sub] ?? 9)
      || ((RANK[e.sub] ?? 9) === (RANK[g.sub] ?? 9) && e.blocking && !g.blocking);
    if (better) {
      for (const f of ['sub', 'text', 'url', 'loc', 'quote']) g[f] = e[f];
    }
    g.at = Math.max(g.at, e.at);
  }
  return out.sort((a, b) => b.at - a.at);
}

/**
 * The Task settings row an event belongs to, for Windows notifications. A
 * merge into another branch than master is only listed (null).
 * @param {ActivityEvent} e
 * @param {string} master
 * @returns {string|null}
 */
export function notifyKind(e, master) {
  if (e.kind === 'merge') return e.base === master ? 'merge' : null;
  return ACTIVITY_KINDS.includes(e.kind) ? e.kind : null;
}

/**
 * Keep the last ACTIVITY_KEEP_DAYS days, at most ACTIVITY_MAX_EVENTS (newest).
 * @param {(ActivityEvent & { seq: number })[]} events
 * @param {number} now
 */
export function pruneEvents(events, now) {
  const from = now - ACTIVITY_KEEP_DAYS * 86400_000;
  return events.filter((e) => (e.seenAt || e.at) >= from).sort((a, b) => b.seq - a.seq).slice(0, ACTIVITY_MAX_EVENTS);
}
