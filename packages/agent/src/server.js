import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  scanSessions,
  scanMetrics,
  sessionTokenChart,
  searchSessions,
  filterSessions,
  findSession,
  openSession,
  startNewSession,
  recentFolders,
  resolveFolder,
  pickFolder,
  dockPipWindow,
  toggleFavorite,
  deleteSession,
  restoreSession,
  projectsDir,
  generateChatter,
  resolveClaudeBin,
  readSettings,
  writeSettings,
  buildFirstCommand,
  parseTaskInput,
  updateState,
  readState,
  quietState,
  quietSwitch,
  updateBranchHistory,
  localDate,
  saveJiraToken,
  deleteJiraToken,
  hasJiraToken,
  loadJiraToken,
  testJira,
  normalizeSettings,
  TASK_KEY_RE,
  schemeFor,
  claudeThemeFile,
  installTerminalSchemes,
  fragmentPath,
  findWindowsTerminal,
  cleanFilterId,
  trashStats,
  emptyTrash,
  listTerminalSchemes,
  tabBarState,
  setTabBarFollows,
  wtSettingsFiles,
  CSM_TABBAR_THEME,
  CSM_SCHEMES,
  CSM_WT_WINDOW,
  TERMINAL_COLORS,
  readReviewLog,
  appendReviewLog,
  reviewLogStats,
  prRef,
  ACTIVITY_KINDS,
  attachProgress,
  claudeStatus,
  claudeBinNow,
  liveSessionMap,
  CLAUDE_INSTALL,
  AUTO_GROUPS,
  AUTO_PRESETS,
  autoItemsOf,
  PRESET_NAMES,
  AUTO_MODES,
} from '@csm/core';
import { createTaskService } from './taskService.js';
import { createChatService } from './chatService.js';
import { createPlanService } from './planService.js';
import { createActivityService } from './activityService.js';
import { createStagingService } from './stagingService.js';
import { createStartupService } from './startupService.js';
import { createDeployService } from './deployService.js';
import { createBatchService } from './batchService.js';
import { createBriefService } from './briefService.js';
import { createEnvDeployService } from './envDeployService.js';
import { createCommentService } from './commentService.js';
import { createAutoService } from './autoService.js';
import { createSetupService } from './setupService.js';
import { publicDir } from '@csm/ui/dir';
import { createLiveHub } from './live.js';
import { createFrontHub } from './front.js';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4777;
const MAX_BULK = 500; // cap bulk delete/restore payload size

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

/**
 * Create (but do not start) the agent HTTP server.
 *
 * Security model (this process can spawn `claude`, so the surface must be tiny):
 *  - binds 127.0.0.1 only (never 0.0.0.0)
 *  - per-run random token required on every /api request (header or ?token)
 *  - Host header allowlist defeats DNS-rebinding
 *  - /api/open only accepts a sessionId that exists in the current scan;
 *    it never takes a path or command from the client. When the conversation
 *    is already running, the PID to bring forward comes from Claude Code's
 *    own process registry, never from the request
 *  - /api/new is the one route that takes a path: the folder to start a new
 *    conversation in. It must be an existing directory given as a full path;
 *    the program is always `claude`, its session id is generated here, and
 *    the client only adds an optional display name (control characters and
 *    quotes stripped, passed as a single argument — never through a shell)
 *    and the skip-permissions flag. /api/folders/pick only opens the native
 *    folder dialog; the path it returns still goes through /api/new's checks
 *  - `placeRect` (desktop widget) only says where csm puts the terminal it is
 *    opening or switching to: four integers, nothing else is taken from it
 *  - tasks: /api/task/* only accept a sessionId from the current scan and a
 *    key of the configured shape; a new session's first command is built
 *    here from the settings file — the page only names its kind. The Jira
 *    token goes from the page to the DPAPI store once and is never sent back
 *    (GET /api/settings says only whether one is stored); Jira is called with
 *    GET only, at the configured https site
 *  - /api/terminal/tabbar takes only `follow` (true / false): it edits the
 *    `theme` of Windows Terminal's own settings.json files, found here —
 *    no path comes from the request
 *  - GitHub activity: GET only toward GitHub (gh api graphql searches, the
 *    same account and token rules as the PRs); /api/activity/read only marks
 *    events already in the list (by id) or all of them;
 *    /api/settings/activity changes one kind's flags or the interval.
 *    Comment text from other people goes to the page as text only
 *  - staging sheet: the workbook opened is the one in the settings file
 *    (/api/staging/test opens the one being typed, read-only, macros off).
 *    A change names one of the user's own rows as last read and "set to
 *    selected / batch / passed" or "take the due date / priority / tester
 *    from Jira"; a new row names a repo of one of their tasks. The values
 *    are built here, and a cell that changed since it was shown is not written
 *
 * @param {Object} [opts]
 * @param {string} [opts.token]  override token (testing)
 * @param {number} [opts.cacheMs] how long a scan is reused (default 3000)
 * @param {Parameters<typeof createLiveHub>[0]} [opts.live]  live hub options (testing)
 * @param {Partial<Parameters<typeof createFrontHub>[0]>} [opts.front]  "terminal in front" options (testing)
 * @param {string[]} [opts.wtSettingsFiles]  Windows Terminal settings.json files (testing:
 *   never the real ones)
 * @returns {{ server: http.Server, token: string }}
 */
/** This app's version (Task settings › App › Export writes it in the file). */
const APP_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '';
  } catch {
    return '';
  }
})();

