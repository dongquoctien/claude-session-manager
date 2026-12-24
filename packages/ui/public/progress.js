// Where a task is, on its card: four phases (DEV / STG / PR / PROD) as one
// bar of ticks, the one thing to do now under it, and a popup with every
// step. Replaces the PR chips, the STG chip, the deploy line and the next
// step, which said the same things in four places. The agent works it out
// (core/progress.js); this draws it. The staging sheet's rows and buttons
// sit in the popup's STG phase; the PR and deploy details open from it.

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
 */
export function createProgress(h) {
  const { el, icon } = h;
  const LOOK = { bad: ['warn', 'circle-alert'], action: ['action', 'play'], remind: ['remind', 'bell'], wait: ['wait', 'hourglass'] };
  const ICON_OF = { askReview: 'send', prPost: 'send', remerge: 'history', stgAdd: 'plus', stgSelect: 'send', feedback: 'message-circle' };

  /** Text segments: plain, bold, code, or a time. */
  function segs(list, into) {
    for (const x of list || []) {
      if (x.at) into.append(el('span', 'tm', ` ${h.when(x.at)}`));
      else if (x.code) into.append(el('code', null, x.t));
      else into.append(el(x.b ? 'b' : 'span', null, x.t));
    }
    return into;
  }
  const plain = (list) => (list || []).map((x) => (x.at ? ` ${h.when(x.at)}` : x.t)).join('');

  /** The command an item's button runs, and where (null = no button that runs one). */
  function stepOf(g, it) {
    const t = g.t;
    if (it.src === 'next') return t.next && t.next.id === it.id ? t.next : null;
    if (it.src === 'deploy') return t.deploy && t.deploy.step && t.deploy.step.id === it.id ? t.deploy.step : null;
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
    if (!n || !n.command || !run || !run.cwd) return null;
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
    const [cls, ic] = LOOK[it.kind] || LOOK.wait;
    const box = el('div', `next pg-now ${cls}`);
    box.append(icon(it.kind === 'wait' ? 'hourglass' : ICON_OF[it.id] || ic));
    const txt = segs(it.short, el('span', 'txt'));
    if (it.text && plain(it.text) !== plain(it.short)) txt.title = plain(it.text);
    box.append(txt);
    const b = itemButton(g, it, it.kind === 'action');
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
      b.title = `${g.rk}: reading GitHub…`;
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

  return { block, phaseOf, needs };
}
