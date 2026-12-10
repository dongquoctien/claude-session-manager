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
  updateBranchHistory,
  saveJiraToken,
  deleteJiraToken,
  hasJiraToken,
  loadJiraToken,
  testJira,
  normalizeSettings,
  TASK_KEY_RE,
} from '@csm/core';
import { createTaskService } from './taskService.js';
import { publicDir } from '@csm/ui/dir';
import { createLiveHub } from './live.js';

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
 *
 * @param {Object} [opts]
 * @param {string} [opts.token]  override token (testing)
 * @param {number} [opts.cacheMs] how long a scan is reused (default 3000)
 * @param {Parameters<typeof createLiveHub>[0]} [opts.live]  live hub options (testing)
 * @returns {{ server: http.Server, token: string }}
 */
export function createServer(opts = {}) {
  const token = opts.token || crypto.randomBytes(24).toString('base64url');
  const cacheMs = opts.cacheMs ?? 3000;
  const liveHub = createLiveHub(opts.live);
  const taskService = opts.taskService || createTaskService(opts.taskDeps);
  /** Top-left of the free area beside the pinned Sessions window (last dock). */
  let pipFree = null;

  /** @type {{ at: number, data: import('@csm/core').Session[] }|null} */
  let cache = null;
  async function getSessions() {
    const now = Date.now();
    if (cache && now - cache.at < cacheMs) return cache.data;
    const data = await scanSessions();
    cache = { at: now, data };
    kickBranchHistory(data);
    return data;
  }

  // Every branch of a conversation (for "3+ task branches = not filed") is
  // read in the background after the list is on screen, cached by byte
  // offset; when it learns something new the next request rescans.
  let branchRunning = false;
  let branchAt = 0;
  function kickBranchHistory(data) {
    if (branchRunning || Date.now() - branchAt < 30_000 || opts.branchHistory === false) return;
    const files = data
      .filter((s) => s.task && (s.task.source === 'multi' || (s.task.key && s.task.source !== 'linked')))
      .map((s) => ({ file: s.file, size: s.size }));
    if (!files.length) return;
    branchRunning = true;
    updateBranchHistory(files)
      .then((changed) => { if (changed) cache = null; })
      .catch(() => {})
      .finally(() => { branchRunning = false; branchAt = Date.now(); });
  }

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

      if (req.method === 'GET' && url.pathname === '/api/tasks') {
        const all = await getSessions();
        const settings = readSettings();
        const key = url.searchParams.get('refresh');
        await taskService.ensureFresh(settings, all, {
          force: url.searchParams.get('force') === '1',
          key: key && TASK_KEY_RE.test(key) ? key : undefined,
        });
        const data = taskService.info(all, settings);
        if (url.searchParams.get('summary') === '1') {
          return send(res, 200, { actionable: data.actionable, configured: data.configured, routines: data.routines });
        }
        return send(res, 200, data);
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
        cache = null; // the task of a row changed
        return send(res, 200, result);
      }

      if (req.method === 'GET' && url.pathname === '/api/settings') {
        const gh = url.searchParams.get('gh') === '1' ? await taskService.githubStatus() : null;
        return send(res, 200, {
          settings: readSettings(),
          hasJiraToken: hasJiraToken(),
          canStoreToken: process.platform === 'win32',
          gh,
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJson(req);
        if (!body || typeof body.settings !== 'object') return send(res, 400, { error: 'missing settings' });
        const saved = await writeSettings(body.settings);
        cache = null;
        taskService.reset();
        return send(res, 200, { ok: true, settings: saved });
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
        return handleOpen(res, { ...body, id: last.id, slug: last.projectSlug, fork: false }, findForAction, pipFree);
      }

      if (req.method === 'POST' && url.pathname === '/api/open') {
        const body = await readJson(req);
        return handleOpen(res, body, findForAction, pipFree);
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
        const r = await handleNew(res, body, pipFree);
        if (r && r.linkTo) {
          await updateState((st) => { st.links[r.id] = r.linkTo; });
          cache = null;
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
        cache = null; // favorites changed -> invalidate scan cache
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
        cache = null; // list changed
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
        cache = null; // list changed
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
        cache = null;
        const restored = results.filter((r) => r.ok).length;
        return send(res, 200, { ok: true, results, restored, failed: results.length - restored });
      }

      if (req.method === 'POST' && url.pathname === '/api/restore') {
        const body = await readJson(req);
        const id = body && typeof body.id === 'string' ? body.id : null;
        if (!id) return send(res, 400, { error: 'missing id' });
        const r = await restoreSession(id);
        cache = null;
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

async function handleOpen(res, body, findForAction, pipFree) {
  const id = body && typeof body.id === 'string' ? body.id : null;
  if (!id) return send(res, 400, { error: 'missing id' });

  // slug pins which copy when the same UUID exists in two project folders.
  const slug = body && typeof body.slug === 'string' ? body.slug : undefined;
  const { match, ambiguous } = await findForAction(id, slug);
  if (!match) {
    return send(res, ambiguous.length ? 409 : 404, {
      error: ambiguous.length ? 'ambiguous id' : 'unknown id',
      candidates: ambiguous.map((s) => ({ id: s.id, projectSlug: s.projectSlug })),
    });
  }
  if (!match.cwd) return send(res, 422, { error: 'session has no cwd' });

  // A task's next step (Tasks layout): run it in the conversation that did
  // the task's work, which knows its branch and worktree. Only a reference
  // comes in ({kind: 'rule', id, key}); the text is built from the settings.
  // Not running → resumed with the command as its next message; running →
  // switched to (the page has copied the command to paste there).
  let prompt = null;
  if (body && body.command) {
    const settings = readSettings();
    const c = body.command;
    const key = c && typeof c.key === 'string' ? parseTaskInput(c.key, settings.projectKeys) : null;
    prompt = c && c.kind === 'rule' && key ? buildFirstCommand(settings, { kind: 'rule', id: c.id, key }, key) : null;
    if (!prompt) return send(res, 400, { error: 'That command is not set up in Task settings.' });
  }

  // Already running → switch to its window instead of a second `claude
  // --resume` on the same transcript; otherwise resume in a new terminal.
  // openSession reads the live registry fresh (the scan above may be cached).
  const r = await openSession(match, {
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
    return send(res, 200, { dryRun: true, ...common, terminal: r.terminal, cmd: r.cmd, args: r.args });
  }
  return send(res, 200, {
    ok: true,
    ...common,
    terminal: r.terminal || null,
    focus: r.focus || null,
    placing: !!r.placing,
  });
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
async function handleNew(res, body, pipFree) {
  const b = body && typeof body === 'object' ? body : {};
  const settings = readSettings();
  // Task of the new session (linked right away, before any branch exists).
  let taskKey = null;
  if (b.taskKey !== undefined && b.taskKey !== null && b.taskKey !== '') {
    taskKey = parseTaskInput(String(b.taskKey), settings.projectKeys);
    if (!taskKey) { send(res, 400, { error: 'Not a task key' }); return null; }
  }
  // First command: built from the settings; the page only names the kind.
  let firstCommand = null;
  if (b.firstCommand) {
    firstCommand = buildFirstCommand(settings, b.firstCommand, taskKey);
    if (!firstCommand) { send(res, 400, { error: 'That first command is not set up in Task settings.' }); return null; }
  }
  let r;
  try {
    r = await startNewSession({
      cwd: b.cwd,
      name: b.name,
      firstCommand,
      // Default ON, like Open; the UI sends false to opt out.
      skipPermissions: b.skipPermissions !== undefined ? !!b.skipPermissions : true,
      terminal: typeof b.terminal === 'string' ? b.terminal : 'auto',
      dryRun: !!b.dryRun,
      place: !!b.place,
      ...placement(b, pipFree),
    });
  } catch (err) {
    if (err && err.code === 'BAD_FOLDER') { send(res, 400, { error: err.message }); return null; }
    throw err;
  }
  if (r.dryRun) {
    send(res, 200, { dryRun: true, action: r.action, id: r.id, cwd: r.cwd, name: r.name, firstCommand: r.firstCommand, taskKey, terminal: r.terminal, cmd: r.cmd, args: r.args });
    return null;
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

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1_000_000) reject(new Error('body too large'));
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
