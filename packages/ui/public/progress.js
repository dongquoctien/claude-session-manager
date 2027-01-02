// Where a task is, on its card: four phases (DEV / STG / PR / PROD) as one
// bar of ticks, the one thing to do now under it, and a popup with every
// step. Replaces the PR chips, the STG chip, the deploy line and the next
// step, which said the same things in four places. The agent works it out
// (core/progress.js); this draws it. The staging sheet's rows and buttons
// sit in the popup's STG phase; the PR and deploy details open from it,
// and so do the Jira comments (QA's results and questions for the user):
// a line under the popup's head, since a comment is of no one phase; the
// QA rounds sit in the phase they were tested in. Other people's comment
// text is only ever set as text.

/**
 * @param {Object} h
 * @param {(tag: string, cls?: string|null, text?: string) => HTMLElement} h.el
 * @param {(name: string, cls?: string) => SVGElement} h.icon
 * @param {(btn: HTMLElement, build: () => HTMLElement) => void} h.openPop
 * @param {() => void} h.closeMenu
 * @param {(g: any) => HTMLElement} h.prPop          the PR details
 * @param {(g: any) => HTMLElement|null} h.deployPop  the deploy details
 * @param {(g: any) => boolean} h.hasDeploys
 * @param {(g: any) => HTMLElement|null} h.sheet     the staging rows + their buttons (null = off)
 * @param {(g: any, b: HTMLElement) => void} h.sheetRun  the sheet step's button
 * @param {(g: any, n: any, b: HTMLElement) => void} h.runStep  runs a step's command where the work was
 * @param {(key: string) => string|null} h.jiraUrl
 * @param {(ms: number) => string} h.when
 * @param {(g: any) => boolean} h.unread   GitHub activity not read yet on one of its PRs
 * @param {() => HTMLElement} h.newDot
 * @param {(g: any, c: any, undo: boolean) => Promise<void>} h.skipCommits  "Not needed" on the commits an environment lacks
 * @param {(id: string, undo: boolean) => Promise<void>} h.dismiss  "No answer needed" on a Jira comment
 */
