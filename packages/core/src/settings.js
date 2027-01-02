import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './paths.js';
import { ACTIVITY_KINDS, QUIET_KINDS } from './ghActivity.js';
import { defaultAuto, normalizeAuto } from './auto.js';

/**
 * Task settings, kept on this machine only (`~/.claude/csm-settings.json`).
 *
 * The repository is public: nothing company-specific (Jira site, project
 * keys, repositories, statuses, commands) is written in the code — the
 * defaults below are empty or generic, and the user fills in their own.
 * The Jira API token is NOT here: it is encrypted separately (secrets.js).
 */

/** Where a task key may be read from, in this order (a manual link always wins). */
export const KEY_SOURCES = ['branch', 'worktree', 'rename', 'prompt', 'aiTitle'];

/** Next-step rules whose button can run a command (see nextStep.js). */
export const RULE_COMMANDS = ['openPrDevelop', 'openPrMaster', 'prPost', 'feedback', 'cleanWorktree'];
/** Rules that run another rule's command: asking for (another) review is the post command. */
export const RULE_ALIASES = { askReview: 'prPost', askAgain: 'prPost', reapprove: 'prPost' };
/** Jira comment steps whose button runs a command of Task settings › Jira comments. */
export const COMMENT_COMMANDS = { qaFix: 'fix', qaReply: 'reply' };
/** Task settings › Jira comments › Check for new comments: minutes; 0 = when Jira is refreshed. */
export const COMMENT_EVERY = [0, 1, 2, 5, 10, 15, 30, 60];
/** What a person on the user's tickets is to them (Task settings › Jira comments). */
export const PERSON_ROLES = ['qa', 'planner', 'decides', 'requester', 'dev'];

const MAX_LIST = 50;
const MAX_STR = 200;
const MAX_ROUTINES = 20;

/**
 * @typedef {Object} Routine
 * @property {string} id        stable id (slug of the label)
 * @property {string} label     shown in the Routines row
 * @property {string[]} commands  first commands that mark a session as this routine,
 *                                e.g. ["/review-pr"]; the first one starts a new one
 */

/**
 * @typedef {Object} Rules
 * @property {string} developBranch   base branch of the first PR (e.g. "develop")
 * @property {string} masterBranch    base branch of the release PR (e.g. "main")
 * @property {string[]} inProgress    statuses meaning "being worked on"
 * @property {string[]} merged        statuses from "merged to develop" on, before finished
 * @property {string[]} inReview      statuses meaning "QA is testing"
 * @property {string[]} ready         statuses meaning "ready to release"
 * @property {string[]} released      statuses meaning "released, being checked" (before finished)
 * @property {Record<string, string>} commands  rule id -> first command ({key} = task key)
 */

/**
 * @typedef {Object} Settings
 * @property {string} jiraSite         https://<site> — used to open a task, and for status (P2)
 * @property {string} jiraEmail        account email for the Jira API (token is stored apart)
 * @property {string[]} projectKeys    only these key prefixes count as tasks
 * @property {Record<string, boolean>} keySources  which places to look for a key
 * @property {string} taskCommand      first command of a new session for a task ({key})
 * @property {Routine[]} routines
 * @property {string[]} finishedStatuses  tasks in these statuses fold at the bottom
 * @property {number} refreshMinutes   Jira refresh interval
 * @property {number} prMinutes        how often the user's PRs are read from GitHub (5–60)
 * @property {boolean} refreshOnIdle   also refresh a task when one of its sessions goes idle
 * @property {string[]} githubRepos    owner/name, where to look for the user's PRs
 * @property {string} githubLogin      whose PRs: a gh account ('' = gh's active account)
 * @property {number} reviewRemindDays  remind to ask again for a review after this many
 *           working days with none (0 = never)
 * @property {number} approvalsNeeded  approvals each PR to the release branch needs
 *           before it counts as approved (the team's rule; may be more than the repo's)
 * @property {string[]} skipPrLabels   PRs with one of these labels get no review
 *           reminders and no group of their own (e.g. data fixes that need no review round)
 * @property {Rules} rules
 * @property {JiraFilter[]} jiraFilters  "From Jira": saved Jira filters whose
 *           tickets with no session yet are listed, with a button to start them
 * @property {string[]} skipProjects   tickets of these projects are never listed
 *           there (e.g. requests from another team, worked on in a ticket of yours)
 * @property {boolean} queueHideStarted  leave out tickets that already have a session
 * @property {boolean} queueInMenu     also list them in the floating button's menu
 * @property {'follow'|'dark'|'light'|'off'} terminalColors  colour scheme of the
 *           Windows Terminal csm opens: follow csm's theme, always one, or WT's own
 * @property {{ dark: string, light: string }} terminalSchemes  scheme names used
 * @property {boolean} terminalTabs  open every session as a tab of ONE Windows
 *           Terminal window (named `CSM_WT_WINDOW`) instead of a window each
 * @property {{ days: number[] }} quiet  days (0 = Sunday … 6 = Saturday) csm reads
 *           nothing from outside by itself (quiet.js)
 * @property {PlanSettings} plan  "Today's plan": where the day's list is read from
 * @property {ActivitySettings} activity  GitHub activity: what to be told about, how often to look
 * @property {StagingSettings} staging  the team's staging sheet (a shared Excel workbook)
 * @property {DeploySettings} deploys  environments: their branch and deploy workflows
 * @property {{ site: string, rooms: string[] }} chat  the team chat the user's review posts are looked for in ('' = off)
 * @property {CommentSettings} comments  Jira comments on the user's tickets
 * @property {BatchSettings} batch  several tasks at once (Select tasks)
 */

