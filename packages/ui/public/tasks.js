/**
 * Tasks — conversations tied to Jira tasks (see core/tasks.js).
 *
 *  - the "Tasks" layout: routines row, one group per task (head line sticky,
 *    PRs + next step under it), finished tasks folded, No task last;
 *  - the task chip / Link button on rows in every layout, and its menu;
 *  - the Link dialog and Task settings.
 *
 * Task-level data (Jira status, PRs, next step, routines) comes from
 * GET /api/tasks; rows are the ones app.js builds (buildRow), so open, star,
 * delete and live status work exactly as in Folders / Recent.
 */

const SOURCE_NOTE = {
  linked: 'linked by you',
  rename: 'via /rename',
  command: 'via its first command',
  prompt: 'guessed from the first prompt',
  aiTitle: 'guessed from the AI title',
};

const folderBase = (p) => String(p || '').split(/[\\/]+/).filter(Boolean).pop() || String(p || '');

/**
 * @param {Object} ctx  helpers from app.js
 */
export function createTasks(ctx) {
  const { api, el, icon, toast, timeAgo } = ctx;
  const $ = (id) => document.getElementById(id); // resolved now, while still in the page
  /** @type {any} last /api/tasks answer */
  let info = null;
  let loading = null;
  let showFinished = false;
  let routinesAll = false;
  let openMenu = null;

  const $count = $('tasks-count');
  const $sync = $('jira-sync');
  const $syncText = $('jira-sync-text');
  const $settingsBtn = $('task-settings');

  // ---------------------------------------------------------------- data

  /**
   * Fetch /api/tasks. `key`: one task's session just went idle (refresh it
   * now); `force`: Settings changed.
   */
  function load(opts = {}) {
    if (loading && !opts.force && !opts.key) return loading;
    const qs = opts.force ? '?force=1' : opts.key ? `?refresh=${encodeURIComponent(opts.key)}` : '';
    const p = api(`/api/tasks${qs}`)
      .then((d) => { info = d; paintChrome(); return d; })
      .catch(() => info)
      .finally(() => { if (loading === p) loading = null; });
    loading = p;
    return p;
  }

  const rollupOf = (key) => (info && info.rollup && info.rollup[key]) || key;
  const taskInfo = (rk) => (info && info.tasks && info.tasks[rk]) || null;
  const issueOf = (key) => {
    const t = taskInfo(key);
    if (t && t.issue && t.issue.key === key) return t.issue;
    return t ? t.issue : null;
  };
  const jiraUrl = (key) => (info && info.jiraSite ? `${info.jiraSite}/browse/${encodeURIComponent(key)}` : null);

  function paintChrome() {
    const n = info ? info.actionable : 0;
    $count.textContent = String(n);
    $count.hidden = !n;
    const jira = info && info.configured && info.configured.jira;
    $sync.hidden = !jira;
    if (jira) {
      const j = info.jira || {};
      $syncText.textContent = j.error ? 'Jira · error' : j.at ? `Jira · ${timeAgo(j.at)}` : 'Jira · no token';
      $sync.classList.toggle('err', !!j.error);
      $sync.title = j.error
        ? `Jira: ${j.error} — click for Task settings`
        : j.at ? `Jira statuses read ${new Date(j.at).toLocaleTimeString()} — click for Task settings` : 'Add a Jira API token in Task settings to see statuses';
    }
  }

  // ------------------------------------------------------------ pieces

  function statusKind(issue) {
    if (!issue || !issue.status) return 'todo';
    const s = issue.status.toLowerCase();
    const has = (list) => Array.isArray(list) && list.some((x) => x.toLowerCase() === s);
    const k = (info && info.statusKinds) || {};
    if (has(info && info.finishedStatuses)) return 'done';
    if (has(k.ready)) return 'ready';
    if (has(k.inReview)) return 'review';
    if (has(k.merged)) return 'merged';
    if (has(k.inProgress)) return 'progress';
    if (issue.statusCategory === 'done') return 'done';
    if (issue.statusCategory === 'indeterminate') return 'progress';
    return 'todo';
  }

  function pill(issue) {
    const p = el('span', `st st-${statusKind(issue)}`, issue.status);
    p.title = `Jira status: ${issue.status}`;
    return p;
  }

  function prKind(p) {
    if (p.state === 'MERGED') return { cls: 'merged', icon: 'git-merge', label: 'Merged' };
    if (p.state === 'CLOSED') return { cls: 'draft', icon: 'git-pull-request', label: 'Closed' };
    if (p.reviewDecision === 'CHANGES_REQUESTED' || p.unresolved > 0) {
      const parts = [];
      if (p.reviewDecision === 'CHANGES_REQUESTED') parts.push('Changes requested');
      if (p.unresolved > 0) parts.push(`${p.unresolved} unresolved`);
      return { cls: 'changes', icon: 'git-pull-request', label: parts.join(' · ') };
    }
    if (p.isDraft) return { cls: 'draft', icon: 'git-pull-request-draft', label: 'Draft' };
    if (p.reviewDecision === 'APPROVED') return { cls: 'approved', icon: 'git-pull-request', label: 'Approved' };
    return { cls: 'open', icon: 'git-pull-request', label: 'Open' };
  }

  function prChip(p) {
    const k = prKind(p);
    const a = el('a', `pr-chip pr-${k.cls}`);
    if (p.url) { a.href = p.url; a.target = '_blank'; a.rel = 'noopener'; }
    a.title = `${p.repo} #${p.number}: ${p.head} → ${p.base}${p.via ? `\nA PR of ${p.via}, the branch this task's conversation worked on` : ''}`;
    a.append(icon(k.icon), el('span', 'repo', `${p.repo.split('/').pop()} #${p.number}`), el('span', 'base', `→ ${p.base}`), el('span', 'state', k.label));
    return a;
  }

  /**
   * Which PR chips a task shows: every open one, plus the newest closed one
   * per repo + base that has no open PR (a long task can have dozens of
   * merged PRs); the rest are counted.
   */
  function visiblePrs(prs) {
    const shown = prs.filter((p) => p.state === 'OPEN');
    const seen = new Set(shown.map((p) => `${p.repo}>${p.base}`));
    const rest = [];
    for (const p of prs) {
      if (p.state === 'OPEN') continue;
      const k = `${p.repo}>${p.base}`;
      if (!seen.has(k) && shown.length < 6) { seen.add(k); shown.push(p); } else rest.push(p);
    }
    return { shown, rest };
  }

  function prSummary(prs) {
    const a = el('span', 'pr-chip pr-sum');
    const open = prs.filter((p) => p.state === 'OPEN');
    const drafts = open.filter((p) => p.isDraft).length;
    const bad = open.filter((p) => p.reviewDecision === 'CHANGES_REQUESTED' || p.unresolved > 0).length;
    const merged = prs.filter((p) => p.state === 'MERGED').length;
    a.append(icon('git-pull-request'), el('span', null, open.length
      ? `${open.length} open PR${open.length === 1 ? '' : 's'}`
      : `${merged || prs.length} ${merged ? 'merged' : 'closed'} PR${(merged || prs.length) === 1 ? '' : 's'}`));
    if (drafts) a.append(el('span', 'd', `· ${drafts} draft`));
    if (bad) a.append(el('span', 'x', `· ${bad} to answer`));
    if (open.length && merged) a.append(el('span', null, `· ${merged} merged`));
    a.title = prs.map((p) => `${p.repo.split('/').pop()} #${p.number} → ${p.base}: ${prKind(p).label}`).join('\n');
    return a;
  }

  function miniBtn(cls, iconName, label, title, onClick) {
    const b = el('button', `mini-btn ${cls}`);
    b.type = 'button';
    b.append(icon(iconName));
    if (label) b.append(el('span', null, label));
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
    return b;
  }

  // --------------------------------------------------------- row parts

  /**
   * Task bits in a row's meta line. `inTask`: the row sits in that task's
   * group (Tasks layout), so only what the group head doesn't say is shown.
   */
  function decorateMeta(meta, s, inTask) {
    const t = s.task;
    const wrap = el('span', 'chip-wrap');
    if (t && t.key) {
      const rk = rollupOf(t.key);
      if (inTask) {
        if (!t.sure) {
          // Chip and its two buttons first, the note last: on a narrow card the
          // note shortens (…) and the buttons stay put, clear of the open icon.
          const note = SOURCE_NOTE[t.source] || 'guessed';
          wrap.append(taskChip(s, t.key, rk, true));
          wrap.append(miniBtn('ok', 'check', 'Confirm', `Yes, this conversation is about ${t.key}`, (b) => confirmGuess(s, b)));
          wrap.append(miniBtn('no', 'x', '', `Not ${t.key} — move it to No task`, (b) => dismissGuess(s, b)));
          const src = el('span', 'key-src', note);
          src.title = `${t.key}: ${note}`;
          wrap.append(src);
        } else {
          if (t.key !== rk) wrap.append(taskChip(s, t.key, rk, false, true));
          const visible = [s.title, s.branch, s.taskBranch && s.taskBranch.name, s.cwd].some((x) => x && x.toUpperCase().includes(t.key));
          if (SOURCE_NOTE[t.source] && (!visible || t.source === 'linked')) wrap.append(el('span', 'key-src', SOURCE_NOTE[t.source]));
        }
      } else {
        wrap.append(taskChip(s, t.key, rk, !t.sure));
        const issue = issueOf(rk);
        if (t.sure && issue && issue.status) wrap.append(pill(issue));
      }
    }
    if (t && t.routine && (!t.key || !inTask)) {
      const r = info && info.routines.find((x) => x.id === t.routine);
      const tag = el('span', 'routine-tag');
      tag.append(icon('repeat'), el('span', null, r ? r.label : t.routine));
      tag.title = `Routine — started with ${s.firstCommand || 'its command'}`;
      wrap.append(tag);
    }
    if (t && t.source === 'multi') {
      const n = el('span', 'multi-note');
      n.append(icon('layers'), el('span', null, `${t.branchKeys} task branches · not filed`));
      n.title = 'This conversation sat on branches of several tasks, so it is not filed under any. Link it by hand if it belongs to one.';
      wrap.append(n);
    }
    if (wrap.childNodes.length) {
      const badge = meta.querySelector('.live-badge');
      if (badge) badge.after(wrap); else meta.prepend(wrap);
    }
  }

  /** The key chip; click → its menu. */
  function taskChip(s, key, rk, guess, subtask) {
    const c = el('button', `task-chip${guess ? ' guess' : ''}`);
    c.type = 'button';
    if (subtask) {
      c.append(icon('corner-left-up'), el('span', null, key), el('span', 'up', 'sub-task'));
      c.title = `${key} is a sub-task of ${rk}`;
    } else {
      c.append(icon('ticket'), el('span', null, guess ? `${key}?` : key));
      if (rk !== key) {
        const up = el('span', 'up');
        up.append(icon('corner-left-up'), el('span', null, rk));
        c.append(up);
      }
      c.title = guess ? `Guessed: ${key} (${SOURCE_NOTE[s.task.source] || ''}) — click to confirm or change` : `${key} — click for options`;
    }
    c.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMenu(c, s, key, rk, guess);
    });
    return c;
  }

  /** "Link task" button on a row (shown on hover). */
  function linkButton(s) {
    const b = el('button', 'row-tag');
    b.type = 'button';
    b.title = s.task && s.task.key ? `Change the task of this conversation (${s.task.key})` : 'Link this conversation to a Jira task';
    b.setAttribute('aria-label', b.title);
    b.append(icon('link'));
    b.addEventListener('click', (e) => { e.stopPropagation(); openLink(s); });
    return b;
  }

  // ---------------------------------------------------------- chip menu

  /**
   * Keep an open chip menu inside what is visible: the card in the desktop
   * widget (the body, which clips and scrolls), else the window. It opens
   * below its chip from the chip's left edge; near the right edge it slides
   * left, near the bottom it opens upward when there is room above.
   * @param {HTMLElement} menu  absolutely placed in its chip's wrapper
   */
  function fitMenu(menu) {
    const doc = menu.ownerDocument;
    const win = doc.defaultView;
    const box = doc.body.classList.contains('widget')
      ? doc.body.getBoundingClientRect()
      : { left: 0, top: 0, right: doc.documentElement.clientWidth, bottom: win.innerHeight };
    const PAD = 8;
    menu.style.left = '';
    menu.style.top = '';
    menu.style.bottom = '';
    menu.style.maxWidth = '';
    menu.style.minWidth = '';
    const room = box.right - box.left - 2 * PAD;
    if (menu.offsetWidth > room) { menu.style.minWidth = '0'; menu.style.maxWidth = `${room}px`; }
    let r = menu.getBoundingClientRect();
    const over = r.right - (box.right - PAD);
    if (over > 0) menu.style.left = `${-Math.min(over, r.left - (box.left + PAD))}px`;
    r = menu.getBoundingClientRect();
    const anchor = menu.parentElement.getBoundingClientRect();
    if (r.bottom > box.bottom - PAD && anchor.top - r.height - 6 >= box.top + PAD) {
      menu.style.top = 'auto';
      menu.style.bottom = 'calc(100% + 6px)';
    }
  }

  function closeMenu() {
    if (!openMenu) return;
    const { menu, chip, doc, onDoc, onKey } = openMenu;
    menu.remove();
    chip.classList.remove('open');
    doc.removeEventListener('click', onDoc, true);
    doc.removeEventListener('keydown', onKey, true);
    openMenu = null;
  }

  function toggleMenu(chip, s, key, rk, guess) {
    const same = openMenu && openMenu.chip === chip;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu');
    menu.setAttribute('role', 'menu');
    const item = (iconName, label, fn, cls = '') => {
      const li = el('li', `dropdown-option ${cls}`);
      li.setAttribute('role', 'menuitem');
      li.tabIndex = -1;
      li.append(icon(iconName), el('span', null, label));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
    };
    const sep = () => menu.append(el('li', 'sep'));
    if (guess) {
      item('check', `Yes, it is ${key}`, () => confirmGuess(s));
      item('x', `Not ${key}`, () => dismissGuess(s));
      sep();
      item('link', 'Link to another task…', () => openLink(s));
    } else {
      const url = jiraUrl(rk);
      if (url) item('external-link', `Open ${rk} in Jira`, () => window.open(url, '_blank', 'noopener'));
      const n = ctx.allSessions().filter((x) => x.task && x.task.key && rollupOf(x.task.key) === rk).length;
      item('ticket', `Show all ${n} session${n === 1 ? '' : 's'} of this task`, () => ctx.showTask(rk));
      item('plus', `New session for ${rk}…`, () => ctx.openNewDialog({ taskKey: rk }));
      sep();
      item('link', 'Link to another task…', () => openLink(s));
      item('unlink', 'Unlink', () => link(s, null), 'danger');
    }
    const wrap = chip.parentElement;
    wrap.append(menu);
    chip.classList.add('open');
    const doc = chip.ownerDocument; // the page, or the floating window
    const onDoc = (e) => { if (!menu.contains(e.target) && e.target !== chip) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); chip.focus(); } };
    doc.addEventListener('click', onDoc, true);
    doc.addEventListener('keydown', onKey, true);
    openMenu = { menu, chip, doc, onDoc, onKey };
    fitMenu(menu);
  }

  // ------------------------------------------------------------ actions

  async function link(s, key) {
    try {
      const r = await api('/api/task/link', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug, key }) });
      toast(r.key ? `Linked to ${r.key}` : 'Unlinked — the conversation is in No task now', 'ok');
      await ctx.refresh();
      load();
      return r;
    } catch (err) {
      toast(`Couldn't change the task: ${err.message}`, 'err');
      throw err;
    }
  }

  async function confirmGuess(s, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/task/confirm', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug }) });
      toast(`Linked to ${r.key}`, 'ok');
      await ctx.refresh();
    } catch (err) {
      toast(`Couldn't confirm: ${err.message}`, 'err');
      if (btn) btn.disabled = false;
    }
  }

  async function dismissGuess(s, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/task/dismiss', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug }) });
      toast(`Not ${r.key} — it won't be guessed again`, 'ok');
      await ctx.refresh();
    } catch (err) {
      toast(`Couldn't dismiss: ${err.message}`, 'err');
      if (btn) btn.disabled = false;
    }
  }

  async function startNew(body, btn, what) {
    if (btn) { btn.disabled = true; }
    try {
      const r = await api('/api/new', {
        method: 'POST',
        body: JSON.stringify({ skipPermissions: ctx.skipPerms(), ...body, ...(await ctx.placement()) }),
      });
      const where = r.placing ? ` — ${ctx.placedWhere()}` : '';
      toast(`${what} is starting in ${folderBase(r.cwd)}${where}.`, 'ok');
      ctx.doneOpening();
    } catch (err) {
      toast(`Couldn't start it: ${err.message}`, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function openRoutine(r) {
    const s = r.last && ctx.allSessions().find((x) => x.id === r.last.id);
    if (s) return ctx.doOpen(s);
    try {
      const res = await api('/api/routine/open', { method: 'POST', body: JSON.stringify({ routineId: r.id, skipPermissions: ctx.skipPerms(), ...(await ctx.placement()) }) });
      toast(res.action === 'switched' ? `Switched to ${res.title}` : `Opening ${res.title}…`, 'ok');
      ctx.doneOpening();
    } catch (err) {
      if (/no session yet/.test(err.message)) ctx.openNewDialog({ firstCommand: { kind: 'routine', id: r.id }, firstCommandText: r.command });
      else toast(`Couldn't open ${r.label}: ${err.message}`, 'err');
    }
  }

  // -------------------------------------------------------- Tasks layout

  function routinesRow() {
    const row = el('div', 'routine-row');
    const lbl = el('span', 'lbl');
    lbl.append(icon('repeat'), el('span', null, 'Routines'));
    row.append(lbl);
    const list = info.routines;
    const shown = routinesAll ? list : list.slice(0, 4);
    for (const r of shown) {
      const chip = el('span', 'routine-chip');
      const main = el('button', 'rc-main');
      main.type = 'button';
      main.append(el('span', null, r.label));
      if (r.last) main.append(el('span', 'when', timeAgo(r.last.mtime)));
      main.title = r.last
        ? `${r.last.live ? 'Switch to' : 'Resume'} the latest ${r.label} session (${r.command})`
        : `Start a ${r.label} session (${r.command})`;
      main.addEventListener('click', () => openRoutine(r));
      const more = el('button', 'more');
      more.type = 'button';
      more.title = `${r.label}: new session, or an older one`;
      more.setAttribute('aria-label', more.title);
      more.append(icon('chevron-down'));
      more.addEventListener('click', (e) => { e.stopPropagation(); routineMenu(chip, more, r); });
      chip.append(main, more);
      row.append(chip);
    }
    if (list.length > shown.length) {
      const b = el('button', 'routine-chip', `+${list.length - shown.length}`);
      b.type = 'button';
      b.title = 'Show all routines';
      b.addEventListener('click', () => { routinesAll = true; ctx.rerender(); });
      row.append(b);
    }
    return row;
  }

  function routineMenu(chip, anchor, r) {
    const same = openMenu && openMenu.chip === anchor;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu');
    const item = (iconName, label, fn) => {
      const li = el('li', 'dropdown-option');
      li.append(icon(iconName), el('span', null, label));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
    };
    item('plus', `New ${r.label} session (${r.command})`, () => ctx.openNewDialog({
      firstCommand: { kind: 'routine', id: r.id }, firstCommandText: r.command, cwd: r.last ? r.last.cwd : undefined,
    }));
    const mine = ctx.allSessions().filter((s) => s.task && s.task.routine === r.id).sort((a, b) => b.mtime - a.mtime).slice(0, 6);
    if (mine.length) menu.append(el('li', 'sep'));
    for (const s of mine) item(s.live ? 'app-window' : 'play', `${s.title} · ${timeAgo(s.mtime)}`, () => ctx.doOpen(s));
    chip.style.position = 'relative';
    chip.append(menu);
    const doc = chip.ownerDocument;
    const onDoc = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); } };
    doc.addEventListener('click', onDoc, true);
    doc.addEventListener('keydown', onKey, true);
    openMenu = { menu, chip: anchor, doc, onDoc, onKey };
    fitMenu(menu);
  }

  function taskHead(g) {
    const head = el('div', 'task-head');
    const line = el('div', 'task-line');
    const issue = g.t && g.t.issue;
    const url = jiraUrl(g.rk);
    const key = el(url ? 'a' : 'span', 'task-key');
    key.append(icon('ticket'), el('span', null, g.rk));
    if (url) {
      key.href = url;
      key.target = '_blank';
      key.rel = 'noopener';
      key.title = `Open ${g.rk} in Jira`;
      key.append(icon('external-link', 'ext'));
    }
    line.append(key);
    if (issue && issue.status) line.append(pill(issue));
    // Without a Jira summary: a PR title, else a conversation title — minus
    // the key itself (a session renamed to just the key says nothing more).
    const strip = (t) => String(t || '').replace(/^[\s[(]*/, '').replace(new RegExp(`^(?:\\w+\\()?${g.rk}\\b[\\])]*[\\s:.,—–-]*`, 'i'), '').trim();
    const prTitle = ((g.t && g.t.prs) || []).map((p) => strip(p.title)).find(Boolean);
    const sessTitle = g.items.slice().sort((a, b) => b.mtime - a.mtime).map((x) => strip(x.title)).find((t) => t && !/^untitled/i.test(t));
    const text = (issue && issue.summary) || prTitle || sessTitle;
    if (text) {
      const sum = el('span', `task-sum${issue && issue.summary ? '' : ' from-title'}`, text);
      sum.title = issue && issue.summary ? `${issue.type ? issue.type + ': ' : ''}${issue.summary}`
        : prTitle ? 'Title of its PR (no Jira summary)' : 'Title of its newest conversation (no Jira summary)';
      line.append(sum);
    } else {
      line.append(el('span', 'grow-gap'));
    }
    if (issue && issue.links && issue.links.length) {
      const rel = el('span', 'rel-wrap');
      for (const l of issue.links.slice(0, 2)) {
        const u = jiraUrl(l.key);
        const c = el(u ? 'a' : 'span', 'rel-chip');
        c.append(icon('link'), el('span', null, `related ${l.key}`));
        c.title = `${l.type}: ${l.key} (not merged into this task)`;
        if (u) { c.href = u; c.target = '_blank'; c.rel = 'noopener'; }
        rel.append(c);
      }
      line.append(rel);
    }
    const repos = [...new Set(g.items.map((s) => folderBase(s.projectLabel)))];
    const r = el('span', 'task-repos');
    r.append(icon('folder'), el('span', null, repos.slice(0, 3).join(' · ') + (repos.length > 3 ? ` +${repos.length - 3}` : '')));
    r.title = repos.join('\n');
    line.append(r, el('span', 'group-count', String(g.items.length)));
    line.append(miniBtn('task-new', 'plus', '', `New session for ${g.rk}`, () => ctx.openNewDialog({ taskKey: g.rk })));
    head.append(line);
    return head;
  }

  function nextBox(g) {
    const n = g.t.next;
    const cls = n.id === 'feedback' ? 'warn' : n.kind === 'info' ? 'wait' : 'action';
    const box = el('div', `next ${cls}`);
    box.append(icon(cls === 'warn' ? 'message-circle' : cls === 'wait' ? 'hourglass' : 'circle-check'));
    const txt = el('span', 'txt');
    for (const seg of n.text) txt.append(seg.code ? el('code', null, seg.t) : seg.b ? el('b', null, seg.t) : el('span', null, seg.t));
    box.append(txt);
    const run = g.t.runIn;
    if (n.command && run && run.cwd) {
      const b = el('button', `btn ${cls === 'action' ? 'btn-primary' : 'btn-ghost'}`);
      b.type = 'button';
      b.append(icon('play'), el('span', 'mono', n.command));
      b.title = run.live
        ? `Switch to “${run.title}” (open now; it did this task's work) and copy ${n.command} to paste there`
        : `Resume “${run.title}” (it did this task's work, in ${run.cwd}) and send it ${n.command}`;
      b.addEventListener('click', () => runStep(g, n, b));
      box.append(b);
    }
    return box;
  }

  /**
   * Run a task's next step in the conversation that did the task's work: it
   * knows the branch and the worktree (a new session in the main checkout
   * had to guess, and opened a PR from develop). Not running → the agent
   * resumes it with the command as its next message. Running → switched to,
   * and the command is on the clipboard to paste: nothing can type into a
   * live terminal. Copied first, while this page still has the focus.
   */
  async function runStep(g, n, b) {
    const run = g.t.runIn;
    let copied = false;
    if (run.live) {
      try { await navigator.clipboard.writeText(n.command); copied = true; } catch { /* no clipboard here */ }
    }
    const paste = copied ? `${n.command} is copied: paste it there (Ctrl+V) and press Enter.` : `Type ${n.command} there.`;
    b.disabled = true;
    try {
      const r = await api('/api/open', {
        method: 'POST',
        body: JSON.stringify({
          id: run.id, slug: run.slug, fork: false, skipPermissions: ctx.skipPerms(),
          command: { kind: 'rule', id: n.id, key: g.rk }, ...(await ctx.placement()),
        }),
      });
      const name = `“${r.title || run.title}”`;
      if (r.action === 'focused') toast(`Switched to ${name}, which is open. ${paste}`, 'ok');
      else if (r.action === 'flashed') toast(`${name} is open; Windows kept the focus here, so its taskbar button is flashing. ${paste}`, 'warn');
      else if (r.action === 'running') toast(`${name} is open, but its window couldn't be brought up. ${paste}`, 'warn');
      else toast(`Resuming ${name} with ${r.command || n.command}${r.placing ? ` — ${ctx.placedWhere()}` : ''}.`, 'ok');
      if (r.action === 'focused' || r.action === 'launched') ctx.doneOpening();
    } catch (err) {
      toast(`Couldn't run it: ${err.message}`, 'err');
    } finally {
      b.disabled = false;
    }
  }

  function removedLine(g) {
    const list = g.t.removed;
    const n = list.length;
    const fmt = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const first = Math.min(...list.map((r) => r.firstAt || r.lastAt));
    const last = Math.max(...list.map((r) => r.lastAt));
    const span = fmt(first) === fmt(last) ? fmt(last) : `${fmt(first)} – ${fmt(last)}`;
    const folders = [...new Set(list.map((r) => folderBase(r.cwd)).filter(Boolean))].slice(0, 3).join(', ');
    const line = el('div', 'removed-line');
    line.append(icon('history'), el('span', null,
      `${n} older session${n === 1 ? '' : 's'} of ${g.rk} ${n === 1 ? 'was' : 'were'} deleted by Claude Code (30-day cleanup) · ${span}${folders ? ` · ${folders}` : ''}`));
    line.title = list.map((r) => `${r.title} — last active ${new Date(r.lastAt).toLocaleString()}`).join('\n');
    return line;
  }

  function taskGroup(g) {
    const sec = el('section', 'group task-group');
    sec.dataset.task = g.rk;
    sec.append(taskHead(g));
    const box = el('div', 'task-info');
    const prs = (g.t && g.t.prs) || [];
    if (prs.length) {
      const full = el('div', 'task-prs full');
      // PRs borrowed from the branch its conversation worked on (a follow-up
      // done on another task's branch): say whose they are.
      const via = (prs.find((p) => p.via) || {}).via;
      const viaNote = () => {
        const n = el('span', 'pr-via');
        n.append(icon('git-branch'), el('span', null, `via ${via}`));
        n.title = `No PR names this task. These are the PRs of ${via}, the branch its conversation worked on.`;
        return n;
      };
      if (via) full.append(viaNote());
      const { shown, rest } = visiblePrs(prs);
      for (const p of shown) full.append(prChip(p));
      if (rest.length) {
        const more = el('span', 'pr-chip pr-more', `+${rest.length} older`);
        more.title = rest.map((p) => `${p.repo.split('/').pop()} #${p.number} → ${p.base}: ${prKind(p).label}`).join('\n');
        full.append(more);
      }
      const sum = el('div', 'task-prs sum');
      sum.append(prSummary(prs));
      if (via) sum.append(viaNote());
      box.append(full, sum);
    }
    if (g.t && g.t.next) box.append(nextBox(g));
    sec.append(box);
    const noop = () => {};
    for (const s of g.items.slice().sort((a, b) => b.mtime - a.mtime)) {
      sec.append(ctx.buildRow(s, { showFolder: true, syncGroupCheck: noop, inTask: g.rk }).row);
    }
    if (g.t && g.t.removed && g.t.removed.length) sec.append(removedLine(g));
    return sec;
  }

  function foldedLine(done) {
    const line = el('div', 'task-folded');
    const sessions = done.reduce((n, g) => n + g.items.length, 0);
    const statuses = [...new Set(done.map((g) => g.t.issue && g.t.issue.status).filter(Boolean))];
    const worktrees = done.reduce((n, g) => n + (g.t.worktrees || []).length, 0);
    const grow = el('span', 'grow');
    grow.append(el('b', null, `${done.length} finished task${done.length === 1 ? '' : 's'}`),
      el('span', null, ` · ${sessions} session${sessions === 1 ? '' : 's'}, ${showFinished ? 'shown below' : 'folded'}${statuses.length ? ` (${statuses.join(', ')})` : ''}`));
    if (worktrees) grow.append(el('span', null, ` · ${worktrees} worktree${worktrees === 1 ? '' : 's'} still on disk`));
    line.append(icon('circle-check'), grow);
    const show = el('button', 'btn btn-ghost', showFinished ? 'Hide' : 'Show');
    show.type = 'button';
    show.addEventListener('click', () => { showFinished = !showFinished; ctx.rerender(); });
    line.append(show);
    const clean = done.find((g) => g.t.next && g.t.next.id === 'cleanWorktree' && g.t.next.command);
    if (clean) {
      const mains = [...new Set(done.flatMap((g) => g.t.cleanupIn || []))];
      for (const main of mains.length ? mains : [clean.t.runIn && clean.t.runIn.cwd].filter(Boolean)) {
        const b = el('button', 'btn btn-ghost');
        b.type = 'button';
        b.append(icon('play'), el('span', null, mains.length > 1 ? `Clean up worktrees (${folderBase(main)})` : 'Clean up worktrees'));
        b.title = `Start a new claude session in ${main} that runs ${clean.t.next.command}`;
        b.addEventListener('click', () => startNew({ cwd: main, firstCommand: { kind: 'rule', id: 'cleanWorktree' } }, b, clean.t.next.command));
        line.append(b);
      }
    }
    const trash = el('button', 'btn btn-ghost');
    trash.type = 'button';
    trash.append(icon('archive'), el('span', null, 'Move their sessions to trash…'));
    trash.addEventListener('click', async () => {
      const items = done.flatMap((g) => g.items);
      const ok = await ctx.confirmModal({
        title: `Move the ${items.length} session${items.length === 1 ? '' : 's'} of ${done.length} finished task${done.length === 1 ? '' : 's'} to the trash?`,
        path: 'They can be restored from csm\'s trash (csm trash / csm restore).',
      });
      if (!ok) return;
      try {
        const r = await api('/api/delete-bulk', { method: 'POST', body: JSON.stringify({ items: items.map((s) => ({ id: s.id, slug: s.projectSlug })) }) });
        toast(`Moved ${r.deleted} session${r.deleted === 1 ? '' : 's'} to the trash${r.failed ? ` (${r.failed} failed)` : ''}`, r.failed ? 'err' : 'ok');
        ctx.refresh();
      } catch (err) {
        toast(`Couldn't move them: ${err.message}`, 'err');
      }
    });
    line.append(trash);
    return line;
  }

  function noTaskGroup(items) {
    const sec = el('section', 'group');
    const head = el('div', 'group-head');
    head.append(icon('unlink', 'notask-icon'), el('span', 'group-label notask', 'No task'), el('span', 'group-count', String(items.length)));
    sec.append(head);
    const noop = () => {};
    for (const s of items.slice().sort((a, b) => b.mtime - a.mtime)) sec.append(ctx.buildRow(s, { showFolder: true, syncGroupCheck: noop, inTask: '' }).row);
    return sec;
  }

  /** The Tasks layout into `list`. */
  function render(list, sessions) {
    if (info && info.configured && !info.configured.keys) {
      const hint = el('div', 'task-folded task-setup');
      hint.append(icon('ticket'), el('span', 'grow', 'Add your Jira project keys (e.g. ABC) in Task settings to file conversations under their tasks.'));
      const b = el('button', 'btn btn-primary', 'Task settings');
      b.type = 'button';
      b.addEventListener('click', openSettings);
      hint.append(b);
      list.append(hint);
    }
    if (info && info.routines && info.routines.length) list.append(routinesRow());
    const groups = new Map();
    const noTask = [];
    for (const s of sessions) {
      const k = s.task && s.task.key;
      // A routine session (its first command is a routine's) lives in the
      // Routines row (chip = latest, its menu = the others), not in No task.
      if (!k && s.task && s.task.routine && info && info.routines.some((r) => r.id === s.task.routine)) continue;
      if (!k) { noTask.push(s); continue; }
      const rk = rollupOf(k);
      if (!groups.has(rk)) groups.set(rk, []);
      groups.get(rk).push(s);
    }
    const all = [...groups.entries()].map(([rk, items]) => ({
      rk, items, t: taskInfo(rk), last: Math.max(...items.map((s) => s.mtime)),
    }));
    const todo = (g) => (g.t && g.t.next && g.t.next.kind === 'action' ? 1 : 0);
    const active = all.filter((g) => !(g.t && g.t.finished)).sort((a, b) => (todo(b) - todo(a)) || (b.last - a.last));
    const done = all.filter((g) => g.t && g.t.finished).sort((a, b) => b.last - a.last);
    for (const g of active) list.append(taskGroup(g));
    if (done.length) {
      list.append(foldedLine(done));
      if (showFinished) for (const g of done) list.append(taskGroup(g));
    }
    if (noTask.length) list.append(noTaskGroup(noTask));
  }

  // --------------------------------------------------------- Link dialog

  const $linkOverlay = $('link-overlay');
  const $linkForm = $('link-form');
  const $linkConv = $('link-conv');
  const $linkKey = $('link-key');
  const $linkPreview = $('link-preview');
  const $linkSuggWrap = $('link-sugg-wrap');
  const $linkSugg = $('link-sugg');
  const $linkError = $('link-error');
  const $linkUnlink = $('link-unlink');
  const $linkSave = $('link-save');
  let linkFor = null;
  let linkDoc = null;
  let previewTimer = null;
  let previewSeq = 0;

  function setLinkError(msg) {
    $linkError.textContent = msg || '';
    $linkError.hidden = !msg;
  }

  function localKey(v) {
    const m = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,7})(?![0-9])/.exec(v || '');
    return m ? `${m[1].toUpperCase()}-${Number(m[2])}` : null;
  }

  async function paintPreview() {
    const key = localKey($linkKey.value);
    const seq = ++previewSeq;
    if (!key) { $linkPreview.hidden = true; return; }
    let r;
    try {
      r = await api(`/api/task/preview?key=${encodeURIComponent(key)}`);
    } catch (err) {
      if (seq !== previewSeq) return;
      $linkPreview.replaceChildren(el('div', 'l3', err.message));
      $linkPreview.hidden = false;
      return;
    }
    if (seq !== previewSeq) return;
    const l1 = el('div', 'l1');
    const k = el('span', 'task-key');
    k.append(icon('ticket'), el('span', null, r.key));
    l1.append(k);
    if (r.issue && r.issue.status) l1.append(pill(r.issue));
    if (r.issue && r.issue.type) l1.append(el('span', 'key-src', r.issue.type));
    const parts = [l1];
    if (r.issue && r.issue.summary) parts.push(el('div', 'l2', r.issue.summary));
    const others = r.sessions - (linkFor && linkFor.task && linkFor.task.key === r.key ? 1 : 0);
    let note = others > 0
      ? `${others} other conversation${others === 1 ? ' is' : 's are'} linked to this task (${r.folders.map(folderBase).join(', ')}).`
      : 'No other conversation is linked to this task yet.';
    if (r.issue && r.issue.subtask && r.issue.parent) note += ` It is a sub-task of ${r.issue.parent.key}, so it shows under that task.`;
    else if (!r.issue && info && info.configured && info.configured.jira) note += ' Jira has no such issue (or it is not visible to your token).';
    parts.push(el('div', 'l3', note));
    $linkPreview.replaceChildren(...parts);
    $linkPreview.hidden = false;
  }

  function openLink(s) {
    closeMenu();
    linkFor = s;
    setLinkError('');
    const meta = el('div', 'm');
    const f = el('span', 'f');
    f.append(icon('folder'), el('span', null, folderBase(s.projectLabel)));
    meta.append(f);
    if (s.branch) {
      const b = el('span', 'b');
      b.append(icon('git-branch'), el('span', null, s.branch));
      meta.append(b);
    }
    meta.append(el('span', null, timeAgo(s.mtime)), el('span', null, s.id.slice(0, 8)));
    $linkConv.replaceChildren(el('div', 't', s.title), meta);
    const cur = s.task && s.task.key;
    $linkKey.value = cur && s.task.sure ? cur : '';
    $linkUnlink.hidden = !(cur && s.task.sure);
    // Suggestions: the guess, then tasks worked on recently.
    const sugg = [];
    if (cur && !s.task.sure) {
      const c = el('button', 'task-chip guess');
      c.type = 'button';
      c.append(icon('ticket'), el('span', null, `${cur}? ${SOURCE_NOTE[s.task.source] ? SOURCE_NOTE[s.task.source].replace('guessed ', '') : ''}`));
      c.addEventListener('click', () => { $linkKey.value = cur; paintPreview(); $linkKey.focus(); });
      sugg.push(c);
    }
    const recent = ctx.allSessions()
      .filter((x) => x.task && x.task.key && x.task.sure && x.task.key !== cur)
      .sort((a, b) => b.mtime - a.mtime)
      .map((x) => rollupOf(x.task.key));
    for (const k of [...new Set(recent)].slice(0, 4)) {
      const c = el('button', 'task-chip');
      c.type = 'button';
      c.append(icon('ticket'), el('span', null, k));
      const issue = issueOf(k);
      c.title = issue && issue.summary ? issue.summary : k;
      c.addEventListener('click', () => { $linkKey.value = k; paintPreview(); $linkKey.focus(); });
      sugg.push(c);
    }
    $linkSugg.replaceChildren(...sugg);
    $linkSuggWrap.hidden = !sugg.length;
    $linkPreview.hidden = true;
    $linkOverlay.hidden = false;
    linkDoc = $linkOverlay.ownerDocument;
    linkDoc.addEventListener('keydown', onLinkKey, true);
    $linkKey.focus();
    $linkKey.select();
    if ($linkKey.value) paintPreview();
  }

  function closeLink() {
    $linkOverlay.hidden = true;
    if (linkDoc) linkDoc.removeEventListener('keydown', onLinkKey, true);
    linkDoc = null;
    linkFor = null;
  }
  function onLinkKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeLink(); }
  }

  $linkKey.addEventListener('input', () => {
    setLinkError('');
    clearTimeout(previewTimer);
    previewTimer = setTimeout(paintPreview, 250);
  });
  $('link-cancel').addEventListener('click', closeLink);
  $linkOverlay.addEventListener('click', (e) => { if (e.target === $linkOverlay) closeLink(); });
  $linkUnlink.addEventListener('click', async () => {
    const s = linkFor;
    if (!s) return;
    try { await link(s, null); closeLink(); } catch (err) { setLinkError(err.message); }
  });
  $linkForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = linkFor;
    if (!s) return;
    const v = $linkKey.value.trim();
    if (!v) { setLinkError('Type a task key or paste its Jira link.'); return; }
    $linkSave.disabled = true;
    try {
      const r = await api('/api/task/link', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug, key: v }) });
      closeLink();
      toast(`Linked to ${r.key}`, 'ok');
      await ctx.refresh();
      load();
    } catch (err) {
      setLinkError(err.message);
    } finally {
      $linkSave.disabled = false;
    }
  });

  // ----------------------------------------------------- Task settings

  const $setOverlay = $('settings-overlay');
  const $setForm = $('settings-form');
  const $setError = $('settings-error');
  const $setRoutines = $('set-routines');
  const $setTokenState = $('set-token-state');
  const $setToken = $('set-token');
  const $setGh = $('set-gh');
  let setDoc = null;
  let current = null;
  let hasToken = false;
  /** @type {Map<string, { get: () => string[], set: (v: string[]) => void }>} */
  const pills = new Map();

  /** A list edited as removable pills + an input (Enter / comma / blur adds). */
  function pillEdit(box) {
    let values = [];
    const upper = box.dataset.upper === '1';
    const input = el('input', 'pill-input');
    input.type = 'text';
    input.spellcheck = false;
    input.placeholder = box.dataset.placeholder || 'add';
    input.setAttribute('aria-label', input.placeholder);
    const paint = () => {
      const nodes = values.map((v, i) => {
        const p = el('span', 'p');
        p.append(el('span', null, v));
        const x = el('button', 'pill-x');
        x.type = 'button';
        x.title = `Remove ${v}`;
        x.setAttribute('aria-label', x.title);
        x.append(icon('x'));
        x.addEventListener('click', () => { values.splice(i, 1); paint(); input.focus(); });
        p.append(x);
        return p;
      });
      box.replaceChildren(...nodes, input);
    };
    const add = () => {
      for (const part of input.value.split(',')) {
        let v = part.trim();
        if (upper) v = v.toUpperCase();
        if (v && !values.includes(v)) values.push(v);
      }
      input.value = '';
      paint();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); input.focus(); }
      else if (e.key === 'Backspace' && !input.value && values.length) { values.pop(); paint(); input.focus(); }
    });
    input.addEventListener('blur', () => { if (input.value.trim()) add(); });
    box.addEventListener('click', (e) => { if (e.target === box) input.focus(); });
    return { get: () => { if (input.value.trim()) add(); return values.slice(); }, set: (v) => { values = (v || []).slice(); paint(); } };
  }
  for (const box of $setForm.querySelectorAll('.pill-edit')) pills.set(box.dataset.list, pillEdit(box));

  function routineRow(r = { commands: [], label: '' }) {
    const tr = el('tr');
    const cmd = el('input', 'field-input mono');
    cmd.value = r.commands.join(' ');
    cmd.placeholder = '/command  /another-one';
    cmd.spellcheck = false;
    cmd.setAttribute('aria-label', 'First command(s), separated by spaces');
    const label = el('input', 'field-input');
    label.value = r.label;
    label.placeholder = 'Review PR';
    label.setAttribute('aria-label', 'Shown as');
    const x = el('button', 'pill-x');
    x.type = 'button';
    x.title = 'Remove this routine';
    x.setAttribute('aria-label', x.title);
    x.append(icon('trash'));
    x.addEventListener('click', () => tr.remove());
    const td = (n) => { const c = el('td'); c.append(n); return c; };
    tr.append(td(cmd), td(label), td(x));
    tr._get = () => ({ id: r.id, label: label.value.trim(), commands: cmd.value.split(/\s+/).filter(Boolean) });
    return tr;
  }

  function paintToken() {
    $setTokenState.replaceChildren();
    if (hasToken) {
      $setTokenState.append(icon('shield-check'), el('span', null, ' A token is stored (encrypted). Paste a new one to replace it. '));
      const rm = el('button', 'btn btn-text-danger', 'Remove it');
      rm.type = 'button';
      rm.addEventListener('click', async () => {
        try {
          await api('/api/settings/jira-token', { method: 'POST', body: JSON.stringify({ clear: true }) });
          hasToken = false;
          paintToken();
          load({ force: true });
        } catch (err) { setSetError(err.message); }
      });
      $setTokenState.append(rm);
    } else {
      $setTokenState.append(el('span', null, current && !current.canStoreToken
        ? 'No token stored. Outside Windows, set CSM_JIRA_TOKEN and CSM_JIRA_EMAIL before starting csm.'
        : 'No token stored. Create one at id.atlassian.com → Security → API tokens.'));
    }
  }

  function setSetError(msg) {
    $setError.textContent = msg || '';
    $setError.hidden = !msg;
  }

  async function openSettings() {
    closeMenu();
    setSetError('');
    let r;
    try {
      r = await api('/api/settings');
    } catch (err) {
      toast(`Couldn't read the settings: ${err.message}`, 'err');
      return;
    }
    current = r;
    hasToken = r.hasJiraToken;
    const s = r.settings;
    $('set-site').value = s.jiraSite;
    $('set-email').value = s.jiraEmail;
    $('set-taskcmd').value = s.taskCommand;
    $setToken.value = '';
    for (const cb of $setForm.querySelectorAll('[data-src]')) cb.checked = s.keySources[cb.dataset.src] !== false;
    pills.get('projectKeys').set(s.projectKeys);
    pills.get('finishedStatuses').set(s.finishedStatuses);
    pills.get('githubRepos').set(s.githubRepos);
    for (const k of ['inProgress', 'merged', 'inReview', 'ready']) pills.get(`rules.${k}`).set(s.rules[k]);
    $('set-refresh').value = String(s.refreshMinutes);
    $('set-idle').checked = s.refreshOnIdle;
    $('set-develop').value = s.rules.developBranch;
    $('set-master').value = s.rules.masterBranch;
    for (const inp of $setForm.querySelectorAll('[data-rule]')) inp.value = s.rules.commands[inp.dataset.rule] || '';
    $setRoutines.replaceChildren(...s.routines.map((x) => routineRow(x)));
    paintToken();
    $setGh.replaceChildren(el('span', null, 'Checking gh…'));
    api('/api/settings?gh=1').then((g) => {
      const gh = g.gh || {};
      $setGh.replaceChildren();
      if (gh.signedIn) { $setGh.className = 'ok-line'; $setGh.append(icon('circle-check'), el('span', null, `gh is signed in${gh.login ? ` as ${gh.login}` : ''}`)); }
      else { $setGh.className = 'hint'; $setGh.append(el('span', null, gh.installed ? 'gh is installed but not signed in — run gh auth login. PRs stay hidden until then.' : 'gh (GitHub CLI) is not installed — PRs stay hidden.')); }
    }).catch(() => {});
    $setOverlay.hidden = false;
    setDoc = $setOverlay.ownerDocument;
    setDoc.addEventListener('keydown', onSetKey, true);
    $('set-site').focus();
  }

  function closeSettings() {
    $setOverlay.hidden = true;
    if (setDoc) setDoc.removeEventListener('keydown', onSetKey, true);
    setDoc = null;
  }
  function onSetKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSettings(); }
  }

  function collect() {
    const s = JSON.parse(JSON.stringify(current.settings));
    s.jiraSite = $('set-site').value.trim();
    s.jiraEmail = $('set-email').value.trim();
    s.taskCommand = $('set-taskcmd').value.trim();
    for (const cb of $setForm.querySelectorAll('[data-src]')) s.keySources[cb.dataset.src] = cb.checked;
    s.projectKeys = pills.get('projectKeys').get();
    s.finishedStatuses = pills.get('finishedStatuses').get();
    s.githubRepos = pills.get('githubRepos').get();
    for (const k of ['inProgress', 'merged', 'inReview', 'ready']) s.rules[k] = pills.get(`rules.${k}`).get();
    s.refreshMinutes = Number($('set-refresh').value);
    s.refreshOnIdle = $('set-idle').checked;
    s.rules.developBranch = $('set-develop').value.trim();
    s.rules.masterBranch = $('set-master').value.trim();
    for (const inp of $setForm.querySelectorAll('[data-rule]')) s.rules.commands[inp.dataset.rule] = inp.value.trim();
    s.routines = [...$setRoutines.children].map((tr) => tr._get()).filter((x) => x.label || x.commands.length);
    return s;
  }

  /** What the server dropped as invalid, so the user is told instead of losing it silently. */
  function dropped(sent, saved) {
    const out = [];
    if (sent.jiraSite && !saved.jiraSite) out.push('Jira site (must be https://…)');
    if (sent.taskCommand && !saved.taskCommand) out.push('task command (must start with /)');
    const lost = (a, b) => a.filter((x) => !b.includes(x));
    const pk = lost(sent.projectKeys.map((x) => x.toUpperCase()), saved.projectKeys);
    if (pk.length) out.push(`project keys ${pk.join(', ')}`);
    const repos = lost(sent.githubRepos, saved.githubRepos);
    if (repos.length) out.push(`repositories ${repos.join(', ')} (owner/name)`);
    for (const k of Object.keys(sent.rules.commands)) if (sent.rules.commands[k] && !saved.rules.commands[k]) out.push(`command “${sent.rules.commands[k]}”`);
    if (sent.routines.length !== saved.routines.length) out.push('a routine without a label or a /command');
    return out;
  }

  $('set-routine-add').addEventListener('click', () => {
    const tr = routineRow();
    $setRoutines.append(tr);
    tr.querySelector('input').focus();
  });
  $('settings-cancel').addEventListener('click', closeSettings);
  $setOverlay.addEventListener('click', (e) => { if (e.target === $setOverlay) closeSettings(); });
  $('set-test').addEventListener('click', async () => {
    const btn = $('set-test');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = 'Testing…';
    try {
      const r = await api('/api/jira/test', {
        method: 'POST',
        body: JSON.stringify({ site: $('set-site').value.trim(), email: $('set-email').value.trim(), token: $setToken.value.trim() || undefined }),
      });
      $setTokenState.replaceChildren();
      if (r.ok) { $setTokenState.className = 'ok-line'; $setTokenState.append(icon('circle-check'), el('span', null, `Jira answered${r.name ? `: signed in as ${r.name}` : ''}.`)); }
      else { $setTokenState.className = 'hint err'; $setTokenState.append(el('span', null, r.error || 'Jira refused.')); }
    } catch (err) {
      $setTokenState.className = 'hint err';
      $setTokenState.replaceChildren(el('span', null, err.message));
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
  $setForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    setSetError('');
    const save = $('settings-save');
    save.disabled = true;
    try {
      const sent = collect();
      const r = await api('/api/settings', { method: 'POST', body: JSON.stringify({ settings: sent }) });
      const token = $setToken.value.trim();
      if (token) {
        await api('/api/settings/jira-token', { method: 'POST', body: JSON.stringify({ email: r.settings.jiraEmail, token }) });
        $setToken.value = '';
      }
      const lost = dropped(sent, r.settings);
      current.settings = r.settings;
      if (lost.length) {
        await openSettings(); // shows what was kept
        setSetError(`Saved, but these were not valid and were left out: ${lost.join('; ')}.`);
      } else {
        closeSettings();
        toast('Task settings saved', 'ok');
      }
      await ctx.refresh();
      load({ force: true }).then(() => ctx.rerender());
    } catch (err) {
      setSetError(err.message);
    } finally {
      save.disabled = false;
    }
  });

  $settingsBtn.addEventListener('click', openSettings);
  $sync.addEventListener('click', openSettings);

  // ------------------------------------------------- new-session helpers

  /** Active (not finished) tasks, most recent first: for the New session field. */
  function taskOptions() {
    const seen = new Map();
    for (const s of ctx.allSessions().slice().sort((a, b) => b.mtime - a.mtime)) {
      const k = s.task && s.task.key && s.task.sure ? rollupOf(s.task.key) : null;
      if (!k || seen.has(k)) continue;
      const t = taskInfo(k);
      if (t && t.finished) continue;
      seen.set(k, { key: k, summary: (t && t.issue && t.issue.summary) || s.title, status: t && t.issue ? t.issue.status : null });
    }
    return [...seen.values()].slice(0, 30);
  }

  /** Folders of a task's conversations (newest first). */
  function taskFolders(key) {
    const out = [];
    for (const s of ctx.allSessions().slice().sort((a, b) => b.mtime - a.mtime)) {
      if (s.cwd && s.task && s.task.key && rollupOf(s.task.key) === key && !out.includes(s.cwd)) out.push(s.cwd);
    }
    return out;
  }

  // ------------------------------------------------------------- live

  /** A session of a task went from working to idle: refresh that task now. */
  function onLive(prev, next) {
    if (!prev || !info || !info.configured || !info.configured.jira) return;
    for (const [id, l] of Object.entries(prev)) {
      const now = next[id];
      if (l.status === 'busy' && (!now || now.status !== 'busy')) {
        const s = ctx.allSessions().find((x) => x.id === id);
        const k = s && s.task && s.task.key;
        if (k) load({ key: rollupOf(k) }).then(() => ctx.rerenderIfTasks());
      }
    }
  }

  // ------------------------------------------------- Jira status filter

  /** The status filter's value for "No task" (no Jira status is named this). */
  const NO_TASK = '(no task)';
  const KIND_ORDER = ['todo', 'progress', 'review', 'merged', 'ready', 'done'];

  /** True when Jira is set up in Task settings — the status filter shows only then. */
  const jiraOn = () => !!(info && info.configured && info.configured.jira);

  /**
   * Options of the status filter for these conversations: every status their
   * tasks are in (guessed keys too, as the Tasks layout files them), in
   * workflow order (to do → done) with how many, then No task. The current
   * value stays listed even when nothing matches it any more.
   * @param {object[]} sessions @param {string} current
   */
  function statusOptions(sessions, current) {
    const seen = new Map();
    let none = 0;
    for (const s of sessions) {
      if (!(s.task && s.task.key)) { none++; continue; }
      const i = issueOf(rollupOf(s.task.key));
      if (!i || !i.status) continue;
      const e = seen.get(i.status) || { status: i.status, kind: statusKind(i), n: 0 };
      e.n++;
      seen.set(i.status, e);
    }
    if (current && current !== NO_TASK && !seen.has(current)) seen.set(current, { status: current, kind: statusKind({ status: current }), n: 0 });
    const list = [...seen.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.status.localeCompare(b.status));
    return [
      { value: '', label: 'All statuses' },
      ...list.map((e) => ({ value: e.status, label: `${e.status} (${e.n})` })),
      { value: NO_TASK, label: `No task (${none})` },
    ];
  }

  /** Does this conversation pass the status filter `v` ('' = any)? */
  function matchesStatus(s, v) {
    if (!v) return true;
    if (v === NO_TASK) return !(s.task && s.task.key);
    const k = s.task && s.task.key;
    const i = k ? issueOf(rollupOf(k)) : null;
    return !!(i && i.status === v);
  }

  setInterval(() => { if (!document.hidden) load().then(() => ctx.rerenderIfTasks()); }, 60_000);

  return {
    jiraOn,
    statusOptions,
    matchesStatus,
    /** How a status filter value reads in a chip. */
    statusLabel: (v) => (v === NO_TASK ? 'No task' : v),
    load,
    info: () => info,
    render,
    decorateMeta,
    linkButton,
    openLink,
    openSettings,
    taskOptions,
    taskFolders,
    issueOf,
    rollupOf,
    onLive,
    paintChrome,
    statusOf: (key) => { const i = issueOf(rollupOf(key)); return i ? i.status : null; },
    /** The status pill of a task (colour from Task settings), or null. */
    pillFor: (key) => { const i = issueOf(rollupOf(key)); return i && i.status ? pill(i) : null; },
    overlays: [$linkOverlay, $setOverlay],
    dialogOpen: () => !$linkOverlay.hidden || !$setOverlay.hidden,
    closeMenu,
  };
}
