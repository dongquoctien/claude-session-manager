/**
 * Auto: tickets of the day, each in a background Claude session (core/auto.js,
 * agent/src/autoService.js). What the page shows of it:
 *
 *  - Today's plan › Auto (plan.js hosts the tab): tick tickets, Approve | Auto
 *    each, one Start button;
 *  - on top of the Tasks layout, "Auto today" (DEV, preparing, queue) and
 *    "Watching after DEV" (staging, QA, review), each row a plain sentence
 *    with the one button that matters (Go / Watch / Review);
 *  - on a task's card: the AUTO chip, and what its session is doing;
 *  - the Today button's 2/4 and its running dot;
 *  - a ticket's log, and the history of the last 60 days;
 *  - the questions of tickets set aside, answered in one popup;
 *  - Task settings › Auto (the checklist: Do it / Ask me / Skip).
 *
 * The page never sends a command: only ticket keys and what to do with them
 * (an answer in the user's own words is kept as data in the ticket's file).
 */

import { dueChip } from './due.js';

const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** 6m, 2h 05m, 3d. */
export function ago(ms, now = Date.now()) {
  const m = Math.max(0, Math.floor((now - ms) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m`;
  if (m < 48 * 60) return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(m / 1440)}d`;
}

const WORK = { investigate: 'Reading the ticket and planning', implement: 'Writing the code, then DEV', qa: 'Fixing what QA found', review: 'Answering the review' };
const DOING = { investigate: 'preparing', implement: 'on the code and DEV', qa: 'on the QA fix', review: 'on the review answers' };
const STEP_NAME = { investigate: 'the preparation', implement: 'the code and DEV step', qa: 'the QA fix', review: 'the review answers' };
/** States in which a ticket needs the user. */
const NEEDS = ['asks', 'waiting', 'idle', 'ended', 'failed', 'paused'];

/**
 * What a ticket is doing, in one plain sentence.
 * @param {any} t     a ticket of /api/auto
 * @param {any} info  /api/auto
 * @returns {{ dot: 'run'|'wait'|'ready'|'soon'|'stop'|'ok', text: string }}
 */
export function sayOf(t, info, now = Date.now()) {
  const dev = info.devLane && info.devLane !== t.key ? info.devLane : null;
  const why = t.note || (t.result && t.result.note) || '';
  const tail = (s) => (why ? `${s}: ${why}` : s);
  const sent = t.sentAt ? ` · ${ago(Date.parse(t.sentAt), now)}` : '';
  switch (t.state) {
    case 'queued':
      if (!info.on) return { dot: 'soon', text: 'Not started' };
      if (t.next) return { dot: 'soon', text: `${t.next === 'qa' ? 'QA fix' : t.next === 'review' ? 'Review answers' : 'Code and DEV'} · ${dev ? `after ${dev}` : 'starts next'}` };
      return { dot: 'soon', text: 'Waiting for its turn to be prepared' };
    case 'planned': return { dot: 'ready', text: `Prepared · ${!info.on ? 'waits until you continue' : dev ? `DEV after ${dev}` : 'goes to DEV next'}` };
    case 'working': if (t.background) return { dot: 'run', text: `${WORK[t.step] || 'Working'} · waits for its own background command (a deploy, a test run)` };
      return { dot: 'run', text: `${WORK[t.step] || 'Working'}${(t.step === 'qa' || t.step === 'review') && t.rounds ? ` (round ${t.rounds})` : ''}${sent}` };
    case 'waiting': {
      const what = t.live && t.live.waitingFor === 'permission prompt' ? 'asks if it may run something'
        : t.step === 'qa' || t.step === 'review' ? `round ${t.rounds || 1} to approve` : 'it has a question';
      return { dot: 'wait', text: `Waiting for you · ${what}${t.live && t.live.since ? ` · ${ago(Number(t.live.since), now)}` : ''}` };
    }
    case 'asks': {
      const n = (t.questions || []).length;
      return { dot: 'wait', text: `${n} question${n === 1 ? '' : 's'} for you: ${(t.questions || []).map((q) => q.q).join(' · ')}` };
    }
    case 'idle': return { dot: 'wait', text: 'It stopped talking without a result: it may be asking you something' };
    case 'paused': return { dot: 'wait', text: tail('Paused') };
    case 'failed': return { dot: 'stop', text: tail(`Failed in ${STEP_NAME[t.step] || 'its step'}`) };
    case 'ended': return { dot: 'stop', text: `Session closed while ${DOING[t.step] || 'working'}` };
    case 'watching': return { dot: 'ready', text: 'DEV done · watched from now on' };
    default: return t.lane === 'done' ? { dot: 'ok', text: why || 'Done' } : { dot: 'stop', text: tail('Stopped') };
  }
}

/**
 * Where a watched ticket is: 1 onto staging, 2 QA, 3 review — from its task's
 * progress (core/progress.js).
 * @returns {{ group: 'stg'|'qa'|'pr', text: string, ready: boolean }}
 */
export function watchOf(t, task) {
  const p = task && task.progress;
  if (!p || p.pending) return { group: 'stg', text: 'DEV done', ready: false };
  const it = p.items && p.items[0];
  const text = it ? it.short.map((x) => (x.t != null ? x.t : x.at ? ` ${hhmm(x.at)}` : '')).join('').replace(/ {2,}/g, ' ').trim() : 'Nothing to do now';
  const ready = p.phase === 'prod' || p.phase === 'done' || !!(p.items || []).some((i) => i.id === 'approved');
  if (['pr', 'prod', 'done'].includes(p.phase)) return { group: 'pr', text, ready };
  const stg = (p.phases || []).find((x) => x.id === 'stg');
  const deployed = stg && (stg.steps || []).some((x) => x.id === 'stgDeployed' && x.st === 'ok');
  const qa = t.step === 'qa' || (p.items || []).some((i) => i.id === 'qaFix' || i.id === 'qaFixing');
  return { group: qa || deployed ? 'qa' : 'stg', text, ready: false };
}

/**
 * The tickets the Auto tab offers, in its sections; each ticket once, in the
 * first section it fits.
 * @param {{ info: any, plan: any[], tasks: Record<string, any>, queue: any, rollup: (k: string) => string, liveOf: (task: any) => string|null }} o
 */
export function sectionsOf(o) {
  const seen = new Set();
  const out = [];
  const taken = (k) => seen.has(k) || seen.has(o.rollup(k));
  const add = (sec, x) => { seen.add(x.key); sec.items.push(x); };
  const sec = (id, icon, title, cls = '') => { const s = { id, icon, title, cls, items: [] }; out.push(s); return s; };
  const taskOf = (k) => o.tasks[o.rollup(k)] || null;
  const tickets = (o.info && o.info.tickets) || [];
  const watched = tickets.filter((t) => t.lane === 'watch' || t.lane === 'done');

  const cont = sec('continue', 'history', 'Continue from yesterday', 'info');
  const now = sec('now', 'bot', 'In Auto now');
  for (const t of tickets) {
    if (watched.includes(t)) continue;
    add(t.carried ? cont : now, { key: t.key, summary: t.summary, status: t.status, ticket: t, mode: t.mode });
  }
  const isWatched = (k) => watched.find((t) => t.key === k || t.key === o.rollup(k)) || null;
  /** Why a ticket can't be ticked (null = it can). */
  const locked = (k) => {
    const w = isWatched(k);
    if (w) return w.lane === 'done' ? { pill: 'Done', text: w.note || 'finished' } : { pill: 'Watching', text: 'QA and review rounds run by themselves' };
    const t = taskOf(k);
    const live = o.liveOf(t);
    if (live) return { live, text: 'open in a terminal now · one terminal per ticket' };
    if (t && t.finished) return { text: 'finished' };
    const ph = t && t.progress && !t.progress.pending ? t.progress.phase : null;
    if (ph && ph !== 'dev') return { text: 'already past DEV' };
    return null;
  };

  const qa = sec('qa', 'x', 'QA failed · not watched yet', 'bad');
  for (const t of Object.values(o.tasks)) {
    const it = !t.finished && t.progress && (t.progress.items || []).find((i) => i.id === 'qaFix');
    if (!it || taken(t.key) || isWatched(t.key)) continue;
    const live = o.liveOf(t);
    add(qa, { key: t.key, summary: t.issue && t.issue.summary, status: t.issue && t.issue.status, from: 'qa', mode: 'approve', fixed: true,
      lock: !o.info || !o.info.qaCommand ? { text: 'set the Fix command first (Task settings › Notify › Jira comments)' } : live ? { live, text: 'open in a terminal now · one terminal per ticket' } : null });
  }
  const plan = sec('plan', 'calendar-check', 'On today’s list');
  for (const p of o.plan) {
    if (!p.key || p.parent || p.parked || taken(p.key)) continue;
    const i = p.issue || {};
    add(plan, { key: p.key, summary: i.summary || p.summary, status: i.status, planN: p.n, priority: i.priority, due: i.due, lock: locked(p.key), mode: null });
  }
  for (const f of (o.queue && o.queue.filters) || []) {
    const s = sec(`jira-${f.id}`, 'ticket', `From Jira · ${f.name}`);
    for (const q of o.queue.items || []) {
      if (q.filter !== f.id || q.linkable === false || taken(q.key) || isWatched(q.key)) continue;
      add(s, { key: q.key, summary: q.summary, status: q.status, dueLabel: q.dueLabel, priority: q.priority, mode: null, lock: locked(q.key) });
    }
  }
  const other = sec('other', 'layers', 'Other active tasks');
  for (const t of Object.values(o.tasks)) {
    const ph = t.progress && !t.progress.pending ? t.progress.phase : null;
    if (t.finished || t.orphan || (ph && ph !== 'dev') || taken(t.key) || isWatched(t.key)) continue;
    add(other, { key: t.key, summary: t.issue && t.issue.summary, status: t.issue && t.issue.status, due: t.due && t.due.date, mode: null, lock: locked(t.key) });
  }
  return out.filter((s) => s.items.length);
}

/** A line of the log, in words. */
export function logText(e) {
  const more = e.text ? `: ${e.text}` : '';
  const round = e.round ? ` (round ${e.round})` : '';
  const step = STEP_NAME[e.phase] || 'its step';
  switch (e.what) {
    case 'added': return { dot: 'soon', text: `Added to Auto${more}` };
    case 'restarted': return { dot: 'run', text: 'You started it over' };
    case 'removed': return { dot: 'soon', text: 'Taken off Auto' };
    case 'sent': return { dot: 'run', text: `Started ${step}${round}` };
    case 'stopped': return { dot: 'stop', text: `Stopped${more}` };
    case 'waiting': return { dot: 'wait', text: 'Waited for you' };
    case 'asks': return { dot: 'wait', text: `Set aside with a question${more}` };
    case 'answered': return { dot: 'run', text: `You answered${more}` };
    case 'sheet': return { dot: /^not written/.test(e.text || '') ? 'stop' : 'ok', text: `Staging sheet${more}` };
    case 'idle': return { dot: 'wait', text: 'Stopped talking without a result' };
    case 'paused': return { dot: 'wait', text: `Paused${more}` };
    case 'failed': return { dot: 'stop', text: `${step[0].toUpperCase()}${step.slice(1)} failed${more}` };
    case 'ended': return { dot: 'stop', text: `Its session closed before ${step} was finished` };
    case 'limit': return { dot: 'stop', text: `Over to you${more}` };
    case 'finished': return { dot: 'ok', text: `Watching ended${more}` };
    case 'marked': return { dot: 'ok', text: 'You marked it done · watched from then on' };
    case 'skipped': return { dot: 'soon', text: 'You let the next ticket go to DEV' };
    case 'result': {
      const name = { investigate: 'Preparation', implement: 'Code', verify: 'Check on DEV', report: 'Report', comment: 'DEV result', qa: `QA fix${round}`, review: `Review answers${round}` }[e.phase] || 'Step';
      const how = e.card === 'stopped' || e.outcome === 'stopped' ? 'stopped' : e.outcome === 'waiting' ? 'paused' : e.outcome === 'question' ? 'set aside' : e.outcome;
      return { dot: how === 'done' ? 'ok' : how === 'paused' || how === 'set aside' ? 'wait' : 'stop', text: `${name} ${how}${e.card === 'edited' ? ' · you changed the card' : e.card === 'approved' ? ' · you approved' : ''}${more}` };
    }
    default: return { dot: 'soon', text: e.what };
  }
}

/**
 * The history as days, newest first: per ticket the last thing that happened.
 * @param {any[]} events  /api/auto/log, oldest first
 */
export function daysOf(events) {
  const days = new Map();
  for (const e of events) {
    if (!e.key) continue;
    if (!days.has(e.day)) days.set(e.day, new Map());
    const d = days.get(e.day);
    const x = d.get(e.key) || { key: e.key, from: e.at, state: 'other' };
    d.delete(e.key);
    x.to = e.at;
    x.last = e;
    if (e.what === 'result' && e.outcome === 'done') x.state = e.phase === 'investigate' ? 'prepared' : 'done';
    else if (e.what === 'marked' || e.what === 'finished') x.state = 'done';
    else if (['failed', 'ended', 'stopped', 'limit'].includes(e.what) || (e.what === 'result' && ['failed', 'stopped'].includes(e.outcome))) x.state = 'stopped';
    else if (e.what === 'sent') x.state = 'started';
    d.set(e.key, x);
  }
  return [...days.entries()].reverse().map(([day, m]) => ({ day, items: [...m.values()].reverse() }));
}

/**
 * @param {Object} ctx  api, el, icon, toast, tasks, plan(), confirmModal, sessions(), rerender(), claude, openSettings
 */
export function createAuto(ctx) {
  const { api, el, icon, toast, tasks } = ctx;
  const $ = (id) => document.getElementById(id);
  const $overlay = $('auto-overlay');
  const $modal = $overlay.querySelector('.modal-auto');
  const $panel = $('st-panel-auto');
  let info = null;
  /** Checklist from /api/settings (groups, presets, names). */
  let checklist = null;
  /** The settings the tab shows (from settingsOpen). */
  let shownAuto = null;

  // ------------------------------------------------------------ data

  let loading = null;
  let sig = '';
  function load() {
    if (loading) return loading;
    loading = api('/api/auto').then((r) => { take(r); return r; }).catch(() => info).finally(() => { loading = null; });
    return loading;
  }

  /** A new answer of the agent: everything that shows Auto follows. */
  function take(r) {
    info = r;
    ctx.plan().autoChanged();
    paintStrips();
    // The cards' chip and line, and whether the strips are there at all: a list re-render.
    const s = JSON.stringify([info.on, info.older, info.tickets.map((t) => [t.key, t.mode, t.state, t.step, t.lane, t.rounds])]);
    if (s !== sig) { const first = !sig; sig = s; if (!first || info.tickets.length) ctx.rerender(); }
  }

  const needs = () => (info ? info.tickets.filter((t) => NEEDS.includes(t.state)).length : 0);
  const taskOf = (key) => { const i = tasks.info(); return (i && i.tasks && i.tasks[tasks.rollupOf(key)]) || null; };

  async function post(path, body, what) {
    try {
      const r = await api(path, { method: 'POST', body: JSON.stringify(body) });
      if (r && r.tickets) take(r); else { loading = null; await load(); }
      return r;
    } catch (e) {
      toast(`${what ? `${what}: ` : ''}${e.message || e}`, 'warn');
      loading = null;
      await load();
      return null;
    }
  }

  function btn(cls, iconName, label, title, onClick) {
    const b = el('button', `btn ${cls} btn-sm`);
    b.type = 'button';
    if (iconName) b.append(icon(iconName));
    if (label) b.append(el('span', null, label));
    if (title) b.title = title;
    b.addEventListener('click', async (e) => { e.stopPropagation(); b.disabled = true; try { await onClick(b); } finally { b.disabled = false; } });
    return b;
  }

  // ------------------------------------------------------------ actions

  const openTab = (t) => post('/api/auto/tab', { key: t.key }, t.key);
  const startAgain = (t) => post('/api/auto/edit', { again: [t.key], on: true }, t.key);
  async function stopAll() {
    const working = info.tickets.filter((t) => t.state === 'working').length;
    const r = await post('/api/auto/edit', { on: false }, 'Auto');
    if (r) toast(working ? `Auto is stopped: nothing new starts. ${working} session${working === 1 ? '' : 's'} still finish${working === 1 ? 'es' : ''} the step it is on.` : 'Auto is stopped: nothing new starts.', 'ok');
  }
  /** Go on where they stopped: a step that ended or failed is sent again. */
  const goOn = () => post('/api/auto/edit', {
    again: info.tickets.filter((t) => t.lane !== 'watch' && t.start && ['stopped', 'failed', 'ended'].includes(t.state)).map((t) => t.key), on: true,
  }, 'Auto');
  async function startOver(t) {
    const others = info.on ? [] : info.tickets.filter((x) => x.key !== t.key && !['watch', 'done'].includes(x.lane)).map((x) => x.key);
    const ok = await ctx.confirmModal({
      title: `Start ${t.key} over?`, path: '', heading: 'Start over', confirmLabel: 'Start over', icon: 'refresh',
      note: `Its session is stopped and it is read and planned again, in a new conversation. What was done stays: the branch, the comments and the old conversation.${others.length ? ` Auto runs again, so ${others.join(', ')} can go on too.` : ''}`,
    });
    if (!ok) return null;
    const r = await post('/api/auto/restart', { key: t.key }, t.key);
    if (r) toast(`${t.key} starts from the beginning.`, 'ok');
    return r;
  }
  const overBtn = (t) => btn('btn-ghost', 'refresh', 'Start over', `Read and plan ${t.key} again from the beginning, in a new conversation`, () => startOver(t));
  /** Take every ticket that is not finished off the list; the watched ones stay. */
  async function clearList() {
    const keys = info.tickets.filter((t) => !['watch', 'done'].includes(t.lane)).map((t) => t.key);
    const watched = info.tickets.filter((t) => t.lane === 'watch').length;
    const ok = await ctx.confirmModal({
      title: `Take ${keys.join(', ')} off Auto?`, path: '', heading: 'Clear the list', confirmLabel: 'Clear the list',
      note: `A session still open is stopped. What was done stays: the branches, the comments and the conversations.${watched ? ` The ${watched} watched after DEV stay${watched === 1 ? 's' : ''}.` : ''}`,
    });
    if (!ok) return;
    const r = await post('/api/auto/edit', { remove: keys }, 'Auto');
    if (r) { resetPick(); toast('Auto’s list is empty.', 'ok'); }
  }

  /** The one button a ticket needs now (null = none). */
  function mainBtn(t) {
    if (t.state === 'asks') return btn('btn-primary', 'check', 'Answer', 'Answer its questions here; it goes on by itself', () => openAnswers(t.key));
    if (['waiting', 'idle', 'paused'].includes(t.state)) {
      const round = t.step === 'qa' || t.step === 'review';
      return btn('btn-primary', 'app-window', round ? 'Review' : 'Go', `Open ${t.key}’s terminal tab to answer it`, () => openTab(t));
    }
    if (t.state === 'working') return btn('btn-ghost', 'app-window', 'Watch', `Open ${t.key}’s terminal tab. Closing the tab does not stop it.`, () => openTab(t));
    if (t.start && ['failed', 'ended', 'stopped'].includes(t.state)) return btn('btn-ghost', 'play', 'Start again', `Run ${STEP_NAME[t.start]} again`, () => startAgain(t));
    return null;
  }

  function modeChip(t) {
    const m = el('span', `au-pill ${t.mode === 'auto' ? 'fast' : 'appr'}`, t.mode === 'auto' ? 'Auto' : 'Approve');
    m.title = t.mode === 'auto' ? 'Does what the checklist says Do it to, without asking' : 'Asks before every step';
    return m;
  }

  // ------------------------------------------------------------ the questions of tickets set aside

  const $ans = $('auto-answer-overlay');
  const $ansBox = $ans.querySelector('.modal-answer');
  function closeAnswers() {
    $ans.hidden = true;
    $ans.ownerDocument.removeEventListener('keydown', ansKey, true);
  }
  function ansKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeAnswers(); } }
  $ans.addEventListener('mousedown', (e) => { if (e.target === $ans) closeAnswers(); });
  /** What is picked so far, by question (kept when the popup is closed): `<key>:<at>:<n>` → { option } | { text }. */
  const picked = new Map();

  /** One popup for the questions of all tickets (or one), the recommended choice picked. */
  async function openAnswers(only = null) {
    await load();
    const list = (info ? info.tickets : []).filter((t) => t.state === 'asks' && (!only || t.key === only));
    if (!list.length) { toast('No questions left to answer.', 'ok'); return; }
    const count = list.reduce((n, t) => n + t.questions.length, 0);
    const head = el('div', 'modal-head');
    head.append(icon('bot', 'modal-icon'), el('h2', null, `${count} question${count === 1 ? '' : 's'} from Auto`));
    const body = el('div', 'au-qs');
    const send = btn('btn-primary', 'play', 'Send and go on', 'The tickets whose questions are all answered go on', async () => {
      const ready = list.filter((t) => t.questions.every((q, i) => has(t, i)));
      const r = await post('/api/auto/answer', { answers: ready.map((t) => ({ key: t.key, at: t.result.at, picks: t.questions.map((q, i) => picked.get(id(t, i))) })) }, 'Answer');
      if (!r) return;
      for (const t of ready) t.questions.forEach((q, i) => picked.delete(id(t, i)));
      closeAnswers();
      toast(`${ready.map((t) => t.key).join(', ')} ${info.on ? 'goes on with your answer' : 'goes on once Auto runs again'}.`, 'ok');
    });
    send.classList.remove('btn-sm');
    const id = (t, i) => `${t.key}:${t.result.at}:${i}`;
    const has = (t, i) => { const p = picked.get(id(t, i)); return !!p && (p.option != null || !!(p.text || '').trim()); };
    const check = () => {
      const n = list.filter((t) => t.questions.every((q, i) => has(t, i))).length;
      send.disabled = !n;
      send.querySelector('span').textContent = n && n < list.length ? `Send ${n} of ${list.length} tickets` : 'Send and go on';
    };
    for (const t of list) {
      t.questions.forEach((q, i) => {
        const key = id(t, i);
        if (!picked.has(key) && q.options.length) picked.set(key, { option: 0 });
        const c = el('div', 'au-q');
        const top = el('div', 'au-q-k');
        top.append(el('b', null, t.key), el('span', 'au-sum', i ? '' : t.summary || ''));
        if (!i && t.sessionId) top.append(btn('btn-ghost', 'app-window', 'Terminal', `Read ${t.key}’s conversation first`, () => openTab(t)));
        c.append(top, el('p', 'au-q-t', q.q));
        const rows = [];
        const paint = () => { const p = picked.get(key) || {}; rows.forEach((r, n) => { const on = n === q.options.length ? p.option == null && p.text != null : p.option === n; r.classList.toggle('on', on); r.querySelector('input[type=radio]').checked = on; }); check(); };
        const row = (label, note, set) => {
          const r = el('label', 'au-o');
          const rb = el('input');
          rb.type = 'radio';
          rb.name = key;
          rb.addEventListener('change', () => { set(); paint(); });
          const s = el('span', 'grow');
          s.append(el('span', null, label));
          if (note) s.append(el('small', null, note));
          r.append(rb, s);
          rows.push(r);
          c.append(r);
          return s;
        };
        q.options.forEach((o, n) => row(!n && q.options.length > 1 ? `${o.label} (recommended)` : o.label, o.note, () => picked.set(key, { option: n })));
        const own = el('textarea', 'field-input');
        own.rows = 2;
        own.maxLength = 500;
        own.placeholder = 'Your answer';
        own.value = (picked.get(key) || {}).text || '';
        const s = row('Something else', '', () => { picked.set(key, { text: own.value }); own.focus(); });
        own.addEventListener('focus', () => { picked.set(key, { text: own.value }); paint(); });
        own.addEventListener('input', () => { picked.set(key, { text: own.value }); check(); });
        s.append(own);
        body.append(c);
        paint();
      });
    }
    const foot = el('div', 'modal-actions');
    const later = el('button', 'btn btn-ghost', 'Later');
    later.type = 'button';
    later.addEventListener('click', closeAnswers);
    foot.append(later, send);
    $ansBox.replaceChildren(head, body, foot);
    check();
    if ($ans.hidden) { $ans.hidden = false; $ans.ownerDocument.addEventListener('keydown', ansKey, true); }
  }

  /** The key: opens the ticket's log. */
  function keyBtn(t) {
    const b = el('button', 'au-key');
    b.type = 'button';
    b.textContent = t.key;
    b.title = `${t.summary || t.key} — what it asks for, and what Auto did with it`;
    b.addEventListener('click', () => openLog(t.key));
    return b;
  }

  // ------------------------------------------------------------ strips on the Tasks layout

  const host = el('div', 'au-strips');
  /** The strips' place on top of the Tasks layout (null = nothing to show). */
  function strip() {
    if (!info || !info.tickets.length) return null;
    paintStrips();
    return host;
  }

  function lane(name) { return el('div', 'au-lane', name); }
  function line(t, say, right, cls = '') {
    const r = el('div', `au-li ${cls}`);
    const s = el('span', 'au-what', say.text);
    s.title = say.text;
    r.append(say.dot === 'ok' ? icon('check', 'au-ok') : el('span', `au-dot ${say.dot}`), keyBtn(t), s);
    if (right) r.append(right);
    return r;
  }

  let painted = '';
  function paintStrips() {
    if (!info) return;
    const out = [];
    const mine = info.tickets.filter((t) => !['watch', 'done'].includes(t.lane));
    const finished = info.tickets.filter((t) => !t.carried && ['watch', 'done'].includes(t.lane));
    const watched = info.tickets.filter((t) => t.lane === 'watch');
    if (mine.length || (finished.length && info.on)) out.push(todayStrip(mine, finished));
    if (watched.length) out.push(watchStrip(watched));
    // Unchanged: the same nodes stay (a button under the pointer, the focus).
    const html = out.map((x) => x.outerHTML).join('');
    if (html === painted && host.childNodes.length) return;
    painted = html;
    host.replaceChildren(...out);
  }

  function todayStrip(mine, finished) {
    const by = (l) => mine.filter((t) => t.lane === l);
    const [dev, prep, queue, stopped, aside] = ['dev', 'prep', 'queue', 'stopped', 'aside'].map(by);
    const bad = info.on ? dev.find((t) => t.devStopped) : null;
    const box = el('section', `au-strip${bad ? ' bad' : !info.on ? ' off' : ''}`);
    const h = el('div', 'au-strip-h');
    const n = needs();
    h.append(icon('bot'), el('b', null, bad ? `Auto today · DEV stopped at ${bad.key}` : !info.on ? 'Auto is stopped' : `Auto today · ${info.count.done} of ${info.count.all} done`));
    if (n && !bad) h.append(el('span', 'au-need', `${n} need${n === 1 ? 's' : ''} you`));
    h.append(el('span', 'grow'), btn('btn-link', null, 'Edit list', 'Today’s plan › Auto: add, take off, order', () => ctx.plan().openAuto()));
    if (info.on) h.append(btn('btn-ghost', 'ban', 'Stop', 'Nothing new starts; a session that is working finishes its step', stopAll));
    box.append(h);
    if (info.error && info.error.text) box.append(el('div', 'au-info err', `${info.error.key ? `${info.error.key}: ` : ''}${info.error.text}`));
    if (info.on && info.quiet) box.append(el('div', 'au-info', 'Quiet mode is on: what runs finishes its step, nothing new is sent until you turn it off.'));
    if (!info.on) {
      const m = el('div', 'au-info');
      const two = el('span', 'au-two');
      two.append(btn('btn-ghost', 'trash', 'Clear the list', 'Take these tickets off Auto', clearList),
        btn('btn-primary', 'play', 'Continue', 'Go on with these tickets where they stopped', goOn));
      m.append(el('span', 'grow', `Nothing starts by itself. ${mine.length} ticket${mine.length === 1 ? ' is' : 's are'} not finished${mine.some((t) => t.carried) ? ' (carried over)' : ''}.`),
        two);
      m.classList.add('wrap');
      box.append(m);
    }
    if (aside.length) {
      const q = aside.reduce((x, t) => x + t.questions.length, 0);
      const m = el('div', 'au-info');
      m.append(el('span', 'grow', `${q} question${q === 1 ? '' : 's'} from ${aside.length} ticket${aside.length === 1 ? '' : 's'}.${mine.length > aside.length && info.on ? ' The other tickets go on meanwhile.' : ''}`),
        btn('btn-primary', 'check', `Answer ${q}`, 'All questions in one place', () => openAnswers()));
      box.append(m);
    }
    for (const t of finished) box.append(line(t, { dot: 'ok', text: t.lane === 'done' ? sayOf(t, info).text : `Done on DEV${t.result ? ` ${hhmm(t.result.at)}` : ''}${t.chosen ? ` · ${t.chosen} choice${t.chosen === 1 ? '' : 's'} made by Claude` : ''} · now watched` }, modeChip(t), 'done'));
    // Stopped: Continue goes on with all of them, so a line offers the other way.
    const right = (t) => {
      const main = mainBtn(t);
      const again = t.start && ['stopped', 'failed', 'ended'].includes(t.state);
      if (!t.restart || (info.on && !again)) return main;
      if (!info.on && again) return overBtn(t);
      const two = el('span', 'au-two');
      two.append(...[main, overBtn(t)].filter(Boolean));
      return two;
    };
    if (dev.length) box.append(lane('DEV · one ticket at a time'));
    for (const t of dev) {
      box.append(line(t, sayOf(t, info), t === bad ? null : right(t)));
      if (t !== bad) continue;
      const next = queue.find((x) => x.state === 'planned' || x.next);
      const a = el('div', 'au-info col');
      a.append(el('span', null, `DEV waits: half of ${t.key}’s work may already be there.${next ? ` ${next.key} is ready to go after it.` : ''}`));
      const acts = el('div', 'au-acts');
      if (t.sessionId) acts.append(btn('btn-primary', 'app-window', 'Go to the terminal', 'See what happened', () => openTab(t)));
      acts.append(btn('btn-ghost', 'play', 'Start again', `Run ${STEP_NAME[t.step]} again`, () => startAgain(t)));
      if (t.restart) acts.append(overBtn(t));
      if (next) acts.append(btn('btn-ghost', 'chevron-right', `Skip → ${next.key}`, `Let ${next.key} go to DEV; ${t.key} stays stopped`, () => post('/api/auto/skip', { key: t.key }, t.key)));
      acts.append(btn('btn-ghost', 'check', 'Mark done', `You finished ${t.key} yourself: csm watches it from now on`, () => post('/api/auto/done', { key: t.key }, t.key)));
      a.append(acts);
      box.append(a);
    }
    if (aside.length) box.append(lane('Set aside · waits for your answer'));
    for (const t of aside) box.append(line(t, sayOf(t, info), aside.length > 1 ? mainBtn(t) : null));
    if (prep.length) box.append(lane('Preparing · reads the ticket, plans, asks you'));
    for (const t of prep) box.append(line(t, sayOf(t, info), right(t)));
    if (queue.length) box.append(lane('Next'));
    for (const t of queue) box.append(line(t, sayOf(t, info), !info.on && t.restart ? overBtn(t) : modeChip(t)));
    if (stopped.length) box.append(lane('Stopped'));
    for (const t of stopped) box.append(line(t, sayOf(t, info), right(t)));
    return box;
  }

  /**
   * QA can be asked after a deploy: tested on staging now, not passed. (Whether
   * somebody asked already is not known; the button is there only after a deploy.)
   */
  function qaOpen(task) {
    const p = task && task.progress;
    const stg = p && p.phase === 'stg' && (p.phases || []).find((x) => x.id === 'stg');
    const step = stg && (stg.steps || []).find((x) => x.id === 'qaPassed');
    return !!step && step.st !== 'ok';
  }

  function watchStrip(watched) {
    const box = el('section', 'au-strip watch');
    const h = el('div', 'au-strip-h');
    h.append(icon('eye'), el('b', null, `Watching after DEV · ${watched.length} ticket${watched.length === 1 ? '' : 's'}`), el('span', 'grow'),
      el('span', 'au-dim', !info.on ? 'paused' : !info.watch ? 'rounds are off in Task settings' : ''));
    h.title = 'QA and review rounds start by themselves; each one ends on a card for you to approve';
    if (!info.on) h.append(btn('btn-ghost', 'play', 'Continue', 'Watch them again: QA and review rounds start by themselves', goOn));
    box.append(h);
    const all = watched.map((t) => ({ t, w: watchOf(t, taskOf(t.key)) }));
    for (const [g, name] of [['stg', '1 · Onto staging'], ['qa', '2 · QA'], ['pr', '3 · Review']]) {
      const here = all.filter((x) => x.w.group === g);
      if (!here.length) continue;
      const dep = ctx.envDeploy;
      const stgCell = (t) => { const x = taskOf(t.key); return ((x && x.deploy && x.deploy.cells) || []).find((c) => !c.release && c.repos.some((y) => y.state === 'wait')); };
      if (dep && g === 'stg') box.append(dep.head(name, here.map((x) => stgCell(x.t)).filter(Boolean).map((c) => ({ since: Math.max(...c.repos.map((y) => y.newest || 0)) || null }))));
      else if (dep && g === 'qa') box.append(dep.doneHead(name, here.filter((x) => !x.w.ready && qaOpen(taskOf(x.t.key))).map((x) => x.t.key)));
      else box.append(lane(name));
      for (const { t, w } of here) {
        const going = dep && g === 'stg' && stgCell(t) && dep.running(t.key);
        if (going) { box.append(line(t, { dot: 'run', text: going }, null)); continue; }
        const limit = t.note === 'loop limit';
        const right = w.ready ? el('span', 'au-pill ok', 'Ready to release') : t.rounds ? el('span', 'au-pill', `fix ${t.rounds} of ${info.maxRounds}`) : null;
        box.append(line(t, { dot: w.ready ? 'ok' : limit ? 'stop' : 'ready', text: limit ? `${info.maxRounds} fix rounds done · over to you · ${w.text}` : t.result && t.result.outcome === 'waiting' && t.result.note ? `${w.text} · left open: ${t.result.note}` : w.text }, right));
      }
    }
    return box;
  }

  // ------------------------------------------------------------ a task's card

  const ticketOf = (rk) => (info ? info.tickets.find((t) => t.lane !== 'done' && tasks.rollupOf(t.key) === rk) : null) || null;

  /** AUTO beside the key of a task's card. @returns {HTMLElement[]} */
  function chips(rk) {
    const t = ticketOf(rk);
    if (!t) return [];
    const how = t.mode === 'auto' ? 'does what the checklist says Do it to, without asking' : 'asks before every step';
    // Watched: one tag, not two (a card's head has the status and the due date too).
    if (t.lane === 'watch' || t.step === 'qa' || t.step === 'review') {
      const w = el('span', 'au-pill info');
      w.append(icon('bot'), el('span', null, `Watching${t.rounds ? ` · fix ${t.rounds} of ${info.maxRounds}` : ''}`));
      w.title = `Auto watches it for QA and review comments: ${how}`;
      return [w];
    }
    const c = el('span', `au-pill ${t.mode === 'auto' ? 'fast' : 'appr'}`, t.mode === 'auto' ? 'AUTO' : 'AUTO · Approve');
    c.title = `In Auto: ${how}`;
    return [c];
  }

  /** What its session is doing, for a card's line (null = the task's own line says it). */
  function cardLine(rk) {
    const t = ticketOf(rk);
    if (!t || t.lane === 'watch') return null;
    const say = sayOf(t, info);
    const box = el('div', `au-now ${say.dot}`);
    const s = el('span', 'au-what', say.text);
    s.title = say.text;
    box.append(el('span', `au-dot ${say.dot}`), s);
    const b = mainBtn(t);
    if (b) box.append(b);
    return box;
  }

  /** An earlier step of a ticket: its whole text is in the newest conversation too. */
  const isOlder = (s) => !!(info && (info.older || []).includes(s.id)) && !(s.live && ['busy', 'waiting'].includes(s.live.status));

  // ------------------------------------------------------------ Today's plan › Auto

  /** What the user ticked / chose, kept while the popup is open: key → { on, mode }. */
  let pick = new Map();
  /** Section id → keys in the order dragged. */
  let rowOrder = new Map();
  let allMode = null;
  let typed = [];
  const maxOf = () => (info ? info.max : 12);

  function resetPick() { pick = new Map(); rowOrder = new Map(); typed = []; allMode = null; }

  /** The live status of a task's terminal that is working or waits (not Auto's own). */
  function busyTerminal(t) {
    if (!t || !t.runIn || !t.runIn.live) return null;
    const s = ctx.sessions().find((x) => x.id === t.runIn.id);
    const st = s && s.live && s.live.status;
    return st === 'busy' || st === 'waiting' ? st : null;
  }

  function sections() {
    const i = tasks.info() || {};
    const secs = sectionsOf({ info, plan: ctx.plan().items(), tasks: i.tasks || {}, queue: i.queue || null, rollup: (k) => tasks.rollupOf(k), liveOf: busyTerminal });
    const have = new Set(secs.flatMap((s) => s.items.map((x) => x.key)));
    const extra = typed.filter((x) => !have.has(x.key));
    if (extra.length) secs.push({ id: 'typed', icon: 'plus', title: 'Added here', cls: '', items: extra });
    for (const s of secs) {
      const o = rowOrder.get(s.id);
      if (o) s.items.sort((a, b) => (o.indexOf(a.key) + 1 || 999) - (o.indexOf(b.key) + 1 || 999));
    }
    return secs;
  }
  const isOn = (x) => !x.lock && (pick.has(x.key) && pick.get(x.key).on != null ? pick.get(x.key).on : !!x.ticket || !!x.typed);
  const modeOf = (x) => (x.fixed ? 'approve' : (pick.get(x.key) || {}).mode || x.mode || allMode || 'auto');
  const set = (key, o) => pick.set(key, { ...(pick.get(key) || {}), ...o });

  /** What pressing the button would change. */
  function changes(secs) {
    const rows = secs.flatMap((s) => s.items);
    const on = rows.filter(isOn);
    const c = {
      on,
      add: on.filter((x) => !x.ticket).map((x) => ({ key: x.key, mode: modeOf(x), ...(x.from ? { from: x.from } : {}) })),
      remove: rows.filter((x) => x.ticket && !isOn(x)).map((x) => x.key),
      modes: on.filter((x) => x.ticket && modeOf(x) !== x.ticket.mode).map((x) => ({ key: x.key, mode: modeOf(x) })),
      again: on.filter((x) => x.ticket && x.ticket.start && ['stopped', 'failed', 'ended'].includes(x.ticket.state)).map((x) => x.key),
      order: on.map((x) => x.key),
    };
    const was = (info ? info.tickets : []).map((t) => t.key).filter((k) => c.order.includes(k));
    c.moved = c.order.filter((k) => was.includes(k)).join() !== was.join();
    c.dirty = !!(c.add.length || c.remove.length || c.modes.length || c.moved);
    return c;
  }

  async function submit(c) {
    const busy = c.remove.map((k) => info.tickets.find((t) => t.key === k)).filter((t) => t && ['working', 'waiting'].includes(t.state));
    if (busy.length) {
      const ok = await ctx.confirmModal({
        title: `Stop ${busy.map((t) => t.key).join(', ')} and take ${busy.length === 1 ? 'it' : 'them'} off Auto?`,
        path: '', heading: 'Take off Auto', confirmLabel: 'Stop and take off', note: 'What was done so far stays: the branch, the comments and the conversation.',
      });
      if (!ok) return;
    }
    const wasOn = info.on;
    const r = await post('/api/auto/edit', { add: c.add, remove: c.remove, modes: c.modes, order: c.order, again: wasOn ? [] : c.again, on: wasOn || c.on.length > 0 }, 'Auto');
    if (!r) return;
    const missing = c.add.filter((a) => !r.tickets.some((t) => t.key === a.key)).map((a) => a.key);
    resetPick();
    if (missing.length) { toast(`Not added: ${missing.join(', ')} (not a key of your projects, or more than ${r.max} tickets).`, 'warn'); ctx.plan().autoChanged(); return; }
    toast(wasOn ? 'Auto’s list is saved.' : !c.on.length ? 'Auto’s list is empty.' : `Auto is running: ${c.on.length} ticket${c.on.length === 1 ? '' : 's'}. It tells you when one needs you.`, 'ok');
    ctx.plan().close();
  }

  function seg(value, locked, onPick) {
    const s = el('span', `au-mode${locked ? ' locked' : ''}`);
    for (const m of ['approve', 'auto']) {
      const b = el('button', m === value ? `on ${m}` : '', m === 'auto' ? 'Auto' : 'Approve');
      b.type = 'button';
      b.disabled = !!locked;
      b.setAttribute('aria-pressed', String(m === value));
      b.title = locked ? 'What QA wrote starts it, so you always approve it' : m === 'auto' ? 'Does what the checklist ticks without asking, asks the rest' : 'Asks before every step';
      b.addEventListener('click', () => onPick(m));
      s.append(b);
    }
    return s;
  }

  /** What is said under a ticket's title. */
  function under(x) {
    const l2 = el('div', 'au-l2');
    if (x.status) l2.append(tasks.pill({ status: x.status, statusCategory: x.statusCategory }));
    const t = x.ticket;
    const words = [];
    if (t) {
      const say = sayOf(t, info).text;
      if (t.state === 'planned') words.push('prepared already · goes straight to DEV');
      else words.push(['stopped', 'failed', 'ended'].includes(t.state) && t.start ? `${say} · runs ${STEP_NAME[t.start]} again` : say);
    } else if (x.lock) {
      if (x.lock.live) {
        const b = el('span', `live-badge ${x.lock.live}`);
        b.append(el('span', 'live-dot'), el('span', 'live-text', x.lock.live === 'busy' ? 'Running' : 'Needs input'));
        l2.append(b);
      }
      if (x.planN) words.push(`Today #${x.planN}`);
      words.push(x.lock.text);
    } else {
      if (x.from === 'qa') words.push('judges and fixes what QA wrote, then asks you');
      if (x.planN) words.push(`Today #${x.planN}`);
      if (x.dueLabel) words.push(x.dueLabel.text); else if (x.due && dueChip(x.due)) words.push(dueChip(x.due).text);
      if (x.priority && /^(highest|high)$/i.test(x.priority)) words.push(x.priority);
      const task = taskOf(x.key);
      const wt = task && task.worktrees && task.worktrees[0];
      if (wt) words.push(`worktree ${String(wt.name || wt.path || wt).split(/[\\/]/).pop()}`);
    }
    if (words.length) l2.append(el('span', null, words.join(' · ')));
    const what = el('button', 'au-lnk', 'What it is');
    what.type = 'button';
    what.title = `What ${x.key} asks for, and when it is done`;
    what.addEventListener('click', () => openLog(x.key));
    l2.append(what);
    if (t && t.restart) {
      const b = el('button', 'au-lnk', 'Start over');
      b.type = 'button';
      b.title = 'Read and plan it again from the beginning, in a new conversation';
      b.addEventListener('click', async () => { if (await startOver(t)) ctx.plan().close(); });
      l2.append(b);
    }
    return l2;
  }

  function moveRow(sec, key, to) {
    const keys = sec.items.map((i) => i.key);
    const from = keys.indexOf(key);
    if (from < 0 || to < 0 || to >= keys.length || to === from) return;
    keys.splice(to, 0, keys.splice(from, 1)[0]);
    rowOrder.set(sec.id, keys);
    ctx.plan().repaint();
  }

  let dragging = null;
  function tabRow(sec, x, i) {
    const r = el('div', `au-tk${x.lock ? ' off' : ''}`);
    r.dataset.key = x.key;
    const grip = el('button', 'au-grip');
    grip.type = 'button';
    grip.append(icon('grip-vertical'));
    grip.title = 'Drag to change the order (or ↑ / ↓): the upper one goes first';
    grip.setAttribute('aria-label', `Move ${x.key}`);
    grip.disabled = !!x.lock || sec.items.length < 2;
    grip.draggable = !grip.disabled;
    grip.addEventListener('dragstart', (e) => { dragging = { sec: sec.id, key: x.key }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', x.key); e.dataTransfer.setDragImage(r, 10, 10); r.classList.add('dragging'); });
    grip.addEventListener('dragend', () => { dragging = null; ctx.plan().repaint(); });
    grip.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      moveRow(sec, x.key, i + (e.key === 'ArrowUp' ? -1 : 1));
      const again = ctx.plan().root().querySelector(`.au-tk[data-key="${CSS.escape(x.key)}"] .au-grip`);
      if (again) again.focus();
    });
    r.addEventListener('dragover', (e) => { if (dragging && dragging.sec === sec.id) { e.preventDefault(); r.classList.add('over'); } });
    r.addEventListener('dragleave', () => r.classList.remove('over'));
    r.addEventListener('drop', (e) => { if (!dragging || dragging.sec !== sec.id) return; e.preventDefault(); const k = dragging.key; dragging = null; moveRow(sec, k, i); });
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = isOn(x);
    cb.disabled = !!x.lock;
    cb.setAttribute('aria-label', `${x.key} in Auto`);
    cb.addEventListener('change', () => { set(x.key, { on: cb.checked }); ctx.plan().repaint(); });
    const main = el('label', 'au-main');
    const sum = el('span', 'au-sum', x.summary || (x.lock ? '' : 'No summary read from Jira yet'));
    sum.title = x.summary || '';
    main.append(el('span', 'au-k', x.key), sum);
    if (!x.lock) main.addEventListener('click', (e) => { e.preventDefault(); set(x.key, { on: !isOn(x) }); ctx.plan().repaint(); });
    const right = x.lock ? el('span', x.lock.pill ? 'au-pill info' : '', x.lock.pill || '')
      : seg(modeOf(x), x.fixed, (m) => { set(x.key, { mode: m, on: true }); ctx.plan().repaint(); });
    r.append(grip, cb, main, right, under(x));
    return r;
  }

  /** The Auto tab's body, for plan.js. @returns {HTMLElement[]} */
  function tabBody() {
    if (!info) return [el('div', 'pl-empty', 'Reading…')];
    const secs = sections();
    const c = changes(secs);
    const bar = el('div', 'au-bar');
    const cl = info.checklist;
    const PRESET = { careful: 'Careful', dev: 'Up to DEV', full: 'Hands-off', custom: 'your choice' };
    const link = el('button', 'au-lnk', `Auto checklist: ${PRESET[cl.preset] || cl.preset} · asks you about ${cl.ask.length} of ${cl.total}`);
    link.type = 'button';
    link.title = 'What an Auto ticket does without asking (Task settings › Auto)';
    link.addEventListener('click', () => { ctx.plan().close(); ctx.openSettings('auto'); });
    bar.append(link, el('span', 'grow'), el('span', 'au-dim', 'All ticked'));
    const free = c.on.filter((x) => !x.fixed);
    const same = free.length && free.every((x) => modeOf(x) === modeOf(free[0])) ? modeOf(free[0]) : null;
    bar.append(seg(same, false, (m) => { allMode = m; for (const x of free) set(x.key, { mode: m }); ctx.plan().repaint(); }));

    const list = el('div', 'pl-list au-tab');
    const warn = blocked();
    if (warn) list.append(warn);
    if (!info.on) {
      const note = el('div', 'au-how');
      note.append(el('b', null, 'How it runs. '), document.createTextNode('Tick the tickets, press Start. Each one gets its own background Claude session; its terminal tab opens when it needs you. Tickets are '),
        el('b', null, 'prepared'), document.createTextNode(' first (read, planned), then go to '), el('b', null, 'DEV'), document.createTextNode(' one at a time. '),
        el('b', null, 'Auto'), document.createTextNode(' does what the checklist ticks and asks the rest; '), el('b', null, 'Approve'),
        document.createTextNode(' asks every step. After DEV csm keeps '), el('b', null, 'watching'), document.createTextNode(' QA and review: each round comes back to you to approve.'));
      list.append(note);
    }
    for (const s of secs) {
      const h = el('div', `au-sec ${s.cls}`);
      h.append(icon(s.icon), el('span', null, s.title), el('span', 'grow'));
      const open = s.items.filter((x) => !x.lock);
      if (open.length > 1 && open.some((x) => !isOn(x))) {
        const b = el('button', 'au-lnk', `Tick all ${open.length}`);
        b.type = 'button';
        b.addEventListener('click', () => { for (const x of open) set(x.key, { on: true }); ctx.plan().repaint(); });
        h.append(b);
      }
      list.append(h);
      s.items.forEach((x, i) => list.append(tabRow(s, x, i)));
    }
    if (!secs.length) list.append(el('div', 'pl-empty', 'No ticket found: neither in today’s list, nor in your Jira filters, nor an active task. Add one by its key below.'));
    list.append(addForm());

    const foot = el('div', 'pl-foot au-foot');
    const over = c.on.length + info.tickets.filter((t) => ['watch', 'done'].includes(t.lane)).length > maxOf();
    const ready = c.on.filter((x) => x.ticket && x.ticket.state === 'planned').map((x) => x.key);
    foot.append(el('span', `grow${over ? ' au-over' : ''}`, over ? `At most ${maxOf()} tickets, the watched ones included`
      : `${c.on.length} ticket${c.on.length === 1 ? '' : 's'}${ready.length ? ` · ${ready.join(', ')} ${ready.length === 1 ? 'is' : 'are'} prepared already` : ''}`));
    const no = el('button', 'btn btn-ghost', 'Cancel');
    no.type = 'button';
    no.addEventListener('click', () => ctx.plan().close());
    const go = el('button', 'btn btn-primary');
    go.type = 'button';
    // Stopped, and every ticket of the list unticked: the list can be emptied without starting anything.
    const clear = !info.on && !c.on.length && c.remove.length > 0;
    go.append(icon(info.on ? 'check' : clear ? 'trash' : 'play'), el('span', null, info.on ? 'Save the list' : clear ? `Take ${c.remove.length} off` : `Start auto (${c.on.length})`));
    go.disabled = !clear && (!!warn || over || (info.on ? !c.dirty : !c.on.length));
    go.title = info.on ? (c.dirty ? 'Apply the changes; what runs goes on' : 'Nothing changed') : clear ? 'Take the unticked tickets off Auto; nothing starts' : 'Start the ticked tickets';
    go.addEventListener('click', async () => { go.disabled = true; try { await submit(c); } finally { if (go.isConnected) go.disabled = false; } });
    foot.append(no, go);
    return [bar, list, foot];
  }

  /** Why nothing can start (null = it can). */
  function blocked() {
    const c = info.claude || {};
    const box = el('div', 'au-warn');
    box.append(icon('circle-alert'));
    if (!c.auto) {
      box.append(el('span', null, c.state === 'none' ? 'Claude Code is not installed on this computer.'
        : c.state === 'signedout' ? 'Claude Code is not signed in.'
          : c.shim ? 'Auto needs the native Claude Code install (the npm one runs through cmd.exe).'
            : `Auto needs Claude Code 2.1.233 or newer${c.version ? ` (this is ${c.version})` : ''}.`));
      if (ctx.claude) box.append(btn('btn-ghost', null, 'Claude Code…', null, () => ctx.claude.openDialog()));
      return box;
    }
    if (!info.ready) {
      box.append(el('span', null, 'Set the command that works on a ticket first.'), btn('btn-ghost', null, 'Task settings…', null, () => { ctx.plan().close(); ctx.openSettings('tasks'); }));
      return box;
    }
    return null;
  }

  function addForm() {
    const f = el('form', 'au-form');
    const inp = el('input', 'field-input');
    inp.placeholder = 'Another ticket: ABC-123';
    inp.spellcheck = false;
    inp.setAttribute('aria-label', 'Another ticket');
    const add = el('button', 'btn btn-ghost btn-sm');
    add.type = 'submit';
    add.append(icon('plus'), el('span', null, 'Add'));
    f.append(inp, add);
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      const key = inp.value.trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) { toast('Type a ticket key, like ABC-123.', 'warn'); return; }
      const row = sections().flatMap((s) => s.items).find((x) => x.key === key);
      if (row && row.lock && !/past DEV|finished/.test(row.lock.text)) { toast(`${key}: ${row.lock.text}.`, 'warn'); return; }
      if (!row || row.lock) { const i = tasks.issueOf(key); typed.push({ key, typed: true, mode: null, summary: i && i.key === key ? i.summary : '', status: i && i.key === key ? i.status : null }); }
      set(key, { on: true });
      inp.value = '';
      ctx.plan().repaint();
    });
    return f;
  }

  /** For the Today button and the popup's head. */
  const available = () => !!(info && (info.ready || info.tickets.length));
  const badge = () => (info && info.on && info.count.all ? { text: `${info.count.done}/${info.count.all}`, needs: needs(), on: true }
    : info && info.on ? { text: null, needs: needs(), on: true } : null);

  // ------------------------------------------------------------ log of a ticket, history

  let shown = null;
  function closeLog() {
    shown = null;
    $overlay.hidden = true;
    $overlay.ownerDocument.removeEventListener('keydown', onKey, true);
  }
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeLog(); } }
  $overlay.addEventListener('mousedown', (e) => { if (e.target === $overlay) closeLog(); });

  async function openLog(key = null) {
    shown = { key };
    paintLog(null);
    if (key) loadBrief(shown);
    if ($overlay.hidden) { $overlay.hidden = false; $overlay.ownerDocument.addEventListener('keydown', onKey, true); }
    const mine = shown;
    const r = await api(`/api/auto/log${key ? `?key=${encodeURIComponent(key)}` : ''}`).catch((e) => ({ events: [], error: e.message }));
    if (shown === mine) paintLog(r.events, r.error);
  }

  /** The ticket's short summary comes on its own: the log never waits for it. */
  async function loadBrief(mine) {
    const b = await api(`/api/auto/brief?key=${encodeURIComponent(mine.key)}`).catch((e) => ({ state: 'error', error: e.message }));
    mine.brief = b;
    if (shown !== mine) return;
    const box = $modal.querySelector('.au-brief');
    if (box) box.replaceWith(briefBox(mine));
    const sum = $modal.querySelector('.au-logtop .au-sum');
    if (sum && !sum.textContent && b.summary) sum.textContent = b.summary;
  }

  /** What it asks for | Done when | What Claude will do. Text of a ticket: textContent only. */
  function briefBox(s) {
    const box = el('div', 'au-brief');
    const b = s.brief;
    const part = (title, rows, cls = '') => {
      const d = el('div', `au-b ${cls}`.trim());
      d.append(el('b', null, title));
      if (Array.isArray(rows)) { const u = el('ul'); for (const r of rows) u.append(el('li', null, r)); d.append(u); } else d.append(el('div', 'au-dim', rows));
      box.append(d);
    };
    if (!b) part('What it asks for', 'Reading the ticket…');
    else if (b.state === 'ok') {
      part('What it asks for', b.ask);
      part('Done when', b.done.length ? b.done : 'The ticket does not say.', 'done');
      if (b.out.length) part('Not in this ticket', b.out);
      if (b.stale) box.append(el('div', 'au-dim', 'Jira could not be read now: this is the last summary.'));
    } else if (b.state === 'raw') {
      part('The ticket, as written (Claude could not summarise it)', []);
      box.lastChild.lastChild.replaceWith(el('div', 'au-raw', `${b.text}${b.cut ? ' …' : ''}`));
    } else part('What it asks for', b.state === 'empty' ? 'The ticket has no description.' : b.state === 'nojira' ? 'Set up Jira in Task settings to see it here.' : `Couldn't read it: ${b.error}`);
    if (s.plan) {
      part('What Claude will do', s.plan.will, 'plan');
      if (s.plan.wont.length) part('What it leaves out', s.plan.wont);
    }
    return box;
  }

  const dayName = (day) => {
    const d = new Date(`${day}T00:00:00`);
    const s = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
    return d.toDateString() === new Date().toDateString() ? `Today · ${s}` : s;
  };

  function paintLog(events, error) {
    const key = shown.key;
    const t = key && info ? info.tickets.find((x) => x.key === key) : null;
    const head = el('div', 'pl-head');
    head.append(icon(key ? 'eye' : 'history', 'modal-icon'), el('h2', null, key ? key : 'Auto history'), el('span', 'grow'));
    if (!key) head.append(el('span', 'au-dim', 'last 60 days'));
    const x = el('button', 'icon-btn');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.append(icon('x'));
    x.addEventListener('click', closeLog);
    head.append(x);
    const body = el('div', 'pl-list');
    if (key) {
      const n = el('div', 'au-logtop');
      n.append(el('div', 'au-sum', (t && t.summary) || (shown.brief && shown.brief.summary) || ''));
      if (t) n.append(el('div', null, sayOf(t, info).text));
      const said = (events || []).filter((e) => e.plan);
      shown.plan = said.length ? said[said.length - 1].plan : null;
      body.append(n, briefBox(shown));
    }
    const dot = (d) => (d === 'ok' ? icon('check', 'au-ok') : el('span', `au-dot ${d}`));
    if (!events) body.append(el('div', 'pl-empty', 'Reading…'));
    else if (error) body.append(el('div', 'pl-empty', `Couldn't read it: ${error}`));
    else if (!events.length) body.append(el('div', 'pl-empty', 'Nothing yet.'));
    else if (key) {
      const chosen = events.flatMap((e) => e.chosen || []);
      if (chosen.length) body.append(el('div', 'au-lane', 'Chosen by Claude'));
      for (const x of chosen) {
        const r = el('div', 'au-chose');
        r.append(el('span', null, x.q ? `${x.q}: ${x.took}` : x.took));
        if (x.not) r.append(el('small', null, `Not taken: ${x.not}`));
        body.append(r);
      }
      let day = '';
      for (const e of events) {
        if (e.day !== day) { day = e.day; body.append(el('div', 'au-lane', dayName(day))); }
        const l = logText(e);
        const r = el('div', 'au-tl');
        r.append(el('span', 'au-dim', hhmm(e.at)), dot(l.dot), el('span', null, l.text));
        body.append(r);
        if (e.left && e.left.length) {
          const lr = el('div', 'au-tl');
          lr.append(el('span', 'au-dim', ''), dot('soon'), el('span', 'au-dim', `Left out: ${e.left.join(', ')}`));
          body.append(lr);
        }
      }
    } else {
      for (const d of daysOf(events)) {
        const count = (s) => d.items.filter((i) => i.state === s).length;
        const parts = [['done', 'done'], ['prepared', 'prepared'], ['stopped', 'stopped']].filter(([s]) => count(s)).map(([s, l]) => `${count(s)} ${l}`);
        const h = el('div', 'au-day');
        h.append(el('b', null, dayName(d.day)), el('span', 'au-dim', parts.join(' · ')));
        body.append(h);
        for (const i of d.items) {
          const l = logText(i.last);
          const r = el('div', 'au-li');
          const s = el('span', 'au-what', `${l.text}${i.to - i.from >= 60_000 ? ` · ${ago(i.from, i.to)}` : ''}`);
          s.title = s.textContent;
          r.append(dot(i.state === 'done' ? 'ok' : i.state === 'stopped' ? 'stop' : i.state === 'prepared' ? 'ready' : l.dot), keyBtn({ key: i.key }), s);
          body.append(r);
        }
      }
    }
    const foot = el('div', 'pl-foot');
    foot.append(el('span', 'grow'));
    if (key) {
      if (t && t.restart) foot.append(btn('btn-ghost', 'refresh', 'Start over', 'Read and plan it again from the beginning, in a new conversation', async () => { if (await startOver(t)) closeLog(); }));
      const again = async (fn) => { const r = await fn(); if (r) closeLog(); };
      if (t && t.sessionId) foot.append(btn('btn-ghost', 'app-window', 'Open its terminal', 'Its tab in the csm-auto window', () => again(() => openTab(t))));
      if (t && t.lane === 'watch') foot.append(btn('btn-ghost', 'ban', 'Stop watching', 'QA and review rounds no longer start for it', () => again(() => post('/api/auto/stop', { key }, key))));
      else if (t && ['working', 'waiting', 'idle', 'paused'].includes(t.state)) foot.append(btn('btn-ghost', 'ban', 'Stop it', 'Stop its session; the conversation is kept', () => again(() => post('/api/auto/stop', { key }, key))));
      else if (t && t.start && ['stopped', 'failed', 'ended'].includes(t.state)) foot.append(btn('btn-primary', 'play', 'Start again', `Run ${STEP_NAME[t.start]} again`, () => again(() => startAgain(t))));
    } else {
      foot.append(btn('btn-ghost', 'copy', 'Copy today', 'Today’s tickets and how they ended, one line each', async () => {
        const d = daysOf(events || []).find((y) => dayName(y.day).startsWith('Today'));
        if (!d) { toast('Nothing in Auto today.', 'warn'); return; }
        try { await navigator.clipboard.writeText(d.items.map((i) => `${i.key} - ${logText(i.last).text}`).join('\n')); toast('Copied.', 'ok'); } catch { toast('The clipboard refused.', 'err'); }
      }));
    }
    $modal.replaceChildren(head, body, foot);
  }

  // ------------------------------------------------------------ Task settings › Auto

  function presetOf(items) {
    if (!checklist) return 'custom';
    for (const [p, want] of Object.entries(checklist.presets)) {
      if (checklist.groups.every((g) => g.items.every((i) => items[i.id] === want[i.id]))) return p;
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
    sec.append(el('p', 'desc', 'What Claude does by itself on a ticket set to Auto (Today’s plan › Auto). A ticket set to Approve asks everything. A change applies from the next step csm sends.'));
    const bar = el('div', 'au-presets');
    bar.append(el('span', 'field-label', 'Start from'));
    const seg = el('span', 'au-mode');
    const cur = presetOf(a.items);
    for (const p of Object.keys(checklist.presets)) {
      const b = el('button', p === cur ? 'on' : '', checklist.names[p]);
      b.type = 'button';
      b.addEventListener('click', () => {
        a.items = { ...checklist.presets[p] };
        if (p === 'full') a.bypass = true;
        paintTab();
        $panel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      seg.append(b);
    }
    bar.append(seg);
    bar.append(el('span', 'au-count', cur === 'custom' ? 'Custom' : ''));
    sec.append(bar);
    const asks = el('div', 'au-asks');
    sec.append(asks);
    const cl = el('label', 'au-f');
    const cmd = el('input', 'field-input');
    cmd.value = a.command || '';
    cmd.placeholder = (tasks.info() && tasks.info().taskCommand) || '/command {key}';
    cmd.spellcheck = false;
    cmd.title = 'Runs the preparation and the code step. Empty: the task command (Task settings › Tasks).';
    cmd.addEventListener('input', () => { a.command = cmd.value.trim(); });
    cl.append(el('span', null, 'Command for Auto'), cmd);
    const ul = el('div', 'au-f');
    const us = el('span', 'au-mode');
    for (const [v, name, title] of [['aside', 'Set it aside, go on', 'Its questions wait in csm; the other tickets go on'], ['stop', 'Stop and ask', 'Claude asks in the ticket’s terminal; its lane waits']]) {
      const b = el('button', (a.unsure || 'aside') === v ? 'on' : '', name);
      b.type = 'button';
      b.title = title;
      b.addEventListener('click', () => {
        a.unsure = v;
        for (const x of us.children) x.classList.toggle('on', x === b);
        $panel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      us.append(b);
    }
    ul.append(el('span', null, 'When it has a question'), us);
    ul.title = 'A thing set to Ask me, or a choice with no clear best answer';
    sec.append(cl, ul);
    const by = el('label', 'toggle au-item au-bypass');
    const byCb = el('input');
    byCb.type = 'checkbox';
    byCb.checked = !!a.bypass;
    byCb.addEventListener('change', () => { a.bypass = byCb.checked; });
    by.append(byCb, el('span', 'au-it-l', 'Bypass permissions'), el('span', 'au-it-h', 'Claude Code itself asks nothing; csm’s guard still refuses what is listed at the bottom'));
    sec.append(by);
    checklist.groups.forEach((g, gi) => {
      const gh = el('div', 'au-grp');
      gh.append(el('b', null, `${gi + 1}. ${g.label}`), el('span', 'au-src', g.src));
      sec.append(gh);
      for (const it of g.items) {
        const l = el('div', 'au-c3');
        const name = el('span', 'au-c3-l', it.label);
        if (it.hint) name.append(el('small', null, it.hint));
        const m = el('span', 'au-mode x3');
        m.setAttribute('role', 'group');
        m.setAttribute('aria-label', it.label);
        for (const [v, text] of [['do', 'Do it'], ['ask', 'Ask me'], ['skip', 'Skip']]) {
          const b = el('button', v, text);
          b.type = 'button';
          b.dataset.auto = `${it.id}:${v}`;
          const set = () => { const on = a.items[it.id] === v; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); };
          set();
          if ((v === 'skip' && it.noSkip) || (v === 'do' && it.noDo)) {
            b.disabled = true;
            b.title = v === 'skip' ? 'The ticket can’t go on without it' : 'Only you can do this one';
          }
          b.addEventListener('click', () => {
            a.items[it.id] = v;
            for (const x of m.children) { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', String(x === b)); }
            paintCount();
            $panel.dispatchEvent(new Event('change', { bubbles: true }));
          });
          m.append(b);
        }
        l.append(name, m);
        sec.append(l);
      }
    });
    const w = el('div', 'au-grp');
    w.append(el('b', null, 'Watching and sessions'));
    sec.append(w);
    const chk = (key, label) => {
      const l = el('label', 'toggle au-item au-chk');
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
    const ll = el('label', 'field-label', 'Language of a ticket’s summary');
    const lang = el('input', 'field-input');
    lang.value = a.lang || 'English';
    lang.placeholder = 'English';
    lang.maxLength = 30;
    lang.spellcheck = false;
    lang.addEventListener('input', () => { a.lang = lang.value.trim() || 'English'; });
    sec.append(ll, lang, el('p', 'hint', 'Click a ticket’s key in Auto to see what it asks for and when it is done. Claude reads the ticket once, and again only when it changes.'));
    const dl = el('label', 'field-label', 'Other domains links may point to');
    const dom = el('input', 'field-input');
    dom.value = (a.domains || []).join(', ');
    dom.placeholder = 'example.com';
    dom.spellcheck = false;
    dom.addEventListener('input', () => { a.domains = dom.value.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean); });
    sec.append(dl, dom, el('p', 'hint', 'Always allowed: the Jira site, github.com and the staging sheet’s host. A comment or PR text with a link anywhere else is refused by the guard. Add your company’s domain and a step may also call its DEV / STG hosts.'));
    const never = el('div', 'au-never');
    never.append(el('b', null, 'Never, whatever is chosen: '), document.createTextNode('push or merge into the release branch · release deploys · force-push anywhere but the ticket’s own branch · deleting a Jira issue · creating one without asking · another ticket’s Jira issue, branch or PR · links outside the allowed domains · claude.ai connectors · writes to tools named after the release environment · changing csm’s own files. The branches and deploys before the release (DEV, STG) are not held here.'));
    sec.append(never);
    const sec2 = el('div', 'secure');
    sec2.append(icon('shield-check'), el('span', null, 'Kept in ~/.claude/csm-settings.json. Each step writes the ticket’s file (~/.claude/csm-auto/tickets) that the skills and the guard read; the skills append what they did to results.jsonl.'));
    sec.append(sec2);
    $panel.replaceChildren(sec);
    paintCount();
    function paintCount() {
      const all = checklist.groups.flatMap((g) => g.items);
      const of = (v) => all.filter((i) => a.items[i.id] === v).map((i) => i.label);
      const ask = of('ask');
      const skip = of('skip');
      asks.replaceChildren(el('b', null, ask.length ? `Asks you about ${ask.length}: ` : 'Asks nothing of this list. '), document.createTextNode(ask.join(' · ')));
      if (skip.length) asks.append(el('br'), el('b', null, `Leaves out ${skip.length}: `), document.createTextNode(skip.join(' · ')));
      const c = presetOf(a.items);
      bar.querySelector('.au-count').textContent = c === 'custom' ? 'Custom' : '';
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

  // Every 5s while something is in Auto and the page is seen, else now and then.
  load();
  let ticks = 0;
  setInterval(() => {
    ticks++;
    if (document.visibilityState !== 'visible') return;
    if ((info && info.tickets.some((t) => t.lane !== 'done')) || ticks % 4 === 0) load();
  }, 5000);

  return {
    hooks, load, info: () => info, isOlder, strip, chips, cardLine, tabBody, resetPick, available, badge,
    repaint: () => paintStrips(),
    openHistory: () => openLog(null), closeLog, openAnswers, dialogOpen: () => !$overlay.hidden || !$ans.hidden, overlays: [$overlay, $ans],
  };
}