/**
 * @typedef {Object} BatchSettings
 * @property {string} post       command that posts several release PRs for review:
 *           {keys}, {rebase} (`--rebase` when ticked), {where} (`--thread=<id>` |
 *           `--room` | nothing: it asks); '' = the "ask for review" command with the keys
 * @property {string[]} sections  headings a release PR's description must have
 *           before it can be posted (e.g. "Test evidence")
 */

/**
 * @typedef {Object} CommentSettings
 * @property {boolean} on        read the comments of the user's tasks' tickets (needs Jira)
 * @property {boolean} claude    Claude reads each new comment (`claude -p`, cheapest model)
 * @property {number} every      look for new comments every this many minutes, on its
 *           own (COMMENT_EVERY); 0 = whenever Jira is refreshed (`refreshMinutes`)
 * @property {number} replyHours  a question to the user is due this many working
 *           hours later (Mon–Fri 09:00–18:00)
 * @property {{ id: string, name: string, role: string }[]} people  Jira accounts and
 *           what they are to the user (PERSON_ROLES): QA's comments are test results
 * @property {string} fix        command of "QA failed → Fix" ({key}; '' = Open in Jira)
 * @property {string} reply      command of "QA asked → Reply" ({key}; '' = Open in Jira)
 */

/**
 * @typedef {Object} DeployEnv
 * @property {string} name       what the page calls it (DEV, STG, PROD…)
 * @property {string} branch     the branch it is built from; the release branch
 *           (rules.masterBranch) = the one deployed from released code
 * @property {string[]} workflows  GitHub Actions workflows that deploy it: names
 *           starting with one of these ([] = only "in the branch" is shown)
 */

/**
 * @typedef {Object} DeploySettings
 * @property {DeployEnv[]} envs  in the order shown (≤ 4)
 * @property {string} remerge    command of the "merge it again" step after a reset
 *           took a ticket out of a branch ({key}, {branch}; '' = no button)
 * @property {string} askQa      command that asks QA to test on an environment
 *           ({key}, {env}; '' = no button)
 * @property {{ folder: string, runs: string[] }[]} services  which deploy a changed
 *           folder needs: words of the workflow names ("api/" → "deploy api"). None =
 *           any deploy with the commit counts
 * @property {string} chat       link of the chat told before a staging deploy (opened, never written to)
 * @property {{ name: string, tz: string }[]} zones  time zones of that message, the first leads
 * @property {{ run: string, who: string }[]} affects  who a deploy touches: a word of the workflow name → people
 * @property {number} every      minutes between two reads (2–60), while the list is open
 */

/**
 * @typedef {Object} StagingSettings
 * @property {string} workbook   its SharePoint / OneDrive address (a sharing link
 *           works too), or a full path to an .xlsx file ('' = the feature is off)
 * @property {string} link       a sharing link of the same workbook ('' = none): only
 *           read, through its download, to check a write on the shared file itself
 *           rather than on this computer's copy (Excel's cache can hold changes it
 *           has not uploaded yet)
 * @property {string} name       the user's name in its Assignee column
 * @property {string[]} testers  names of the Tester column csm may fill in, when
 *           the ticket's Reporter or a co-worker is one of them
 * @property {number} every      minutes between two reads (5–120), while the list is open
 */

