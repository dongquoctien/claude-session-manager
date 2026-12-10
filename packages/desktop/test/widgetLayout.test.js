import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUTTON,
  PAD,
  BUTTON_WINDOW,
  defaultButtonPosition,
  clampButton,
  panelBounds,
  terminalArea,
  terminalAreaBesideButton,
  SIZES,
  sizeOf,
  buttonWindow,
  dockSide,
  dockedPosition,
  peekBounds,
} from '../src/widgetLayout.js';

// A 1920x1080 screen with a 48px taskbar at the bottom.
const work = { x: 0, y: 0, width: 1920, height: 1032 };

test('the button starts in the bottom-right corner, circle 20px from the edges', () => {
  const p = defaultButtonPosition(work);
  assert.equal(p.x + PAD + BUTTON, work.width - 20);
  assert.equal(p.y + PAD + BUTTON, work.height - 20);
});

test('clampButton keeps the whole button window on the work area', () => {
  assert.deepEqual(clampButton({ x: 5000, y: -40 }, work), { x: work.width - BUTTON_WINDOW, y: 0 });
  assert.deepEqual(clampButton({ x: -10.6, y: 500.4 }, work), { x: 0, y: 500 });
  // A second monitor to the left (negative x).
  const left = { x: -1920, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(clampButton({ x: -100, y: 2000 }, left), { x: -100, y: 1040 - BUTTON_WINDOW });
});

test('panel: button bottom-right -> card above it, right edges aligned, full height', () => {
  const btn = defaultButtonPosition(work);
  const { bounds, origin } = panelBounds(btn, work);
  const card = { x: bounds.x + PAD, y: bounds.y + PAD, right: bounds.x + bounds.width - PAD, bottom: bounds.y + bounds.height - PAD };
  assert.equal(origin, 'right bottom');
  assert.equal(card.right, btn.x + PAD + BUTTON); // aligned with the circle's right edge
  assert.equal(card.right - card.x, 440);
  assert.equal(card.y, 8); // from the top of the work area
  assert.equal(card.bottom, btn.y + PAD - 8); // just above the circle
});

test('panel: button top-left -> card below it, left-aligned', () => {
  const btn = { x: 40, y: 40 };
  const { bounds, origin } = panelBounds(btn, work);
  assert.equal(origin, 'left top');
  assert.equal(bounds.x + PAD, btn.x + PAD);
  assert.equal(bounds.y + PAD, btn.y + PAD + BUTTON + 8);
  assert.equal(bounds.y + bounds.height - PAD, work.height - 8);
});

test('panel: no room on that side -> full height; never off the screen sideways', () => {
  const btn = { x: 1800, y: 120 }; // upper half, right edge — below would be fine, so force a tiny screen
  const small = { x: 0, y: 0, width: 400, height: 300 };
  const { bounds } = panelBounds(btn, small);
  assert.ok(bounds.x + PAD >= small.x + 8);
  assert.ok(bounds.x + bounds.width - PAD <= small.x + small.width - 8);
  assert.equal(bounds.y + PAD, 8);
  assert.equal(bounds.y + bounds.height - PAD, 300 - 8);
});

/** True when two rects share any area. */
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test('terminalArea: button at the right edge -> left of the list, up to its window edge', () => {
  const btn = defaultButtonPosition(work);
  const list = panelBounds(btn, work).bounds;
  const a = terminalArea(btn, work);
  assert.deepEqual(a, { x: 0, y: 0, width: list.x, height: 1032 });
  assert.equal(list.x, 1920 - 20 - 440 - PAD); // card right edge = the circle's, 440 wide
  assert.ok(!overlaps(a, list));
});

test('terminalArea: button at the left edge -> starts where the list ends, not after the button', () => {
  // The bug: the terminal started after the button's column (x ≈ 84) and the
  // open list (to x ≈ 460) covered its left side.
  const btn = { x: 8, y: 900 };
  const list = panelBounds(btn, work).bounds;
  const a = terminalArea(btn, work);
  assert.equal(a.x, list.x + list.width);
  assert.equal(a.x, btn.x + PAD + 440 + PAD);
  assert.equal(a.x + a.width, 1920);
  assert.ok(!overlaps(a, list));
});

test('terminalArea: the list never covers the terminal — any position, size, dock', () => {
  for (const size of Object.values(SIZES)) {
    for (const x of [0, 8, 200, 700, 900, 1200, 1700, 1920 - buttonWindow(size)]) {
      for (const y of [0, 500, 1032 - buttonWindow(size)]) {
        const btn = { x, y };
        const a = terminalArea(btn, work, size);
        const list = panelBounds(btn, work, size).bounds;
        assert.ok(!overlaps(a, list), `size ${size} at ${x},${y}: ${JSON.stringify(a)} vs list ${JSON.stringify(list)}`);
        assert.ok(a.width >= 320 && a.height === 1032);
      }
    }
  }
});

test('terminalArea: button in the middle -> the bigger side of the list', () => {
  const btn = { x: 900, y: 500 };
  const list = panelBounds(btn, work).bounds;
  const a = terminalArea(btn, work);
  // circle right of centre → card right-aligned to it → more room on the left
  assert.deepEqual(a, list.x >= 1920 - (list.x + list.width) ? { x: 0, y: 0, width: list.x, height: 1032 } : { x: list.x + list.width, y: 0, width: 1920 - list.x - list.width, height: 1032 });
});

// List folds back after opening (menu: After opening a session → Close the list):
// only the button's column stays free, as before v0.4.2.
test('terminalAreaBesideButton: button at the right edge -> keep its column free', () => {
  const btn = defaultButtonPosition(work);
  assert.deepEqual(terminalAreaBesideButton(btn, work), { x: 0, y: 0, width: btn.x + PAD - 8, height: 1032 });
});

test('terminalAreaBesideButton: button at the left edge -> start right after it', () => {
  const btn = { x: 8, y: 900 };
  const a = terminalAreaBesideButton(btn, work);
  assert.equal(a.x, btn.x + PAD + BUTTON + 8);
  assert.equal(a.x + a.width, 1920);
  assert.ok(a.x < terminalArea(btn, work).x, 'wider than beside the list');
});

test('terminalAreaBesideButton: button in the middle -> the whole work area', () => {
  assert.deepEqual(terminalAreaBesideButton({ x: 900, y: 500 }, work), { x: 0, y: 0, width: 1920, height: 1032 });
});

test('terminalArea: too narrow beside the list -> the whole work area', () => {
  const small = { x: 0, y: 0, width: 760, height: 700 };
  assert.deepEqual(terminalArea({ x: 8, y: 600 }, small), small);
});

test('sizes S/M/L: 44/56/68, the window follows, unknown → M', () => {
  assert.deepEqual(SIZES, { s: 44, m: 56, l: 68 });
  assert.equal(sizeOf('l'), 68);
  assert.equal(sizeOf('xl'), 56);
  assert.equal(buttonWindow(44), 44 + 2 * PAD);
  const p = defaultButtonPosition(work, 68);
  assert.equal(p.x + PAD + 68, work.width - 20);
  assert.deepEqual(clampButton({ x: 5000, y: 5000 }, work, 44), { x: work.width - buttonWindow(44), y: work.height - buttonWindow(44) });
});

test('dock: released within 24px of a side edge, docked flush on that work area only', () => {
  assert.equal(dockSide({ x: 10, y: 300 }, work), 'left');
  assert.equal(dockSide({ x: work.width - BUTTON_WINDOW - 20, y: 300 }, work), 'right');
  assert.equal(dockSide({ x: 900, y: 300 }, work), null);
  assert.equal(dockSide({ x: 30, y: 300 }, work), null);
  assert.deepEqual(dockedPosition('right', { x: 1830, y: 2000 }, work), { x: work.width - BUTTON_WINDOW, y: work.height - BUTTON_WINDOW });
  // A monitor on the left: docking to its right edge stays on it (x + window <= 0).
  const left = { x: -1920, y: 0, width: 1920, height: 1040 };
  const d = dockedPosition('right', { x: -60, y: 100 }, left, 68);
  assert.equal(d.x + buttonWindow(68), 0);
  assert.equal(dockedPosition('left', { x: -1900, y: 100 }, left).x, -1920);
});

test('peek: next to the button on its side, above in the lower half, capped by the room', () => {
  const btn = defaultButtonPosition(work);
  const r = peekBounds(btn, work, { width: 354, height: 300 });
  assert.equal(r.x + r.width, btn.x + BUTTON_WINDOW); // right edges line up
  assert.ok(r.y + r.height - PAD <= btn.y + PAD, 'card above the circle');
  assert.equal(r.height, 300);
  const top = peekBounds({ x: 10, y: 10 }, work, { width: 354, height: 5000 });
  assert.equal(top.x, 10); // left edges line up
  assert.ok(top.y + PAD >= 10 + PAD + BUTTON, 'card below the circle');
  assert.ok(top.y + top.height <= work.height);
});
