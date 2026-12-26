/**
 * Task settings › Notify › Jira comments: what to be told about (the same
 * Windows / In the list flags as GitHub activity), the reply clock, who is
 * QA among the people on the user's tickets (read from Jira), the commands
 * of Fix / Reply, and whether Claude reads new comments. The comments
 * themselves show on the task cards (progress.js) and in the bell (activity.js).
 */

const KINDS = [
  { k: 'qaFail', icon: 'circle-alert', cls: 'k-comment', name: 'QA reports a failure', sub: 'Verify failed / not finished / blocked, on any environment' },
  { k: 'jiraAsk', icon: 'message-circle', cls: 'k-comment', name: 'Someone asks me something', sub: 'A question or a request for you, @mention or not; not when you are only cc' },
  { k: 'qaPass', icon: 'circle-check', cls: 'k-approve', name: 'QA passes', sub: 'Verify pass; a question in the same comment still counts as one' },
  { k: 'jiraMention', icon: 'bell', cls: 'k-comment', name: 'Someone mentions me, nothing asked', sub: 'An update or an FYI' },
];
const ROLES = [['', '—'], ['qa', 'QA'], ['planner', 'Planner'], ['decides', 'Decides'], ['requester', 'Requester'], ['dev', 'Dev']];

/**
 * @param {Object} ctx  helpers from app.js
 */
