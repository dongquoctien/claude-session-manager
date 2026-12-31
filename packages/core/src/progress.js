/**
 * Where a task is, as four phases of a few steps each — DEV, STG, PR, PROD —
 * and the one thing to do now. Replaces the PR chips, the STG chip, the
 * deploy line and the next step on a task card: they said the same things
 * in four places, and the card grew to ten lines.
 *
 * The phase follows the Jira status (In progress → In review → Ready for
 * prod → released → done); the steps inside it follow GitHub, the staging
 * sheet and the deploys, so a step that was skipped (no DEV round) is shown
 * skipped instead of holding the bar back. Pure: built from what /api/tasks
 * already has (agent/src/server.js calls it after the sheet and the deploys
 * are attached); the page draws it (ui/public/progress.js).
 */

import { taskRepos } from './stagingSheet.js';
import { aheadOfReset } from './deploys.js';
import { buildFirstCommand } from './settings.js';

/**
 * @typedef {'ok'|'cur'|'x'|'w'|'skip'|''} StepState
 *   ok = done, cur = now, x = failed / blocked, w = needs you early (a later
 *   phase), skip = skipped, '' = not yet
 * @typedef {{ t?: string, b?: boolean, code?: boolean, at?: number, ai?: boolean, role?: string }} Seg  text, bold,
 *   code, a time (the page formats it), Claude's mark (what follows is its reading), a person's role
 * @typedef {{ id: string, label: string, st: StepState, note: Seg[], sub?: string }} Step
 * @typedef {{ id: 'dev'|'stg'|'pr'|'prod', name: string, state: 'done'|'cur'|'todo', bad: boolean, flag: number,
 *   steps: Step[], gate: { label: string, done: boolean }, rounds?: QaRound[] }} Phase
 * @typedef {{ n: number, at: number, by: string, result: string, summary: string, ai: boolean,
 *   answeredAt: number|null, retestAt: number|null, url: string|null }} QaRound  a test result QA wrote on the ticket
 * @typedef {Object} Item  something to do or to know, most pressing first
 * @property {'dev'|'stg'|'pr'|'prod'} phase
 * @property {'next'|'staging'|'deploy'|'own'|'comments'} src  where its button's action lives
 * @property {string} id
 * @property {'bad'|'action'|'remind'|'wait'} kind
 * @property {Seg[]} short   one line (the card)
 * @property {Seg[]} [text]  the whole sentence (tooltip, details)
 * @property {string} [label] its button
 * @property {string} [url]  an https link instead of a button action
 * @property {string} [command]  the command its button runs (src comments)
 * @property {string} [link]  the Jira comment it is about (src comments): the button when no conversation can run the command
 * @property {number} [prio]  ranks it among the others instead of its kind (a question with a reply clock)
 * @property {number} [due]  answer by then (a question)
 * @property {'soon'|'late'|''} [dueState]
 * @property {string} [env]  the environment its command is about (askQa)
 * @property {'info'} [look]  drawn blue (being done already)
 * @typedef {{ phase: 'dev'|'stg'|'pr'|'prod'|'done', phases: Phase[], items: Item[], pending?: boolean }} Progress
 *   pending = GitHub not read yet: the steps are not known
 */

const lc = (s) => String(s || '').toLowerCase();
const isIn = (status, list) => !!status && (list || []).some((x) => lc(x) === lc(status));
const prName = (p) => `${String(p.repo || '').split('/').pop()} #${p.number}`;
const answers = (p) => (p.unresolved || 0) + ((p.toAnswer && p.toAnswer.length) || 0);
const KIND_RANK = { bad: 0, action: 2, remind: 3, wait: 4 };
const BAD = new Set(['failed', 'blocked', 'incomplete']);
const RESULT_WORD = { failed: 'failed', blocked: 'blocked', incomplete: 'not finished', passed: 'passed' };
const clip = (s, n) => { const x = String(s || '').replace(/\s+/g, ' ').trim(); return x.length > n ? `${x.slice(0, n - 1)}…` : x; };
const PHASE_IDS = ['dev', 'stg', 'pr', 'prod'];

/**
 * How many approvals a PR has that count: the people whose latest review
 * approves it (GitHub's own count). A team may ask for more than the repo
 * rule does (`approvalsNeeded`), so `reviewDecision` alone is not enough.
 * @param {any} p
 */
export function approvalCount(p) {
  return (p && Array.isArray(p.approvedBy) ? p.approvedBy.length : 0);
}

/**
 * Is a PR approved by enough people? With one approval needed, GitHub's own
 * decision counts too (a repo rule may need no named approver).
 * @param {any} p @param {number} need
 */
export function approvedEnough(p, need = 1) {
  const n = Number.isFinite(need) && need > 0 ? need : 1;
  if (approvalCount(p) >= n) return true;
  return n <= 1 && p && p.reviewDecision === 'APPROVED';
}

/**
 * The environments of Task settings › Deploys by role: the one built from
 * the first branch (develop), the release one, and the staging one (the
 * first other). Names default to DEV / STG / PROD.
 * @param {{ name: string, branch: string }[]} envs
 * @param {{ developBranch: string, masterBranch: string }} rules
 */
export function envRoles(envs, rules) {
  const list = Array.isArray(envs) ? envs : [];
  const dev = list.find((e) => e.branch === rules.developBranch) || null;
  const prod = list.find((e) => e.branch === rules.masterBranch) || null;
  const stg = list.find((e) => e !== dev && e !== prod) || null;
  return {
    dev, stg, prod,
    names: { dev: dev ? dev.name : 'DEV', stg: stg ? stg.name : 'STG', prod: prod ? prod.name : 'PROD' },
    stageBranches: list.filter((e) => e !== dev && e !== prod).map((e) => e.branch),
  };
}

/**
 * Where the Jira status puts a task: 0 to do, 1 in progress, 2 QA testing,
 * 3 ready to release, 4 released (deployed, not closed yet), 5 done;
 * null = no status known (no Jira).
 */
function statusRank(status, rules, finished) {
  if (!status) return null;
  if (isIn(status, rules.released)) return 4;
  if (finished) return 5;
  if (isIn(status, rules.ready)) return 3;
  if (isIn(status, rules.inReview)) return 2;
  if (isIn(status, rules.inProgress) || isIn(status, rules.merged)) return 1;
  return 0;
}

