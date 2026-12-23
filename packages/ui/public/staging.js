/**
 * The team's staging sheet on each task (agent/src/stagingService.js): the
 * STG chip, its popup (one block per row), the next step it leads to, and
 * the two dialogs before anything is written — "Add to the staging sheet"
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

  /** The STG chip of a task's head (null = nothing about it in the sheet). */
  function chip(g) {
    const t = of(g);
    if (!t) return null;
    const c = t.chip;
    const b = el('button', 'pr-chip pr-sum stg');
    b.type = 'button';
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-haspopup', 'dialog');
    b.append(el('span', 'lb', 'STG'), pill(c.kind, c.label));
    if (c.of > 1) b.append(el('span', 'd', `· ${c.n < c.of ? `${c.n}/${c.of}` : c.of} repos`));
    b.append(icon('chevron-down', 'cv'));
    b.title = `Staging sheet: ${c.label}${c.of > 1 ? ` in ${c.n} of ${c.of} repos` : ''}${c.tester ? ` · Tester: ${c.tester}` : ''}\nShow its rows`;
    b.addEventListener('click', (e) => { e.stopPropagation(); h.openPop(b, () => pop(g)); });
    return b;
  }

  const LOOK = {
    stgFailed: ['warn', 'circle-alert'], stgClose: ['remind', 'bell'], stgSelect: ['action', 'send'], stgPush: ['wait', 'hourglass'], stgAdd: ['action', 'plus'],
  };
  /** The sheet asks something of the user for this task (not just "push it first"). */
  function needs(g) {
    const n = step(g);
    return !!n && (LOOK[n.id] || ['wait'])[0] !== 'wait';
  }
  /** The sheet's next step of a task, under its chips. */
  function stepBox(g) {
    const n = step(g);
    if (!n) return null;
    const [cls, ic] = LOOK[n.id] || ['wait', 'layers'];
    const box = el('div', `next ${cls}`);
    const txt = el('span', 'txt');
    for (const seg of n.text) txt.append(seg.code ? el('code', null, seg.t) : el(seg.b ? 'b' : 'span', null, seg.t));
    box.append(icon(ic), txt);
    if (n.label) box.append(btn(cls === 'action' ? 'btn-primary' : 'btn-ghost', null, n.label, (b) => (n.add ? openAdd(g.rk, n.add, b, n.status) : openEdit(n.changes, b))));
    return box;
  }

  // ------------------------------------------------------------- popup

  const SET_LABEL = { selected: 'Set to Selected', batch: 'Back to In Batch', passed: 'Set to QA Passed' };
  const TAKE_LABEL = { due: 'Take due date from Jira', priority: 'Take priority from Jira', tester: 'Take tester from Jira' };

  function pop(g) {
    const t = of(g);
    const st = h.info().staging || {};
    const box = el('div', 'pr-pop stg-pop');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', `Staging rows of ${g.rk}`);
    box.dataset.fold = '1'; // its frame stays as it opened (tasks.js fixPopFrame)
    const head = el('div', 'pp-head');
    const ttl = el('span');
    ttl.append(el('b', null, 'Staging'), ` · ${t.rows.length ? `${t.rows.length} row${s(t.rows.length)}` : 'no row'}`);
    const again = el('button', 'pp-all', 'Refresh');
    again.type = 'button';
    again.title = 'Read the sheet again now (a few seconds)';
    again.addEventListener('click', (e) => { e.stopPropagation(); refresh(again); });
    head.append(icon('layers'), ttl, el('span', 'grow'), again);
    if (st.at) head.append(el('span', null, `· read ${readAt(st.at)}`));
    box.append(head);
    if (st.error) {
      const e = el('div', 'pp-line err');
      e.append(icon('circle-alert'), el('span', null, st.error));
      box.append(e);
    }
    for (const r of t.rows) box.append(rowBlock(r));
    if (!t.rows.length) {
      const e = el('div', 'pp-line');
      e.append(icon(t.skip ? 'ban' : 'layers'), el('span', null, t.skip ? 'You marked this task as not needed on staging.' : 'No row with your name for this task yet.'));
      box.append(e);
    }
    if (t.missing.length) {
      const acts = el('div', 'sg-acts');
      acts.append(btn('btn-ghost', 'plus', t.rows.length ? `Add ${t.missing.join(', ')}…` : 'Add to the sheet…', (b) => openAdd(g.rk, t.missing, b)));
      if (!t.rows.length) {
        acts.append(btn('btn-ghost', null, t.skip ? 'It is needed after all' : 'Not needed on staging', async (b) => {
          b.disabled = true;
          try { await api('/api/staging/skip', { method: 'POST', body: JSON.stringify({ key: g.rk, skip: !t.skip }) }); await reload(); } catch (err) { b.disabled = false; toast(`Couldn't save it: ${err.message}`, 'err'); }
        }));
      }
      box.append(acts);
    }
    const foot = el('div', 'pp-foot');
    if (st.url) {
      const a = el('a');
      a.href = st.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.append(icon('external-link'), ' Open the workbook');
      foot.append(a);
    }
    foot.append(el('span', 'grow'), el('span', null, 'Esc to close'));
    box.append(foot);
    return box;
  }

  function rowBlock(r) {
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
    for (const set of r.sets) acts.append(btn('btn-ghost', null, SET_LABEL[set], (b) => openEdit([{ id: r.id, set }], b)));
    for (const take of Object.keys(r.diffs)) acts.append(btn('btn-ghost', null, TAKE_LABEL[take], (b) => openEdit([{ id: r.id, take }], b)));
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

  // ----------------------------------------------------------- dialogs

  let busy = false;
  let keyDoc = null;
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
  function close() {
    if (busy) return; // it is being written: the answer is worth waiting for
    $overlay.hidden = true;
    $form.replaceChildren();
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
  const UNSURE = ' csm could not read the sheet back to check it: open the workbook to be sure.';
  const done = (msg, verified) => toast(`${msg}${verified ? '' : `.${UNSURE}`}`, verified ? 'ok' : 'warn');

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
    ui = dialog('', [list, more], 'Your team sees this right away. Only rows with your name can be changed. If a cell has changed since it was read, nothing is written.', () => {
      const send = ticked().map(({ c }) => ({ id: c.id, ...(c.set !== undefined ? { set: c.set } : { take: c.take }), tok: c.tok }));
      ui.run(async () => {
        const r = await api('/api/staging/write', { method: 'POST', body: JSON.stringify({ changes: send }) });
        done(`Wrote ${r.cells} cell${s(r.cells)} in the staging sheet`, r.verified);
        await reload();
      }, 'Writing and checking…');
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
    ui = dialog(`Add ${key} to the staging sheet`, body, 'Added at the bottom of the sheet. csm reads it again right before and after it writes, so it never takes a row someone else just filled.', () => {
      const send = { key, repos: on().map((l) => l.r.repo), status: status.value, tester: tester.value };
      ui.run(async () => {
        const r = await api('/api/staging/add', { method: 'POST', body: JSON.stringify(send) });
        done(`Added ${r.added.length} row${s(r.added.length)} (${r.added.map((a) => `${a.repo}: row ${a.row}`).join(', ')})`, r.verified);
        await reload();
      }, 'Writing and checking…');
    });
    status.addEventListener('change', paint);
    paint();
  }

  // ----------------------------------------------- Task settings › Staging

  /**
   * The Test button: read the workbook being typed.
   * @param {(address: string) => void} use  a sharing link was typed: put the file's own address there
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
      const own = r.workbook ? ' · the link was replaced by the file\'s own address' : '';
      if (r.workbook) use(r.workbook);
      if (r.mine) {
        box.className = 'ok-line';
        box.append(icon('circle-check'), el('span', null, `Read in ${(r.ms / 1000).toFixed(1)}s · sheet ${r.sheet} · ${r.active} row${s(r.active)} of yours not finished, of ${r.mine}${own}`));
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

  return { chip, step, needs, stepBox, test, overlay: $overlay, open: () => !$overlay.hidden };
}