export function createComments(ctx) {
  const { api, el, icon } = ctx;
  const $ = (id) => document.getElementById(id);
  const $on = $('set-jc-on');
  const $every = $('set-jc-every');
  const $kinds = $('set-jc-kinds');
  const $hours = $('set-jc-hours');
  const $people = $('set-jc-people');
  const $find = $('set-jc-find');
  const $hits = $('set-jc-hits');
  const $state = $('set-jc-state');
  const $fix = $('set-jc-fix');
  const $reply = $('set-jc-reply');
  const $claude = $('set-jc-claude');
  const $reload = $('set-jc-reload');
  /** People shown: id → { name, n, role }. */
  let shown = new Map();
  let findTimer = 0;
  let findSeq = 0;

  function kindRows(a) {
    $kinds.replaceChildren(...KINDS.map((x) => {
      const tr = el('tr');
      const td = el('td');
      const tg = el('span', `tg ${x.cls}`);
      const ic = el('span', 'ic');
      ic.append(icon(x.icon));
      tg.append(ic, el('b', null, x.name));
      td.append(tg, el('span', 'sub', x.sub));
      tr.append(td);
      for (const part of ['notify', 'list']) {
        const c = el('td', 'c');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = a[part][x.k] !== false;
        cb.dataset.jc = `${part}.${x.k}`;
        cb.setAttribute('aria-label', `${x.name}: ${part === 'notify' ? 'Windows notification' : 'in the list'}`);
        c.append(cb);
        tr.append(c);
      }
      return tr;
    }));
  }

  function personRow(id, p) {
    const tr = el('tr');
    const td = el('td');
    td.append(el('span', 'pav', (p.name || '?').trim().charAt(0).toUpperCase() || '?'), el('b', null, p.name || id));
    const seen = el('td', 'tm', p.n ? `${p.n} ticket${p.n === 1 ? '' : 's'}` : 'added by you');
    const rc = el('td');
    const sel = el('select', 'field-input');
    sel.dataset.person = id;
    sel.setAttribute('aria-label', `What ${p.name || 'this person'} is to you`);
    for (const [v, label] of ROLES) {
      const o = el('option', null, label);
      o.value = v;
      if (v === (p.role || '')) o.selected = true;
      sel.append(o);
    }
    sel.addEventListener('change', () => { const x = shown.get(id); if (x) x.role = sel.value; });
    rc.append(sel);
    tr.append(td, seen, rc);
    return tr;
  }
  function paintPeople() {
    const list = [...shown.entries()];
    $people.replaceChildren(...list.map(([id, p]) => personRow(id, p)));
    if (!list.length) {
      const tr = el('tr');
      const td = el('td', 'tm', 'Nobody yet: the people who comment on your tickets show here after the first read.');
      td.colSpan = 3;
      tr.append(td);
      $people.append(tr);
    }
  }

  /** People seen on the user's tickets (the agent's last read) + those of the settings. */
  async function loadPeople(saved) {
    shown = new Map(saved.map((p) => [p.id, { name: p.name, n: 0, role: p.role }]));
    paintPeople();
    $state.textContent = '';
    try {
      const r = await api('/api/comments/people');
      const roles = new Map([...shown].map(([id, p]) => [id, p.role]));
      shown = new Map();
      for (const p of r.people || []) shown.set(p.id, { name: p.name, n: p.n, role: roles.has(p.id) ? roles.get(p.id) : p.role });
      for (const p of saved) if (!shown.has(p.id)) shown.set(p.id, { name: p.name, n: 0, role: p.role });
      paintPeople();
      $state.textContent = r.me ? `Your Jira account: ${r.me}.` : '';
    } catch (err) {
      $state.textContent = /409/.test(String(err.status || '')) || /Set up Jira/.test(err.message) ? 'Set up Jira first (Tasks and Jira tabs), save, then open this again.' : `Couldn't read them: ${err.message}`;
    }
  }

  $find.addEventListener('input', () => {
    clearTimeout(findTimer);
    const q = $find.value.trim();
    if (q.length < 2) { $hits.replaceChildren(); return; }
    findTimer = setTimeout(async () => {
      const seq = ++findSeq;
      try {
        const r = await api(`/api/comments/people?q=${encodeURIComponent(q)}`);
        if (seq !== findSeq) return;
        const list = (r.people || []).filter((p) => !shown.has(p.id));
        $hits.replaceChildren(...list.map((p) => {
          const b = el('button', 'btn btn-ghost');
          b.type = 'button';
          b.append(icon('plus'), el('span', null, p.name));
          b.addEventListener('click', () => {
            shown.set(p.id, { name: p.name, n: p.n || 0, role: 'qa' });
            paintPeople();
            b.remove();
          });
          return b;
        }));
        if (!list.length) $hits.append(el('span', 'hint', r.error || 'Nobody else by that name.'));
      } catch (err) {
        if (seq === findSeq) $hits.replaceChildren(el('span', 'hint', `Couldn't search: ${err.message}`));
      }
    }, 300);
  });

  $reload.addEventListener('click', async () => {
    $reload.disabled = true;
    $state.textContent = 'Reading the comments again…';
    try {
      await api('/api/comments/refresh', { method: 'POST' });
      const roles = [...shown].filter(([, p]) => p.role).map(([id, p]) => ({ id, name: p.name, role: p.role }));
      await loadPeople(roles);
    } catch (err) {
      $state.textContent = `Couldn't read them: ${err.message}`;
    } finally {
      $reload.disabled = false;
    }
  });

  /** "when Jira is refreshed (every N minutes)": N as the Jira tab shows it now. */
  function everyLabel(mins) {
    const n = Number(mins) || 5;
    $every.options[0].textContent = `when Jira is refreshed (every ${n === 60 ? 'hour' : n === 1 ? 'minute' : `${n} minutes`})`;
  }
  const $refresh = $('set-refresh');
  if ($refresh) $refresh.addEventListener('change', () => everyLabel($refresh.value));

  function settingsOpen(s) {
    const c = s.comments;
    $on.checked = c.on;
    everyLabel(s.refreshMinutes);
    $every.value = String(c.every || 0);
    kindRows(s.activity);
    $hours.value = String(c.replyHours);
    $fix.value = c.fix;
    $reply.value = c.reply;
    $claude.checked = c.claude;
    $find.value = '';
    $hits.replaceChildren();
    loadPeople(c.people);
  }
  function settingsCollect(s) {
    s.comments = {
      on: $on.checked,
      claude: $claude.checked,
      every: Number($every.value) || 0,
      replyHours: Number($hours.value) || 4,
      fix: $fix.value.trim(),
      reply: $reply.value.trim(),
      people: [...shown].filter(([, p]) => p.role).map(([id, p]) => ({ id, name: p.name, role: p.role })),
    };
    s.activity = { ...s.activity, notify: { ...s.activity.notify }, list: { ...s.activity.list } };
    for (const cb of $kinds.querySelectorAll('input[data-jc]')) {
      const [part, k] = cb.dataset.jc.split('.');
      s.activity[part][k] = cb.checked;
    }
  }

  return { hooks: { settingsOpen, settingsCollect } };
}