export function createServer(opts = {}) {
  const token = opts.token || crypto.randomBytes(24).toString('base64url');
  const cacheMs = opts.cacheMs ?? 3000;
  const liveHub = createLiveHub(opts.live);
  const frontHub = createFrontHub({ liveHub, ...(opts.front || {}) });
  // Review posts in the team chat: tests get it only by asking (chatDeps).
  const chat = createChatService(opts.chatDeps);
  const taskService = opts.taskService || createTaskService({ chat, ...(opts.taskDeps || {}) });
  const planService = createPlanService({ taskService, now: opts.planNow });
  const activity = createActivityService({ taskService, ...(opts.activityDeps || {}) });
  const staging = createStagingService({ taskService, ...(opts.stagingDeps || {}) });
  const deploys = createDeployService({ activity, ...(opts.deployDeps || {}) });
  const comments = createCommentService({ taskService, activity, ...(opts.commentDeps || {}) });
  // Full task data (progress attached) for Auto's watching: what /api/tasks
  // sends, kept a minute; read again when older and Auto asks.
  let lastTasks = { at: 0, data: null };
  const batch = createBatchService({ tasks: () => lastTasks.data, activity, ...(opts.batchDeps || {}) });
  const envDeploy = createEnvDeployService({ taskService, deploys, ...(opts.deployDeps && opts.deployDeps.deployReader ? { deployReader: opts.deployDeps.deployReader } : {}), ...(opts.envDeployDeps || {}) });
  const briefs = createBriefService({ taskService, ...(opts.briefDeps || {}) });
  // Quiet mode (core quiet.js): nothing is read from outside by itself. What
  // the user clicks (Refresh, Read now, a dialog) still is.
  const clock = opts.quietNow || Date.now;
  const quiet = (settings = readSettings()) => quietState(settings, readState().quiet, clock());
  const auto = createAutoService({
    readSettings,
    isQuiet: () => quiet().on,
    // the port this agent answers on (a session must never call it)
    agentPort: () => { const ad = server.address(); return ad && typeof ad === 'object' ? ad.port : null; },
    getSessions: () => getSessions(),
    taskService,
    activity,
    taskData: async () => {
      if (Date.now() - lastTasks.at < 60_000 && lastTasks.data) return lastTasks.data;
      const settings = readSettings();
      const all = await getSessions();
      return fullTaskData(settings, all, { wait: true });
    },
    // The staging sheet, for a ticket whose checklist says Do it: what the
    // task's own step asks, through the same checks as the dialogs.
    sheet: async (key, stepId) => {
      const settings = readSettings();
      const all = await getSessions();
      const data = await staging.attach(taskService.info(all, settings), all, settings, { fresh: true });
      const step = data.tasks[key] && data.tasks[key].staging && data.tasks[key].staging.step;
      if (!step || step.id !== stepId) return null; // done meanwhile
      if (stepId === 'stgAdd') {
        const i = await staging.addInfo(settings, data, all, key);
        const repos = i.rows.map((r) => r.repo).filter((r) => (step.add || []).includes(r));
        const late = i.rows.some((r) => repos.includes(r.repo) && r.notPushed);
        const status = step.status === 'selected' && !late ? 'selected' : 'waiting';
        await staging.add(settings, data, all, { key, repos, status, tester: i.tester || '' });
        return { what: `added ${repos.join(', ')} as ${status === 'selected' ? 'Selected' : 'Waiting'}` };
      }
      const picks = (step.changes || []).filter((x) => x.set === 'batch');
      if (!picks.length) throw new Error('the fix is not pushed yet');
      const list = staging.plan(settings, data, picks).map((x) => x.change);
      await staging.write(settings, data, list.map((x) => ({ id: x.id, set: x.set, tok: x.tok })));
      return { what: `back to In Batch: ${list.map((x) => x.repo).join(', ')}` };
    },
    ...(opts.autoDeps || {}),
  });
  /** /api/tasks' data with everything attached (Auto reads it while watching). */
  async function fullTaskData(settings, all, o = {}) {
    const q = quiet(settings).on;
    if (!q) await taskService.ensureFresh(settings, all, { wait: o.wait !== false, extraKeys: planService.keys(settings) });
    const data = taskService.info(all, settings);
    if (!q) comments.maybeRead(settings, data);
    await staging.attach(data, all, settings, {});
    if (!q) deploys.maybeRead(settings);
    comments.attach(data, settings, all);
    deploys.attach(data, settings, {});
    attachProgress(data, settings);
    batch.attach(data, settings);
    lastTasks = { at: Date.now(), data };
    return data;
  }

  /**
   * /api/auto…: today's Auto list. Keys must be task keys of the configured
   * projects; commands are built from the settings (autoService), never sent.
   */
  async function handleAuto(req, res, url) {
    if (req.method === 'GET' && url.pathname === '/api/auto') return send(res, 200, await auto.info());
    if (req.method === 'GET' && url.pathname === '/api/auto/log') {
      const k = url.searchParams.get('key');
      const key = k ? parseTaskInput(k, readSettings().projectKeys) : null;
      if (k && !key) return send(res, 400, { error: 'Not a task key' });
      return send(res, 200, { events: auto.history(key) });
    }
    if (req.method === 'GET' && url.pathname === '/api/auto/brief') {
      const s = readSettings();
      const key = parseTaskInput(url.searchParams.get('key') || '', s.projectKeys);
      if (!key) return send(res, 400, { error: 'Not a task key' });
      return send(res, 200, await briefs.get(s, key));
    }
    if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
    const body = (await readJson(req)) || {};
    const settings = readSettings();
    const keyOf = (v) => (typeof v === 'string' ? parseTaskInput(v, settings.projectKeys) : null);
    if (url.pathname === '/api/auto/edit') {
      const add = (Array.isArray(body.add) ? body.add : []).slice(0, 12).map((a) => ({ key: keyOf(a && a.key), mode: a && AUTO_MODES.includes(a.mode) ? a.mode : 'auto', from: a && a.from === 'qa' ? 'qa' : null })).filter((a) => a.key);
      const keys = (v) => (Array.isArray(v) ? v : []).slice(0, 24).map(keyOf).filter(Boolean);
      const remove = (Array.isArray(body.remove) ? body.remove : []).map(keyOf).filter(Boolean);
      const mode = body.mode && keyOf(body.mode.key) && AUTO_MODES.includes(body.mode.mode) ? { key: keyOf(body.mode.key), mode: body.mode.mode } : null;
      const modes = (Array.isArray(body.modes) ? body.modes : []).slice(0, 24).map((m) => ({ key: keyOf(m && m.key), mode: m && m.mode })).filter((m) => m.key && AUTO_MODES.includes(m.mode));
      const on = typeof body.on === 'boolean' ? body.on : null;
      if (on === true && !settings.auto.command && !settings.taskCommand) return send(res, 400, { error: 'Set the task command in Task settings › Tasks first.' });
      await auto.edit({ add, remove, mode, modes, order: keys(body.order), again: keys(body.again), on });
      if (on === true || (add.length && on !== false)) auto.tick().catch(() => {});
      if (add.length) briefs.warm(settings, add.map((a) => a.key));
      return send(res, 200, await auto.info());
    }
    if (url.pathname === '/api/auto/answer') {
      // Option numbers of the questions as last read, or the user's own words:
      // kept in the ticket's file as data, never part of a command.
      const list = (Array.isArray(body.answers) ? body.answers : []).slice(0, 12)
        .map((a) => ({ key: keyOf(a && a.key), at: Number(a && a.at), picks: (Array.isArray(a && a.picks) ? a.picks : []).slice(0, 6) }));
      if (list.some((a) => !a.key || !Number.isFinite(a.at))) return send(res, 400, { error: 'Not a task key' });
      const r = await auto.answer(list);
      if (r.error) return send(res, r.status || 409, r);
      auto.tick().catch(() => {});
      return send(res, 200, await auto.info());
    }
    const key = keyOf(body.key);
    if (!key) return send(res, 400, { error: 'Not a task key' });
    if (url.pathname === '/api/auto/start') {
      // Start (or send the next step to) one ticket now: investigate when it
      // has not started, implement once it is planned. Rounds start by themselves.
      const r = await auto.start(key);
      return send(res, r.error ? (r.status || 409) : 200, r);
    }
    if (url.pathname === '/api/auto/restart') {
      const r = await auto.restart(key);
      if (r.error) return send(res, r.status || 409, r);
      auto.tick().catch(() => {});
      return send(res, 200, await auto.info());
    }
    if (url.pathname === '/api/auto/stop') {
      const r = await auto.stop(key);
      return send(res, r.error ? 409 : 200, r);
    }
    if (url.pathname === '/api/auto/done' || url.pathname === '/api/auto/skip') {
      const r = await (url.pathname.endsWith('done') ? auto.markDone(key) : auto.skip(key));
      if (!r.error) auto.tick().catch(() => {});
      return send(res, r.error ? (r.status || 409) : 200, r);
    }
    if (url.pathname === '/api/auto/tab') {
      const r = await auto.tab(key);
      return send(res, r.error ? 409 : 200, r);
    }
    return send(res, 404, { error: 'not found' });
  }

  const setup = createSetupService({ readSettings, taskService, getSessions: () => getSessions(), appVersion: APP_VERSION, ...(opts.setupDeps || {}) });
  /** Top-left of the free area beside the pinned Sessions window (last dock). */
  let pipFree = null;
  /** csm's theme on the page that last said (POST /api/ui-theme): terminal colours follow it. */
  let uiTheme = null;
  let schemesInstalled = false;
  const wtFiles = () => opts.wtSettingsFiles || wtSettingsFiles();

  /**
   * How a terminal csm opens now looks: its colours (settings.terminalColors:
   * the WT scheme and claude's matching theme) and, with settings.terminalTabs,
   * the one Windows Terminal window it goes into as a tab. The page's theme
   * comes with the request, else the last one a page reported. CSM's own
   * schemes are (re)installed as a WT fragment the first time they are used.
   * @param {*} body
   */
  function colors(body) {
    const t = body && (body.theme === 'dark' || body.theme === 'light') ? body.theme : uiTheme;
    const settings = readSettings();
    const tabs = settings.terminalTabs ? { window: CSM_WT_WINDOW } : {};
    const { scheme, claudeTheme } = schemeFor(settings, t);
    if (!scheme) return tabs;
    if (!schemesInstalled && Object.values(CSM_SCHEMES).includes(scheme) && opts.installSchemes !== false) {
      schemesInstalled = true;
      installTerminalSchemes().catch(() => {});
    }
    const settingsFile = claudeTheme ? claudeThemeFile(claudeTheme) : null;
    return { ...tabs, colorScheme: scheme, ...(settingsFile ? { settingsFile } : {}) };
  }

  /** @type {{ at: number, data: import('@csm/core').Session[] }|null} */
  let cache = null;
  /** The scan that is running: shared by everyone who asks meanwhile (a page asks for three things at once). */
  let scanning = null;
  /** Something changed: the next request scans again, not the scan that started before it. */
  function dropCache() { cache = null; scanning = null; }
  async function getSessions() {
    const now = Date.now();
    if (cache && now - cache.at < cacheMs) return cache.data;
    if (scanning) return scanning;
    const mine = scanSessions().then((data) => {
      if (scanning === mine) cache = { at: now, data };
      kickBranchHistory(data);
      return data;
    }).finally(() => { if (scanning === mine) scanning = null; });
    scanning = mine;
    return mine;
  }

  // Every branch of a conversation (for "3+ task branches = not filed") is
  // read in the background after the list is on screen, cached by byte
  // offset; when it learns something new the next request rescans.
  let branchRunning = false;
  let branchRun = Promise.resolve();
  let branchAt = 0;
  // Also every conversation active today or open: the keys typed in its
  // prompts are Today's plan's suggestions (planSuggestions).
  function kickBranchHistory(data) {
    if (branchRunning || Date.now() - branchAt < 30_000 || opts.branchHistory === false) return;
    const today = localDate(Date.now());
    const files = data
      .filter((s) => (s.task && (s.task.source === 'multi' || (s.task.key && s.task.source !== 'linked')))
        || s.live || localDate(s.mtime) === today)
      .map((s) => ({ file: s.file, size: s.size }));
    if (!files.length) return;
    branchRunning = true;
    branchRun = updateBranchHistory(files)
      .then((changed) => { if (changed) dropCache(); })
      .catch(() => {})
      .finally(() => { branchRunning = false; branchAt = Date.now(); });
  }

  // The desktop app's start screen: everything the list shows, read at once.
  const startup = createStartupService({
    getSessions,
    branchesRead: () => branchRun,
    taskService,
    staging,
    deploys,
    extraKeys: planService.keys,
    // "Is this branch pushed?" of the sheet's rows (git, ~0.7s), kept for the list.
    prepare: async (settings) => {
      const all = await getSessions();
      await staging.attach(taskService.info(all, settings), all, settings);
    },
  });

  /**
   * Find a session for an action (Open) without a full rescan when the last
   * scan already has it: Open is clicked on the list that scan produced, and
   * a rescan costs ~200ms on every click (the cache is only 3s). Its live
   * state is read fresh by openSession anyway. Rescans when the id is not in
   * the last scan, or its transcript has gone (deleted elsewhere).
   * @param {string} id
   * @param {string} [slug]
   */
  async function findForAction(id, slug) {
    if (cache) {
      const hit = findSession(cache.data, id, { slug });
      if (hit.match && fs.existsSync(hit.match.file)) return hit;
    }
    return findSession(await getSessions(), id, { slug });
  }

  // --- Office agent chatter (demand-driven) ---
  // We only spawn `claude` to refresh the line pool when a client is actually
  // polling /api/chatter (i.e. someone is viewing the Office with chatter on).
  // No client polling -> no spawn -> no token spend.
  const CHATTER_TTL_MS = 45000;
  /** @type {Record<string,string[]>|null} */
  let chatter = null;
  let chatterAt = 0;
  let chatterRefreshing = false;
  async function refreshChatter() {
    if (chatterRefreshing) return;
    if (!resolveClaudeBin()) return; // no claude on this machine -> UI uses its static pool
    chatterRefreshing = true;
    try {
      const lines = await generateChatter();
      if (lines) { chatter = lines; chatterAt = Date.now(); }
    } catch {
      // swallow: keep whatever pool we already had; UI has a fallback anyway
    } finally {
      chatterRefreshing = false;
    }
  }

  /** /api/staging/*: the team's staging sheet (stagingService.js). */
  async function handleStaging(req, res, url) {
    const what = `${req.method} ${url.pathname.slice('/api/staging/'.length)}`;
    const settings = readSettings();
    const body = req.method === 'POST' ? (await readJson(req)) || {} : {};
    const key = (v) => (typeof v === 'string' && TASK_KEY_RE.test(v) ? v : null);
    try {
      if (what === 'POST test') return send(res, 200, await staging.test(body));
      if (!staging.on(settings)) return send(res, 409, { error: 'Set up the workbook and your name in Task settings › Staging first.' });
      if (what === 'POST refresh') {
        const r = await staging.read(settings, { fresh: true });
        return send(res, r.ok ? 200 : 502, r.ok ? { ok: true } : { error: r.error });
      }
      // The desktop app's SharePoint sign-in, for the saved workbook only.
      if (what === 'POST signin') return send(res, 200, await staging.signIn(settings));
      if (what === 'POST signout') return send(res, 200, await staging.signOut(settings));
      if (what === 'POST skip') {
        if (!key(body.key)) return send(res, 400, { error: 'not a task key' });
        await staging.skip(body.key, body.skip !== false);
        return send(res, 200, { ok: true });
      }
      // Writes on their way / just finished (ids, states, outcomes: nothing of the sheet).
      if (what === 'GET jobs') return send(res, 200, { jobs: staging.jobs() });
      if (!['POST plan', 'POST write', 'GET add', 'POST add', 'GET bulk', 'POST bulk'].includes(what)) return send(res, 404, { error: 'not found' });
      const all = await getSessions();
      const data = await staging.attach(taskService.info(all, settings), all, settings, { fresh: true });
      // background: answered at once with a job (202); the page asks GET jobs how it went.
      const opts = { background: body.background === true };
      const done = (r) => send(res, r && r.job ? 202 : 200, r);
      if (what === 'POST plan') return send(res, 200, { changes: staging.plan(settings, data, body.changes).map((x) => x.change) });
      if (what === 'POST write') return done(await staging.write(settings, data, Array.isArray(body.changes) ? body.changes : [], opts));
      if (what === 'GET bulk') return send(res, 200, await staging.bulkInfo(settings, data, all));
      if (what === 'POST bulk') return done(await staging.bulk(settings, data, all, { adds: body.adds, changes: body.changes }, opts));
      const k = key(what === 'GET add' ? url.searchParams.get('key') : body.key);
      if (!k) return send(res, 400, { error: 'not a task key' });
      if (what === 'GET add') return send(res, 200, await staging.addInfo(settings, data, all, k));
      return done(await staging.add(settings, data, all, { key: k, repos: body.repos, status: body.status, tester: typeof body.tester === 'string' ? body.tester : '' }, opts));
    } catch (err) {
      if (err && err.status) return send(res, err.status, { error: err.message });
      throw err;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${HOST}`);

      // --- security gate (skip for static GET of the app shell) ---
      const isApi = url.pathname.startsWith('/api/');

      if (!hostAllowed(req.headers.host)) {
        return send(res, 403, { error: 'forbidden host' });
      }

      if (isApi && !tokenOk(req, url, token)) {
        return send(res, 401, { error: 'unauthorized' });
      }

      // --- routes ---
      if (req.method === 'GET' && url.pathname === '/api/stream') {
        return handleStream(req, res);
      }

      if (req.method === 'GET' && url.pathname === '/api/live') {
        return handleLive(req, res, liveHub);
      }

      if (req.method === 'GET' && url.pathname === '/api/front') {
        return handleFront(req, res, frontHub);
      }

      if (req.method === 'GET' && url.pathname === '/api/monitor') {
        // One-shot metrics snapshot (polling fallback for the SSE stream).
        const data = await scanMetrics();
        return send(res, 200, data);
      }

      if (req.method === 'GET' && url.pathname === '/api/chatter') {
        // Return the cached line pool immediately (never spawn in the request
        // path). This poll is itself the "someone is watching" signal: after
        // answering, kick a background refresh if the pool is stale. When the
        // pool is empty (no claude / not generated yet) the client falls back
        // to its own static lines.
        send(res, 200, { lines: chatter || {}, at: chatterAt });
        if (Date.now() - chatterAt >= CHATTER_TTL_MS) refreshChatter();
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/session') {
        const id = url.searchParams.get('id');
        if (!id) return send(res, 400, { error: 'missing id' });
        const slug = url.searchParams.get('slug') || undefined;
        const { sessions } = await scanMetrics();
        const { match, ambiguous } = findSession(sessions, id, { slug });
        if (!match) {
          return send(res, ambiguous.length ? 409 : 404, {
            error: ambiguous.length ? 'ambiguous id' : 'unknown id',
          });
        }
        // tokenBuckets: tokens-over-time for this one session's chart, bucketed
        // server-side so the (broadcast) /api/stream snapshot stays small.
        const tokenBuckets = await sessionTokenChart(match.file);
        return send(res, 200, { session: { ...match, tokenBuckets } });
      }

      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        const q = url.searchParams.get('q') || '';
        const all = await getSessions();
        // Branch list (from the full set) so the UI can offer a branch filter.
        const branches = [...new Set(all.map((s) => s.branch).filter(Boolean))].sort();
        let sessions = q.trim() ? searchSessions(all, q, { extra: taskService.statusOf }) : all;
        sessions = filterSessions(sessions, {
          runningOnly: url.searchParams.get('running') === '1',
          favoritesOnly: url.searchParams.get('fav') === '1',
          hideOrphans: url.searchParams.get('orphans') === '0',
          branch: url.searchParams.get('branch') || undefined,
          recentDays: Number(url.searchParams.get('recent')) || undefined,
        });
        // branchPending: every branch of the conversations is still being read
        // (first run); the page asks again shortly, as the filing may change.
        return send(res, 200, { sessions, count: sessions.length, branches, branchPending: branchRunning });
      }

      if (url.pathname === '/api/startup' && (req.method === 'POST' || req.method === 'GET')) {
        // The desktop app's start screen. POST reads what is due (the same
        // sources and intervals as /api/tasks); GET says how far it is.
        if (req.method === 'POST') startup.begin(readSettings(), { quiet: quiet().on });
        return send(res, 200, startup.view());
      }

      if (req.method === 'GET' && url.pathname === '/api/tasks') {
        const all = await getSessions();
        const settings = readSettings();
        const key = url.searchParams.get('refresh');
        // The sheet is read while a page shows its tasks, not for the
        // floating button's own polling (it would start Excel all day). Not
        // after GitHub (~4s): beside it.
        // Quiet: only when the user asked (Read now, the From Jira sync button).
        const qm = quiet(settings);
        const force = url.searchParams.get('force') === '1';
        const read = !qm.on || force;
        if (read && url.searchParams.get('summary') !== '1') staging.maybeRead(settings);
        if (read || url.searchParams.get('queue') === '1') await taskService.ensureFresh(settings, all, {
          force,
          key: key && TASK_KEY_RE.test(key) ? key : undefined,
          queue: url.searchParams.get('queue') === '1',
          wait: url.searchParams.get('now') !== '1',
          extraKeys: planService.keys(settings),
        });
        const data = taskService.info(all, settings);
        // Jira comments: read again when a ticket changed (Jira's refresh
        // brings its `updated`), in the background like the deploys.
        if (read) comments.maybeRead(settings, data);
        await staging.attach(data, all, settings, { fresh: !!key });
        // Deploys: gh only (no Excel), so the floating button's polling reads
        // them too: a reset that takes a ticket out is told even with no page open.
        // (QA's results first: a fix that reached the environment is told after a failure.)
        if (read) deploys.maybeRead(settings);
        data.quiet = qm;
        comments.attach(data, settings, all);
        deploys.attach(data, settings, url.searchParams.get('summary') === '1' ? {} : {
          extra: planService.keys(settings).filter((k) => !data.tasks[taskService.rollupOf(k)]).map((k) => ({ key: k, prs: taskService.prsOfKey(k) })),
        });
        batch.attach(data, settings);
        if (url.searchParams.get('summary') === '1') {
          // The floating button's menu: "Start from Jira (N)" lists a few.
          const q = data.queue;
          const queue = q ? {
            inMenu: q.inMenu,
            count: q.items.length,
            items: q.items.slice(0, 8).map((it) => ({ key: it.key, summary: it.summary, filter: it.filter, due: it.dueLabel ? it.dueLabel.text : null, command: it.command })),
            filters: q.filters.map((f) => ({ id: f.id, name: f.name, run: f.run, session: f.session, target: f.target, folder: f.folder })),
          } : null;
          return send(res, 200, { quiet: qm.on, actionable: data.actionable, configured: data.configured, routines: data.routines, queue });
        }
        // Where each task is (DEV / STG / PR / PROD) and what to do now: from
        // everything above, so it goes last.
        attachProgress(data, settings);
        lastTasks = { at: Date.now(), data };
        return send(res, 200, data);
      }

      if (url.pathname === '/api/claude' && req.method === 'GET') {
        // Claude Code on this computer: installed, signed in, version. Only
        // `loggedIn` and the plan are kept from `claude auth status`.
        const st = await claudeStatus({ fresh: url.searchParams.get('fresh') === '1' });
        return send(res, 200, {
          state: st.state, version: st.version, onPath: st.onPath, shim: st.shim, loggedIn: st.loggedIn, plan: st.plan,
          features: st.features, install: CLAUDE_INSTALL, platform: process.platform,
        });
      }

      if (url.pathname.startsWith('/api/auto')) return await handleAuto(req, res, url);
      if (url.pathname.startsWith('/api/setup/')) return await setup.handle(req, res, url, { send, readJson });

      if (url.pathname.startsWith('/api/staging/') && (req.method === 'POST' || req.method === 'GET')) {
        return await handleStaging(req, res, url);
      }

      if (url.pathname === '/api/env-deploy' || url.pathname.startsWith('/api/env-deploy/')) {
        // Deploy STG (envDeployService.js): start takes only ids of workflows
        // of the last info; branch and repository come from the settings.
        const settings = readSettings();
        try {
          if (req.method === 'GET' && url.pathname === '/api/env-deploy') return send(res, 200, await envDeploy.status(settings));
          if (req.method === 'GET' && url.pathname === '/api/env-deploy/info') return send(res, 200, await envDeploy.info(settings));
          if (req.method === 'POST' && url.pathname === '/api/env-deploy/start') return send(res, 200, await envDeploy.start(settings, (await readJson(req)) || {}));
        } catch (e) {
          return send(res, e && e.code === 'gh' ? 502 : 409, { error: String((e && e.message) || e).slice(0, 300), code: (e && e.code) || null });
        }
        return send(res, 404, { error: 'not found' });
      }

      if (req.method === 'POST' && url.pathname === '/api/deploys/refresh') {
        // The deploy details' Refresh: read now (at most every 15s). Takes nothing.
        const settings = readSettings();
        if (!deploys.on(settings)) return send(res, 409, { error: 'Set up the environments in Task settings › Deploys first.' });
        await deploys.readSoon(settings);
        return send(res, 200, { ok: true, error: deploys.error() });
      }

      if (req.method === 'POST' && url.pathname.startsWith('/api/batch/')) {
        // Several tasks at once (batchService.js): keys of the tasks last
        // sent + choices; the command is built from the settings.
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        if (url.pathname === '/api/batch/watch') {
          return send(res, 200, { ok: true, ...(await batch.watch(settings, body.keys, body.on !== false)) });
        }
        if (url.pathname === '/api/batch/info') {
          const all = await getSessions();
          return send(res, 200, { ...(await batch.info(settings, body)), last: batch.lastSession(body.action, all), folder: taskService.startFolder(settings, null, all) });
        }
        const c = batch.command(settings, body);
        if (url.pathname === '/api/batch/preview') return send(res, 200, { command: c.command, thread: c.thread, error: c.error });
        if (url.pathname === '/api/batch/start') {
          if (!c.command) return send(res, 400, { error: c.error });
          const all = await getSessions();
          const last = body.run === 'last' ? batch.lastSession(body.action, all) : null;
          let r;
          if (last) {
            r = await handleOpen(res, { ...body, id: last.id, slug: last.slug, fork: false, command: undefined }, findForAction, pipFree, { prompt: c.command, colors: colors(body) });
          } else {
            const cwd = taskService.startFolder(settings, null, all);
            if (!cwd) return send(res, 409, { error: 'No folder to start it in yet: start a task in its repository first.' });
            const day = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
            r = await handleNew(res, { ...body, cwd, name: `${body.action === 'post' ? 'PR posts' : 'Ask QA'} · ${day}`, taskKey: undefined, firstCommand: undefined }, pipFree, colors(body), c.command);
          }
          if (r && !r.dryRun) { await batch.started(body.action, r.id); dropCache(); }
          return;
        }
        return send(res, 404, { error: 'not found' });
      }

      if (req.method === 'POST' && url.pathname === '/api/deploys/skip') {
        // "Not needed": the commits an environment lacks of a task's work, as
        // last shown, are not asked for until the work branch moves.
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        const key = typeof body.key === 'string' ? parseTaskInput(body.key, settings.projectKeys) : null;
        const t = key && lastTasks.data && lastTasks.data.tasks[key];
        const cell = t && t.deploy && t.deploy.cells.find((c) => !c.release && c.branch === body.branch);
        if (!cell) return send(res, 404, { error: 'That task has nothing on that environment.' });
        await deploys.skip(key, cell, body.undo === true);
        return send(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/api/activity') {
        // GitHub activity (bell, floating button). Asking is what keeps it
        // checked: a check runs when the last one is older than the interval.
        const settings = readSettings();
        const q = quiet(settings).on;
        if (!q) activity.maybeCheck(settings);
        return send(res, 200, { ...activity.view(settings, { summary: url.searchParams.get('summary') === '1' }), quiet: q });
      }

      if (req.method === 'POST' && url.pathname === '/api/activity/check') {
        // "Check now" (the popup's footer): at most every 15 seconds.
        const settings = readSettings();
        await activity.checkSoon(settings);
        return send(res, 200, activity.view(settings));
      }

      if (req.method === 'POST' && url.pathname === '/api/activity/read') {
        const body = (await readJson(req)) || {};
        await activity.markRead({ ids: Array.isArray(body.ids) ? body.ids : [], all: body.all === true });
        const v = activity.view(readSettings(), { summary: true });
        return send(res, 200, { ok: true, unread: v.unread });
      }

      if (url.pathname.startsWith('/api/comments/')) {
        // Jira comments (commentService.js). people: seen on the user's
        // tickets, or ?q= people of the saved Jira site by name (GET only);
        // dismiss: "No answer needed" on a comment the store holds (someone
        // else's), or taken back; refresh: read now (at most every 15s).
        const settings = readSettings();
        if (!comments.on(settings)) return send(res, 409, { error: 'Set up Jira (Task settings › Tasks / Jira) and turn on Jira comments first.' });
        if (req.method === 'GET' && url.pathname === '/api/comments/people') {
          const q = (url.searchParams.get('q') || '').trim();
          try {
            return send(res, 200, await comments.people(settings, q.length >= 2 ? q : ''));
          } catch (err) {
            return send(res, 502, { error: String(err && err.message ? err.message : err) });
          }
        }
        if (req.method === 'POST' && url.pathname === '/api/comments/dismiss') {
          const body = (await readJson(req)) || {};
          if (typeof body.id !== 'string' || !/^\d{1,15}$/.test(body.id)) return send(res, 400, { error: 'not a comment id' });
          const ok = await comments.dismiss(body.id, body.undo === true);
          return send(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'not a comment on your tickets' });
        }
        if (req.method === 'POST' && url.pathname === '/api/comments/refresh') {
          const all = await getSessions();
          await comments.refresh(settings, taskService.info(all, settings));
          return send(res, 200, { ok: true });
        }
        return send(res, 404, { error: 'not found' });
      }

      if (req.method === 'POST' && url.pathname === '/api/pr/asked') {
        // "Asked again" in the PR details: the user asked for a review
        // outside csm. Only one of the user's open PRs (last read); the URL
        // written is GitHub's. Undo = `cancel` with the time of that request,
        // which must be in the log.
        const body = (await readJson(req)) || {};
        const repo = typeof body.repo === 'string' ? body.repo : '';
        const number = Number(body.number);
        const pr = Number.isInteger(number) ? taskService.openPr(repo, number) : null;
        if (!pr || !pr.url) return send(res, 404, { error: 'That PR is not one of your open PRs (last read).' });
        if (body.cancel !== undefined) {
          const at = Number(body.cancel);
          const list = readReviewLog().get(prRef(pr.repo, pr.number)) || [];
          if (!list.some((a) => a.at === at)) return send(res, 404, { error: 'no such request' });
          await appendReviewLog({ url: pr.url, cancel: at });
          return send(res, 200, { ok: true });
        }
        const at = await appendReviewLog({ url: pr.url, to: 'marked in csm' });
        return send(res, 200, { ok: true, at });
      }

      if (req.method === 'POST' && url.pathname === '/api/queue/start') {
        // "From Jira": start a ticket of a saved filter. Only a ticket Jira
        // listed in that filter (last read), and the command is built here
        // from the settings: the page names the filter and the ticket.
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        const f = settings.jiraFilters.find((x) => x.id === body.filter);
        if (!f) return send(res, 404, { error: 'That filter is not in Task settings any more.' });
        const key = typeof body.key === 'string' && TASK_KEY_RE.test(body.key) ? body.key : null;
        const ticket = key ? taskService.queueTicket(f.id, key) : null;
        if (!ticket) return send(res, 404, { error: `${key || 'That ticket'} is not in the filter ${f.name || f.id} any more.` });
        const command = buildFirstCommand(settings, { kind: 'filter', id: f.id, key }, key);
        if (!command) return send(res, 400, { error: 'Set up a command for this filter (or the task command) in Task settings.' });
        const all = await getSessions();
        const started = (how, id) => updateState((st) => {
          const cut = Date.now() - 60 * 86400_000;
          st.queueStarted = Object.fromEntries(Object.entries(st.queueStarted || {}).filter(([, v]) => v && v.at > cut));
          st.queueStarted[key] = { at: Date.now(), filter: f.id, how, id };
        });
        if (f.run === 'resume' && body.mode !== 'new') {
          const target = taskService.resumeTarget(f, all);
          if (target) {
            const r = await handleOpen(res, { ...body, id: target.id, slug: target.projectSlug, fork: false }, findForAction, pipFree, { prompt: command, colors: colors(body) });
            if (r && !r.dryRun) { await started('resume', target.id); dropCache(); }
            return;
          }
        }
        const name = `${key} ${ticket.summary || ''}`.trim().slice(0, 80);
        const linkable = parseTaskInput(key, settings.projectKeys) === key;
        const cwd = taskService.startFolder(settings, f, all);
        if (!cwd) {
          return send(res, 409, { error: 'No folder to start it in yet', needNew: true, command, name, taskKey: linkable ? key : null });
        }
        const r = await handleNew(res, {
          ...body, cwd, name, taskKey: linkable ? key : undefined, firstCommand: { kind: 'filter', id: f.id, key },
        }, pipFree, colors(body));
        if (r && !r.dryRun) {
          if (r.linkTo) await updateState((st) => { st.links[r.id] = r.linkTo; });
          await started('new', r.id);
          dropCache();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/queue/hide') {
        // "Hide until tomorrow" (or back): only a ticket of a saved filter.
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        const key = typeof body.key === 'string' && TASK_KEY_RE.test(body.key) ? body.key : null;
        if (!key || !settings.jiraFilters.some((f) => taskService.queueTicket(f.id, key))) return send(res, 404, { error: 'Not a ticket of your filters' });
        const d = new Date();
        const until = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
        await updateState((st) => {
          const now = Date.now();
          st.queueHidden = Object.fromEntries(Object.entries(st.queueHidden || {}).filter(([, v]) => Number(v) > now));
          if (body.hide === false) delete st.queueHidden[key];
          else st.queueHidden[key] = until;
        });
        return send(res, 200, { ok: true, key, until: body.hide === false ? null : until });
      }

      if (req.method === 'GET' && url.pathname === '/api/plan') {
        // Today's plan: the day's list (file in the settings, or pasted today)
        // and each ticket's state against the conversations.
        const all = await getSessions();
        const settings = readSettings();
        if (!quiet(settings).on) await taskService.ensureFresh(settings, all, { extraKeys: planService.keys(settings) });
        const data = planService.info(settings, all);
        if (url.searchParams.get('summary') === '1') {
          // The floating button: its menu item and the reminder.
          const open = data.items.filter((i) => !i.parked);
          return send(res, 200, {
            date: data.date,
            showButton: data.showButton,
            remind: data.remind,
            configured: data.configured,
            hasList: !!data.source,
            counts: data.counts,
            noSession: open.filter((i) => i.state === 'none').map((i) => i.key).slice(0, 8),
          });
        }
        return send(res, 200, data);
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/check') {
        // Task settings: what the files being typed would give today. Only
        // full .md / .txt paths are looked at; nothing but whether each one
        // exists, how many tickets the first one has and a few of its lines.
        // Plus the conversations never suggested (their titles).
        const body = (await readJson(req)) || {};
        return send(res, 200, planService.check(body.files, readSettings(), await getSessions()));
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/start') {
        // Start a ticket of today's plan: a new session running the task
        // command (Task settings), in the folder tasks were last started in.
        // Only a ticket of today's list; the command is built here.
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        const key = typeof body.key === 'string' && TASK_KEY_RE.test(body.key) ? body.key : null;
        if (!key || !planService.has(settings, key)) return send(res, 404, { error: `${key || 'That ticket'} is not in today's plan.` });
        const command = buildFirstCommand(settings, { kind: 'todo' }, key);
        if (!command) return send(res, 400, { error: 'Set the task command in Task settings first.' });
        const all = await getSessions();
        const item = planService.read(settings).parsed.items.find((i) => i.key === key);
        const issue = taskService.issueOf(key);
        const name = `${key} ${(issue && issue.summary) || (item && item.summary) || ''}`.trim().slice(0, 80);
        const linkable = parseTaskInput(key, settings.projectKeys) === key;
        const cwd = taskService.startFolder(settings, null, all);
        if (!cwd) return send(res, 409, { error: 'No folder to start it in yet', needNew: true, command, name, taskKey: linkable ? key : null });
        const r = await handleNew(res, { ...body, cwd, name, taskKey: linkable ? key : undefined, firstCommand: { kind: 'todo' } }, pipFree, colors(body));
        if (r && !r.dryRun) {
          if (r.linkTo) await updateState((st) => { st.links[r.id] = r.linkTo; });
          dropCache();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/park') {
        // "Nothing for me today" (or count it again): a ticket of today's plan.
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        const key = typeof body.key === 'string' && TASK_KEY_RE.test(body.key) ? body.key : null;
        if (!key || !planService.has(settings, key)) return send(res, 404, { error: 'Not a ticket of today\'s plan' });
        await planService.park(key, body.on !== false);
        return send(res, 200, { ok: true, key, parked: body.on !== false });
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/done-in') {
        // "Done in another conversation": a scanned conversation counts for
        // tickets of today's plan, kept across days (id null = undo). `key`
        // or `keys` (the picker's checklist, the suggestion's "Count all");
        // every one must be in today's list — or, to undo, already marked
        // (From Jira's "Not done in", for a ticket off today's list).
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        const asked = Array.isArray(body.keys) ? body.keys : [body.key];
        const keys = [...new Set(asked.filter((k) => typeof k === 'string' && TASK_KEY_RE.test(k)))];
        if (!keys.length || keys.length !== asked.length || keys.length > 100) return send(res, 400, { error: 'Give the tickets as keys' });
        const inPlan = new Set(planService.read(settings).parsed.items.map((i) => i.key));
        const marked = body.id === null ? planService.doneInMarks() : {};
        const missing = keys.filter((k) => !inPlan.has(k) && !marked[k]);
        if (missing.length) return send(res, 404, { error: `Not in today's plan: ${missing.join(', ')}` });
        if (body.id === null) {
          await planService.doneIn(keys, null);
          return send(res, 200, { ok: true, keys, id: null });
        }
        const id = typeof body.id === 'string' ? body.id : null;
        const { match } = id ? await findForAction(id, typeof body.slug === 'string' ? body.slug : undefined) : { match: null };
        if (!match) return send(res, 404, { error: 'unknown conversation' });
        await planService.doneIn(keys, match.id);
        return send(res, 200, { ok: true, keys, id: match.id, title: match.title });
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/dismiss') {
        // ✕ on a suggestion: that (scanned) conversation is not suggested
        // again today.
        const body = (await readJson(req)) || {};
        const id = typeof body.id === 'string' ? body.id : null;
        const { match } = id ? await findForAction(id, typeof body.slug === 'string' ? body.slug : undefined) : { match: null };
        if (!match) return send(res, 404, { error: 'unknown conversation' });
        await planService.dismiss(match.id);
        return send(res, 200, { ok: true, id: match.id });
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/never') {
        // "Never suggest this conversation" (on: a scanned id), or suggest
        // it again (off: an id of that list, which may be deleted since;
        // `all` = every one of them).
        const body = (await readJson(req)) || {};
        if (body.on === true) {
          const id = typeof body.id === 'string' ? body.id : null;
          const { match } = id ? await findForAction(id, typeof body.slug === 'string' ? body.slug : undefined) : { match: null };
          if (!match) return send(res, 404, { error: 'unknown conversation' });
          await planService.never(match.id, true);
          return send(res, 200, { ok: true, id: match.id });
        }
        if (body.all === true) {
          await planService.never(null, false);
          return send(res, 200, { ok: true });
        }
        const id = typeof body.id === 'string' ? body.id : '';
        if (!planService.neverIds().includes(id)) return send(res, 404, { error: 'not in the list' });
        await planService.never(id, false);
        return send(res, 200, { ok: true, id });
      }

      if (req.method === 'POST' && url.pathname === '/api/plan/paste') {
        // Today's list pasted into the popup when there is no file for today
        // (kept until midnight); an empty text forgets it.
        const body = (await readJson(req)) || {};
        const text = typeof body.text === 'string' ? body.text.replace(/\u0000/g, '').trim() : '';
        await planService.paste(text);
        const settings = readSettings();
        return send(res, 200, { ok: true, count: planService.read(settings).parsed.items.length });
      }

      if (req.method === 'GET' && url.pathname === '/api/jira/filter') {
        // Task settings: a filter's name, from its number or link. Saved site
        // and stored token only.
        const id = cleanFilterId(url.searchParams.get('id') || '');
        if (!id) return send(res, 400, { error: 'Paste a filter link (…/issues/?filter=12345) or its number.' });
        return send(res, 200, await taskService.filterName(readSettings(), id));
      }

      if (req.method === 'POST' && url.pathname === '/api/ui-theme') {
        // The page's theme (dark / light): terminals opened from the floating
        // button's menu follow it too.
        const body = (await readJson(req)) || {};
        if (body.theme === 'dark' || body.theme === 'light') uiTheme = body.theme;
        return send(res, 200, { ok: true, theme: uiTheme });
      }

      if (req.method === 'POST' && url.pathname === '/api/terminal/install') {
        // Write CSM Dark / CSM Light as a Windows Terminal fragment now.
        const r = await installTerminalSchemes();
        schemesInstalled = r.ok;
        return send(res, r.ok ? 200 : 400, r.ok ? r : { error: r.error });
      }

      if (req.method === 'POST' && url.pathname === '/api/terminal/tabbar') {
        // Windows Terminal's tab bar follows the terminal colours (its theme
        // "CSM Follow") or goes back to the theme it had. Asked by the user
        // in Task settings; WT's settings.json is copied to .csm-backup first.
        const body = (await readJson(req)) || {};
        if (typeof body.follow !== 'boolean') return send(res, 400, { error: 'follow must be true or false' });
        if (process.platform !== 'win32' && !opts.wtSettingsFiles) return send(res, 400, { error: 'Windows Terminal only' });
        const files = wtFiles();
        if (!files.length) return send(res, 400, { error: "Windows Terminal's settings.json was not found. Open Windows Terminal once, then try again." });
        const before = (readState().wtThemeBefore) || {};
        const results = await setTabBarFollows(body.follow, { files, previous: before });
        // Remember what each file had, to put it back later (never our own name).
        await updateState((st) => {
          const map = st.wtThemeBefore && typeof st.wtThemeBefore === 'object' ? { ...st.wtThemeBefore } : {};
          for (const r of results) {
            if (!r.ok) continue;
            if (body.follow && r.previous !== CSM_TABBAR_THEME) map[r.path] = r.previous === undefined ? null : r.previous;
            if (!body.follow) delete map[r.path];
          }
          st.wtThemeBefore = map;
        });
        const failed = results.filter((r) => !r.ok);
        const state = tabBarState({ files });
        if (failed.length === results.length) return send(res, 400, { error: failed.map((r) => `${r.path}: ${r.error}`).join('; '), tabBar: state });
        return send(res, 200, { ok: true, results, tabBar: state });
      }

      if (req.method === 'GET' && url.pathname === '/api/trash') {
        // How much is in csm's trash, and how much is older than N days.
        const days = Math.min(3650, Math.max(0, Number.parseInt(url.searchParams.get('days') || '30', 10) || 0));
        return send(res, 200, await trashStats(days));
      }

      if (req.method === 'POST' && url.pathname === '/api/trash/empty') {
        // Delete for good what has been in the trash longer than N days
        // (whole days, at least 1: "everything" is the CLI's job).
        const body = (await readJson(req)) || {};
        const days = Number(body.olderThanDays);
        if (!Number.isInteger(days) || days < 1 || days > 3650) return send(res, 400, { error: 'olderThanDays must be a whole number of days (1–3650)' });
        const removed = await emptyTrash(days);
        return send(res, 200, { ok: true, removed, ...(await trashStats(days)) });
      }

      if (req.method === 'GET' && url.pathname === '/api/task/preview') {
        const settings = readSettings();
        const key = parseTaskInput(url.searchParams.get('key') || '', settings.projectKeys);
        if (!key) return send(res, 400, { error: 'not a task key' });
        const all = await getSessions();
        const linked = all.filter((s) => s.task && s.task.key === key);
        return send(res, 200, {
          key,
          issue: await taskService.preview(settings, key),
          sessions: linked.length,
          folders: [...new Set(linked.map((s) => s.projectLabel))].slice(0, 5),
        });
      }

      if (req.method === 'POST' && (url.pathname === '/api/task/link' || url.pathname === '/api/task/confirm' || url.pathname === '/api/task/dismiss')) {
        const body = await readJson(req);
        const id = body && typeof body.id === 'string' ? body.id : null;
        if (!id) return send(res, 400, { error: 'missing id' });
        const slug = body && typeof body.slug === 'string' ? body.slug : undefined;
        // Only a conversation of the current scan, never an arbitrary id.
        const { match } = await findForAction(id, slug);
        if (!match) return send(res, 404, { error: 'unknown id' });
        const settings = readSettings();
        let result;
        if (url.pathname === '/api/task/link') {
          let key = null;
          if (body.key !== null) {
            key = parseTaskInput(typeof body.key === 'string' ? body.key : '', settings.projectKeys);
            if (!key) {
              return send(res, 400, { error: settings.projectKeys.length
                ? `Not a task key of ${settings.projectKeys.join(', ')}`
                : 'Not a task key (e.g. ABC-123)' });
            }
          }
          await updateState((st) => {
            st.links[match.id] = key;
            delete st.dismissed[match.id];
          });
          result = { ok: true, id: match.id, key };
        } else {
          const t = match.task;
          if (!t || !t.key || t.sure) return send(res, 409, { error: 'nothing to confirm or dismiss' });
          if (url.pathname === '/api/task/confirm') {
            await updateState((st) => { st.links[match.id] = t.key; });
          } else {
            await updateState((st) => {
              const list = Array.isArray(st.dismissed[match.id]) ? st.dismissed[match.id] : [];
              if (!list.includes(t.key)) list.push(t.key);
              st.dismissed[match.id] = list.slice(-20);
            });
          }
          result = { ok: true, id: match.id, key: t.key };
        }
        dropCache(); // the task of a row changed
        return send(res, 200, result);
      }

      if (req.method === 'GET' && url.pathname === '/api/settings') {
        const gh = url.searchParams.get('gh') === '1' ? await taskService.githubStatus() : null;
        return send(res, 200, {
          settings: readSettings(),
          quiet: quiet(),
          version: APP_VERSION,
          hasJiraToken: hasJiraToken(),
          canStoreToken: process.platform === 'win32',
          gh,
          // Review requests recorded (Task settings › Pull requests).
          reviewLog: reviewLogStats(),
          // Team chat: is its command line tool's token on this computer (never the token)?
          chatToken: chat.hasToken(),
          // Task settings › Auto: the checklist and its presets.
          autoChecklist: { groups: AUTO_GROUPS, presets: Object.fromEntries(Object.entries(AUTO_PRESETS).map(([p, ids]) => [p, autoItemsOf(ids)])), names: PRESET_NAMES },
          // Terminal colours: only Windows Terminal takes a scheme.
          terminal: {
            wt: process.platform === 'win32' && !!findWindowsTerminal(),
            fragment: process.platform === 'win32' ? fragmentPath() : null,
            installed: process.platform === 'win32' && fs.existsSync(fragmentPath()),
            schemes: process.platform === 'win32' ? listTerminalSchemes() : [],
            tabBar: process.platform === 'win32' || opts.wtSettingsFiles ? tabBarState({ files: wtFiles() }) : null,
            uiTheme,
          },
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJson(req);
        if (!body || typeof body.settings !== 'object') return send(res, 400, { error: 'missing settings' });
        const saved = await writeSettings(body.settings);
        dropCache();
        taskService.reset();
        return send(res, 200, { ok: true, settings: saved });
      }

      if (url.pathname === '/api/quiet' && (req.method === 'GET' || req.method === 'POST')) {
        // Quiet mode's switch: on / off, nothing else is taken.
        const settings = readSettings();
        if (req.method === 'POST') {
          const body = (await readJson(req)) || {};
          if (typeof body.on !== 'boolean') return send(res, 400, { error: 'on must be true or false' });
          const sw = quietSwitch(settings, body.on, clock());
          await updateState((st) => { if (sw) st.quiet = sw; else delete st.quiet; });
        }
        return send(res, 200, quiet(settings));
      }

      if (req.method === 'POST' && url.pathname === '/api/chat/test') {
        // Task settings › Team chat › Test: the rooms being typed, always at
        // the SAVED address (the token goes nowhere else).
        const body = (await readJson(req)) || {};
        const { site } = readSettings().chat;
        const { rooms } = normalizeSettings({ chat: { rooms: body.rooms } }).chat;
        if (!site) return send(res, 409, { error: 'Save the chat address first, then test.' });
        if (!rooms.length) return send(res, 400, { error: 'Add a room first.' });
        return send(res, 200, await chat.test(site, rooms));
      }

      if (req.method === 'POST' && url.pathname === '/api/settings/check') {
        // Task settings › App › Import: what a settings file would give, with
        // every field checked as on a save. Nothing is written: the page fills
        // the dialog with it and the user saves (or cancels) from there.
        const body = await readJson(req);
        const raw = body && body.settings;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return send(res, 400, { error: 'missing settings' });
        return send(res, 200, { settings: normalizeSettings(raw) });
      }

      if (req.method === 'POST' && url.pathname === '/api/settings/terminal') {
        // The floating button's menu: Terminal colours, and sessions as tabs of
        // one window (those fields only, so Jira and the PRs are not refetched
        // as after a full settings save). Each is checked before anything is written.
        const body = (await readJson(req)) || {};
        const change = {};
        if (body.terminalColors !== undefined) {
          if (!TERMINAL_COLORS.includes(body.terminalColors)) return send(res, 400, { error: `terminalColors must be ${TERMINAL_COLORS.join(', ')}` });
          change.terminalColors = body.terminalColors;
        }
        if (body.terminalTabs !== undefined) {
          if (typeof body.terminalTabs !== 'boolean') return send(res, 400, { error: 'terminalTabs must be true or false' });
          change.terminalTabs = body.terminalTabs;
        }
        if (!Object.keys(change).length) return send(res, 400, { error: 'nothing to change: terminalColors or terminalTabs' });
        const saved = await writeSettings({ ...readSettings(), ...change });
        return send(res, 200, { ok: true, terminalColors: saved.terminalColors, terminalTabs: saved.terminalTabs });
      }

      if (req.method === 'POST' && url.pathname === '/api/settings/activity') {
        // The floating button's Notify me menu: one kind's flags, or the interval.
        const body = (await readJson(req)) || {};
        const cur = readSettings();
        const a = JSON.parse(JSON.stringify(cur.activity));
        if (body.kind !== undefined) {
          if (!ACTIVITY_KINDS.includes(body.kind)) return send(res, 400, { error: `kind must be ${ACTIVITY_KINDS.join(', ')}` });
          for (const part of ['notify', 'list']) if (typeof body[part] === 'boolean') a[part][body.kind] = body[part];
        }
        if (body.every !== undefined) {
          const n = Number(body.every);
          if (!Number.isInteger(n) || n < 1 || n > 30) return send(res, 400, { error: 'every must be a whole number of minutes from 1 to 30' });
          a.every = n;
        }
        const saved = await writeSettings({ ...cur, activity: a });
        return send(res, 200, { ok: true, activity: saved.activity });
      }

      if (req.method === 'POST' && url.pathname === '/api/settings/jira-token') {
        const body = await readJson(req);
        if (body && body.clear === true) {
          await deleteJiraToken();
          taskService.reset();
          return send(res, 200, { ok: true, hasJiraToken: hasJiraToken() });
        }
        const r = await saveJiraToken({
          email: body && typeof body.email === 'string' ? body.email : '',
          token: body && typeof body.token === 'string' ? body.token : '',
        });
        taskService.reset();
        // Never echo the token.
        return send(res, r.ok ? 200 : 400, r.ok ? { ok: true, hasJiraToken: true } : { error: r.error });
      }

      if (req.method === 'POST' && url.pathname === '/api/jira/test') {
        // Settings > Test: the site/email being typed, and the token being
        // typed or else the stored one. GET /rest/api/3/myself, ok/error only.
        const body = (await readJson(req)) || {};
        const settings = readSettings();
        const draft = { ...settings, jiraSite: body.site, jiraEmail: body.email };
        const site = normalizeSettings(draft).jiraSite;
        if (!site) return send(res, 400, { error: 'Enter the Jira site as https://…' });
        const typed = typeof body.token === 'string' && body.token.trim();
        // The stored token only ever goes to the saved site — never to one
        // that is merely being typed.
        if (!typed && settings.jiraSite && site !== settings.jiraSite) {
          return send(res, 400, { error: `Paste the token to test another site — the stored one is only sent to ${settings.jiraSite}.` });
        }
        const stored = typed ? null : settings.jiraSite ? await loadJiraToken() : null;
        const token = typeof body.token === 'string' && body.token ? body.token.trim() : stored && stored.token;
        const email = (typeof body.email === 'string' && body.email.trim()) || (stored && stored.email) || settings.jiraEmail;
        if (!token) return send(res, 400, { error: 'Enter an API token first.' });
        if (!email) return send(res, 400, { error: 'Enter the email of the Jira account.' });
        return send(res, 200, await testJira({ site, email, token }));
      }

      if (req.method === 'POST' && url.pathname === '/api/routine/open') {
        // A routine chip: switch to its session if it is open, else resume
        // its latest one. None yet → the page opens the New session dialog.
        const body = await readJson(req);
        const settings = readSettings();
        const routine = settings.routines.find((r) => body && r.id === body.routineId);
        if (!routine) return send(res, 404, { error: 'unknown routine' });
        const last = (await getSessions())
          .filter((s) => s.task && s.task.routine === routine.id && s.cwdExists)
          .sort((a, b) => b.mtime - a.mtime)[0];
        if (!last) return send(res, 409, { error: 'no session yet', needNew: true, routineId: routine.id });
        return handleOpen(res, { ...body, id: last.id, slug: last.projectSlug, fork: false }, findForAction, pipFree, { colors: colors(body) });
      }

      if (req.method === 'POST' && url.pathname === '/api/open') {
        const body = await readJson(req);
        return handleOpen(res, body, findForAction, pipFree, { colors: colors(body), remergeBranch: deploys.remergeBranch });
      }

      if (req.method === 'GET' && url.pathname === '/api/folders') {
        // Folders already worked in, newest first — the New session dialog's
        // quick picks. canBrowse: the native folder dialog is available.
        const folders = recentFolders(await getSessions(), { limit: 100 });
        return send(res, 200, { folders, canBrowse: process.platform === 'win32' });
      }

      if (req.method === 'POST' && url.pathname === '/api/folders/pick') {
        // Native "choose a folder" dialog (Windows); waits for the user.
        // Opens in `initial` when that is a real folder, else the home folder.
        const body = await readJson(req);
        const start = resolveFolder(body && body.initial);
        return send(res, 200, await pickFolder({
          title: 'Choose a folder for the new Claude session',
          initial: start.ok ? start.path : os.homedir(),
        }));
      }

      if (req.method === 'POST' && url.pathname === '/api/new') {
        const body = await readJson(req);
        const r = await handleNew(res, body, pipFree, colors(body));
        if (r && r.linkTo) {
          await updateState((st) => { st.links[r.id] = r.linkTo; });
          dropCache();
        }
        // A "From Jira" ticket started from the dialog leaves the queue now,
        // before its transcript exists.
        const fc = body && body.firstCommand;
        if (r && !r.dryRun && fc && fc.kind === 'filter' && typeof fc.key === 'string' && TASK_KEY_RE.test(fc.key)) {
          await updateState((st) => {
            st.queueStarted = st.queueStarted || {};
            st.queueStarted[fc.key] = { at: Date.now(), filter: String(fc.id || ''), how: 'new', id: r.id };
          });
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/pip/dock') {
        // The web UI just floated its Sessions list (Document Picture-in-
        // Picture): pin that window to the nearest screen edge. Takes no
        // input — the window is found natively (see core/dock.js).
        const docked = await dockPipWindow();
        // Remember where the free area beside it starts: terminals opened
        // while pinned are launched right there (wt --pos), then sized to fit.
        pipFree = docked.free || null;
        return send(res, 200, docked);
      }

      if (req.method === 'POST' && url.pathname === '/api/favorite') {
        const body = await readJson(req);
        if (!body || typeof body.id !== 'string') {
          return send(res, 400, { error: 'missing id' });
        }
        const favorited = await toggleFavorite(body.id);
        dropCache(); // favorites changed -> invalidate scan cache
        return send(res, 200, { id: body.id, favorited });
      }

      if (req.method === 'POST' && url.pathname === '/api/delete') {
        const body = await readJson(req);
        const id = body && typeof body.id === 'string' ? body.id : null;
        if (!id) return send(res, 400, { error: 'missing id' });
        // Only delete a session that exists in the current scan (never an
        // arbitrary path); deleteSession also guards against traversal.
        const sessions = await getSessions();
        // slug pins which copy when the same UUID exists in two project folders
        // (worktree duplicates), so we never trash the wrong file.
        const slug = body && typeof body.slug === 'string' ? body.slug : undefined;
        const { match } = findSession(sessions, id, { slug });
        if (!match) return send(res, 404, { error: 'unknown id' });
        const r = await deleteSession(match);
        dropCache(); // list changed
        return send(res, 200, { ok: true, id: match.id, title: match.title, hadDir: r.hadDir });
      }

      if (req.method === 'POST' && url.pathname === '/api/delete-bulk') {
        const body = await readJson(req);
        const items = body && Array.isArray(body.items) ? body.items : null;
        if (!items) return send(res, 400, { error: 'items must be an array' });
        if (items.length > MAX_BULK) return send(res, 400, { error: `too many items (max ${MAX_BULK})` });
        // Scan once; resolve each item against it (never an arbitrary path).
        const sessions = await getSessions();
        const results = [];
        for (const it of items) {
          const id = it && typeof it.id === 'string' ? it.id : null;
          const slug = it && typeof it.slug === 'string' ? it.slug : undefined;
          if (!id) { results.push({ id: null, ok: false, error: 'missing id' }); continue; }
          // slug pins the right copy when the same UUID lives under two slugs
          // (worktree duplicates); fall back to plain id resolution otherwise.
          const match = slug
            ? sessions.find((s) => s.id === id && s.projectSlug === slug)
            : findSession(sessions, id).match;
          if (!match) { results.push({ id, ok: false, error: 'unknown id' }); continue; }
          try {
            const r = await deleteSession(match);
            results.push({ id: match.id, ok: true, hadDir: r.hadDir });
          } catch (err) {
            results.push({ id, ok: false, error: String(err && err.message ? err.message : err) });
          }
        }
        dropCache(); // list changed
        const deleted = results.filter((r) => r.ok).length;
        return send(res, 200, { ok: true, results, deleted, failed: results.length - deleted });
      }

      if (req.method === 'POST' && url.pathname === '/api/restore-bulk') {
        const body = await readJson(req);
        const ids = body && Array.isArray(body.ids) ? body.ids : null;
        if (!ids) return send(res, 400, { error: 'ids must be an array' });
        if (ids.length > MAX_BULK) return send(res, 400, { error: `too many items (max ${MAX_BULK})` });
        const results = [];
        for (const id of ids) {
          if (typeof id !== 'string') { results.push({ id: null, ok: false, error: 'invalid id' }); continue; }
          try {
            const r = await restoreSession(id);
            results.push({ id: r.id, ok: true });
          } catch (err) {
            results.push({ id, ok: false, error: String(err && err.message ? err.message : err) });
          }
        }
        dropCache();
        const restored = results.filter((r) => r.ok).length;
        return send(res, 200, { ok: true, results, restored, failed: results.length - restored });
      }

      if (req.method === 'POST' && url.pathname === '/api/restore') {
        const body = await readJson(req);
        const id = body && typeof body.id === 'string' ? body.id : null;
        if (!id) return send(res, 400, { error: 'missing id' });
        const r = await restoreSession(id);
        dropCache();
        return send(res, 200, { ok: true, id: r.id });
      }

      if (req.method === 'GET') {
        return serveStatic(res, url.pathname, token);
      }

      return send(res, 404, { error: 'not found' });
    } catch (err) {
      return send(res, 500, { error: String(err && err.message ? err.message : err) });
    }
  });

  // The "terminal in front" helper is a process of its own: never outlive the server.
  server.on('close', () => { frontHub.close(); auto.close(); });
  return { server, token };
}

/**
 * Start the agent and resolve once listening.
 * @param {Object} [opts]
 * @param {number} [opts.port]
 * @returns {Promise<{ server: http.Server, token: string, port: number, url: string }>}
 */
export function start(opts = {}) {
  const { server, token } = createServer(opts);
  // Use ?? not || so port 0 (OS-assigned free port, used by the desktop app)
  // is honored instead of falling through to the default.
  const requested = opts.port ?? DEFAULT_PORT;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(requested, HOST, () => {
      // Read the actual bound port (matters when requested was 0).
      const port = server.address().port;
      const url = `http://${HOST}:${port}/?token=${token}`;
      resolve({ server, token, port, url });
    });
  });
}

