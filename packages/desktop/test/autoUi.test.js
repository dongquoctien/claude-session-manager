import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sayOf, sectionsOf, watchOf, daysOf, logText, ago } from '../../ui/public/auto.js';

const T = (o) => ({ key: 'ABC-1', mode: 'auto', state: 'queued', step: 'queued', lane: 'queue', rounds: 0, ...o });

test('sayOf: plain sentences, never a state name', () => {
  const now = 1_000_000_000_000;
  const on = { on: true, devLane: 'ABC-2' };
  assert.equal(sayOf(T({ state: 'planned' }), on, now).text, 'Prepared · DEV after ABC-2');
  assert.equal(sayOf(T({ state: 'planned' }), { on: true, devLane: null }, now).text, 'Prepared · goes to DEV next');
  assert.equal(sayOf(T({ state: 'waiting', step: 'investigate', live: { since: now - 6 * 60_000 } }), on, now).text, 'Waiting for you · it has a question · 6m');
  assert.equal(sayOf(T({ state: 'working', step: 'implement', sentAt: new Date(now - 125 * 60_000).toISOString() }), on, now).text, 'Writing the code, then DEV · 2h 05m');
  assert.match(sayOf(T({ state: 'failed', step: 'implement', result: { note: 'deploy failed' } }), on, now).text, /Failed in the code and DEV step: deploy failed/);
  assert.equal(sayOf(T({ state: 'asks', questions: [{ q: 'Which scope?' }] }), on, now).text, '1 question for you: Which scope?');
  assert.equal(ago(now - 30_000, now), 'just now');
});

test('sectionsOf: each ticket once, in the first section it fits; what can\'t be ticked says why', () => {
  const p = (phase, items = []) => ({ phase, items, phases: [] });
  const tasks = {
    'ABC-1': { key: 'ABC-1', issue: {}, progress: p('dev') },
    'ABC-2': { key: 'ABC-2', issue: { summary: 'x' }, progress: p('stg', [{ id: 'qaFix' }]) },
    'ABC-3': { key: 'ABC-3', issue: {}, progress: p('pr') },
    'ABC-4': { key: 'ABC-4', issue: {}, progress: p('dev'), runIn: { live: true } },
    'ABC-5': { key: 'ABC-5', issue: {}, progress: p('dev'), finished: true },
  };
  const secs = sectionsOf({
    info: { qaCommand: true, tickets: [T({ carried: true }), T({ key: 'ABC-9', lane: 'watch', state: 'watching' })] },
    plan: [{ key: 'ABC-1', n: 1 }, { key: 'ABC-3', n: 2 }, { key: 'ABC-9', n: 3 }, { key: 'ABC-7', n: 4 }],
    tasks, queue: { filters: [{ id: '1', name: 'Bugs' }], items: [{ key: 'ABC-7', filter: '1' }, { key: 'ABC-8', filter: '1' }] },
    rollup: (k) => k, liveOf: (t) => (t && t.runIn && t.runIn.live ? 'busy' : null),
  });
  assert.deepEqual(secs.map((s) => [s.id, s.items.map((i) => i.key)]), [
    ['continue', ['ABC-1']], ['qa', ['ABC-2']], ['plan', ['ABC-3', 'ABC-9', 'ABC-7']], ['jira-1', ['ABC-8']], ['other', ['ABC-4']],
  ]);
  const at = (k) => secs.flatMap((s) => s.items).find((i) => i.key === k);
  assert.equal(at('ABC-3').lock.text, 'already past DEV');
  assert.equal(at('ABC-9').lock.pill, 'Watching');
  assert.equal(at('ABC-4').lock.live, 'busy');
  assert.equal(at('ABC-7').lock, null);
  assert.ok(at('ABC-2').fixed && at('ABC-2').from === 'qa');
});

test('watchOf / daysOf / logText', () => {
  const stg = (st) => ({ progress: { phase: 'stg', items: [{ short: [{ t: 'On STG' }] }], phases: [{ id: 'stg', steps: [{ id: 'stgDeployed', st }] }] } });
  assert.equal(watchOf(T({}), stg('')).group, 'stg');
  assert.equal(watchOf(T({}), stg('ok')).group, 'qa');
  assert.equal(watchOf(T({}), { progress: { phase: 'stg', items: [], phases: [{ id: 'stg', steps: [{ id: 'stgDeployed', st: 'cur', part: true }] }] } }).group, 'stg', 'one of its services is missing: Deploy stays in reach');
  assert.equal(watchOf(T({}), { progress: { phase: 'pr', items: [{ id: 'approved', short: [{ t: 'Approved' }] }] } }).ready, true);
  const d = daysOf([
    { day: '2026-01-01', key: 'ABC-1', at: 1, what: 'sent', phase: 'investigate' },
    { day: '2026-01-01', key: 'ABC-1', at: 2, what: 'result', phase: 'investigate', outcome: 'done' },
    { day: '2026-01-02', key: 'ABC-1', at: 3, what: 'result', phase: 'implement', outcome: 'failed', text: 'no' },
  ]);
  assert.deepEqual(d.map((x) => [x.day, x.items[0].state]), [['2026-01-02', 'stopped'], ['2026-01-01', 'prepared']]);
  assert.equal(logText(d[0].items[0].last).text, 'Code failed: no');
});
