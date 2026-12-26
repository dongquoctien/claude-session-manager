import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  configDir,
  diffActivity,
  pruneEvents,
  notifyKind,
  probeActivity as coreProbeActivity,
  fetchReviewedPrs as coreFetchReviewedPrs,
} from '@csm/core';

/** Where the events and the last snapshot are kept (last 14 days). */
export const ACTIVITY_FILE = 'csm-github-activity.json';
/** Text of other people's comments sent to the page: one line, this long at most. */
const TEXT_MAX = 300;

/**
 * GitHub activity: what other people did on the user's PRs and on the PRs
 * they reviewed (core/ghActivity.js finds it). Demand-driven like the chatter:
 * a check runs only when a page or the floating button asks
 * (GET /api/activity) and the last one is older than the interval in Task
 * settings — no client, no gh calls.
 *
 * A check: one cheap probe (~5 rate-limit points: per PR only counts and the
 * head commit); the user's open PRs are read again only when theirs changed
 * (taskService, sized to what the user has), the reviewed PRs only when
 * theirs did. GitHub allows 5,000 points an hour; the full open search alone
 * costs 208.
 *
 * @param {Object} deps
 * @param {*} deps.taskService
 * @param {Function} [deps.probeActivity]
 * @param {Function} [deps.fetchReviewedPrs]
 * @param {() => number} [deps.now]
 * @param {string} [deps.file]  the store (testing)
 */