// --- handlers -------------------------------------------------------------

const NEED_CLAUDE = { error: 'Claude Code is not installed on this computer.', needClaude: true };

/**
 * The claude to start: its full path (found even when this process's PATH
 * is older than the install). Not found → asked again at once, so "I just
 * installed it" works without restarting csm.
 * @returns {Promise<string|null>}
 */
async function claudeBinFor() {
  const bin = claudeBinNow();
  if (bin) return bin;
  const st = await claudeStatus({ fresh: true });
  return st.bin;
}

/**
 * @param {{ prompt?: string, colors?: { colorScheme?: string, settingsFile?: string }, remergeBranch?: (key: string, want: string|null) => string|null }} [extra]
 *   prompt: a command csm built ("From Jira" resume); colors: the terminal's;
 *   remergeBranch: the deploys check's branch for "merge it again"
 * @returns {Promise<object|null>} what was sent on success, else null
 */
async function handleOpen(res, body, findForAction, pipFree, extra = {}) {
  const id = body && typeof body.id === 'string' ? body.id : null;
  if (!id) { send(res, 400, { error: 'missing id' }); return null; }

  // slug pins which copy when the same UUID exists in two project folders.
  const slug = body && typeof body.slug === 'string' ? body.slug : undefined;
  const { match, ambiguous } = await findForAction(id, slug);
  if (!match) {
    send(res, ambiguous.length ? 409 : 404, {
      error: ambiguous.length ? 'ambiguous id' : 'unknown id',
      candidates: ambiguous.map((s) => ({ id: s.id, projectSlug: s.projectSlug })),
    });
    return null;
  }
  if (!match.cwd) { send(res, 422, { error: 'session has no cwd' }); return null; }

  // A task's next step (Tasks layout): run it in the conversation that did
  // the task's work, which knows its branch and worktree. Only a reference
  // comes in ({kind: 'rule', id, key}); the text is built from the settings.
  // Not running → resumed with the command as its next message; running →
  // switched to (the page has copied the command to paste there).
  let prompt = extra.prompt || null;
  if (!prompt && body && body.command) {
    const settings = readSettings();
    const c = body.command;
    const key = c && typeof c.key === 'string' ? parseTaskInput(c.key, settings.projectKeys) : null;
    // "Merge it again": a branch the last deploys check found the task taken
    // out of (the request may only pick one of those), never any other.
    const branch = c && c.id === 'remerge' && key ? (extra.remergeBranch ? extra.remergeBranch(key, typeof c.branch === 'string' ? c.branch : null) : null) : null;
    prompt = c && c.kind === 'rule' && key && (c.id !== 'remerge' || branch) ? buildFirstCommand(settings, { kind: 'rule', id: c.id, key, branch, ...(typeof c.env === 'string' ? { env: c.env } : {}) }, key) : null;
    if (!prompt) { send(res, 400, { error: 'That command is not set up in Task settings.' }); return null; }
  }

  // No Claude Code here: a running one can still be switched to; anything
  // that would start claude says so instead of opening a tab that fails.
  const dry = !!(body && body.dryRun);
  const bin = dry ? 'claude' : await claudeBinFor();
  if (!bin && !(liveSessionMap().get(match.id) && !(body && body.fork))) { send(res, 409, NEED_CLAUDE); return null; }

  // Already running → switch to its window instead of a second `claude
  // --resume` on the same transcript; otherwise resume in a new terminal.
  // openSession reads the live registry fresh (the scan above may be cached).
  const r = await openSession(match, {
    claudeBin: bin || 'claude',
    fork: !!(body && body.fork),
    // Default ON (friction-free resume); the UI sends false to opt out.
    skipPermissions: body && body.skipPermissions !== undefined
      ? !!body.skipPermissions
      : true,
    terminal: (body && body.terminal) || 'auto',
    dryRun: !!(body && body.dryRun),
    // Sessions list pinned / desktop widget: put the terminal in its place.
    place: !!(body && body.place),
    ...placement(body, pipFree),
    ...(extra.colors || {}),
    ...(prompt ? { prompt, fork: false } : {}),
  });

  const common = {
    action: r.action,
    id: match.id,
    title: match.title,
    cwd: match.cwd,
    cwdExists: match.cwdExists,
    pid: r.live ? r.live.pid : null,
    live: r.live || null,
    ...(prompt ? { command: prompt } : {}),
  };
  if (r.dryRun) {
    const out = { dryRun: true, ...common, terminal: r.terminal, cmd: r.cmd, args: r.args };
    send(res, 200, out);
    return out;
  }
  const out = {
    ok: true,
    ...common,
    terminal: r.terminal || null,
    focus: r.focus || null,
    placing: !!r.placing,
  };
  send(res, 200, out);
  return out;
}

