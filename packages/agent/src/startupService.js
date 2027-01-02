/**
 * What the desktop app reads when it starts, one source at a time, for its
 * start screen (ui/public/startup.js): the conversations, Jira, GitHub, the
 * staging sheet. The list used to show at once and was filed again each time
 * one of them came in (GitHub after ~4s, the sheet after ~9s).
 *
 *  - all of them start together: none waits for another;
 *  - only what is due is read (the same intervals as later), a source that
 *    is not set up is not listed;
 *  - a source that fails says so and since when its last data is: the rest
 *    goes on.
 *
 * @param {Object} deps
 * @param {() => Promise<any[]>} deps.getSessions
 * @param {() => Promise<void>} deps.branchesRead  every branch of them is read (a session on 3+ task branches is not filed)
 * @param {*} deps.taskService @param {*} deps.staging @param {*} [deps.deploys]
 * @param {(settings: any) => string[]} deps.extraKeys  today's plan
 * @param {(settings: any) => Promise<void>} deps.prepare  what else the list needs of the rows as they are now
 */
export function createStartupService({ getSessions, branchesRead, taskService, staging, deploys, extraKeys, prepare }) {
  /** @typedef {{ state: 'run'|'ok'|'bad'|'off', n?: number, at?: number|null, error?: string }} Source */
  /** @type {{ done: boolean, sources: Record<string, Source> }|null} */
  let run = null;

  /**
   * Start reading; a start that is still going is joined.
   * @param {import('@csm/core').Settings} settings
   * @param {{ quiet?: boolean }} [o]  quiet mode: the conversations only
   */
  function begin(settings, o = {}) {
    if (run && !run.done) return;
    const mine = { done: false, sources: /** @type {Record<string, Source>} */ ({}) };
    run = mine;
    const follow = (id, promise) => {
      mine.sources[id] = { state: 'run' };
      return promise
        .catch((err) => ({ state: 'bad', error: String(err && err.message ? err.message : err) }))
        .then((r) => { mine.sources[id] = r; });
    };
    const sessions = getSessions();
    const tasks = o.quiet ? { jira: null, github: null, rest: Promise.resolve() } : taskService.startRead(settings, sessions, () => extraKeys(settings));
    const sheet = o.quiet ? null : staging.startRead(settings);
    const listed = follow('conversations', sessions.then(async (list) => { await branchesRead(); return { state: 'ok', n: list.length }; }));
    const all = [listed];
    if (tasks.jira) all.push(follow('jira', tasks.jira));
    if (tasks.github) all.push(follow('github', tasks.github));
    if (sheet) {
      const read = follow('staging', sheet);
      // With the rows of last time while the sheet is being read, then for
      // the ones that are new in it: GitHub takes longer than both.
      const before = listed.then(() => prepare(settings)).catch(() => {});
      all.push(Promise.all([before, read]).then(() => prepare(settings)).catch(() => {}));
    }
    const dep = deploys && !o.quiet ? deploys.startRead(settings) : null;
    if (dep) {
      all.push(follow('deploys', dep.then(() => {
        const error = deploys.error();
        return error ? { state: 'bad', error, at: deploys.at() } : { state: 'ok', n: deploys.envCount(settings) };
      })));
    }
    all.push(tasks.rest.catch(() => {}));
    Promise.all(all).then(() => { mine.done = true; });
  }

  /** @returns {{ done: boolean, sources: ({ id: string } & Source)[] }} */
  const view = () => (run
    ? { done: run.done, sources: Object.entries(run.sources).map(([id, s]) => ({ id, ...s })) }
    : { done: true, sources: [] });

  return { begin, view };
}
