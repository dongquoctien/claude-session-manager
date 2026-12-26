import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  configDir,
  fetchComments as coreFetchComments,
  fetchUpdated as coreFetchUpdated,
  fetchMyself as coreFetchMyself,
  searchUsers as coreSearchUsers,
  readComment as coreReadComment,
  claudeAvailable as coreClaudeAvailable,
  readByRules,
  answeredBy,
  workingDue,
  envOfText,
  envRoles,
  commentUrl,
  BAD_RESULTS,
} from '@csm/core';

/** The comments read, Claude's readings and what the user closed. */
export const COMMENTS_FILE = 'csm-jira-comments.json';
const DAY = 86400_000;
/** Comments read by Claude, questions counted, announcements: the last 14 days. */
const RECENT_DAYS = 14;
/** Tickets whose comments are read again in one pass (newest change first). */
const MAX_TICKETS = 40;
/** Comments Claude reads in one pass (one at a time, ~5s each); the rest next time. */
const MAX_READS = 25;
/** A reading that failed is tried again after this. */
const RETRY_MS = 3600_000;
/** Two passes at least this far apart, unless asked (Refresh). */
const GAP_MS = 30_000;
/** Comment text sent to the page, at most (others' words: shown as text only). */
const TEXT_MAX = 600;
/** Text kept of a comment older than RECENT_DAYS. */
const OLD_TEXT_MAX = 300;
/** People kept as "seen on your tickets". */
const MAX_PEOPLE = 80;

const ROLE_NAMES = { qa: 'QA', planner: 'Planner', decides: 'Decides', requester: 'Requester', dev: 'Dev' };

/**
 * Jira comments on the user's tasks' tickets: QA's test results and the
 * questions asked of the user, read with the Jira token (GET only) and, when
 * Task settings say so, read by Claude (`claude -p`, no tools, nothing
 * saved: core/claudeRead.js). Demand-driven like the rest: a pass runs when
 * /api/tasks is asked and a ticket's `updated` changed since its comments
 * were read (Jira's issue refresh brings it), at most every 30s. With
 * `comments.every` set, on its own clock instead: every N minutes one
 * search asks Jira when each ticket last changed, then only those are read.
 *
 * What it adds: per task `comments` (core/progress.js turns them into the
 * QA rounds of a phase and things to do), and events in the activity list
 * (activityService.add: the bell, the desktop app's notifications). The
 * first pass only takes a snapshot: nothing from before is announced.
 *
 * @param {Object} deps
 * @param {*} deps.taskService
 * @param {*} [deps.activity]
 * @param {Function} [deps.fetchComments]
 * @param {Function} [deps.fetchUpdated]
 * @param {Function} [deps.fetchMyself]
 * @param {Function} [deps.searchUsers]
 * @param {Function} [deps.readComment]
 * @param {() => boolean} [deps.claudeAvailable]
 * @param {() => number} [deps.now]
 * @param {string} [deps.file]  the store (testing)
 */
