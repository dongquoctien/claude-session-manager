// The widget's three windows are transparent with a PAD margin, and each page
// draws its own shadow inside it. A shadow that reaches past PAD is cut off by
// the window edge into a hard grey rectangle (seen around the list card in
// v0.4.0, whose shadow reached 52px into a 12px margin).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PAD, SIZES } from '../src/widgetLayout.js';

// Comments stripped, so a rule's selector is just the selector.
const ui = (f) => fs.readFileSync(fileURLToPath(new URL(`../../ui/public/${f}`, import.meta.url)), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Split a box-shadow value on its top-level commas (not inside rgba()). */
function layers(value) {
  const out = []; let depth = 0; let cur = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** How far past the box a box-shadow paints, on its worst side (px). */
export function shadowReach(value) {
  let reach = 0;
  for (const layer of layers(value)) {
    if (/\binset\b/.test(layer)) continue; // painted inside the box
    const n = (layer.replace(/(rgba?|hsla?|color|var)\([^)]*\)/g, ' ').match(/-?\d*\.?\d+px|\b0\b/g) || []).map((v) => parseFloat(v));
    const [x = 0, y = 0, blur = 0, spread = 0] = n;
    reach = Math.max(reach, Math.abs(x) + blur + spread, Math.abs(y) + blur + spread);
  }
  return reach;
}

/** Every box-shadow declared in the rules whose selector matches. */
function shadows(css, selector) {
  const out = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selector.test(m[1])) continue;
    for (const d of m[2].matchAll(/box-shadow:\s*([^;]+);/g)) out.push(d[1]);
  }
  return out;
}

test('shadowReach: offset + blur + spread, inset ignored', () => {
  assert.equal(shadowReach('0 14px 38px rgba(0, 0, 0, 0.42)'), 52);
  assert.equal(shadowReach('0 0 0 1px var(--border), 0 3px 8px rgba(0,0,0,.3)'), 11);
  assert.equal(shadowReach('inset 0 30px 0 rgba(255,255,255,.25), 2px 1px 3px 1px #000'), 6);
});

test('list card: its shadow fits in the window margin', () => {
  const found = shadows(ui('styles.css'), /^\s*body\.widget\s*$/);
  assert.equal(found.length, 1);
  for (const s of found) assert.ok(shadowReach(s) <= PAD, `body.widget shadow reaches ${shadowReach(s)}px > ${PAD}px: ${s}`);
});

test('list window: the card\'s background stays on the card (margin transparent)', () => {
  // With no background on html, CSS paints body's background on the whole
  // canvas: the transparent margin turned solid. A background-image on html
  // (even a transparent one) stops that.
  const rule = [...ui('styles.css').matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => /^\s*html\.widget\s*$/.test(m[1]));
  assert.ok(rule, 'html.widget rule');
  assert.match(rule[2], /background:[^;]*\bgradient\(/, 'html.widget needs a background image');
});

test('peek: its shadow fits in the window margin', () => {
  const found = shadows(ui('peek.html'), /^\s*\.peek\s*$/);
  assert.equal(found.length, 1);
  for (const s of found) assert.ok(shadowReach(s) <= PAD, `.peek shadow reaches ${shadowReach(s)}px > ${PAD}px: ${s}`);
});

test('button: its shadow fits in the window margin, also scaled up on hover', () => {
  const html = ui('fab.html');
  const scale = Number((html.match(/\.fab:not\(\.docked\):hover\s*\{[^}]*scale\(([\d.]+)\)/) || [])[1] || 1);
  assert.ok(scale >= 1 && scale < 1.2, `hover scale ${scale}`);
  const found = shadows(html, /^\s*\.fab(:hover)?\s*$/);
  assert.equal(found.length, 2);
  // Scaling grows the circle by size * (scale - 1) / 2 on each side and the shadow with it.
  const grow = (Math.max(...Object.values(SIZES)) * (scale - 1)) / 2;
  for (const s of found) {
    const r = shadowReach(s) * scale + grow;
    assert.ok(r <= PAD, `.fab shadow reaches ${r.toFixed(1)}px > ${PAD}px at hover scale: ${s}`);
  }
});
