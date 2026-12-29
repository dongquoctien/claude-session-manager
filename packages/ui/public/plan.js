/**
 * Today's plan — the tickets listed for the day (a file from Task settings,
 * or text pasted here) checked against the conversations: which have none,
 * which are open, which were worked on today (GET /api/plan).
 *
 *  - the Today button in the header (count = tickets not started today);
 *  - the popup: one row per ticket in the list's order, a button that
 *    starts / resumes / switches to it, and a menu (another folder, done in
 *    another conversation, nothing for me today, Jira);
 *  - on top of it, a suggestion: a conversation of today where the user
 *    typed keys of tickets not started today — counted only when asked
 *    (Count all / Choose…), ✕ = not that one again today;
 *  - the "Today's plan" list filter (app.js) and the Tasks layout's plan
 *    grouping (tasks.js render opts.plan);
 *  - Task settings › Today's plan (files, reminder, button).
 *
 * The page never sends a command or a path the agent didn't give it: Start
 * names a ticket of today's list, the agent builds the rest.
 */

import { STATE_ICON, cellTitle } from './deploys.js';

const LIVE_LABELS = { busy: 'Running', waiting: 'Needs input', idle: 'Idle', unknown: 'Open' };
const CHIPS = [
  { id: 'all', label: 'All', dot: '', title: 'Every ticket of the list, in its order' },
  { id: 'notStarted', label: 'Not started today', dot: 'none', title: 'No conversation today: none at all, or only on earlier days' },
  { id: 'live', label: 'Open now', dot: 'live', title: 'A terminal of the ticket is open (working, waiting for you, or idle)' },
  { id: 'today', label: 'Worked today', dot: 'today', title: 'Active today, closed now' },
];

const folderBase = (p) => String(p || '').split(/[\\/]+/).filter(Boolean).pop() || String(p || '');
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const dayMonth = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
/** When a "Done in another conversation" mark was made: "today" or "on 15 Dec". */
const markedWhen = (ms) => (ms && new Date(ms).toDateString() !== new Date().toDateString() ? `on ${dayMonth(ms)}` : 'today');

/**
 * @param {Object} ctx  helpers from app.js (+ `tasks`)
 */
