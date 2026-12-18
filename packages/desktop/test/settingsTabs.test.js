import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeSettings } from '@csm/core';
import { TAB_SETTINGS, TAB_NAMES, changedTabs } from '../../ui/public/settingsTabs.js';

/** Change one leaf of a value into something else. */
const other = (v) => (Array.isArray(v) ? [...v, 'x'] : v && typeof v === 'object' ? { ...v, x: 1 } : typeof v === 'boolean' ? !v : typeof v === 'number' ? v + 1 : `${v}x`);

test('every setting is on exactly one tab of Task settings', () => {
  const base = normalizeSettings({});
  const paths = Object.keys(base).flatMap((k) => (k === 'rules' ? Object.keys(base.rules).map((r) => [k, r]) : [[k]]));
  for (const p of paths) {
    const s = JSON.parse(JSON.stringify(base));
    if (p.length === 2) s[p[0]][p[1]] = other(s[p[0]][p[1]]); else s[p[0]] = other(s[p[0]]);
    assert.equal(changedTabs(base, s).length, 1, `${p.join('.')} is on ${changedTabs(base, s).join(', ') || 'no tab'}`);
  }
  assert.deepEqual(changedTabs(base, normalizeSettings({})), []);
});

test('the page has a tab and a panel for each of them, in the same order', () => {
  const html = fs.readFileSync(new URL('../../ui/public/index.html', import.meta.url), 'utf8');
  const ids = Object.keys(TAB_SETTINGS);
  assert.deepEqual([...html.matchAll(/class="st-tab" data-tab="(\w+)"/g)].map((m) => m[1]), ids);
  assert.deepEqual([...html.matchAll(/data-panel="(\w+)"/g)].map((m) => m[1]), ids);
  assert.deepEqual(Object.keys(TAB_NAMES), ids);
});