/**
 * An area on screen sent by the client (screen px integers), or null.
 * @param {unknown} v
 */
function rectFromBody(v) {
  const o = /** @type {any} */ (v);
  if (!o || typeof o !== 'object') return null;
  const nums = [o.x, o.y, o.w, o.h];
  if (!nums.every((n) => Number.isInteger(n) && Math.abs(n) <= 100_000) || o.w <= 0 || o.h <= 0) return null;
  return { x: o.x, y: o.y, w: o.w, h: o.h };
}

/**
 * Where a terminal opened with `place` goes:
 *  - the desktop widget sends the exact area (`placeRect`: the work area,
 *    minus its round button's column when that sits at a screen edge);
 *  - the pinned browser list: beside it, starting at the free area's corner
 *    remembered from the last dock (`pipFree`).
 */
function placement(body, pipFree) {
  if (!body || !body.place) return { position: null, placeRect: null };
  const rect = rectFromBody(body.placeRect);
  if (rect) return { position: { x: rect.x, y: rect.y }, placeRect: rect };
  return { position: pipFree, placeRect: null };
}

/**
 * Start a new conversation in a folder of the user's choice (see the security
 * notes on createServer for what is accepted).
 */
async function handleNew(res, body, pipFree, colors = {}, command = null) {
  const b = body && typeof body === 'object' ? body : {};
  const settings = readSettings();
  // Task of the new session (linked right away, before any branch exists).
  let taskKey = null;
  if (b.taskKey !== undefined && b.taskKey !== null && b.taskKey !== '') {
    taskKey = parseTaskInput(String(b.taskKey), settings.projectKeys);
    if (!taskKey) { send(res, 400, { error: 'Not a task key' }); return null; }
  }
  // First command: built from the settings; the page only names the kind.
  // (`command`: one the agent built already, for several tasks.)
  let firstCommand = command;
  if (!firstCommand && b.firstCommand) {
    firstCommand = buildFirstCommand(settings, b.firstCommand, taskKey);
    if (!firstCommand) { send(res, 400, { error: 'That first command is not set up in Task settings.' }); return null; }
  }
  const bin = b.dryRun ? 'claude' : await claudeBinFor();
  if (!bin) { send(res, 409, NEED_CLAUDE); return null; }
  let r;
  try {
    r = await startNewSession({
      claudeBin: bin,
      cwd: b.cwd,
      name: b.name,
      firstCommand,
      // Default ON, like Open; the UI sends false to opt out.
      skipPermissions: b.skipPermissions !== undefined ? !!b.skipPermissions : true,
      terminal: typeof b.terminal === 'string' ? b.terminal : 'auto',
      dryRun: !!b.dryRun,
      place: !!b.place,
      ...placement(b, pipFree),
      ...colors,
    });
  } catch (err) {
    if (err && err.code === 'BAD_FOLDER') { send(res, 400, { error: err.message }); return null; }
    throw err;
  }
  if (r.dryRun) {
    send(res, 200, { dryRun: true, action: r.action, id: r.id, cwd: r.cwd, name: r.name, firstCommand: r.firstCommand, taskKey, terminal: r.terminal, cmd: r.cmd, args: r.args });
    return { id: r.id, linkTo: null, dryRun: true };
  }
  send(res, 200, {
    ok: true,
    action: r.action,
    id: r.id,
    cwd: r.cwd,
    name: r.name,
    firstCommand: r.firstCommand,
    taskKey,
    terminal: r.terminal || null,
    placing: !!r.placing,
  });
  return { id: r.id, linkTo: taskKey };
}

