/**
 * GitHub activity — the bell in the header and its popup: what other people
 * did on your PRs (comments, approvals, merges) and on the PRs you reviewed
 * (your comments resolved or answered, merged). The agent finds it
 * (activityService.js); asking for the list is what keeps it checked.
 *
 * Other people's comment text is only ever set as text (textContent), never
 * as HTML.
 */

const KINDS = [
  { k: 'comment', icon: 'message-circle', name: 'Someone comments on my PR', sub: 'A review with a summary, a thread, a reply in a thread, a Conversation comment' },
  { k: 'approve', icon: 'circle-check', name: 'Someone approves my PR', sub: 'Also when an approval is dismissed (a push did it)' },
  { k: 'merge', icon: 'git-merge', name: 'My PR is merged into the release branch', sub: 'Into another branch: only in the list' },
  { k: 'resolve', icon: 'check-check', name: 'Someone resolves my comment', sub: 'On a PR I reviewed (the author fixed it?), or a thread on mine' },
  { k: 'reply', icon: 'corner-down-right', name: 'Someone replies to my comment', sub: 'On a PR I reviewed' },
  { k: 'reviewedMerge', icon: 'git-merge', name: 'A PR I reviewed is merged', sub: 'Off by default: most of them are' },
  { k: 'reset', icon: 'history', name: 'A reset takes my ticket out of an environment', sub: 'While it is still being tested (Deploys tab): merge it again' },
  { k: 'fixOn', icon: 'user-check', name: 'My fix is on DEV / STG', sub: 'Every commit is deployed there after a QA failure or a merge that missed some: ask QA to test again' },
  { k: 'ready', icon: 'send', name: 'A ticket I watch is ready to release', sub: 'Select tasks › More › Watch' },
  { k: 'auto', icon: 'bot', name: 'Auto: a ticket waits for me, a round starts', sub: 'Today’s plan › Auto — also when it stops watching or reaches the round limit' },
];
const ICON = {
  comment: 'message-circle', approve: 'circle-check', merge: 'git-merge', resolve: 'check-check', reply: 'corner-down-right', reviewedMerge: 'git-merge', reset: 'history', fixOn: 'user-check', ready: 'send',
  qaFail: 'circle-alert', jiraAsk: 'message-circle', qaPass: 'circle-check', jiraMention: 'bell', auto: 'bot',
};
/** Jira comments (Task settings › Notify › Jira comments has their rows: comments.js). */
const JIRA = new Set(['qaFail', 'jiraAsk', 'qaPass', 'jiraMention']);
/** A reviewer's level at the start of a comment: "[HIGH] …". */
const LEVEL_RE = /^\[(blocker|critical|high|medium|low|nit)\]\s*/i;

/**
 * @param {Object} ctx  helpers from app.js
 */
