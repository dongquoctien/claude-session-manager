import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { showToTop } from '../../ui/public/toTop.js';

// Back to top (ui/public/toTop.js): when it shows, where it lives, and that
// it never sits under the "In front" pill or the toast.
const read = (f) => fs.readFileSync(new URL(`../../ui/public/${f}`, import.meta.url), 'utf8');

test('shown once the list is scrolled down more than about half a screen', () => {
  assert.equal(showToTop(0, 900), false);
  assert.equal(showToTop(300, 400), false); // a few rows: no button
  assert.equal(showToTop(301, 400), true);
  assert.equal(showToTop(540, 900), false);
  assert.equal(showToTop(541, 900), true);
});

test('it sits inside the Sessions view, so it follows the list into the pinned window', () => {
  const html = read('index.html');
  const start = html.indexOf('<section id="view-sessions"');
  const end = html.indexOf('</section>', start);
  const at = html.indexOf('id="to-top"');
  assert.ok(start > 0 && at > start && at < end, 'the button is in #view-sessions');
  const icon = /id="to-top"[\s\S]*?<use href="#(i-[a-z-]+)"/.exec(html)[1];
  assert.ok(html.includes(`<g id="${icon}"`), `${icon} is in the sprite`);
});

test('raised above the pill and the toast, in the widget too', () => {
  const css = read('styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /body:has\(\.front-pill\) \.to-top, body:has\(\.toast\.show\) \.to-top \{ bottom: 72px; \}/);
  assert.match(css, /body\.widget:has\(\.front-pill\) \.to-top, body\.widget:has\(\.toast\.show\) \.to-top \{ bottom: 62px; \}/);
  assert.match(css, /\.to-top\.show \{[^}]*pointer-events: auto/);
});