/**
 * @typedef {Object} ActivitySettings
 * @property {number} every   minutes between two checks (1–30), while csm is in use
 * @property {Record<string, boolean>} notify  per kind (ACTIVITY_KINDS): a Windows
 *           notification from the floating button
 * @property {Record<string, boolean>} list    per kind: shown in the GitHub activity list
 */

/**
 * @typedef {Object} PlanSettings
 * @property {string[]} files    full paths of .md / .txt files, `{date}` = today
 *           (YYYY-MM-DD), a leading `~` = the home folder; the first that
 *           exists is read. Empty = only a list pasted into the page.
 * @property {boolean} remind    notify (floating button) at `remindAt` while
 *           a ticket of the list still has no conversation
 * @property {string} remindAt   HH:MM
 * @property {boolean} showButton  Today button + count in the header and the button's menu
 */

/**
 * @typedef {Object} JiraFilter
 * @property {string} id        the filter's number (…/issues/?filter=<id>)
 * @property {string} name      its name in Jira (cached for the settings dialog)
 * @property {string} command   first command for a ticket of it ({key}; '' = the task command)
 * @property {'new'|'resume'} run  start a new session, or resume the session named `session`
 * @property {string} session   name (/rename) of the session to resume
 */

/** Colour scheme of the terminals csm opens (Windows Terminal). */
export const TERMINAL_COLORS = ['follow', 'dark', 'light', 'off'];
/** Names of the schemes csm installs (core/terminalTheme.js). */
export const CSM_SCHEMES = { dark: 'CSM Dark', light: 'CSM Light' };
/**
 * Name of the Windows Terminal window the sessions open in as tabs
 * (settings.terminalTabs): `wt -w <name> new-tab` creates it the first time
 * and adds a tab to it after that — the user's other WT windows are never used.
 */
export const CSM_WT_WINDOW = 'csm';
const MAX_FILTERS = 10;

/** @returns {Settings} */
export function defaultSettings() {
  return {
    jiraSite: '',
    jiraEmail: '',
    projectKeys: [],
    keySources: Object.fromEntries(KEY_SOURCES.map((k) => [k, true])),
    taskCommand: '',
    routines: [],
    finishedStatuses: ['Done'],
    refreshMinutes: 5,
    prMinutes: 10,
    refreshOnIdle: true,
    githubRepos: [],
    githubLogin: '',
    reviewRemindDays: 2,
    approvalsNeeded: 1,
    skipPrLabels: [],
    rules: {
      developBranch: 'develop',
      masterBranch: 'main',
      inProgress: ['In Progress'],
      merged: [],
      inReview: [],
      ready: [],
      released: [],
      commands: Object.fromEntries(RULE_COMMANDS.map((k) => [k, ''])),
    },
    jiraFilters: [],
    skipProjects: [],
    queueHideStarted: true,
    queueInMenu: true,
    terminalColors: 'follow',
    terminalSchemes: { ...CSM_SCHEMES },
    terminalTabs: false,
    plan: { files: [], remind: false, remindAt: '15:00', showButton: true },
    activity: {
      every: 2,
      notify: Object.fromEntries(ACTIVITY_KINDS.map((k) => [k, !QUIET_KINDS.includes(k)])),
      list: Object.fromEntries(ACTIVITY_KINDS.map((k) => [k, true])),
    },
    staging: { workbook: '', link: '', name: '', testers: [], every: 15 },
    deploys: { envs: [], remerge: '', askQa: '', services: [], every: 5, chat: '', zones: [], affects: [] },
    comments: { on: true, claude: true, every: 0, replyHours: 4, people: [], fix: '', reply: '' },
    batch: { post: '', sections: [] },
    chat: { site: '', rooms: [] },
    auto: defaultAuto(),
    quiet: { days: [] },
  };
}

/** @returns {string} */
export function settingsPath() {
  return path.join(configDir(), 'csm-settings.json');
}

