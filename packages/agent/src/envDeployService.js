/**
 * "Deploy STG" (Auto's Watching list): what waits on the staging branch, per
 * deploy workflow, and starting those workflows once the user has pressed
 * Deploy now. csm never starts one by itself.
 *
 * What goes up is read from GitHub, not from csm's own tickets: a deploy
 * builds the whole branch, other people's work included. Only the staging
 * environment (envRoles) — never the release branch, never the first one.
 * The page names workflows of the last answer; branch and repository are
 * taken from there and the settings.
 */
import {
  deployReader as coreDeployReader, workflowsOf, branchRef, envRoles, neededWorkflows, isQuiet, serviceName,
  fetchOwners as coreFetchOwners, readState, updateState,
} from '../../core/src/index.js';

const INFO_MS = 10 * 60_000;
const CHECK_MS = 15_000;
const GIVE_UP_MS = 90 * 60_000;
const KEEP_MS = 6 * 3600_000;
const MAX_FILES = 40;
const KEY = /\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/g;

/** Run `fn` over a list, a few at a time. */
async function pool(list, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) await fn(list[i++]); }));
}

/** The commits of the branch's own line (first parents), from its head. */
export function firstParents(commits, head) {
  const by = new Map(commits.map((c) => [c.oid, c]));
  const out = [];
  for (let c = by.get(head); c; c = by.get(c.parents[0])) out.push(c);
  return out;
}

export class EnvDeployError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

/**
 * @param {{ taskService: { jiraCred: Function }, deploys?: { read: Function }, deployReader?: Function, fetchOwners?: Function, now?: () => number }} deps
 */
