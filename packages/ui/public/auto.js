/**
 * Auto: today's tickets, each in a background Claude session (core/auto.js,
 * agent/src/autoService.js). Here: the header button, the Auto popup (the
 * list, Approve | Auto per ticket, start / open its tab / stop) and Task
 * settings › Auto (the checklist, its presets, watching).
 *
 * The page never sends a command: only a ticket key and what to do with it.
 */

const STATE = {
  queued: ['Waiting to start', 'dim'],
  working: ['Working', 'run'],
  waiting: ['Waits for you', 'warn'],
  idle: ['Idle — look at its tab', 'warn'],
  planned: ['Planned · waits for the DEV lane', 'ok'],
  watching: ['DEV done · watching QA and review', 'ok'],
  stopped: ['Stopped', 'dim'],
  failed: ['Failed', 'err'],
  ended: ['Session ended — look at its tab', 'warn'],
  paused: ['Paused', 'warn'],
};
const STEP = { investigate: 'Investigating', implement: 'Code and DEV', qa: 'QA round', review: 'Review round', queued: '', stopped: '' };

/**
 * @param {Object} ctx
 */
export function createAuto(ctx) {
  const { api, el, icon, toast } = ctx;
  const $ = (id) => document.getElementById(id);
  const $btn = $('auto-btn');
  const $n = $('auto-btn-n');
  const $overlay = $('auto-overlay');
  const $modal = $overlay.querySelector('.modal-auto');
  const $panel = $('st-panel-auto');
  let info = null;
  let plan = [];
  let pollTimer = 0;
  /** Checklist from /api/settings (groups, presets, names). */
  let checklist = null;
  /** The settings the tab shows (from settingsOpen). */
  let shownAuto = null;

  // ------------------------------------------------------------ data

  async function load() {
    try {
      info = await api('/api/auto');
    } catch { info = null; }
    paintButton();
    if (!$overlay.hidden) paint();
    return info;
  }

  function paintButton() {
    const show = !!(info && (info.ready || info.tickets.length));
    $btn.hidden = !show;
    const waiting = info ? info.tickets.filter((t) => ['waiting', 'idle', 'ended', 'failed', 'paused'].includes(t.state)).length : 0;
    $n.hidden = !waiting;
    $n.textContent = String(waiting);
    $btn.classList.toggle('on', !!(info && info.on));
    $btn.title = info && info.on ? `Auto is running · ${info.tickets.length} ticket${info.tickets.length === 1 ? '' : 's'}${waiting ? ` · ${waiting} need${waiting === 1 ? 's' : ''} you` : ''}` : 'Auto: today\'s tickets in background Claude sessions';
  }

  async function post(path, body, what) {
    try {
      const r = await api(path, { method: 'POST', body: JSON.stringify(body) });
      if (r && r.tickets) { info = r; paintButton(); paint(); } else await load();
      return r;
    } catch (e) {
      toast(`${what ? `${what}: ` : ''}${e.message || e}`, 'warn');
      await load();
      return null;
    }
  }

  // ------------------------------------------------------------ popup

  function open() {
    $overlay.hidden = false;
    paint();
    load();
    api('/api/plan').then((p) => { plan = (p && p.items) || []; paint(); }).catch(() => { plan = []; });
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (!$overlay.hidden && document.visibilityState === 'visible') load(); }, 4000);
    $overlay.ownerDocument.addEventListener('keydown', onKey, true);
  }
  function close() {
    $overlay.hidden = true;
    clearInterval(pollTimer);
    $overlay.ownerDocument.removeEventListener('keydown', onKey, true);
  }
  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  }
  $overlay.addEventListener('mousedown', (e) => { if (e.target === $overlay) close(); });
  $btn.addEventListener('click', open);

  function btn(cls, iconName, label, title, onClick) {
    const b = el('button', `btn ${cls} btn-sm`);
    b.type = 'button';
    if (iconName) b.append(icon(iconName));
    if (label) b.append(el('span', null, label));
    if (title) b.title = title;
    b.addEventListener('click', async () => { b.disabled = true; try { await onClick(b); } finally { b.disabled = false; } });
    return b;
  }

  function paint() {
    // The popup is rebuilt every few seconds: what is being typed in "Add a ticket" stays.
    const was = $modal.querySelector('.au-form input');
    const kept = was ? { value: was.value, focus: document.activeElement === was, a: was.selectionStart, b: was.selectionEnd, mode: ($modal.querySelector('.au-form select') || {}).value } : null;
    const head = el('div', 'pl-head');
    head.append(icon('bot', 'modal-icon'), el('h2', null, 'Auto'));
    if (info) head.append(el('span', 'pl-date', info.tickets.length ? `${info.tickets.length} ticket${info.tickets.length === 1 ? '' : 's'}` : ''));
    head.append(el('span', 'grow'));
    if (info) {
      const sw = el('label', 'toggle au-run');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!info.on;
      cb.addEventListener('change', () => post('/api/auto/edit', { on: cb.checked }, 'Auto'));
      sw.append(cb, el('span', null, info.on ? 'Running' : 'Run'));
      sw.title = 'On: csm starts the tickets, sends each next step when its session is idle and watches QA and review. Off: nothing starts by itself.';
      head.append(sw);
    }
    const x = el('button', 'icon-btn');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.append(icon('x'));
    x.addEventListener('click', close);
    head.append(x);

    const body = el('div', 'au-body');
    if (!info) {
      body.append(el('p', 'hint', 'Reading…'));
    } else {
      const c = info.claude || {};
      if (!c.auto) {
        const box = el('div', 'au-warn');
        box.append(icon('circle-alert'));
        const why = c.state === 'none' ? 'Claude Code is not installed on this computer.'
          : c.state === 'signedout' ? 'Claude Code is not signed in.'
            : c.shim ? 'Auto needs the native Claude Code install (the npm one runs through cmd.exe).'
              : `Auto needs Claude Code 2.1.233 or newer${c.version ? ` (this is ${c.version})` : ''}.`;
        box.append(el('span', null, `${why} Nothing starts until then.`));
        if (ctx.claude) box.append(btn('btn-ghost', null, 'Claude Code…', null, () => ctx.claude.openDialog()));
        body.append(box);
      }
      if (!info.ready) body.append(el('p', 'au-warn-line', 'Set the task command in Task settings › Tasks first: Auto runs it with --auto.'));
      if (info.error && info.error.text) body.append(el('p', 'au-err-line', `Last error: ${info.error.key ? `${info.error.key}: ` : ''}${info.error.text}`));
      const lane = el('div', 'au-lanes');
      const prep = info.tickets.filter((t) => t.step === 'investigate' && ['working', 'waiting', 'idle', 'paused'].includes(t.state)).length;
      lane.append(icon('layers'), el('span', null, `DEV lane: ${info.devLane || 'free'} · preparing: ${prep}`));
      body.append(lane);
      if (!info.tickets.length) {
        body.append(el('p', 'hint au-empty', 'No ticket yet. Add the ones Claude may work on today — each gets its own background session in its own tab of the csm-auto window.'));
      }
      const list = el('div', 'au-list');
      for (const t of info.tickets) list.append(row(t));
      body.append(list);
      body.append(addBox());
    }

    const foot = el('div', 'pl-foot');
    foot.append(icon('shield-check'), el('span', 'grow', 'Sessions run in Claude’s auto mode with csm’s guard — never with permissions skipped. What other people write (QA, reviewers) ends on one approval card per round.'));
    const set = el('button', 'btn btn-link btn-sm');
    set.type = 'button';
    set.textContent = 'Checklist…';
    set.addEventListener('click', () => { close(); ctx.openSettings('auto'); });
    foot.append(set);
    $modal.replaceChildren(head, body, foot);
    const now = $modal.querySelector('.au-form input');
    if (kept && now) {
      now.value = kept.value;
      const sel = $modal.querySelector('.au-form select');
      if (sel && kept.mode) sel.value = kept.mode;
      if (kept.focus) { now.focus(); try { now.setSelectionRange(kept.a, kept.b); } catch { /* fine */ } }
    }
  }

  function row(t) {
    const r = el('div', `au-row st-${t.state}`);
    const top = el('div', 'au-top');
    top.append(el('span', 'au-key', t.key));
    top.append(el('span', 'au-sum', t.summary || ''));
    if (t.status) top.append(el('span', 'au-status', t.status));
    const [label, cls] = STATE[t.state] || [t.state, 'dim'];
    const line = el('div', 'au-line');
    const chip = el('span', `au-chip ${cls}`);
    if (t.state === 'working') chip.append(icon('loader', 'spin'));
    chip.append(el('span', null, `${STEP[t.step] && t.state === 'working' ? `${STEP[t.step]} · ` : ''}${label}`));
    line.append(chip);
    if (t.rounds) line.append(el('span', 'au-note', `${t.rounds} round${t.rounds === 1 ? '' : 's'}`));
    const note = t.note || (t.result && t.result.note) || '';
    if (note) line.append(el('span', 'au-note', note));
    if (t.live && t.live.waitingFor && t.state === 'waiting') line.append(el('span', 'au-note', t.live.waitingFor));

    const acts = el('div', 'au-acts');
    const seg = el('span', 'au-mode');
    for (const m of ['auto', 'approve']) {
      const b = el('button', m === t.mode ? 'on' : '', m === 'auto' ? 'Auto' : 'Approve');
      b.type = 'button';
      b.title = m === 'auto' ? 'Does what is ticked in the checklist without asking' : 'Asks before every step';
      b.addEventListener('click', () => { if (m !== t.mode) post('/api/auto/edit', { mode: { key: t.key, mode: m } }, t.key); });
      seg.append(b);
    }
    acts.append(seg);
    if (t.start) {
      const again = t.state !== 'queued' && t.state !== 'planned';
      const label = t.state === 'planned' ? 'Code it now' : again ? 'Start again' : 'Start';
      const what = { investigate: 'the investigation', implement: 'the DEV step (code, DEV, comment)', qa: 'a QA round', review: 'a review round' }[t.start];
      acts.append(btn('btn-primary', 'play', label, `Send ${what} now${t.start === 'implement' ? ' — the DEV lane takes one ticket at a time' : ''}`, () => post('/api/auto/start', { key: t.key }, t.key)));
    }
    if (t.sessionId) acts.append(btn('btn-ghost', 'app-window', 'Open', 'Its tab in the csm-auto window (claude attach)', () => post('/api/auto/tab', { key: t.key }, t.key)));
    if (['working', 'waiting', 'idle', 'paused'].includes(t.state)) acts.append(btn('btn-ghost', 'ban', 'Stop', 'Stop its session (the conversation is kept)', () => post('/api/auto/stop', { key: t.key }, t.key)));
    acts.append(btn('btn-ghost au-x', 'x', null, 'Take it off today\'s Auto list', async () => {
      if (t.sessionId && ['working', 'waiting'].includes(t.state) && !window.confirm(`${t.key} is ${t.state}. Stop its session and take it off the list?`)) return;
      await post('/api/auto/edit', { remove: [t.key] }, t.key);
    }));
    r.append(top, line, acts);
    return r;
  }

  function addBox() {
    const box = el('div', 'au-add');
    box.append(el('div', 'field-label', 'Add a ticket'));
    const have = new Set(info.tickets.map((t) => t.key));
    const fromPlan = plan.filter((p) => p.key && !have.has(p.key) && !p.parent);
    if (fromPlan.length) {
      const chips = el('div', 'au-chips');
      for (const p of fromPlan.slice(0, 20)) {
        const b = el('button', 'au-pick');
        b.type = 'button';
        b.append(icon('plus'), el('b', null, p.key), el('span', null, (p.issue && p.issue.summary) || p.summary || ''));
        b.title = 'From today\'s plan';
        b.addEventListener('click', () => post('/api/auto/edit', { add: [{ key: p.key, mode: 'auto' }] }, p.key));
        chips.append(b);
      }
      box.append(chips);
    }
    const f = el('form', 'au-form');
    const inp = el('input', 'field-input');
    inp.placeholder = 'ABC-123';
    inp.spellcheck = false;
    inp.setAttribute('aria-label', 'Ticket key');
    const mode = el('select', 'field-input');
    for (const [v, l] of [['auto', 'Auto'], ['approve', 'Approve']]) { const o = el('option', null, l); o.value = v; mode.append(o); }
    const add = el('button', 'btn btn-ghost btn-sm');
    add.type = 'submit';
    add.append(icon('plus'), el('span', null, 'Add'));
    f.append(inp, mode, add);
    f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = inp.value.trim().toUpperCase();
      if (!key) return;
      const r = await post('/api/auto/edit', { add: [{ key, mode: mode.value }] }, key);
      if (r && !r.tickets.some((t) => t.key === key)) toast(`${key} is not a key of your projects (Task settings › Tasks) or the list is full (${info.max}).`, 'warn');
      else {
        // the popup was painted again meanwhile (it keeps what was typed): clear the box shown now
        const shown = $modal.querySelector('.au-form input');
        for (const x of new Set([inp, shown])) if (x) x.value = '';
      }
    });
    box.append(f);
    return box;
  }

  // ------------------------------------------------------------ Task settings › Auto

  function presetOf(items) {
    if (!checklist) return 'custom';
    for (const [p, ids] of Object.entries(checklist.presets)) {
      if (checklist.groups.every((g) => g.items.every((i) => !!items[i.id] === ids.includes(i.id)))) return p;
    }
    return 'custom';
  }

  function paintTab() {
    if (!$panel) return;
    if (!checklist || !shownAuto) { $panel.replaceChildren(el('p', 'hint', 'Reading…')); return; }
    const a = shownAuto;
    const sec = el('section', 'set-sec');
    const h = el('h3');
    h.append(icon('bot'), document.createTextNode(' Auto'));
    sec.append(h);
    sec.append(el('p', 'desc', 'Tickets set to Auto (the Auto button in the header) do what is ticked without asking; Claude asks the rest in the ticket’s tab. Tickets set to Approve ask everything. Sessions run in Claude’s auto mode with csm’s guard, which keeps each one to its ticket.'));
    const bar = el('div', 'au-presets');
    bar.append(el('span', 'field-label', 'Start from'));
    const seg = el('span', 'au-mode');
    const cur = presetOf(a.items);
    for (const p of Object.keys(checklist.presets)) {
      const b = el('button', p === cur ? 'on' : '', checklist.names[p]);
      b.type = 'button';
      b.addEventListener('click', () => {
        for (const g of checklist.groups) for (const i of g.items) a.items[i.id] = checklist.presets[p].includes(i.id);
        paintTab();
        $panel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      seg.append(b);
    }
    bar.append(seg);
    const n = Object.values(a.items).filter(Boolean).length;
    const total = checklist.groups.reduce((x, g) => x + g.items.length, 0);
    bar.append(el('span', 'au-count', `${cur === 'custom' ? 'Custom · ' : ''}${n} of ${total} ticked`));
    sec.append(bar);
    for (const g of checklist.groups) {
      const gh = el('div', 'au-grp');
      gh.append(el('b', null, g.label), el('span', 'au-src', g.src));
      sec.append(gh);
      for (const it of g.items) {
        const l = el('label', 'toggle au-item');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = !!a.items[it.id];
        cb.dataset.auto = it.id;
        cb.addEventListener('change', () => { a.items[it.id] = cb.checked; paintCount(); });
        l.append(cb, el('span', null, it.label));
        sec.append(l);
      }
      if (g.card) {
        const lock = el('div', 'au-lock');
        lock.append(icon('shield-check'), el('span', null, g.id === 'qa'
          ? 'The push, DEV, the replies and the “fixed” @QA comment: one card per round — you approve, and csm’s guard asks once more for the push.'
          : 'One push, the replies, resolving, asking the reviewers again: one card per round — you approve.'));
        sec.append(lock);
      }
    }
    const w = el('div', 'au-grp');
    w.append(el('b', null, 'Watching and sessions'));
    sec.append(w);
    const chk = (key, label) => {
      const l = el('label', 'toggle au-item');
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!a[key];
      cb.addEventListener('change', () => { a[key] = cb.checked; });
      l.append(cb, el('span', null, label));
      return l;
    };
    const num = (key, label, min, max, after) => {
      const l = el('label', 'au-item au-num');
      const inp = el('input', 'field-input');
      inp.type = 'number';
      inp.min = String(min);
      inp.max = String(max);
      inp.value = String(a[key]);
      inp.addEventListener('input', () => { const v = Math.round(Number(inp.value)); if (v >= min && v <= max) a[key] = v; });
      l.append(el('span', null, label), inp, el('span', null, after));
      return l;
    };
    sec.append(
      chk('watch', 'Watch Auto tickets once the DEV result is in: a QA round when QA fails one, a review round when its PR has comments to answer'),
      chk('mentionHours', '@mention people Mon–Fri 09:00–18:00 only (else the next morning)'),
      num('maxRounds', 'Stop a loop after', 1, 9, 'fix rounds, and tell me'),
      num('prepAtOnce', 'Prepare up to', 1, 4, 'tickets at once (the DEV lane always takes one)'),
      chk('showTab', 'Open a ticket’s tab in the csm-auto window when it starts a step (off: only when it waits for you)'),
      chk('waitWhileUsed', 'Wait while I use a ticket’s conversation (prompted in the last 10 minutes)'),
    );
    const dl = el('label', 'field-label', 'Other domains links may point to');
    const dom = el('input', 'field-input');
    dom.value = (a.domains || []).join(', ');
    dom.placeholder = 'example.com';
    dom.spellcheck = false;
    dom.addEventListener('input', () => { a.domains = dom.value.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean); });
    sec.append(dl, dom, el('p', 'hint', 'Always allowed: the Jira site, github.com and the staging sheet’s host. A comment or PR text with a link anywhere else is refused by the guard.'));
    const never = el('div', 'au-never');
    never.append(el('b', null, 'Never, whatever is ticked: '), document.createTextNode('push or merge into the release branch · release deploys · force-push · deleting a Jira issue · creating one without asking · another ticket’s Jira issue, branch or PR · links outside the allowed domains · claude.ai connectors · writes to tools named after the release environment · changing csm’s own files.'));
    sec.append(never);
    const sec2 = el('div', 'secure');
    sec2.append(icon('shield-check'), el('span', null, 'Kept in ~/.claude/csm-settings.json. Each step writes the ticket’s file (~/.claude/csm-auto/tickets) that the skills and the guard read; the skills append what they did to results.jsonl.'));
    sec.append(sec2);
    $panel.replaceChildren(sec);
    function paintCount() {
      const c = presetOf(a.items);
      const k = Object.values(a.items).filter(Boolean).length;
      bar.querySelector('.au-count').textContent = `${c === 'custom' ? 'Custom · ' : ''}${k} of ${total} ticked`;
      for (const b of seg.children) b.classList.toggle('on', Object.keys(checklist.presets)[[...seg.children].indexOf(b)] === c);
    }
  }

  function loadChecklist() {
    if (checklist) return Promise.resolve(checklist);
    return api('/api/settings').then((r) => { checklist = r.autoChecklist || null; return checklist; }).catch(() => null);
  }

  const hooks = {
    settingsOpen(s) {
      shownAuto = JSON.parse(JSON.stringify(s.auto || {}));
      if (!shownAuto.items) shownAuto.items = {};
      paintTab();
      loadChecklist().then(() => paintTab());
    },
    settingsCollect(s) {
      if (shownAuto) s.auto = JSON.parse(JSON.stringify(shownAuto));
    },
    settingsSaved() { load(); },
  };

  // Poll while the page is visible: the button's count of tickets that need the user.
  load();
  setInterval(() => { if (document.visibilityState === 'visible' && $overlay.hidden) load(); }, 20_000);

  return { hooks, open, close, load, info: () => info };
}