/** A short single-line string: control characters and quotes removed. */
function cleanStr(v, max = MAX_STR) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u001f\u007f"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** @returns {string[]} */
function cleanList(v, test = () => true, max = MAX_LIST) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    const s = cleanStr(x);
    if (s && test(s) && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
/** A GitHub login (same as github.js GH_LOGIN_RE). */
const GH_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
/** Name of a deploy environment: a short word (DEV, STG, PROD, QA-2…). */
const ENV_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,11}$/;
const MAX_ENVS = 4;
/** A folder of a repository, from its root. */
const FOLDER_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const MAX_SERVICES = 20;
/** Tasks in one batch command, and how long that command may get. */
export const MAX_BATCH = 12;
export const MAX_BATCH_COMMAND = 600;

/**
 * A first command: a slash command plus plain arguments. Starts with `/` (so
 * claude never reads it as one of its own flags), no quotes or control
 * characters (it travels as one argv entry through wt / PowerShell).
 * `{key}` is the only placeholder.
 * @param {*} v @returns {string} '' when not acceptable
 */
export function cleanCommand(v, max = MAX_STR) {
  const s = cleanStr(v, max);
  if (!s) return '';
  if (!/^\/[A-Za-z0-9][\w:.-]*( [\w{}:.,/#@=+-]+)*$/.test(s)) return '';
  return s;
}

/**
 * Jira site: https only, a bare origin (no path, no credentials).
 * @param {*} v @returns {string} '' when not acceptable
 */
export function cleanSite(v) {
  const s = cleanStr(v);
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.')) return '';
  return u.origin;
}

const WORKBOOK_EXT = /\.(xlsx|xlsm|xlsb)$/i;
/**
 * Where a shared workbook is: a https address on SharePoint / OneDrive for
 * work — the file's own (…/Documents/…/Name.xlsx) or a sharing link
 * (…/:x:/g/…, replaced by the file's own once found: workbookLink.js) — or a
 * full path on this computer. Query and fragment are
 * dropped (Excel opens the address without them).
 * @param {*} v @returns {string} '' when not acceptable
 */
export function cleanWorkbook(v) {
  const s = cleanStr(v, 1000);
  if (!s) return '';
  if (/^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/])/.test(s)) return WORKBOOK_EXT.test(s) && !/[<>|?*]/.test(s) ? s : '';
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !/\.sharepoint\.(com|us|cn|de)$/i.test(u.hostname)) return '';
  const p = u.pathname;
  // "Copy link" for people who have access already: the file's own path after /:x:/r
  if (/^\/:x:\/r\//i.test(p)) return WORKBOOK_EXT.test(p) ? u.origin + p.slice('/:x:/r'.length) : '';
  if (!(WORKBOOK_EXT.test(p) || (/^\/:x:\//i.test(p) && !/\.aspx$/i.test(p)))) return '';
  return u.origin + p;
}

/** A person's name as the sheet writes it: letters first, so it is never read as a formula. */
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,'()_-]{0,59}$/u;

/** @param {string} label */
function slugOf(label) {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'routine';
}

/** A time zone this system knows ("Asia/Seoul"). */
function isZone(tz) {
  if (!tz) return false;
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true; } catch { return false; }
}

/**
 * Validate a settings object (from the file or from the page): anything that
 * is not the right shape falls back to the default. Never throws.
 * @param {*} raw
 * @returns {Settings}
 */
export function normalizeSettings(raw) {
  const d = defaultSettings();
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = d;
  out.jiraSite = cleanSite(r.jiraSite);
  out.jiraEmail = /^[^\s@]{1,100}@[^\s@]{1,100}$/.test(cleanStr(r.jiraEmail)) ? cleanStr(r.jiraEmail) : '';
  out.projectKeys = cleanList(r.projectKeys, (s) => PROJECT_KEY_RE.test(s));
  if (r.keySources && typeof r.keySources === 'object') {
    for (const k of KEY_SOURCES) if (typeof r.keySources[k] === 'boolean') out.keySources[k] = r.keySources[k];
  }
  out.taskCommand = cleanCommand(r.taskCommand);
  if (Array.isArray(r.routines)) {
    const ids = new Set();
    for (const x of r.routines.slice(0, MAX_ROUTINES)) {
      if (!x || typeof x !== 'object') continue;
      const label = cleanStr(x.label, 40);
      const commands = cleanList(x.commands, (s) => !!cleanCommand(s), 10);
      if (!label || !commands.length) continue;
      let id = cleanStr(x.id, 40).toLowerCase().replace(/[^a-z0-9-]/g, '') || slugOf(label);
      while (ids.has(id)) id += '-2';
      ids.add(id);
      out.routines.push({ id, label, commands });
    }
  }
  if (Array.isArray(r.finishedStatuses)) out.finishedStatuses = cleanList(r.finishedStatuses);
  const mins = Number(r.refreshMinutes);
  if (Number.isFinite(mins)) out.refreshMinutes = Math.min(60, Math.max(1, Math.round(mins)));
  const prMins = Number(r.prMinutes);
  if (Number.isFinite(prMins) && prMins > 0) out.prMinutes = Math.min(60, Math.max(5, Math.round(prMins)));
  if (typeof r.refreshOnIdle === 'boolean') out.refreshOnIdle = r.refreshOnIdle;
  out.githubRepos = cleanList(r.githubRepos, (s) => REPO_RE.test(s), 20);
  out.githubLogin = typeof r.githubLogin === 'string' && GH_LOGIN_RE.test(r.githubLogin.trim()) ? r.githubLogin.trim() : '';
  const days = Number(r.reviewRemindDays);
  if (Number.isFinite(days)) out.reviewRemindDays = Math.min(10, Math.max(0, Math.round(days)));
  const need = Number(r.approvalsNeeded);
  if (Number.isFinite(need)) out.approvalsNeeded = Math.min(5, Math.max(1, Math.round(need)));
  out.skipPrLabels = cleanList(r.skipPrLabels, (s) => s.length <= 50, 10);
  const rr = r.rules && typeof r.rules === 'object' ? r.rules : {};
  for (const b of ['developBranch', 'masterBranch']) {
    const v = cleanStr(rr[b], 100);
    if (BRANCH_RE.test(v)) out.rules[b] = v;
  }
  for (const k of ['inProgress', 'merged', 'inReview', 'ready', 'released']) {
    if (Array.isArray(rr[k])) out.rules[k] = cleanList(rr[k]);
  }
  if (rr.commands && typeof rr.commands === 'object') {
    for (const k of RULE_COMMANDS) out.rules.commands[k] = cleanCommand(rr.commands[k]);
  }
  if (Array.isArray(r.jiraFilters)) {
    for (const x of r.jiraFilters) {
      if (!x || typeof x !== 'object') continue;
      const id = cleanFilterId(x.id);
      if (!id || out.jiraFilters.some((f) => f.id === id)) continue;
      out.jiraFilters.push({
        id,
        name: cleanStr(x.name, 100),
        command: cleanCommand(x.command),
        run: x.run === 'resume' ? 'resume' : 'new',
        session: cleanStr(x.session, 80),
      });
      if (out.jiraFilters.length >= MAX_FILTERS) break;
    }
  }
  out.skipProjects = cleanList(Array.isArray(r.skipProjects) ? r.skipProjects.map((s) => String(s).toUpperCase()) : [], (s) => PROJECT_KEY_RE.test(s), 20);
  if (typeof r.queueHideStarted === 'boolean') out.queueHideStarted = r.queueHideStarted;
  if (typeof r.queueInMenu === 'boolean') out.queueInMenu = r.queueInMenu;
  if (TERMINAL_COLORS.includes(r.terminalColors)) out.terminalColors = r.terminalColors;
  const ts = r.terminalSchemes && typeof r.terminalSchemes === 'object' ? r.terminalSchemes : {};
  for (const k of ['dark', 'light']) {
    const v = cleanSchemeName(ts[k]);
    if (v) out.terminalSchemes[k] = v;
  }
  if (typeof r.terminalTabs === 'boolean') out.terminalTabs = r.terminalTabs;
  const qd = r.quiet && Array.isArray(r.quiet.days) ? r.quiet.days : [];
  out.quiet.days = [0, 1, 2, 3, 4, 5, 6].filter((d) => qd.includes(d));
  const pl = r.plan && typeof r.plan === 'object' ? r.plan : {};
  out.plan.files = cleanList(pl.files, (s) => s.length <= 300 && /\.(md|txt)$/i.test(s), 5);
  if (typeof pl.remind === 'boolean') out.plan.remind = pl.remind;
  if (typeof pl.remindAt === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(pl.remindAt.trim())) out.plan.remindAt = pl.remindAt.trim();
  if (typeof pl.showButton === 'boolean') out.plan.showButton = pl.showButton;
  const ac = r.activity && typeof r.activity === 'object' ? r.activity : {};
  const every = Number(ac.every);
  if (Number.isFinite(every)) out.activity.every = Math.min(30, Math.max(1, Math.round(every)));
  for (const part of ['notify', 'list']) {
    const v = ac[part] && typeof ac[part] === 'object' ? ac[part] : {};
    for (const k of ACTIVITY_KINDS) if (typeof v[k] === 'boolean') out.activity[part][k] = v[k];
  }
  const sg = r.staging && typeof r.staging === 'object' ? r.staging : {};
  out.staging.workbook = cleanWorkbook(sg.workbook);
  const link = cleanWorkbook(sg.link);
  if (/^https:\/\/[^/]+\/:x:\//i.test(link)) out.staging.link = link; // a sharing link only
  const me = cleanStr(sg.name, 60);
  if (NAME_RE.test(me)) out.staging.name = me;
  out.staging.testers = cleanList(sg.testers, (s) => NAME_RE.test(s), 20);
  const read = Number(sg.every);
  if (Number.isFinite(read)) out.staging.every = Math.min(120, Math.max(5, Math.round(read)));
  const dp = r.deploys && typeof r.deploys === 'object' ? r.deploys : {};
  for (const e of Array.isArray(dp.envs) ? dp.envs : []) {
    if (!e || typeof e !== 'object') continue;
    const name = cleanStr(e.name, 40); // too long → refused, not cut
    const branch = cleanStr(e.branch, 100);
    if (!ENV_NAME_RE.test(name) || !BRANCH_RE.test(branch)) continue;
    if (out.deploys.envs.some((x) => x.branch === branch || x.name.toLowerCase() === name.toLowerCase())) continue;
    const wf = Array.isArray(e.workflows) ? e.workflows : typeof e.workflows === 'string' ? e.workflows.split(',') : [];
    out.deploys.envs.push({ name, branch, workflows: cleanList(wf.map((x) => cleanStr(x, 80)), (x) => x.length > 0, 10) });
    if (out.deploys.envs.length >= MAX_ENVS) break;
  }
  out.deploys.remerge = cleanCommand(dp.remerge);
  out.deploys.askQa = cleanCommand(dp.askQa);
  for (const x of Array.isArray(dp.services) ? dp.services : []) {
    if (!x || typeof x !== 'object') continue;
    const folder = cleanStr(x.folder, 100).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const runs = cleanList(Array.isArray(x.runs) ? x.runs.map((r) => cleanStr(r, 80)) : [], () => true, 10);
    if (!FOLDER_RE.test(folder) || folder.includes('..') || !runs.length) continue;
    if (out.deploys.services.some((y) => y.folder.toLowerCase() === folder.toLowerCase())) continue;
    out.deploys.services.push({ folder, runs });
    if (out.deploys.services.length >= MAX_SERVICES) break;
  }
  const dChat = cleanStr(dp.chat, 600);
  if (/^https:\/\/[^\s"'<>\\]+$/i.test(dChat)) out.deploys.chat = dChat;
  for (const z of Array.isArray(dp.zones) ? dp.zones : []) {
    const name = cleanStr(z && z.name, 8);
    const tz = cleanStr(z && z.tz, 50);
    if (!/^[A-Za-z][A-Za-z0-9+-]*$/.test(name) || !isZone(tz) || out.deploys.zones.length >= 3) continue;
    out.deploys.zones.push({ name, tz });
  }
  for (const a of Array.isArray(dp.affects) ? dp.affects : []) {
    const run = cleanStr(a && a.run, 80);
    const who = cleanStr(a && a.who, 200);
    if (run && who && out.deploys.affects.length < 20) out.deploys.affects.push({ run, who });
  }
  const dEvery = Number(dp.every);
  if (Number.isFinite(dEvery)) out.deploys.every = Math.min(60, Math.max(2, Math.round(dEvery)));
  const cm = r.comments && typeof r.comments === 'object' ? r.comments : {};
  for (const k of ['on', 'claude']) if (typeof cm[k] === 'boolean') out.comments[k] = cm[k];
  const cEvery = Number(cm.every);
  if (COMMENT_EVERY.includes(cEvery)) out.comments.every = cEvery;
  const hrs = Number(cm.replyHours);
  if (Number.isFinite(hrs)) out.comments.replyHours = Math.min(40, Math.max(1, Math.round(hrs)));
  for (const p of Array.isArray(cm.people) ? cm.people : []) {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !/^[A-Za-z0-9:_-]{6,128}$/.test(p.id)) continue;
    if (!PERSON_ROLES.includes(p.role) || out.comments.people.some((x) => x.id === p.id)) continue;
    out.comments.people.push({ id: p.id, name: cleanStr(p.name, 80), role: p.role });
    if (out.comments.people.length >= MAX_LIST) break;
  }
  out.comments.fix = cleanCommand(cm.fix);
  out.comments.reply = cleanCommand(cm.reply);
  const bt = r.batch && typeof r.batch === 'object' ? r.batch : {};
  // Team chat: where the user's review posts are looked for (read only).
  const ch = r.chat && typeof r.chat === 'object' ? r.chat : {};
  out.chat.site = cleanSite(ch.site);
  out.chat.rooms = cleanList(ch.rooms, (x) => x.length <= 60 && !/[\u0000-\u001f\u007f]/.test(x), 5);
  out.batch.post = cleanCommand(bt.post);
  out.batch.sections = cleanList(bt.sections, (x) => x.length <= 60, 5);
  out.auto = normalizeAuto(r.auto);
  return out;
}

/**
 * A Jira filter's id: its number, or a link that has `filter=<number>` in it.
 * @param {*} v @returns {string} '' when not one
 */
export function cleanFilterId(v) {
  const s = typeof v === 'number' && Number.isInteger(v) ? String(v) : cleanStr(v, 400);
  const m = /^(\d{1,12})$/.exec(s) || /[?&]filter=(\d{1,12})(?:&|#|$)/.exec(s);
  return m ? String(Number(m[1])) : '';
}

/**
 * A Windows Terminal colour scheme name. It goes to `wt --colorScheme` as one
 * argument (wt escapes `;` there, see launcher.js), so only plain names.
 * @param {*} v @returns {string} '' when not acceptable
 */
export function cleanSchemeName(v) {
  const s = cleanStr(v, 60);
  return /^[\w ().+-]{1,60}$/.test(s) ? s : '';
}

/**
 * Read the settings file. Missing or broken → defaults. Never throws.
 * @returns {Settings}
 */
export function readSettings() {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(settingsPath(), 'utf8')));
  } catch {
    return defaultSettings();
  }
}

/**
 * Validate and save (atomically). Returns what was saved.
 * @param {*} raw
 * @returns {Promise<Settings>}
 */
export async function writeSettings(raw) {
  const s = normalizeSettings(raw);
  const file = settingsPath();
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(tmp, JSON.stringify(s, null, 2), 'utf8');
  await fsp.rename(tmp, file);
  return s;
}

/**
 * The first command for a new session, built here from the settings — the
 * page only says which kind it wants, never the text.
 * @param {Settings} settings
 * @param {{ kind?: string, id?: string, key?: string }|null|undefined} fc
 * @param {string|null} taskKey   key of the task the session is for
 * @returns {string|null}
 */
export function buildFirstCommand(settings, fc, taskKey) {
  if (!fc || typeof fc !== 'object') return null;
  const key = typeof fc.key === 'string' && fc.key ? fc.key : taskKey;
  const fill = (tpl) => {
    if (!tpl) return null;
    if (tpl.includes('{key}')) {
      if (!key) return null;
      return cleanCommand(tpl.replaceAll('{key}', key)) || null;
    }
    return tpl;
  };
  if (fc.kind === 'todo') return fill(settings.taskCommand);
  if (fc.kind === 'routine') {
    const r = settings.routines.find((x) => x.id === fc.id);
    return r ? fill(r.commands[0]) : null;
  }
  if (fc.kind === 'rule' && fc.id === 'remerge') {
    // After a reset took the ticket out of an environment's branch: merge it
    // into that branch again. The branch must be one of the environments'.
    const env = (settings.deploys ? settings.deploys.envs : []).find((e) => e.branch === fc.branch);
    const tpl = settings.deploys ? settings.deploys.remerge : '';
    if (!env || !tpl) return null;
    if (tpl.includes('{key}') && !key) return null;
    return cleanCommand(tpl.replaceAll('{branch}', env.branch).replaceAll('{key}', key || '')) || null;
  }
  if (fc.kind === 'rule' && fc.id === 'askQa') return buildBatchCommand(settings, { id: 'askQa', keys: key ? [key] : [], env: fc.env });
  if (fc.kind === 'rule' && Object.hasOwn(COMMENT_COMMANDS, String(fc.id))) {
    // A Jira comment's button (QA failed → Fix, QA asked → Reply).
    return settings.comments ? fill(settings.comments[COMMENT_COMMANDS[String(fc.id)]]) : null;
  }
  if (fc.kind === 'rule') {
    const id = Object.hasOwn(RULE_ALIASES, String(fc.id)) ? RULE_ALIASES[String(fc.id)] : String(fc.id);
    return RULE_COMMANDS.includes(id) ? fill(settings.rules.commands[id]) : null;
  }
  if (fc.kind === 'filter') {
    // A ticket of a "From Jira" filter: that filter's command, else the task
    // command; the key is added when the template doesn't place it.
    const f = (settings.jiraFilters || []).find((x) => x.id === fc.id);
    if (!f || !key || !/^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(key)) return null;
    const tpl = f.command || settings.taskCommand;
    if (!tpl) return null;
    return fill(tpl.includes('{key}') ? tpl : `${tpl} {key}`);
  }
  return null;
}

/**
 * One command for several tasks (Select tasks): ask QA to test them on an
 * environment, or post their release PRs for review. {key} and {keys} both
 * become the keys, separated by spaces; a word whose placeholder is empty is
 * left out. Built here, like every command: the page names keys and choices.
 * @param {Settings} settings
 * @param {{ id: 'askQa'|'post', keys: string[], env?: string, rebase?: boolean, room?: boolean, thread?: string|null }} o
 * @returns {string|null}
 */
export function buildBatchCommand(settings, o) {
  const keys = [...new Set((o && o.keys) || [])].filter((k) => /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(String(k)));
  if (!keys.length || keys.length > MAX_BATCH) return null;
  const put = { key: keys.join(' '), keys: keys.join(' ') };
  let tpl = '';
  if (o.id === 'askQa') {
    const env = (settings.deploys ? settings.deploys.envs : []).find((e) => e.name === o.env);
    if (!env) return null;
    tpl = settings.deploys.askQa;
    put.env = env.name.replace(/\s+/g, '-');
  } else if (o.id === 'post') {
    tpl = (settings.batch && settings.batch.post) || settings.rules.commands.prPost;
    if (o.thread && !THREAD_ID_RE.test(o.thread)) return null;
    put.rebase = o.rebase ? '--rebase' : '';
    put.where = o.thread ? `--thread=${o.thread}` : o.room ? '--room' : '';
    put.thread = o.thread || '';
  }
  if (!tpl || !/\{keys?\}/.test(tpl)) return null;
  const words = tpl.split(' ').map((w) => {
    const names = [...w.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    if (names.some((n) => Object.hasOwn(put, n) && !put[n])) return '';
    return w.replace(/\{(\w+)\}/g, (all, n) => (Object.hasOwn(put, n) ? put[n] : all));
  }).filter(Boolean);
  const cmd = words.join(' ');
  return cmd.length <= MAX_BATCH_COMMAND ? cleanCommand(cmd, MAX_BATCH_COMMAND) || null : null;
}

/** A chat thread's id, as a command gets it. */
const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{5,127}$/;

/**
 * The thread id in a pasted link: a long hex id wherever it is (some chats
 * put a letter in front of it), else the last part of the fragment, a query
 * value or the path. Only the id goes into the command, never the link.
 * @param {*} v @returns {string|null}
 */
export function threadIdOf(v) {
  const s = typeof v === 'string' ? v.trim().slice(0, 1000) : '';
  if (!s) return null;
  const hex = [...s.matchAll(/[0-9a-f]{32,128}(?![0-9a-z])/gi)].pop();
  if (hex) return hex[0].toLowerCase();
  let part = s;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      part = u.hash.length > 1 ? u.hash.slice(1) : u.pathname.replace(/\/+$/, '').split('/').pop() || '';
    } catch { return null; }
  }
  return THREAD_ID_RE.test(part) ? part : null;
}