export function createEnvDeployService(deps) {
  const reader = deps.deployReader || coreDeployReader;
  const owners = deps.fetchOwners || coreFetchOwners;
  const now = deps.now || Date.now;
  /** The last answer of info(): what start() may start. */
  let last = null;
  let checkedAt = 0;
  let checking = null;
  let starting = false;
  /** Commit → its files (they never change). */
  const filesOf = new Map();

  /** The environment QA tests on, when csm knows how it is deployed. */
  function envOf(settings) {
    const { stg } = envRoles(settings.deploys.envs, settings.rules);
    return stg && stg.workflows.length && stg.branch !== settings.rules.masterBranch && settings.githubRepos.length ? stg : null;
  }
  const open = async (settings) => {
    const r = await reader({ repos: settings.githubRepos, login: settings.githubLogin || null });
    if (r.error) throw new EnvDeployError(r.error, 'gh');
    return r;
  };
  const need = (settings) => {
    const env = envOf(settings);
    if (!env) throw new EnvDeployError('Set the staging environment and its workflows in Task settings › Deploys first.', 'off');
    return env;
  };

  /** What each deploy workflow of the branch would bring. */
  async function info(settings) {
    const env = need(settings);
    const r = await open(settings);
    const services = settings.deploys.services;
    const heads = await r.heads(settings.githubRepos.map((repo) => ({ repo, branch: env.branch })));
    const items = [];
    await Promise.all(settings.githubRepos.map(async (repo) => {
      const head = heads.get(branchRef(repo, env.branch));
      if (!head) return;
      const flows = workflowsOf(await r.runs(repo, env.branch), env.workflows).filter((w) => w.runs[0].wf != null);
      const names = flows.map((w) => w.name);
      const groups = new Map();
      for (const w of flows) if (w.ok && w.ok.sha !== head) groups.set(w.ok.sha, [...(groups.get(w.ok.sha) || []), w]);
      await Promise.all([...groups].map(async ([sha, ws]) => {
        const d = await r.since(repo, sha, env.branch);
        if (!d || !d.commits.length) return;
        const named = d.commits.map((c) => ({ ...c, keys: [...new Set(c.msg.match(KEY) || [])] })).filter((c) => c.keys.length);
        const served = (w) => services.some((s) => s.runs.some((x) => w.name.toLowerCase().includes(x.toLowerCase())));
        // Which ticket touches which service: only asked when that can be told apart.
        if (ws.some(served) && d.files.length < 300) {
          await pool(named.filter((c) => !filesOf.has(c.oid)).slice(0, MAX_FILES), 6, async (c) => {
            try { filesOf.set(c.oid, await r.files(repo, null, c.oid)); } catch { /* not known: it counts for all of them */ }
          });
        }
        const noKey = firstParents(d.commits, head).filter((c) => !(c.msg.match(KEY) || []).length).length;
        const touched = d.files.length >= 300 ? null : neededWorkflows(d.files, services, names);
        for (const w of ws) {
          const known = served(w) && d.files.length < 300;
          // Its service has no change: nothing to deploy there.
          if (known && !(touched || []).includes(w.name)) continue;
          const keys = [];
          for (const c of named) {
            const files = filesOf.get(c.oid);
            const n = neededWorkflows(files, services, names);
            if (known && files && (n ? !n.includes(w.name) : isQuiet(files, services, d.files))) continue;
            for (const k of c.keys) if (!keys.includes(k)) keys.push(k);
          }
          const run = w.runs.find((x) => x.status !== 'completed') || null;
          items.push({
            id: `${repo}#${w.runs[0].wf}`, repo, wf: w.runs[0].wf, name: serviceName(w.name, env.workflows), known,
            at: w.ok.updated, keys, noKey, reset: d.behind > 0, truncated: d.truncated,
            running: run ? { by: run.by || null, at: run.created, url: run.url } : null,
            minutes: Math.max(1, Math.round((w.ok.updated - w.ok.created) / 60_000)),
          });
        }
      }));
    }));
    items.sort((a, b) => Number(b.known) - Number(a.known) || a.repo.localeCompare(b.repo) || a.name.localeCompare(b.name));
    const all = [...new Set(items.flatMap((x) => x.keys))];
    let who = new Map();
    let jira = true;
    const cred = await deps.taskService.jiraCred(settings);
    if (cred && all.length) { try { who = await owners(cred, all.slice(0, 60)); } catch { jira = false; } } else jira = !!cred;
    // A word that only looks like a key (UTF-8) is no ticket of Jira's.
    const mine = settings.projectKeys;
    const real = (k) => who.has(k) || mine.includes(k.split('-')[0]);
    for (const x of items) x.keys = x.keys.filter(real);
    last = { at: now(), env: env.name, branch: env.branch, heads, items };
    return {
      env: env.name, branch: env.branch, items, jira,
      tickets: Object.fromEntries(all.filter(real).map((k) => [k, who.get(k) || { summary: '', who: '' }])),
    };
  }

  /** Start the ticked workflows. @param {any} settings @param {{ picks: string[] }} body */
  async function start(settings, body) {
    const env = need(settings);
    if (starting) throw new EnvDeployError('A deploy is being started already.', 'busy');
    const ids = [...new Set((Array.isArray(body.picks) ? body.picks : []).filter((x) => typeof x === 'string'))];
    const shown = last;
    if (!shown || shown.branch !== env.branch || now() - shown.at > INFO_MS) throw new EnvDeployError('This list is old. It is read again: look at it once more.', 'moved');
    const picks = ids.map((id) => shown.items.find((x) => x.id === id));
    if (!picks.length || picks.some((x) => !x)) throw new EnvDeployError('Tick what to deploy.', 'pick');
    starting = true;
    try {
      const r = await open(settings);
      const repos = [...new Set(picks.map((x) => x.repo))];
      const heads = await r.heads(repos.map((repo) => ({ repo, branch: env.branch })));
      for (const repo of repos) {
        const b = branchRef(repo, env.branch);
        // What the message says goes up must be what goes up.
        if (heads.get(b) !== shown.heads.get(b)) throw new EnvDeployError(`Somebody merged into ${env.branch} meanwhile. The list is read again: check it and the message.`, 'moved');
        const flows = workflowsOf(await r.runs(repo, env.branch), env.workflows);
        for (const x of picks.filter((p) => p.repo === repo)) {
          const w = flows.find((f) => f.runs[0].wf === x.wf);
          if (!w) throw new EnvDeployError(`${x.name} is not one of ${env.name}'s deploy workflows any more.`, 'moved');
          if (w.runs.some((y) => y.status !== 'completed')) throw new EnvDeployError(`${x.name} is being deployed already.`, 'moved');
        }
      }
      const at = now();
      const items = [];
      let error = null;
      for (const x of picks) {
        try {
          await r.dispatch(x.repo, x.wf, env.branch);
          items.push({ repo: x.repo, wf: x.wf, name: x.name, sha: heads.get(branchRef(x.repo, env.branch)), state: 'queued', url: '', at: null });
        } catch (e) { error = `${x.name}: ${String((e && e.message) || e).slice(0, 200)}`; break; }
      }
      if (items.length) {
        const keys = [...new Set(picks.slice(0, items.length).flatMap((x) => x.keys))];
        await updateState((s) => { s.envDeploy = { at, env: env.name, branch: env.branch, items, keys, done: null }; });
        checkedAt = 0;
        last = null;
      }
      if (error) throw new EnvDeployError(`${items.length ? `${items.length} started, then ` : ''}GitHub refused ${error}`, 'gh');
    } finally { starting = false; }
    return status(settings);
  }

  /** How the last deploy started here goes. */
  async function check(settings) {
    const cur = readState().envDeploy;
    if (!cur || cur.done) return;
    const r = await open(settings);
    const by = new Map();
    for (const repo of new Set(cur.items.map((x) => x.repo))) by.set(repo, await r.runs(repo, cur.branch));
    const items = cur.items.map((x) => {
      if (['ok', 'failed', 'unknown'].includes(x.state)) return x;
      const run = (by.get(x.repo) || []).filter((y) => y.wf === x.wf && y.queued >= cur.at - 30_000).sort((a, b) => a.queued - b.queued)[0];
      if (!run) return now() - cur.at > GIVE_UP_MS ? { ...x, state: 'unknown' } : x;
      const state = run.status !== 'completed' ? (now() - cur.at > GIVE_UP_MS ? 'unknown' : 'running') : run.conclusion === 'success' ? 'ok' : 'failed';
      return { ...x, state, url: run.url, sha: run.sha, at: run.status === 'completed' ? run.updated : null };
    });
    const over = items.every((x) => ['ok', 'failed', 'unknown'].includes(x.state));
    await updateState((s) => {
      if (s.envDeploy && s.envDeploy.at === cur.at) s.envDeploy = { ...s.envDeploy, items, done: over ? Math.max(...items.map((x) => x.at || now())) : null };
    });
    // The tickets' own state (deployed, ask QA) comes from the deploys' read.
    if (over && deps.deploys) Promise.resolve(deps.deploys.read(settings)).catch(() => {});
  }

  async function status(settings) {
    const env = envOf(settings);
    const cur = readState().envDeploy;
    let error = null;
    if (env && cur && !cur.done && now() - checkedAt > CHECK_MS) {
      checkedAt = now();
      checking = checking || check(settings).finally(() => { checking = null; });
      try { await checking; } catch (e) { error = String((e && e.message) || e).slice(0, 200); }
    }
    const x = readState().envDeploy;
    const show = x && !x.hidden && (!x.done || now() - x.done < KEEP_MS);
    return {
      env: env ? { name: env.name, branch: env.branch } : null, error, last: show ? x : null,
      chat: settings.deploys.chat, zones: settings.deploys.zones, affects: settings.deploys.affects, me: settings.staging.name,
    };
  }

  return { info, start, status, hide: () => updateState((s) => { if (s.envDeploy && s.envDeploy.done) s.envDeploy.hidden = true; }) };
}