/**
 * @param {Object} t   a task of /api/tasks with its sheet and deploys attached
 * @param {string|null} t.status      Jira status
 * @param {boolean} t.finished
 * @param {any[]} t.prs
 * @param {boolean} [t.hasBranch]      a conversation of it worked on its branch / worktree
 * @param {any} [t.next]               nextStep()
 * @param {any} [t.staging]            { rows, step, missing, skip }
 * @param {any} [t.deploy]             { cells, step }
 * @param {any} [t.comments]           Jira comments (agent commentService.attach): { list, rounds, fixing }
 * @param {Object} rules               settings.rules (+ released)
 * @param {{ envs?: { name: string, branch: string }[], approvalsNeeded?: number, skipLabels?: string[],
 *   now?: number, chat?: boolean, cmd?: (id: string) => string|null }} [o]  chat: review posts are looked for in the team chat; cmd: the command of a comment step (qaFix / qaReply)
 * @returns {Progress}
 */
export function taskProgress(t, rules, o = {}) {
  const prs = Array.isArray(t.prs) ? t.prs : [];
  const master = rules.masterBranch;
  const develop = rules.developBranch;
  const need = Number.isFinite(o.approvalsNeeded) && o.approvalsNeeded > 0 ? o.approvalsNeeded : 1;
  const roles = envRoles(o.envs, rules);
  const N = roles.names;
  const skipSet = new Set((o.skipLabels || []).map(lc));
  const skipped = (p) => (p.labels || []).some((l) => skipSet.has(lc(l)));

  const real = prs.filter((p) => p.state !== 'CLOSED' && !p.via);
  const toMaster = real.filter((p) => p.base === master);
  const openMaster = toMaster.filter((p) => p.state === 'OPEN');
  const masterMerged = toMaster.length > 0 && toMaster.every((p) => p.state === 'MERGED');
  const toDev = develop !== master ? real.filter((p) => p.base === develop) : [];
  const devMerged = toDev.filter((p) => p.state === 'MERGED');
  const repos = taskRepos(real, rules, { stageBranches: roles.stageBranches });
  const staged = repos.filter((r) => r.stagedAt);
  const stagedAt = staged.length ? Math.max(...staged.map((r) => r.stagedAt)) : null;

  const cells = (t.deploy && t.deploy.cells) || [];
  const cellOf = (env) => (env ? cells.find((c) => c.branch === env.branch) || null : null);
  const devCell = cellOf(roles.dev);
  const stgCell = cellOf(roles.stg);
  const prodCell = cellOf(roles.prod);
  const cs = (c) => (c ? c.state : 'none');

  const sheet = t.staging || null;
  const rows = (sheet && sheet.rows) || [];
  const rowKinds = new Set(rows.map((r) => r.kind));
  const tester = (rows.find((r) => r.tester) || {}).tester || '';

  const r = statusRank(t.status, rules, !!t.finished);
  // In the staging branch (merged there, or the sheet says it is in a batch);
  // "Selected" in the sheet only means it waits for one.
  const stgMerged = !!stagedAt || ['on', 'run', 'wait', 'fail', 'gone', 'behind'].includes(cs(stgCell)) || rows.some((x) => ['batch', 'passed', 'failed'].includes(x.kind));
  const onStg = stgMerged || rows.some((x) => x.kind === 'selected');
  let phase;
  if (r === 5) phase = 'done';
  else if (r === 4 || masterMerged) phase = 'prod';
  else if (r === 3) phase = 'pr';
  else if (r === 2) phase = 'stg';
  else if (r === null) phase = onStg ? 'stg' : 'dev';
  else phase = 'dev';
  const at = (p) => PHASE_IDS.indexOf(p);
  const past = (p) => phase === 'done' || at(phase) > at(p);

  // QA's results written on the ticket (Jira comments), per phase: a result
  // that names no environment belongs to the phase QA tests in now.
  const cm = t.comments || null;
  const nowMs = Number.isFinite(o.now) ? o.now : Date.now();
  const phaseOfEnv = (env) => (env === 'dev' || env === 'stg' || env === 'prod' ? env : phase === 'done' ? 'prod' : phase === 'pr' ? 'stg' : phase);
  const qaOf = (ph) => {
    const rs = ((cm && cm.rounds) || []).filter((x) => phaseOfEnv(x.env) === ph);
    if (!rs.length) return null;
    let n = 0;
    const rounds = rs.map((x) => ({ id: x.id || null, n: BAD.has(x.result) ? ++n : n + 1, at: x.at, by: x.by, result: x.result, summary: x.summary || '', ai: !!x.ai,
      answeredAt: x.answeredAt || null, retestAt: x.retestAt || null, url: x.url || null }));
    const last = rounds[rounds.length - 1];
    const state = BAD.has(last.result) ? (last.retestAt ? 'retest' : 'failed') : last.result === 'passed' ? 'passed' : null;
    return { rounds, last, state, fails: n };
  };
  const qa = { dev: qaOf('dev'), stg: qaOf('stg'), prod: qaOf('prod') };
  // The work branch against an environment (Deploys): every commit there?
  const behindOf = (c) => (c && c.state === 'behind' && c.commits ? c.commits.behind : 0);
  const behindNote = (c, name) => [{ t: `${c.commits.have} of ${c.commits.total} commits on ${name}` }];
  const onNote = (c, name) => [{ t: `On ${name}` }, ...(c.at ? [{ at: c.at }] : []), ...(c.commits && c.commits.total > 1 && !c.commits.behind && c.commits.have === c.commits.total ? [{ t: ` · all ${c.commits.total} commits` }] : [])];
  /** On some of the services a change needs, not on all: "On STG (api)", and which wait. */
  const partOf = (c) => {
    const x = ((c && c.repos) || []).filter((r) => r.part);
    if (!x.length || c.repos.some((r) => ['wait', 'run', 'fail'].includes(r.state) && !r.part)) return null;
    return { on: [{ t: `On ${N.stg} (${[...new Set(x.flatMap((r) => r.part.on))].join(', ')})` }, { at: Math.max(...x.map((r) => r.part.at)) }], lacking: [...new Set(x.flatMap((r) => r.part.lacking))].join(', ') };
  };
  /**
   * After QA's failure: where is the fix? null = no commit written since.
   * 'behind' not merged there (all of it) · 'way' merged, not deployed yet ·
   * 'fail' its deploy fails · 'gone' · 'on' deployed since the failure.
   */
  const fixOf = (c, q) => {
    if (!c || !c.commits || !q || !(c.commits.workAt > q.last.at)) return null;
    if (c.state === 'behind' || c.state === 'fail' || c.state === 'gone') return c.state;
    if (c.state === 'run' || c.state === 'wait') return 'way';
    if (c.state === 'on') return c.since > q.last.at ? 'on' : null;
    return null;
  };
  const failSegs = (q) => [{ t: `${q.last.result === 'failed' ? 'Failed' : q.last.result === 'blocked' ? 'Blocked' : 'Not finished'}${q.fails > 1 ? ` · round ${q.fails}` : ''} · ${q.last.by}` }, { at: q.last.at },
    ...(q.last.ai ? [{ ai: true }, { t: RESULT_WORD[q.last.result] }] : [])];
  const passSegs = (q) => [{ t: `Passed · ${q.last.by}` }, { at: q.last.at }, ...(q.last.ai ? [{ ai: true }, { t: 'passed' }] : [])];

  /** @type {Item[]} */
  const items = [];
  const add = (it) => items.push(it);

  // ------------------------------------------------------------- DEV
  const code = !!t.hasBranch || real.length > 0;
  const dev = [];
  {
    const s1 = { id: 'investigate', label: 'Investigate', st: '', note: [] };
    const s2 = { id: 'code', label: 'Code', st: '', note: [] };
    const s3 = { id: 'onDev', label: `On ${N.dev}`, st: '', note: [] };
    const s4 = { id: 'tested', label: `Tested on ${N.dev}`, st: '', note: [] };
    s1.st = code || past('dev') ? 'ok' : phase === 'dev' ? 'cur' : '';
    if (s1.st === 'cur') { s1.sub = 'Investigate'; s1.note = [{ t: 'No branch or PR of it yet' }]; }
    const merged = devMerged.length > 0;
    const openDev = toDev.filter((p) => p.state === 'OPEN');
    if (merged) s2.note = [{ t: devMerged.map(prName).join(' · ') }, { t: ` → ${develop}` }];
    else if (openDev.length) s2.note = [{ t: `${openDev.map(prName).join(' · ')} → ${develop}, open` }];
    else if (real.length) s2.note = [{ t: real.filter((p) => p.state === 'OPEN').map(prName).join(' · ') || 'PRs' }];
    s2.st = merged || past('dev') ? 'ok' : phase === 'dev' && code ? 'cur' : '';
    if (s2.st === 'cur') s2.sub = 'Code';
    const dc = cs(devCell);
    if (!roles.dev) {
      s3.st = merged ? 'ok' : past('dev') ? 'skip' : '';
    } else if (dc === 'on' || dc === 'master') {
      s3.st = 'ok';
      if (devCell.at) s3.note = onNote(devCell, N.dev);
    } else if (dc === 'behind') {
      s3.st = past('dev') ? 'ok' : 'w';
      s3.note = behindNote(devCell, N.dev);
      if (s3.st === 'w') s3.sub = 'New commits';
    } else if (dc === 'gone') {
      // Past DEV it only matters while "merge it again" is asked for.
      const g = (devCell.repos || []).find((x) => x.lost);
      const again = !!(t.deploy && t.deploy.step && t.deploy.step.branch === devCell.branch);
      s3.st = past('dev') && !again ? 'ok' : 'x';
      s3.note = [{ t: 'Removed by a reset' }, ...(g && g.lost.by ? [{ t: ` · ${g.lost.by}` }] : []), ...(g ? [{ at: g.lost.at }] : []),
        ...(!again && aheadOfReset(devCell, cells, rows, develop) ? [{ t: ` · not needed: it is on ${N.stg}` }] : [])];
      if (s3.st === 'x') s3.sub = 'Removed';
    } else if (dc === 'fail') {
      s3.st = past('dev') ? 'skip' : 'x';
      s3.note = failNote(devCell);
      if (s3.st === 'x') s3.sub = 'Deploy failed';
    } else if (dc === 'run' || dc === 'wait') {
      s3.st = past('dev') ? 'skip' : 'cur';
      s3.note = [{ t: dc === 'run' ? 'Deploying' : 'Merged, not deployed yet' }];
      if (s3.st === 'cur') s3.sub = 'Deploying';
    } else {
      s3.st = past('dev') ? 'skip' : '';
    }
    if (past('dev')) {
      s4.st = s3.st === 'skip' ? 'skip' : 'ok';
      const qa = (rules.inReview && rules.inReview[0]) || 'QA';
      s4.note = [{ t: s4.st === 'skip' ? `Skipped · moved to ${qa}` : `Moved to ${qa}` }];
      if (s3.st === 'skip' && !s3.note.length) s3.note = [{ t: 'Skipped' }];
    } else if (phase === 'dev' && (s3.st === 'ok' || dc === 'behind')) {
      s4.st = 'cur';
      s4.sub = 'Test it';
    }
    if (phase === 'dev' && qa.dev && qa.dev.state === 'failed') {
      s4.st = 'x';
      s4.sub = `QA ${RESULT_WORD[qa.dev.last.result]}`;
      s4.note = failSegs(qa.dev);
    } else if (phase === 'dev' && qa.dev && qa.dev.state === 'passed' && s4.st === 'cur') {
      s4.st = 'ok';
      s4.note = passSegs(qa.dev);
      delete s4.sub;
    }
    dev.push(s1, s2, s3, s4);

    if (phase === 'dev' && s4.st === 'x') {
      // QA's failure on DEV is the item (with the other QA steps, below).
    } else if (phase === 'dev') {
      if (dc === 'gone' && !(t.deploy && t.deploy.step) && !aheadOfReset(devCell, cells, rows, develop)) {
        const g = (devCell.repos || []).find((x) => x.lost);
        add({ phase: 'dev', src: 'own', id: 'devGone', kind: 'bad', short: [{ t: `Removed from ${N.dev}`, b: true }, { t: ' by a reset' }, ...(g ? [{ t: ' ·' }, { at: g.lost.at }] : [])],
          text: [{ t: `A reset of ${devCell.branch}${g && g.lost.by ? ` by ${g.lost.by}` : ''} took it out of ${N.dev}. Merge it again to test it there.` }] });
      } else if (dc === 'fail') {
        add(failItem('dev', devCell, N.dev));
      } else if (dc === 'behind' && t.deploy && t.deploy.step) {
        // the commits it lacks are the item (the deploys' step, below)
      } else if (s4.st === 'cur') {
        add({ phase: 'dev', src: 'own', id: 'devTest', kind: 'wait', short: [{ t: `On ${N.dev}` }, ...(devCell && devCell.at ? [{ at: devCell.at }] : []), { t: ' · test it yourself' }] });
      } else if (s3.st === 'cur') {
        add({ phase: 'dev', src: 'own', id: 'devDeploying', kind: 'wait', short: [{ t: dc === 'run' ? `Deploying to ${N.dev}` : `Merged to ${develop}, not deployed yet` }] });
      } else if (s2.st === 'cur') {
        add({ phase: 'dev', src: 'own', id: 'coding', kind: 'wait', short: [{ t: openDev.length ? `PR to ${develop} open · ${openDev.map(prName).join(', ')}` : 'Coding' }] });
      } else if (s1.st === 'cur') {
        add({ phase: 'dev', src: 'own', id: 'investigating', kind: 'wait', short: [{ t: 'Investigating · no branch yet' }] });
      }
    }
  }

  // ------------------------------------------------------------- STG
  const stg = [];
  {
    const s1 = { id: 'staged', label: `On ${N.stg === 'STG' ? 'staging' : N.stg}`, st: '', note: [] };
    const s2 = { id: 'stgDeployed', label: 'Deployed', st: '', note: [] };
    const s3 = { id: 'qaAsked', label: 'QA asked', st: '', note: [] };
    const s4 = { id: 'qaPassed', label: 'QA passed', st: '', note: [] };
    const sheetNote = rows.length ? [{ t: rows.map((x) => `${x.repo} ${x.status}${x.tester ? ` (${x.tester})` : ''}`).join(' · ') }] : [];
    if (stgMerged) {
      s1.st = 'ok';
      const into = [...new Set(staged.map((x) => x.stagedInto).filter(Boolean))];
      s1.note = [...(into.length ? [{ t: `Merged to ${into.join(', ')}` }, ...(stagedAt ? [{ at: stagedAt }] : [])] : []), ...(into.length && sheetNote.length ? [{ t: ' · ' }] : []), ...sheetNote];
    } else if (past('stg')) {
      s1.st = 'skip';
      s1.note = [{ t: 'Skipped' }];
    } else if (phase === 'stg') {
      s1.st = 'cur';
      s1.sub = rows.length ? rows[0].status : `Not on ${N.stg}`;
      s1.note = sheetNote.length ? sheetNote : [{ t: 'No PR merged into staging yet' }];
    }
    const sc = cs(stgCell);
    if (!roles.stg) {
      s2.st = s1.st === 'ok' ? 'ok' : s1.st === 'skip' ? 'skip' : '';
    } else if (sc === 'on') {
      s2.st = 'ok';
      if (stgCell.at) s2.note = onNote(stgCell, N.stg);
    } else if (sc === 'behind') {
      // On staging, not with every commit: QA would test the old one.
      s2.st = 'w';
      s2.note = behindNote(stgCell, N.stg);
      if (!past('stg')) s2.sub = 'New commits';
    } else if (sc === 'fail') {
      s2.st = past('stg') ? 'ok' : 'x';
      s2.note = failNote(stgCell);
      if (s2.st === 'x') s2.sub = 'Deploy failed';
    } else if (sc === 'gone') {
      const g = (stgCell.repos || []).find((x) => x.lost);
      s2.st = past('stg') ? 'ok' : 'x';
      s2.note = [{ t: 'Removed by a reset' }, ...(g && g.lost.by ? [{ t: ` · ${g.lost.by}` }] : []), ...(g ? [{ at: g.lost.at }] : [])];
      if (s2.st === 'x') s2.sub = 'Removed';
    } else if (sc === 'run' || sc === 'wait') {
      s2.st = past('stg') ? 'ok' : 'cur';
      const part = partOf(stgCell);
      s2.note = part ? [...part.on, { t: sc === 'run' ? ` · deploying ${part.lacking}` : ` · ${part.lacking} not deployed yet` }] : [{ t: sc === 'run' ? 'Deploying' : 'Merged, not deployed yet' }];
      // There for some of its services: QA can look at those (Auto's list says so).
      if (part) s2.part = true;
      if (s2.st === 'cur') s2.sub = 'Deploying';
    } else if (sc === 'in') {
      // Merged, and no deploy workflow is set for it: nothing more to know.
      s2.st = s1.st === 'ok' || past('stg') ? 'ok' : '';
    } else if (phase === 'stg' && s1.st === 'ok') {
      s2.st = 'cur';
      s2.sub = `Not on ${N.stg}`;
      s2.note = [{ t: `Not in ${stgCell ? stgCell.branch : 'the staging branch'} now` }];
    } else {
      s2.st = past('stg') ? (s1.st === 'skip' ? 'skip' : 'ok') : '';
    }
    const failed = rowKinds.has('failed');
    if (past('stg')) {
      s3.st = s1.st === 'skip' ? 'skip' : 'ok';
      s4.st = s1.st === 'skip' ? 'skip' : 'ok';
      s4.note = [{ t: rows.some((x) => x.kind === 'passed') ? `QA Passed${tester ? ` (${tester})` : ''}` : (rules.ready && rules.ready[0]) || 'Passed' }];
    } else if (phase === 'stg' && (s2.st === 'ok' || sc === 'behind' || qa.stg)) {
      // QA wrote a result on the ticket: it is on staging whatever the deploys say.
      if (qa.stg) {
        if (s1.st === 'cur') { s1.st = 'ok'; delete s1.sub; }
        if (s2.st === 'cur' || s2.st === '') { s2.st = 'ok'; delete s2.sub; }
      }
      s3.st = 'ok';
      s3.note = [{ t: tester ? `Tester: ${tester}` : 'QA tests on staging' }];
      const q = qa.stg;
      if (q && q.state === 'retest') {
        s3.note = [{ t: 'You asked again' }, { at: q.last.retestAt }, { t: ` · round ${q.fails + 1}` }];
        s4.st = 'cur';
        s4.sub = `QA testing · round ${q.fails + 1}`;
        s4.note = [{ t: `${tester || q.last.by} is testing · round ${q.fails + 1}` }];
      } else if (q && q.state === 'failed') {
        const prev = q.rounds.length > 1 ? q.rounds[q.rounds.length - 2] : null;
        if (prev && prev.retestAt) s3.note = [{ t: 'You asked again' }, { at: prev.retestAt }, { t: ` · round ${q.fails}` }];
        s4.st = 'x';
        s4.sub = q.fails > 1 ? `QA failed · round ${q.fails}` : 'QA failed';
        s4.note = failSegs(q);
      } else if (q && q.state === 'passed' && !failed) {
        s4.st = 'ok';
        s4.note = passSegs(q);
      } else {
        s4.st = failed ? 'x' : 'cur';
        s4.sub = failed ? 'QA failed' : 'QA testing';
        s4.note = failed ? [{ t: 'QA Failed in the staging sheet' }] : [{ t: tester ? `${tester} is testing` : 'QA is testing' }];
      }
    }
    if (past('stg') && qa.stg && qa.stg.state === 'passed' && s4.st === 'ok') s4.note = passSegs(qa.stg);
    stg.push(s1, s2, s3, s4);

    if (phase === 'stg') {
      if (sc === 'fail') add(failItem('stg', stgCell, N.stg));
      else if (sc === 'gone' && !(t.deploy && t.deploy.step)) {
        const g = (stgCell.repos || []).find((x) => x.lost);
        add({ phase: 'stg', src: 'own', id: 'stgGone', kind: 'bad', short: [{ t: `Removed from ${N.stg}`, b: true }, { t: ' by a reset' }, ...(g ? [{ t: ' ·' }, { at: g.lost.at }] : [])] });
      } else if (s4.st === 'ok' && qa.stg && qa.stg.state === 'passed') {
        add({ phase: 'stg', src: 'own', id: 'qaPassed', kind: 'wait', short: [{ t: `QA passed · ${qa.stg.last.by}` }, { at: qa.stg.last.at }, { t: ` · waiting for ${(rules.ready && rules.ready[0]) || 'the next status'}` }] });
      } else if (s4.st === 'x' && qa.stg && qa.stg.state === 'failed') {
        // the failure is the item (with the other QA steps, below)
      } else if (sc === 'behind' && t.deploy && t.deploy.step) {
        // the commits it lacks are the item (the deploys' step, below)
      } else if (s4.st === 'cur') {
        add({ phase: 'stg', src: 'own', id: 'qaTesting', kind: 'wait', short: [{ t: `On ${N.stg}` }, ...(stgCell && stgCell.at ? [{ at: stgCell.at }] : []), { t: ` · QA testing${tester ? ` (${tester})` : ''}` }] });
      } else if (s2.st === 'cur') {
        add({ phase: 'stg', src: 'own', id: 'stgDeploying', kind: 'wait',
          short: s2.part ? s2.note : [{ t: sc === 'run' ? `Deploying to ${N.stg}` : sc === 'wait' ? 'Merged to staging, not deployed yet' : `Not on ${N.stg} now` }] });
      } else if (s1.st === 'cur') {
        add({ phase: 'stg', src: 'own', id: 'notOnStg', kind: 'wait', short: [{ t: rows.length ? `In the staging sheet: ${rows.map((x) => x.status).join(', ')}` : `Not on ${N.stg} yet` }] });
      }
    }
  }

  // -------------------------------------------------------------- PR
  const pr = [];
  const counted = openMaster.filter((p) => !skipped(p));
  {
    const s1 = { id: 'review', label: 'Ready for review', st: '', note: [] };
    const s2 = { id: 'answered', label: 'Comments answered', st: '', note: [] };
    const s3 = { id: 'approved', label: `Approved ${need} of ${need}`, st: '', note: [] };
    const drafts = counted.filter((p) => p.isDraft);
    const asked = (p) => (p.asks && p.asks.length) || p.lastOtherAt || approvalCount(p) > 0;
    const blocking = counted.filter((p) => p.reviewDecision === 'CHANGES_REQUESTED' || answers(p) > 0);
    if (masterMerged || past('pr')) {
      s1.st = 'ok'; s2.st = 'ok'; s3.st = 'ok';
      if (toMaster.length) s3.note = [{ t: `${toMaster.map(prName).join(' · ')} merged` }];
    } else {
      if (!toMaster.length) {
        s1.note = [{ t: `No PR to ${master} yet` }];
        s1.st = phase === 'pr' ? 'cur' : t.next && t.next.id === 'openPrMaster' ? 'w' : '';
        if (s1.st === 'cur') s1.sub = 'No PR';
      } else if (drafts.length) {
        s1.note = [{ t: `${drafts.map(prName).join(' · ')} ${drafts.length === 1 ? 'is a draft' : 'are drafts'}` }, ...(phase === 'pr' ? [] : [{ t: `, until ${(rules.ready && rules.ready[0]) || 'ready'}` }])];
        s1.st = phase === 'pr' ? 'cur' : '';
        if (s1.st === 'cur') s1.sub = 'Draft';
      } else if (counted.length && !counted.every(asked)) {
        s1.note = [{ t: 'Out of draft, review not asked yet' }];
        s1.st = phase === 'pr' ? 'cur' : '';
        if (s1.st === 'cur') s1.sub = o.chat ? 'Post PR' : 'Ask review';
      } else if (counted.length) {
        s1.st = 'ok';
        const last = Math.max(0, ...counted.flatMap((p) => (p.asks || []).map((a) => a.at)));
        s1.note = [{ t: 'Out of draft' }, ...(last ? [{ t: ' · asked' }, { at: last }] : [])];
      }
      if (blocking.length) {
        s2.st = phase === 'pr' ? 'x' : 'w';
        const n = blocking.reduce((m, p) => m + answers(p), 0);
        s2.note = [{ t: n ? `${n} to answer on ${blocking.map(prName).join(', ')}` : `Changes requested on ${blocking.map(prName).join(', ')}` }];
        if (s2.st === 'x') s2.sub = 'Feedback';
      } else if (s1.st === 'ok') {
        s2.st = 'ok';
        s2.note = [{ t: 'Nothing to answer' }];
      }
      if (counted.length) {
        const per = counted.map((p) => `${prName(p)} ${approvalCount(p)}/${need}`);
        s3.note = [{ t: per.join(' · ') }];
        const all = counted.every((p) => approvedEnough(p, need));
        if (all && s2.st !== 'x' && s2.st !== 'w') s3.st = 'ok';
        else if (phase === 'pr' && s1.st === 'ok' && s2.st === 'ok') {
          s3.st = 'cur';
          const least = Math.min(...counted.map(approvalCount));
          s3.sub = `Review ${least}/${need}`;
        }
        const dis = counted.find((p) => p.dismissed && p.dismissed.by && p.dismissed.by.length && !approvedEnough(p, need));
        if (dis) s3.note = [...s3.note, { t: ` · approval of ${dis.dismissed.by.join(', ')} dismissed` }];
      }
    }
    pr.push(s1, s2, s3);

    if (phase === 'pr' && s3.st === 'cur') {
      const least = Math.min(...counted.map(approvalCount));
      const all = counted.flatMap((p) => p.asks || []);
      const last = Math.max(0, ...all.map((a) => a.at));
      const post = (all.find((a) => a.at === last) || {}).post;
      if (post) add({ phase: 'pr', src: 'own', id: 'reviewWait', kind: 'wait', short: [{ t: 'Posted in ' }, { t: post.thread ? post.thread.short : post.room, b: true }, { t: ' ·' }, { at: last }, { t: ` · ${least} of ${need} approval${need === 1 ? '' : 's'}` }] });
      else add({ phase: 'pr', src: 'own', id: 'reviewWait', kind: 'wait', short: [{ t: `Waiting for review · ${least} of ${need} approval${need === 1 ? '' : 's'}` }, ...(last ? [{ t: ' · asked' }, { at: last }] : [])] });
    } else if (phase === 'pr' && s3.st === 'ok') {
      add({ phase: 'pr', src: 'own', id: 'approved', kind: 'wait', short: [{ t: `Approved · waiting for the merge into ${master}` }] });
    }
  }

  // ------------------------------------------------------------ PROD
  const prod = [];
  {
    const released = (rules.released && rules.released[0]) || '';
    const s1 = { id: 'merged', label: 'Merged', st: '', note: [] };
    const s2 = { id: 'prodDeployed', label: 'Deployed', st: '', note: [] };
    const s3 = { id: 'prodAsked', label: `QA asked (${N.prod})`, st: '', note: [] };
    const s4 = { id: 'done', label: 'Done', st: '', note: [] };
    const mergedAt = masterMerged ? Math.max(0, ...toMaster.map((p) => p.closedAt || 0)) : 0;
    if (masterMerged || r >= 4) {
      s1.st = 'ok';
      if (toMaster.length) s1.note = [{ t: toMaster.map(prName).join(' · ') }, ...(mergedAt ? [{ at: mergedAt }] : [])];
    }
    const pc = cs(prodCell);
    if (phase === 'done') {
      s1.st = 'ok'; s2.st = 'ok'; s3.st = 'ok'; s4.st = 'ok';
      s4.note = [{ t: t.status || 'Done' }];
    } else if (phase === 'prod') {
      if (!roles.prod) s2.st = r >= 4 ? 'ok' : 'cur';
      else if (pc === 'on') s2.st = 'ok';
      else if (pc === 'fail') s2.st = 'x';
      else s2.st = r >= 4 ? 'ok' : 'cur';
      if (pc === 'on' && prodCell.at) s2.note = [{ t: `On ${N.prod}` }, { at: prodCell.at }];
      else if (pc === 'fail') s2.note = failNote(prodCell);
      else if (s2.st === 'cur') s2.note = [{ t: pc === 'run' ? 'Deploying' : 'Waiting for the release' }];
      if (s2.st === 'cur') s2.sub = pc === 'run' ? 'Deploying' : 'Release';
      if (s2.st === 'x') s2.sub = 'Deploy failed';
      if (r >= 4) {
        s3.st = 'ok';
        s3.note = [{ t: t.status }];
        s4.st = 'cur';
        s4.sub = 'Closing';
        s4.note = [{ t: 'QA checks it, then Done' }];
      } else if (s2.st === 'ok') {
        s3.st = 'cur';
        s3.sub = 'Ask QA';
        s3.note = [{ t: released ? `Move it to ${released} and ask QA to check ${N.prod}` : `Ask QA to check ${N.prod}` }];
      }
    }
    if (phase === 'prod' && qa.prod && qa.prod.state === 'failed') {
      s3.st = 'x';
      s3.sub = 'QA failed';
      s3.note = failSegs(qa.prod);
      if (s4.st === 'cur') { s4.st = ''; delete s4.sub; s4.note = []; }
    } else if (phase === 'prod' && qa.prod && qa.prod.state === 'passed' && s3.st !== 'x') {
      s3.st = 'ok';
      delete s3.sub;
      s3.note = passSegs(qa.prod);
      if (s4.st !== 'ok') { s4.st = 'cur'; s4.sub = 'Closing'; s4.note = [{ t: 'QA passed: Done is next' }]; }
    }
    prod.push(s1, s2, s3, s4);

    if (phase === 'prod' && s3.st === 'x') {
      // QA's failure on PROD is the item (with the other QA steps, below).
    } else if (phase === 'prod') {
      if (pc === 'fail') add(failItem('prod', prodCell, N.prod));
      else if (s4.st === 'cur') add({ phase: 'prod', src: 'own', id: 'closing', kind: 'wait', short: [{ t: `${t.status} · waiting for Done` }] });
      else if (s3.st === 'cur') {
        add({ phase: 'prod', src: 'own', id: 'prodAsk', kind: 'remind', short: [{ t: `On ${N.prod}` }, ...(prodCell && prodCell.at ? [{ at: prodCell.at }] : []), { t: released ? ` · move to ${released}, ask QA` : ' · ask QA to check it' }] });
      } else if (s2.st === 'cur') {
        add({ phase: 'prod', src: 'own', id: 'releaseWait', kind: 'wait', short: [{ t: pc === 'run' ? `Deploying to ${N.prod}` : `Merged · waiting for the ${N.prod} release` }] });
      }
    }
  }

  // ------------------------------------------- steps from the other parts
  const n = t.next;
  if (n && n.id !== 'qaTesting') add(nextItem(n, { counted, master, develop, need, phase }));
  const ss = sheet && sheet.step;
  if (ss) add(sheetItem(ss));
  const ds = t.deploy && t.deploy.step;
  if (ds) {
    const c = cells.find((x) => x.branch === ds.branch);
    const g = c && (c.repos || []).find((x) => x.lost);
    const dph = ds.branch === develop ? 'dev' : 'stg';
    if (ds.behind) {
      // Commits of the work branch that the environment lacks.
      const q = qa[dph];
      const what = `${ds.behind} new commit${ds.behind === 1 ? '' : 's'} not on ${ds.env || ds.branch}`;
      const head = fixOf(c, q) === 'behind' ? [{ t: 'Fix pushed', b: true }, { t: ` · ${what}` }] : [{ t: what, b: true }];
      // While Claude is still at it, more commits are coming: it can wait.
      const busy = !!(cm && cm.fixing);
      if (ds.id === 'mergePr') {
        add({ phase: dph, src: 'own', id: 'mergePr', kind: 'wait', prio: 1, short: [...head, { t: ` · PR #${ds.number} is open` }], text: ds.text,
          ...(/^https:\/\/github\.com\//.test(ds.url || '') ? { url: ds.url, label: 'Open PR' } : {}) });
      } else {
        add({ phase: dph, src: 'deploy', id: ds.id, kind: 'remind', ...(fixOf(c, q) === 'behind' && !busy ? { prio: 0 } : {}), label: 'Merge again', short: head, text: ds.text });
      }
    } else add({ phase: ds.branch === develop ? 'dev' : 'stg', src: 'deploy', id: ds.id, kind: 'bad', label: 'Merge again',
      short: [{ t: `Removed from ${ds.env || ds.branch}`, b: true }, { t: ' by a reset' }, ...(g ? [{ t: ' ·' }, { at: g.lost.at }] : [])], text: ds.text });
  }

  // ------------------------------------------- Jira comments
  if (cm && phase !== 'done') {
    // QA reported a failure: fix it (in the conversation that did the work).
    for (const ph of ['dev', 'stg', 'prod']) {
      const q = qa[ph];
      if (!q || q.state !== 'failed' || (ph === 'dev' && phase !== 'dev') || (ph === 'prod' && phase !== 'prod') || (ph === 'stg' && past('stg'))) continue;
      const l = q.last;
      const env = ph === 'dev' ? N.dev : ph === 'prod' ? N.prod : N.stg;
      const head = [{ t: `QA ${RESULT_WORD[l.result]}`, b: true }, ...(q.fails > 1 ? [{ t: ` · round ${q.fails}` }] : [])];
      const text = [{ t: `${l.by} reported ${l.result === 'failed' ? 'a failure' : l.result === 'blocked' ? 'that it could not be tested' : 'that testing is not finished'} on ${env}${l.summary ? `: ${l.summary}` : '.'}` }];
      if (cm.fixing) {
        add({ phase: ph, src: 'comments', id: 'qaFixing', kind: 'wait', look: 'info', text, commentId: l.id || undefined,
          short: [...head, { t: ' · being fixed in this conversation' }, ...(l.answeredAt ? [{ t: ' · you answered' }, { at: l.answeredAt }] : [])] });
        continue;
      }
      // The fix is written: say where it is, not "fix it" again.
      const cell = ph === 'dev' ? devCell : ph === 'stg' ? stgCell : null;
      const fix = fixOf(cell, q);
      if (fix === 'way') {
        add({ phase: ph, src: 'own', id: 'fixDeploying', kind: 'wait', prio: 0, look: 'info', text, commentId: l.id || undefined,
          short: [{ t: 'Fix merged', b: true }, { t: cell.state === 'run' ? ` · deploying to ${env}` : ` · waiting for the ${env} deploy` }] });
        continue;
      }
      if (fix === 'on') {
        if (l.answeredAt && l.answeredAt >= cell.since) {
          add({ phase: ph, src: 'own', id: 'fixTold', kind: 'wait', prio: 1, commentId: l.id || undefined, text,
            short: [{ t: `Fix on ${env} · you answered` }, { at: l.answeredAt }, { t: ' · QA tests it again' }] });
          continue;
        }
        const ask = o.cmd ? o.cmd('askQa', cell.env) : null;
        const total = cell.commits.total;
        add({ phase: ph, src: 'comments', id: 'askQa', kind: 'action', prio: 0, text, env: cell.env, link: l.url || undefined, commentId: l.id || undefined,
          ...(ask ? { label: 'Ask QA', command: ask } : l.url ? { label: 'Open in Jira', url: l.url } : {}),
          short: [{ t: `Fix on ${env}`, b: true }, { at: cell.since }, { t: `${total > 1 ? ` · all ${total} commits` : ''} · ask QA to test again` }] });
        continue;
      }
      // (merge it again / the failed deploy: their own items say what to do)
      if (fix === 'fail' || ((fix === 'behind' || fix === 'gone') && ds)) continue;
      const cmd = o.cmd ? o.cmd('qaFix') : null;
      add({ phase: ph, src: 'comments', id: 'qaFix', kind: 'bad', prio: l.answeredAt ? 2 : 0, text, link: l.url || undefined, commentId: l.id || undefined,
        ...(cmd ? { label: 'Fix', command: cmd } : l.url ? { label: 'Open in Jira', url: l.url } : {}),
        short: [...head, ...(l.answeredAt ? [{ t: ' · you answered' }, { at: l.answeredAt }] : [{ t: ` · ${l.by}` }]), ...(l.summary ? [{ ai: true }, { t: l.summary }] : [])] });
    }
    // Questions for the user, the one due first first (at most 3 on the bar).
    // A failure that also asks something is answered by fixing it: its Fix stands for both.
    const fixed = new Set(items.filter((it) => it.src === 'comments' && it.commentId).map((it) => it.commentId));
    const asks = (cm.list || []).filter((c) => c.state === 'ask' && c.due && !fixed.has(c.id)).sort((a, b) => a.due - b.due).slice(0, 3);
    for (const c of asks) {
      const late = nowMs > c.due;
      const soon = !late && c.due - nowMs < 3600_000;
      const cmd = c.qa && o.cmd ? o.cmd('qaReply') : null;
      const what = c.rules ? (c.replied && !c.mentions ? ' replied' : ' mentions you') : ' asked you';
      // A question that names no environment is about where the task is now.
      add({ phase: c.env ? phaseOfEnv(c.env) : phase === 'done' ? 'prod' : phase, src: 'comments', id: cmd ? 'qaReply' : 'jiraAsk', kind: late ? 'bad' : 'remind', prio: 1,
        due: c.due, dueState: late ? 'late' : soon ? 'soon' : '', commentId: c.id, link: c.url || undefined,
        ...(cmd ? { label: 'Reply', command: cmd } : c.url ? { label: 'Open in Jira', url: c.url } : {}),
        short: [{ t: c.by, b: true }, ...(c.role ? [{ role: c.role }] : []), { t: what, b: true },
          ...(c.summary ? [{ ai: true }, { t: c.summary }] : c.text ? [{ t: ` · ${clip(c.text, 90)}` }] : [])],
        text: [{ t: `${c.by}${c.role ? ` (${c.role})` : ''}: ${c.summary || clip(c.text, 240)}` }] });
    }
  }

  const cur = phase === 'done' ? 'prod' : phase;
  const order = (it) => (Number.isFinite(it.prio) ? it.prio : KIND_RANK[it.kind]) * 10 + (it.phase === cur ? 0 : 1);
  items.sort((a, b) => order(a) - order(b));

  const steps = { dev, stg, pr, prod };
  // Closed: every step counts as done (what was skipped no longer matters).
  if (phase === 'done') for (const list of Object.values(steps)) for (const x of list) { x.st = 'ok'; delete x.sub; }
  const NAMES = { dev: N.dev, stg: N.stg, pr: 'PR', prod: N.prod };
  const GATES = {
    dev: (rules.inReview && rules.inReview[0]) || 'QA',
    stg: (rules.ready && rules.ready[0]) || 'Ready',
    pr: `Merged to ${master}`,
    prod: rules.released && rules.released[0] ? `${rules.released[0]} → Done` : 'Done',
  };
  /** @type {Phase[]} */
  const phases = PHASE_IDS.map((id) => {
    const list = steps[id];
    const done = phase === 'done' || past(id) || list.every((s) => s.st === 'ok' || s.st === 'skip');
    // Something to do in another phase than the current one (answer a review
    // while QA tests on staging): counted on that phase.
    const flag = id === cur ? 0 : items.filter((it) => it.phase === id && it.kind !== 'wait').length;
    return {
      id,
      name: NAMES[id],
      state: id === cur && phase !== 'done' ? 'cur' : done ? 'done' : 'todo',
      bad: list.some((s) => s.st === 'x'),
      flag,
      steps: list,
      gate: { label: GATES[id], done: phase === 'done' || past(id) },
      ...(id !== 'pr' && qa[id] ? { rounds: qa[id].rounds } : {}),
    };
  });
  return { phase, phases, items };
}

function failNote(c) {
  const f = (c.repos || []).map((x) => x.failing).find(Boolean);
  return f ? [{ t: `Failed · ${f.name}` }, { at: f.at }] : [{ t: 'The deploy failed' }];
}

function failItem(phase, c, name) {
  const x = (c.repos || []).find((y) => y.failing);
  const f = x && x.failing;
  return {
    phase, src: 'own', id: `${phase}Fail`, kind: 'bad',
    short: [{ t: `${name} deploy failed`, b: true }, ...(x ? [{ t: ` · ${String(x.repo).split('/').pop()}` }] : []), ...(f ? [{ t: ',' }, { at: f.at }] : [])],
    text: f ? [{ t: `${f.name} failed${f.n > 1 ? ` ${f.n} times` : ''} on ${c.branch}.` }] : undefined,
    ...(f && /^https:\/\/github\.com\//.test(f.url || '') ? { url: f.url, label: 'Open run' } : {}),
  };
}

/** The next step of nextStep() as an item: its phase, a short line, a short button. */
function nextItem(n, c) {
  const one = (list) => (list.length === 1 ? prName(list[0]) : `${list.length} PRs`);
  const base = { src: 'next', id: n.id, text: n.text };
  switch (n.id) {
    case 'feedback': {
      const p = c.counted.find((x) => x.reviewDecision === 'CHANGES_REQUESTED' || answers(x) > 0) || {};
      const k = answers(p);
      return { ...base, phase: 'pr', kind: 'bad', label: 'Answer',
        short: [{ t: k ? `${k} comment${k === 1 ? '' : 's'} to answer` : 'Changes requested', b: true }, ...(p.number ? [{ t: ` · ${prName(p)}` }] : [])] };
    }
    case 'prPost': {
      const d = c.counted.filter((p) => p.isDraft);
      return { ...base, phase: 'pr', kind: 'action', label: 'Ask review', short: [{ t: d.length ? one(d) : 'The PR', b: true }, { t: d.length > 1 ? ' still drafts' : ' still a draft' }] };
    }
    case 'askReview': {
      if (!n.chat) return { ...base, phase: 'pr', kind: 'action', label: 'Ask review', short: [{ t: 'Out of draft · review not asked yet' }] };
      const ready = c.counted.filter((p) => !p.isDraft);
      const k = ready.filter((p) => p.asks && p.asks.length).length;
      return { ...base, phase: 'pr', kind: 'action', label: 'Post PR',
        short: k ? [{ t: `${k} of ${ready.length}`, b: true }, { t: ' PRs posted' }] : [{ t: 'Not posted in ' }, { t: n.chat, b: true }, { t: ' yet' }] };
    }
    case 'askAgain': {
      const w = c.counted.filter((p) => p.asks && p.asks.length && !approvedEnough(p, c.need));
      const last = Math.max(0, ...w.flatMap((p) => p.asks.map((a) => a.at)));
      return { ...base, phase: 'pr', kind: 'remind', label: 'Ask again', short: [{ t: 'No review yet' }, ...(last ? [{ t: w.some((p) => p.asks.some((a) => a.post)) ? ' · posted' : ' · asked' }, { at: last }] : [])] };
    }
    case 'reapprove': return { ...base, phase: 'pr', kind: 'remind', label: 'Ask again', short: [{ t: 'Approval dismissed', b: true }, { t: ' by a push' }] };
    case 'openPrMaster': return { ...base, phase: 'pr', kind: 'action', label: 'Open PR', short: [{ t: 'No PR to ' }, { t: c.master, code: true }, { t: ' yet' }] };
    case 'openPrDevelop': return { ...base, phase: 'dev', kind: 'action', label: 'Open PR', short: [{ t: 'No PR to ' }, { t: c.develop, code: true }, { t: ' yet' }] };
    case 'cleanWorktree': return { ...base, phase: 'prod', kind: 'action', label: 'Clean up', short: [{ t: 'Worktree still on disk' }] };
    default: return { ...base, phase: c.phase === 'done' ? 'prod' : c.phase, kind: n.kind === 'info' ? 'wait' : n.kind === 'remind' ? 'remind' : 'action', short: n.text };
  }
}

/** The staging sheet's step as an item. */
function sheetItem(s) {
  const base = { phase: 'stg', src: 'staging', id: s.id, text: s.text, ...(s.label ? { label: s.label } : {}) };
  switch (s.id) {
    case 'stgFailed': return { ...base, kind: 'bad', short: [{ t: 'QA Failed', b: true }, { t: ' in the staging sheet' }] };
    case 'stgClose': return { ...base, kind: 'remind', short: [{ t: 'Released · the sheet still says testing' }] };
    case 'stgSelect': return { ...base, kind: 'action', short: [{ t: 'Pushed · take a staging slot' }] };
    case 'stgPush': return { ...base, kind: 'wait', short: [{ t: 'Push it, then take a staging slot' }] };
    case 'stgAdd': return { ...base, kind: 'action', short: [{ t: 'No row in the staging sheet yet' }] };
    default: return { ...base, kind: s.kind === 'info' ? 'wait' : s.kind === 'remind' ? 'remind' : 'action', short: s.text };
  }
}

/**
 * Adds `progress` to every task of an /api/tasks answer (after the sheet and
 * the deploys are attached: their steps are part of it).
 * @param {{ tasks: Record<string, any> }} data
 * @param {import('./settings.js').Settings} settings
 */
export function attachProgress(data, settings) {
  const envs = settings.deploys && Array.isArray(settings.deploys.envs) ? settings.deploys.envs : [];
  const o = { envs, approvalsNeeded: settings.approvalsNeeded, skipLabels: settings.skipPrLabels, now: Date.now(), chat: !!(data.chat && data.chat.ok) };
  // GitHub is set up but was not read yet (just started): the PRs are not
  // known, so no step can be told; the page shows the bar greyed.
  const pending = !!(data.configured && data.configured.github && !(data.github && data.github.okAt));
  for (const t of Object.values(data.tasks || {})) {
    t.progress = taskProgress({
      status: t.issue ? t.issue.status : null,
      finished: !!t.finished,
      prs: t.prs,
      hasBranch: !!t.hasBranch || !!t.orphan,
      next: t.next,
      staging: t.staging,
      deploy: t.deploy,
      comments: t.comments,
    }, settings.rules, { ...o, cmd: (id, env) => buildFirstCommand(settings, { kind: 'rule', id, key: t.key, ...(env ? { env } : {}) }, t.key) });
    if (pending) t.progress.pending = true;
  }
  data.approvalsNeeded = o.approvalsNeeded || 1;
  return data;
}