export function createActivityService(deps) {
  const taskService = deps.taskService;
  const probe = deps.probeActivity || coreProbeActivity;
  const fetchReviewed = deps.fetchReviewedPrs || coreFetchReviewedPrs;
  const now = deps.now || Date.now;
  const file = () => deps.file || path.join(configDir(), ACTIVITY_FILE);

  /**
   * me: the account the snapshot is of; at: the last check that worked;
   * fp: fingerprints of the last probe; snap: core diffActivity's snapshot.
   * @type {{ v: 1, me: string|null, at: number, seq: number, fp: any, snap: any, events: any[] }|null}
   */
  let st = null;
  /** The reviewed PRs as last read (memory only: after a restart they are read again when they change). */
  let reviewed = null;
  let running = null;
  let triedAt = 0;
  let lastError = null;

  function load() {
    if (st) return st;
    try {
      const d = JSON.parse(fs.readFileSync(file(), 'utf8'));
      if (d && d.v === 1 && Array.isArray(d.events)) {
        st = { v: 1, me: typeof d.me === 'string' ? d.me : null, at: Number(d.at) || 0, seq: Number(d.seq) || 0, fp: d.fp || null, snap: d.snap || null, events: d.events };
      }
    } catch { /* none yet, or unreadable: start over */ }
    if (!st) st = { v: 1, me: null, at: 0, seq: 0, fp: null, snap: null, events: [] };
    return st;
  }

  async function save() {
    const f = file();
    const tmp = `${f}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(st), 'utf8');
      await fsp.rename(tmp, f);
    } catch { /* the next check writes it again */ }
  }

  const sameMap = (a, b) => {
    const ka = Object.keys(a || {});
    return ka.length === Object.keys(b || {}).length && ka.every((k) => b[k] === a[k]);
  };
  const sameSet = (a, b) => {
    const x = new Set(a || []);
    return x.size === new Set(b || []).size && (b || []).every((v) => x.has(v));
  };

  /**
   * One check now (one at a time).
   * @param {import('@csm/core').Settings} settings
   */
  function check(settings) {
    if (running) return running;
    triedAt = now();
    running = (async () => {
      const s = load();
      try {
        if (!settings.githubRepos.length) { lastError = null; return; }
        const login = settings.githubLogin || null;
        const p = await probe({ repos: settings.githubRepos, login });
        if (!p.ok) { lastError = p.error || 'gh failed'; return; }
        if (!p.me) { lastError = 'gh did not say which account it is'; return; }
        // Another account: start over (its first check only takes a snapshot).
        if (!s.me || s.me.toLowerCase() !== p.me.toLowerCase()) {
          Object.assign(s, { me: p.me, at: 0, fp: null, snap: null, events: [] });
          reviewed = null;
        }
        const fp = s.fp || {};
        let error = null;

        // The user's PRs: read again only if the probe saw a change.
        const wereOpen = Object.keys(fp.mine || {});
        const left = wereOpen.some((ref) => !(ref in p.mine));
        const mineChanged = !s.fp || !sameMap(fp.mine, p.mine);
        const first = Math.min(100, (p.mineCount || 0) + 10);
        const mine = await taskService.prsForActivity(settings, { full: left, open: mineChanged && !left, first });
        if (mine.error) error = mine.error;
        const mineOk = !!mine.okAt && !mine.error;

        // The PRs the user reviewed: the same.
        const revChanged = !s.fp || !reviewed || !sameMap(fp.rev, p.rev) || !sameSet(fp.revMerged, p.revMerged);
        let revOk = true;
        if (revChanged) {
          const r = await fetchReviewed({ repos: settings.githubRepos, projectKeys: settings.projectKeys, login, first: Math.min(50, (p.revCount || 0) + 5) });
          if (r.ok) reviewed = r.prs;
          else { revOk = false; error = error || r.error || 'gh failed'; }
        }

        const t = now();
        const { snap, events } = diffActivity(s.snap, { mine: mine.okAt ? mine.list : null, reviewed: revOk ? reviewed : null }, { me: p.me, now: t, skipLabels: settings.skipPrLabels });
        for (const e of events.reverse()) e.seq = ++s.seq; // oldest first, so the newest gets the highest number
        s.events = pruneEvents([...events, ...s.events], t);
        s.snap = snap;
        s.at = t;
        // A part that failed keeps its old fingerprints: it is read again next time.
        s.fp = {
          mine: mineOk ? p.mine : fp.mine || null,
          rev: revOk ? p.rev : fp.rev || null,
          revMerged: revOk ? p.revMerged : fp.revMerged || null,
        };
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

  /** "Check now": at most every 15 seconds (a check in progress is waited for). */
  function checkSoon(settings) {
    if (running) return running;
    if (now() - triedAt < 15_000) return Promise.resolve();
    return check(settings);
  }

  /** A check when the last one is older than the interval (in the background). */
  function maybeCheck(settings) {
    if (running || !settings.githubRepos.length) return;
    if (now() - triedAt < settings.activity.every * 60_000) return;
    check(settings).catch(() => {});
  }

  /**
   * The list for the page / the floating button. Events of a kind switched
   * off for the list are not sent; `toast` = a Windows notification is
   * wanted for it (Task settings).
   * @param {import('@csm/core').Settings} settings
   * @param {{ summary?: boolean }} [opts]
   */
  function view(settings, opts = {}) {
    const s = load();
    const a = settings.activity;
    const master = settings.rules.masterBranch;
    const toastOf = (e) => !!a.notify[notifyKind(e, master) || ''];
    const listed = (e) => a.list[e.kind] !== false;
    const list = s.events.filter(listed);
    // The summary (the desktop app's notifications) also has the kinds
    // switched off in the list but on for Windows: `listed: false`.
    const shown = opts.summary ? s.events.filter((e) => listed(e) || toastOf(e)).slice(0, 30) : list;
    const out = shown.map((e) => ({
      ...e,
      text: String(e.text || '').slice(0, TEXT_MAX),
      ...(e.quote ? { quote: String(e.quote).slice(0, TEXT_MAX) } : {}),
      read: !!e.read,
      toast: toastOf(e),
      ...(opts.summary ? { listed: listed(e) } : {}),
    }));
    return {
      // Jira comments land here too (commentService.js): on with Jira alone.
      configured: settings.githubRepos.length > 0 || !!(settings.jiraSite && settings.comments && settings.comments.on),
      me: s.me,
      at: s.at || null,
      every: a.every,
      checking: !!running,
      error: lastError,
      seq: s.seq,
      unread: list.filter((e) => !e.read).length,
      events: out,
    };
  }

  /**
   * Mark events read: ids of events in the list, or all of them.
   * @param {{ ids?: string[], all?: boolean }} body
   */
  async function markRead(body) {
    const s = load();
    let n = 0;
    const ids = body.all === true ? null : new Set((Array.isArray(body.ids) ? body.ids : []).filter((x) => typeof x === 'string').slice(0, 200));
    for (const e of s.events) {
      if (!e.read && (!ids || ids.has(e.id))) { e.read = true; n++; }
    }
    if (n) await save();
    return n;
  }

  /**
   * Events found elsewhere (deployService: a reset took a ticket out of a
   * branch), numbered after the rest so the desktop app notifies them too.
   * An id already in the list is not added again.
   * @param {any[]} events
   */
  function add(events) {
    const s = load();
    const have = new Set(s.events.map((e) => e.id));
    const fresh = (events || []).filter((e) => e && typeof e.id === 'string' && !have.has(e.id));
    if (!fresh.length) return 0;
    for (const e of fresh) e.seq = ++s.seq;
    s.events = pruneEvents([...fresh, ...s.events], now());
    save();
    return fresh.length;
  }

  return { check, checkSoon, maybeCheck, view, markRead, add, isRunning: () => !!running };
}