/**
 * Server-Sent Events feed of the open conversations (`event: live`, data
 * `{ sessions: { [sessionId]: LiveInfo }, at }`). Cheap — see createLiveHub —
 * so the Sessions list can stay subscribed the whole time the UI is open.
 * The token is validated by the gate before we get here.
 */
function handleLive(req, res, hub) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  let closed = false;
  const unsubscribe = hub.subscribe((sessions) => {
    if (!closed) res.write(`event: live\ndata: ${JSON.stringify({ sessions, at: Date.now() })}\n\n`);
  });
  const heartbeat = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 15000);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
}

/**
 * Server-Sent Events feed of the conversation the user is in (`event: front`,
 * data `{ id, via: window|prompt, at }`), for "Follow the terminal in front".
 * Takes nothing from the request: a page only opens it while it shows the
 * list and has the option on (each client keeps the helper running).
 */
function handleFront(req, res, hub) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  let closed = false;
  const unsubscribe = hub.subscribe((f) => {
    if (!closed) res.write(`event: front\ndata: ${JSON.stringify(f)}\n\n`);
  });
  const heartbeat = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 15000);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
}

/**
 * Server-Sent Events stream of the metrics snapshot. Pushes an update whenever
 * a .jsonl under the projects dir changes (debounced), plus a periodic
 * heartbeat so proxies/clients don't time the connection out. The token is
 * already validated by the gate before we get here (EventSource can't set
 * headers, so the client passes ?token=).
 */
