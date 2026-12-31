import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  configDir,
  fetchIssues as coreFetchIssues,
  fetchMyPrs as coreFetchMyPrs,
  ghStatus as coreGhStatus,
  loadJiraToken as coreLoadJiraToken,
  nextStep,
  inMaster,
  removedOf,
  taskDue,
  recordTaskHistory,
  readState,
  updateState,
  trashDir,
  cachedCwds,
  cachedBranches,
  worktreeName,
  fetchFilter as coreFetchFilter,
  searchFilter as coreSearchFilter,
  fetchPersonFields as coreFetchPersonFields,
  fetchTicketFacts as coreFetchTicketFacts,
  buildQueue,
  queueSessionKeys,
  doneInMarks,
  buildFirstCommand,
  parseTaskInput,
  readReviewLog,
  mergeAsks,
  postState,
  prRef,
} from '@csm/core';

/** Next steps a PR with no conversation of its task still shows (it needs the user). */
const PR_ONLY_STEPS = new Set(['feedback', 'reapprove', 'askReview', 'askAgain']);
/** Steps that say a task has no PR: only once the PRs were read. */
const NO_PR_STEPS = new Set(['openPrMaster', 'openPrDevelop']);
/** After a PR command ran (its conversation went idle), the open PRs are read again — at most this often. */
const OPEN_PR_REFRESH_MS = 20_000;

/**
 * Everything the Tasks layout needs beyond the session list: Jira summary /
 * status (read-only, cached, refreshed every `refreshMinutes`), the user's
 * PRs (gh), the next step of each task, conversations Claude Code removed,
 * and the routines. Sessions are grouped by task here too, so the next step
 * sees all of a task's sessions and PRs (a sub-task rolls up into its parent).
 *
 * @param {Object} [deps]  injection points (testing)
 */
