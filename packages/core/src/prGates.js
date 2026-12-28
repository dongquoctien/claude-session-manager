/**
 * Can a task's release PR be posted for review now? What the "Post PRs"
 * dialog shows for each ticket ticked in the list: Jira says it is ready,
 * the PR is no draft / conflicts with nothing / is up to date, CI, the
 * headings its description must have, every commit tested where QA tests,
 * and whether it was posted already.
 *
 * It only says what it sees. The command that posts (the user's own, Task
 * settings) checks again before it writes anything.
 */
import { ghSession } from './github.js';
import { prRef } from './reviewLog.js';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const lc = (s) => String(s || '').toLowerCase();

/**
 * @typedef {Object} PrFacts
 * @property {boolean} isDraft
 * @property {'MERGEABLE'|'CONFLICTING'|'UNKNOWN'} mergeable
 * @property {string|null} ci      SUCCESS | FAILURE | ERROR | PENDING | EXPECTED | null (no checks)
 * @property {number|null} behind  commits of the base branch it doesn't have
 * @property {string[]} headings   of its description
 */

/** Markdown headings of a PR's description. */
export function headingsOf(body) {
  return [...String(body || '').matchAll(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)].map((m) => m[1].replace(/[*_`]/g, '').trim()).slice(0, 60);
}

/**
 * The facts of these open PRs, in one query (plus one for how far behind).
 * @param {{ repo: string, number: number, head: string }[]} prs
 * @param {{ base: string, login?: string|null }} o
 * @returns {Promise<Map<string, PrFacts>>}  by `owner/repo#n` (lower case)
 */
export async function fetchPrFacts(prs, o, deps = {}) {
  const list = prs.filter((p) => REPO_RE.test(p.repo) && Number.isInteger(p.number)).slice(0, 40);
  const out = new Map();
  if (!list.length || !BRANCH_RE.test(o.base)) return out;
  const s = await ghSession({ repos: [...new Set(list.map((p) => p.repo))], login: o.login || null }, deps);
  if (s.error) throw new Error(s.error);
  const parts = list.map((p, i) => {
    const [own, name] = p.repo.split('/');
    const cmp = BRANCH_RE.test(p.head || '') ? `ref(qualifiedName: "refs/heads/${o.base}") { compare(headRef: "refs/heads/${p.head}") { behindBy } }` : '';
    return `p${i}: repository(owner: "${own}", name: "${name}") { pullRequest(number: ${p.number}) { isDraft mergeable body commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } } ${cmp} }`;
  });
  const d = await s.ask(`query { ${parts.join(' ')} }`, {});
  list.forEach((p, i) => {
    const r = d && d.data && d.data[`p${i}`];
    const x = r && r.pullRequest;
    if (!x) return;
    const c = x.commits && x.commits.nodes && x.commits.nodes[0] && x.commits.nodes[0].commit;
    out.set(prRef(p.repo, p.number), {
      isDraft: !!x.isDraft,
      mergeable: ['MERGEABLE', 'CONFLICTING'].includes(x.mergeable) ? x.mergeable : 'UNKNOWN',
      ci: (c && c.statusCheckRollup && c.statusCheckRollup.state) || null,
      behind: r.ref && r.ref.compare && Number.isInteger(r.ref.compare.behindBy) ? r.ref.compare.behindBy : null,
      headings: headingsOf(x.body),
    });
  });
  return out;
}

/**
 * @typedef {{ cls: 'ok'|'do'|'bad'|'dim', icon: string, text: string, at?: number }} Gate
 *   ok = fine · do = the command does it · bad = stops it · dim = good to know
 */

/**
 * One ticket's gates.
 * @param {any} t  a task of /api/tasks (deploys attached)
 * @param {Map<string, PrFacts>} facts
 * @param {import('./settings.js').Settings} settings
 * @param {{ pending?: boolean }} [o]  pending = the commits on the environments are still being read
 * @returns {{ key: string, summary: string, ok: boolean, tick: boolean, note: string, gates: Gate[], prs: any[], behind: number }}
 *   ok = can be ticked at all; tick = ticked at first; behind = PRs a rebase would touch
 */
export function postGates(t, facts, settings, o = {}) {
  const master = settings.rules.masterBranch;
  const skip = new Set(settings.skipPrLabels.map(lc));
  const prs = (t.prs || []).filter((p) => p.base === master && p.state === 'OPEN' && !p.via);
  const out = { key: t.key, summary: (t.issue && t.issue.summary) || '', ok: true, tick: true, note: '', gates: [], prs: prs.map((p) => ({ repo: p.repo, number: p.number, url: p.url || '' })), behind: 0 };
  const gate = (cls, icon, text, extra) => out.gates.push({ cls, icon, text, ...extra });
  const no = (note) => { out.ok = false; out.tick = false; if (!out.note) out.note = note; };
  const wait = (note) => { out.tick = false; if (!out.note) out.note = note; };
  if (!prs.length) {
    const done = (t.prs || []).some((p) => p.base === master && p.state === 'MERGED' && !p.via);
    gate(done ? 'ok' : 'bad', done ? 'check' : 'circle-alert', done ? `Merged into ${master}` : `No open PR to ${master}`);
    no(done ? 'nothing to post' : "can't post yet");
    return out;
  }
  // A PR with a "no review round" label (a data fix) has no test round to wait for.
  const free = prs.every((p) => (p.labels || []).some((l) => skip.has(lc(l))));
  const status = t.issue && t.issue.status;
  if (settings.rules.ready.length && status) {
    if (settings.rules.ready.some((x) => lc(x) === lc(status))) gate('ok', 'check', status);
    else if (free) gate('dim', '', status);
    else { gate('bad', 'circle-alert', `${status}: not ${settings.rules.ready[0]} yet`); no("can't post yet"); }
  }
  for (const p of prs) {
    const f = facts.get(prRef(p.repo, p.number));
    const name = `${p.repo.split('/').pop()} #${p.number}`;
    if (!f) { gate('dim', '', `${name}: GitHub gave no answer`); wait('not checked'); continue; }
    if (f.isDraft) gate('do', 'git-pull-request-draft', `${name} draft → ready`); else gate('ok', 'check', `${name} not a draft`);
    if (f.mergeable === 'CONFLICTING') { gate('bad', 'circle-alert', `${name} conflicts with ${master}${f.behind ? ` (${f.behind} behind)` : ''}`); wait('solve the conflict first'); }
    else if (f.behind) { out.behind += 1; gate('do', 'history', `${f.behind} behind ${master} → rebase`); }
    if (f.ci === 'SUCCESS') gate('ok', 'check', 'CI passed');
    else if (f.ci === 'FAILURE' || f.ci === 'ERROR') { gate('bad', 'circle-alert', `${name}: CI failed`); wait('CI failed'); }
    else if (f.ci) gate('dim', 'loader', 'CI running');
    for (const h of settings.batch.sections) {
      if (f.headings.some((x) => lc(x).startsWith(lc(h)))) gate('ok', 'check', h);
      else { gate('bad', 'circle-alert', `${name}: no “${h}” in its description`); wait(`no ${h}`); }
    }
    if ((p.unresolved || 0) + ((p.toAnswer && p.toAnswer.length) || 0) > 0) gate('dim', 'message-circle', `${name}: comments to answer`);
    if (p.approvedBy && p.approvedBy.length) gate('ok', 'check', `approved by ${p.approvedBy.length}`);
  }
  const cells = (t.deploy && t.deploy.cells) || [];
  const last = cells.filter((c) => !c.release).pop(); // where QA tests
  for (const c of cells) {
    if (c.release) continue;
    if (!c.commits || !c.commits.total) {
      // Not read yet is not the same as all there.
      if (o.pending && c === last && c.state === 'on') { gate('dim', 'loader', `${c.env}: commits still being read`); wait('open it again in a moment'); }
      continue;
    }
    // The environment it is tested on, or any it is fully on.
    if (c.state === 'behind') { gate('bad', 'circle-alert', `${c.env} ${c.commits.have}/${c.commits.total} commits`); wait(`not all on ${c.env}`); }
    else if (c.state === 'on' && c.commits.have === c.commits.total) gate('ok', 'check', `${c.env} ${c.commits.have}/${c.commits.total} · deployed`);
  }
  const asked = prs.flatMap((p) => p.asks || []).map((a) => a.at);
  if (asked.length && prs.every((p) => p.asks && p.asks.length)) {
    gate('dim', '', 'posted', { at: Math.max(...asked) });
    if (out.ok && out.tick) wait('posted · tick to post again');
  }
  return out;
}

/**
 * "Ask QA to test": is all of a ticket's work on the environment?
 * @param {any} t @param {string} env
 * @param {string[]} [passed]  statuses a ticket has once QA passed it (rules.ready + released)
 */
export function askGates(t, env, passed = []) {
  const c = ((t.deploy && t.deploy.cells) || []).find((x) => x.env === env && !x.release);
  const out = { key: t.key, summary: (t.issue && t.issue.summary) || '', ok: true, tick: true, note: '', gates: [] };
  const gate = (cls, icon, text, extra) => out.gates.push({ cls, icon, text, ...extra });
  if (t.issue && t.issue.status) gate('dim', '', t.issue.status);
  const n = c && c.commits && c.commits.total ? ` · ${c.commits.have}/${c.commits.total} commits` : '';
  if (c && c.state === 'on') gate('ok', 'check', `On ${env}${n}`, c.since || c.at ? { at: c.since || c.at } : {});
  else {
    const why = { behind: `Not all on ${env}${n}`, run: `Deploying to ${env}`, wait: `Merged, not deployed to ${env}`, fail: `The ${env} deploy failed`, gone: `Removed from ${env} by a reset`, in: `Merged; deploys of ${env} are not set up`, master: `In the release branch, not on ${env}` };
    gate('bad', 'circle-alert', (c && why[c.state]) || `Not on ${env}`);
    out.tick = false;
    out.note = `not on ${env}`;
    if (!c || c.state === 'none' || c.state === 'gone') out.ok = false;
  }
  if (out.tick && t.issue && passed.some((x) => lc(x) === lc(t.issue.status))) { out.tick = false; out.note = 'QA passed it already'; }
  return out;
}
