/**
 * Select tasks: tick several task cards of the Tasks layout and do one thing
 * for all of them — post their release PRs for review, ask QA to test them,
 * merge them into an environment, copy where they are, watch them. Opening
 * each conversation in turn for that took most of a deploy eve.
 *
 * The page sends keys and choices only; the agent checks every ticket and
 * builds the one command (agent/src/batchService.js).
 */
import { when } from './deploys.js';

const s = (n) => (n === 1 ? '' : 's');
const localDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/**
 * One task's line for a report: status, commits + deploys, its PRs.
 * @param {any} g  { rk, t } @param {string} master @param {number} [now]
 */
export function statusLine(g, master, now = Date.now()) {
  const t = g.t || {};
  const out = [];
  if (t.issue && t.issue.status) out.push(t.issue.status);
  for (const c of (t.deploy && t.deploy.cells) || []) {
    const n = c.commits && c.commits.total ? ` ${c.commits.have}/${c.commits.total} commits` : '';
    if (c.state === 'on') out.push(`${c.env} ✓${n}${c.at ? ` ${when(c.at, now)}` : ''}`);
    else if (c.state === 'behind') out.push(`${c.env}${n}, not all there`);
    else if (c.state === 'run') out.push(`${c.env} deploying`);
    else if (c.state === 'wait' && !c.release) out.push(`${c.env} merged, not deployed`);
    else if (c.state === 'fail') out.push(`${c.env} deploy failed`);
    else if (c.state === 'gone') out.push(`${c.env} removed by a reset`);
  }
  for (const p of (t.prs || []).filter((x) => x.base === master && x.state === 'OPEN' && !x.via)) {
    const n = (p.approvedBy || []).length;
    out.push(`${p.repo.split('/').pop()} #${p.number} ${p.isDraft ? 'draft' : 'open'}${n ? `, ${n} approval${s(n)}` : ''}`);
  }
  return `${g.rk}  ${(t.issue && t.issue.summary) || ''}\n  ${out.join(' · ') || 'nothing known yet'}`;
}

/** The quick picks: which of the shown tasks each one ticks. */
export const PICKS = [
  { id: 'due', label: 'Due tomorrow', test: (g, o) => !!(g.t.due && g.t.due.date === localDay(o.now + 86400_000)) },
  { id: 'ready', label: 'Ready', test: (g, o) => o.ready.includes(String((g.t.issue && g.t.issue.status) || '').toLowerCase()) },
  { id: 'on', label: 'On it', test: (g, o) => !!o.env && ((g.t.deploy && g.t.deploy.cells) || []).some((c) => c.env === o.env && ['on', 'behind', 'run', 'wait'].includes(c.state)) },
  { id: 'all', label: 'All shown', test: () => true },
];

/**
 * @param {Object} h  helpers of tasks.js: api, el, icon, toast, load, closeMenu,
 *   info(), rerender(), master(), runStep(g, step, button), openPop(btn, build),
 *   placement(), placedWhere(), doneOpening(), skipPerms(), changed(on), overlay
 */