export function createCommentService(deps) {
  const taskService = deps.taskService;
  const fetchComments = deps.fetchComments || coreFetchComments;
  const fetchUpdated = deps.fetchUpdated || coreFetchUpdated;
  const fetchMyself = deps.fetchMyself || coreFetchMyself;
  const searchUsers = deps.searchUsers || coreSearchUsers;
  const readComment = deps.readComment || coreReadComment;
  const claudeAvailable = deps.claudeAvailable || coreClaudeAvailable;
  const now = deps.now || Date.now;
  const file = () => deps.file || path.join(configDir(), COMMENTS_FILE);

  /** @type {any} */
  let st = null;
  let running = null;
  let triedAt = 0;
  /** Last pass that asked Jira which tickets changed (`comments.every`). */
  let askedAt = 0;
  let lastError = null;
  /** Claude readings in progress / left for the next pass. */
  let pendingReads = 0;

  function load() {
    if (st) return st;
    try {
      const d = JSON.parse(fs.readFileSync(file(), 'utf8'));
      if (d && d.v === 1 && d.tickets && typeof d.tickets === 'object') st = d;
    } catch { /* none yet */ }
    if (!st) st = { v: 1, me: null, since: 0, tickets: {}, reads: {}, failed: {}, dismissed: {}, people: {} };
    for (const k of ['reads', 'failed', 'dismissed', 'people']) if (!st[k] || typeof st[k] !== 'object') st[k] = {};
    return st;
  }

  async function save() {
    const f = file();
    const tmp = `${f}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(st), 'utf8');
      await fsp.rename(tmp, f);
    } catch { /* the next pass writes it again */ }
  }

  /** @param {import('@csm/core').Settings} settings */
  const on = (settings) => !!(settings.jiraSite && settings.comments && settings.comments.on);

  /** The tickets worth reading: unfinished tasks with a Jira issue, newest change first. */
  function wanted(data) {
    const list = [];
    for (const t of Object.values((data && data.tasks) || {})) {
      if (t.finished || !t.issue || !/^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(t.key)) continue;
      list.push({ key: t.key, updated: t.issue.updated || null, reporter: t.issue.reporter || null, summary: t.issue.summary || '' });
    }
    return list.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || ''))).slice(0, MAX_TICKETS);
  }

  /**
   * A ticket's comments are read again when Jira says it changed (`updated`);
   * one whose `updated` is not known (a parent seen only through its
   * sub-task) on the interval: `comments.every`, else the Jira refresh.
   */
  function stale(settings, s, x) {
    const tk = s.tickets[x.key];
    if (!tk) return true;
    if (x.updated) return tk.updated !== x.updated;
    return now() - (tk.at || 0) > everyMs(settings);
  }
  /** How often comments are looked at: `comments.every`, else the Jira refresh. */
  const everyMs = (settings) => ((settings.comments && settings.comments.every) || settings.refreshMinutes) * 60_000;

  /** Someone's role for the user (Task settings), else Requester when they reported the ticket. */
  function roleOf(settings, id, reporter) {
    const p = settings.comments.people.find((x) => x.id === id);
    if (p) return p.role;
    return reporter && reporter.id === id ? 'requester' : '';
  }
  /** QA's results count; with nobody marked QA yet, anyone's do. */
  function countsAsQa(settings, id) {
    const qa = settings.comments.people.filter((p) => p.role === 'qa');
    return qa.length ? qa.some((p) => p.id === id) : true;
  }

  /**
   * Pass now (one at a time).
   * @param {import('@csm/core').Settings} settings
   * @param {any} data  taskService.info()
   * @param {{ force?: boolean, ask?: boolean, readsOnly?: boolean }} [opts]
   *   ask: Jira is asked when each ticket last changed (`comments.every`);
   *   readsOnly: only Claude's readings left from the last pass
   */
  function read(settings, data, opts = {}) {
    if (running) return running;
    triedAt = now();
    running = (async () => {
      const s = load();
      try {
        const cred = await taskService.jiraCred(settings);
        if (!cred) { lastError = null; return; }
        if (!s.me) s.me = await fetchMyself(cred);
        const list = wanted(data);
        let error = null;
        if (opts.ask || opts.force) askedAt = now();
        if (opts.ask && list.length) {
          // Its own clock: when each ticket last changed, straight from Jira
          // (the tasks' issues may be older: Jira's refresh interval).
          try {
            const upd = await fetchUpdated(cred, list.map((x) => x.key));
            for (const x of list) if (upd.get(x.key)) x.updated = upd.get(x.key);
          } catch (err) {
            error = String(err && err.message ? err.message : err);
          }
        }
        const todo = opts.readsOnly ? [] : list.filter((x) => opts.force || stale(settings, s, x));
        for (let i = 0; i < todo.length; i += 4) {
          await Promise.all(todo.slice(i, i + 4).map(async (x) => {
            try {
              const comments = await fetchComments(cred, x.key);
              s.tickets[x.key] = { updated: x.updated, at: now(), reporter: x.reporter, summary: String(x.summary).slice(0, 200), comments };
              notePeople(s, x.key, comments, x.reporter);
            } catch (err) {
              error = error || String(err && err.message ? err.message : err);
            }
          }));
        }
        // Tickets no longer wanted (finished, gone) are dropped after the 14 days.
        const keep = new Set(list.map((x) => x.key));
        for (const [k, v] of Object.entries(s.tickets)) if (!keep.has(k) && now() - (v.at || 0) > RECENT_DAYS * DAY) delete s.tickets[k];
        await readNew(settings, s, list);
        if (!s.since) s.since = now(); // the first pass: a snapshot, nothing announced
        else announce(settings, s);
        prune(s);
        lastError = error;
        await save();
      } catch (err) {
        lastError = String(err && err.message ? err.message : err);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  /** Authors of comments and reporters, with the tickets they were seen on. */
  function notePeople(s, key, comments, reporter) {
    const seen = [...comments.map((c) => c.by), ...(reporter ? [reporter] : [])];
    for (const p of seen) {
      if (!p || !p.id || (s.me && p.id === s.me.id)) continue;
      const e = s.people[p.id] || (s.people[p.id] = { name: p.name, keys: [], last: 0 });
      e.name = p.name || e.name;
      if (!e.keys.includes(key)) e.keys = [key, ...e.keys].slice(0, 30);
      e.last = now();
    }
    const ids = Object.keys(s.people);
    if (ids.length > MAX_PEOPLE) {
      ids.sort((a, b) => s.people[b].last - s.people[a].last);
      for (const id of ids.slice(MAX_PEOPLE)) delete s.people[id];
    }
  }

  /**
   * Claude reads the comments it has not read yet: other people's of the
   * last 14 days, and the user's own after a QA failure (does it ask for a
   * test again?). One at a time, at most MAX_READS a pass.
   */
  async function readNew(settings, s, list) {
    pendingReads = 0;
    if (!settings.comments.claude || !claudeAvailable()) return;
    const meId = s.me && s.me.id;
    const names = envRoles(settings.deploys ? settings.deploys.envs : [], settings.rules).names;
    const from = now() - RECENT_DAYS * DAY;
    const due = (c) => !s.reads[c.id] && c.at >= from && !(s.failed[c.id] && now() - s.failed[c.id] < RETRY_MS);
    /** Other people's comments first, then the user's own after a failure still open (known only once the others are read). */
    const collect = (ownPass) => {
      const queue = [];
      for (const x of list) {
        const tk = s.tickets[x.key];
        if (!tk) continue;
        let failOpen = false;
        for (const c of tk.comments) {
          const own = !!meId && c.by.id === meId;
          const r = s.reads[c.id];
          if (!own && r && BAD_RESULTS.has(r.result)) failOpen = true;
          if (!own && r && r.result === 'passed') failOpen = false;
          if (own !== ownPass || !due(c) || (own && !failOpen)) continue;
          queue.push({ key: x.key, summary: tk.summary, c, own, role: own ? '' : roleOf(settings, c.by.id, tk.reporter) });
        }
      }
      return queue;
    };
    let left = MAX_READS;
    const run = async (queue) => {
      for (const q of queue.slice(0, left)) {
        left -= 1;
        const r = await readComment({
          key: q.key, summary: q.summary, me: (s.me && s.me.name) || 'the developer', author: q.c.by.name,
          role: ROLE_NAMES[q.role] || '', text: q.c.text, own: q.own,
        }, { names });
        pendingReads = Math.max(0, pendingReads - 1);
        if (r) {
          const { cost, ...keep } = r;
          s.reads[q.c.id] = { ...keep, at: now() };
          delete s.failed[q.c.id];
        } else {
          s.failed[q.c.id] = now();
        }
      }
    };
    const others = collect(false);
    pendingReads = others.length;
    await run(others);
    const own = collect(true);
    pendingReads += own.length;
    await run(own);
    // What is left for the next pass (over MAX_READS).
    pendingReads = collect(false).length + collect(true).length;
  }

  /** How a comment reads: Claude's reading, else the rules (Claude off, missing, or failed). null = Claude has not read it yet. */
  function readingOf(settings, s, c, tk) {
    const r = s.reads[c.id];
    if (r) return r;
    const meId = s.me && s.me.id;
    const rules = () => readByRules(c, { meId, qa: roleOf(settings, c.by.id, tk.reporter) === 'qa', own: !!meId && c.by.id === meId });
    if (!settings.comments.claude || !claudeAvailable() || s.failed[c.id]) return rules();
    return now() - c.at > RECENT_DAYS * DAY ? rules() : null;
  }

  /** Events for new comments (after the first pass), once a reading is there. */
  function announce(settings, s) {
    if (!deps.activity) return;
    const meId = s.me && s.me.id;
    const events = [];
    const from = Math.max(s.since, now() - RECENT_DAYS * DAY);
    for (const [key, tk] of Object.entries(s.tickets)) {
      const answered = answeredBy(tk.comments, meId);
      for (const c of tk.comments) {
        if (c.at <= from || (meId && c.by.id === meId) || answered.has(c.id)) continue;
        const r = readingOf(settings, s, c, tk);
        if (!r) continue;
        const qa = countsAsQa(settings, c.by.id);
        let kind = null;
        if (qa && BAD_RESULTS.has(r.result)) kind = 'qaFail';
        else if (r.ask === 'me' || (r.how === 'rules' && r.replied)) kind = 'jiraAsk';
        else if (qa && r.result === 'passed') kind = 'qaPass';
        else if (meId && c.mentions.includes(meId)) kind = 'jiraMention';
        if (!kind) continue;
        const role = roleOf(settings, c.by.id, tk.reporter);
        events.push({
          id: `jira:${c.id}`,
          kind,
          key,
          title: tk.summary || '',
          by: c.by.name,
          role: ROLE_NAMES[role] || '',
          at: c.at,
          text: r.summary || c.text.replace(/\s+/g, ' ').slice(0, 300),
          ai: r.how === 'claude',
          result: r.result,
          env: r.env || null,
          due: kind === 'jiraAsk' ? workingDue(c.at, settings.comments.replyHours) : null,
          url: commentUrl(settings.jiraSite, key, c.id),
          mine: true,
          jira: true,
        });
      }
    }
    if (events.length) deps.activity.add(events);
  }

  function prune(s) {
    const from = now() - 60 * DAY;
    const old = now() - RECENT_DAYS * DAY;
    const live = new Set();
    for (const tk of Object.values(s.tickets)) {
      for (const c of tk.comments) {
        live.add(c.id);
        // Older comments only count for who answered when and the QA rounds
        // (their readings are kept apart): a line of their text is enough.
        if (c.at < old && c.text.length > OLD_TEXT_MAX) c.text = c.text.slice(0, OLD_TEXT_MAX);
      }
    }
    for (const part of ['reads', 'failed', 'dismissed']) {
      for (const [id, v] of Object.entries(s[part])) {
        const at = typeof v === 'number' ? v : v && v.at;
        if (!live.has(id) && (!at || at < from)) delete s[part][id];
      }
    }
  }

  /**
   * A pass when a ticket changed (its Jira `updated`), or nothing was read
   * yet; at most every 30s. With `comments.every`: every N minutes, Jira
   * asked which tickets changed. In the background.
   * @param {import('@csm/core').Settings} settings @param {any} data
   */
  function maybeRead(settings, data) {
    if (!on(settings) || running || now() - triedAt < GAP_MS) return;
    const s = load();
    if (settings.comments.every) {
      if (!s.since || now() - askedAt >= everyMs(settings)) read(settings, data, { ask: true }).catch(() => {});
      else if (pendingReads > 0) read(settings, data, { readsOnly: true }).catch(() => {});
      return;
    }
    const list = wanted(data);
    const changed = !s.since || list.some((x) => stale(settings, s, x));
    // Claude readings left from the last pass, or one to try again.
    if (changed || pendingReads > 0) read(settings, data).catch(() => {});
  }

  /** Read now (Refresh): every ticket's comments again, at most every 15s. */
  function refresh(settings, data) {
    if (running) return running;
    if (now() - triedAt < 15_000) return Promise.resolve();
    return read(settings, data, { force: true });
  }

  /**
   * Adds `comments` to the tasks of an /api/tasks answer: other people's
   * comments with Claude's reading, which are questions still to answer,
   * the QA results in order, and whether the task's conversation is already
   * fixing the last failure.
   * @param {any} data  taskService.info()
   * @param {import('@csm/core').Settings} settings
   * @param {import('@csm/core').Session[]} sessions
   */
  function attach(data, settings, sessions) {
    if (!on(settings)) return data;
    const s = load();
    const meId = s.me && s.me.id;
    const names = envRoles(settings.deploys ? settings.deploys.envs : [], settings.rules).names;
    const from = now() - RECENT_DAYS * DAY;
    const byId = new Map((sessions || []).map((x) => [x.id, x]));
    for (const t of Object.values(data.tasks || {})) {
      const tk = s.tickets[t.key];
      if (!tk || t.finished) continue;
      const answered = answeredBy(tk.comments, meId);
      const out = [];
      const rounds = [];
      const own = [];
      for (const c of tk.comments) {
        const mine = !!meId && c.by.id === meId;
        const r = readingOf(settings, s, c, tk);
        if (mine) {
          own.push({ at: c.at, retest: !!(r && r.retest) });
          continue;
        }
        const role = roleOf(settings, c.by.id, tk.reporter);
        const qa = countsAsQa(settings, c.by.id);
        const env = (r && r.env) || envOfText(c.text, names);
        const answeredAt = answered.get(c.id) || null;
        const dismissed = !!s.dismissed[c.id];
        const asks = !!r && (r.ask === 'me' || (r.how === 'rules' && r.replied));
        let state = 'none';
        if (asks && !answeredAt && !dismissed && c.at >= from) state = 'ask';
        else if (answeredAt && (asks || (r && BAD_RESULTS.has(r.result)))) state = 'answered';
        else if (!r) state = 'reading';
        const item = {
          id: c.id,
          by: c.by.name,
          role: ROLE_NAMES[role] || '',
          qa: role === 'qa',
          at: c.at,
          env,
          result: r ? r.result : null,
          ask: r ? r.ask : null,
          ai: !!r && r.how === 'claude',
          rules: !!r && r.how === 'rules',
          replied: !!r && !!r.replied,
          mentions: !!meId && c.mentions.includes(meId),
          summary: (r && r.summary) || '',
          text: c.text.slice(0, TEXT_MAX),
          answeredAt,
          dismissed,
          state,
          due: state === 'ask' ? workingDue(c.at, settings.comments.replyHours) : null,
          url: commentUrl(settings.jiraSite, t.key, c.id),
        };
        out.push(item);
        if (qa && r && r.result && r.result !== 'none') rounds.push(item);
      }
      // The user asking for a test again after a result: when, per result.
      for (const x of rounds) {
        const next = own.find((o) => o.at > x.at && o.retest);
        x.retestAt = next ? next.at : null;
      }
      const lastBad = [...rounds].reverse().find((x) => BAD_RESULTS.has(x.result)) || null;
      const run = t.runIn && byId.get(t.runIn.id);
      const live = run && run.live;
      const fixing = !!(lastBad && live && live.status === 'busy' && live.promptedAt && live.promptedAt > lastBad.at);
      t.comments = {
        at: tk.at || null,
        n: out.length,
        open: out.filter((x) => x.state === 'ask').length,
        list: out.reverse().slice(0, 30),
        rounds: rounds.map(({ text, ...x }) => x),
        fixing,
        me: !!meId,
      };
    }
    data.comments = { on: true, at: lastAt(s), every: everyMs(settings) / 60_000, error: lastError, reading: !!running, pending: pendingReads, claude: settings.comments.claude && claudeAvailable() };
    return data;
  }

  function lastAt(s) {
    let at = 0;
    for (const tk of Object.values(s.tickets)) at = Math.max(at, tk.at || 0);
    return at || null;
  }

  /**
   * "No answer needed" on a comment (or taken back): only an id of someone
   * else's comment the store holds.
   * @param {string} id @param {boolean} [undo]
   */
  async function dismiss(id, undo = false) {
    const s = load();
    const meId = s.me && s.me.id;
    const known = Object.values(s.tickets).some((tk) => tk.comments.some((c) => c.id === id && c.by.id !== meId));
    if (!known) return false;
    if (undo) delete s.dismissed[id];
    else s.dismissed[id] = now();
    await save();
    return true;
  }

  /**
   * People seen on the user's tickets (comment authors, reporters), with the
   * role set in Task settings; or, with `q`, people of the Jira site by name.
   * @param {import('@csm/core').Settings} settings @param {string} [q]
   */
  async function people(settings, q) {
    const s = load();
    if (q) {
      const cred = await taskService.jiraCred(settings);
      if (!cred) return { people: [], error: 'Set up the Jira site and token first.' };
      const found = await searchUsers(cred, q);
      return { people: found.filter((p) => !(s.me && p.id === s.me.id)).map((p) => ({ ...p, n: (s.people[p.id] && s.people[p.id].keys.length) || 0, role: roleOf(settings, p.id, null) })) };
    }
    const list = Object.entries(s.people).map(([id, p]) => ({ id, name: p.name, n: p.keys.length, role: roleOf(settings, id, null) }));
    for (const p of settings.comments.people) if (!s.people[p.id]) list.push({ id: p.id, name: p.name, n: 0, role: p.role });
    list.sort((a, b) => (b.role ? 1 : 0) - (a.role ? 1 : 0) || b.n - a.n || a.name.localeCompare(b.name));
    return { people: list, me: s.me ? s.me.name : null, at: lastAt(s) };
  }

  return { on, read, refresh, maybeRead, attach, dismiss, people, isRunning: () => !!running };
}
