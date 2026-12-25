/**
 * Follow the terminal in front (Task settings › Cards › List): the list marks
 * the conversation whose terminal the user is in ("In front") and scrolls to
 * it — so after clicking a terminal there is no key to read and search for.
 *
 * The agent says which one (`/api/front`, agent/src/front.js): the claude
 * terminal highest in the z-order, else the one prompted last. This page only
 * listens while it shows the list and the option is on: each listener keeps
 * the agent's window helper running.
 *
 * Never pulls the list away from the user: while the pointer is over it, it
 * was scrolled / typed in during the last 5s, or a menu or dialog is open, it
 * only marks the row and offers a pill at the bottom ("In front: … Show").
 * A row the list does not show gets the pill with the reason (the search, a
 * filter) and the way to show it; a routine's conversation (Tasks layout: no
 * row of its own) marks its routine chip.
 *
 * @param {{
 *   token: string,
 *   el: (tag: string, cls?: string|null, text?: string) => HTMLElement,
 *   icon: (name: string, cls?: string) => Element,
 *   list: () => HTMLElement,
 *   enabled: () => boolean,
 *   shown: () => boolean,
 *   busy: () => boolean,
 *   titleOf: (id: string) => string,
 *   why: (id: string) => null | { note: string, action: string, run?: () => void, target?: Element|null },
 * }} h
 */
