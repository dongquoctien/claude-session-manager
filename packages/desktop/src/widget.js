import { BrowserWindow, Menu, Notification, app, clipboard, dialog, globalShortcut, ipcMain, screen, shell } from 'electron';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { liveSessionMap, checkForUpdate, downloadInstaller, installArgs, progressText, cleanDownloads } from '@csm/core';
import { GH_KINDS, JIRA_TOAST_KINDS, ghToastText, ghToastXml, ghBreakdown } from './ghToast.js';
import {
  buttonWindow,
  clampButton,
  defaultButtonPosition,
  dockSide,
  dockedPosition,
  panelBounds,
  peekBounds,
  sizeOf,
  terminalArea,
  terminalAreaBesideButton,
} from './widgetLayout.js';

/**
 * The floating widget: a round button that stays on top of everything (like a
 * chat widget) and opens the Sessions list above it.
 *
 * Three transparent, frameless, always-on-top windows, all showing pages the
 * local agent serves (127.0.0.1 + the per-run token, like the web UI):
 *  - button: `fab.html` — the circle with a status ring (one segment per
 *    session working / waiting), a badge, a green dot when a task has a next
 *    step. Never takes focus (clicking it doesn't steal the keyboard from a
 *    terminal). Drag it anywhere; click toggles the list; hover shows the
 *    peek; right-click: menu. Size, fade, dock, notifications and the
 *    shortcut are remembered with its position (`widget.json`).
 *  - panel: the regular web UI with `?view=widget` — a rounded card with a
 *    shadow. Created once and only shown / hidden, so opening is instant.
 *  - peek: `peek.html` — what is waiting / working, shown on hover, never
 *    focused; a click switches to that session.
 *
 * After a session is opened from the list, the list stays open (default) or
 * folds back (menu: After opening a session). Terminals go beside the list
 * (`terminalArea`) when it stays open, beside the button
 * (`terminalAreaBesideButton`) when it folds — asked for by the pages via
 * IPC, converted to physical pixels here.
 *
 * @param {{ base: string, token: string, preload: string, stateFile: string,
 *           openOnStart?: boolean, onQuit: () => void,
 *           updater?: { check?: typeof checkForUpdate, download?: typeof downloadInstaller, canInstall?: () => boolean, run?: (file: string, args: string[]) => void } }} opts
 *   openOnStart — open the list once its page has loaded;
 *   updater — tests only: stand-ins for the update check / download
 */
