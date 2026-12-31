import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  configDir,
  keyFinder,
  keyDates,
  ancestorsIn,
  workflowsOf,
  envCell,
  prodCell,
  droppedKeys,
  branchRef,
  worstState,
  aheadOfReset,
  buildFirstCommand,
  deployReader as coreDeployReader,
  LOST_KEEP_DAYS,
  envRoles,
  matchWork,
  isThere,
  workBranchesOf,
  isQuiet,
  neededWorkflows,
  serviceName,
  readState,
  updateState,
} from '@csm/core';

/** Kept between runs: heads, resets, keys of builds, what the release builds hold. */
export const DEPLOYS_FILE = 'csm-deploys.json';
const DAY = 86400_000;
/** Builds off the branch whose keys are kept. */
const MAX_BUILDS = 300;
/** Work branches (by head) and commits whose changed files are kept. */
const MAX_WORK = 150;
const MAX_CFILES = 600;
/** Questions about a commit's files in one read: the rest next time. */
const MAX_FILE_CALLS = 40;
/** A fix that reached an environment is told when its deploy is this recent. */
const FIX_TELL_MS = 2 * 3600_000;

/**
 * Deploys (Task settings › Deploys): is each task's work on each
 * environment, and did a reset take it out? See core/deploys.js for how.
 *
 * On demand like the staging sheet: a page showing its tasks asks for a read
 * when the last one is older than `deploys.every` minutes. A read: the heads
 * of the environments' branches (1 point); a branch's commits only when its
 * head moved (1 point a page); its force pushes only then too; the deploy
 * runs of each environment (one REST call each); the commits of a build made
 * off the branch once (kept).
 *
 * The release branch is not reset, and a deploy run builds the head of its
 * branch when it starts (a dispatch, a push): a PR merged into it before a
 * run was created is in that build, one merged after is not. No question
 * to GitHub for it.
 *
 * Is ALL of the work there (core/envCommits.js)? Each task's work branch (the
 * head of its open PR to the release branch) is read once per head and its
 * commits looked up in the environment's branch: a fix pushed after QA's
 * report that nobody merged there makes the cell `behind`. Asked only for the
 * environment the task is tested on now.
 *
 * Notifications: a reset that took a ticket out of a branch while it is
 * still being tested goes to the GitHub activity list (kind `reset`), so the
 * desktop app shows it like the rest. So does a fix whose deploy to the
 * environment just finished (kind `fixOn`): QA can be asked again.
 *
 * @param {Object} deps
 * @param {*} [deps.activity]        activityService (add)
 * @param {Function} [deps.deployReader]
 * @param {() => number} [deps.now]
 * @param {string} [deps.file]
 */
