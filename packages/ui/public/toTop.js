// "Back to top": a round button at the bottom right of the Sessions list,
// shown once the list is scrolled down. It sits inside #view-sessions, so it
// moves into the pinned window with the list and is gone on Monitor / Office
// and behind the start screen.

/**
 * Shown once the list is scrolled down more than about half a screen (never
 * for a few rows: scrolling back that far is no effort).
 * @param {number} scrollTop
 * @param {number} viewHeight
 */
export function showToTop(scrollTop, viewHeight) {
  return scrollTop > Math.max(300, viewHeight * 0.6);
}

/**
 * The element that scrolls the list: the widget's card (body; html does not
 * scroll there), else the page.
 * @param {Document} doc
 */
function scrollerOf(doc) {
  const body = doc.body;
  if (body && /(auto|scroll)/.test(doc.defaultView.getComputedStyle(body).overflowY)) return body;
  return doc.scrollingElement || doc.documentElement;
}

/** @param {HTMLButtonElement} btn */
export function createToTop(btn) {
  const bound = new WeakSet();
  let raf = 0;
  let rafWin = null;
  let jumpAt = 0; // the click, until the list is at the top or the user scrolls by hand

  function bind(doc) {
    if (!doc || bound.has(doc)) return;
    bound.add(doc);
    // Captured: the widget's card scrolls as an element, and element scroll events do not bubble.
    doc.addEventListener('scroll', later, { capture: true, passive: true });
    if (doc.defaultView) doc.defaultView.addEventListener('resize', later);
    const byHand = () => { jumpAt = 0; };
    for (const t of ['wheel', 'touchmove', 'keydown']) doc.addEventListener(t, byHand, { capture: true, passive: true });
  }

  function update() {
    raf = 0;
    const doc = btn.ownerDocument;
    bind(doc);
    const sc = scrollerOf(doc);
    const show = showToTop(sc.scrollTop, sc.clientHeight || doc.defaultView.innerHeight);
    if (show !== btn.classList.contains('show')) {
      btn.classList.toggle('show', show);
      btn.tabIndex = show ? 0 : -1;
      btn.setAttribute('aria-hidden', String(!show));
    }
  }

  /** On the next frame (scroll events come in bursts; a render has just changed the page). */
  function later() {
    const win = btn.ownerDocument.defaultView;
    if (raf && rafWin === win) return;
    rafWin = win;
    raf = win.requestAnimationFrame(update);
  }

  btn.addEventListener('click', () => {
    const doc = btn.ownerDocument;
    const win = doc.defaultView;
    const sc = scrollerOf(doc);
    const reduce = win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    sc.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
    // A re-render (Jira / GitHub data coming in) cancels a smooth scroll
    // halfway: finish it, unless the user has scrolled by hand meanwhile.
    const at = Date.now();
    jumpAt = at;
    win.setTimeout(() => {
      if (jumpAt === at && sc.scrollTop > 1) sc.scrollTo({ top: 0 });
      if (jumpAt === at) jumpAt = 0;
    }, 900);
    btn.blur(); // it fades out: the focus must not stay on a button no one sees
  });

  bind(btn.ownerDocument);
  update();

  return {
    /** After a render, and when the list moved to / from the pinned window. */
    refresh: later,
  };
}