export function createTaskService(deps = {}) {
  const fetchIssues = deps.fetchIssues || coreFetchIssues;
  const fetchMyPrs = deps.fetchMyPrs || coreFetchMyPrs;
  const ghStatus = deps.ghStatus || coreGhStatus;
  const loadJiraToken = deps.loadJiraToken || coreLoadJiraToken;
  const fetchFilter = deps.fetchFilter || coreFetchFilter;
  const searchFilter = deps.searchFilter || coreSearchFilter;
  const fetchPersonFields = deps.fetchPersonFields || coreFetchPersonFields;
  const fetchTicketFacts = deps.fetchTicketFacts || coreFetchTicketFacts;
  const now = deps.now || Date.now;
  /** The user's review posts in the team chat (chatService.js); none in most tests. */
  const chat = deps.chat || null;
  const cachePath = () => path.join(configDir(), 'csm-jira-cache.json');
  /** "From Jira": filter id -> { name, issues, error, at } (last good issues kept on error). */
  const queue = { results: new Map(), at: 0, running: null };

  /** @type {{ issues: Map<string, any>, at: number, error: string|null, running: Promise<void>|null, keysAt: Map<string, number> }} */
  const jira = { issues: new Map(), at: 0, error: null, running: null, keysAt: new Map() };
  /** @type {{ list: any[], at: number, error: string|null, running: Promise<void>|null }} */
  /** okAt: the last fetch that worked (the list is from then); login: whose PRs it holds. */
  const prs = { list: [], at: 0, okAt: 0, login: null, error: null, running: null, openAt: 0 };
  /** @type {{ value: any, at: number, running: Promise<any>|null }} */
  const gh = { value: null, at: 0, running: null };
  /** undefined = not read yet; null = none */
  let cred;

  // Last statuses survive a restart, so the list shows them at once.
  try {
    const data = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    if (data && data.issues) {
      for (const [k, v] of Object.entries(data.issues)) jira.issues.set(k, v);
      jira.at = Number(data.at) || 0;
    }
    // The queue shows at once too; it is refetched on the first request.
    if (data && data.queue && typeof data.queue === 'object') {
      for (const [id, v] of Object.entries(data.queue)) if (v && Array.isArray(v.issues)) queue.results.set(id, { ...v, error: null });
    }
  } catch { /* none yet */ }

  async function saveCache() {
    const file = cachePath();
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify({ at: jira.at, issues: Object.fromEntries(jira.issues), queue: Object.fromEntries(queue.results) }), 'utf8');
      await fsp.rename(tmp, file);
    } catch { /* next refresh retries */ }
  }

  /** @param {import('@csm/core').Settings} settings */
  async function credentials(settings) {
    if (!settings.jiraSite) return null;
    if (cred === undefined) cred = await loadJiraToken();
    if (!cred || !cred.token) return null;
    const email = cred.email || settings.jiraEmail;
    return email ? { site: settings.jiraSite, email, token: cred.token } : null;
  }

  /**
   * Keys worth asking Jira about: `extra` (today's plan), then those of
   * conversations touched in the last 90 days (most recent first, at most
   * 150), plus parents not seen yet.
   */
  function wantedKeys(sessions, extra = []) {
    const cutoff = now() - 90 * 86400_000;
    // Open PRs too: a PR whose ticket has no conversation here still shows
    // when it needs the user, with its Jira status.
    const openKeys = prs.list.filter((p) => p.state === 'OPEN' && p.key).map((p) => p.key);
    const keys = [...new Set([...extra, ...openKeys])].slice(0, 100);
    for (const s of [...sessions].sort((a, b) => b.mtime - a.mtime)) {
      const k = s.task && s.task.key;
      if (k && s.mtime >= cutoff && !keys.includes(k)) keys.push(k);
      if (keys.length >= 150) break;
    }
    return keys;
  }

  /**
   * @param {import('@csm/core').Settings} settings
   * @param {string[]} keys
   */
  function refreshJira(settings, keys) {
    if (jira.running) return jira.running;
    jira.running = (async () => {
      try {
        const c = await credentials(settings);
        if (!c) { jira.error = null; return; }
        if (!keys.length) { jira.at = now(); jira.error = null; return; }
        const got = await fetchIssues(c, keys);
        const parents = [...got.values()].filter((i) => i.subtask && i.parent && !got.has(i.parent.key)).map((i) => i.parent.key);
        if (parents.length) for (const [k, v] of await fetchIssues(c, parents)) got.set(k, v);
        for (const [k, v] of got) { jira.issues.set(k, v); jira.keysAt.set(k, now()); }
        jira.at = now();
        jira.error = null;
        await saveCache();
      } catch (err) {
        jira.error = String(err && err.message ? err.message : err);
      } finally {
        jira.running = null;
      }
    })();
    return jira.running;
  }

  /**
   * The open search costs by how many PRs it ASKS for (100 → 208 points of
   * GitHub's 5,000 an hour, 29 → 60), so it asks for what the user had open
   * + 10. As many as asked for came back → there may be more: all of them.
   */
  async function readPrs(settings, opts, first) {
    const o = { repos: settings.githubRepos, projectKeys: settings.projectKeys, ...opts };
    const had = prs.okAt && (prs.login || null) === (opts.login || null) ? prs.list.filter((p) => p.state === 'OPEN').length + 10 : 0;
    const n = first || had;
    if (!n || n >= 100) return fetchMyPrs(o);
    const r = await fetchMyPrs({ ...o, first: n });
    return r.ok && r.prs.filter((p) => p.state === 'OPEN').length >= n ? fetchMyPrs(o) : r;
  }

  /**
   * @param {import('@csm/core').Settings} settings
   * @param {number} [first]  open PRs to ask for (default: see readPrs)
   */
  function refreshPrs(settings, first) {
    if (prs.running) return prs.running;
    prs.running = (async () => {
      try {
        if (!settings.githubRepos.length) { prs.list = []; prs.error = null; return; }
        // A failed fetch keeps the last list (none would invent "no PR yet"
        // steps); the page says how old it is.
        const login = settings.githubLogin || null;
        const r = await readPrs(settings, { login }, first);
        if (r.ok) { prs.list = r.prs; prs.error = null; prs.okAt = now(); prs.login = login; } else prs.error = r.error || 'gh failed';
        prs.at = now();
        prs.openAt = now();
      } finally {
        prs.running = null;
      }
    })();
    return prs.running;
  }

  /**
   * Only the open PRs (one search), after a conversation that may have run a
   * PR command went idle: a PR taken out of draft or answered shows at once
   * instead of up to `prMinutes` later. A PR that is no longer open was
   * merged or closed: then everything is read again.
   * @param {import('@csm/core').Settings} settings
   * @param {number} [first]  open PRs to ask for (default: see readPrs)
   */
  function refreshOpenPrs(settings, first) {
    if (prs.running) return prs.running;
    if (!settings.githubRepos.length || !prs.okAt || now() - prs.openAt < OPEN_PR_REFRESH_MS) return null;
    prs.openAt = now();
    const open = (async () => {
      try {
        const login = settings.githubLogin || null;
        if ((prs.login || null) !== login) return true;
        const r = await readPrs(settings, { login, openOnly: true }, first);
        if (!r.ok) return false;
        const nowOpen = new Set(r.prs.map((p) => prRef(p.repo, p.number)));
        const wereOpen = prs.list.filter((p) => p.state === 'OPEN');
        if (wereOpen.some((p) => !nowOpen.has(prRef(p.repo, p.number)))) return true;
        prs.list = r.prs.concat(prs.list.filter((p) => p.state !== 'OPEN'));
        prs.error = null;
        return false;
      } catch {
        return false;
      }
    })();
    prs.running = open.then((full) => {
      prs.running = null;
      return full ? refreshPrs(settings, first) : undefined;
    });
    return prs.running;
  }

  /**
   * GitHub activity (activityService.js) after its cheap probe: `full` = one
   * of the user's open PRs is no longer open (merged or closed): everything
   * again; `open` = something changed on the open ones: those again. Both
   * ask for `first` open PRs (what the user has + a few) instead of 100:
   * 56 rate-limit points instead of 208. The list as held otherwise.
   * @param {import('@csm/core').Settings} settings
   * @param {{ full?: boolean, open?: boolean, first?: number }} [opts]
   * @returns {Promise<{ list: any[], okAt: number, error: string|null, login: string|null }>}
   */
  async function prsForActivity(settings, opts = {}) {
    if (settings.githubRepos.length) {
      if (opts.full || !prs.okAt) await refreshPrs(settings, opts.first);
      else if (opts.open) await refreshOpenPrs(settings, opts.first);
    }
    return { list: prs.list, okAt: prs.okAt, error: prs.error, login: prs.login };
  }

  /** The user's open PR `repo#number` as last read (null when not open / not theirs). */
  function openPr(repo, number) {
    const ref = prRef(repo, number);
    return prs.list.find((p) => p.state === 'OPEN' && prRef(p.repo, p.number) === ref) || null;
  }

  /**
   * "From Jira": run every saved filter (in parallel). A filter that fails
   * keeps its last tickets and says so; filters no longer in the settings
   * are dropped.
   * @param {import('@csm/core').Settings} settings
   */
  function refreshQueue(settings) {
    if (queue.running) return queue.running;
    queue.running = (async () => {
      try {
        const c = await credentials(settings);
        if (!c || !settings.jiraFilters.length) { queue.at = now(); return; }
        await Promise.all(settings.jiraFilters.map(async (f) => {
          const prev = queue.results.get(f.id) || {};
          try {
            const [issues, meta] = await Promise.all([
              searchFilter(c, f.id),
              fetchFilter(c, f.id).catch(() => null),
            ]);
            queue.results.set(f.id, { name: (meta && meta.name) || prev.name || f.name, issues, error: null, at: now() });
          } catch (err) {
            queue.results.set(f.id, { ...prev, error: String(err && err.message ? err.message : err) });
          }
        }));
        for (const id of [...queue.results.keys()]) if (!settings.jiraFilters.some((f) => f.id === id)) queue.results.delete(id);
        queue.at = now();
        await saveCache();
      } finally {
        queue.running = null;
      }
    })();
    return queue.running;
  }

  /**
   * Refresh what is older than the interval. The very first load is awaited
   * (briefly) so the page gets statuses on its first paint; later refreshes
   * run in the background and the page sees them on its next poll.
   * @param {import('@csm/core').Settings} settings
   * @param {import('@csm/core').Session[]} sessions
   * @param {{ force?: boolean, key?: string, wait?: boolean }} [opts]  wait: false = answer with what is there (the start screen was left early)
   */
  async function ensureFresh(settings, sessions, opts = {}) {
    const ttl = settings.refreshMinutes * 60_000;
    const waits = [];
    const keys = wantedKeys(sessions, opts.extraKeys);
    if (opts.key && settings.refreshOnIdle && now() - (jira.keysAt.get(opts.key) || 0) > 30_000) {
      waits.push(refreshJira(settings, [opts.key]));
    } else if (opts.force || now() - jira.at > ttl || keys.some((k) => !jira.issues.has(k) && !jira.keysAt.has(k))) {
      const p = refreshJira(settings, keys);
      if (!jira.at || opts.force) waits.push(p);
    }
    if (opts.force || now() - prs.at > settings.prMinutes * 60_000) {
      const p = refreshPrs(settings);
      if (!prs.at || opts.force) waits.push(p);
    } else if (opts.key && settings.refreshOnIdle) {
      // A task's conversation just went idle: it may have run a PR command.
      const p = refreshOpenPrs(settings);
      if (p) waits.push(p);
    }
    if (settings.jiraFilters.length && (opts.force || opts.queue || now() - queue.at > ttl)) {
      const p = refreshQueue(settings);
      if (!queue.at || opts.force || opts.queue) waits.push(p);
    }
    if (chat) {
      const p = chat.maybeRead(settings, sessions, { force: opts.force, soon: !!opts.key && settings.refreshOnIdle });
      if (p && (opts.force || opts.key || !chat.state(settings).okAt)) waits.push(p);
    }
    if (waits.length && opts.wait !== false) {
      await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, deps.firstWaitMs ?? 4000))]);
    }
  }

  /**
   * The desktop app starts (startupService.js): read what is due, each source
   * on its own promise (null = not set up). GitHub does not wait for the
   * conversations to be scanned: it is the slowest one.
   * `rest`: tickets only the open PRs name, once both are in.
   * @param {import('@csm/core').Settings} settings
   * @param {Promise<import('@csm/core').Session[]>} sessions
   * @param {() => string[]} extraKeys
   */
  function startRead(settings, sessions, extraKeys) {
    const due = (at, minutes = settings.refreshMinutes) => now() - at > minutes * 60_000;
    const unseen = (k) => !jira.issues.has(k) && !jira.keysAt.has(k);
    const github = !settings.githubRepos.length ? null : (async () => {
      if (prs.running || due(prs.at, settings.prMinutes)) await refreshPrs(settings);
      return prs.error ? { state: 'bad', at: prs.okAt || null, error: prs.error } : { state: 'ok', n: prs.list.length };
    })();
    const tickets = !settings.jiraSite ? null : (async () => {
      if (!await credentials(settings)) return { state: 'off' };
      const keys = wantedKeys(await sessions, extraKeys());
      const filters = settings.jiraFilters.length && (queue.running || due(queue.at)) ? refreshQueue(settings) : null;
      if (jira.running || due(jira.at) || keys.some(unseen)) await refreshJira(settings, keys);
      await filters;
      return jira.error ? { state: 'bad', at: jira.at || null, error: jira.error } : { state: 'ok', n: keys.filter((k) => jira.issues.has(k)).length };
    })();
    // Beside GitHub, which takes longer; a chat that does not answer holds nothing up for long.
    const posts = chat && chat.maybeRead(settings, sessions);
    const rest = Promise.all([github, tickets]).then(async ([, t]) => {
      if (posts) await Promise.race([posts, new Promise((r) => { setTimeout(r, 2000).unref(); })]);
      if (!t || t.state !== 'ok') return;
      const more = wantedKeys(await sessions, extraKeys()).filter(unseen);
      if (more.length) await refreshJira(settings, more);
    });
    rest.catch(() => {}); // told by the source it came from
    return { jira: tickets, github, rest };
  }

  /** Jira status of a session's task (for search). */
  function statusOf(s) {
    const k = s.task && s.task.key;
    if (!k) return '';
    const i = jira.issues.get(k);
    if (!i) return '';
    return [i.status, i.parent && i.parent.status, i.summary].filter(Boolean).join(' ');
  }

  /** @type {Map<string, { worktree: boolean, main: string|null }>} */
  const wtCache = new Map();
  /** Is `cwd` a git worktree (its `.git` is a file)? Which repo is it from? */
  function worktreeOf(cwd) {
    if (!cwd) return null;
    if (wtCache.has(cwd)) return wtCache.get(cwd);
    let v = { worktree: false, main: null };
    try {
      const dotGit = path.join(cwd, '.git');
      const st = fs.statSync(dotGit);
      if (st.isFile()) {
        const m = /gitdir:\s*(.+)/.exec(fs.readFileSync(dotGit, 'utf8'));
        const gitdir = m ? m[1].trim() : '';
        const i = gitdir.replace(/\\/g, '/').lastIndexOf('/.git/worktrees/');
        v = { worktree: true, main: i > 0 ? path.normalize(gitdir.slice(0, i)) : null };
      }
    } catch { /* not a repo, or gone */ }
    wtCache.set(cwd, v);
    return v;
  }

  function trashedIds() {
    try {
      return new Set(fs.readdirSync(trashDir()).map((n) => n.slice(n.indexOf('-') + 1)));
    } catch {
      return new Set();
    }
  }

  let historyWriting = false;
  /** Fold the scan into taskHistory (written only when something changed). */
  function recordHistory(sessions) {
    if (historyWriting) return;
    const state = readState();
    const copy = JSON.parse(JSON.stringify(state.taskHistory || {}));
    if (!recordTaskHistory(copy, sessions, now())) return;
    historyWriting = true;
    updateState((st) => {
      st.taskHistory = st.taskHistory || {};
      recordTaskHistory(st.taskHistory, sessions, now());
    }).catch(() => {}).finally(() => { historyWriting = false; });
  }

  /**
   * The conversation a "resume" filter's tickets go to: the newest one
   * /renamed to its session name (e.g. "VOC") whose folder still exists.
   * @param {import('@csm/core').JiraFilter} f
   * @param {import('@csm/core').Session[]} sessions
   */
  function resumeTarget(f, sessions) {
    if (!f || f.run !== 'resume' || !f.session) return null;
    const want = f.session.trim().toLowerCase();
    return sessions
      .filter((s) => s.cwdExists && s.titleSource === 'customName' && String(s.title || '').trim().toLowerCase() === want)
      .sort((a, b) => b.mtime - a.mtime)[0] || null;
  }

  /**
   * Folder a new session for a filter's ticket starts in: where its command
   * was last started (a main checkout, not a worktree: the command makes its
   * own), else where the newest task conversation was started.
   * @param {import('@csm/core').Settings} settings
   * @param {import('@csm/core').JiraFilter} f
   * @param {import('@csm/core').Session[]} sessions
   */
  function startFolder(settings, f, sessions) {
    const name = String((f && f.command) || settings.taskCommand || '').split(' ')[0].toLowerCase();
    const main = (s) => s.cwdExists && s.cwd && !worktreeName(s.cwd);
    const sorted = [...sessions].sort((a, b) => b.mtime - a.mtime);
    const a = name && sorted.find((s) => main(s) && s.firstCommand && s.firstCommand.toLowerCase() === name);
    if (a) return a.cwd;
    const b = sorted.find((s) => main(s) && s.task && s.task.key && s.task.sure);
    return b ? b.cwd : null;
  }

  /**
   * "From Jira" for the page: the tickets of the saved filters, minus those
   * that already have a conversation; each filter says where its button goes.
   * @param {import('@csm/core').Session[]} sessions
   * @param {import('@csm/core').Settings} settings
   * @param {(key: string) => string} rollupOf
   */
  function queueInfo(sessions, settings, rollupOf) {
    if (!settings.jiraFilters.length) return null;
    const st = readState();
    const sessionKeys = queueSessionKeys(sessions, {
      projectKeys: settings.projectKeys,
      rollup: rollupOf,
      branchesOf: cachedBranches,
      cwdsOf: cachedCwds,
    });
    // "Done in another conversation" (Today's plan): a conversation that names
    // the ticket nowhere did its work. Only while that conversation exists.
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const doneIn = {};
    for (const [key, m] of Object.entries(doneInMarks(st))) {
      const s = sessionById.get(m.id);
      if (s) doneIn[key] = { id: s.id, title: s.title };
    }
    const q = buildQueue({
      filters: settings.jiraFilters,
      results: queue.results,
      sessionKeys,
      doneIn,
      started: st.queueStarted || {},
      hidden: st.queueHidden || {},
      history: st.taskHistory || {},
      skipProjects: settings.skipProjects,
      hideStarted: settings.queueHideStarted,
      now: now(),
    });
    const byId = new Map(settings.jiraFilters.map((f) => [f.id, f]));
    // linkable: its project is one of the task keys, so a new session for it
    // is filed under it right away (a ticket of another project is not).
    const withCmd = (it) => ({
      ...it,
      command: buildFirstCommand(settings, { kind: 'filter', id: it.filter, key: it.key }, it.key),
      linkable: parseTaskInput(it.key, settings.projectKeys) === it.key,
    });
    return {
      at: queue.at || null,
      refreshing: !!queue.running,
      inMenu: settings.queueInMenu,
      hideStarted: settings.queueHideStarted,
      filters: q.filters.map((f) => {
        const conf = byId.get(f.id);
        const target = resumeTarget(conf, sessions);
        return {
          ...f,
          target: target ? { id: target.id, slug: target.projectSlug, title: target.title, cwd: target.cwd, live: !!target.live } : null,
          folder: startFolder(settings, conf, sessions),
        };
      }),
      items: q.items.map(withCmd),
      others: q.others.map(withCmd),
      members: q.members,
    };
  }

  /**
   * A ticket of a filter, as last read from Jira (null when it isn't in it):
   * what /api/queue/start accepts — only tickets Jira listed, never a key
   * from the page alone.
   * @param {string} filterId @param {string} key
   */
  function queueTicket(filterId, key) {
    const r = queue.results.get(filterId);
    return (r && Array.isArray(r.issues) && r.issues.find((i) => i.key === key)) || null;
  }

  /** The task a key rolls up into (a sub-task's parent, as Jira says). */
  const rollupOf = (key) => {
    const i = jira.issues.get(key);
    return i && i.subtask && i.parent ? i.parent.key : key;
  };

  /**
   * The /api/tasks answer.
   * @param {import('@csm/core').Session[]} sessions  the full scan
   * @param {import('@csm/core').Settings} settings
   */
  function info(sessions, settings) {
    // GitHub is set up but was never read yet (still starting, or gh fails):
    // "no PR yet" is not known.
    const prsUnread = settings.githubRepos.length > 0 && !prs.okAt;
    recordHistory(sessions);
    const finishedList = settings.finishedStatuses.map((x) => x.toLowerCase());
    const isFinished = (status) => !!status && finishedList.includes(status.toLowerCase());

    /** @type {Map<string, { keys: Set<string>, sessions: any[] }>} */
    const groups = new Map();
    for (const s of sessions) {
      const k = s.task && s.task.key;
      if (!k) continue;
      const rk = rollupOf(k);
      if (!groups.has(rk)) groups.set(rk, { keys: new Set([rk]), sessions: [] });
      const g = groups.get(rk);
      g.keys.add(k);
      g.sessions.push(s);
    }

    // Review requests from the log (written by whatever asks for a review).
    const asks = readReviewLog();
    // …and the user's own posts in the team chat, with the thread and the conversation that sent them.
    const chatState = chat ? chat.state(settings) : null;
    const posts = chatState ? chat.postsByPr(settings) : new Map();
    const byId = new Map(posts.size ? sessions.map((s) => [s.id, s]) : []);
    const asksOf = (ref) => {
      const list = asks.get(ref) || [];
      const mine = posts.get(ref);
      return mine ? mergeAsks(list, mine).map((a) => (a.post ? { ...a, post: chat.view(a.post, settings, byId) } : a)) : list;
    };
    const prList = prs.list.map((p) => (p.state === 'OPEN' ? { ...p, asks: asksOf(prRef(p.repo, p.number)) } : p));
    const skipLabels = settings.skipPrLabels.map((l) => l.toLowerCase());
    const skippedPr = (p) => (p.labels || []).some((l) => skipLabels.includes(String(l).toLowerCase()));
    const stepOpts = { now: now(), remindDays: settings.reviewRemindDays, skipLabels: settings.skipPrLabels, ...(chatState && chatState.ok ? { chat: chatState.rooms.join(' / ') } : {}) };

    // An open PR whose task has no conversation here (started elsewhere, or
    // its conversation is filed under another key) still gets a group when
    // it needs the user: comments to answer, an approval to get back, a
    // review to ask for. Not for PRs with a skipped label.
    for (const p of prList) {
      if (p.state !== 'OPEN' || !p.key || skippedPr(p)) continue;
      const rk = rollupOf(p.key);
      if (groups.has(rk)) continue;
      groups.set(rk, { keys: new Set([rk, p.key]), sessions: [], orphan: true });
    }

    const present = new Set(sessions.map((s) => s.id));
    const trashed = trashedIds();
    const history = readState().taskHistory || {};
    const tasks = {};
    // Conversations whose work is in master (the PR to master of their repo,
    // else of their task, merged), by session id. Only sure keys: a guessed
    // one may be the wrong task, and this list is offered for the trash.
    const inMasterBy = {};
    let actionable = 0;
    for (const [rk, g] of groups) {
      const own = jira.issues.get(rk);
      const child = [...g.keys].map((k) => jira.issues.get(k)).find((i) => i && i.parent && i.parent.key === rk);
      const issue = own || (child ? { key: rk, summary: child.parent.summary, status: child.parent.status, type: child.parent.type, subtask: false, parent: null, links: [] } : null);
      const status = issue ? issue.status : null;
      const finished = isFinished(status);
      // Its Jira due date, else the earliest of its unfinished sub-tasks'.
      const due = taskDue(rk, issue, g.keys, (k) => jira.issues.get(k), isFinished);
      let taskPrs = prList.filter((p) => p.key && g.keys.has(p.key) && !(g.orphan && skippedPr(p)));
      if (!taskPrs.length && !g.orphan) {
        // A follow-up task done on another task's branch (its conversation
        // worked in that task's worktree): that branch's PRs carry its code.
        // Without this, a task whose fix went out with ELS-1's PRs said "no
        // PR to master yet". Marked `via` so the page says whose they are.
        const worked = new Set();
        for (const s of g.sessions) for (const c of cachedCwds(s.file) || []) { const w = worktreeName(c); if (w) worked.add(w.toLowerCase()); }
        if (worked.size) {
          for (const p of prList) {
            const h = (p.head || '').toLowerCase();
            const w = [...worked].find((x) => h === x || h.startsWith(`${x}-`));
            if (w) taskPrs.push({ ...p, via: p.head.slice(0, w.length) });
          }
        }
      }
      const worktrees = [];
      const mains = new Set();
      if (finished) {
        for (const s of g.sessions) {
          const w = s.cwdExists ? worktreeOf(s.cwd) : null;
          if (w && w.worktree && !worktrees.includes(s.cwd)) {
            worktrees.push(s.cwd);
            if (w.main) mains.add(w.main);
          }
        }
      }
      const onBranch = (s) => !!s.taskBranch || (!!s.branch && [...g.keys].some((k) => s.branch.toUpperCase().includes(k)));
      const hasBranch = g.sessions.some(onBranch);
      let next = nextStep({ key: rk, status, prs: taskPrs, finished, worktrees, hasBranch }, settings.rules, stepOpts);
      if (next && prsUnread && NO_PR_STEPS.has(next.id)) next = null;
      if (g.orphan && !(next && PR_ONLY_STEPS.has(next.id))) continue;
      // Counted: something to do (or to ask again) on an unfinished task, and
      // comments to answer on an open PR of a finished one.
      if (next && (next.kind === 'action' || next.kind === 'remind') && (!finished || next.id === 'feedback')) actionable += 1;
      if (g.orphan) {
        // No conversation is filed under it: run the step in one whose
        // branch / folder history names the key (it did the work), newest first.
        const upper = [...g.keys];
        const names = (s) => [...(cachedBranches(s.file) || []), ...(cachedCwds(s.file) || []), s.branch || '', s.cwd || '']
          .some((x) => upper.some((k) => x.toUpperCase().includes(k)));
        const by = sessions.filter((s) => s.cwdExists && names(s)).sort((a, b) => (b.live ? 1 : 0) - (a.live ? 1 : 0) || b.mtime - a.mtime)[0] || null;
        tasks[rk] = {
          key: rk,
          keys: [...g.keys],
          issue,
          finished,
          due,
          orphan: true,
          prs: taskPrs.map(({ key, ...p }) => p),
          next,
          runIn: by ? { id: by.id, slug: by.projectSlug, cwd: by.cwd, title: by.title, live: !!by.live } : null,
          worktrees: [],
          cleanupIn: [],
          removed: [],
        };
        continue;
      }
      // Conversation to run the next step's command in: the one that did the
      // task's work — it knows the branch and the worktree, while a new
      // session in the main checkout (what the button used to start) has to
      // guess, and opened the PR from develop. Ranked: worked on a branch /
      // worktree of the task > worked in any worktree (a follow-up task done
      // on another task's branch) > running now > in the PR's repo; then the
      // newest. Only conversations whose folder still exists.
      const repoName = next && next.repo ? next.repo.split('/').pop().toLowerCase() : null;
      const inWorktree = (s) => (cachedCwds(s.file) || []).some((c) => worktreeName(c));
      const rank = (s) => (onBranch(s) ? 8 : 0) + (inWorktree(s) ? 4 : 0) + (s.live ? 2 : 0)
        + (repoName && (s.cwd || '').toLowerCase().includes(repoName) ? 1 : 0);
      const runIn = g.sessions.filter((s) => s.cwdExists)
        .map((s) => ({ s, r: rank(s) }))
        .sort((a, b) => b.r - a.r || b.s.mtime - a.s.mtime)
        .map((x) => x.s)[0] || null;
      const removed = [];
      for (const k of g.keys) removed.push(...removedOf(history[k], present, trashed));
      const master = settings.rules.masterBranch;
      for (const s of g.sessions) {
        if (!s.task || !s.task.sure) continue;
        const m = inMaster(taskPrs, master, s.cwd);
        if (m) inMasterBy[s.id] = m;
      }
      tasks[rk] = {
        key: rk,
        keys: [...g.keys],
        issue,
        finished,
        due,
        inMaster: inMaster(taskPrs, master, null),
        prs: taskPrs.map(({ key, ...p }) => p),
        hasBranch,
        next,
        runIn: runIn ? { id: runIn.id, slug: runIn.projectSlug, cwd: runIn.cwd, title: runIn.title, live: !!runIn.live } : null,
        worktrees,
        cleanupIn: [...mains],
        removed: removed.sort((a, b) => b.lastAt - a.lastAt).slice(0, 50),
      };
    }

    // Posted for review or not (the Review post filter); a finished task has nothing to post.
    if (chatState && chatState.okAt) {
      for (const t of Object.values(tasks)) if (!t.finished) t.post = postState(t.prs, { master: settings.rules.masterBranch, skipLabels: settings.skipPrLabels });
    }

    // Keys that roll up into another task, so the page groups them the same way.
    const rollup = {};
    for (const [rk, g] of groups) for (const k of g.keys) if (k !== rk) rollup[k] = rk;

    const routines = settings.routines.map((r) => {
      const mine = sessions.filter((s) => s.task && s.task.routine === r.id).sort((a, b) => b.mtime - a.mtime);
      const last = mine[0];
      return {
        id: r.id,
        label: r.label,
        command: r.commands[0],
        count: mine.length,
        last: last ? { id: last.id, slug: last.projectSlug, mtime: last.mtime, live: !!last.live, cwd: last.cwd } : null,
      };
    });

    return {
      configured: {
        keys: settings.projectKeys.length > 0,
        jira: !!settings.jiraSite,
        github: settings.githubRepos.length > 0,
      },
      jiraSite: settings.jiraSite || null,
      jira: { at: jira.at || null, error: jira.error, refreshing: !!jira.running },
      github: { at: prs.at || null, okAt: prs.okAt || null, error: prs.error, login: settings.githubLogin || null },
      chat: chatState,
      tasks,
      inMaster: inMasterBy,
      rollup,
      routines,
      finishedStatuses: settings.finishedStatuses,
      statusKinds: { inProgress: settings.rules.inProgress, merged: settings.rules.merged, inReview: settings.rules.inReview, ready: settings.rules.ready },
      taskCommand: settings.taskCommand || null,
      // For the PR summary: which PRs wait for a review (to master, no skipped label).
      prRules: { master: settings.rules.masterBranch, skipLabels: settings.skipPrLabels, remindDays: settings.reviewRemindDays },
      actionable,
      queue: queueInfo(sessions, settings, rollupOf),
    };
  }

  /** Ids of Jira's people fields (Coworkers, Tester…), read once. */
  let personFields = null;
  /**
   * Due date, priority and people of these tickets, now from Jira, for the
   * staging sheet. Empty without Jira; throws when it can't be read.
   * @param {import('@csm/core').Settings} settings @param {string[]} keys
   */
  async function ticketFacts(settings, keys) {
    const c = keys.length ? await credentials(settings) : null;
    if (!c) return new Map();
    if (!personFields) personFields = await fetchPersonFields(c).catch(() => null);
    return fetchTicketFacts(c, keys, personFields || []);
  }

  /** One issue for the Link dialog preview (cache first, else one fetch). */
  async function preview(settings, key) {
    if (jira.issues.has(key)) return jira.issues.get(key);
    const c = await credentials(settings);
    if (!c) return null;
    try {
      const got = await fetchIssues(c, [key]);
      for (const [k, v] of got) jira.issues.set(k, v);
      return got.get(key) || null;
    } catch {
      return null;
    }
  }

  /** gh install / sign-in state for Settings (cached 60s). */
  async function githubStatus() {
    if (gh.value && now() - gh.at < 60_000) return gh.value;
    if (!gh.running) {
      gh.running = ghStatus().then((v) => { gh.value = v; gh.at = now(); return v; }).finally(() => { gh.running = null; });
    }
    return gh.running;
  }

  /** A filter's name, for the settings dialog (saved site + stored token only). */
  async function filterName(settings, id) {
    const c = await credentials(settings);
    if (!c) return { ok: false, error: 'Set up the Jira site and token first.' };
    try {
      const f = await fetchFilter(c, id);
      return { ok: true, id: f.id, name: f.name };
    } catch (err) {
      return { ok: false, error: err && err.status === 404 ? `No filter ${id} (or it isn't shared with you).` : String(err && err.message ? err.message : err) };
    }
  }

  return {
    ensureFresh,
    startRead,
    info,
    rollupOf,
    /** A key's Jira issue as last read (null when not read). */
    issueOf: (key) => jira.issues.get(key) || null,
    /** Jira read state, for the plan popup. */
    jiraState: () => ({ at: jira.at || null, error: jira.error, refreshing: !!jira.running }),
    preview,
    statusOf,
    githubStatus,
    openPr,
    /** The user's PRs of one key as last read (today's plan's deploy cells). */
    prsOfKey: (key) => prs.list.filter((p) => p.key === key).map(({ key: k, ...p }) => p),
    prsForActivity,
    queueTicket,
    resumeTarget,
    startFolder,
    filterName,
    ticketFacts,
    /** Jira credentials of the saved site (null = not set up): comments are read with them. */
    jiraCred: (settings) => credentials(settings),
    /** Settings or token changed: re-read the token, refetch on next request. */
    reset() {
      cred = undefined;
      personFields = null;
      jira.at = 0;
      jira.error = null;
      jira.keysAt.clear();
      prs.at = 0;
      queue.at = 0;
      if (chat) chat.reset();
    },
  };
}
