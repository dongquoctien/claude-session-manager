import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SOURCES, OPEN_AFTER, SLOW_AFTER, sourceText, startMessage, stillReading, startRing } from '../../ui/public/startup.js';

const run = (id) => ({ id, state: 'run' });
const ok = (id, n) => ({ id, state: 'ok', n });

test('a source says what was read, or that it was not and how old its data is', () => {
  assert.equal(sourceText(ok('conversations', 48), 0), '48');
  assert.equal(sourceText(ok('jira', 1), 0), '1 ticket');
  assert.equal(sourceText(ok('github', 138), 0), '138 pull requests');
  assert.equal(sourceText(ok('staging', 0), 0), '0 active rows');
  assert.equal(sourceText(run('github'), 100), 'Reading');
  assert.equal(sourceText(run('github'), SLOW_AFTER), 'Still reading');
  assert.equal(sourceText({ id: 'jira', state: 'off' }, 0), 'Not signed in');
  assert.equal(sourceText({ id: 'github', state: 'bad', at: null }, 0), 'Could not be read');
  assert.match(sourceText({ id: 'jira', state: 'bad', at: Date.now() }, 0), /^Not read, using \d\d:\d\d$/);
});

test('the line below: which source is slow and when the list opens, or which one failed', () => {
  const all = [ok('conversations', 2), ok('jira', 3), run('github'), run('staging')];
  assert.equal(startMessage(all, SLOW_AFTER - 1), '');
  assert.equal(startMessage(all, OPEN_AFTER - 2_500), 'GitHub and the staging sheet are slow. The list opens in 3s without them.');
  assert.equal(startMessage(all, OPEN_AFTER + 500), 'GitHub and the staging sheet are slow. The list opens in 1s without them.');
  assert.equal(startMessage([run('staging')], SLOW_AFTER), 'The staging sheet is slow. The list opens in 4s without it.');
  const bad = (id, at = null) => ({ id, state: 'bad', at });
  assert.equal(startMessage([bad('jira', 1)], 100), `Jira could not be read. ${SOURCES.jira.lacks}`);
  assert.equal(startMessage([bad('github')], 100), 'GitHub could not be read. Pull requests are missing.');
  assert.equal(startMessage([bad('jira'), bad('github'), bad('staging')], 100), 'Jira, GitHub and the staging sheet could not be read.');
  assert.equal(startMessage([ok('conversations', 2)], 9_000), '');
});

test('opened early: the toast names what is still on its way', () => {
  assert.equal(stillReading([ok('jira', 1), run('github')]), 'GitHub is still being read. The list fills in when it is done.');
  assert.equal(stillReading([run('jira'), run('github')]), 'Jira and GitHub are still being read. The list fills in when they are done.');
  assert.equal(stillReading([ok('jira', 1)]), '');
});

test('the ring: one segment per source, side by side, with space between', () => {
  for (const n of [1, 2, 3, 4]) {
    const { c, len, offsets } = startRing(n, 52);
    assert.equal(offsets.length, n);
    assert.ok(Math.abs(n * len + (n > 1 ? n * 10 : 0) - c) < 1e-9);
    for (let i = 1; i < n; i++) assert.ok(Math.abs(offsets[i - 1] - offsets[i] - c / n) < 1e-9);
  }
  assert.deepEqual(startRing(0, 52).offsets, []);
});