export function createBatch(h) {
  const { api, el, icon, toast } = h;
  let mode = false;
  const picked = new Set();
  /** The task groups on screen (rk -> { g, sec, box }), in order. */
  let shown = new Map();
  let bar = null;
  let strip = null;

  const envs = () => ((h.info().deploys && h.info().deploys.envs) || []).filter((e) => !e.release);
  /** Where QA tests: the last environment before the release. */
  const testEnv = () => envs().slice(-1)[0] || null;
  const readyNames = () => ((h.info().statusKinds && h.info().statusKinds.ready) || []);
  const pickOpts = () => ({ now: Date.now(), ready: readyNames().map((x) => x.toLowerCase()), env: testEnv() && testEnv().name });
  const canPick = (g) => !!(g.t && !g.t.finished);
  const chosen = () => [...shown.values()].map((x) => x.g).filter((g) => picked.has(g.rk));

  function setMode(on) {
    mode = !!on;
    if (!mode) picked.clear();
    h.changed(mode);
  }
  function btn(cls, ic, label, onClick, title) {
    const b = el('button', `btn ${cls}`);
    b.type = 'button';
    if (ic) b.append(icon(ic));
    b.append(el('span', null, label));
    if (title) b.title = title;
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
    return b;
  }

  // -------------------------------------------------------- in the list

  /** A render starts: the strip on top of the list (null: mode off). */
  function begin() {
    shown = new Map();
    bar = null;
    strip = null;
    if (!mode) return null;
    strip = el('div', 'pick-strip');
    return strip;
  }
  /** A task card: its checkbox, before the key. */
  function decorate(g, sec) {
    if (!mode || !canPick(g)) return;
    const box = el('input', 'task-check');
    box.type = 'checkbox';
    box.checked = picked.has(g.rk);
    box.setAttribute('aria-label', `Select ${g.rk}`);
    box.addEventListener('click', (e) => e.stopPropagation());
    box.addEventListener('change', () => { if (box.checked) picked.add(g.rk); else picked.delete(g.rk); paint(); });
    const line = sec.querySelector('.task-line');
    if (line) line.prepend(box);
    shown.set(g.rk, { g, sec, box });
  }
  /** A render ends: the bar at the bottom of the list. */
  function end(list) {
    if (!mode) return;
    // Tasks a filter hides now are not acted on: they are no longer ticked.
    for (const k of [...picked]) if (!shown.has(k)) picked.delete(k);
    bar = el('div', 'task-selbar');
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', 'Selected tasks');
    list.append(bar);
    paint();
  }

  function paint() {
    for (const [k, x] of shown) {
      x.box.checked = picked.has(k);
      x.sec.classList.toggle('picked', picked.has(k));
    }
    if (strip) {
      const o = pickOpts();
      const kids = [icon('check-check'), el('b', null, 'Select tasks')];
      for (const p of PICKS) {
        if (p.id === 'ready' && !o.ready.length) continue;
        if (p.id === 'on' && !o.env) continue;
        const keys = [...shown.values()].filter((x) => p.test(x.g, o)).map((x) => x.g.rk);
        const c = el('button', 'chip', `${p.id === 'ready' ? readyNames()[0] : p.id === 'on' ? `On ${o.env}` : p.label} (${keys.length})`);
        c.type = 'button';
        c.disabled = !keys.length;
        c.setAttribute('aria-pressed', String(keys.length > 0 && keys.length === picked.size && keys.every((k) => picked.has(k))));
        c.addEventListener('click', () => { picked.clear(); for (const k of keys) picked.add(k); paint(); });
        kids.push(c);
      }
      kids.push(el('span', 'grow'), btn('btn-ghost', 'x', 'Done', () => { setMode(false); h.rerender(); }, 'Leave Select tasks'));
      strip.replaceChildren(...kids);
    }
    if (!bar) return;
    const n = picked.size;
    const cnt = el('span', 'cnt', n ? `${n} task${s(n)} selected` : 'Tick the tasks to work on');
    cnt.setAttribute('aria-live', 'polite');
    const env = testEnv();
    const acts = [
      btn('btn-primary', 'send', 'Post PRs…', () => postDialog(), `Post their PRs to ${h.master()} for review, with one command`),
      ...(env ? [
        btn('btn-ghost', 'user-check', 'Ask QA…', () => askDialog(), 'Ask QA to test them'),
        btn('btn-ghost', 'git-merge', `Merge to ${env.name}…`, () => mergeDialog(), `Merge the ones ${env.name} lacks work of, each in its own conversation`),
      ] : []),
      btn('btn-ghost', 'chevron-down', 'More', (b) => h.openPop(b, moreMenu)),
      btn('btn-ghost', null, 'Clear', () => { picked.clear(); paint(); }),
    ];
    for (const b of acts) b.disabled = !n;
    const more = el('span', 'more-wrap');
    more.append(acts[acts.length - 2]);
    bar.replaceChildren(cnt, el('span', 'grow'), ...acts.slice(0, -2), more, acts[acts.length - 1]);
  }

  function moreMenu() {
    const m = el('div', 'task-menu batch-more');
    m.setAttribute('role', 'menu');
    const item = (ic, t, sub, run) => {
      const b = el('button', 'mi');
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.append(icon(ic), el('span', null, t), el('small', null, sub));
      b.addEventListener('click', (e) => { e.stopPropagation(); h.closeMenu(); run(); });
      m.append(b);
    };
    item('copy', 'Copy status', 'Status, commits and deploys, PRs: a line each, to paste', copyStatus);
    const ready = readyNames()[0];
    if (ready) {
      const all = chosen().every((g) => g.t.watched);
      item('bell', all ? 'Stop watching' : `Watch: tell me when they are ${ready}`, all ? 'They are watched now' : 'One notification each, with Post PR', () => watch(!all));
    }
    return m;
  }

  async function copyStatus() {
    const text = chosen().map((g) => statusLine(g, h.master())).join('\n');
    try { await navigator.clipboard.writeText(text); toast(`Status of ${picked.size} task${s(picked.size)} copied.`, 'ok'); } catch { toast("Couldn't copy it: the clipboard refused.", 'err'); }
  }

  async function watch(on) {
    const keys = chosen().map((g) => g.rk);
    try {
      const r = await api('/api/batch/watch', { method: 'POST', body: JSON.stringify({ keys, on }) });
      const n = keys.length - (r.ready || []).length;
      toast(on ? `${n ? `Watching ${n} task${s(n)}` : 'Nothing to watch'}${r.ready.length ? ` · already past it: ${r.ready.join(', ')}` : ''}.` : `Stopped watching ${keys.length} task${s(keys.length)}.`, 'ok');
      await h.load();
      h.rerender();
    } catch (err) { toast(`Couldn't change it: ${err.message}`, 'err'); }
  }

  // ------------------------------------------------------------ dialogs

  const $overlay = h.overlay;
  const $form = $overlay.querySelector('form');
  let keyDoc = null;
  let onSubmit = null;
  let serial = 0;
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
  function close() {
    serial += 1;
    $overlay.hidden = true;
    $form.replaceChildren();
    onSubmit = null;
    if (keyDoc) keyDoc.removeEventListener('keydown', onKey, true);
    keyDoc = null;
  }
  $overlay.addEventListener('click', (e) => { if (e.target === $overlay) close(); });
  $form.addEventListener('submit', (e) => { e.preventDefault(); if (onSubmit) onSubmit(); });

  function dialog(ic, title, body, submitIcon) {
    h.closeMenu();
    const head = el('div', 'modal-head');
    head.append(icon(ic, 'modal-icon modal-icon-accent'), el('h2', null, title));
    const err = el('div', 'new-error');
    err.setAttribute('role', 'alert');
    err.hidden = true;
    const acts = el('div', 'modal-actions');
    const go = el('button', 'btn btn-primary');
    go.type = 'submit';
    const label = el('span');
    if (submitIcon) go.append(icon(submitIcon), label);
    acts.append(btn('btn-ghost', null, submitIcon ? 'Cancel' : 'Close', close));
    if (submitIcon) acts.append(go);
    $form.replaceChildren(head, ...body, err, acts);
    $form.setAttribute('aria-label', title);
    $overlay.hidden = false;
    if (!keyDoc) { keyDoc = $overlay.ownerDocument; keyDoc.addEventListener('keydown', onKey, true); }
    return { go, label: (t) => { label.textContent = t; }, error: (m) => { err.textContent = m || ''; err.hidden = !m; } };
  }

  function gateChip(g) {
    const x = el('span', `gate ${g.cls}`);
    if (g.icon) x.append(icon(g.icon));
    x.append(el('span', null, `${g.text}${g.at ? ` ${when(g.at)}` : ''}`));
    return x;
  }
  /** The ticket rows of a dialog, from the agent's gates. */
  function rows(items, onChange) {
    const list = el('div', 'sb-list');
    // What can go first, then what can be ticked, then the rest.
    const rank = (x) => (x.tick ? 0 : x.ok ? 1 : 2);
    for (const it of [...items].sort((a, b) => rank(a) - rank(b))) {
      it.on = it.tick;
      const box = el('div', `sb-task${it.ok ? '' : ' off'}`);
      const head = el('label', 'sb-head');
      const c = el('input');
      c.type = 'checkbox';
      c.checked = it.on;
      c.disabled = !it.ok;
      c.setAttribute('aria-label', it.key);
      c.addEventListener('change', () => { it.on = c.checked; onChange(); });
      const sum = el('span', 'sum', it.summary);
      sum.title = it.summary;
      head.append(c, el('b', null, it.key), sum);
      if (it.note) head.append(el('span', 'st', it.note));
      const gates = el('div', 'gates');
      for (const g of it.gates) gates.append(gateChip(g));
      box.append(head, gates);
      list.append(box);
    }
    return list;
  }
  function option(type, name, checked, text, sub) {
    const l = el('label', 'dl-opt');
    const i = el('input');
    i.type = type;
    i.name = name;
    i.checked = checked;
    const t = el('span', null, text);
    if (sub) t.append(typeof sub === 'string' ? el('small', null, sub) : sub);
    l.append(i, t);
    return { l, i, t };
  }
  const sec = (t) => el('div', 'dl-sec', t);

  /** "Run in": a new conversation, or the one the last batch ran in. */
  function runIn(d, name) {
    const fresh = option('radio', 'batch-run', true, `A new conversation “${name}”`, d.folder ? `in ${d.folder}` : 'No folder known yet: start a task in its repository first');
    const nodes = [sec('Run in'), fresh.l];
    let last = null;
    if (d.last) {
      last = option('radio', 'batch-run', false, `“${d.last.title}”`, d.last.live ? 'Open now: csm switches to it and copies the command to paste there' : `Used ${when(d.last.at)}: resumed with the command`);
      nodes.push(last.l);
    }
    return { nodes, value: () => (last && last.i.checked ? 'last' : 'new'), inputs: [fresh.i, last && last.i].filter(Boolean) };
  }

  /** The command the agent would run for these choices, kept in step with the dialog. */
  function preview(get, onAnswer) {
    const box = el('div', 'dl-cmd');
    let timer = 0;
    let asked = 0;
    const run = () => {
      clearTimeout(timer);
      onAnswer(null);
      timer = setTimeout(async () => {
        const mine = ++asked;
        let r;
        try { r = await api('/api/batch/preview', { method: 'POST', body: JSON.stringify(get()) }); } catch (err) { r = { command: null, error: err.message }; }
        if (mine !== asked) return;
        box.textContent = r.command || r.error || '';
        box.title = r.command || '';
        box.classList.toggle('bad', !r.command);
        onAnswer(r);
      }, 150);
    };
    return { box, run };
  }

  async function start(body, command, last) {
    let copied = false;
    const live = body.run === 'last' && last && last.live;
    if (live) { try { await navigator.clipboard.writeText(command); copied = true; } catch { /* no clipboard here */ } }
    const r = await api('/api/batch/start', { method: 'POST', body: JSON.stringify({ ...body, skipPermissions: h.skipPerms(), ...(await h.placement()) }) });
    close();
    if (live || ['focused', 'flashed', 'running'].includes(r.action)) toast(`Switched to “${r.title || last.title}”. ${copied ? 'The command is copied: paste it there (Ctrl+V) and press Enter.' : `Type ${command} there.`}`, copied ? 'ok' : 'warn');
    else toast(`Started with ${r.command || r.firstCommand || command}${r.placing ? ` — ${h.placedWhere()}` : ''}.`, 'ok');
    if (r.action === 'focused' || r.action === 'launched' || r.action === 'launch') h.doneOpening();
  }

  /** What both command dialogs share: read the gates, show them, run the command. */
  async function commandDialog(o) {
    const mine = ++serial;
    const keys = o.keys;
    dialog(o.icon, o.title, [el('p', 'sx-sum', `Checking ${keys.length} ticket${s(keys.length)}…`)], null);
    let d;
    try {
      d = await api('/api/batch/info', { method: 'POST', body: JSON.stringify({ action: o.action, keys, ...o.extra() }) });
    } catch (err) {
      if (mine === serial) { close(); toast(`Couldn't check them: ${err.message}`, 'err'); }
      return;
    }
    if (mine !== serial) return; // closed, or another one opened meanwhile
    const ticked = () => d.items.filter((x) => x.on);
    const sum = el('p', 'sx-sum');
    let ready = null;
    let ui = null;
    const run = runIn(d, o.session);
    const body = () => ({ action: o.action, keys: ticked().map((x) => x.key), run: run.value(), ...o.extra() });
    const pv = preview(body, (r) => { ready = r; if (o.answered) o.answered(r); paintGo(); });
    const list = rows(d.items, () => change());
    const paintGo = () => {
      const n = ticked().length;
      ui.go.disabled = !n || !ready || !ready.command;
      ui.label(o.go(n));
      sum.textContent = `${n} of ${d.items.length} ticked${o.sum ? `. ${o.sum}` : ''}`;
    };
    const change = () => { if (o.changed) o.changed(d, ticked()); pv.run(); paintGo(); };
    ui = dialog(o.icon, o.title, [sum, ...(o.top ? o.top(() => commandDialog(o)) : []), list, ...o.body(change), ...run.nodes, pv.box], o.submitIcon);
    if (d.error) ui.error(`GitHub: ${d.error}`);
    for (const i of run.inputs) i.addEventListener('change', change);
    onSubmit = async () => {
      if (ui.go.disabled) return;
      ui.go.disabled = true;
      ui.error(null);
      try { await start(body(), ready.command, d.last); } catch (err) { ui.error(err.message); paintGo(); }
    };
    change();
  }

  /** Post their release PRs for review. */
  function postDialog(only) {
    const day = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const rebase = option('checkbox', 'batch-rebase', true, '', `In each task's worktree, then pushed and CI waited for. A conflict stops that ticket and leaves the others going.`);
    const label = el('span', 't');
    rebase.t.prepend(label);
    const link = el('input', 'field-input');
    link.type = 'text';
    link.spellcheck = false;
    link.placeholder = 'Paste the link of the thread';
    link.setAttribute('aria-label', 'Link of the thread');
    const read = el('span', 'th-read');
    const sub = el('small');
    sub.append(link, read);
    const thread = option('radio', 'batch-where', true, 'Reply in a thread', sub);
    const room = option('radio', 'batch-where', false, 'A new post in the room', 'Each PR opens its own review thread');
    let takesWhere = true;
    const where = () => (room.i.checked ? 'room' : 'thread');
    link.addEventListener('focus', () => { if (!thread.i.checked) { thread.i.checked = true; thread.i.dispatchEvent(new Event('change')); } });
    commandDialog({
      action: 'post', keys: only || chosen().map((g) => g.rk), icon: 'send', submitIcon: 'send', session: `PR posts · ${day}`,
      title: `Post the PRs to ${h.master()} for review`,
      sum: 'Claude checks each one again, then shows every post for one OK before it sends.',
      extra: () => ({ rebase: rebase.i.checked && !rebase.i.disabled, ...(takesWhere ? { where: where(), thread: link.value } : {}) }),
      go: (n) => `Draft ${n} post${s(n)}`,
      body: (change) => {
        for (const i of [rebase.i, thread.i, room.i]) i.addEventListener('change', change);
        link.addEventListener('input', change);
        return [sec('Before posting'), rebase.l, sec('Where'), thread.l, room.l];
      },
      changed: (d, ticked) => {
        const n = ticked.reduce((m, x) => m + (x.behind || 0), 0);
        rebase.i.disabled = !n || !d.takes.rebase;
        link.disabled = !d.takes.where;
        thread.i.disabled = !d.takes.where;
        room.i.disabled = !d.takes.where;
        takesWhere = d.takes.where;
        label.textContent = !d.takes.rebase ? 'Rebase: the command has no {rebase} (Task settings › Deploys)' : n ? `Rebase the ${n} branch${n === 1 ? '' : 'es'} behind ${h.master()}` : `Rebase on ${h.master()}: none of them is behind`;
      },
      answered: (r) => {
        if (!r) return;
        if (!takesWhere) { read.className = 'th-read'; read.textContent = 'The command has no {where} (Task settings › Deploys): it asks you'; return; }
        const typed = where() === 'thread' && link.value.trim();
        read.className = `th-read${typed ? (r.thread ? ' ok' : ' bad') : ''}`;
        read.textContent = where() !== 'thread' ? '' : !typed ? 'Empty: Claude suggests threads and asks before it posts' : r.thread ? `Thread id read: ${r.thread.slice(0, 10)}…` : 'No thread id in that link';
      },
    });
  }

  /** Ask QA to test them on an environment. */
  function askDialog(only, on) {
    const list = envs();
    const env = el('select', 'field-input');
    for (const e of list) { const o = el('option', null, e.name); o.value = e.name; env.append(o); }
    env.value = on || (testEnv() && testEnv().name) || '';
    env.setAttribute('aria-label', 'Environment');
    const day = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    let again = null;
    env.addEventListener('change', () => { if (again) again(); });
    commandDialog({
      action: 'askQa', keys: only || chosen().map((g) => g.rk), icon: 'user-check', submitIcon: 'user-check', session: `Ask QA · ${day}`,
      title: 'Ask QA to test',
      sum: 'Claude checks the deploys, drafts one comment per ticket, and posts them after your OK.',
      extra: () => ({ env: env.value }),
      go: (n) => `Draft ${n} comment${s(n)}`,
      top: (redo) => {
        again = redo;
        const l = el('label', 'dl-env');
        l.append(el('span', null, 'On'), env);
        return [l];
      },
      body: () => [],
    });
  }

  /** Merge into the environment QA tests on: each in its own conversation, one at a time. */
  function mergeDialog() {
    const env = testEnv();
    const list = el('div', 'sb-list');
    let can = 0;
    const has = [];
    for (const g of chosen()) {
      const d = g.t.deploy || {};
      const c = (d.cells || []).find((x) => x.env === env.name);
      const m = [...(d.remerge || []), ...(d.mergeTo || [])].find((x) => x.branch === env.branch);
      if (!m) { has.push(g.rk); continue; }
      const box = el('div', 'sb-task');
      const head = el('div', 'sb-head');
      const sum = el('span', 'sum', (g.t.issue && g.t.issue.summary) || '');
      sum.title = sum.textContent;
      head.append(el('b', null, g.rk), sum);
      const gates = el('div', 'gates');
      const say = (cls, ic, text) => gates.append(gateChip({ cls, icon: ic, text }));
      const n = c && c.commits && c.commits.total ? `${c.commits.have}/${c.commits.total} commits` : '';
      if (c && c.state === 'behind') say('bad', 'circle-alert', `${env.name} ${n}`);
      else if (c && c.state === 'gone') say('bad', 'history', `Removed from ${env.name} by a reset`);
      else if (!c || c.state === 'none') say('dim', '', `Not on ${env.name}`);
      const run = g.t.runIn;
      if (m.command && run && run.cwd) {
        can += 1;
        const b = btn('btn-ghost', 'play', run.live ? 'Switch and copy' : 'Merge', async () => {
          await h.runStep(g, { id: 'remerge', command: m.command, branch: env.branch }, b);
          b.classList.add('ran');
        }, `${m.command} in “${run.title}”`);
        head.append(b);
      } else if (!m.command) say('dim', '', 'Set “Merge it again” in Task settings › Deploys');
      else say('dim', '', 'No conversation did its work here');
      box.append(head, gates);
      list.append(box);
    }
    serial += 1;
    dialog('git-merge', `Merge to ${env.name}`, [el('p', 'sx-sum', can
      ? `Each one runs in the conversation that did its work: it knows the branch. Start the next when the one before has merged, so they don't push over each other.`
      : `Nothing to merge: ${env.name} has all of their work, or it isn't known yet.`), list, ...(has.length && can ? [el('p', 'hint', `Nothing to merge: ${has.join(', ')}`)] : [])], null);
  }

  return {
    on: () => mode,
    askQa: (keys, env) => askDialog(keys, env),
    setMode,
    begin,
    decorate,
    end,
    /** From a notification or an event: one ticket. */
    post: (key) => postDialog([key]),
    overlay: $overlay,
    open: () => !$overlay.hidden,
  };
}
