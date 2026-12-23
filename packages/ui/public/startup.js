/**
 * The desktop app's start screen, inside the list's own card: the logo with
 * one ring segment per source, a line per source, "Open now". The card is
 * already where the list will be and has its size, so nothing jumps when the
 * list replaces it. Shown once, when the app starts (`?start=<version>`).
 *
 * The agent reads the sources side by side (agent/src/startupService.js);
 * this asks how far it is, then paints the list once, complete. It opens
 * without the rest after OPEN_AFTER, or when the user presses "Open now":
 * what was still being read is painted when it is in.
 *
 * The functions before `createStartup` are pure (tested in
 * packages/desktop/test/startup.test.js).
 */

/** The list opens after this long, whatever is still being read. */
export const OPEN_AFTER = 10_000;
/** From here on the screen says which source is slow. */
export const SLOW_AFTER = 6_000;
/** Shown at least this long (everything was read minutes ago: not a flash). */
export const MIN_SHOWN = 600;
/** A source failed: long enough to read which one. */
export const BAD_HOLD = 1_500;
const POLL = 200;

export const SOURCES = {
  conversations: { name: 'Conversations', icon: 'message-circle', unit: '', lacks: 'The list may not be complete.' },
  jira: { name: 'Jira', icon: 'ticket', unit: 'ticket', lacks: 'Statuses may be out of date.' },
  github: { name: 'GitHub', icon: 'git-pull-request', unit: 'pull request', lacks: 'Pull requests are missing.' },
  staging: { name: 'Staging sheet', icon: 'layers', unit: 'active row', lacks: 'The STG chips may be out of date.' },
  deploys: { name: 'Deploys', icon: 'activity', unit: 'environment', lacks: 'The DEV / STG / PROD lines may be out of date.' },
};

const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** What a source's line says on the right. @param {any} s  a source of /api/startup @param {number} ms  since the start */
export function sourceText(s, ms) {
  if (s.state === 'run') return ms >= SLOW_AFTER ? 'Still reading' : 'Reading';
  if (s.state === 'off') return 'Not signed in';
  if (s.state === 'bad') return s.at ? `Not read, using ${hhmm(s.at)}` : 'Could not be read';
  const unit = (SOURCES[s.id] || {}).unit;
  return unit ? `${s.n} ${unit}${s.n === 1 ? '' : 's'}` : String(s.n);
}

const names = (list) => {
  const n = list.map((s) => (s.id === 'staging' ? 'The staging sheet' : (SOURCES[s.id] || { name: s.id }).name));
  return n.map((x, i) => (i ? x.replace(/^The /, 'the ') : x)).join(', ').replace(/, ([^,]*)$/, ' and $1');
};

/** The line under the sources ('' = nothing to say). @param {any[]} sources @param {number} ms */
export function startMessage(sources, ms) {
  const run = sources.filter((s) => s.state === 'run');
  if (run.length && ms >= SLOW_AFTER) {
    const left = Math.max(1, Math.ceil((OPEN_AFTER - ms) / 1000));
    return `${names(run)} ${run.length === 1 ? 'is' : 'are'} slow. The list opens in ${left}s without ${run.length === 1 ? 'it' : 'them'}.`;
  }
  const bad = sources.filter((s) => s.state === 'bad');
  if (bad.length === 1) return `${names(bad)} could not be read. ${bad[0].id === 'github' && bad[0].at ? 'Pull requests may be out of date.' : (SOURCES[bad[0].id] || { lacks: '' }).lacks}`.trim();
  return bad.length ? `${names(bad)} could not be read.` : '';
}

/** Opened before everything was in: what the toast says ('' = nothing is missing). @param {any[]} sources */
export function stillReading(sources) {
  const run = sources.filter((s) => s.state === 'run');
  return run.length ? `${names(run)} ${run.length === 1 ? 'is' : 'are'} still being read. The list fills in when ${run.length === 1 ? 'it is' : 'they are'} done.` : '';
}

/**
 * One segment per source along a circle that starts at 12 o'clock (the same
 * vocabulary as the floating button's ring, fabRing.js).
 * @param {number} n @param {number} r  radius @param {number} [gap]  px between segments
 * @returns {{ c: number, len: number, offsets: number[] }} len: each segment's dash; offsets: stroke-dashoffset
 */
export function startRing(n, r, gap = 10) {
  const c = 2 * Math.PI * r;
  const share = c / Math.max(1, n);
  const g = n > 1 ? gap : 0;
  return { c, len: share - g, offsets: Array.from({ length: n }, (_, i) => -(i * share + g / 2)) };
}

const SVG = 'http://www.w3.org/2000/svg';
const LOGO = 88;
const OFF = 8;
const STROKE = 4;

/**
 * @param {Object} h
 * @param {Function} h.api @param {Function} h.el @param {Function} h.icon @param {Function} h.toast
 * @param {string} h.version
 * @param {() => Promise<any>} h.loadAll    fetch everything the list shows and paint it once
 * @param {() => Promise<any>} h.loadNow    paint it with what has been read so far, the rest follows
 * @param {() => Promise<any>} h.refresh    the list, however the agent is doing
 * @param {() => void} [h.onOpen]           the list is on screen now
 */