export function createPlan(ctx) {
  const { api, el, icon, toast, tasks } = ctx;
  const $ = (id) => document.getElementById(id); // resolved now, while still in the page
  /** @type {any} last /api/plan answer */
  let data = null;
  let loading = null;
  let chip = 'all';
  let showParked = false;
  /** parent key -> true (shown) / false (folded); default depends on the width */
  const subsShown = new Map();
  let timer = null;
  let doc = null;
  let openMenu = null;
  /** 'plan' | 'auto' (auto.js fills that one). */
  let tab = 'plan';
  const autoUi = () => (ctx.auto ? ctx.auto() : null);

  const $btn = $('plan-btn');
  const $btnN = $('plan-btn-n');
  const $overlay = $('plan-overlay');
  const $modal = $overlay.querySelector('.modal-plan');
  const $pickOverlay = $('plan-pick-overlay');
  const $pick = $pickOverlay.querySelector('.modal-pick');
  const $fpN = $('plan-fp-n');

  // ---------------------------------------------------------------- data

  function load() {
    if (loading) return loading;
    const p = api('/api/plan')
      .then((d) => { data = d; paintButton(); if (!$overlay.hidden && !openMenu) paint(); return d; })
      .catch(() => data)
      .finally(() => { if (loading === p) loading = null; });
    loading = p;
    return p;
  }

  /** A list was read today (file or pasted) and has tickets. */
  const hasList = () => !!(data && data.source && data.items.length);
  const items = () => (data ? data.items : []);
  const top = (it) => it.parent || it.key;

  function paintButton() {
    const a = autoUi();
    const planOn = !!(data && data.showButton && (data.configured || data.source));
    $btn.hidden = !(planOn || (a && a.available()));
    const run = a && a.badge();
    $btn.classList.toggle('auto-on', !!run);
    $btn.classList.toggle('auto-need', !!(run && run.needs));
    $btnN.hidden = !(data && planOn);
    if (data) {
      const c = data.counts;
      $btnN.textContent = String(c.notStarted);
      $btnN.classList.toggle('zero', !c.notStarted);
      $btn.title = !data.source ? "Today's plan: no list for today yet"
        : `Today's plan: ${c.notStarted} of ${c.all} ticket${c.all === 1 ? '' : 's'} not started today${c.noSession ? ` (${c.noSession} with no conversation at all)` : ''}`;
      if ($fpN) $fpN.textContent = data.source ? `${items().length} ticket${items().length === 1 ? '' : 's'}` : 'no list';
    }
    if (run) {
      // Auto is running: the button says how far it is.
      $btnN.hidden = !run.text;
      $btnN.textContent = run.text || '';
      $btnN.classList.remove('zero');
      $btn.title = `Auto is running${run.text ? `: ${run.text.replace('/', ' of ')} done` : ''}${run.needs ? ` · ${run.needs} need${run.needs === 1 ? 's' : ''} you` : ''}\n${data ? $btn.title : ''}`.trim();
    }
  }

  // ------------------------------------------------------------ pieces

  function stateBadge(it, cls = '') {
    if (it.state === 'live') {
      const b = el('span', `live-badge ${it.live || 'unknown'} ${cls}`);
      b.append(el('span', 'live-dot'), el('span', 'live-text', LIVE_LABELS[it.live] || 'Open'));
      b.title = `Open now${it.target ? ` — “${it.target.title}”` : ''}${it.last ? `, last active ${hhmm(it.last)}` : ''}`;
      return b;
    }
    const b = el('span', `pl-state ${it.state} ${cls}`);
    if (it.state === 'today') {
      b.append(icon('check'), el('span', null, `Worked ${hhmm(it.last)}`));
      b.title = it.via && markedWhen(it.viaAt) === 'today' && it.last === it.viaAt
        ? `Marked as done in “${it.via}” today`
        : `A conversation of ${it.key} was active today at ${hhmm(it.last)}; it is closed now`;
    } else if (it.state === 'old') {
      b.append(icon('clock'), el('span', null, `Last ${dayMonth(it.last)}`));
      b.title = `${it.count} conversation${it.count === 1 ? '' : 's'}, the last one active on ${new Date(it.last).toLocaleString()} — nothing today`;
    } else {
      b.append(icon('x'), el('span', null, 'No session'));
      b.title = `csm has no conversation for ${it.key}`;
    }
    return b;
  }

  /** What the main button does for a ticket. */
  function action(it) {
    if (it.state === 'live' && it.target) return 'switch';
    if (it.state !== 'none' && it.target) return 'resume';
    return 'start';
  }

  function keyLink(key) {
    const url = tasks.jiraUrl(key);
    const a = el(url ? 'a' : 'span', 'task-key');
    a.append(el('span', null, key));
    if (url) {
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = `Open ${key} in Jira`;
      a.append(icon('external-link', 'ext'));
    }
    return a;
  }

  function row(it) {
    const sub = !!it.parent;
    const r = el('div', `pl-row s-${it.state}${sub ? ' sub' : ''}${it.parked ? ' parked' : ''}`);
    r.dataset.key = it.key;
    const issue = it.issue || {};
    r.title = [it.key, issue.status, it.pct != null ? `${it.pct}% in the list` : null].filter(Boolean).join(' · ');
    if (!sub) r.append(el('span', 'pl-n', `${it.n}.`));
    const main = el('div', 'pl-main');
    const l1 = el('div', 'pl-l1');
    l1.append(keyLink(it.key));
    if (issue.status) l1.append(tasks.pill(issue));
    if (issue.priority && /^(highest|high)$/i.test(issue.priority)) {
      const p = el('span', 'q-prio', issue.priority);
      p.title = `Priority: ${issue.priority}`;
      l1.append(p);
    }
    if (it.pct != null) {
      const p = el('span', 'pl-pct', `${it.pct}%`);
      p.title = 'Progress in the list';
      l1.append(p);
    }
    const sumText = it.summary || issue.summary || '';
    const sum = el('span', 'pl-sum', sumText);
    sum.title = sumText;
    l1.append(sum);
    const l2 = el('div', 'pl-l2');
    l2.append(stateBadge(it, 'in-l2'));
    if (it.via) {
      const v = el('span', 'via', `in “${it.via}”`);
      v.title = `Marked as done in this conversation ${markedWhen(it.viaAt)}`;
      l2.append(v);
    }
    const cells = tasks.deployCells(it.key);
    if (cells) l2.append(envStrip(cells));
    if (it.today) {
      const t = el('span', 't');
      t.append(el('b', null, 'Today:'), document.createTextNode(` ${it.today}`));
      t.title = it.today;
      l2.append(t);
    }
    main.append(l1, l2);
    r.append(main, stateBadge(it));

    const go = el('span', 'q-go pl-act');
    const kind = action(it);
    const b = el('button', `btn ${kind === 'start' ? 'btn-primary' : 'btn-ghost'}`);
    b.type = 'button';
    if (kind === 'switch') {
      b.append(icon('app-window'), el('span', null, 'Switch'));
      b.title = `Switch to “${it.target.title}”, which is open`;
      b.addEventListener('click', () => openTarget(it, b));
    } else if (kind === 'resume') {
      b.append(icon('history'), el('span', null, 'Resume'));
      b.title = `Resume “${it.target.title}” (${it.target.cwd})`;
      b.addEventListener('click', () => openTarget(it, b));
    } else {
      b.append(icon('play'), el('span', null, 'Start'));
      b.disabled = !it.command;
      b.title = !it.command ? 'Set the task command in Task settings first'
        : data.folder ? `New session in ${data.folder} (where you last started a task), named “${it.key} …”, that runs ${it.command}`
          : `New session that runs ${it.command}: choose its folder`;
      b.addEventListener('click', () => start(it, b));
    }
    const more = el('button', 'more');
    more.type = 'button';
    more.title = 'More: another folder, done in another conversation, nothing for me today, open in Jira';
    more.setAttribute('aria-label', more.title);
    more.append(icon('chevron-down'));
    more.addEventListener('click', (e) => { e.stopPropagation(); toggleMenu(more, it); });
    go.append(b, more);
    r.append(go);
    return r;
  }

  /** DEV / STG / PROD of a ticket, small (Task settings › Deploys). */
  function envStrip(cells) {
    const box = el('span', 'env-line mini');
    for (const c of cells) {
      const x = el('span', `x ${c.state}`);
      x.append(el('b', null, c.env));
      if (STATE_ICON[c.state]) x.append(icon(STATE_ICON[c.state]));
      x.title = cellTitle(c, tasks.masterName());
      box.append(x);
    }
    return box;
  }

  /** "Copy status": one line per ticket of the list, where it is deployed. */
  async function copyStatus() {
    const list = items().filter((it) => !it.parked).map((it) => ({ key: it.key, cells: tasks.deployCells(it.key) }));
    try {
      await navigator.clipboard.writeText(tasks.deployReport(list));
      toast(`Deploy status of ${list.length} ticket${list.length === 1 ? '' : 's'} copied.`, 'ok');
    } catch { toast("Couldn't copy it: the clipboard refused.", 'err'); }
  }

  // ------------------------------------------------------------ actions

  /** New session dialog preset for a ticket (another folder, or none known yet). */
  function preset(it) {
    return {
      taskKey: it.linkable ? it.key : undefined,
      name: `${it.key} ${it.summary || (it.issue && it.issue.summary) || ''}`.trim().slice(0, 80),
      firstCommand: { kind: 'todo' },
      firstCommandText: it.command || '',
    };
  }

  async function start(it, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/plan/start', {
        method: 'POST',
        body: JSON.stringify({ key: it.key, skipPermissions: ctx.skipPerms(), ...(await ctx.placement()) }),
      });
      toast(`${it.key} is starting in ${folderBase(r.cwd)} with ${r.firstCommand}${r.placing ? ` — ${ctx.placedWhere()}` : ''}.`, 'ok');
      ctx.doneOpening();
      setTimeout(refreshSoon, 4000);
    } catch (err) {
      if (/No folder to start it in yet/.test(err.message)) { close(); ctx.openNewDialog(preset(it)); }
      else toast(`Couldn't start ${it.key}: ${err.message}`, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function openTarget(it, btn) {
    const t = it.target;
    if (!t) return;
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/open', {
        method: 'POST',
        body: JSON.stringify({ id: t.id, slug: t.slug, fork: false, skipPermissions: ctx.skipPerms(), ...(await ctx.placement()) }),
      });
      const name = `“${r.title || t.title}”`;
      if (r.action === 'focused') toast(`Switched to ${name}`, 'ok');
      else if (r.action === 'flashed') toast(`${name} is open. Windows kept the focus here, so its taskbar button is flashing.`, 'warn');
      else if (r.action === 'running') toast(`${name} is open, but its window couldn't be brought up.`, 'warn');
      else toast(`Resuming ${name}${r.placing ? ` — ${ctx.placedWhere()}` : ''}`, 'ok');
      if (r.action === 'focused' || r.action === 'launched') ctx.doneOpening();
    } catch (err) {
      toast(`Couldn't open it: ${err.message}`, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function park(it, on) {
    try {
      await api('/api/plan/park', { method: 'POST', body: JSON.stringify({ key: it.key, on }) });
      toast(on ? `${it.key}: nothing for you today — it doesn't count until tomorrow` : `${it.key} counts again today`, 'ok');
      await refreshNow();
    } catch (err) {
      toast(`Couldn't change it: ${err.message}`, 'err');
    }
  }

  /**
   * "Done in another conversation" for these tickets (s null = undo).
   * @param {string[]} keys
   * @param {{ id: string, slug?: string, projectSlug?: string, title: string }|null} s
   */
  async function doneIn(keys, s) {
    try {
      await api('/api/plan/done-in', { method: 'POST', body: JSON.stringify(s ? { keys, id: s.id, slug: s.slug || s.projectSlug } : { keys, id: null }) });
      const what = keys.length === 1 ? `${keys[0]} counts` : `${keys.length} tickets count`;
      toast(s ? `${what} as worked today, in “${ctx.shortTitle ? ctx.shortTitle(s.title) : s.title}”` : `${keys.join(', ')}: undone`, 'ok');
      await refreshNow();
      return true;
    } catch (err) {
      toast(`Couldn't change it: ${err.message}`, 'err');
      return false;
    }
  }

  /** ✕ on the suggestion: not that conversation again today. */
  async function dismiss(s) {
    try {
      await api('/api/plan/dismiss', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.slug }) });
      await refreshNow();
    } catch (err) {
      toast(`Couldn't change it: ${err.message}`, 'err');
    }
  }

  /** "Never suggest this conversation" (a daily report one), with Undo. */
  async function never(s) {
    try {
      await api('/api/plan/never', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.slug, on: true }) });
      await refreshNow();
      toast(`“${ctx.shortTitle(s.title, 50)}” won't be suggested again`, 'ok', {
        label: 'Undo',
        fn: async () => {
          try {
            await api('/api/plan/never', { method: 'POST', body: JSON.stringify({ id: s.id, on: false }) });
            await refreshNow();
          } catch (err) {
            toast(`Couldn't change it: ${err.message}`, 'err');
          }
        },
      });
    } catch (err) {
      toast(`Couldn't change it: ${err.message}`, 'err');
    }
  }

  /** "you typed ABC-1 3× in its prompts, last on 10 Dec" */
  function typedWhen(at) {
    if (!at) return '';
    return new Date(at).toDateString() === new Date().toDateString() ? `today at ${hhmm(at)}` : `on ${dayMonth(at)}`;
  }

  /** "ABC-1, ABC-2 + 7 sub-tickets, XY-3": a parent with its listed sub-tickets as one. */
  function keysText(keys) {
    const set = new Set(keys);
    const byKey = new Map(items().map((i) => [i.key, i]));
    const out = [];
    for (const k of keys) {
      const it = byKey.get(k);
      if (it && it.parent && set.has(it.parent)) continue;
      const subs = keys.filter((x) => (byKey.get(x) || {}).parent === k);
      out.push(subs.length ? `${k} + ${subs.length} sub-ticket${subs.length === 1 ? '' : 's'}` : k);
    }
    return out.join(', ');
  }

  /** The suggestion on top of the popup (the first one not closed today, 2+ tickets). */
  function suggestBox() {
    const s = (data.suggestions || []).find((x) => !x.dismissed && x.keys.length >= 2);
    if (!s) return null;
    const n = s.keys.length;
    const box = el('div', 'pl-sugg');
    box.append(icon('link'));
    const g = el('div', 'grow');
    g.append(el('b', null, `${n} tickets`), document.createTextNode(' not started today were typed in '),
      el('b', null, `“${s.title}”`), document.createTextNode(s.live ? ' (open now)' : ` (active today ${hhmm(s.mtime)})`));
    const top = s.keys.map((k) => [k, s.typed[k]]).filter(([, v]) => v && v.n > 1).sort((a, b) => b[1].n - a[1].n);
    const last = Math.max(...s.keys.map((k) => (s.typed[k] && s.typed[k].at) || 0));
    const counts = top.length ? ` (${top.slice(0, 2).map(([k, v]) => `${k} ${v.n}×`).join(', ')}${top.length > 2 ? '…' : ''})` : '';
    g.append(el('span', 'ev', `${keysText(s.keys)} · typed in your prompts${counts}, last ${typedWhen(last)}`));
    const acts = el('div', 'acts');
    const all = el('button', 'btn btn-primary');
    all.type = 'button';
    all.title = `Count all ${n} as worked today in this conversation (until midnight; undo from each ticket's ▾)`;
    all.append(icon('check'), document.createTextNode(`Count all ${n}`));
    all.addEventListener('click', async () => { all.disabled = true; if (!(await doneIn(s.keys, s))) all.disabled = false; });
    const choose = el('button', 'btn btn-ghost', 'Choose…');
    choose.type = 'button';
    choose.title = 'Choose which ones';
    choose.addEventListener('click', () => openPicker(null, s));
    acts.append(all, choose);
    g.append(acts);
    // ✕: hide it today, or never suggest this conversation (a daily report
    // one names the day's keys every morning).
    const xw = el('span', 'xw');
    const x = el('button', 'icon-btn x');
    x.type = 'button';
    x.title = 'Not this conversation…';
    x.setAttribute('aria-label', x.title);
    x.setAttribute('aria-haspopup', 'menu');
    x.append(icon('x'));
    x.addEventListener('click', (e) => { e.stopPropagation(); hideMenu(x, s); });
    xw.append(x);
    box.append(g, xw);
    box.title = s.cwd || '';
    return box;
  }

  function closeMenu() {
    if (!openMenu) return;
    openMenu.menu.remove();
    openMenu.doc.removeEventListener('click', openMenu.onDoc, true);
    openMenu.doc.removeEventListener('keydown', openMenu.onKey, true);
    openMenu.doc.removeEventListener('scroll', openMenu.onMove, true);
    if (openMenu.doc.defaultView) openMenu.doc.defaultView.removeEventListener('resize', openMenu.onMove);
    openMenu = null;
  }

  /**
   * Show a ▾ menu of the popup. It hangs on the overlay, not on its row: the
   * list scrolls and the popup clips, so with one ticket in the list (a
   * ~50px box) the menu was cut off and could only be scrolled into view a
   * few pixels at a time. Below its button, else above it, and never past
   * the overlay's edges; scrolling the list closes it (it would stay behind).
   * @param {HTMLElement} menu @param {HTMLElement} anchor  its ▾ button
   */
  function showMenu(menu, anchor) {
    const d = anchor.ownerDocument;
    menu.classList.add('pl-float');
    $overlay.append(menu);
    const PAD = 8;
    const GAP = 6;
    const box = $overlay.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    menu.style.maxWidth = `${box.width - 2 * PAD}px`;
    const below = box.bottom - PAD - (a.bottom + GAP);
    const above = a.top - GAP - (box.top + PAD);
    const up = menu.offsetHeight > below && above > below;
    menu.style.maxHeight = `${Math.max(80, up ? above : below)}px`;
    const h = menu.offsetHeight;
    menu.style.top = `${(up ? a.top - GAP - h : a.bottom + GAP) - box.top}px`;
    menu.style.left = `${Math.max(PAD, Math.min(a.right - box.left, box.width - PAD) - menu.offsetWidth)}px`;
    const onDoc = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); anchor.focus(); } };
    const onMove = (e) => { if (!menu.contains(e.target)) closeMenu(); };
    d.addEventListener('click', onDoc, true);
    d.addEventListener('keydown', onKey, true);
    d.addEventListener('scroll', onMove, true);
    d.defaultView.addEventListener('resize', onMove);
    openMenu = { menu, anchor, doc: d, onDoc, onKey, onMove };
  }

  /** The suggestion's ✕: until tomorrow, or never for this conversation. */
  function hideMenu(anchor, s) {
    const same = openMenu && openMenu.anchor === anchor;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu q-menu');
    menu.setAttribute('role', 'menu');
    const item = (iconName, label, fn, note) => {
      const li = el('li', 'dropdown-option');
      li.setAttribute('role', 'menuitem');
      li.append(icon(iconName), el('span', null, label));
      if (note) li.append(el('small', null, note));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
      return li;
    };
    item('clock', 'Hide until tomorrow', () => dismiss(s)).title = 'Suggest it again tomorrow if it still names tickets not started';
    item('ban', 'Never suggest this conversation', () => never(s)).title = 'For a conversation that names the day\'s tickets without working on them, e.g. where you write a daily report. Task settings › Today\'s plan lists them.';
    showMenu(menu, anchor);
  }

  function toggleMenu(anchor, it) {
    const same = openMenu && openMenu.anchor === anchor;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu q-menu');
    menu.setAttribute('role', 'menu');
    const item = (iconName, label, fn, note) => {
      const li = el('li', 'dropdown-option');
      li.setAttribute('role', 'menuitem');
      li.append(icon(iconName), el('span', null, label));
      if (note) li.append(el('small', null, note));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
    };
    if (it.command) {
      if (data.folder) item('play', `Start in ${folderBase(data.folder)}`, () => start(it), data.folder);
      item('folder-open', 'Start in another folder…', () => { close(); ctx.openNewDialog(preset(it)); });
    }
    if (it.via) item('unlink', `Not done in “${it.via}”`, () => doneIn([it.key], null));
    else item('link', 'Done in another conversation…', () => openPicker(it));
    if (it.parked) item('history', 'Count it again today', () => park(it, false));
    else item('hourglass', 'Nothing for me today', () => park(it, true), 'waiting on others');
    const url = tasks.jiraUrl(it.key);
    if (url) {
      menu.append(el('li', 'sep'));
      item('external-link', `Open ${it.key} in Jira`, () => window.open(url, '_blank', 'noopener'));
    }
    showMenu(menu, anchor);
  }

  // ------------------------------------------- "Done in another conversation"

  // Pick the conversation (the ones where the ticket's key was typed first),
  // then tick the tickets done there: the ticket, its sub-tickets of the list
  // (ticked, as one line), other tickets not started today typed there
  // (unticked). Opened from the suggestion's Choose…: that conversation, its
  // tickets all ticked.
  /** @type {null|{ it: any, sugg: any, sel: any, checked: Set<string>, subsOpen: boolean, others: any[]|null, error: string|null }} */
  let pick = null;
  let pickDoc = null;
  function onPickKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePicker(); } }
  function closePicker() {
    $pickOverlay.hidden = true;
    if (pickDoc) pickDoc.removeEventListener('keydown', onPickKey, true);
    pickDoc = null;
    pick = null;
  }
  /** Tickets of the list not started today (and not parked). */
  const openKeys = () => new Set(items().filter((i) => !i.parked && (i.state === 'none' || i.state === 'old')).map((i) => i.key));
  /** Sub-tickets of `it` in the list that are not started today. */
  function openSubs(it) {
    const open = openKeys();
    return items().filter((i) => i.parent === it.key && open.has(i.key)).map((i) => i.key);
  }
  /** Conversations where the user typed `key`, most often first. */
  function typedFor(key) {
    return (data.suggestions || []).filter((s) => s.typed[key]).sort((x, y) => y.typed[key].n - x.typed[key].n || y.mtime - x.mtime);
  }
  /** The suggestion of a conversation (its typed keys), if any. */
  const suggOf = (id) => (data.suggestions || []).find((s) => s.id === id) || null;

  function select(s) {
    pick.sel = s;
    pick.checked = new Set();
    if (pick.it) {
      pick.checked.add(pick.it.key);
      for (const k of openSubs(pick.it)) pick.checked.add(k);
    } else if (pick.sugg) {
      for (const k of pick.sugg.keys) pick.checked.add(k);
    }
    paintPicker();
  }

  async function openPicker(it, sugg = null) {
    pick = { it, sugg, sel: null, checked: new Set(), subsOpen: false, others: it ? null : [], error: null };
    $pickOverlay.hidden = false;
    pickDoc = $pickOverlay.ownerDocument;
    pickDoc.addEventListener('keydown', onPickKey, true);
    const typed = it ? typedFor(it.key) : [];
    if (sugg) select(sugg);
    else if (typed.length) select(typed[0]);
    else paintPicker();
    const first = $pick.querySelector('.pick-item.on, .pick-item');
    if (first) first.focus();
    if (!it) return;
    const mine = pick;
    try {
      const sessions = (await api('/api/sessions?recent=2')).sessions || [];
      if (pick !== mine) return;
      const today = new Date().toDateString();
      const skip = new Set([...(it.sessions || []), ...typed.map((s) => s.id)]);
      pick.others = sessions
        .filter((s) => new Date(s.mtime).toDateString() === today || s.live)
        .filter((s) => !skip.has(s.id))
        .sort((x, y) => y.mtime - x.mtime)
        .slice(0, 40)
        .map((s) => ({ id: s.id, slug: s.projectSlug, title: s.title, cwd: s.cwd || s.projectLabel, branch: s.branch, task: s.task && s.task.key, mtime: s.mtime, live: !!s.live }));
    } catch (err) {
      if (pick !== mine) return;
      pick.error = err.message;
    }
    paintPicker();
  }

  function pickItem(s, why) {
    const b = el('button', `pick-item${pick.sel && pick.sel.id === s.id ? ' on' : ''}`);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(!!(pick.sel && pick.sel.id === s.id)));
    b.append(el('span', 't', s.title));
    b.append(el('span', 'm', [s.live ? 'open now' : hhmm(s.mtime), folderBase(s.cwd), s.branch, s.task].filter(Boolean).join(' · ')));
    if (why) b.append(el('span', 'why', why));
    b.title = `${s.title}\n${s.cwd || ''}`;
    b.addEventListener('click', () => select(s));
    return b;
  }

  function keyBox(key, on, onChange, cls = '') {
    const it = items().find((i) => i.key === key);
    const l = el('label', cls || null);
    const c = el('input');
    c.type = 'checkbox';
    c.checked = on;
    c.addEventListener('change', () => onChange(c.checked));
    l.append(c, el('span', 'k', key), el('span', 's', (it && ((it.issue && it.issue.summary) || it.summary)) || ''));
    return l;
  }

  function paintPicker() {
    if (!pick) return;
    const { it, sugg, sel } = pick;
    $pick.replaceChildren();
    const head = el('div', 'modal-head');
    head.append(icon('link', 'modal-icon modal-icon-accent'), el('h2', null, it ? `${it.key} was done in…` : `Done in “${sugg.title}”`));
    $pick.append(head, el('p', 'hint pick-hint', it
      ? "Pick the conversation that did today's work; the tickets you tick count as worked today (until midnight)."
      : 'The tickets you tick count as worked today in this conversation (until midnight).'));

    const body = el('div', 'pick-body');
    if (it) {
      const typed = typedFor(it.key);
      if (typed.length) {
        body.append(el('div', 'pick-sec', `Typed ${it.key}`));
        const list = el('div', 'pick-list fit');
        for (const s of typed) {
          const v = s.typed[it.key];
          list.append(pickItem(s, `you typed ${it.key}${v.n > 1 ? ` ${v.n}×` : ''} in its prompts, last ${typedWhen(v.at)}`));
        }
        body.append(list);
      }
      body.append(el('div', 'pick-sec', typed.length ? 'Other conversations active today' : 'Conversations active today'));
      const list = el('div', `pick-list${typed.length ? ' short' : ''}`);
      if (pick.error) list.append(el('div', 'hint err', pick.error));
      else if (!pick.others) list.append(el('div', 'hint', 'Loading…'));
      else if (!pick.others.length) list.append(el('div', 'hint', typed.length ? 'No other conversation was active today.' : 'No other conversation was active today.'));
      else for (const s of pick.others) list.append(pickItem(s, ''));
      body.append(list);
    } else {
      const list = el('div', 'pick-list fit');
      list.append(pickItem(sugg, ''));
      body.append(list);
    }

    if (sel) {
      const open = openKeys();
      const set = (k, on) => { if (on) pick.checked.add(k); else pick.checked.delete(k); paintPicker(); };
      body.append(el('div', 'pick-sec', 'Tickets done there'));
      const box = el('div', 'pick-keys');
      const typedThere = (suggOf(sel.id) || { keys: [] }).keys.filter((k) => open.has(k));
      let rest;
      if (it) {
        box.append(keyBox(it.key, pick.checked.has(it.key), (on) => set(it.key, on)));
        const subs = openSubs(it);
        if (subs.length && !pick.subsOpen) {
          const l = el('label', 'sub');
          const c = el('input');
          c.type = 'checkbox';
          c.checked = subs.every((k) => pick.checked.has(k));
          c.indeterminate = !c.checked && subs.some((k) => pick.checked.has(k));
          c.addEventListener('change', () => { for (const k of subs) set(k, c.checked); });
          const s = el('span', 's');
          s.append(document.createTextNode('its '), el('b', null, `${subs.length} sub-ticket${subs.length === 1 ? '' : 's'}`), document.createTextNode(` in the plan: ${subs.join(', ')}`));
          const show = el('button', 'lnk', 'Show');
          show.type = 'button';
          show.addEventListener('click', (e) => { e.preventDefault(); pick.subsOpen = true; paintPicker(); });
          l.append(c, s, show);
          box.append(l);
        } else {
          for (const k of subs) box.append(keyBox(k, pick.checked.has(k), (on) => set(k, on), 'sub'));
        }
        rest = typedThere.filter((k) => k !== it.key && !subs.includes(k));
        if (rest.length) {
          const l = el('div', 'pick-also');
          const allOn = rest.every((k) => pick.checked.has(k));
          const tick = el('button', 'lnk', allOn ? 'Untick all' : 'Tick all');
          tick.type = 'button';
          tick.addEventListener('click', () => { for (const k of rest) set(k, !allOn); });
          l.append(el('span', 'grow', 'also typed in this conversation, not started today:'), tick);
          box.append(l);
        }
      } else {
        rest = sugg.keys.filter((k) => open.has(k));
        const allOn = rest.every((k) => pick.checked.has(k));
        const l = el('div', 'pick-also');
        const tick = el('button', 'lnk', allOn ? 'Untick all' : 'Tick all');
        tick.type = 'button';
        tick.addEventListener('click', () => { for (const k of rest) set(k, !allOn); });
        l.append(el('span', 'grow', 'typed in its prompts, not started today:'), tick);
        box.append(l);
      }
      for (const k of rest) box.append(keyBox(k, pick.checked.has(k), (on) => set(k, on)));
      body.append(box);
    }
    $pick.append(body);

    const actions = el('div', 'modal-actions');
    const cancel = el('button', 'btn btn-ghost', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', closePicker);
    const n = pick.checked.size;
    const ok = el('button', 'btn btn-primary');
    ok.type = 'button';
    ok.disabled = !sel || !n;
    ok.append(icon('check'), document.createTextNode(`Count ${n || ''} ticket${n === 1 ? '' : 's'}`.replace('  ', ' ')));
    ok.addEventListener('click', async () => {
      const order = items().map((i) => i.key).filter((k) => pick.checked.has(k));
      const s = pick.sel;
      ok.disabled = true;
      if (await doneIn(order, s)) closePicker();
      else ok.disabled = false;
    });
    actions.append(cancel, ok);
    $pick.append(actions);
  }
  $pickOverlay.addEventListener('click', (e) => { if (e.target === $pickOverlay) closePicker(); });

  // ------------------------------------------------------------- popup

  function matchesChip(it) {
    if (chip === 'notStarted') return it.state === 'none' || it.state === 'old';
    if (chip === 'live') return it.state === 'live';
    if (chip === 'today') return it.state === 'today';
    return true;
  }

  function pasteBox(note) {
    const box = el('div', 'pl-paste');
    const ta = el('textarea', 'field-input');
    ta.placeholder = '1. ABC-123 What you will do: 40%. Today: …\n- ABC-124 a sub-ticket …';
    ta.spellcheck = false;
    if (data.source && data.source.kind === 'paste') ta.value = '';
    const r = el('div', 'row');
    r.append(el('span', 'grow', note));
    if (data.source && data.source.kind === 'paste') {
      const clear = el('button', 'btn btn-ghost', 'Forget the pasted list');
      clear.type = 'button';
      clear.addEventListener('click', () => savePaste(''));
      r.append(clear);
    }
    const save = el('button', 'btn btn-primary');
    save.type = 'button';
    save.append(icon('check'), el('span', null, 'Use this list'));
    save.addEventListener('click', () => savePaste(ta.value));
    r.append(save);
    box.append(ta, r);
    return box;
  }

  async function savePaste(text) {
    try {
      const r = await api('/api/plan/paste', { method: 'POST', body: JSON.stringify({ text }) });
      toast(text ? `${r.count} ticket${r.count === 1 ? '' : 's'} read from the pasted list` : 'The pasted list is forgotten', r.count || !text ? 'ok' : 'warn');
      await refreshNow();
    } catch (err) {
      toast(`Couldn't use it: ${err.message}`, 'err');
    }
  }

  function head() {
    const h = el('div', 'pl-head');
    h.append(icon('calendar-check', 'modal-icon'), el('h2', null, "Today's plan"));
    const a = autoUi();
    const both = !!(a && a.available());
    if (both) {
      const tabs = el('span', 'pl-tabs');
      tabs.setAttribute('role', 'tablist');
      for (const [id, label] of [['plan', 'Plan'], ['auto', 'Auto']]) {
        const b = el('button', id === tab ? 'on' : '');
        b.type = 'button';
        b.setAttribute('role', 'tab');
        b.setAttribute('aria-selected', String(id === tab));
        if (id === 'auto') b.append(icon('bot'));
        b.append(el('span', null, label));
        b.addEventListener('click', () => { tab = id; paint(); });
        tabs.append(b);
      }
      h.append(tabs);
    }
    if (tab === 'auto' && both) {
      const hist = el('button', 'btn btn-link btn-sm');
      hist.type = 'button';
      hist.append(icon('history'), el('span', null, 'History'));
      hist.addEventListener('click', () => a.openHistory());
      const x = el('button', 'icon-btn');
      x.type = 'button';
      x.title = 'Close (Esc)';
      x.setAttribute('aria-label', x.title);
      x.append(icon('x'));
      x.addEventListener('click', close);
      h.append(el('span', 'grow'), hist, x);
      return h;
    }
    h.classList.toggle('with-tabs', both);
    if (data) {
      const [y, m, d] = data.date.split('-').map(Number);
      h.append(el('span', 'pl-date', new Date(y, m - 1, d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })));
    }
    h.append(el('span', 'grow'));
    const src = data && data.source;
    if (src) {
      const s = el('span', 'pl-src');
      s.append(icon(src.kind === 'paste' ? 'file' : 'folder'), el('span', 'p', `${src.name} · ${hhmm(src.at)}`));
      s.title = src.kind === 'paste' ? `Pasted at ${hhmm(src.at)} (kept until midnight)` : `${src.path}, saved ${new Date(src.at).toLocaleString()}`;
      h.append(s);
      if (src.kind === 'file' && src.index > 0) {
        const tag = el('span', 'pl-draft', src.folder || `file ${src.index + 1}`);
        const first = data.files[0] && data.files[0].path;
        tag.title = `Read from file ${src.index + 1} of the list: ${first ? `${first} isn't there yet` : 'the first one is not there'}`;
        h.append(tag);
      } else if (src.kind === 'paste') {
        const tag = el('span', 'pl-draft', 'pasted');
        tag.title = 'No file for today: the list was pasted here';
        h.append(tag);
      }
    }
    const btn = (iconName, title, fn) => {
      const b = el('button', 'icon-btn');
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', title);
      b.append(icon(iconName));
      b.addEventListener('click', fn);
      return b;
    };
    if (data && data.source && tasks.deploysOn()) {
      const c = el('button', 'btn btn-ghost pl-copy');
      c.type = 'button';
      c.append(icon('copy'), el('span', null, 'Copy status'));
      c.setAttribute('aria-label', 'Copy status');
      c.title = 'Copy where each ticket of the list is deployed (DEV / STG / PROD), one line each, for a report';
      c.addEventListener('click', copyStatus);
      h.append(c);
    }
    h.append(
      btn('refresh', 'Read the list again and check now (also every minute while this is open)', () => refreshNow(true)),
      btn('settings', "Task settings › Today's plan", () => { close(); tasks.openSettings('today'); }),
      btn('x', 'Close (Esc)', close),
    );
    return h;
  }

  function paint() {
    closeMenu();
    if (tab === 'auto' && autoUi() && autoUi().available()) { paintAuto(); return; }
    $modal.replaceChildren(head());
    if (!data) {
      $modal.append(el('div', 'pl-empty', 'Reading…'));
      return;
    }
    if (!data.source) {
      const box = el('div', 'pl-empty');
      const files = data.files.filter((f) => f.path);
      box.append(el('p', null, files.length
        ? `No list for today yet: ${files.map((f) => f.path).join(' and ')} ${files.length === 1 ? "isn't" : "aren't"} there.`
        : "Set the file the day's list is read from in Task settings › Today's plan — or paste today's list here."));
      box.append(pasteBox('Kept until midnight. A line that starts with a task key is a ticket.'));
      $modal.append(box);
      return;
    }
    const c = data.counts;
    const bar = el('div', 'pl-bar');
    for (const x of CHIPS) {
      const b = el('button', 'chip');
      b.type = 'button';
      b.setAttribute('aria-pressed', String(chip === x.id));
      b.title = x.title;
      if (x.dot) b.append(el('span', `pl-dot ${x.dot}`));
      b.append(document.createTextNode(`${x.label} `), el('span', 'chip-count', String(c[x.id === 'all' ? 'all' : x.id])));
      b.addEventListener('click', () => { chip = x.id; paint(); });
      bar.append(b);
    }
    bar.append(el('span', 'grow'), el('span', 'pl-order', 'in the order of the list'));
    $modal.append(bar);

    const list = el('div', 'pl-list');
    const all = items();
    if (!all.length) {
      const box = el('div', 'pl-empty');
      box.append(el('p', null, `No ticket in ${data.source.name}: no line starts with one of your task keys.`));
      if (data.source.kind === 'paste') box.append(pasteBox('Paste it again.'));
      list.append(box);
    }
    if (chip === 'all' || chip === 'notStarted') {
      const sugg = suggestBox();
      if (sugg) list.append(sugg);
    }
    const narrow = $modal.clientWidth > 0 && $modal.clientWidth < 640;
    const active = all.filter((it) => !it.parked);
    const subsOf = new Map();
    for (const it of active) if (it.parent) subsOf.set(it.parent, [...(subsOf.get(it.parent) || []), it]);
    let shown = 0;
    for (const it of active) {
      if (it.parent) continue;
      const subs = subsOf.get(it.key) || [];
      const subsHit = subs.filter(matchesChip);
      if (!matchesChip(it) && !subsHit.length) continue;
      list.append(row(it));
      shown++;
      if (!subs.length) continue;
      const fold = subsShown.has(it.key) ? !subsShown.get(it.key) : (narrow && subsHit.length > 3);
      if (fold) {
        const none = subsHit.filter((s) => s.state === 'none').length;
        const line = el('div', `pl-fold sub-fold${none ? '' : ' ok'}`);
        line.append(icon('corner-left-up'), el('span', 'grow',
          `${subsHit.length} sub-ticket${subsHit.length === 1 ? '' : 's'} of ${it.key} · ${none === subsHit.length ? `none has a session` : none ? `${none} with no session` : 'all have a session'}`));
        const b = el('button', 'lnk', 'Show');
        b.type = 'button';
        b.addEventListener('click', () => { subsShown.set(it.key, true); paint(); });
        line.append(b);
        list.append(line);
      } else {
        for (const s of subsHit) list.append(row(s));
        if (subsHit.length > 3) {
          const line = el('div', 'pl-fold sub-fold ok');
          const b = el('button', 'lnk', `Fold the ${subsHit.length} sub-tickets of ${it.key}`);
          b.type = 'button';
          b.addEventListener('click', () => { subsShown.set(it.key, false); paint(); });
          line.append(icon('corner-left-up'), el('span', 'grow'), b);
          list.append(line);
        }
      }
    }
    if (all.length && !shown) list.append(el('div', 'pl-empty', 'Nothing here.'));
    const parked = all.filter((it) => it.parked);
    if (parked.length) {
      const line = el('div', 'pl-fold');
      const g = el('span', 'grow');
      g.append(el('span', null, `Nothing for me today (${parked.length}): `));
      parked.forEach((p, i) => {
        if (i) g.append(document.createTextNode(', '));
        g.append(el('b', null, p.key));
        if (p.today) g.append(document.createTextNode(` — ${p.today.split(/[;.]/)[0]}`));
      });
      const b = el('button', 'lnk', showParked ? 'Hide' : 'Show');
      b.type = 'button';
      b.addEventListener('click', () => { showParked = !showParked; paint(); });
      line.append(icon('hourglass'), g, b);
      list.append(line);
      if (showParked) for (const p of parked) list.append(row(p));
    }
    $modal.append(list);

    const foot = el('div', 'pl-foot');
    const g = el('span', 'grow');
    const parts = [];
    for (const a of data.after) if (a.keys.length) parts.push(`the ${a.heading} part (${a.keys.join(', ')})`);
    if (data.mentions.length) parts.push(`keys inside a line (${data.mentions.slice(0, 3).join(', ')}${data.mentions.length > 3 ? '…' : ''})`);
    g.textContent = parts.length ? `Not counted: ${parts.join(' and ')}` : 'Every ticket of the list is counted';
    if (data.jira && data.jira.error) g.textContent += ` · Jira: ${data.jira.error}`;
    foot.append(icon('layers'), g, el('span', null, `checked ${hhmm(data.checkedAt)}`));
    $modal.append(foot);
  }

  /** The Auto tab: painted again every few seconds, so what is typed, focused and scrolled to stays. */
  function paintAuto() {
    const list = $modal.querySelector('.au-tab');
    const inp = $modal.querySelector('.au-form input');
    const kept = { top: list ? list.scrollTop : 0, text: inp ? inp.value : '', focus: !!inp && inp.ownerDocument.activeElement === inp };
    $modal.replaceChildren(head(), ...autoUi().tabBody());
    const list2 = $modal.querySelector('.au-tab');
    if (list2) list2.scrollTop = kept.top;
    const now = $modal.querySelector('.au-form input');
    if (now && kept.text) now.value = kept.text;
    if (now && kept.focus) now.focus({ preventScroll: true });
  }

  /** Auto changed (auto.js polls it): the button, and its tab when shown. */
  function autoChanged() {
    paintButton();
    if (!$overlay.hidden && tab === 'auto' && !$modal.querySelector('.au-tab .dragging')) paint();
  }

  function openAuto() {
    tab = 'auto';
    if ($overlay.hidden) open(); else paint();
  }

  function onKey(e) {
    const a = autoUi();
    if (a && a.dialogOpen()) return; // its log is on top
    if (e.key === 'Escape' && $pickOverlay.hidden && !openMenu) { e.preventDefault(); e.stopPropagation(); close(); }
  }

  async function open() {
    if (!$overlay.hidden) return;
    $overlay.hidden = false;
    doc = $overlay.ownerDocument;
    doc.addEventListener('keydown', onKey, true);
    paint();
    await load();
    if (!openMenu) paint(); // a menu opened meanwhile stays
    clearInterval(timer);
    timer = setInterval(() => { if (!$overlay.hidden) load(); }, 60_000);
  }

  function close() {
    closeMenu();
    if ($overlay.hidden) return;
    $overlay.hidden = true;
    if (autoUi()) autoUi().resetPick();
    clearInterval(timer);
    timer = null;
    if (doc) doc.removeEventListener('keydown', onKey, true);
    doc = null;
  }

  async function refreshNow() {
    loading = null;
    await load();
    ctx.planChanged();
  }
  function refreshSoon() { refreshNow().catch(() => {}); }

  $btn.addEventListener('click', () => {
    if (!$overlay.hidden) { close(); return; }
    // Auto running, or no list set up: its tab. Else the plan.
    const a = autoUi();
    tab = a && a.available() && (a.badge() || !(data && (data.configured || data.source))) ? 'auto' : 'plan';
    open();
  });
  $overlay.addEventListener('click', (e) => { if (e.target === $overlay) close(); });

  // ------------------------------------------------- list filter helpers

  /** Does a conversation count for a ticket of today's plan? */
  const matches = (s) => !!(data && data.bySession && data.bySession[s.id]);
  /** The plan's top-level ticket a conversation shows under. */
  const groupOf = (s) => (data && data.bySession && data.bySession[s.id]) || null;
  const order = (key) => {
    const it = items().find((x) => x.key === key);
    return it ? it.n : 999;
  };

  /** The strip on top of the filtered list: tickets with no conversation at all. */
  function strip() {
    if (!data || !data.source) {
      const s = el('div', 'pl-strip');
      s.append(el('span', 'pl-dot none'), el('span', 'grow', "No list for today yet."));
      const b = el('button', 'btn btn-ghost');
      b.type = 'button';
      b.append(icon('calendar-check'), el('span', null, 'Open the plan'));
      b.addEventListener('click', open);
      s.append(b);
      return s;
    }
    const none = items().filter((i) => !i.parked && i.state === 'none');
    const s = el('div', `pl-strip${none.length ? '' : ' ok'}`);
    s.append(el('span', `pl-dot ${none.length ? 'none' : 'live'}`));
    const g = el('span', 'grow');
    if (none.length) {
      // "ABC-1 and its 7 sub-tickets" reads better than eight keys.
      const parts = [];
      for (const it of none) {
        if (it.parent && none.some((p) => p.key === it.parent)) continue;
        const subs = none.filter((x) => x.parent === it.key).length;
        parts.push(subs ? `${it.key} and its ${subs} sub-ticket${subs === 1 ? '' : 's'}` : it.key);
      }
      g.append(el('b', null, `${none.length} of ${items().length}`), document.createTextNode(` tickets in today's plan have no conversation: ${parts.join(', ')}`));
    } else {
      g.textContent = "Every ticket of today's plan has a conversation.";
    }
    const b = el('button', 'btn btn-ghost');
    b.type = 'button';
    b.append(icon('calendar-check'), el('span', null, 'Open the plan'));
    b.addEventListener('click', open);
    s.append(g, b);
    return s;
  }

  // ---------------------------------------------- Task settings section

  const $setFiles = $('set-plan-files');
  const $setPreview = $('set-plan-preview');
  let checkTimer = null;
  let checkSeq = 0;

  function fileRow(value = '') {
    const r = el('div', 'pf-item');
    r.append(el('span', 'n', String($setFiles.children.length + 1)));
    const inp = el('input', 'field-input mono');
    inp.type = 'text';
    inp.spellcheck = false;
    inp.value = value;
    inp.placeholder = '~\\notes\\{date}-plan.md';
    inp.addEventListener('input', scheduleCheck);
    const st = el('span', 'no', '');
    const x = el('button', 'icon-btn x');
    x.type = 'button';
    x.title = 'Remove this file';
    x.setAttribute('aria-label', x.title);
    x.append(icon('x'));
    x.addEventListener('click', () => { r.remove(); renumber(); scheduleCheck(); });
    r.append(inp, st, x);
    return r;
  }
  function renumber() { [...$setFiles.children].forEach((r, i) => { r.querySelector('.n').textContent = String(i + 1); }); }
  const fileValues = () => [...$setFiles.querySelectorAll('input')].map((i) => i.value.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);

  function scheduleCheck() {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(check, 300);
  }
  async function check() {
    const seq = ++checkSeq;
    const rows = [...$setFiles.children];
    const values = rows.map((r) => r.querySelector('input').value.trim().replace(/^"(.*)"$/, '$1'));
    let r;
    try {
      r = await api('/api/plan/check', { method: 'POST', body: JSON.stringify({ files: values.filter(Boolean) }) });
    } catch (err) {
      return;
    }
    if (seq !== checkSeq) return;
    $('set-plan-date').textContent = r.date;
    paintNever(r.never || []);
    let k = 0;
    for (const row of rows) {
      const st = row.querySelector('.n + input + span');
      const v = row.querySelector('input').value.trim();
      if (!v) { st.className = 'no'; st.textContent = ''; continue; }
      const f = r.files[k++];
      if (!f || !f.valid) { st.className = 'bad'; st.textContent = 'not a full .md / .txt path'; }
      else if (!f.exists) { st.className = 'no'; st.textContent = 'not there yet'; }
      else if (f.count != null) { st.className = 'ok'; st.replaceChildren(icon('check'), el('span', null, `found · ${f.count} ticket${f.count === 1 ? '' : 's'}`)); }
      else { st.className = 'ok'; st.textContent = 'found'; }
    }
    $setPreview.replaceChildren();
    $setPreview.hidden = !r.preview || !r.preview.length;
    if (r.preview) {
      for (const l of r.preview) {
        const cls = l.kind === 'item' || l.kind === 'sub' ? 'y' : l.kind === 'after' ? 'n' : '';
        const line = el('div', `pf-line${cls ? ` ${cls}` : ''}`, l.text || ' ');
        line.title = l.text;
        $setPreview.append(line);
      }
    }
  }

  /** "Never suggested: Daily report, …  [Suggest them again]" (immediate, not on Save). */
  function paintNever(list) {
    const box = $('set-plan-never');
    box.replaceChildren();
    box.hidden = !list.length;
    if (!list.length) return;
    const names = el('span', 'grow');
    names.append(icon('ban'), document.createTextNode(' Never suggested: '));
    list.forEach((x, i) => {
      if (i) names.append(document.createTextNode(', '));
      names.append(x.title ? el('b', null, `“${ctx.shortTitle(x.title, 40)}”`) : el('i', null, 'a deleted conversation'));
    });
    const b = el('button', 'btn btn-ghost', list.length === 1 ? 'Suggest it again' : 'Suggest them again');
    b.type = 'button';
    b.addEventListener('click', async () => {
      b.disabled = true;
      try {
        await api('/api/plan/never', { method: 'POST', body: JSON.stringify({ all: true }) });
        paintNever([]);
        refreshSoon();
      } catch (err) {
        b.disabled = false;
        toast(`Couldn't change it: ${err.message}`, 'err');
      }
    });
    box.append(names, b);
  }

  $('set-plan-add').addEventListener('click', () => {
    const r = fileRow();
    $setFiles.append(r);
    r.querySelector('input').focus();
  });

  const hooks = {
    settingsOpen(s) {
      const p = s.plan || { files: [], remind: false, remindAt: '15:00', showButton: true };
      $setFiles.replaceChildren();
      for (const f of p.files) $setFiles.append(fileRow(f));
      if (!p.files.length) $setFiles.append(fileRow(''));
      $('set-plan-remind').checked = p.remind;
      $('set-plan-at').value = p.remindAt;
      $('set-plan-button').checked = p.showButton;
      check();
    },
    settingsCollect(s) {
      s.plan = {
        files: fileValues(),
        remind: $('set-plan-remind').checked,
        remindAt: $('set-plan-at').value || '15:00',
        showButton: $('set-plan-button').checked,
      };
    },
    settingsSaved() { refreshSoon(); },
  };

  return {
    load,
    open,
    close,
    hasList,
    data: () => data,
    matches,
    groupOf,
    order,
    strip,
    hooks,
    menuOpen: () => !!openMenu,
    openAuto,
    openPlan: () => { tab = 'plan'; if ($overlay.hidden) open(); else paint(); },
    autoChanged,
    /** The Auto tab asks to be painted again (something was ticked). */
    repaint: () => { if (!$overlay.hidden) paint(); },
    root: () => $modal,
    items,
    dialogOpen: () => !$overlay.hidden || !$pickOverlay.hidden,
    overlays: [$overlay, $pickOverlay],
  };
}
