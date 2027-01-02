import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quietStrip, untilText, switchedText } from '../../ui/public/quiet.js';

const at = (d, h = 10) => new Date(2027, 0, d, h).getTime();
const info = (o = {}) => ({ configured: { jira: true, github: true }, quiet: { on: true, by: 'days', until: at(4, 0) }, jira: { at: at(1, 17) }, github: { okAt: at(1, 17) }, ...o });

test('the strip: until when, and from when the data is', () => {
  const s = quietStrip(info(), at(2));
  assert.equal(s.head, 'Quiet mode until Monday');
  assert.match(s.note, /^read Fri 17:00$/);
  assert.match(quietStrip(info({ github: { okAt: null } }), at(2)).note, /no pull requests yet/);
  assert.equal(quietStrip(info({ quiet: { on: true, by: 'switch', until: null } }), at(2)).head, 'Quiet mode');
});

test('no strip when it is off, or nothing outside is set up', () => {
  assert.equal(quietStrip(info({ quiet: { on: false } }), at(2)), null);
  assert.equal(quietStrip(info({ configured: {} }), at(2)), null);
  assert.equal(quietStrip(null, at(2)), null);
});

test('words of the switch', () => {
  assert.equal(untilText(null, at(2)), '');
  assert.match(switchedText({ on: false, until: at(3, 0) }), /until midnight/);
  assert.match(switchedText({ on: true, until: null }), /until you turn it off/);
});