export function createStartup(h) {
  const { api, el, icon } = h;
  const t0 = performance.now();
  const ms = () => performance.now() - t0;
  const pause = (n) => new Promise((r) => setTimeout(r, n));

  const root = el('div', 'startup');
  const logo = el('div', 'su-logo');
  logo.append(icon('logo'));
  const head = el('div', 'su-head');
  head.append(el('div', 'su-name', 'Claude Session Manager'), el('div', 'su-ver', `Version ${h.version}`));
  const list = el('ul', 'su-rows');
  const msg = el('div', 'su-msg');
  msg.setAttribute('role', 'status');
  const now = el('button', 'btn btn-ghost su-now', 'Open now');
  now.type = 'button';
  root.append(logo, head, list, msg, now);

  let sources = [];
  let painted = '';
  /** Since when a source that failed is on the screen. */
  let badAt = null;
  let open = false;
  /** Set by "Open now" (or something the user asked for from the button's menu). */
  let hurry;
  const hurried = new Promise((r) => { hurry = r; });
  now.addEventListener('click', () => hurry());

  function ring() {
    const r = LOGO / 2 + OFF;
    const box = 2 * (r + STROKE);
    const { c, len, offsets } = startRing(sources.length, r);
    const svg = document.createElementNS(SVG, 'svg');
    svg.setAttribute('class', 'su-ring');
    svg.setAttribute('width', String(box));
    svg.setAttribute('height', String(box));
    const arc = (cls, l, offset) => {
      const a = document.createElementNS(SVG, 'circle');
      a.setAttribute('class', cls);
      a.setAttribute('cx', String(box / 2));
      a.setAttribute('cy', String(box / 2));
      a.setAttribute('r', String(r));
      a.setAttribute('stroke-width', String(STROKE));
      a.setAttribute('stroke-dasharray', `${l} ${c - l}`);
      a.setAttribute('stroke-dashoffset', String(offset));
      svg.append(a);
      return a;
    };
    sources.forEach((s, i) => {
      if (s.state !== 'run') { arc(s.state, len, offsets[i]); return; }
      arc('track', len, offsets[i]);
      const a = arc('run', len * 0.3, offsets[i]);
      a.style.setProperty('--from', String(offsets[i]));
      a.style.setProperty('--to', String(offsets[i] - len * 0.7));
    });
    const old = logo.querySelector('.su-ring');
    if (old) old.replaceWith(svg); else logo.append(svg);
  }

  function row(s) {
    const what = SOURCES[s.id] || { name: s.id, icon: 'circle-check' };
    const li = el('li', s.state);
    const val = el('span', 'val', sourceText(s, ms()));
    val.append(s.state === 'run' ? el('span', 'su-spin') : icon(s.state === 'ok' ? 'check' : 'circle-alert'));
    li.append(icon(what.icon, 'src'), el('span', 'nm', what.name), val);
    if (s.error) li.title = s.error;
    return li;
  }

  /** Only what changed is drawn again: the moving parts keep moving. */
  function paint() {
    const slow = ms() >= SLOW_AFTER;
    if (badAt === null && sources.some((s) => s.state === 'bad')) badAt = ms();
    const key = JSON.stringify([sources, slow]);
    if (key !== painted) {
      painted = key;
      ring();
      list.replaceChildren(...sources.map(row));
      const hot = slow && sources.some((s) => s.state === 'run');
      now.classList.toggle('btn-primary', hot);
      now.classList.toggle('btn-ghost', !hot);
    }
    const text = startMessage(sources, ms());
    if (msg.textContent !== text) msg.textContent = text;
  }

  /** Once read, a source stays read (tickets of the PRs are asked for afterwards). */
  async function ask(method = 'GET') {
    const d = await api('/api/startup', { method, ...(method === 'POST' ? { body: '{}' } : {}) });
    sources = d.sources;
    return d.done;
  }

  async function close() {
    if (open) return;
    open = true;
    root.classList.add('out');
    await pause(140);
    root.remove();
    document.body.classList.remove('starting');
    document.body.classList.add('started');
    setTimeout(() => document.body.classList.remove('started'), 400);
    if (h.onOpen) h.onOpen();
  }

  async function run() {
    document.body.classList.add('starting');
    document.body.prepend(root);
    const enough = Promise.race([hurried, pause(OPEN_AFTER)]).then(() => 'now');
    try {
      let done = await ask('POST');
      paint();
      while (!done) {
        if (await Promise.race([enough, pause(POLL)]) === 'now') break;
        done = await ask();
        paint();
      }
      if (done && await Promise.race([enough, h.loadAll()]) !== 'now') {
        const until = Math.max(MIN_SHOWN, badAt === null ? 0 : badAt + BAD_HOLD);
        await Promise.race([enough, pause(Math.max(0, until - ms()))]);
        await close();
        return;
      }
      // Opened early: the list as far as it is, and again when the rest is in.
      const text = stillReading(sources);
      await Promise.race([h.loadNow(), pause(1_500)]);
      await close();
      if (!text) return;
      h.toast(text, 'ok', null, 'hourglass');
      while (!await ask()) await pause(500);
      await h.loadAll();
    } catch {
      // The agent didn't answer: the list says so itself.
      await close();
      h.refresh();
    }
  }

  return { run, /** The user wants something of the list now. */ skip: () => { hurry(); return close(); } };
}