export function createWidget(opts) {
  const common = {
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false, // the pages draw their own (inside the transparent margin)
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: opts.preload,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  };
  const token = encodeURIComponent(opts.token);
  const prefs = loadPrefs(opts.stateFile);
  const size = () => sizeOf(prefs.size);

  const start = startPosition();
  const button = new BrowserWindow({
    ...common,
    width: buttonWindow(size()),
    height: buttonWindow(size()),
    x: start.x,
    y: start.y,
    focusable: false,
    title: 'Claude Session Manager — button',
  });
  button.setAlwaysOnTop(true, 'pop-up-menu'); // above the panel and other topmost windows
  button.loadURL(`${opts.base}/fab.html?token=${token}`);
  button.once('ready-to-show', () => button.showInactive());

  const panel = new BrowserWindow({
    ...common,
    width: 464,
    height: 640,
    title: 'Claude Session Manager',
  });
  panel.setAlwaysOnTop(true, 'floating');
  // `start`: the app has just started, so the page shows its start screen
  // (with this version on it) until the list is complete (ui startup.js).
  panel.loadURL(`${opts.base}/?token=${token}&view=widget${opts.openOnStart ? `&start=${encodeURIComponent(app.getVersion())}` : ''}`);

  const peek = new BrowserWindow({
    ...common,
    width: PEEK_WIDTH,
    height: 200,
    focusable: false,
    title: 'Claude Session Manager — peek',
  });
  peek.setAlwaysOnTop(true, 'pop-up-menu');
  peek.loadURL(`${opts.base}/peek.html?token=${token}`);

  // Jira / PR links (target=_blank) open in the default browser, never in an
  // Electron window; anything that is not https is dropped. No window may
  // navigate away from the agent's pages.
  const openOutside = (url) => { if (/^https:\/\//i.test(url)) shell.openExternal(url); };
  for (const w of [panel, button, peek]) {
    w.webContents.setWindowOpenHandler(({ url }) => { if (w === panel) openOutside(url); return { action: 'deny' }; });
    w.webContents.on('will-navigate', (e, url) => {
      if (url.startsWith(`${opts.base}/`)) return;
      e.preventDefault();
      if (w === panel) openOutside(url);
    });
  }

  let open = false;
  let origin = 'right bottom';
  let hideTimer = null;
  /** @type {'left'|'right'|null} */
  let docked = null;
  let menuOpen = false;
  let shortcutOk = false;
  let registered = null;

  const pos = () => { const [x, y] = button.getPosition(); return { x, y }; };
  const work = () => screen.getDisplayMatching(button.getBounds()).workArea;
  const tellPanel = (isOpen) => panel.webContents.send('widget:panel', { open: isOpen, origin, closeOnOpen: prefs.closeOnOpen });
  /** The list's own wording (where a terminal will appear) follows the option. */
  const tellPanelPrefs = () => panel.webContents.send('widget:prefs', { closeOnOpen: prefs.closeOnOpen });
  /** An update being downloaded: { version, done, total, ctl } (see installUpdate). */
  let download = null;
  /** What the button (progress ring) and the peek show about it. */
  const downloadState = () => (download ? {
    version: download.version,
    pct: download.total ? Math.min(1, download.done / download.total) : null,
    text: progressText(download.done, download.total),
  } : null);
  function tellButton() {
    const state = {
      open,
      size: size(),
      docked,
      fade: prefs.fade,
      shortcut: shortcutOk ? accelLabel(prefs.shortcut) : null,
      download: downloadState(),
      gh: ghUnread,
      quietAt, // quiet mode was switched: ask for the tasks again
    };
    if (!button.isDestroyed()) button.webContents.send('widget:state', state);
    if (!peek.isDestroyed()) peek.webContents.send('widget:state', state);
  }

  function openPanel() {
    clearTimeout(hideTimer);
    hidePeek();
    const layout = panelBounds(pos(), work(), size());
    origin = layout.origin;
    panel.setBounds(layout.bounds);
    tellPanel(false); // start from the closed look, then animate open
    panel.show();
    panel.focus();
    setTimeout(() => { if (open) tellPanel(true); }, 16);
    open = true;
    tellButton();
    button.moveTop();
  }

  function closePanel() {
    if (!open) return;
    open = false;
    tellPanel(false);
    tellButton();
    hideTimer = setTimeout(() => { if (!open) panel.hide(); }, 200); // after the fade
  }

  const toggle = () => (open ? closePanel() : openPanel());

  // A page that (re)loads while open starts closed-looking: open it again.
  let firstLoad = true;
  panel.webContents.on('did-finish-load', () => {
    if (firstLoad && opts.openOnStart && !open) openPanel();
    else if (open) tellPanel(true);
    firstLoad = false;
  });
  button.webContents.on('did-finish-load', tellButton);
  peek.webContents.on('did-finish-load', tellButton);

  // --- dock: a half tab at the screen edge --------------------------------
  /** With Dock on, snap to a side edge the button was released near. */
  function applyDock() {
    docked = prefs.dock ? dockSide(pos(), work(), size()) : null;
    if (docked) {
      const p = dockedPosition(docked, pos(), work(), size());
      button.setPosition(p.x, p.y);
    }
  }
  applyDock();

  // --- peek: the hover preview --------------------------------------------
  let hoverButton = false;
  let hoverPeek = false;
  let peekTimer = null;
  let peekHeight = 200;
  let drag = null;
  function placePeek() {
    peek.setBounds(peekBounds(pos(), work(), { width: PEEK_WIDTH, height: peekHeight }, size()));
  }
  function showPeek() {
    if (open || drag || menuOpen || peek.isDestroyed()) return;
    placePeek();
    peek.showInactive();
    button.moveTop();
  }
  function hidePeek() {
    clearTimeout(peekTimer);
    if (!peek.isDestroyed() && peek.isVisible()) peek.hide();
  }
  /** Show after a short hover; hide once the pointer is on neither window. */
  function schedulePeek() {
    clearTimeout(peekTimer);
    if (hoverButton && !open && !drag && !menuOpen) peekTimer = setTimeout(showPeek, PEEK_DELAY);
    else if (!hoverButton && !hoverPeek) peekTimer = setTimeout(hidePeek, 250);
  }
  ipcMain.on('widget:hover', (e, on) => {
    if (e.sender !== button.webContents) return;
    hoverButton = !!on;
    schedulePeek();
  });
  ipcMain.on('widget:peek-hover', (e, on) => {
    if (e.sender !== peek.webContents) return;
    hoverPeek = !!on;
    schedulePeek();
  });
  ipcMain.on('widget:peek-size', (e, h) => {
    if (e.sender !== peek.webContents || !Number.isFinite(h)) return;
    peekHeight = Math.max(60, Math.min(900, Math.round(h)));
    if (peek.isVisible()) placePeek();
  });
  ipcMain.on('widget:peek-done', (e) => {
    if (e.sender !== peek.webContents) return;
    hoverPeek = false;
    hidePeek();
  });

  // --- drag: follow the cursor while the button is held -------------------
  ipcMain.on('widget:press', (e) => {
    if (e.sender !== button.webContents) return;
    hidePeek();
    const cur = screen.getCursorScreenPoint();
    const p = pos();
    drag = { cx: cur.x, cy: cur.y, x: p.x, y: p.y, moved: false, timer: null, started: Date.now() };
    drag.timer = setInterval(() => {
      if (!drag) return;
      const c = screen.getCursorScreenPoint();
      const dx = c.x - drag.cx;
      const dy = c.y - drag.cy;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) > 4) {
        drag.moved = true;
        closePanel();
        if (docked) { docked = null; tellButton(); }
      }
      if (drag.moved) {
        const area = screen.getDisplayNearestPoint(c).workArea;
        const next = clampButton({ x: drag.x + dx, y: drag.y + dy }, area, size());
        button.setPosition(next.x, next.y);
      }
      if (Date.now() - drag.started > 30_000) endDrag(); // a lost release can't keep it going
    }, 15);
  });

  function endDrag() {
    if (!drag) return null;
    clearInterval(drag.timer);
    const was = drag;
    drag = null;
    return was;
  }

  ipcMain.on('widget:release', (e) => {
    if (e.sender !== button.webContents) return;
    const was = endDrag();
    if (!was) return;
    if (was.moved) {
      applyDock();
      savePosition(pos());
      tellButton();
    } else toggle();
  });

  ipcMain.on('widget:toggle', (e) => {
    if (e.sender === button.webContents || e.sender === panel.webContents || e.sender === peek.webContents) toggle();
  });
  ipcMain.on('widget:collapse', (e) => {
    if (e.sender === panel.webContents) closePanel();
  });
  // A session was opened / switched to / started from the list: fold back
  // only if the user asked for it (default: the list stays open).
  ipcMain.on('widget:opened', (e) => {
    if (e.sender === panel.webContents && prefs.closeOnOpen) closePanel();
  });

  // --- talking to the agent (same process, over its HTTP API) ------------
  async function agent(p, init = {}) {
    const r = await fetch(`${opts.base}${p}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-csm-token': opts.token },
    });
    const body = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, body };
  }
  /** Conversations open right now, by id (title, task, folder). */
  async function runningSessions() {
    try {
      const r = await agent('/api/sessions?running=1');
      return new Map(((r.body && r.body.sessions) || []).map((s) => [s.id, s]));
    } catch (e) { return new Map(); }
  }
  function placeRectPx() {
    // List stays open → beside it, so it never covers the terminal; list
    // folds back → beside the button only, the terminal gets the room.
    const area = (prefs.closeOnOpen ? terminalAreaBesideButton : terminalArea)(pos(), work(), size());
    const px = process.platform === 'win32' ? screen.dipToScreenRect(null, area) : area;
    return { x: Math.round(px.x), y: Math.round(px.y), w: Math.round(px.width), h: Math.round(px.height) };
  }
  function tell(title, body) {
    if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
  }
  async function openSession(id, slug) {
    try {
      const r = await agent('/api/open', { method: 'POST', body: JSON.stringify({ id, slug, place: true, placeRect: placeRectPx() }) });
      if (!r.ok) tell("Couldn't open the session", r.body.error || `HTTP ${r.status}`);
    } catch (e) { tell("Couldn't open the session", e.message); }
  }
  /** Open the list with the GitHub activity popup (at one event), or Task settings at its section. */
  function openActivity(d) {
    openPanel();
    setTimeout(() => panel.webContents.send('widget:activity', d), 120); // after the list has focused itself
  }
  /** Open the list with the Auto popup on top of it. */
  function openAuto() {
    openPanel();
    setTimeout(() => panel.webContents.send('widget:auto'), 120); // after the list has focused itself
  }
  /** Open the list with Today's plan on top of it. */
  function openPlan() {
    openPanel();
    setTimeout(() => panel.webContents.send('widget:plan'), 120); // after the list has focused itself
  }
  /** Open the list with the New session dialog (optionally for a routine). */
  function newSession(preset = {}) {
    openPanel();
    setTimeout(() => panel.webContents.send('widget:new-session', preset), 120); // after the list has focused itself
  }
  /**
   * "Start from Jira": a ticket of a saved filter. Resumed in the filter's
   * named session, or a new session in its folder; no folder yet → the
   * list's New session dialog. An open session can't be typed into, so its
   * command goes on the clipboard first.
   */
  async function startQueue(it, f) {
    const live = f.run === 'resume' && f.target && f.target.live;
    if (live && it.command) clipboard.writeText(it.command);
    try {
      const res = await agent('/api/queue/start', { method: 'POST', body: JSON.stringify({ filter: f.id, key: it.key, place: true, placeRect: placeRectPx() }) });
      if (res.status === 409 && res.body.needNew) {
        newSession({ firstCommand: { kind: 'filter', id: f.id, key: it.key }, firstCommandText: res.body.command, taskKey: res.body.taskKey || undefined, name: res.body.name });
      } else if (!res.ok) {
        tell(`Couldn't start ${it.key}`, res.body.error || `HTTP ${res.status}`);
      } else if (live && ['focused', 'flashed', 'running'].includes(res.body.action)) {
        tell(`${it.command} is copied`, `Paste it in “${f.target.title}” (Ctrl+V) and press Enter.`);
      }
    } catch (e) { tell(`Couldn't start ${it.key}`, e.message); }
  }
  async function setTerminalColors(v) {
    try {
      const r = await agent('/api/settings/terminal', { method: 'POST', body: JSON.stringify({ terminalColors: v }) });
      if (!r.ok) tell("Couldn't change the terminal colours", r.body.error || `HTTP ${r.status}`);
    } catch (e) { tell("Couldn't change the terminal colours", e.message); }
  }
  /** Every session a tab of one Windows Terminal window, or a window each. */
  async function setTerminalTabs(on) {
    try {
      const r = await agent('/api/settings/terminal', { method: 'POST', body: JSON.stringify({ terminalTabs: on }) });
      if (!r.ok) tell("Couldn't change how sessions open", r.body.error || `HTTP ${r.status}`);
    } catch (e) { tell("Couldn't change how sessions open", e.message); }
  }
  /** Quiet mode's switch: csm reads nothing from outside by itself. */
  async function setQuiet(on) {
    try {
      const r = await agent('/api/quiet', { method: 'POST', body: JSON.stringify({ on }) });
      if (!r.ok) { tell("Couldn't change quiet mode", r.body.error || `HTTP ${r.status}`); return; }
      panel.webContents.send('widget:quiet', on);
      quietAt = Date.now();
      tellButton();
      ghTick().catch(() => {});
    } catch (e) { tell("Couldn't change quiet mode", e.message); }
  }
  /** Windows Terminal's theme: its tab bar takes the colour of the terminal in front, or the old theme back. */
  async function setTabBar(follow) {
    try {
      const r = await agent('/api/terminal/tabbar', { method: 'POST', body: JSON.stringify({ follow }) });
      if (!r.ok) tell("Couldn't change Windows Terminal's theme", r.body.error || `HTTP ${r.status}`);
    } catch (e) { tell("Couldn't change Windows Terminal's theme", e.message); }
  }

  // --- updates -------------------------------------------------------------
  const updater = {
    check: checkForUpdate,
    download: downloadInstaller,
    // Only the packaged Windows app installs itself.
    canInstall: () => process.platform === 'win32' && app.isPackaged,
    run: (file, args) => spawn(file, args, { detached: true, stdio: 'ignore' }).unref(),
    ...(opts.updater || {}),
  };
  /** Latest release, when it is newer than this app (from the quiet check). */
  let update = null;
  let updating = false;
  async function checkUpdates() {
    if (download) {
      tell(`Downloading version ${download.version}`, `${progressText(download.done, download.total)} — the ring around the button shows how far it is.`);
      return;
    }
    const r = await updater.check(app.getVersion());
    if (!r.ok) {
      dialog.showMessageBox({ type: 'warning', title: 'Claude Session Manager', message: "Couldn't check for updates", detail: r.error, noLink: true });
      return;
    }
    update = r.available ? r : null;
    if (!r.available) {
      dialog.showMessageBox({ type: 'info', title: 'Claude Session Manager', message: `You have the latest version (${r.current}).`, noLink: true });
      return;
    }
    // Only the packaged Windows app installs itself, and only an installer
    // GitHub published a SHA-256 for.
    const canInstall = updater.canInstall() && !!(r.installer && r.installer.sha256);
    const notes = r.notes ? `${r.notes.replace(/\r/g, '').trim().slice(0, 900)}${r.notes.length > 900 ? '…' : ''}\n\n` : '';
    const { response } = await dialog.showMessageBox({
      type: 'info',
      title: 'Claude Session Manager',
      message: `Version ${r.version} is out (you have ${r.current}).`,
      detail: notes + (canInstall
        ? 'Download the installer, check it against the SHA-256 GitHub published, and run it? Claude Session Manager closes while it installs.'
        : 'Open the release page to download it?'),
      buttons: canInstall ? ['Download and install', 'Release page', 'Later'] : ['Release page', 'Later'],
      defaultId: 0,
      cancelId: canInstall ? 2 : 1,
      noLink: true,
    });
    if (canInstall && response === 0) await installUpdate(r);
    else if ((canInstall && response === 1) || (!canInstall && response === 0)) shell.openExternal(r.page);
  }
  /**
   * Download the installer and run it. Progress: the ring around the button
   * fills up, the peek and the button's tooltip say "72% · 73 of 101 MB",
   * the menu has it and a Cancel. 0.6.0 showed one notification and then
   * nothing for minutes on a slow line, so it looked like it did nothing
   * (and quitting then lost the download).
   */
  async function installUpdate(r) {
    if (updating) return;
    updating = true;
    const ctl = new AbortController();
    download = { version: r.version, done: 0, total: r.installer.size || 0, ctl };
    // At most 5 updates a second, and the last one always goes out: on a
    // slow line the next chunk can be a long time coming.
    let sentAt = 0;
    let sendTimer = null;
    const progress = (done, total) => {
      if (!download) return;
      download.done = done;
      download.total = total || download.total;
      if (sendTimer) return;
      sendTimer = setTimeout(() => { sendTimer = null; sentAt = Date.now(); if (download) tellButton(); }, Math.max(0, 200 - (Date.now() - sentAt)));
    };
    try {
      tell(`Downloading version ${r.version}…`, `${r.installer.size ? `${Math.round(r.installer.size / 1e6)} MB. ` : ''}The ring around the button shows how far it is; right-click it to cancel.`);
      tellButton();
      const d = await updater.download(r.installer, { signal: ctl.signal, onProgress: progress });
      download = null;
      tellButton();
      if (!d.ok) {
        if (d.cancelled) tell('Update cancelled', `Version ${r.version} was not installed.`);
        else dialog.showMessageBox({ type: 'error', title: 'Claude Session Manager', message: "Couldn't download the update", detail: d.error, noLink: true });
        return;
      }
      tell(`Installing version ${r.version}…`, 'Claude Session Manager closes now and opens again when it is installed.');
      // The installer replaces this app: start it on its own, then quit.
      updater.run(d.file, installArgs(process.execPath, process.env.LOCALAPPDATA));
      opts.onQuit();
    } finally {
      clearTimeout(sendTimer);
      download = null;
      updating = false;
    }
  }
  /** Once at start and twice a day (packaged app only): say when a new version is out. */
  let updateTimer = null;
  let toldVersion = null;
  if (app.isPackaged) {
    const quiet = async () => {
      // What an earlier update left in the temp folder (cut off, or the installer that ran).
      if (!download) cleanDownloads().catch(() => {});
      // Quiet mode: looked for when the user asks (Check for updates…).
      const qm = await agent('/api/quiet').then((x) => (x.ok ? x.body : null)).catch(() => null);
      if (qm && qm.on) return;
      const r = await updater.check(app.getVersion()).catch(() => null);
      if (!r || !r.ok) return;
      update = r.available ? r : null;
      if (update && toldVersion !== update.version) {
        toldVersion = update.version;
        tell(`Claude Session Manager ${update.version} is out`, 'Right-click the button → Update to the new version…');
      }
    };
    setTimeout(quiet, 60_000);
    updateTimer = setInterval(quiet, 12 * 3600_000);
  }

  async function openRoutine(r) {
    try {
      const res = await agent('/api/routine/open', { method: 'POST', body: JSON.stringify({ routineId: r.id, place: true, placeRect: placeRectPx() }) });
      if (res.status === 409 && res.body.needNew) newSession({ firstCommand: { kind: 'routine', id: r.id }, firstCommandText: r.command });
      else if (!res.ok) tell(`Couldn't open ${r.label}`, res.body.error || `HTTP ${res.status}`);
    } catch (e) { tell(`Couldn't open ${r.label}`, e.message); }
  }

  // --- right-click menu ----------------------------------------------------
  ipcMain.on('widget:menu', async (e) => {
    if (e.sender !== button.webContents || menuOpen) return;
    menuOpen = true;
    hidePeek();
    let live = new Map();
    try { live = liveSessionMap(); } catch (err) { /* registry unreadable: empty */ }
    const [sessions, summary, settings, plan, gh, autoInfo] = await Promise.all([
      runningSessions(),
      agent('/api/tasks?summary=1').then((r) => (r.ok ? r.body : null)).catch(() => null),
      agent('/api/settings').then((r) => (r.ok ? r.body : null)).catch(() => null),
      agent('/api/plan?summary=1').then((r) => (r.ok ? r.body : null)).catch(() => null),
      agent('/api/activity?summary=1').then((r) => (r.ok ? r.body : null)).catch(() => null),
      agent('/api/auto').then((r) => (r.ok ? r.body : null)).catch(() => null),
    ]);
    if (button.isDestroyed()) return;

    const item = (id) => {
      const s = sessions.get(id);
      if (!s) return { label: 'Starting…', enabled: false };
      const key = s.task && s.task.key;
      return { label: menuText(`${key ? `${key} · ` : ''}${s.title}`), click: () => openSession(s.id, s.projectSlug) };
    };
    const byStatus = (st) => [...live]
      .filter(([, l]) => (st === 'idle' ? l.status !== 'busy' && l.status !== 'waiting' : l.status === st))
      .sort((a, b) => (b[1].since || 0) - (a[1].since || 0))
      .map(([id]) => id);
    const waiting = byStatus('waiting');
    const busy = byStatus('busy');
    const idle = byStatus('idle');
    const switchTo = [];
    if (waiting.length) switchTo.push({ label: 'Waiting for you', enabled: false }, ...waiting.map(item));
    if (busy.length) switchTo.push({ label: 'Working', enabled: false }, ...busy.map(item));
    if (idle.length) switchTo.push({ label: `Idle (${idle.length})`, submenu: idle.map(item) });
    if (!switchTo.length) switchTo.push({ label: 'Nothing is open', enabled: false });

    const routines = (summary && Array.isArray(summary.routines) ? summary.routines : []).map((r) => ({
      label: menuText(r.label),
      sublabel: r.command,
      click: () => openRoutine(r),
    }));

    // "Start from Jira": tickets of the saved filters with no session yet.
    const q = summary && summary.queue;
    const fromJira = q && q.inMenu ? (q.items || []).map((it) => {
      const f = (q.filters || []).find((x) => x.id === it.filter) || { id: it.filter, run: 'new' };
      return {
        label: menuText(`${it.key} · ${it.summary}`),
        sublabel: [it.due, it.command].filter(Boolean).join(' · '),
        enabled: !!it.command,
        click: () => startQueue(it, f),
      };
    }) : null;
    if (fromJira && q.count > fromJira.length) fromJira.push({ type: 'separator' }, { label: `${q.count - fromJira.length} more in the list…`, click: () => openPanel() });
    const tc = settings && settings.settings ? settings.settings.terminalColors : null;
    const tabsOn = !!(settings && settings.settings && settings.settings.terminalTabs);
    const wt = !!(settings && settings.terminal && settings.terminal.wt);
    const tabBar = wt && settings.terminal.tabBar && settings.terminal.tabBar.files.length ? settings.terminal.tabBar : null;

    // Today's plan: how many tickets of the day's list are not started yet.
    const planItem = plan && plan.showButton && (plan.configured || plan.hasList) ? {
      label: !plan.hasList ? "Today's plan (no list yet)…"
        : plan.counts.notStarted ? `Today's plan (${plan.counts.notStarted} not started)…` : "Today's plan (all started)…",
      click: openPlan,
    } : null;

    // Auto: today's tickets in background sessions, and how many need the user.
    const autoTickets = autoInfo && Array.isArray(autoInfo.tickets) ? autoInfo.tickets : [];
    const autoWait = autoTickets.filter((t) => ['waiting', 'idle', 'ended', 'failed', 'paused'].includes(t.state)).length;
    const autoCount = (autoInfo && autoInfo.count) || { done: 0, all: 0 };
    const autoItems = autoTickets.length || (autoInfo && autoInfo.ready) ? [
      {
        label: !autoCount.all ? 'Auto today…'
          : `Auto today (${autoCount.done} of ${autoCount.all}${autoWait ? ` · ${autoWait} need${autoWait === 1 ? 's' : ''} you` : ''}${autoInfo.on ? '' : ' · stopped'})…`,
        click: openAuto,
      },
      ...(autoInfo.watching ? [{ label: `Watching (${autoInfo.watching})…`, click: openPanel }] : []),
      ...(autoInfo.on ? [{ label: 'Stop auto', click: () => { agent('/api/auto/edit', { method: 'POST', body: JSON.stringify({ on: false }) }).catch(() => {}); } }] : []),
    ] : [];

    const qm = settings && settings.quiet ? { on: settings.quiet.on, label: `Quiet mode${settings.quiet.on && settings.quiet.until ? ` (until ${new Date(settings.quiet.until).toLocaleDateString('en-US', { weekday: 'long' })})` : ''}: only my sessions` } : null;
    const notifyOk = Notification.isSupported();
    // GitHub activity: what other people did on the user's PRs / the PRs they reviewed.
    const ghOn = !!(gh && gh.configured);
    const act = settings && settings.settings ? settings.settings.activity : null;
    const jiraOn = !!(settings && settings.settings && settings.settings.jiraSite && settings.settings.comments && settings.settings.comments.on);
    const kindItem = ([k, label]) => ({
      label, type: 'checkbox', checked: act.notify[k] !== false, enabled: notifyOk, click: (mi) => setGhNotify(k, mi.checked),
    });
    const ghNotify = ghOn && act ? [
      { type: 'separator' },
      ...(settings.settings.githubRepos && settings.settings.githubRepos.length ? [
        { label: 'GitHub', enabled: false },
        ...GH_KINDS.filter(([k]) => !JIRA_TOAST_KINDS.includes(k)).map(kindItem),
      ] : []),
      ...(jiraOn ? [
        { label: 'Jira comments', enabled: false },
        ...GH_KINDS.filter(([k]) => JIRA_TOAST_KINDS.includes(k)).map(kindItem),
      ] : []),
      { type: 'separator' },
      { label: 'Notification settings…', click: () => openActivity({ settings: true }) },
    ] : [];
    Menu.buildFromTemplate([
      {
        label: open ? 'Close the list' : 'Open the list',
        accelerator: shortcutOk ? prefs.shortcut : undefined,
        registerAccelerator: false,
        click: toggle,
      },
      ...(ghOn ? [{ label: gh.unread ? `${jiraOn ? 'Activity' : 'GitHub activity'} (${gh.unread} new)…` : `${jiraOn ? 'Activity' : 'GitHub activity'}…`, click: () => openActivity({ id: null }) }] : []),
      { type: 'separator' },
      { label: 'Switch to', submenu: switchTo },
      { label: 'Routines', enabled: routines.length > 0, submenu: routines.length ? routines : [{ label: 'None', enabled: false }] },
      ...(fromJira ? [{
        label: q.count ? `Start from Jira (${q.count})` : 'Start from Jira',
        enabled: q.count > 0,
        submenu: fromJira.length ? fromJira : [{ label: 'Nothing new', enabled: false }],
      }] : []),
      ...(planItem ? [planItem] : []),
      ...autoItems,
      { label: 'New session…', click: () => newSession() },
      { type: 'separator' },
      ...(qm ? [{ label: qm.label, type: 'checkbox', checked: qm.on, click: (mi) => setQuiet(mi.checked) }] : []),
      {
        label: 'After opening a session',
        submenu: [[false, 'Keep the list open'], [true, 'Close the list']].map(([v, label]) => ({
          label, type: 'radio', checked: prefs.closeOnOpen === v,
          click: () => { prefs.closeOnOpen = v; savePrefs(); tellPanelPrefs(); },
        })),
      },
      // wt -w csm new-tab: every session a tab of one window (settings.terminalTabs).
      {
        label: wt ? 'Open sessions as tabs in one window' : 'Open sessions as tabs in one window (Windows Terminal only)',
        type: 'checkbox',
        checked: tabsOn,
        enabled: wt && !!(settings && settings.settings),
        click: (mi) => setTerminalTabs(mi.checked),
      },
      {
        label: 'Button size',
        submenu: [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']].map(([k, label]) => ({
          label, type: 'radio', checked: prefs.size === k, click: () => setSize(k),
        })),
      },
      { label: 'Fade while nothing needs me', type: 'checkbox', checked: prefs.fade, click: (mi) => { prefs.fade = mi.checked; savePrefs(); tellButton(); } },
      { label: 'Dock to the screen edge', type: 'checkbox', checked: prefs.dock, click: (mi) => { prefs.dock = mi.checked; applyDock(); savePosition(pos()); tellButton(); } },
      {
        label: notifyOk ? 'Notify me' : 'Notify me (not supported here)',
        enabled: notifyOk,
        submenu: [
          {
            label: 'When a session waits for me',
            type: 'checkbox',
            checked: prefs.notify && notifyOk,
            enabled: notifyOk,
            click: (mi) => { prefs.notify = mi.checked; savePrefs(); watchLive(); },
          },
          ...ghNotify,
        ],
      },
      {
        label: prefs.shortcut && !shortcutOk
          ? `Shortcut: ${accelLabel(prefs.shortcut)} — taken by another app`
          : `Shortcut: ${prefs.shortcut ? accelLabel(prefs.shortcut) : 'off'}`,
        submenu: [
          ...SHORTCUTS.map((a) => ({ label: accelLabel(a), type: 'radio', checked: prefs.shortcut === a, click: () => setShortcut(a) })),
          { type: 'separator' },
          { label: 'Off', type: 'radio', checked: !prefs.shortcut, click: () => setShortcut('') },
        ],
      },
      // The list's own theme button is hidden in the widget; this is it.
      { label: 'Light / dark theme', click: () => panel.webContents.send('widget:theme') },
      {
        label: wt ? 'Terminal colours' : 'Terminal colours (Windows Terminal only)',
        enabled: wt && !!tc,
        submenu: [
          ...[['follow', 'Follow csm (CSM Dark / Light)'], ['dark', 'Always dark'], ['light', 'Always light'], ['off', "Keep Windows Terminal's own"]]
            .map(([v, label]) => ({ label, type: 'radio', checked: tc === v, click: () => setTerminalColors(v) })),
          // The tab bar is Windows Terminal's theme (settings.json), not a scheme.
          ...(tabBar ? [{ type: 'separator' }, {
            label: 'Tab bar follows the terminal',
            sublabel: "Changes Windows Terminal's theme",
            type: 'checkbox',
            checked: tabBar.follows,
            click: () => setTabBar(!tabBar.follows),
          }] : []),
        ],
      },
      { label: 'Move the button back to the corner', click: () => {
        const p = defaultButtonPosition(screen.getPrimaryDisplay().workArea, size());
        closePanel();
        button.setPosition(p.x, p.y);
        applyDock();
        savePosition(pos());
        tellButton();
      } },
      { type: 'separator' },
      ...(download
        ? [
          { label: `Downloading version ${download.version}… ${progressText(download.done, download.total)}`, enabled: false },
          { label: 'Cancel the update', click: () => { if (download) download.ctl.abort(); } },
        ]
        : [update
          ? { label: `Update to version ${update.version}…`, click: () => checkUpdates() }
          : { label: `Check for updates… (version ${app.getVersion()})`, click: () => checkUpdates() }]),
      { label: 'Quit Claude Session Manager', click: opts.onQuit },
    ]).popup({ window: button, callback: () => { menuOpen = false; } });
  });

  function setSize(name) {
    const before = buttonWindow(size());
    const p0 = pos();
    prefs.size = name;
    const win = buttonWindow(size());
    // Grow / shrink around the circle's centre, then keep it on screen.
    const p = clampButton({ x: p0.x + (before - win) / 2, y: p0.y + (before - win) / 2 }, work(), size());
    button.setBounds({ x: p.x, y: p.y, width: win, height: win });
    applyDock();
    savePosition(pos());
    tellButton();
    if (open) openPanel();
  }

  // --- global shortcut -----------------------------------------------------
  function registerShortcut() {
    if (registered) globalShortcut.unregister(registered);
    registered = null;
    shortcutOk = false;
    if (!prefs.shortcut) return;
    try { shortcutOk = globalShortcut.register(prefs.shortcut, toggle); } catch (e) { shortcutOk = false; }
    if (shortcutOk) registered = prefs.shortcut;
  }
  function setShortcut(accel) {
    prefs.shortcut = accel;
    savePrefs();
    registerShortcut();
    tellButton();
  }
  registerShortcut();

  // --- notifications: a session starts waiting for you --------------------
  let watchTimer = null;
  /** @type {Map<string, string>|null} */
  let lastStatus = null;
  function watchLive() {
    clearInterval(watchTimer);
    watchTimer = null;
    lastStatus = null;
    if (!prefs.notify || !Notification.isSupported()) return;
    const tick = () => {
      let map;
      try { map = liveSessionMap(); } catch (e) { return; }
      const now = new Map([...map].map(([id, l]) => [id, l.status]));
      if (lastStatus) {
        for (const [id, st] of now) {
          if (st === 'waiting' && lastStatus.get(id) !== 'waiting') notifyWaiting(id, map.get(id));
        }
      }
      lastStatus = now;
    };
    tick();
    watchTimer = setInterval(tick, 2000);
  }
  async function notifyWaiting(id, l) {
    const s = (await runningSessions()).get(id);
    const key = s && s.task && s.task.key;
    const folder = s && s.cwd ? path.basename(s.cwd) : '';
    const n = new Notification({
      title: key ? `${key} needs your input` : 'A session needs your input',
      body: [s ? s.title : '', folder, l && l.waitingFor ? `waiting for ${l.waitingFor}` : ''].filter(Boolean).join(' · '),
    });
    n.on('click', () => openSession(id, s && s.projectSlug));
    n.show();
  }
  watchLive();

  // --- reminder: tickets of today's plan with no conversation yet ---------
  // Task settings › Today's plan › Remind me at HH:MM. Checked once a minute
  // (the settings only, until it is time), at most one notification a day.
  let remindedOn = null;
  const pad2 = (n) => String(n).padStart(2, '0');
  async function remindTick() {
    if (!Notification.isSupported()) return;
    const d = new Date();
    const today = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    if (remindedOn === today) return;
    const body = await agent('/api/settings').then((r) => (r.ok ? r.body : null)).catch(() => null);
    if (body && body.quiet && body.quiet.on) return;
    const p = body && body.settings && body.settings.plan;
    if (!p || !p.remind || `${pad2(d.getHours())}:${pad2(d.getMinutes())}` < p.remindAt) return;
    remindedOn = today;
    const r = await agent('/api/plan?summary=1').then((x) => (x.ok ? x.body : null)).catch(() => null);
    if (!r || !r.hasList || !r.noSession.length) return;
    const n = r.counts.noSession;
    const shown = r.noSession.slice(0, 4);
    const note = new Notification({
      title: `${n} ticket${n === 1 ? '' : 's'} of today's plan ${n === 1 ? 'has' : 'have'} no conversation`,
      body: `${shown.join(', ')}${n > shown.length ? ` and ${n - shown.length} more` : ''} — click to see the plan`,
    });
    note.on('click', openPlan);
    note.show();
  }
  const remindTimer = setInterval(() => { remindTick().catch(() => {}); }, 60_000);

  // --- GitHub activity: notifications + the blue dot ------------------------
  // The agent checks GitHub when asked (this poll is what keeps it checking
  // while only the button runs). New events of a kind switched on in Task
  // settings → a notification each, or one for all when there are more than
  // 3. The last one told is kept in widget.json: the first run tells nothing
  // from before.
  let ghUnread = 0;
  let quietAt = 0;
  async function ghTick() {
    const r = await agent('/api/activity?summary=1').then((x) => (x.ok ? x.body : null)).catch(() => null);
    if (!r) return;
    const unread = r.configured && !r.quiet ? Number(r.unread) || 0 : 0;
    if (unread !== ghUnread) { ghUnread = unread; tellButton(); }
    if (!r.configured || !r.at || !Number.isInteger(r.seq)) return;
    if (!Number.isInteger(prefs.ghSeq) || prefs.ghSeq > r.seq) {
      // First run, or the agent's store started over: nothing from before.
      prefs.ghSeq = r.seq;
      savePrefs();
      return;
    }
    const fresh = (r.events || []).filter((e) => e.seq > prefs.ghSeq && e.toast && !e.read).sort((a, b) => a.seq - b.seq);
    if (r.seq !== prefs.ghSeq) { prefs.ghSeq = r.seq; savePrefs(); }
    if (fresh.length && Notification.isSupported()) notifyGitHub(fresh);
  }
  function notifyGitHub(list) {
    if (list.length > 3) {
      const n = new Notification({ title: `${list.length} ${list.some((e) => e.jira) ? '' : 'GitHub '}updates`, body: `${ghBreakdown(list)} — click to see them all`, silent: true });
      n.on('click', () => openActivity({ id: null }));
      n.show();
      return;
    }
    for (const e of list) {
      const t = ghToastText(e);
      const n = process.platform === 'win32'
        ? new Notification({ toastXml: ghToastXml(t) })
        : new Notification({ title: t.title, body: [t.body, t.sub].filter(Boolean).join('\n'), silent: true });
      n.on('click', () => openActivity({ id: e.id }));
      n.show();
    }
  }
  async function setGhNotify(kind, on) {
    try {
      const r = await agent('/api/settings/activity', { method: 'POST', body: JSON.stringify({ kind, notify: on }) });
      if (!r.ok) tell("Couldn't change the notifications", r.body.error || `HTTP ${r.status}`);
    } catch (e) { tell("Couldn't change the notifications", e.message); }
  }
  ghTick().catch(() => {});
  const ghTimer = setInterval(() => { ghTick().catch(() => {}); }, 60_000);

  // Where terminals opened from the list or the peek go — in physical pixels,
  // which is what the switch helper works in.
  ipcMain.handle('widget:place-rect', (e) => {
    if (e.sender !== panel.webContents && e.sender !== peek.webContents) return null;
    return placeRectPx();
  });

  // Screens change (resolution, a monitor unplugged): keep the button visible.
  const keepOnScreen = () => {
    const p = clampButton(pos(), work(), size());
    button.setPosition(p.x, p.y);
    applyDock();
    tellButton();
    if (open) openPanel();
  };
  screen.on('display-metrics-changed', keepOnScreen);
  screen.on('display-removed', keepOnScreen);

  function startPosition() {
    if (Number.isFinite(prefs.x) && Number.isFinite(prefs.y)) {
      const area = screen.getDisplayNearestPoint({ x: prefs.x, y: prefs.y }).workArea;
      return clampButton({ x: prefs.x, y: prefs.y }, area, size());
    }
    return defaultButtonPosition(screen.getPrimaryDisplay().workArea, size());
  }

  function savePosition(p) {
    prefs.x = p.x;
    prefs.y = p.y;
    savePrefs();
  }
  function savePrefs() {
    try { fs.writeFileSync(opts.stateFile, JSON.stringify(prefs)); } catch (e) { /* not fatal */ }
  }

  const CHANNELS = ['widget:press', 'widget:release', 'widget:toggle', 'widget:collapse', 'widget:opened', 'widget:menu',
    'widget:hover', 'widget:peek-hover', 'widget:peek-size', 'widget:peek-done'];
  return {
    toggle,
    open: () => { if (!open) openPanel(); else panel.focus(); },
    close: closePanel,
    destroy() {
      endDrag();
      clearInterval(watchTimer);
      clearInterval(updateTimer);
      clearInterval(remindTimer);
      clearInterval(ghTimer);
      if (download) download.ctl.abort();
      clearTimeout(peekTimer);
      if (registered) globalShortcut.unregister(registered);
      for (const ch of CHANNELS) ipcMain.removeAllListeners(ch);
      ipcMain.removeHandler('widget:place-rect');
      screen.removeListener('display-metrics-changed', keepOnScreen);
      screen.removeListener('display-removed', keepOnScreen);
      for (const w of [peek, panel, button]) if (!w.isDestroyed()) w.destroy();
    },
  };
}

