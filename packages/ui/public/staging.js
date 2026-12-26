/**
 * The team's staging sheet on each task (agent/src/stagingService.js): its
 * rows in the progress popup's STG phase (one block per row), the button of
 * the step it leads to, and the two dialogs before anything is written — "Add to the staging sheet"
 * and "Change N cells". The page names rows and actions only; the agent
 * builds what goes into the cells. Used by tasks.js.
 *
 * Text of the sheet is written by the whole team: text nodes only.
 */

/**
 * @param {Object} h  helpers of tasks.js
 * @param {Function} h.api @param {Function} h.el @param {Function} h.icon @param {Function} h.toast
 * @param {() => any} h.info        the last /api/tasks answer
 * @param {(opts?: any) => Promise<any>} h.load
 * @param {() => void} h.rerender
 * @param {() => boolean} h.menuOpen  a popup / menu is open (a re-render would close it)
 * @param {(btn: HTMLElement, build: () => HTMLElement) => void} h.openPop  popup under a chip (Esc / outside click closes)
 * @param {() => void} h.closeMenu
 * @param {HTMLElement} h.overlay   #stg-overlay
 */
export function createStaging(h) {
  const { api, el, icon, toast } = h;
  const $overlay = h.overlay;
  const $form = $overlay.querySelector('form');

  const of = (g) => (g && g.t && g.t.staging) || null;
  const step = (g) => { const s = of(g); return (s && s.step) || null; };
  const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const readAt = (ms) => (new Date(ms).toDateString() === new Date().toDateString() ? hhmm(ms) : new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }));
  const s = (n) => (n === 1 ? '' : 's');
  const pill = (kind, label) => el('span', `sg sg-${kind}`, label);

  function btn(cls, iconName, label, fn) {
    const b = el('button', `btn ${cls}`);
    b.type = 'button';
    if (iconName) b.append(icon(iconName));
    b.append(el('span', null, label));
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); });
    return b;
  }

  // ---------------------------------------------------------- on a task

  const LOOK = {
    stgFailed: ['warn', 'circle-alert'], stgClose: ['remind', 'bell'], stgSelect: ['action', 'send'], stgPush: ['wait', 'hourglass'], stgAdd: ['action', 'plus'],
  };
  /** The sheet asks something of the user for this task (not just "push it first"). */
  function needs(g) {
    const n = step(g);
    return !!n && (LOOK[n.id] || ['wait'])[0] !== 'wait';
  }
  // ------------------------------------------------------------- popup

  const SET_LABEL = { selected: 'Set to Selected', batch: 'Back to In Batch', passed: 'Set to QA Passed' };
  const TAKE_LABEL = { due: 'Take due date from Jira', priority: 'Take priority from Jira', tester: 'Take tester from Jira' };

  /** What the sheet's step button does: the Add dialog, or the cells to change. */
  function run(g, b) {
    const n = step(g);
    if (!n || !n.label) return;
    if (n.add) openAdd(g.rk, n.add, b, n.status); else openEdit(n.changes, b);
  }

  /**
   * Excel holds changes to the workbook it could not upload: the team does
   * not see them yet, and csm writes nothing until a read closes it cleanly.
   */
  function pendingLine(p) {
    const e = el('div', 'pp-line warn');
    const then = p.waiting
      ? 'csm looks at the shared file every minute and goes on by itself once it is there. If it stays like this, open the workbook in Excel and let it finish (or do what it asks), then Refresh.'
      : 'Open the workbook in Excel and let it finish (or do what it asks), then Refresh.';
    e.append(icon('circle-alert'), el('span', null, `${p.mine ? 'Your last change through csm is' : 'Changes to this workbook are'} saved on this computer but not uploaded to the shared file yet (seen ${readAt(p.at)}): your team may not see ${p.mine ? 'it' : 'them'}. ${then} csm writes nothing to the sheet until then.`));
    return e;
  }
  /** Nothing held by Excel, and (for a task) no write of its own on the way. */
  const writable = (t) => !(h.info().staging || {}).pending && !(t && t.busy);
  const STATE = { queued: 'waiting for another write to finish', writing: 'Excel is writing it', checking: 'checking it on the shared file' };
  /** A write of csm's for this task is on its way: its buttons wait. */
  function busyLine(b) {
    const e = el('div', 'pp-line');
    e.append(icon('loader', 'spin'), el('span', null, `Writing now: ${b.what} · ${STATE[b.state] || 'on its way'}. The buttons come back when it is done.`));
    return e;
  }

  /** Its rows, and the buttons to add one / say it is not needed (a list of nodes). */
  function body(g) {
    const t = of(g);
    const st = h.info().staging || {};
    const out = [];
    if (st.error) {
      const e = el('div', 'pp-line err');
      e.append(icon('circle-alert'), el('span', null, st.error));
      out.push(e);
    }
    if (st.pending) out.push(pendingLine(st.pending));
    if (t.busy) out.push(busyLine(t.busy));
    const w = writable(t);
    for (const r of t.rows) out.push(rowBlock(r, w));
    if (!t.rows.length) {
      const e = el('div', 'pp-line');
      e.append(icon(t.skip ? 'ban' : 'layers'), el('span', null, t.skip ? 'You marked this task as not needed on staging.' : 'No row with your name for this task yet.'));
      out.push(e);
    }
    if (t.missing.length && w) {
      const acts = el('div', 'sg-acts');
      acts.append(btn('btn-ghost', 'plus', t.rows.length ? `Add ${t.missing.join(', ')}…` : 'Add to the sheet…', (b) => openAdd(g.rk, t.missing, b)));
      if (!t.rows.length) {
        acts.append(btn('btn-ghost', null, t.skip ? 'It is needed after all' : 'Not needed on staging', async (b) => {
          b.disabled = true;
          try { await api('/api/staging/skip', { method: 'POST', body: JSON.stringify({ key: g.rk, skip: !t.skip }) }); await reload(); } catch (err) { b.disabled = false; toast(`Couldn't save it: ${err.message}`, 'err'); }
        }));
      }
      out.push(acts);
    }
    return out;
  }

  /**
   * The sheet inside the progress popup's STG phase (progress.js): a head
   * with Refresh and the workbook link, then its rows and buttons.
   * null = the sheet is not set up, or says nothing about this task.
   */
  function sheet(g) {
    const t = of(g);
    if (!t) return null;
    const st = h.info().staging || {};
    const box = el('div', 'pp-x stg-x');
    const head = el('div', 'pp-xh');
    head.append(icon('layers'), el('span', null, 'Staging sheet'));
    const w = st.web || { can: false };
    const downloaded = st.source === 'web';
    if (st.at) {
      const tm = el('span', 'tm', `· ${downloaded ? 'downloaded' : 'read'} ${readAt(st.at)}`);
      tm.title = downloaded
        ? 'Downloaded from SharePoint with your sign-in in this app, without Excel. Read again every minute while the list is open.'
        : `Read through a hidden Excel.${w.state === 'error' && w.error ? ` Downloading it failed: ${w.error}` : ''}`;
      head.append(tm);
    }
    head.append(el('span', 'grow'));
    // The links as one group: when the popup is narrow it goes to a line of
    // its own, instead of squeezing the title and the time into a column.
    const links = el('span', 'pp-xl');
    // Not signed in yet (or any more): the app can download the workbook once the user signs in.
    if (w.can && w.signIn && w.state === 'signin') {
      const sign = el('button', 'lnk', 'Sign in');
      sign.type = 'button';
      sign.title = 'Sign in to SharePoint once, in a window of this app: the sheet is then downloaded and read in under a second, without Excel';
      sign.addEventListener('click', (e) => { e.stopPropagation(); signIn(sign); });
      links.append(sign);
    }
    if (writable()) {
      const all = el('button', 'lnk', 'All tasks…');
      all.type = 'button';
      all.title = 'Everything the sheet asks of every task, in one dialog: tick what to write, csm writes it in one go';
      all.addEventListener('click', (e) => { e.stopPropagation(); openBulk(all); });
      links.append(all);
    }
    const again = el('button', 'lnk', 'Refresh');
    again.type = 'button';
    again.title = downloaded && !st.pending ? 'Download the sheet again now (under a second)' : 'Read the sheet again now (a few seconds)';
    again.addEventListener('click', (e) => { e.stopPropagation(); refresh(again); });
    links.append(again);
    if (st.url) {
      const a = el('a', 'lnk');
      a.href = st.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.append(icon('external-link'), el('span', null, 'Open the workbook'));
      links.append(a);
    }
    head.append(links);
    box.append(head, ...body(g));
    return box;
  }

  function rowBlock(r, canWrite) {
    const box = el('div', 'pp-pr');
    const top = el('div', 'pp-top');
    const name = el('span', 'pp-name', r.repo || 'no repo');
    top.append(icon('layers'), name, el('span', 'pp-when', `row ${r.row}`), el('span', 'grow'), pill(r.kind, r.status || 'No status'));
    const grid = el('div', 'sg-rows');
    const line = (k, v, cls, jira) => {
      const x = el('span', cls);
      x.append(v || '—');
      if (jira) { x.classList.add('diff'); x.append(' · Jira says ', el('b', null, jira)); }
      grid.append(el('span', 'k', k), x);
    };
    line('Branch', r.branch, 'mono');
    line('Tester', r.tester, '', r.diffs.tester);
    line('Due', r.due, '', r.diffs.due);
    line('Priority', r.priority, '', r.diffs.priority);
    if (r.note) line('Note', r.note, 'note');
    box.append(top, grid);
    if (r.dup || r.notPushed) {
      const n = el('div', 'pp-line warn');
      n.append(icon('circle-alert'), el('span', null, r.dup
        ? 'In the sheet twice with the same repo, branch and status: change it in the workbook, csm can\'t tell the two rows apart.'
        : `Not ready to move on: ${r.notPushed}.`));
      box.append(n);
    }
    const acts = el('div', 'sg-acts');
    if (canWrite) {
      for (const set of r.sets) acts.append(btn('btn-ghost', null, SET_LABEL[set], (b) => openEdit([{ id: r.id, set }], b)));
      for (const take of Object.keys(r.diffs)) acts.append(btn('btn-ghost', null, TAKE_LABEL[take], (b) => openEdit([{ id: r.id, take }], b)));
    }
    if (acts.childElementCount) box.append(acts);
    return box;
  }

  async function reload() {
    h.closeMenu();
    await h.load();
    h.rerender();
  }
  async function refresh(b) {
    b.disabled = true;
    b.textContent = 'Reading…';
    try {
      await api('/api/staging/refresh', { method: 'POST', body: '{}' });
      await reload();
      toast('Read the staging sheet again', 'ok');
    } catch (err) {
      b.disabled = false;
      b.textContent = 'Refresh';
      toast(`Couldn't read the staging sheet: ${err.message}`, 'err');
    }
  }

  /** Sign in to SharePoint in the desktop app's window, then read the sheet downloaded. */
  async function signIn(b) {
    b.disabled = true;
    b.textContent = 'Signing in…';
    toast('Sign in to SharePoint in the window that opened. It closes by itself when you are in.', 'ok');
    try {
      const r = await api('/api/staging/signin', { method: 'POST', body: '{}' });
      await reload();
      if (!r.ok) toast(`Not signed in: ${r.error}`, 'warn');
      else toast(r.source === 'web' ? 'Signed in: the staging sheet is now downloaded and read without Excel' : 'Signed in, but the sheet could not be downloaded yet: read through Excel', r.source === 'web' ? 'ok' : 'warn');
    } catch (err) {
      toast(`Couldn't sign in: ${err.message}`, 'err');
    } finally {
      b.disabled = false;
      b.textContent = 'Sign in';
    }
  }

  // ----------------------------------------------------------- dialogs

  let busy = false;
  let keyDoc = null;
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
  function close() {
    if (busy) return; // it is being written: the answer is worth waiting for
    $overlay.hidden = true;
    $form.replaceChildren();
    $form.classList.remove('stg-bulk');
    if (keyDoc) keyDoc.removeEventListener('keydown', onKey, true);
    keyDoc = null;
  }
  $overlay.addEventListener('click', (e) => { if (e.target === $overlay) close(); });
  let onSubmit = null;
  $form.addEventListener('submit', (e) => { e.preventDefault(); if (!busy && onSubmit) onSubmit(); });

  /**
   * Show the dialog: title, `body` nodes, note, error line, Cancel + go.
   * @returns {{ go: HTMLButtonElement, label: (t: string) => void, title: (t: string) => void, error: (m: string|null) => void, run: (fn: () => Promise<any>, text: string) => Promise<void> }}
   */
  function dialog(title, body, note, submit) {
    h.closeMenu();
    const head = el('div', 'modal-head');
    const h2 = el('h2', null, title);
    head.append(icon('layers', 'modal-icon modal-icon-accent'), h2);
    const n = el('div', 'sg-note');
    n.append(icon('circle-alert'), el('span', null, note));
    const err = el('div', 'new-error');
    err.setAttribute('role', 'alert');
    err.hidden = true;
    const acts = el('div', 'modal-actions');
    const cancel = btn('btn-ghost', null, 'Cancel', close);
    const go = el('button', 'btn btn-primary');
    go.type = 'submit';
    const text = el('span');
    go.append(icon('check'), text);
    acts.append(cancel, go);
    $form.replaceChildren(head, ...body, n, err, acts);
    onSubmit = submit;
    $overlay.hidden = false;
    if (!keyDoc) { keyDoc = $overlay.ownerDocument; keyDoc.addEventListener('keydown', onKey, true); }
    go.focus();
    const ui = {
      go,
      label: (t) => { text.textContent = t; },
      title: (t) => { h2.textContent = t; },
      error: (m) => { err.textContent = m || ''; err.hidden = !m; },
      /** Run a write: nothing can be changed or closed meanwhile. */
      async run(fn, doing) {
        const was = text.textContent;
        const off = [...$form.querySelectorAll('input, select, button')].filter((x) => !x.disabled);
        ui.error(null);
        busy = true;
        for (const x of off) x.disabled = true;
        text.textContent = doing;
        try {
          await fn();
          busy = false;
          close();
        } catch (e) {
          busy = false;
          for (const x of off) x.disabled = false;
          text.textContent = was;
          ui.error(e.message);
        }
      },
    };
    return ui;
  }
  /**
   * What a write came to: on the shared file (downloaded, or read back
   * through the sharing link), uploaded and read back on this computer's
   * Excel copy, or saved here only.
   * @param {{ uploaded: boolean|null, verified: 'shared'|'local'|false, shared: boolean|null, on?: 'web'|'link'|'excel'|null, late?: boolean }} r
   */
  function done(msg, r) {
    if (r.uploaded === false) return toast(`${msg} on this computer, but Excel could not upload it to the shared file yet: your team does not see it. Open the workbook in Excel to finish.`, 'warn');
    if (r.verified === 'shared') return toast(`${msg} · checked on the shared file`, 'ok');
    if (r.verified === 'local' && r.late) return toast(`${msg} · saved on this computer, but the shared file did not show it within 30 seconds: Excel has not uploaded it yet. csm writes nothing more to the sheet until the shared file has it.`, 'warn');
    if (r.verified === 'local' && r.shared === false) return toast(`${msg}, but the shared file did not show it when csm read it through the sharing link. Open the workbook to be sure.`, 'warn');
    if (r.verified === 'local') return toast(`${msg} · uploaded, checked on this computer's copy`, 'ok');
    return toast(`${msg}. csm could not read the sheet back to check it: open the workbook to be sure.`, 'warn');
  }

  // ------------------------------------------- writes in the background
  //
  // A write opens a hidden Excel, writes, and checks it on the shared file:
  // seconds to over a minute. The agent answers at once with a job; the
  // dialog closes, and the outcome comes as a toast when the job ends.

  /** What a finished job did, as the toast's first words. */
  function sayOf(j) {
    const r = j.result || {};
    const added = r.added || [];
    const rows = added.length ? `added ${added.length} row${s(added.length)} (${added.map((a) => `${a.repo}: row ${a.row}`).join(', ')})` : '';
    const cells = r.cells ? `wrote ${r.cells} cell${s(r.cells)}` : '';
    const text = [rows, cells].filter(Boolean).join(' and ') || 'wrote nothing';
    return `${text[0].toUpperCase()}${text.slice(1)} in the staging sheet`;
  }

  /** Jobs this page started and waits for. */
  const watching = new Set();
  let polling = null;
  function watch(job) {
    watching.add(job.id);
    if (!polling) polling = setTimeout(poll, 1500);
  }
  async function poll() {
    polling = null;
    let list;
    try {
      list = (await api('/api/staging/jobs')).jobs || [];
    } catch {
      if (watching.size) polling = setTimeout(poll, 4000); // the agent restarting: ask again
      return;
    }
    let ended = false;
    for (const id of [...watching]) {
      const j = list.find((x) => x.id === id);
      if (j && j.state !== 'done' && j.state !== 'failed') continue;
      watching.delete(id);
      ended = true;
      if (!j) toast('csm lost track of a write to the staging sheet (it was restarted): Refresh the sheet to see whether it went.', 'warn');
      else if (j.state === 'done') done(sayOf(j), j.result);
      else toast(`${j.what}: ${j.error}`, 'err');
    }
    if (ended) {
      await h.load();
      if (!h.menuOpen()) h.rerender();
    }
    if (watching.size) polling = setTimeout(poll, 1500);
  }

  /** Send a write to run in the background; the caller's dialog closes once it is on its way. */
  async function start(path, body) {
    const r = await api(path, { method: 'POST', body: JSON.stringify({ ...body, background: true }) });
    if (!r.job) { done(sayOf({ result: r }), r); await reload(); return; } // an agent without jobs answered with the outcome
    watch(r.job);
    toast(r.job.state === 'queued' ? `Queued after another write: ${r.job.what}. csm says when it is done.` : `Writing to the staging sheet in the background: ${r.job.what}. csm says when it is done.`, 'ok');
    await reload();
  }

  function check(on, label) {
    const c = el('input');
    c.type = 'checkbox';
    c.checked = on;
    c.setAttribute('aria-label', label);
    return c;
  }

  /**
   * "Change N cells": one line per change, old → new and why. `picks` are
   * ticked; what else differs from Jira in the user's rows can be added.
   * @param {{ id: string, set?: string, take?: string }[]} picks
   * @param {HTMLButtonElement} [from]  the button clicked
   */
  async function openEdit(picks, from) {
    const ask = async (p) => (await api('/api/staging/plan', { method: 'POST', body: JSON.stringify({ changes: p }) })).changes;
    if (from) from.disabled = true;
    let changes;
    try {
      changes = await ask(picks);
    } catch (err) {
      toast(err.message, 'err');
      h.load().then(h.rerender);
      return;
    } finally {
      if (from) from.disabled = false;
    }
    const lines = changes.map((c) => ({ c, on: true }));
    const list = el('div', 'sx-list');
    const more = el('div', 'sx-more');
    let ui = null;
    const ticked = () => lines.filter((l) => l.on);
    const paintGo = () => {
      const n = ticked().length;
      ui.title(`Change ${n} cell${s(n)} in the staging sheet`);
      ui.label(`Write ${n} cell${s(n)}`);
      ui.go.disabled = !n;
    };
    const paint = () => {
      list.replaceChildren(...lines.map((l) => {
        const { c } = l;
        const row = el(lines.length > 1 ? 'label' : 'div', 'sx-row');
        if (lines.length > 1) {
          const cb = check(l.on, `${c.key} ${c.repo}: ${c.column}`);
          cb.addEventListener('change', () => { l.on = cb.checked; paintGo(); });
          row.append(cb);
        }
        const grid = el('div', 'sx-ch');
        const who = el('span', 'who');
        who.append(el('b', null, c.key || c.repo), el('small', null, `${c.repo} · row ${c.row}`));
        const v = el('span', 'v');
        v.append(el('small', null, c.column), el('s', null, c.from || 'empty'), ' → ', el('b', null, c.to));
        grid.append(who, v, el('span', 'why', c.why));
        row.append(grid);
        return row;
      }));
    };
    ui = dialog('', [list, more], 'Your team sees this right away. Only rows with your name can be changed. If a cell has changed since it was read, nothing is written. csm writes it in the background: you can go on meanwhile.', () => {
      const send = ticked().map(({ c }) => ({ id: c.id, ...(c.set !== undefined ? { set: c.set } : { take: c.take }), tok: c.tok }));
      ui.run(() => start('/api/staging/write', { changes: send }), 'Checking…');
    });
    paint();
    paintGo();
    // The rest of what differs from Jira, in any of the user's rows.
    const has = (d) => lines.some(({ c }) => c.id === d.id && c.take === d.take);
    const rest = ((h.info().staging || {}).diffs || []).filter((d) => !has(d));
    if (rest.length) {
      const b = el('button', 'lnk', `${rest.length} more cell${s(rest.length)} of your rows differ${rest.length === 1 ? 's' : ''} from Jira: show`);
      b.type = 'button';
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          for (const c of await ask(rest)) if (!has(c)) lines.push({ c, on: false });
          more.remove();
          paint();
          paintGo();
        } catch (err) { b.disabled = false; ui.error(err.message); }
      });
      more.append(b);
    }
  }

  /**
   * "Add KEY to the staging sheet": status, tester, due date and priority
   * once for the ticket, then one line per repo.
   * @param {string} key @param {string[]} repos  the ones to tick
   * @param {HTMLButtonElement} [from]
   */
  /** @param {string} [want]  the status to start with: waiting, or selected (already merged into a staging branch) */
  async function openAdd(key, repos, from, want = 'waiting') {
    if (from) from.disabled = true;
    let d;
    try {
      d = await api(`/api/staging/add?key=${encodeURIComponent(key)}`);
    } catch (err) {
      toast(err.message, 'err');
      h.load().then(h.rerender);
      return;
    } finally {
      if (from) from.disabled = false;
    }
    const field = (label, node) => {
      const f = el('label', 'sx-f');
      f.append(el('span', 'l', label), node);
      return f;
    };
    const select = (opts, value) => {
      const x = el('select', 'field-input');
      for (const [v, t] of opts) { const op = el('option', null, t); op.value = v; x.append(op); }
      x.value = value;
      return x;
    };
    const fixed = (v) => {
      const x = el('span', 'sx-ro');
      x.append(el('span', null, v || 'empty'), el('span', 'sx-from', 'Jira'));
      x.title = v ? 'From the Jira ticket' : 'The Jira ticket has none: the cell stays empty';
      return x;
    };
    const status = select([['waiting', 'Waiting'], ['selected', 'Selected']], want === 'selected' ? 'selected' : 'waiting');
    const tester = select([['', '(blank)'], ...d.testers.map((t) => [t, t])], d.tester);
    const form = el('div', 'sx-form');
    form.append(field('Status', status), field('Tester', tester), field('Due date', fixed(d.due && d.due.text)), field('Priority', fixed(d.priority)));
    const lines = d.rows.map((r) => ({ r, on: !repos || !repos.length || repos.includes(r.repo) }));
    const list = el('div', 'sx-list');
    const unsure = el('div', 'hint');
    unsure.hidden = true;
    let ui = null;
    const on = () => lines.filter((l) => l.on);
    const paint = () => {
      const n = on().length;
      ui.label(`Add ${n} row${s(n)}`);
      const late = status.value === 'selected' ? on().find((l) => l.r.notPushed) : null;
      ui.error(late ? `${late.r.repo}: ${late.r.notPushed}. Add it as Waiting, or push it first.` : null);
      ui.go.disabled = !n || !!late;
      const blind = status.value === 'selected' ? on().filter((l) => !l.r.known).map((l) => l.r.repo) : [];
      unsure.hidden = !blind.length;
      unsure.textContent = blind.length ? `Not checked whether it is pushed: no folder of ${blind.join(', ')} here has this branch.` : '';
      // Numbers of the rows it would take now (they follow the ticks).
      let at = d.rows[0].row;
      for (const l of lines) l.at.textContent = l.on ? `row ${at++}` : '';
    };
    for (const l of lines) {
      const row = el('label', 'sx-row');
      const cb = check(l.on, l.r.repo);
      cb.addEventListener('change', () => { l.on = cb.checked; paint(); });
      const tx = el('span', 'tx');
      const br = el('span', 'br', l.r.branch);
      br.title = l.r.branch;
      tx.append(el('b', null, l.r.repo), br);
      l.at = el('span', 'at');
      row.append(cb, tx, l.at);
      list.append(row);
    }
    const sum = el('div', 'sx-sum', d.summary);
    const body = [...(d.summary ? [sum] : []), form, el('div', 'sx-lab', 'One row per repo'), list, unsure];
    if (d.jiraError) body.splice(body.length - 3, 0, el('div', 'hint err', `Jira could not be read (${d.jiraError}): due date, priority and tester stay empty.`));
    ui = dialog(`Add ${key} to the staging sheet`, body, 'Added at the bottom of the sheet. Excel reads it again as it writes, so it never takes a row someone else just filled. csm writes it in the background: you can go on meanwhile.', () => {
      const send = { key, repos: on().map((l) => l.r.repo), status: status.value, tester: tester.value };
      ui.run(() => start('/api/staging/add', send), 'Checking…');
    });
    status.addEventListener('change', paint);
    paint();
  }

  const plainText = (segs) => (segs || []).map((x) => x.t).join('');

  /**
   * "Update the staging sheet": what the sheet asks of every task, in one
   * dialog — rows to add (status and tester per task) and cells to change.
   * What the sheet suggests is ticked; Suggested / All / None, or each one.
   * Everything ticked goes in ONE write (Excel opens once), in the background.
   * @param {HTMLButtonElement} [from]
   */
  async function openBulk(from) {
    if (from) from.disabled = true;
    let d;
    try {
      d = await api('/api/staging/bulk');
    } catch (err) {
      toast(err.message, 'err');
      h.load().then(h.rerender);
      return;
    } finally {
      if (from) from.disabled = false;
    }
    if (!d.tasks.length) { toast('Nothing to change in the staging sheet: your rows are as they should be.', 'ok'); return; }
    const select = (opts, value, label) => {
      const x = el('select', 'field-input');
      for (const [v, t] of opts) { const op = el('option', null, t); op.value = v; x.append(op); }
      x.value = value;
      x.setAttribute('aria-label', label);
      return x;
    };
    let ui = null;
    const tasks = d.tasks.map((t) => ({
      t,
      adds: t.add ? t.add.rows.map((r) => ({ r, on: !!r.rec })) : [],
      changes: t.changes.map((c) => ({ c, on: !!c.rec })),
      status: t.add ? select([['waiting', 'Waiting'], ['selected', 'Selected']], t.add.status, `${t.key} status`) : null,
      tester: t.add ? select([['', 'Tester: (blank)'], ...d.testers.map((x) => [x, `Tester: ${x}`])], t.add.tester, `${t.key} tester`) : null,
    }));
    const every = () => tasks.flatMap((x) => [...x.adds, ...x.changes]);
    const ticked = () => every().filter((i) => i.on);
    const boxes = [];
    /** Paint every checkbox from the model, the row numbers new rows would take, and the button. */
    const paint = () => {
      for (const b of boxes) b();
      let at = d.next;
      for (const x of tasks) for (const a of x.adds) a.at.textContent = a.on ? `row ${at++}` : '';
      const rows = tasks.reduce((n, x) => n + x.adds.filter((a) => a.on).length, 0);
      const cells = tasks.reduce((n, x) => n + x.changes.filter((c) => c.on).length, 0);
      const n = rows + cells;
      ui.label(n ? `Write ${[rows ? `${rows} row${s(rows)}` : '', cells ? `${cells} cell${s(cells)}` : ''].filter(Boolean).join(' + ')}` : 'Write');
      const late = tasks.map((x) => (x.status && x.status.value === 'selected' ? [x, x.adds.find((a) => a.on && a.r.notPushed)] : null)).find((p) => p && p[1]);
      ui.error(late ? `${late[0].t.key} ${late[1].r.repo}: ${late[1].r.notPushed}. Add it as Waiting, or push it first.` : null);
      ui.go.disabled = !n || !!late;
      count.textContent = `${n} of ${every().length} ticked`;
    };
    const tick = (label, get, set) => {
      const c = check(false, label);
      boxes.push(() => {
        const v = get();
        c.checked = v === true;
        c.indeterminate = v === null;
      });
      c.addEventListener('change', () => { set(c.checked); paint(); });
      return c;
    };
    const allOf = (list) => (list.every((i) => i.on) ? true : list.some((i) => i.on) ? null : false);

    const bar = el('div', 'sb-bar');
    const count = el('span', 'grow');
    bar.append(count);
    for (const [label, fn] of [['Suggested', (i) => !!(i.c ? i.c.rec : i.r.rec)], ['All', () => true], ['None', () => false]]) {
      const b = el('button', 'lnk', label);
      b.type = 'button';
      b.addEventListener('click', () => { for (const i of every()) i.on = fn(i); paint(); });
      bar.append(b);
    }
    const list = el('div', 'sb-list');
    for (const x of tasks) {
      const box = el('div', 'sb-task');
      const head = el('label', 'sb-head');
      const mine = [...x.adds, ...x.changes];
      head.append(tick(x.t.key, () => allOf(mine), (v) => { for (const i of mine) i.on = v; }), el('b', null, x.t.key), el('span', 'sum', x.t.summary || ''));
      if (x.t.status) head.append(el('span', 'st', x.t.status));
      box.append(head);
      if (x.t.step) box.append(el('div', 'sb-step', plainText(x.t.step)));
      if (x.adds.length) {
        const add = el('div', 'sb-add');
        const form = el('div', 'sb-form');
        const facts = [x.t.add.due ? `Due ${x.t.add.due.text}` : 'No due date', x.t.add.priority ? `Priority ${x.t.add.priority}` : 'No priority'].join(' · ');
        const ro = el('span', 'sx-ro');
        ro.append(el('span', null, facts), el('span', 'sx-from', 'Jira'));
        form.append(el('span', 'l', 'New rows'), x.status, x.tester, ro);
        x.status.addEventListener('change', paint);
        add.append(form);
        for (const a of x.adds) {
          const row = el('label', 'sx-row');
          const tx = el('span', 'tx');
          const br = el('span', 'br', a.r.branch);
          br.title = a.r.branch;
          tx.append(el('b', null, a.r.repo), br);
          a.at = el('span', 'at');
          row.append(tick(`${x.t.key} ${a.r.repo}`, () => a.on, (v) => { a.on = v; }), tx);
          if (a.r.notPushed) row.append(el('span', 'warn-t', a.r.notPushed));
          row.append(a.at);
          add.append(row);
        }
        box.append(add);
      }
      for (const ch of x.changes) {
        const { c } = ch;
        const row = el('label', 'sx-row');
        const grid = el('div', 'sx-ch');
        const who = el('span', 'who');
        who.append(el('b', null, c.repo), el('small', null, `row ${c.row}`));
        const v = el('span', 'v');
        v.append(el('small', null, c.column), el('s', null, c.from || 'empty'), ' → ', el('b', null, c.to));
        grid.append(who, v, el('span', 'why', c.why));
        row.append(tick(`${c.key || ''} ${c.repo}: ${c.column}`, () => ch.on, (on) => { ch.on = on; }), grid);
        box.append(row);
      }
      list.append(box);
    }
    const body = [bar, list];
    if (d.jiraError) body.push(el('div', 'hint err', `Jira could not be read (${d.jiraError}): new rows get no due date, priority or tester.`));
    ui = dialog('Update the staging sheet', body, 'Everything ticked is written in one go (Excel opens once), in the background: you can go on meanwhile. Only rows with your name change; new rows go at the bottom. If one row changed since it was read, nothing is written.', () => {
      const send = {
        adds: tasks.filter((x) => x.adds.some((a) => a.on)).map((x) => ({ key: x.t.key, repos: x.adds.filter((a) => a.on).map((a) => a.r.repo), status: x.status.value, tester: x.tester.value })),
        changes: tasks.flatMap((x) => x.changes.filter((c) => c.on).map(({ c }) => ({ id: c.id, ...(c.set !== undefined ? { set: c.set } : { take: c.take }), tok: c.tok }))),
      };
      ui.run(() => start('/api/staging/bulk', send), 'Checking…');
    });
    $form.classList.add('stg-bulk');
    paint();
    $form.scrollTop = 0; // focusing the button scrolled a long list to its end
  }

  /**
   * On top of the Tasks layout: several tasks the sheet asks something of
   * (one Update for all of them), and csm's writes on their way.
   * null = nothing to say.
   */
  function strip() {
    const st = h.info().staging;
    if (!st || !h.info().tasks) return null;
    const writing = st.jobs || [];
    const asks = Object.values(h.info().tasks).filter((t) => t.staging && !t.staging.busy && t.staging.step && t.staging.step.label && needs({ t }));
    if (!writing.length && (asks.length < 2 || st.pending)) return null;
    const line = el('div', 'task-folded stg-strip');
    const grow = el('span', 'grow');
    if (writing.length) {
      line.append(icon('loader', 'spin'));
      grow.append(el('b', null, 'Writing to the staging sheet'), el('span', null, ` · ${writing.map((j) => j.what).join('; ')}`));
    } else {
      line.append(icon('layers'));
      grow.append(el('b', null, `Staging sheet: ${asks.length} tasks need a change`), el('span', null, ` · ${asks.map((t) => t.key).join(', ')}`));
    }
    line.append(grow);
    if (asks.length >= 2 && !st.pending) line.append(btn('btn-ghost', 'check-check', 'Update the sheet…', (b) => openBulk(b)));
    return line;
  }

  // ----------------------------------------------- Task settings › Staging

  /**
   * The Test button: read the workbook being typed.
   * @param {(address: string, link: string) => void} use  a sharing link was typed: put the file's own address there (and the link in its box)
   */
  async function test(btnTest, box, value, use) {
    const was = btnTest.textContent;
    btnTest.disabled = true;
    btnTest.textContent = 'Reading…';
    box.className = 'hint';
    box.textContent = 'Excel is reading it, hidden. This takes a few seconds.';
    try {
      const r = await api('/api/staging/test', { method: 'POST', body: JSON.stringify(value) });
      box.replaceChildren();
      if (!r.ok) { box.className = 'hint err'; box.textContent = r.error; return; }
      const own = r.workbook ? ' · the link was replaced by the file\'s own address (and kept below, to check writes)' : '';
      if (r.workbook) use(r.workbook, r.link);
      if (r.linkOk === false) {
        box.className = 'hint err';
        box.textContent = `Read sheet ${r.sheet}, but the sharing link below does not lead to this workbook (or somebody changed it between the two reads: Test again). Writes would be checked on the wrong file: fix or empty it.`;
      } else if (r.mine) {
        box.className = 'ok-line';
        const linked = r.linkOk ? ' · the sharing link leads to it' : '';
        const w = r.web || {};
        const web = w.state === 'same' ? ` · downloaded${w.ms != null ? ` in ${w.ms} ms` : ''} with your SharePoint sign-in: reads skip Excel`
          : w.state === 'differs' ? ' · the download differs from what Excel read (edited in between? Test again)'
            : w.state === 'signin' ? ' · not signed in to SharePoint in this app: Save, then Sign in (staging sheet, in a task\'s STG phase) to read it without Excel'
              : w.state === 'error' ? ` · downloading it failed (${w.error}): read through Excel` : '';
        box.append(icon('circle-check'), el('span', null, `Read in ${(r.ms / 1000).toFixed(1)}s · sheet ${r.sheet} · ${r.active} row${s(r.active)} of yours not finished, of ${r.mine}${own}${linked}${web}`));
      } else {
        box.className = 'hint err';
        box.textContent = `Read sheet ${r.sheet} (${r.rows} rows), but ${value.name ? `none has “${value.name}” as Assignee` : 'your name is not filled in below'}.${r.names.length ? ` Names in it: ${r.names.join(', ')}.` : ''}`;
      }
    } catch (err) {
      box.className = 'hint err';
      box.textContent = err.message;
    } finally {
      btnTest.disabled = false;
      btnTest.textContent = was;
    }
  }

  return { step, needs, sheet, run, strip, openBulk, test, overlay: $overlay, open: () => !$overlay.hidden };
}