export function createDeployService(deps = {}) {
  const reader = deps.deployReader || coreDeployReader;
  const now = deps.now || Date.now;
  const file = () => deps.file || path.join(configDir(), DEPLOYS_FILE);

  /** @type {any} */
  let st = null;
  /** Memory only: per branch its commits the release branch doesn't have; per branch its deploy runs. */
  const branches = new Map();
  const runsOf = new Map();
  /** Memo: keys of a branch / of a build on it. */
  const memo = new Map();
  let running = null;
  let triedAt = 0;
  let lastError = null;
  /** Last attach: the branch each task's "merge it again" step is for. */
  let remergeOf = new Map();
  /** Last attach: the work branches of the tasks, by head commit. */
  let want = new Map();
  let working = null;
  let workTriedAt = 0;

  function load() {
    if (st) return st;
    try {
      const d = JSON.parse(fs.readFileSync(file(), 'utf8'));
      if (d && d.v === 1) st = d;
    } catch { /* none yet */ }
    if (!st) st = { v: 1 };
    for (const k of ['heads', 'pushSeen', 'resets', 'lost', 'builds', 'work', 'cfiles', 'behind']) if (!st[k] || typeof st[k] !== 'object') st[k] = {};
    st.at = Number(st.at) || 0;
    // Each branch's commits as last read: a restart doesn't read them again
    // while the branch's head is the same.
    const saved = st.commits && typeof st.commits === 'object' ? st.commits : {};
    delete st.commits;
    for (const [bref, b] of Object.entries(saved)) {
      if (!b || typeof b.head !== 'string' || !Array.isArray(b.c2) || branches.has(bref)) continue;
      branches.set(bref, {
        head: b.head, at: Number(b.at) || 0, truncated: !!b.truncated,
        commits: b.c2.filter(Array.isArray).map(unpack),
      });
    }
    return st;
  }
  const pack = (c) => [c.oid, c.msg, c.at, c.au || 0, c.diff || '', ...(c.parents || [])];
  const unpack = ([oid, msg, at, au, diff, ...parents]) => ({ oid: String(oid), msg: String(msg || ''), at: Number(at) || 0, au: Number(au) || 0, diff: String(diff || ''), parents: parents.map(String) });
  let saving = Promise.resolve();
  function save() {
    const f = file();
    const tmp = `${f}.${process.pid}.tmp`;
    const commits = {};
    for (const [bref, b] of branches) commits[bref] = { head: b.head, at: b.at, truncated: b.truncated, c2: b.commits.map(pack) };
    const body = JSON.stringify({ ...st, commits });
    saving = saving.then(() => fsp.writeFile(tmp, body, 'utf8').then(() => fsp.rename(tmp, f))).catch(() => {});
    return saving;
  }
  /** Keep the newest `max` entries of a map whose values have a time (`t` / `at`), or the last added. */
  function cap(obj, max) {
    const ks = Object.keys(obj);
    if (ks.length <= max) return;
    const t = (v) => (v && typeof v === 'object' ? v.t || v.at || 0 : 0);
    ks.sort((a, b) => t(obj[a]) - t(obj[b]));
    for (const k of ks.slice(0, ks.length - max)) delete obj[k];
  }

  /** A call whose failure only loses its own answer (a commit GitHub no longer has): null. */
  const soft = async (fn) => { try { return await fn(); } catch { return null; } };

  const on = (settings) => settings.deploys.envs.length > 0 && settings.githubRepos.length > 0;
  const releaseOf = (settings) => settings.rules.masterBranch;

  /**
   * One read now (one at a time).
   * @param {import('@csm/core').Settings} settings
   */
  function read(settings) {
    if (running) return running;
    triedAt = now();
    running = (async () => {
      const s = load();
      try {
        if (!on(settings)) { lastError = null; return; }
        const master = releaseOf(settings);
        const finder = keyFinder(settings.projectKeys);
        const r = await reader({ repos: settings.githubRepos, login: settings.githubLogin || null });
        if (r.error) { lastError = r.error; return; }
        const envs = settings.deploys.envs;
        const temp = envs.filter((e) => e.branch !== master);
        const list = settings.githubRepos.flatMap((repo) => temp.map((e) => ({ repo, branch: e.branch })));
        const heads = list.length ? await r.heads(list) : new Map();
        const t = now();
        // A branch no longer listed (settings changed) is forgotten.
        const listed = new Set(list.map((x) => branchRef(x.repo, x.branch)));
        for (const bref of [...branches.keys()]) if (!listed.has(bref)) branches.delete(bref);

        // Per repo side by side; inside a repo one call at a time.
        await Promise.all(settings.githubRepos.map(async (repo) => {
          // The deploy runs meanwhile (one REST call per environment).
          const runsRead = Promise.all(envs.filter((e) => e.workflows.length).map(async (e) => {
            runsOf.set(branchRef(repo, e.branch), workflowsOf(await r.runs(repo, e.branch), e.workflows));
          }));
          for (const e of temp) {
            const bref = branchRef(repo, e.branch);
            const oid = heads.get(bref);
            if (!oid) { branches.delete(bref); continue; }
            const cur = branches.get(bref);
            if (!cur || cur.head !== oid) {
              const c = await r.compare(repo, master, e.branch);
              if (c) branches.set(bref, { head: oid, commits: c.commits, truncated: c.truncated, at: t });
            }
            const b = branches.get(bref);
            const present = b ? branchKeys(bref, finder).keys : {};
            // A new head: was it a reset? What did it drop?
            if (s.heads[bref] !== oid && b) {
              const pushes = await r.forcePushes(repo, e.branch);
              const first = !(bref in s.pushSeen);
              const seen = first ? t - LOST_KEEP_DAYS * DAY : s.pushSeen[bref];
              const fresh = pushes.filter((p) => p.at > seen).slice(0, first ? 1 : 3);
              for (const p of fresh) {
                const dropped = await soft(() => r.compare(repo, e.branch, p.before));
                if (!dropped) continue;
                const lost = (s.lost[bref] = s.lost[bref] || {});
                for (const [k, v] of Object.entries(droppedKeys(dropped.commits, present, finder))) {
                  // A reset found at the first read is announced only if it is recent.
                  if (!lost[k]) lost[k] = { at: p.at, by: p.by, since: v.since, ann: first && p.at < t - 12 * 3600_000 };
                }
                if (!s.resets[bref] || s.resets[bref].at < p.at) s.resets[bref] = { at: p.at, by: p.by };
              }
              s.pushSeen[bref] = Math.max(first ? 0 : seen, pushes.length ? pushes[0].at : 0);
              s.heads[bref] = oid;
            }
            // Merged again: not lost any more.
            const lost = s.lost[bref];
            if (lost) for (const k of Object.keys(lost)) if (k in present || lost[k].at < t - LOST_KEEP_DAYS * DAY) delete lost[k];
          }
          await runsRead;
          for (const e of temp) {
            if (!e.workflows.length) continue;
            const bref = branchRef(repo, e.branch);
            // A build made from a commit the branch doesn't have (any more):
            // its own commits, once.
            const b = branches.get(bref);
            for (const w of runsOf.get(bref) || []) {
              const sha = w.ok && w.ok.sha;
              if (!sha || s.builds[sha]) continue;
              // On the branch now: kept from there, for after its next reset.
              const anc = b ? ancestorsIn(b.commits, sha) : [];
              if (anc.length) { s.builds[sha] = { t, k: keyDates(anc, finder) }; continue; }
              const c = await soft(() => r.compare(repo, master, sha));
              if (c) s.builds[sha] = { t, k: keyDates(c.commits, finder) };
            }
          }
        }));
        await readWork(settings, r);
        cap(s.builds, MAX_BUILDS);
        s.at = t;
        lastError = null;
        await save();
      } catch (err) {
        lastError = String(err && err.message ? err.message : err);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  /** Run `fn` over a list, a few at a time. */
  async function pool(list, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) await fn(list[i++]); }));
  }

  /**
   * The work branches the last attach asked for: their commits (once per
   * head), what they change (when services are set up), and the files of the
   * commits an environment lacks (a progress note is not a missing fix).
   */
  async function readWork(settings, r) {
    const s = load();
    const master = releaseOf(settings);
    const services = settings.deploys.services;
    const list = [...want.entries()].map(([sha, x]) => ({ sha, ...x }));
    await pool(list, 5, async ({ sha, repo }) => {
      if (!s.work[sha]) {
        const c = await soft(() => r.compare(repo, master, sha));
        if (!c) return;
        s.work[sha] = { t: now(), c: c.truncated ? null : c.commits.map(pack) };
      }
      const w = s.work[sha];
      w.t = now();
      if (services.length && w.c && w.f === undefined) w.f = r.files ? await soft(() => r.files(repo, master, sha)) : null;
    });
    /** oid -> repo */
    const ask = new Map();
    for (const { sha, repo } of list) {
      for (const e of settings.deploys.envs) {
        if (e.branch === master) continue;
        const bref = branchRef(repo, e.branch);
        const m = matched(sha, bref);
        if (!m) continue;
        const there = m.filter(isThere);
        if (!there.length) continue; // never merged there: nothing to compare
        for (const x of m) if (!isThere(x)) ask.set(x.w.oid, repo);
        // Its newest ones, while a build lacks them: is it only a note?
        const builds = (runsOf.get(bref) || []).filter((w) => w.ok).map((w) => ancestorsOf(bref, w.ok.sha)).filter(Boolean);
        for (const x of there.sort((a, b) => b.e.at - a.e.at).slice(0, 3)) {
          if (builds.every((b) => b.has(x.e.oid))) break;
          ask.set(x.w.oid, repo);
        }
      }
    }
    await pool([...ask.entries()].filter(([oid]) => !(oid in s.cfiles)).slice(0, MAX_FILE_CALLS), 6, async ([oid, repo]) => {
      s.cfiles[oid] = { t: now(), f: r.files ? await soft(() => r.files(repo, null, oid)) : null };
    });
    cap(s.work, MAX_WORK);
    cap(s.cfiles, MAX_CFILES);
  }

  /** A task's work branch moved (its PR has a new head) between two reads. */
  function maybeWork(settings) {
    if (running || working || now() - workTriedAt < 30_000) return;
    if (!load().at || ![...want.keys()].some((sha) => !st.work[sha])) return;
    workTriedAt = now();
    working = (async () => {
      try {
        const r = await reader({ repos: settings.githubRepos, login: settings.githubLogin || null });
        if (r.error) return;
        await readWork(settings, r);
        await save();
      } catch { /* the next read asks again */ } finally { working = null; }
    })();
  }

  /** A work branch's commits paired with an environment's (memo), null = not known. */
  function matched(sha, bref) {
    const w = load().work[sha];
    const b = branches.get(bref);
    if (!w || !w.c || !b || b.truncated) return null;
    const id = `m|${sha}|${bref}|${b.head}`;
    if (!memo.has(id)) memo.set(id, matchWork(w.c.map(unpack), b.commits));
    return memo.get(id);
  }
  /** The commits in a build of a branch, null when it was built off the branch. */
  function ancestorsOf(bref, sha) {
    const b = branches.get(bref);
    if (!b) return null;
    const id = `a|${bref}|${b.head}|${sha}`;
    if (!memo.has(id)) { const a = ancestorsIn(b.commits, sha); memo.set(id, a.length ? new Set(a.map((c) => c.oid)) : null); }
    return memo.get(id);
  }

  /**
   * A task's work in one repo against one environment's branch.
   * @returns {null | { branch: string, shas: string[], have: number, total: number, missing: any[], there: any[], workAt: number|null, files: string[]|null }}
   */
  function workOn(works, repo, bref, services) {
    const s = load();
    const mine = works.filter((x) => x.repo.toLowerCase() === repo.toLowerCase());
    if (!mine.length) return null;
    const out = { branch: mine[0].branch, branches: mine.map((x) => x.branch), shas: mine.map((x) => x.sha), have: 0, total: 0, missing: [], there: [], workAt: null, files: null };
    for (const x of mine) {
      const m = matched(x.sha, bref);
      if (!m) return null;
      const bf = s.work[x.sha].f || null;
      if (bf) out.files = [...(out.files || []), ...bf];
      for (const p of m) {
        const known = s.cfiles[p.w.oid];
        const quiet = isQuiet(known && known.f, services, bf);
        if (!quiet && !(out.workAt >= p.w.au)) out.workAt = p.w.au || null;
        if (isThere(p)) { out.have += 1; out.total += 1; if (!quiet) out.there.push(p.e); continue; }
        // Not asked what it changes yet: say nothing of it until that is known.
        if (quiet || !known) continue;
        out.total += 1;
        out.missing.push({ oid: p.w.oid, msg: p.w.msg, at: p.w.at, changed: p.how === 'changed' });
      }
    }
    return out;
  }

  /** Keys on a branch now (memo per head). */
  function branchKeys(bref, finder) {
    const b = branches.get(bref);
    if (!b) return { keys: {}, at: new Map() };
    const id = `b|${bref}|${b.head}`;
    if (!memo.has(id)) memo.set(id, { keys: keyDates(b.commits, finder), at: new Map(b.commits.map((c) => [c.oid, c.at])) });
    return memo.get(id);
  }
  /** Keys in a build: on the branch → its ancestors there; else what was read of it. */
  function buildKeys(bref, sha, finder) {
    const b = branches.get(bref);
    const id = `d|${bref}|${b ? b.head : ''}|${sha}`;
    if (memo.has(id)) return memo.get(id);
    let v = null;
    const anc = b ? ancestorsIn(b.commits, sha) : [];
    if (anc.length) v = { keys: keyDates(anc, finder), at: new Map(anc.map((c) => [c.oid, c.at])) };
    else if (load().builds[sha]) v = { keys: load().builds[sha].k || {}, at: new Map() };
    if (memo.size > 2000) memo.clear();
    memo.set(id, v);
    return v;
  }

  /**
   * Can the work be tested where it was, for the "merge it again" step: not
   * finished, and in progress (the user tests it on DEV), merged or in review
   * when those statuses are set.
   */
  function testing(t, settings) {
    if (t.finished) return false;
    const list = [...settings.rules.inProgress, ...settings.rules.merged, ...settings.rules.inReview].map((x) => x.toLowerCase());
    const status = t.issue && t.issue.status ? t.issue.status.toLowerCase() : null;
    return !status || !list.length || list.includes(status);
  }

  /** " in api, web" when only some of a cell's repos lost it, else ''. */
  const goneIn = (c) => {
    const g = c.repos.filter((x) => x.state === 'gone');
    return g.length < c.repos.length ? ` in ${g.map((x) => x.repo.split('/').pop()).join(', ')}` : '';
  };
  const shortDay = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

  /**
   * Add `data.deploys` and each task's `t.deploy` to a /api/tasks answer.
   * @param {any} data @param {import('@csm/core').Settings} settings
   * @param {{ extra?: { key: string, prs: any[] }[] }} [opts]  tickets of today's
   *   plan with no task here → `data.deploys.extra[KEY]`
   */
  function attach(data, settings, opts = {}) {
    if (!on(settings)) { data.deploys = null; remergeOf = new Map(); return data; }
    const s = load();
    const master = releaseOf(settings);
    const finder = keyFinder(settings.projectKeys);
    const envs = settings.deploys.envs;
    const t0 = now();
    const resets = [];
    for (const repo of settings.githubRepos) {
      for (const e of envs) {
        const x = s.resets[branchRef(repo, e.branch)];
        if (x && x.at > t0 - LOST_KEEP_DAYS * DAY) resets.push({ repo, branch: e.branch, env: e.name, at: x.at, by: x.by });
      }
    }
    data.deploys = {
      at: s.at || null,
      refreshing: !!running || !!working,
      error: lastError,
      askQa: !!settings.deploys.askQa,
      envs: envs.map((e) => ({ name: e.name, branch: e.branch, release: e.branch === master, deploys: e.workflows.length > 0 })),
      resets: resets.sort((a, b) => b.at - a.at),
    };
    const steps = new Map();
    const events = [];
    const skips = readState().envSkip || {};
    const services = settings.deploys.services;
    const roles = envRoles(envs, settings.rules);
    const branchNames = envs.map((e) => e.branch);
    const isOne = (x, list) => !!x && list.some((y) => y.toLowerCase() === x.toLowerCase());
    want = new Map();
    let annChanged = false;
    const lowerRepo = new Map(settings.githubRepos.map((r) => [r.toLowerCase(), r]));

    /** The DEV / STG / PROD cells of a task (or of a ticket of today's plan), null when no repo has it. */
    const cellsFor = (t) => {
      const keys = t.keys && t.keys.length ? t.keys : [t.key];
      const prs = t.prs || [];
      const toMaster = (repo) => prs.filter((p) => p.base === master && p.state === 'MERGED' && p.repo.toLowerCase() === repo.toLowerCase())
        .sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0))[0] || null;
      // Head commits of its PRs: a branch stacked on another task's carries them.
      const heads = new Map();
      for (const p of prs) if (p.headSha && p.state !== 'CLOSED') heads.set(p.headSha, p);
      const repos = new Set(prs.map((p) => p.repo.toLowerCase()).filter((r) => lowerRepo.has(r)));
      for (const repo of settings.githubRepos) {
        for (const e of envs) {
          if (e.branch === master) continue;
          const bref = branchRef(repo, e.branch);
          const bk = branchKeys(bref, finder);
          const lost = s.lost[bref] || {};
          if (keys.some((k) => k in bk.keys || k in lost)) repos.add(repo.toLowerCase());
        }
      }
      if (!repos.size) return null;
      // The branches its work is on, by head commit.
      const works = [];
      if (!t.finished || prs.some((p) => p.base === master && p.state === 'OPEN')) {
        for (const lr of repos) {
          const repo = lowerRepo.get(lr) || lr;
          for (const branch of workBranchesOf(prs, repo, { release: master, branches: branchNames })) {
            const p = prs.filter((x) => x.head === branch && x.headSha && x.repo.toLowerCase() === lr).sort((a, b) => (a.state === 'OPEN' ? 0 : 1) - (b.state === 'OPEN' ? 0 : 1) || b.number - a.number)[0];
            if (!p) continue;
            works.push({ repo, branch, sha: p.headSha });
            want.set(p.headSha, { repo, branch });
          }
        }
      }
      // Where it is tested now: on staging once QA has it (or it is there), else on the first one.
      const status = t.issue && t.issue.status;
      const inStg = roles.stg && [...repos].some((lr) => keys.some((k) => k in branchKeys(branchRef(lowerRepo.get(lr) || lr, roles.stg.branch), finder).keys));
      const testEnv = roles.stg && (inStg || isOne(status, settings.rules.inReview) || isOne(status, settings.rules.ready)) ? roles.stg : roles.dev;
      return envs.map((e) => {
        const release = e.branch === master;
        const per = [...repos].map((lr) => {
          const repo = lowerRepo.get(lr) || lr;
          const bref = branchRef(repo, e.branch);
          const workflows = runsOf.get(bref) || [];
          const merged = toMaster(repo);
          if (release) {
            const m = merged ? { number: merged.number, sha: merged.mergeSha || null, at: merged.closedAt || null, url: merged.url || '' } : null;
            // Merged before the run was created → in its build (see above).
            const ws = workflows.map((w) => ({ ...w, has: m && m.at && w.ok ? m.at <= w.ok.queued : null }));
            const c = prodCell({ merged: m, workflows: ws, configured: e.workflows.length > 0 });
            const openPr = prs.find((p) => p.base === master && p.state === 'OPEN' && p.repo.toLowerCase() === lr);
            return { repo, ...slim(c), merged: m, open: openPr ? { number: openPr.number, draft: !!openPr.isDraft, url: openPr.url || '' } : null, builds: buildsOf(ws) };
          }
          const bk = branchKeys(bref, finder);
          let newest = null;
          let via = null;
          for (const k of keys) if (k in bk.keys && !(newest >= bk.keys[k])) newest = bk.keys[k];
          for (const [sha, p] of heads) {
            const at = bk.at.get(sha);
            if (at != null && p.repo.toLowerCase() === lr && !(newest >= at)) { if (newest == null) via = p.base; newest = at; }
          }
          const work = workOn(works, repo, bref, services);
          for (const x of (work && work.there) || []) if (!(newest >= x.at)) newest = x.at;
          const skip = work && skips[`${t.key}|${bref}`];
          const skipped = !!(skip && Array.isArray(skip.shas) && work.shas.every((x) => skip.shas.includes(x)));
          const need = neededWorkflows(work && work.files, services, workflows.map((w) => w.name));
          let lost = null;
          for (const k of keys) { const l = (s.lost[bref] || {})[k]; if (l && (!lost || l.at > lost.at)) lost = l; }
          const ws = workflows.map((w) => {
            const d = w.ok ? buildKeys(bref, w.ok.sha, finder) : null;
            let has = null;
            if (d) {
              for (const k of keys) if (k in d.keys && !(has >= d.keys[k])) has = d.keys[k];
              for (const [sha, p] of heads) { const at = d.at.get(sha); if (at != null && p.repo.toLowerCase() === lr && !(has >= at)) has = at; }
            }
            // Every commit that matters is in this build: later ones are notes.
            const anc = w.ok && work && work.there.length ? ancestorsOf(bref, w.ok.sha) : null;
            if (anc && work.there.every((x) => anc.has(x.oid))) has = newest;
            return { ...w, has, need: !!need && need.includes(w.name) };
          });
          const c = envCell({ newest, lost: newest == null ? lost : null, inMaster: !!merged, workflows: ws, configured: e.workflows.length > 0,
            missing: work && !skipped && testEnv && testEnv.branch === e.branch ? work.missing.length : 0 });
          // In the release branch: this branch's own copy says nothing more
          // (its deploys failing or late are not about this task) unless it is on.
          if (merged && c.state !== 'on') c.state = 'master';
          const pr = prs.filter((p) => p.base === e.branch && p.repo.toLowerCase() === lr).sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0))[0];
          return {
            repo, ...slim(c), newest, via,
            lost: c.state === 'gone' ? { at: lost.at, by: lost.by, since: lost.since || null } : null,
            pr: pr ? { number: pr.number, url: pr.url || '', state: pr.state } : null,
            builds: buildsOf(ws),
            // Some of the services it needs have it, some don't yet.
            ...(['wait', 'run', 'fail'].includes(c.state) && ws.some((w) => w.need && w.has != null && w.has >= newest)
              ? { part: { on: ws.filter((w) => w.need && w.has != null && w.has >= newest).map((w) => serviceName(w.name, e.workflows)), lacking: (c.lacking || []).map((n) => serviceName(n, e.workflows)), at: Math.max(...ws.filter((w) => w.need && w.has != null && w.has >= newest && w.ok).map((w) => w.ok.updated)) } } : {}),
            commits: work && newest != null ? { branch: work.branch, branches: work.branches, have: work.have, total: work.total, missing: work.missing.slice(0, 20), workAt: work.workAt, skipped } : null,
            truncated: !!(branches.get(bref) || {}).truncated,
            ...(c.state === 'gone' ? { rebuilt: ws.some((w) => w.ok && w.ok.updated > lost.at && w.has == null) } : {}),
          };
        });
        const states = per.map((x) => x.state);
        const state = worstState(states);
        const max = (list) => list.reduce((m, x) => Math.max(m, x || 0), 0) || null;
        const at = max(per.filter((x) => x.state === state).map((x) => x.at));
        const withC = per.filter((x) => x.commits);
        const commits = withC.length ? {
          have: withC.reduce((m, x) => m + x.commits.have, 0), total: withC.reduce((m, x) => m + x.commits.total, 0),
          behind: withC.filter((x) => x.state === 'behind' || x.was).reduce((m, x) => m + x.commits.missing.length, 0),
          workAt: max(withC.map((x) => x.commits.workAt)),
        } : null;
        return { env: e.name, branch: e.branch, release, state, at, since: state === 'on' ? max(per.map((x) => x.since)) : null, commits, of: per.length, n: per.filter((x) => x.state !== 'none').length, repos: per };
      });
    };

    for (const t of Object.values(data.tasks)) {
      const keys = t.keys && t.keys.length ? t.keys : [t.key];
      const cells = cellsFor(t);
      if (!cells) continue;
      const testingNow = testing(t, settings);

      // Taken out by a reset while it is still being tested: merge it again.
      // Not when it is further along already (out of develop, while QA tests
      // it on staging): nothing to merge again, nothing to tell.
      let step = null;
      const remerge = [];
      const rows = (t.staging && t.staging.rows) || [];
      for (const c of cells) {
        if (c.release) continue;
        const gone = c.repos.find((x) => x.state === 'gone');
        if (!gone) continue;
        const needed = testingNow && !aheadOfReset(c, cells, rows, settings.rules.developBranch);
        const command = needed ? buildFirstCommand(settings, { kind: 'rule', id: 'remerge', key: t.key, branch: c.branch }, t.key) : null;
        if (needed) remerge.push({ env: c.env, branch: c.branch, command });
        if (needed && !step) {
          step = {
            id: 'remerge',
            kind: 'remind',
            env: c.env,
            branch: c.branch,
            repo: gone.repo,
            text: [
              { t: `The ${c.branch} reset on ${shortDay(gone.lost.at)}${gone.lost.by ? ` (${gone.lost.by})` : ''} took it out of ` },
              { t: c.branch, code: true },
              { t: goneIn(c) },
              { t: ', and it is still being tested. Merge it again.' },
            ],
            command,
          };
        }
        for (const x of c.repos.filter((y) => y.state === 'gone')) {
          const bref = branchRef(x.repo, c.branch);
          for (const k of keys) {
            const l = (s.lost[bref] || {})[k];
            if (!l || l.ann) continue;
            l.ann = true;
            annChanged = true;
            if (!needed) continue;
            events.push({
              id: `reset:${bref}:${k}:${l.at}`,
              kind: 'reset', sub: null, mine: true,
              repo: x.repo, number: 0,
              title: t.issue && t.issue.summary ? t.issue.summary : '',
              prUrl: '', base: c.branch, env: c.env, key: t.key, author: null,
              by: l.by || null, at: l.at, seenAt: t0,
              url: `https://github.com/${x.repo}/activity?ref=${encodeURIComponent(`refs/heads/${c.branch}`)}`,
              text: '', loc: '', blocking: false, count: 1, changesUrl: null,
            });
          }
        }
      }
      // Commits of the work branch that are not on the environment it is
      // tested on: merge it there again (its PR there is open: that one).
      for (const c of cells) {
        const bkey = `${t.key}|${c.branch}`;
        if (c.release) continue;
        const b = c.state === 'behind' ? c.repos.find((x) => x.state === 'behind') : null;
        if (b) {
          if (!s.behind[bkey]) { s.behind[bkey] = t0; annChanged = true; }
          const n = c.commits.behind;
          const open = b.pr && b.pr.state === 'OPEN' ? b.pr : null;
          const command = open ? null : buildFirstCommand(settings, { kind: 'rule', id: 'remerge', key: t.key, branch: c.branch }, t.key);
          if (!open && !remerge.some((x) => x.branch === c.branch)) remerge.push({ env: c.env, branch: c.branch, command });
          if (!step) {
            step = {
              id: open ? 'mergePr' : 'remerge', kind: open ? 'info' : 'remind', env: c.env, branch: c.branch, repo: b.repo, behind: n,
              ...(open ? { url: open.url, number: open.number } : {}),
              text: [
                { t: `${n} commit${n === 1 ? '' : 's'} of ` }, { t: b.commits.branch, code: true }, { t: ` ${n === 1 ? 'is' : 'are'} not on ${c.env} (` }, { t: c.branch, code: true },
                { t: `): ${c.repos.filter((x) => x.state === 'behind').flatMap((x) => x.commits.missing).slice(0, 3).map((x) => x.msg).join('; ')}${n > 3 ? '…' : ''}.` },
                { t: open ? ` Its PR #${open.number} there is open.` : ' Merge it there again.' },
              ],
              command,
            };
          }
          continue;
        }
        // All of it is there now, by a deploy that just finished: tell it once.
        // Only after something was missing, or after QA reported a failure.
        if (c.state !== 'on' || !c.since || !c.commits) continue;
        const bad = ((t.comments && t.comments.rounds) || []).filter((x) => ['failed', 'blocked', 'incomplete'].includes(x.result)).map((x) => x.at);
        const lastBad = bad.length ? Math.max(...bad) : 0;
        const fixed = s.behind[bkey] ? c.since > s.behind[bkey] : lastBad > 0 && c.commits.workAt > lastBad && c.since > lastBad;
        if (s.behind[bkey]) { delete s.behind[bkey]; annChanged = true; }
        if (!fixed || t0 - c.since > FIX_TELL_MS || t.finished) continue;
        const x = c.repos.find((y) => y.commits) || c.repos[0];
        const run = x.builds.filter((y) => y.has).sort((a, y) => y.at - a.at)[0];
        events.push({
          id: `fixOn:${t.key}:${c.branch}:${c.since}`,
          kind: 'fixOn', sub: null, mine: true, repo: x.repo, number: 0,
          title: t.issue && t.issue.summary ? t.issue.summary : '',
          prUrl: '', base: c.branch, env: c.env, key: t.key, author: null, by: null, at: c.since, seenAt: t0,
          url: run && /^https:\/\/github\.com\//.test(run.url || '') ? run.url : '',
          text: `All ${c.commits.total} commit${c.commits.total === 1 ? '' : 's'} are on ${c.env}`, loc: '', blocking: false, count: 1, changesUrl: null,
        });
      }
      // Every branch it was taken out of (the step is the first one): a reset
      // notification runs the command for its own branch.
      // Select tasks › Merge to …: any environment that lacks (some of) its work.
      const mergeTo = cells.filter((c) => !c.release && ['none', 'gone', 'behind'].includes(c.state) && !remerge.some((x) => x.branch === c.branch)
        && (t.prs || []).some((p) => p.state === 'OPEN' && p.base === master && !p.via))
        .map((c) => ({ env: c.env, branch: c.branch, command: buildFirstCommand(settings, { kind: 'rule', id: 'remerge', key: t.key, branch: c.branch }, t.key) }));
      const branchesOf = [...remerge, ...mergeTo].map((x) => x.branch);
      if (branchesOf.length) steps.set(t.key, { first: remerge.length ? remerge[0].branch : null, all: branchesOf });
      t.deploy = { cells, step, remerge, mergeTo };
      const counted = t.next && (t.next.kind === 'action' || t.next.kind === 'remind') && (!t.finished || t.next.id === 'feedback');
      if (step && step.kind !== 'info') {
        // "QA is testing, keep the PRs as drafts" says less than this.
        if (t.next && t.next.id === 'qaTesting') t.next = null;
        if (!counted && !(t.staging && t.staging.step && (t.staging.step.kind === 'action' || t.staging.step.kind === 'remind'))) data.actionable += 1;
      }
    }
    // Today's plan names tickets with no conversation of their own (done in
    // another one): their cells too, with no step (nothing to run it in).
    const extra = {};
    for (const x of opts.extra || []) {
      if (!x || !x.key || data.tasks[x.key]) continue;
      const cells = cellsFor({ key: x.key, keys: [x.key], prs: x.prs || [] });
      if (cells) extra[x.key] = { cells, step: null };
    }
    data.deploys.extra = extra;
    remergeOf = steps;
    if (events.length && deps.activity) deps.activity.add(events);
    if (annChanged) save();
    maybeWork(settings);
    data.deploys.refreshing = !!running || !!working;
    return data;
  }

  /** What the page needs of a cell (no runs lists). */
  function slim(c) {
    return {
      state: c.state, ...(c.was ? { was: c.was } : {}), at: c.at, since: c.since || null, lacking: c.lacking || [], latest: c.latest, older: c.older, stillRuns: !!c.stillRuns,
      running: c.running ? { name: c.running.name, at: c.running.created, url: c.running.url } : null,
      failing: c.failing ? { n: c.failing.n, since: c.failing.since, name: c.failing.last.name, at: c.failing.last.created, url: c.failing.last.url } : null,
    };
  }
  /** The newest successful build of each workflow, for the details. */
  function buildsOf(ws) {
    return ws.filter((w) => w.ok).map((w) => ({ name: w.name, title: w.ok.title, at: w.ok.updated, url: w.ok.url, has: w.has != null && w.has !== false, need: !!w.need }));
  }

  /** A read when the last try is older than the interval (in the background). */
  function maybeRead(settings) {
    if (running || !on(settings)) return;
    if (now() - triedAt < settings.deploys.every * 60_000) return;
    read(settings).catch(() => {});
  }
  /** The start screen: a read when due, else null. */
  function startRead(settings) {
    if (!on(settings)) return null;
    if (running) return running;
    if (now() - triedAt < settings.deploys.every * 60_000 && load().at) return null;
    return read(settings);
  }
  /** "Refresh": at most every 15 seconds (a read in progress is waited for). */
  function readSoon(settings) {
    if (running) return running;
    if (now() - triedAt < 15_000) return Promise.resolve();
    return read(settings);
  }

  return {
    on, read, readSoon, maybeRead, startRead, attach,
    /**
     * The branch "merge it again" is for: `want` when the last check found the
     * task taken out of it, else the first such branch; null when none.
     */
    remergeBranch: (key, want) => {
      const m = remergeOf.get(key);
      return m ? (want && m.all.includes(want) ? want : m.first) : null;
    },
    /**
     * "Not needed": the commits a task's work branch has and `branch` lacks
     * are not asked for, until the work branch gets a new commit.
     * @param {string} key @param {any} cell  the task's cell as last attached
     */
    skip: (key, cell, undo) => updateState((state) => {
      const m = state.envSkip && typeof state.envSkip === 'object' ? state.envSkip : {};
      for (const x of cell.repos) {
        const id = `${key}|${branchRef(x.repo, cell.branch)}`;
        if (undo) { delete m[id]; continue; }
        if (!x.commits || !x.commits.missing.length) continue;
        const shas = [...want.entries()].filter(([, w]) => w.repo === x.repo && x.commits.branches.includes(w.branch)).map(([sha]) => sha);
        if (shas.length) m[id] = { shas, at: now() };
      }
      state.envSkip = Object.fromEntries(Object.entries(m).sort((a, b) => b[1].at - a[1].at).slice(0, 300));
    }),
    isRunning: () => !!running,
    error: () => lastError,
    at: () => load().at || null,
    envCount: (settings) => settings.deploys.envs.length,
  };
}