export function createActivity(ctx) {
  const { api, el, icon, toast, tasks } = ctx;
  const $ = (id) => document.getElementById(id); // resolved now, while still in the page
  const $bell = $('gh-bell');
  const $cnt = $('gh-bell-n');
  const $kinds = $('set-act-kinds');
  const $every = $('set-act-every');
  /** @type {any} last GET /api/activity */
  let data = null;
  let loading = null;
  /** The popup while open: { pop, doc, onDoc, onKey }. */
  let open = null;
  let tab = 'all';
  /** An item to bring into view (a notification was clicked). */
  let focusId = null;

  const refOf = (e) => `${String(e.repo).toLowerCase()}#${e.number}`;
  const repoName = (e) => String(e.repo).split('/').pop();

  function load() {
    if (loading) return loading;
    loading = api('/api/activity')
      .then((d) => { data = d; paint(); return d; })
      .catch(() => data)
      .finally(() => { loading = null; });
    return loading;
  }

  function paint() {
    const on = !!(data && data.configured);
    $bell.hidden = !on;
    const n = on ? data.unread : 0;
    $cnt.textContent = n > 99 ? '99+' : String(n);
    $cnt.hidden = !n;
    $bell.title = n ? `GitHub activity: ${n} not read yet` : 'GitHub activity on your PRs and the PRs you reviewed';
    $bell.setAttribute('aria-label', $bell.title);
    // A blue dot on the PR chip of a task with something not read yet.
    const unread = new Set(on ? data.events.filter((e) => !e.read && e.mine && !e.jira && !e.auto).map(refOf) : []);
    if (tasks.setUnreadPrs(unread)) ctx.rerenderIfTasks();
    if (open) fill();
  }

  // ------------------------------------------------------------- the popup

  const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const dayKey = (ms) => new Date(ms).toDateString();
  function dayName(ms) {
    const today = new Date();
    if (dayKey(ms) === today.toDateString()) return 'Today';
    const y = new Date(today);
    y.setDate(today.getDate() - 1);
    if (dayKey(ms) === y.toDateString()) return 'Yesterday';
    return new Date(ms).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  }
  function when(ms) {
    return dayKey(ms) === new Date().toDateString() ? hhmm(ms) : `${new Date(ms).toLocaleDateString(undefined, { weekday: 'short' })} ${hhmm(ms)}`;
  }
  function ago(ms) {
    const m = Math.round((Date.now() - ms) / 60_000);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `at ${hhmm(ms)}`;
  }

  /** "oh-api #12" as a mono span. */
  const prName = (e) => el('span', 'pr', `${repoName(e)} #${e.number}`);
  const b = (t) => el('b', null, t);

  function headline(e) {
    const t = el('div', 't');
    const n = e.count || 1;
    const add = (...parts) => { for (const p of parts) t.append(typeof p === 'string' ? document.createTextNode(p) : p); };
    switch (e.kind) {
      case 'comment':
        if (e.sub === 'review') add(b(e.by), ' reviewed ', prName(e), n > 1 ? ` · ${n - 1} comment${n === 2 ? '' : 's'} with it` : '');
        else if (e.sub === 'reply') add(b(e.by), n > 1 ? ` replied in ${n} threads on ` : ' replied in a thread on ', prName(e));
        else add(b(e.by), n > 1 ? ` left ${n} comments on ` : ' commented on ', prName(e));
        if (e.blocking) t.append(el('span', 'need', 'needs your answer'));
        break;
      case 'approve':
        if (e.sub === 'dismissed') add(b(e.by), "'s approval of ", prName(e), ' was dismissed');
        else add(b(e.by), ' approved ', prName(e), ` → ${e.base}`);
        break;
      case 'merge':
        add(prName(e), ' merged into ', b(e.base));
        break;
      case 'resolve':
        if (e.mine) add(b(e.by), n > 1 ? ` resolved ${n} threads on ` : ' resolved a thread on ', prName(e));
        else add(b(e.by), ' resolved ', b(n > 1 ? `${n} of your comments` : 'your comment'), ' on ', prName(e));
        break;
      case 'reply':
        add(b(e.by), n > 1 ? ` replied to ${n} of your comments on ` : ' replied to your comment on ', prName(e));
        break;
      case 'reviewedMerge':
        add(prName(e), ' you reviewed was merged into ', b(e.base));
        break;
      case 'reset':
        add(e.by ? b(e.by) : 'Someone', ' reset ', b(e.base), `${e.env ? ` (${e.env})` : ''}: `, el('span', 'pr', e.key || 'your ticket'), ' was taken out', el('span', 'pr', ` · ${repoName(e)}`));
        break;
      case 'fixOn':
        add(el('span', 'pr', e.key || 'Your ticket'), ' is on ', b(e.env || e.base), ' with every commit');
        break;
      case 'ready':
        add(el('span', 'pr', e.key || 'A ticket you watch'), ' is ', b(e.text || 'ready to release'));
        break;
      case 'auto':
        // The key is on the line below: the text without it.
        {
          const rest = String(e.text || '').replace(new RegExp(`^${String(e.key || '').replace(/[-]/g, '\\-')}(?!\\d):?\\s*`), '');
          add(rest ? rest[0].toUpperCase() + rest.slice(1) : 'Auto');
        }
        if (e.what === 'waiting' || e.what === 'asks') t.append(el('span', 'need', 'waits for you'));
        break;
      case 'qaFail':
        add(b(e.by), ` reported ${e.result === 'blocked' ? 'it could not be tested' : e.result === 'incomplete' ? 'testing is not finished' : 'a failure'}${e.env ? ` on ${String(e.env).toUpperCase()}` : ''}`);
        break;
      case 'jiraAsk':
        add(b(e.by), e.role ? el('span', `role ${e.role === 'QA' ? 'qa' : 'pl'}`, e.role) : '', e.ai ? ' asked you something' : ' wrote to you');
        if (e.due) t.append(el('span', 'need', `reply by ${when(e.due)}`));
        break;
      case 'qaPass':
        add(b(e.by), ` passed it${e.env ? ` on ${String(e.env).toUpperCase()}` : ''}`);
        break;
      case 'jiraMention':
        add(b(e.by), ' mentioned you');
        break;
      default:
        add(prName(e));
    }
    return t;
  }

  /** Comment text, with a reviewer's leading "[HIGH]" picked out. Text only. */
  function quote(text) {
    const q = el('div', 'q');
    const m = LEVEL_RE.exec(text);
    if (m) q.append(el('span', 'lv', `[${m[1].toUpperCase()}]`), document.createTextNode(` ${text.slice(m[0].length)}`));
    else q.textContent = text;
    return q;
  }

  function link(cls, iconName, label, url, e, title) {
    const a = el('a', `btn ${cls}`);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.append(icon(iconName), el('span', null, label));
    if (title) a.title = title;
    a.addEventListener('click', () => markRead([e.id]));
    return a;
  }
  function button(cls, iconName, label, title, onClick) {
    const x = el('button', `btn ${cls}`);
    x.type = 'button';
    x.append(icon(iconName), el('span', null, label));
    if (title) x.title = title;
    x.addEventListener('click', (ev) => { ev.stopPropagation(); onClick(x); });
    return x;
  }

  function actions(e) {
    const acts = el('div', 'acts');
    const gh = /^https:\/\/github\.com\//.test(e.url) ? e.url : e.prUrl;
    if (e.kind === 'comment' && e.mine) {
      const step = tasks.feedbackStep(e.key);
      if (step) {
        acts.append(button('btn-primary', 'play', step.command, step.live
          ? `Switch to “${step.title}” (open now; it did this task's work) and copy ${step.command} to paste there`
          : `Resume “${step.title}” (it did this task's work) and send it ${step.command}`, (x) => {
          markRead([e.id]);
          step.run(x);
        }));
        acts.lastChild.querySelector('span').classList.add('mono');
      }
      acts.append(link('btn-ghost', 'external-link', 'On GitHub', gh, e));
    } else if (e.kind === 'merge') {
      if (e.base === tasks.masterName()) {
        acts.append(button('btn-ghost', 'git-merge', 'Show in the list', 'The conversations whose work is in master (filter In master)', () => {
          markRead([e.id]);
          close();
          ctx.showInMaster();
        }));
      }
      acts.append(link('btn-ghost', 'external-link', 'On GitHub', e.prUrl, e));
    } else if (e.kind === 'resolve') {
      if (e.changesUrl) acts.append(link('btn-ghost', 'file-code', 'Changes since your review', e.changesUrl, e, 'What the author pushed after your last review'));
      acts.append(link('btn-ghost', 'external-link', 'On GitHub', gh, e));
    } else if (e.kind === 'reply') {
      acts.append(link('btn-ghost', 'external-link', 'Open the thread', gh, e));
    } else if (JIRA.has(e.kind)) {
      const cid = String(e.id || '').replace(/^jira:/, '');
      const step = e.kind === 'qaFail' ? tasks.commentStep(e.key, 'qaFix') : e.kind === 'jiraAsk' ? tasks.commentStep(e.key, 'qaReply', cid) : null;
      if (step) {
        acts.append(button('btn-primary', 'play', step.command, step.live
          ? `Switch to “${step.title}” (open now; it did this task's work) and copy ${step.command} to paste there`
          : `Resume “${step.title}” (it did this task's work) and send it ${step.command}`, (x) => {
          markRead([e.id]);
          step.run(x);
        }));
        acts.lastChild.querySelector('span').classList.add('mono');
      }
      if (/^https:\/\//.test(e.url || '')) acts.append(link('btn-ghost', 'external-link', 'Open in Jira', e.url, e));
    } else if (e.kind === 'auto') {
      if (e.what === 'asks') {
        acts.append(button('btn-primary', 'check', 'Answer', 'The questions of the tickets Auto set aside', () => { markRead([e.id]); ctx.answerAuto(); }));
      } else if (/^[A-Z][A-Z0-9_]*-\d+$/.test(e.key || '') && e.what !== 'done') {
        acts.append(button('btn-primary', 'app-window', 'Open its tab', 'The ticket’s Claude session, in the csm-auto window', async (x) => {
          markRead([e.id]);
          x.disabled = true;
          try { await api('/api/auto/tab', { method: 'POST', body: JSON.stringify({ key: e.key }) }); } catch (err) { toast(err.message || String(err), 'warn'); }
          x.disabled = false;
        }));
      }
    } else if (e.kind === 'fixOn') {
      const step = tasks.commentStep(e.key, 'askQa');
      if (step) {
        acts.append(button('btn-primary', 'user-check', step.command, step.live
          ? `Switch to “${step.title}” (open now; it did this task's work) and copy ${step.command} to paste there`
          : `Resume “${step.title}” (it did this task's work) and send it ${step.command}`, (x) => {
          markRead([e.id]);
          step.run(x);
        }));
        acts.lastChild.querySelector('span').classList.add('mono');
      }
      if (/^https:\/\/github\.com\//.test(e.url)) acts.append(link('btn-ghost', 'external-link', 'The deploy run', e.url, e));
    } else if (e.kind === 'ready') {
      acts.append(button('btn-primary', 'send', 'Post PR…', 'Check its PR and post it for review', () => { markRead([e.id]); close(); tasks.postPr(e.key); }));
      if (/^https:\/\/github\.com\//.test(e.url)) acts.append(link('btn-ghost', 'external-link', 'On GitHub', e.url, e));
    } else if (e.kind === 'reset') {
      const step = tasks.remergeStep(e.key, e.base);
      if (step) {
        acts.append(button('btn-primary', 'play', step.command, step.live
          ? `Switch to “${step.title}” (open now; it did this task's work) and copy ${step.command} to paste there`
          : `Resume “${step.title}” (it did this task's work) and send it ${step.command}`, (x) => {
          markRead([e.id]);
          step.run(x);
        }));
        acts.lastChild.querySelector('span').classList.add('mono');
      }
      if (/^https:\/\/github\.com\//.test(e.url)) acts.append(link('btn-ghost', 'external-link', 'Branch activity', e.url, e, `Who pushed to ${e.base}, and when`));
    } else {
      acts.append(link('btn-ghost', 'external-link', 'On GitHub', gh, e));
    }
    return acts;
  }

  function item(e) {
    const box = el('div', `gh-ev k-${e.kind}${e.read ? '' : ' unread'}${e.id === focusId ? ' focus' : ''}`);
    box.dataset.id = e.id;
    const ic = el('span', 'ic');
    ic.append(icon(ICON[e.kind] || 'bell'));
    const bd = el('div', 'bd');
    bd.append(headline(e));
    const m = el('div', 'm');
    // Auto's own events (key AUTO: not a ticket) carry no key line.
    if (e.key && !(e.kind === 'auto' && !/-\d+$/.test(e.key))) m.append(el('span', 'key', e.key));
    m.append(el('span', 'sm', titleOf(e)));
    m.append(el('span', 'tm', `${e.mine ? '' : 'you reviewed · '}${when(e.kind === 'resolve' ? e.seenAt : e.at)}`));
    bd.append(m);
    if (e.kind === 'resolve' && !e.mine) bd.append(el('div', 'm', 'your comment:'));
    if (e.text && e.jira && e.ai) {
      // Claude's one line of what the comment says (it is marked as such).
      const q = el('div', 'q');
      const mk = el('span', 'ai-s');
      mk.title = "Claude's reading of the comment";
      mk.append(icon('sparkles'));
      q.append(mk, document.createTextNode(e.text));
      bd.append(q);
    } else if (e.text && !e.auto && e.kind !== 'ready') bd.append(quote(e.text)); // Auto's text is its headline already
    if (e.kind === 'reply' && e.quote) bd.append(el('div', 'm sub', `on your comment: ${e.quote}`));
    if (e.kind === 'merge' || e.kind === 'reviewedMerge') {
      const by = el('div', 'm');
      by.append(document.createTextNode(e.by ? `by ${e.by}` : 'merged'));
      if (e.kind === 'merge' && e.base === tasks.masterName()) by.append(document.createTextNode(' · its conversations are now'), inMasterTag());
      bd.append(by);
    }
    bd.append(actions(e));
    box.append(ic, bd);
    box.addEventListener('click', (ev) => { if (!ev.target.closest('a, button') && !e.read) markRead([e.id]); });
    return box;
  }
  /** The PR's title without the task key it starts with (the key is shown next to it). */
  function titleOf(e) {
    const t = String(e.title || '');
    if (!e.key || !t.toUpperCase().startsWith(e.key.toUpperCase())) return t;
    return t.slice(e.key.length).replace(/^[\s:·|/_-]+/, '') || t;
  }
  function inMasterTag() {
    const t = el('span', 'in-master');
    t.append(icon('git-merge'), el('span', null, 'in master'));
    return t;
  }

  function fill() {
    const { pop } = open;
    pop.replaceChildren();
    const ev = data ? data.events : [];
    const head = el('div', 'gp-head');
    head.append(icon('bell'), b(ev.some((e) => e.jira) ? 'Activity' : 'GitHub activity'), el('span', 'grow'));
    if (data && data.unread) {
      const all = el('button', 'lnk', 'Mark all read');
      all.type = 'button';
      all.addEventListener('click', () => markRead(null));
      head.append(all);
    }
    const x = el('button', 'icon-btn gp-x');
    x.type = 'button';
    x.title = 'Close';
    x.setAttribute('aria-label', 'Close');
    x.append(icon('x'));
    x.addEventListener('click', close);
    head.append(x);
    pop.append(head);

    const tabs = el('div', 'gp-tabs');
    const groups = [['all', 'All', () => true], ['mine', 'My PRs', (e) => e.mine && !e.jira && !e.auto], ['reviewed', 'PRs I reviewed', (e) => !e.mine],
      ...(ev.some((e) => e.jira) ? [['jira', 'Jira', (e) => !!e.jira]] : []),
      ...(ev.some((e) => e.auto) ? [['auto', 'Auto', (e) => !!e.auto]] : [])];
    for (const [id, label, f] of groups) {
      const t = el('button', `gp-tab${tab === id ? ' on' : ''}`);
      t.type = 'button';
      t.append(document.createTextNode(label));
      const n = ev.filter((e) => f(e) && !e.read).length;
      if (n) t.append(el('span', 'n', String(n)));
      t.addEventListener('click', () => { tab = id; fill(); });
      tabs.append(t);
    }
    pop.append(tabs);

    const list = el('div', 'gp-list');
    const shown = ev.filter((groups.find((g) => g[0] === tab) || groups[0])[2]);
    if (!shown.length) {
      list.append(el('div', 'gp-empty', !data || !data.at
        ? `Nothing yet. csm looks every ${data ? data.every : 2} min while this list or the floating button is open; the first look only takes a snapshot, so only what happens after it shows here.`
        : 'Nothing in the last 14 days.'));
    }
    let sec = null;
    for (const e of shown) {
      const s = !e.read ? 'New' : dayName(e.seenAt || e.at);
      if (s !== sec) { list.append(el('div', 'gp-sec', s)); sec = s; }
      list.append(item(e));
    }
    pop.append(list);

    const foot = el('div', 'gp-foot');
    const again = el('button', 'icon-btn');
    again.type = 'button';
    again.title = 'Check now';
    again.setAttribute('aria-label', 'Check now');
    again.append(icon('refresh'));
    again.addEventListener('click', checkNow);
    const txt = el('span', 'grow');
    if (data && data.checking) txt.textContent = 'Checking…';
    else if (data && data.error) { txt.textContent = `Couldn't check: ${data.error}`; txt.classList.add('err'); }
    else txt.textContent = `${data && data.at ? `Checked ${ago(data.at)}` : 'Not checked yet'} · every ${data ? data.every : 2} min · bots and your own actions left out`;
    const gear = el('button', 'icon-btn');
    gear.type = 'button';
    gear.title = 'Task settings › GitHub activity & notifications';
    gear.setAttribute('aria-label', gear.title);
    gear.append(icon('settings'));
    gear.addEventListener('click', () => {
      close();
      openSettings();
    });
    foot.append(again, txt, gear);
    pop.append(foot);

    if (focusId) {
      const node = list.querySelector(`[data-id="${CSS.escape(focusId)}"]`);
      if (node) node.scrollIntoView({ block: 'nearest' });
    }
  }

  async function checkNow(evt) {
    const btn = evt && evt.currentTarget;
    if (btn) btn.disabled = true;
    try {
      data = await api('/api/activity/check', { method: 'POST' });
      paint();
    } catch (err) {
      toast(`Couldn't check GitHub: ${err.message}`, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /** @param {string[]|null} ids  null = all */
  async function markRead(ids) {
    if (!data) return;
    const left = data.events.filter((e) => !e.read && (!ids || ids.includes(e.id)));
    if (!left.length) return;
    for (const e of left) e.read = true;
    data.unread = data.events.filter((e) => !e.read).length;
    paint();
    try {
      await api('/api/activity/read', { method: 'POST', body: JSON.stringify(ids ? { ids } : { all: true }) });
    } catch { /* the next load shows them again */ }
  }

  /** Task settings, on the Notify tab. */
  function openSettings() {
    close();
    return tasks.openSettings('notify');
  }
  /** Open the popup; `id` = bring that event into view (a notification was clicked). */
  function show(id) {
    focusId = id || null;
    if (id) tab = 'all';
    if (open && !open.pop.isConnected) close();
    if (!open) {
      const bar = $bell.closest('.topbar');
      const doc = $bell.ownerDocument;
      const pop = el('div', 'gh-pop');
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', 'GitHub activity');
      bar.append(pop);
      const onDoc = (ev) => { if (!pop.contains(ev.target) && !$bell.contains(ev.target)) close(); };
      const onKey = (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); close(); $bell.focus(); } };
      doc.addEventListener('click', onDoc, true);
      doc.addEventListener('keydown', onKey, true);
      open = { pop, doc, onDoc, onKey };
      $bell.classList.add('on');
      $bell.setAttribute('aria-expanded', 'true');
    }
    fill();
    load();
    if (id) markRead([id]);
  }
  function close() {
    if (!open) return;
    const { pop, doc, onDoc, onKey } = open;
    pop.remove();
    doc.removeEventListener('click', onDoc, true);
    doc.removeEventListener('keydown', onKey, true);
    open = null;
    focusId = null;
    $bell.classList.remove('on');
    $bell.setAttribute('aria-expanded', 'false');
  }
  $bell.addEventListener('click', (ev) => {
    ev.stopPropagation();
    // Its popup went with a pinned window that closed: start again.
    if (open && !open.pop.isConnected) close();
    if (open) close(); else show();
  });

  // ------------------------------------------------- Task settings section

  function settingsOpen(s) {
    const a = s.activity;
    $every.value = String(a.every);
    $kinds.replaceChildren(...KINDS.map((x) => {
      const tr = el('tr');
      const td = el('td');
      const tg = el('span', `tg k-${x.k}`);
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
        cb.dataset.act = `${part}.${x.k}`;
        cb.setAttribute('aria-label', `${x.name}: ${part === 'notify' ? 'Windows notification' : 'in the list'}`);
        c.append(cb);
        tr.append(c);
      }
      return tr;
    }));
  }
  function settingsCollect(s) {
    s.activity = { every: Number($every.value) || 2, notify: { ...s.activity.notify }, list: { ...s.activity.list } };
    for (const cb of $kinds.querySelectorAll('input[data-act]')) {
      const [part, k] = cb.dataset.act.split('.');
      s.activity[part][k] = cb.checked;
    }
  }

  load();
  setInterval(() => { if (!document.hidden) load(); }, 60_000);

  return {
    load,
    show,
    close,
    openSettings,
    isOpen: () => !!open,
    hooks: { settingsOpen, settingsCollect, settingsSaved: () => load() },
  };
}