export function createProgress(h) {
  const { el, icon } = h;
  const LOOK = { bad: ['warn', 'circle-alert'], action: ['action', 'play'], remind: ['remind', 'bell'], wait: ['wait', 'hourglass'], info: ['info', 'loader'] };
  const ICON_OF = { askReview: 'send', prPost: 'send', remerge: 'history', stgAdd: 'plus', stgSelect: 'send', feedback: 'message-circle', qaReply: 'message-circle', jiraAsk: 'message-circle', qaFix: 'circle-alert', askQa: 'user-check', mergePr: 'git-pull-request' };

  /** Claude's mark: what follows is its reading of a comment, not the comment. */
  function aiMark() {
    const s = el('span', 'ai-s');
    s.title = "Claude's reading of the comment";
    s.append(icon('sparkles'));
    return s;
  }
  /** Text segments: plain, bold, code, a time, Claude's mark, a person's role. */
  function segs(list, into) {
    for (const x of list || []) {
      if (x.at) into.append(el('span', 'tm', ` ${h.when(x.at)}`));
      else if (x.ai) into.append(aiMark());
      else if (x.role) into.append(el('span', `role ${x.role === 'QA' ? 'qa' : 'pl'}`, x.role));
      else if (x.code) into.append(el('code', null, x.t));
      else into.append(el(x.b ? 'b' : 'span', null, x.t));
    }
    return into;
  }
  const plain = (list) => (list || []).map((x) => (x.at ? ` ${h.when(x.at)}` : x.ai ? ' ' : x.role ? ` (${x.role})` : x.t)).join('');
  /** "by Mon 13:00" (a question's reply clock). */
  function dueText(ms) {
    const d = new Date(ms);
    const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return `by ${hm}`;
    const wd = d.toLocaleDateString('en-GB', { weekday: 'short' });
    return Math.abs(d - today) < 6 * 86400_000 ? `by ${wd} ${hm}` : `by ${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${hm}`;
  }

  /** The command an item's button runs, and where (null = no button that runs one). */
  function stepOf(g, it) {
    const t = g.t;
    if (it.src === 'next') return t.next && t.next.id === it.id ? t.next : null;
    if (it.src === 'deploy') return t.deploy && t.deploy.step && t.deploy.step.id === it.id ? t.deploy.step : null;
    // A Jira comment's Fix / Reply: the agent built the command from the settings.
    if (it.src === 'comments' && it.command) return { id: it.id, command: it.command, ...(it.env ? { env: it.env } : {}) };
    return null;
  }

  /** An item's button: runs its command, changes the sheet, or opens a link. */
  function itemButton(g, it, primary) {
    const cls = `btn ${primary ? 'btn-primary' : 'btn-ghost'}`;
    if (it.url) {
      const a = el('a', cls);
      a.href = it.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.append(icon('external-link'), el('span', null, it.label || 'Open'));
      a.addEventListener('click', (e) => e.stopPropagation());
      return a;
    }
    if (it.src === 'staging' && it.label) {
      const b = el('button', cls);
      b.type = 'button';
      b.append(icon(ICON_OF[it.id] || 'layers'), el('span', null, it.label));
      b.title = plain(it.text) || it.label;
      b.addEventListener('click', (e) => { e.stopPropagation(); h.sheetRun(g, b); });
      return b;
    }
    const n = stepOf(g, it);
    const run = g.t.runIn;
    if (!n || !n.command || !run || !run.cwd) {
      // A Jira comment with no conversation to run its command in: open it.
      return it.link ? jiraLink(it.link, 'Open in Jira', cls) : null;
    }
    const b = el('button', cls);
    b.type = 'button';
    b.append(icon('play'), el('span', null, it.label || 'Run'), el('span', 'mono', ` · ${n.command}`));
    b.title = run.live
      ? `Switch to “${run.title}” (open now; it did this task's work) and copy ${n.command} to paste there`
      : `Resume “${run.title}” (it did this task's work, in ${run.cwd}) and send it ${n.command}`;
    b.addEventListener('click', (e) => { e.stopPropagation(); h.runStep(g, n, b); });
    return b;
  }

  /** One line: what to do now (or what it waits for), with its button. */
  function nowLine(g, it) {
    const [cls, ic] = LOOK[it.look] || LOOK[it.kind] || LOOK.wait;
    const box = el('div', `next pg-now ${cls}`);
    const ico = icon(it.look ? ic : it.kind === 'wait' ? 'hourglass' : ICON_OF[it.id] || ic);
    if (it.look === 'info') ico.classList.add('spin');
    box.append(ico);
    const txt = segs(it.short, el('span', 'txt'));
    if (it.text && plain(it.text) !== plain(it.short)) txt.title = plain(it.text);
    box.append(txt);
    if (it.due) {
      const d = el('span', `due${it.dueState ? ` ${it.dueState}` : ''}`, dueText(it.due));
      d.title = it.dueState === 'late' ? 'Past the time to answer (Task settings › Notify › Jira comments)' : 'Answer by then (working hours, Task settings › Notify › Jira comments)';
      box.append(d);
    }
    const b = itemButton(g, it, it.kind === 'action' || (it.src === 'comments' && it.kind !== 'wait' && it.prio < 2));
    if (b) box.append(b);
    if (it.kind !== 'wait') box.classList.add('cv-needs');
    return box;
  }

  /** The bar: a segment per phase, a tick per step. A button: it opens every step. */
  function bar(g, p) {
    const b = el('button', 'pg-bar');
    b.type = 'button';
    b.setAttribute('aria-expanded', 'false');
    b.setAttribute('aria-haspopup', 'dialog');
    const cur = p.phases.find((x) => x.state === 'cur');
    for (const ph of p.phases) {
      const seg = el('span', `pg-seg ${ph.state}${ph.bad ? ' bad' : ''}`);
      const pl = el('span', 'pl', ph.name);
      if (ph.state === 'done') pl.append(icon('check'));
      const sub = ph.state === 'cur' ? (ph.steps.find((s) => s.sub) || {}).sub : null;
      if (sub) pl.append(el('span', 'sub', `· ${sub}`));
      if (ph.id === 'pr' && h.unread(g)) pl.append(h.newDot());
      if (ph.flag) {
        const f = el('span', 'fl', String(ph.flag));
        f.title = `${ph.flag} thing${ph.flag === 1 ? '' : 's'} to do in ${ph.name} already`;
        pl.append(f);
      }
      const ticks = el('span', 'pg-ticks');
      for (const s of ph.steps) ticks.append(el('i', s.st || null));
      seg.append(pl, ticks);
      b.append(seg);
    }
    const where = p.phase === 'done' ? 'done' : cur ? `${cur.name}${(cur.steps.find((s) => s.sub) || {}).sub ? ` · ${(cur.steps.find((s) => s.sub) || {}).sub}` : ''}` : '';
    b.title = `${g.rk}: ${where}\nShow every step, the staging rows, the PRs and the deploys`;
    b.addEventListener('click', (e) => { e.stopPropagation(); h.openPop(b, () => pop(g, b)); });
    return b;
  }

  const MARK = { ok: 'check', x: 'x' };
  /** The popup: every phase with its steps, the things to do, the details. */
  function pop(g, anchor) {
    const p = g.t.progress;
    const box = el('div', 'pr-pop pg-pop');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', `Where ${g.rk} is`);
    box.addEventListener('click', (e) => e.stopPropagation());
    const head = el('div', 'pp-head');
    head.append(icon('activity'), el('b', null, g.rk), el('span', null, p.phase === 'done' ? '· done' : '· where it is'), el('span', 'grow'));
    const lg = el('span', 'lg');
    for (const [c, l] of [['ok', 'done'], ['cur', 'now'], ['x', 'failed'], ['skip', 'skipped']]) lg.append(el('i', c), el('span', null, l));
    head.append(lg);
    box.append(head);
    const jc = commentsLine(g, anchor);
    if (jc) box.append(jc);

    // What to do, most pressing first (the card shows the first).
    const todo = p.items.filter((it) => it.kind !== 'wait');
    if (todo.length > 1) {
      const list = el('div', 'pp-todo');
      list.append(el('div', 'pp-sec', 'To do'));
      for (const it of todo) list.append(nowLine(g, it));
      box.append(list);
    }

    for (const ph of p.phases) {
      const sec = el('div', `pp-ph${ph.state === 'cur' ? ' cur' : ''}`);
      const hd = el('div', 'pp-hd');
      hd.append(el('b', null, ph.name));
      const gt = el('span', `gt${ph.gate.done ? ' ok' : ''}`);
      if (ph.gate.done) gt.append(icon('check'), el('span', null, ph.gate.label));
      else gt.append(el('span', null, `→ ${ph.gate.label}`));
      hd.append(gt);
      sec.append(hd);
      for (const s of ph.steps) {
        const row = el('div', `pp-st ${s.st || 'no'}`);
        const ic = el('span', 'ic');
        if (MARK[s.st]) ic.append(icon(MARK[s.st]));
        row.append(ic, el('span', 'nm', s.label), segs(s.note, el('span', 'nt')));
        sec.append(row);
      }
      const cell = ph.id === 'pr' ? null : ((g.t.deploy && g.t.deploy.cells) || []).find((c) => c.env === ph.name && !c.release);
      if (cell && (ph.id === 'stg' || ph.state === 'cur')) {
        const cb = commitsBox(g, cell);
        if (cb) sec.append(cb);
      }
      if (ph.rounds && ph.rounds.length) sec.append(roundsBox(ph.rounds));
      if (ph.id === 'stg') {
        const sheet = h.sheet(g);
        if (sheet) sec.append(sheet);
      }
      if (ph.id === 'pr' && g.t.prs && g.t.prs.length) {
        const x = el('div', 'pp-x');
        const l = link('git-pull-request', `PR details: comments, approvals, review requests (${g.t.prs.length} PR${g.t.prs.length === 1 ? '' : 's'})`, () => swap(anchor, () => h.prPop(g)));
        x.append(l);
        sec.append(x);
      }
      box.append(sec);
    }

    const foot = el('div', 'pp-foot');
    if (h.hasDeploys(g)) foot.append(link('layers', 'Deploy details · Copy status', () => swap(anchor, () => h.deployPop(g))));
    foot.append(el('span', 'grow'));
    const u = h.jiraUrl(g.rk);
    if (u) {
      const a = el('a');
      a.href = u;
      a.target = '_blank';
      a.rel = 'noopener';
      a.append(icon('external-link'), ' Jira');
      foot.append(a);
    }
    box.append(foot);
    return box;
  }

  /** The work branch's commits against one environment: how many are there, which are missing, which service has them. */
  function commitsBox(g, c) {
    const repos = c.repos.filter((x) => x.commits && x.commits.total);
    if (!repos.length) return null;
    const box = el('div', 'pp-cm');
    for (const x of repos) {
      const m = x.commits;
      const all = m.have === m.total;
      const hd = el('div', 'cmh');
      const br = el('span', 'br', m.branch);
      br.title = `${x.repo}: ${m.branch}`;
      hd.append(icon('git-branch'), el('b', null, x.repo.split('/').pop()), br, el('span', 'grow'));
      const n = el('span', `cm-n ${all ? 'ok' : m.skipped || x.state !== 'behind' ? 'dim' : 'bad'}`);
      n.append(icon(all ? 'check' : 'circle-alert'), el('span', null, `${m.have} of ${m.total} commits`));
      hd.append(n);
      box.append(hd);
      for (const k of m.missing) {
        const l = el('div', 'c');
        const a = el('a', 'm');
        a.href = `https://github.com/${x.repo}/commit/${encodeURIComponent(k.oid)}`;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.title = k.msg;
        a.append(el('code', null, k.oid.slice(0, 7)), document.createTextNode(k.msg));
        l.append(icon('x'), a, el('span', 'tm', h.when(k.at)));
        if (k.changed) l.append(el('span', 'w', `Changed since it was merged to ${c.branch}`));
        box.append(l);
      }
      // Each service's newest build, when the change is known to need some.
      const need = x.builds.filter((b) => b.need);
      if (need.length) {
        const by = el('div', 'by');
        for (const b of need) {
          const s = el('span', b.has ? 'ok' : 'no');
          s.append(icon(b.has ? 'check' : 'hourglass'), el('span', null, `${b.name} ${h.when(b.at)}${b.has ? '' : ': without it'}`));
          by.append(s);
        }
        box.append(by);
      }
    }
    const lacks = repos.some((x) => x.commits.missing.length && !x.commits.skipped && x.state === 'behind');
    const skipped = repos.some((x) => x.commits.skipped && x.commits.missing.length);
    if (lacks || skipped) {
      const act = el('div', 'act');
      act.append(link(skipped ? 'undo-2' : 'check', skipped ? 'Ask for them again' : 'Not needed', () => h.skipCommits(g, c, skipped)));
      box.append(act);
    }
    return box;
  }

  /** "Jira comments · 1 to answer · 4 from others, read 09:12": opens them in place of the popup. */
  function commentsLine(g, anchor) {
    const c = g.t && g.t.comments;
    if (!c || !c.n) return null;
    const b = el('button', `pp-jc${c.open ? ' open' : ''}`);
    b.type = 'button';
    b.append(icon('message-circle'), el('b', null, 'Jira comments'));
    if (c.open) b.append(el('span', 'ask', `${c.open} to answer`));
    b.append(el('span', 'tm', `· ${c.n} from others${c.at ? `, read ${h.when(c.at)}` : ''}`), el('span', 'grow'), icon('chevron-right'));
    b.title = 'Comments of other people on this ticket: QA results, questions for you';
    b.addEventListener('click', (e) => { e.stopPropagation(); swap(anchor, () => commentsPop(g, anchor)); });
    return b;
  }

  const RESULT_WORD = { failed: 'failed', blocked: 'blocked', incomplete: 'not finished', passed: 'passed' };
  /** QA's results of one phase, in order (from the Jira comments). */
  function roundsBox(rounds) {
    const box = el('div', 'pp-qr');
    box.append(el('div', 'qr-h', 'QA rounds'));
    for (const r of rounds) {
      const line = el('div', `qr ${r.result === 'passed' ? 'ok' : 'x'}`);
      line.append(el('b', null, `Round ${r.n}`), el('span', 'tm', ` ${RESULT_WORD[r.result] || r.result} ${h.when(r.at)} · ${r.by}`));
      if (r.summary) line.append(aiMark(), el('span', null, r.summary));
      if (r.retestAt) line.append(el('span', 'tm', ` · you asked again ${h.when(r.retestAt)}`));
      else if (r.answeredAt) line.append(el('span', 'tm', ` · you answered ${h.when(r.answeredAt)}`));
      box.append(line);
    }
    return box;
  }

  /** A Jira link (the agent built it on the saved site). */
  function jiraLink(url, text, cls = 'lnk') {
    const a = el('a', cls);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.append(icon('external-link'), el('span', null, text));
    a.addEventListener('click', (e) => e.stopPropagation());
    return a;
  }

  /** The Jira comments of a task: to answer, answered, nothing to answer. */
  function commentsPop(g, anchor) {
    const c = g.t.comments;
    const box = el('div', 'pr-pop pg-pop jc-pop');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', `Jira comments of ${g.rk}`);
    box.addEventListener('click', (e) => e.stopPropagation());
    const head = el('div', 'pp-head');
    head.append(icon('message-circle'), el('b', null, g.rk), el('span', null, '· Jira comments'), el('span', 'grow'));
    head.append(link('activity', 'Every step', () => swap(anchor, () => pop(g, anchor))));
    box.append(head);
    const body = el('div', 'jc-x');
    const items = g.t.progress ? g.t.progress.items : [];
    const groups = [
      ['To answer', c.list.filter((x) => x.state === 'ask')],
      ['Answered', c.list.filter((x) => x.state === 'answered')],
      ['Being read', c.list.filter((x) => x.state === 'reading')],
      ['Nothing to answer', c.list.filter((x) => x.state === 'none')],
    ];
    for (const [name, list] of groups) {
      if (!list.length) continue;
      const sec = el('div', 'jc-sec', name);
      sec.append(el('span', 'n', String(list.length)));
      body.append(sec);
      for (const x of list) body.append(commentCard(g, x, items));
    }
    if (!body.childElementCount) body.append(el('div', 'pp-empty', 'No comments from other people in the last 14 days.'));
    box.append(body);
    const foot = el('div', 'pp-foot');
    foot.append(el('span', 'tm', c.at ? `Read ${h.when(c.at)} · comments of the last 14 days` : ''), el('span', 'grow'));
    const u = h.jiraUrl(g.rk);
    if (u) foot.append(jiraLink(u, 'Jira', ''));
    box.append(foot);
    return box;
  }

  function commentCard(g, x, items) {
    const card = el('div', `jc-c ${x.state === 'ask' ? 'ask' : x.state === 'answered' || x.state === 'none' ? 'done' : ''}`);
    const top = el('div', 'jc-top');
    top.append(el('b', null, x.by));
    if (x.role) top.append(el('span', `role ${x.qa ? 'qa' : 'pl'}`, x.role));
    top.append(el('span', 'tm', h.when(x.at)));
    if (x.env) top.append(el('span', 'ph-tag', x.env.toUpperCase()));
    const tag = x.ai && x.result && x.result !== 'none' ? [x.result === 'passed' ? 'ok' : 'x', RESULT_WORD[x.result]]
      : x.ai && x.ask === 'me' ? ['ask', 'asks you'] : x.ai && x.ask === 'other' ? ['no', 'asks someone else'] : x.ai ? ['no', 'no answer needed']
        : x.rules && x.state === 'ask' ? ['ask', x.replied && !x.mentions ? 'QA replied' : 'mentions you'] : null;
    if (tag) {
      const t = el('span', `ai ${tag[0]}`);
      if (x.ai) t.append(icon('sparkles'));
      t.append(el('span', null, tag[1]));
      t.title = x.ai ? "Claude's reading of the comment" : 'Read without Claude: open it to see';
      top.append(t);
    }
    top.append(el('span', 'grow'));
    if (x.state === 'ask' && x.due) {
      const it = items.find((i) => i.commentId === x.id);
      top.append(el('span', `due${it && it.dueState ? ` ${it.dueState}` : ''}`, `reply ${dueText(x.due)}`));
    } else if (x.answeredAt) top.append(el('span', 'tm', `you ${h.when(x.answeredAt)}`));
    card.append(top);
    if (x.summary) {
      const sm = el('div', 'jc-sum');
      sm.append(aiMark(), el('span', null, x.summary));
      card.append(sm);
    }
    if (x.text) {
      const q = el('div', 'jc-q', x.text);
      q.title = x.text;
      if (!x.summary) q.classList.add('only');
      card.append(q);
    }
    if (x.state === 'ask' || (x.state === 'none' && x.dismissed)) {
      const act = el('div', 'jc-act');
      const it = items.find((i) => i.commentId === x.id);
      if (x.state === 'ask' && it && it.command) {
        const b = itemButton(g, it, true);
        if (b) act.append(b);
      }
      if (x.url) act.append(jiraLink(x.url, 'Open in Jira'));
      const dis = link(x.dismissed ? 'undo-2' : 'check', x.dismissed ? 'Count it as a question again' : 'No answer needed', async () => {
        dis.disabled = true;
        await h.dismiss(x.id, !!x.dismissed);
      });
      act.append(dis);
      card.append(act);
    } else if (x.url) {
      const act = el('div', 'jc-act');
      act.append(jiraLink(x.url, 'Open in Jira'));
      card.append(act);
    }
    return card;
  }

  function link(ic, text, onClick) {
    const b = el('button', 'lnk');
    b.type = 'button';
    b.append(icon(ic), el('span', null, text));
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  }
  /** Another popup in place of this one, under the same bar. */
  function swap(anchor, build) {
    h.closeMenu();
    h.openPop(anchor, build);
  }

  /**
   * The bar + the line under it, for a task card (null = nothing known).
   * @param {any} g  { rk, t }
   */
  function block(g) {
    const p = g.t && g.t.progress;
    if (!p) return null;
    const wrap = el('div', 'pg-wrap');
    const prog = el('div', 'prog');
    const b = bar(g, p);
    prog.append(b);
    wrap.append(prog);
    if (p.pending) {
      // GitHub not read yet (just started): nothing to tell from the PRs.
      b.classList.add('pending');
      b.title = ctx.quiet && ctx.quiet() ? `${g.rk}: GitHub was not read since csm started (quiet mode)` : `${g.rk}: reading GitHub…`;
      return wrap;
    }
    const it = p.items[0];
    if (it && !(g.t.finished && it.kind === 'wait')) wrap.append(nowLine(g, it));
    return wrap;
  }

  /** The phase a task is in, for grouping: dev | stg | pr | prod | done | null. */
  const phaseOf = (g) => (g.t && g.t.progress ? g.t.progress.phase : null);
  /** Does the task need the user (its first item is not just waiting)? */
  const needs = (g) => !!(g.t && g.t.progress && g.t.progress.items.length && g.t.progress.items[0].kind !== 'wait');

  /**
   * The mark on the row of the conversation that did the task's work, from
   * the Jira comments: QA failed, asked you, being fixed. null = none.
   * @returns {{ cls: string, icon: string, text: string, title: string }|null}
   */
  function mark(g) {
    const p = g.t && g.t.progress;
    if (!p || p.pending) return null;
    const it = p.items.find((i) => i.src === 'comments');
    if (!it) return null;
    if (it.id === 'qaFixing') return { cls: 'fix', icon: 'loader', text: 'Fixing QA failure', title: plain(it.text) };
    if (it.id === 'askQa') return { cls: 'fix', icon: 'user-check', text: `Fix on ${it.env}: ask QA`, title: plain(it.short) };
    if (it.id === 'qaFix') return { cls: 'bad', icon: 'circle-alert', text: 'QA failed', title: plain(it.text) };
    const role = (it.short.find((x) => x.role) || {}).role;
    const late = it.dueState === 'late';
    return { cls: late ? 'bad' : 'ask', icon: 'message-circle', text: `${role ? `${role} asked you` : 'Asked you'}${late ? ' · late' : ''}`, title: plain(it.text) };
  }

  return { block, phaseOf, needs, mark };
}
