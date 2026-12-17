import { test } from 'node:test';
import assert from 'node:assert/strict';
// The page-side ring geometry (served to fab.html from packages/ui/public).
import { ringArcs, badgeOf, badgeParts, RING_GAP, RING_MAX_SEGMENTS, RING_OFFSET, progressRing } from '../../ui/public/fabRing.js';

const near = (a, b) => Math.abs(a - b) < 1e-6;

test('idle sessions are not drawn: nothing working or waiting → no ring', () => {
  assert.deepEqual(ringArcs({ waiting: 0, busy: 0 }, 56).arcs, []);
});

test('one session: a full circle, no gap', () => {
  const { c, arcs } = ringArcs({ busy: 1 }, 56);
  assert.equal(arcs.length, 1);
  assert.ok(near(arcs[0].len, c));
});

test('up to 8: one segment each, waiting first, equal shares minus the gap', () => {
  const { c, arcs } = ringArcs({ waiting: 1, busy: 2 }, 56);
  assert.deepEqual(arcs.map((a) => a.kind), ['waiting', 'busy', 'busy']);
  for (const a of arcs) assert.ok(near(a.len, c / 3 - RING_GAP));
  assert.ok(near(arcs[1].offset, -c / 3));
  assert.equal(ringArcs({ busy: RING_MAX_SEGMENTS }, 56).arcs.length, 8);
});

test('more than 8: one arc per colour, sized by its share', () => {
  const { c, arcs } = ringArcs({ waiting: 2, busy: 10 }, 56);
  assert.deepEqual(arcs.map((a) => a.kind), ['waiting', 'busy']);
  assert.ok(near(arcs[0].len, (c * 2) / 12 - RING_GAP));
  assert.ok(near(arcs[1].len, (c * 10) / 12 - RING_GAP));
  assert.deepEqual(ringArcs({ busy: 12 }, 56).arcs.map((a) => a.kind), ['busy']);
});

test('the ring scales with the button size', () => {
  assert.ok(ringArcs({ busy: 1 }, 68).r > ringArcs({ busy: 1 }, 44).r);
});

test('badge: amber count of waiting, else open count, else empty', () => {
  assert.deepEqual(badgeOf({ waiting: 1, open: 10 }), { text: '1', wait: true });
  assert.deepEqual(badgeOf({ waiting: 0, open: 10 }), { text: '10', wait: false });
  assert.deepEqual(badgeOf({ waiting: 0, open: 0 }), { text: '', wait: false });
});

test('badgeParts: next step (icon), GitHub (bell + count, 9+), then the sessions number at the corner', () => {
  assert.deepEqual(badgeParts({ waiting: 0, open: 3, gh: 6, next: 2 }), [
    { kind: 'next', text: '' }, { kind: 'gh', text: '6' }, { kind: 'open', text: '3' },
  ]);
  assert.deepEqual(badgeParts({ waiting: 1, open: 4, gh: 12, next: 0 }), [{ kind: 'gh', text: '9+' }, { kind: 'wait', text: '1' }]);
  assert.deepEqual(badgeParts({ waiting: 0, open: 0, gh: 0, next: 1 }), [{ kind: 'next', text: '' }]);
  assert.deepEqual(badgeParts({ waiting: 0, open: 0 }), []);
});

test('progressRing: fills clockwise from 12 o\'clock, clamped; unknown size = empty', () => {
  const half = progressRing(0.5, 56);
  assert.equal(half.r, 56 / 2 + RING_OFFSET);
  assert.ok(Math.abs(half.len - half.c / 2) < 1e-9);
  assert.equal(progressRing(1.7, 56).len, progressRing(1, 56).c);
  assert.equal(progressRing(-1, 56).len, 0);
  assert.equal(progressRing(null, 56).len, 0);
  assert.equal(progressRing(NaN, 56).len, 0);
});
