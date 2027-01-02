import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quietState, quietSwitch, normalizeSettings } from '../src/index.js';

const at = (d, h = 10) => new Date(2027, 0, d, h).getTime(); // 1 Jan 2027 is a Friday
const weekend = { quiet: { days: [0, 6] } };
const none = { quiet: { days: [] } };

test('quiet on the days of the settings, until they end', () => {
  assert.deepEqual(quietState(weekend, null, at(1)), { on: false, by: null, until: null });
  assert.deepEqual(quietState(weekend, null, at(2, 0)), { on: true, by: 'days', until: at(4, 0) });
  assert.deepEqual(quietState(weekend, null, at(3, 23)), { on: true, by: 'days', until: at(4, 0) });
  assert.equal(quietState(weekend, null, at(4, 0)).on, false);
});

test('switched on: until switched off, or the next quiet days end', () => {
  const sw = quietSwitch(none, true, at(1));
  assert.deepEqual(quietState(none, sw, at(20)), { on: true, by: 'switch', until: null });
  assert.equal(quietSwitch(none, false, at(20)), null);
  const fri = quietSwitch(weekend, true, at(1, 18));
  assert.deepEqual(quietState(weekend, fri, at(1, 19)), { on: true, by: 'switch', until: at(4, 0) });
  assert.equal(quietState(weekend, fri, at(3)).on, true);
  assert.equal(quietState(weekend, fri, at(4, 8)).on, false);
  // and the next weekend is its own
  assert.deepEqual(quietState(weekend, fri, at(9)), { on: true, by: 'days', until: at(11, 0) });
});

test('switched off on a quiet day: until midnight', () => {
  const sw = quietSwitch(weekend, false, at(2, 14));
  assert.deepEqual(quietState(weekend, sw, at(2, 15)), { on: false, by: 'switch', until: at(3, 0) });
  assert.equal(quietState(weekend, sw, at(3, 1)).on, true);
  assert.equal(quietSwitch(weekend, true, at(2, 15)), null); // on again = the days
});

test('every day quiet never ends; a broken switch or setting is ignored', () => {
  const all = { quiet: { days: [0, 1, 2, 3, 4, 5, 6] } };
  assert.deepEqual(quietState(all, null, at(1)), { on: true, by: 'days', until: null });
  assert.equal(quietState(none, { on: 'yes', at: 'x' }, at(1)).on, false);
  assert.deepEqual(normalizeSettings({ quiet: { days: [6, 0, 6, 9, '1', null] } }).quiet, { days: [0, 6] });
  assert.deepEqual(normalizeSettings({ quiet: 'x' }).quiet, { days: [] });
});