function handleStream(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    // Disable proxy buffering (nginx) so events flush immediately.
    'x-accel-buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  let closed = false;
  let scanning = false;
  let pending = false;

  const push = async () => {
    if (closed) return;
    if (scanning) { pending = true; return; }
    scanning = true;
    try {
      const data = await scanMetrics();
      if (!closed) res.write(`event: snapshot\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (err) {
      if (!closed) res.write(`event: error\ndata: ${JSON.stringify({ error: String(err && err.message || err) })}\n\n`);
    } finally {
      scanning = false;
      if (pending && !closed) { pending = false; push(); }
    }
  };

  // Debounce filesystem events: Claude writes many lines in bursts.
  let debounce = null;
  const onChange = () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(push, 400);
  };

  let watcher = null;
  try {
    watcher = fs.watch(projectsDir(), { recursive: true }, onChange);
  } catch {
    // No projects dir / watch unsupported: fall back to interval-only updates.
  }

  // Heartbeat comment keeps the socket warm; also a slow poll as a safety net
  // in case a platform misses fs events.
  const heartbeat = setInterval(() => {
    if (!closed) res.write(': ping\n\n');
  }, 15000);
  const safetyPoll = setInterval(push, 5000);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (debounce) clearTimeout(debounce);
    clearInterval(heartbeat);
    clearInterval(safetyPoll);
    if (watcher) watcher.close();
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);

  // Initial snapshot right away.
  push();
}

// --- security helpers -----------------------------------------------------

function hostAllowed(host) {
  if (!host) return false;
  // host is "127.0.0.1:PORT" or "localhost:PORT"
  const name = host.split(':')[0];
  return name === '127.0.0.1' || name === 'localhost';
}

function tokenOk(req, url, token) {
  const fromHeader = req.headers['x-csm-token'];
  const fromQuery = url.searchParams.get('token');
  const provided = (Array.isArray(fromHeader) ? fromHeader[0] : fromHeader) || fromQuery;
  if (!provided) return false;
  // constant-time compare
  const a = Buffer.from(String(provided));
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// --- static + io ----------------------------------------------------------

async function serveStatic(res, pathname, token) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  // prevent path traversal
  const safe = path.normalize(rel).replace(/^([/\\])+/, '');
  const filePath = path.join(publicDir, safe);
  if (!filePath.startsWith(publicDir)) {
    return send(res, 403, { error: 'forbidden' });
  }
  let data;
  try {
    data = await fsp.readFile(filePath);
  } catch {
    return send(res, 404, { error: 'not found' });
  }
  const ext = path.extname(filePath).toLowerCase();
  // Inject the token into index.html so the page can call the API without the
  // user re-typing it (the token is already in the URL they opened).
  if (ext === '.html') {
    // Placeholder is intentionally distinct from any JS identifier so it can
    // only match the literal injection point, never a variable name.
    data = Buffer.from(
      data.toString('utf8').replaceAll('%%CSM_TOKEN%%', token),
      'utf8',
    );
  }
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'cache-control': 'no-store',
  });
  res.end(data);
}

function readJson(req, max = 1_000_000) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > max) reject(new Error('body too large'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

export { HOST, DEFAULT_PORT };