export function createFront(h) {
  /** @type {EventSource|null} */ let es = null;
  /** @type {string|null} */ let frontId = null;
  /** @type {HTMLElement|null} */ let pill = null;
  let pointerIn = false;
  let touchedAt = 0;
  let scrollNext = false; // the pill cleared a search / filter: scroll once the row is back
  // A re-render while the list scrolls there (Jira / GitHub data coming in)
  // cancels the scroll: until then a render scrolls there again.
  let scrollingUntil = 0;
  const bound = new WeakSet();
  const QUIET_MS = 5000;

  // ---------------------------------------------------------- the feed

  function sync() {
    const want = h.enabled() && h.shown();
    if (want && !es) {
      es = new EventSource(`/api/front?token=${encodeURIComponent(h.token)}`);
      es.addEventListener('front', (e) => {
        try {
          const f = JSON.parse(e.data);
          if (f && typeof f.id === 'string' && f.id !== frontId) { frontId = f.id; settle(); mark(true); }
        } catch { /* bad frame: wait for the next */ }
      });
    } else if (!want && es) {
      es.close();
      es = null;
      // Shown again later: scroll to whoever is in front then, even the same one.
      frontId = null;
    }
    if (!h.enabled()) { frontId = null; mark(false); }
  }

  // ---------------------------------------------------------- is the user on the list?

  function bindDoc(doc) {
    if (!doc || bound.has(doc)) return;
    bound.add(doc);
    doc.addEventListener('mouseover', () => { pointerIn = true; }, true);
    doc.addEventListener('mouseout', (e) => { if (!e.relatedTarget) pointerIn = false; }, true);
    const touched = () => { touchedAt = Date.now(); settle(); };
    for (const t of ['wheel', 'keydown', 'pointerdown', 'touchmove']) doc.addEventListener(t, touched, { capture: true, passive: true });
    if (doc.defaultView) doc.defaultView.addEventListener('blur', () => { pointerIn = false; });
  }

  const busy = () => pointerIn || Date.now() - touchedAt < QUIET_MS || h.busy();

  // ---------------------------------------------------------- marking

  function badge() {
    const b = h.el('span', 'front-badge');
    b.title = 'Its terminal is the window in front';
    b.append(h.icon('app-window'), h.el('span', null, 'In front'));
    return b;
  }

  /** Bottom of the sticky bars: a row under them is not in view. */
  function topEdge(doc) {
    const bar = doc.querySelector('.filterbar');
    return bar ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
  }
  /** Where a node is: above the view, below it, or all of it in view. */
  const where = (node) => {
    const doc = node.ownerDocument;
    const r = node.getBoundingClientRect();
    if (r.top < topEdge(doc) - 8) return 'up';
    if (r.bottom > doc.defaultView.innerHeight + 8) return 'down';
    return 'in';
  };

  function goTo(node, again = false) {
    if (!again) scrollingUntil = Date.now() + 2000;
    const reduce = node.ownerDocument.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches;
    node.scrollIntoView({ block: 'center', behavior: reduce ? 'auto' : 'smooth' });
    node.classList.remove('flash');
    void node.offsetWidth; // restart the animation
    node.classList.add('flash');
    setTimeout(() => node.classList.remove('flash'), 1400);
  }

  /** @type {any} */ let pillTimer = null;
  /** What the pill says: 'show' (scroll there), 'why' (not in the list: why), 'note'. */
  let pillKind = '';
  function dropPill() { if (pill) pill.remove(); pill = null; pillKind = ''; clearTimeout(pillTimer); }
  // A new front, or the user took over: no scroll left to finish.
  const settle = () => { scrollingUntil = 0; };

  /**
   * The pill at the bottom. The title shortens, the reason never does; no
   * action = a note only (gone after a few seconds).
   */
  function showPill(doc, text, note, action, run, dir) {
    dropPill();
    const p = h.el('div', 'front-pill');
    p.setAttribute('role', 'status');
    const t = h.el('span', 'fp-t');
    t.append(h.el('b', null, 'In front:'), doc.createTextNode(` ${text}`));
    t.title = `${text}${note ? ` · ${note}` : ''}`;
    p.append(h.icon('app-window'), t);
    if (note) p.append(h.el('span', 'fp-note', note));
    if (action) {
      const go = h.el('button', 'fp-go');
      go.type = 'button';
      go.append(h.el('span', null, action));
      if (dir) go.append(h.icon('chevron-down', dir === 'up' ? 'fp-up' : undefined));
      go.addEventListener('click', () => { dropPill(); run(); });
      p.append(go);
    } else pillTimer = setTimeout(dropPill, 6000);
    const x = h.el('button', 'fp-x');
    x.type = 'button';
    x.title = 'Dismiss';
    x.setAttribute('aria-label', 'Dismiss');
    x.append(h.icon('x'));
    x.addEventListener('click', dropPill);
    p.append(x);
    doc.body.append(p);
    pill = p;
    pillKind = !action ? 'note' : note ? 'why' : 'show';
  }

  const rowsOf = (root) => (frontId ? [...root.querySelectorAll(`.row[data-id="${CSS.escape(frontId)}"]`)] : []);
  const shownNode = (n) => n.getClientRects().length > 0;

  /**
   * Put the mark where the front conversation is now; `scroll` = it has just
   * changed (scroll to it or offer the pill), else only repaint the mark
   * (after a re-render) and drop a pill whose row came into view.
   */
  function mark(scroll) {
    const root = h.list();
    if (!root) return;
    const doc = root.ownerDocument;
    bindDoc(doc);
    for (const n of root.querySelectorAll('.in-front')) n.classList.remove('in-front', 'flash');
    for (const n of root.querySelectorAll('.has-front')) n.classList.remove('has-front');
    for (const n of root.querySelectorAll('.front-badge')) n.remove();
    if (pill && pill.ownerDocument !== doc) dropPill(); // the list moved (pinned window)
    if (!frontId || !h.enabled()) { dropPill(); return; }

    const rows = rowsOf(root);
    for (const row of rows) {
      row.classList.add('in-front');
      const meta = row.querySelector('.row-meta');
      if (meta) meta.prepend(badge());
      const g = row.closest('.task-group');
      if (g) g.classList.add('has-front');
    }
    const row = rows.find(shownNode);
    const id = frontId;
    const again = () => {
      const r = rowsOf(h.list()).find(shownNode);
      if (r) goTo(r);
    };
    if (row) {
      const at = where(row);
      if (!scroll && scrollNext) { scrollNext = false; dropPill(); goTo(row); return; }
      if (!scroll && Date.now() < scrollingUntil && at !== 'in') { goTo(row, true); return; }
      if (!scroll) {
        // In view now: the pill goes. Back in the list (the search cleared by
        // hand): its reason goes, and it offers to go there instead.
        const wasWhy = pillKind === 'why';
        if (pill && (at === 'in' || wasWhy)) dropPill();
        if (wasWhy && at !== 'in') showPill(doc, h.titleOf(id), '', 'Show', again, at);
        return;
      }
      if (!busy()) { dropPill(); goTo(row); return; }
      if (at === 'in') { dropPill(); return; } // the mark is enough
      showPill(doc, h.titleOf(id), '', 'Show', again, at);
      return;
    }
    const why = h.why(id);
    if (why && why.target) {
      why.target.classList.add('has-front');
      if (!scroll) return;
      const target = why.target;
      // Its chip (or the +N it is behind) says nothing of which conversation: the note does.
      if (!busy()) { goTo(target); showPill(doc, h.titleOf(id), why.note, null, null, null); return; }
      const at = where(target);
      if (at === 'in') { dropPill(); return; }
      showPill(doc, h.titleOf(id), why.note, why.action, () => {
        const t = h.why(id);
        if (t && t.target) goTo(t.target);
      }, at);
      return;
    }
    if (!scroll) return;
    const run = why && why.run;
    if (run) showPill(doc, h.titleOf(id), why.note, why.action, () => { scrollNext = true; run(); }, null);
    else dropPill();
  }

  return {
    /** Listen or not: the option, and whether the list is on screen, changed. */
    sync,
    /** After every render of the list: repaint the mark (no scroll). */
    apply: () => mark(false),
    /** The conversation in front, if known. */
    current: () => frontId,
  };
}