/** The peek window: a 330px card + PAD on both sides for its shadow. */
const PEEK_WIDTH = 354;
/** Hover this long before the peek shows (a pass-over doesn't flash it). */
const PEEK_DELAY = 300;
/** Shortcut choices (menu: Shortcut). The first is the default. */
const SHORTCUTS = ['Control+Alt+Space', 'Control+Shift+Space', 'Control+Alt+C', 'Alt+Shift+Space'];
const DEFAULT_PREFS = { size: 'm', fade: false, dock: false, notify: false, closeOnOpen: false, shortcut: SHORTCUTS[0] };

/** `Control+Alt+Space` → `Ctrl+Alt+Space` for labels. @param {string} a */
const accelLabel = (a) => a.replace(/Control/g, 'Ctrl');

/** A menu label: one line, `&` not taken as a mnemonic, not too long. @param {string} s */
function menuText(s) {
  const one = String(s).replace(/\s+/g, ' ').trim();
  return (one.length > 64 ? `${one.slice(0, 63)}…` : one).replace(/&/g, '&&');
}

/**
 * widget.json: position + options. Anything missing or invalid → default.
 * @param {string} file
 */
function loadPrefs(file) {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { /* first run */ }
  const p = { ...DEFAULT_PREFS };
  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) { p.x = saved.x; p.y = saved.y; }
  if (['s', 'm', 'l'].includes(saved.size)) p.size = saved.size;
  for (const k of ['fade', 'dock', 'notify', 'closeOnOpen']) if (typeof saved[k] === 'boolean') p[k] = saved[k];
  if (saved.shortcut === '' || SHORTCUTS.includes(saved.shortcut)) p.shortcut = saved.shortcut;
  if (Number.isInteger(saved.ghSeq) && saved.ghSeq >= 0) p.ghSeq = saved.ghSeq;
  return p;
}
