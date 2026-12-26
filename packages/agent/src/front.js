import { createFrontWatcher, frontSupported } from '@csm/core';

/**
 * "Which conversation is the user in": the Sessions list marks it and
 * scrolls to it (Task settings › Cards › Follow the terminal in front).
 *
 * Two sources, the window first:
 *  - window (Windows): the claude terminal highest in the z-order
 *    (core/frontWindow.js) — the terminal clicked, and still the one the
 *    user was in while they look at the list or a browser;
 *  - prompt: the conversation the user last sent a prompt to (`promptedAt`
 *    in Claude Code's registry). Used only for processes the window can't
 *    place (a terminal inside an editor, other systems): a prompt can come
 *    from a scheduled job too, and must not move the mark away from the
 *    window the user is looking at.
 *
 * The helper runs only while a list follows (a client on /api/front) and
 * `graceMs` after the last one leaves (a list hidden for a moment must not
 * restart it). At start nothing is sent until the window answers (or
 * `firstWaitMs`), so the list never scrolls to a guess and then again.
 *
 * @param {Object} opts
 * @param {{ subscribe: (fn: (snapshot: Record<string, any>) => void) => () => void }} opts.liveHub
 * @param {typeof createFrontWatcher} [opts.createWatcher]  testing
 * @param {boolean} [opts.supported]  testing (default: Windows)
 * @param {number} [opts.graceMs]
 * @param {number} [opts.firstWaitMs]
 */
export function createFrontHub(opts) {
  const createWatcher = opts.createWatcher || createFrontWatcher;
  const supported = opts.supported ?? frontSupported();
  const graceMs = opts.graceMs ?? 30_000;
  const firstWaitMs = opts.firstWaitMs ?? 3000;

  /** @typedef {{ id: string, via: 'window'|'prompt', at: number }} Front */
  /** @type {Set<(f: Front) => void>} */
  const subscribers = new Set();
  /** @type {Front|null} */
  let front = null;
  /** @type {Record<string, any>} */
  let live = {};
  /** @type {null | (() => void)} */
  let unLive = null;
  /** @type {any} */
  let watcher = null;
  /** PIDs the window helper found a window for; null = it has not said yet. */
  /** @type {Set<number>|null} */
  let placed = null;
  let promptSeen = 0;
  let announced = false;
  /** @type {NodeJS.Timeout|null} */ let firstTimer = null;
  /** @type {NodeJS.Timeout|null} */ let graceTimer = null;

  const emit = () => { if (announced && front) for (const fn of subscribers) fn(front); };

  function set(id, via) {
    if (!id || (front && front.id === id)) return false;
    front = { id, via, at: Date.now() };
    emit();
    return true;
  }

  function announce() {
    if (announced) return;
    announced = true;
    if (firstTimer) clearTimeout(firstTimer);
    firstTimer = null;
    emit();
  }

  /** The live sessions as [id, info] with the newest prompt first. */
  const byPrompt = (ids) => ids
    .map((id) => [id, live[id]])
    .filter(([, i]) => i)
    .sort((a, b) => (b[1].promptedAt || 0) - (a[1].promptedAt || 0) || (b[1].since || 0) - (a[1].since || 0));

  function onWindow({ pids }) {
    const ids = [];
    for (const pid of pids) {
      const id = Object.keys(live).find((k) => live[k].pid === pid);
      if (id && !ids.includes(id)) ids.push(id);
    }
    if (!ids.length) return;
    // The helper sends only the tabs that can be the selected one (by title):
    // one → that tab; several (titles tie, or it can't tell) → the one
    // prompted last of those.
    const id = ids.length === 1 ? ids[0] : byPrompt(ids)[0][0];
    set(id, 'window');
    announce();
  }

  function onLive(snapshot) {
    live = snapshot || {};
    if (watcher) watcher.setPids(Object.values(live).map((i) => i.pid));
    const [newest] = byPrompt(Object.keys(live));
    const at = newest && newest[1].promptedAt;
    if (!at || at <= promptSeen) return;
    const first = promptSeen === 0;
    promptSeen = at;
    if (first) return; // prompts from before: only a fallback (start())
    const windowKnows = watcher && placed && placed.has(newest[1].pid);
    if (!windowKnows) set(newest[0], 'prompt');
  }

  function start() {
    announced = false;
    placed = null;
    promptSeen = 0;
    if (supported) {
      watcher = createWatcher({
        onFront: onWindow,
        onMapped: (pids) => { placed = new Set(pids); },
      });
    }
    unLive = opts.liveHub.subscribe(onLive);
    const fallback = () => {
      if (announced) return;
      if (!front || !live[front.id]) {
        const [newest] = byPrompt(Object.keys(live));
        if (newest) front = { id: newest[0], via: 'prompt', at: Date.now() };
      }
      announce();
    };
    if (!supported) fallback();
    else {
      firstTimer = setTimeout(fallback, firstWaitMs);
      if (firstTimer.unref) firstTimer.unref();
    }
  }

  function stop() {
    graceTimer = null;
    if (firstTimer) clearTimeout(firstTimer);
    firstTimer = null;
    if (watcher) watcher.stop();
    watcher = null;
    if (unLive) unLive();
    unLive = null;
    announced = false;
  }

  return {
    /**
     * The conversation in front now (if known) and every change after.
     * @param {(f: Front) => void} fn
     * @returns {() => void} unsubscribe
     */
    subscribe(fn) {
      subscribers.add(fn);
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      if (!unLive) start();
      else if (announced && front) fn(front);
      return () => {
        if (!subscribers.delete(fn) || subscribers.size) return;
        graceTimer = setTimeout(stop, graceMs);
        if (graceTimer.unref) graceTimer.unref();
      };
    },
    /** End the helper now (the server is closing). */
    close() {
      if (graceTimer) clearTimeout(graceTimer);
      subscribers.clear();
      stop();
    },
    get front() { return front; },
    get running() { return !!unLive; },
  };
}
