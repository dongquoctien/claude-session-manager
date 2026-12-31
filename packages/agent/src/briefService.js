/**
 * The short summary of a ticket (core/ticketBrief.js) for Auto's popup: read
 * from Jira each time it is opened, by Claude only when the ticket changed.
 */
import { fetchDescription, readBrief as coreReadBrief, briefHash, loadBriefs, saveBrief, claudeAvailable as coreAvailable } from '../../core/src/index.js';

const RAW_MAX = 3000;
const RETRY_MS = 10 * 60_000;

/**
 * @param {{ taskService: { jiraCred: Function }, fetchDescription?: Function, readBrief?: Function, claudeAvailable?: () => boolean, now?: () => number }} deps
 */
export function createBriefService(deps) {
  const fetchOne = deps.fetchDescription || fetchDescription;
  const read = deps.readBrief || coreReadBrief;
  const available = deps.claudeAvailable || coreAvailable;
  const now = deps.now || Date.now;
  /** One reading per ticket at a time. @type {Map<string, Promise<any>>} */
  const running = new Map();
  /** Hash → when Claude last failed on it. */
  const failed = new Map();
  let queue = Promise.resolve();

  async function make(settings, key) {
    const cred = await deps.taskService.jiraCred(settings);
    if (!cred) return { key, state: 'nojira' };
    const kept = loadBriefs()[key];
    let t;
    try {
      t = await fetchOne(cred, key);
    } catch (e) {
      // Jira can't be asked now: the last summary, saying so
      return kept ? { key, state: 'ok', ...kept, stale: true } : { key, state: 'error', error: String((e && e.message) || e).slice(0, 160) };
    }
    if (!t) return { key, state: 'error', error: 'Jira does not know this ticket' };
    const base = { key, summary: t.summary };
    if (!t.text) return { ...base, state: 'empty' };
    const hash = briefHash(t, settings.auto.lang);
    if (kept && kept.hash === hash) return { ...base, state: 'ok', ...kept };
    const raw = () => ({ ...base, state: 'raw', text: t.text.slice(0, RAW_MAX), cut: t.text.length > RAW_MAX });
    if (!available() || now() - (failed.get(hash) || 0) < RETRY_MS) return raw();
    const b = await read({ key, ...t }, { lang: settings.auto.lang });
    if (!b) { failed.set(hash, now()); return raw(); }
    const got = { hash, at: now(), ask: b.ask, done: b.done, out: b.out };
    saveBrief(key, got);
    return { ...base, state: 'ok', ...got };
  }

  function get(settings, key) {
    let p = running.get(key);
    if (!p) {
      p = make(settings, key).finally(() => running.delete(key));
      running.set(key, p);
    }
    return p;
  }

  /** Read these ahead, one after the other, so the popup has them at once. */
  function warm(settings, keys) {
    for (const k of keys) queue = queue.then(() => get(settings, k)).then(() => {}, () => {});
    return queue;
  }

  return { get, warm };
}
