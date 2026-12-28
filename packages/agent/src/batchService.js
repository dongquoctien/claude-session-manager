import {
  readState,
  updateState,
  buildBatchCommand,
  threadIdOf,
  fetchPrFacts as coreFetchPrFacts,
  postGates,
  askGates,
  prRef,
  MAX_BATCH,
} from '@csm/core';

/** Watched tickets are forgotten after this long. */
const WATCH_DAYS = 45;
const DAY = 86400_000;
const ACTIONS = ['post', 'askQa'];

/**
 * Several tasks at once (the list's "Select tasks"): post their release PRs
 * for review, ask QA to test them, watch them. One command for all of them,
 * built from the settings (core/settings.js buildBatchCommand): the page only
 * names keys of tasks it was shown and choices. csm posts nothing itself.
 *
 * @param {Object} deps
 * @param {() => any} deps.tasks    the last /api/tasks answer (null: none yet)
 * @param {*} deps.activity
 * @param {Function} [deps.fetchPrFacts]
 * @param {() => number} [deps.now]
 */
export function createBatchService(deps) {
  const now = deps.now || Date.now;
  const fetchPrFacts = deps.fetchPrFacts || coreFetchPrFacts;

  /** The tasks these keys name, in that order; unknown ones are left out. */
  function pick(keys) {
    const all = (deps.tasks() || {}).tasks || {};
    return [...new Set((Array.isArray(keys) ? keys : []).filter((k) => typeof k === 'string'))].slice(0, 50).map((k) => (Object.hasOwn(all, k) ? all[k] : null)).filter(Boolean);
  }

  /** What each ticked task still needs, for the dialog. */
  async function info(settings, body) {
    const list = pick(body.keys);
    if (body.action === 'post') {
      const prs = list.flatMap((t) => t.prs.filter((p) => p.base === settings.rules.masterBranch && p.state === 'OPEN' && !p.via));
      let facts = new Map();
      let error = null;
      try { facts = await fetchPrFacts(prs, { base: settings.rules.masterBranch, login: settings.githubLogin || null }); } catch (err) { error = String(err && err.message ? err.message : err); }
      // What the command has a place for: the dialog offers only that.
      const tpl = settings.batch.post || settings.rules.commands.prPost || '';
      const takes = { rebase: tpl.includes('{rebase}'), where: /\{(where|thread)\}/.test(tpl) };
      return { max: MAX_BATCH, error, takes, items: list.map((t) => postGates(t, facts, settings, { pending: !!((deps.tasks() || {}).deploys || {}).refreshing })) };
    }
    return { max: MAX_BATCH, error: null, items: list.map((t) => askGates(t, body.env, [...settings.rules.ready, ...settings.rules.released])) };
  }

  /**
   * The command of a choice (shown in the dialog, and run by start).
   * @returns {{ command: string|null, thread: string|null, error: string|null, keys: string[] }}
   */
  function command(settings, body) {
    const keys = pick(body.keys).map((t) => t.key);
    const none = (error) => ({ command: null, thread: null, error, keys });
    if (!ACTIONS.includes(body.action)) return none('Unknown action');
    if (!keys.length) return none('Tick a ticket first.');
    if (keys.length > MAX_BATCH) return none(`At most ${MAX_BATCH} tickets in one go.`);
    let thread = null;
    if (body.action === 'post' && body.where === 'thread' && typeof body.thread === 'string' && body.thread.trim()) {
      thread = threadIdOf(body.thread);
      if (!thread) return none('No thread id in that link.');
    }
    const c = buildBatchCommand(settings, {
      id: body.action, keys, env: typeof body.env === 'string' ? body.env : undefined, rebase: body.rebase === true, room: body.where === 'room', thread,
    });
    if (!c) return none(body.action === 'post' ? 'Set the command that asks for a review in Task settings › Next step.' : 'Set the command that asks QA in Task settings › Deploys.');
    return { command: c, thread, error: null, keys };
  }

  /** The conversation the last batch of this kind ran in, while it is still here. */
  function lastSession(action, sessions) {
    const r = (readState().batchRun || {})[action];
    const s = r && sessions.find((x) => x.id === r.id && x.cwdExists);
    return s ? { id: s.id, slug: s.projectSlug, title: s.title, live: !!s.live, at: r.at } : null;
  }
  const started = (action, id) => updateState((st) => {
    st.batchRun = { ...(st.batchRun && typeof st.batchRun === 'object' ? st.batchRun : {}), [action]: { id, at: now() } };
  });

  /** Watch these tickets (or stop): told when they are ready to release. */
  function watch(settings, keys, on) {
    const list = pick(keys);
    return updateState((st) => {
      const w = st.watch && typeof st.watch === 'object' ? st.watch : {};
      const ready = [];
      for (const t of list) {
        if (!on) { delete w[t.key]; continue; }
        if (isReady(settings, t)) { ready.push(t.key); continue; }
        w[t.key] = { at: now() };
      }
      st.watch = w;
      return { watching: Object.keys(w), ready };
    });
  }
  const isReady = (settings, t) => !!(t.issue && t.issue.status) && [...settings.rules.ready, ...settings.rules.released, ...settings.finishedStatuses].some((x) => x.toLowerCase() === t.issue.status.toLowerCase());

  /**
   * After every /api/tasks: mark the watched tasks, and tell the ones that
   * became ready (kind `ready`: the bell and a Windows notification).
   */
  function attach(data, settings) {
    const w = readState().watch;
    if (!w || typeof w !== 'object') return;
    const gone = [];
    const events = [];
    for (const [key, x] of Object.entries(w)) {
      const t = data.tasks[key];
      if (!t) { if (!(x.at > now() - WATCH_DAYS * DAY)) gone.push(key); continue; }
      if (!isReady(settings, t)) { t.watched = true; continue; }
      gone.push(key);
      const pr = (t.prs || []).find((p) => p.base === settings.rules.masterBranch && p.state === 'OPEN');
      events.push({
        id: `ready:${key}:${x.at}`, kind: 'ready', sub: null, mine: true, repo: pr ? pr.repo : '', number: pr ? pr.number : 0,
        title: t.issue.summary || '', prUrl: pr ? pr.url || '' : '', base: settings.rules.masterBranch, key, author: null, by: null,
        at: now(), seenAt: now(), url: pr ? pr.url || '' : '', text: t.issue.status, loc: '', blocking: false, count: 1, changesUrl: null,
      });
    }
    if (events.length) deps.activity.add(events);
    if (gone.length) updateState((st) => { for (const k of gone) if (st.watch) delete st.watch[k]; }).catch(() => {});
  }

  return { info, command, lastSession, started, watch, attach };
}
