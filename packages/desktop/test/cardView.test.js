import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  CARD_ITEMS, CARD_PRESETS, PRESET_NAMES, defaultCard, cardStorageKey, normalizeCard, cardClasses, presetOf, hiddenCount, choiceOf,
  sameCard, SAMPLE, sampleCard, partHtml,
} from '../../ui/public/cardView.js';

// "Show on cards" (ui/public/cardView.js): its pure parts, and that the page
// has a CSS rule for every choice.
const css = fs.readFileSync(new URL('../../ui/public/styles.css', import.meta.url), 'utf8');

test('the widget starts Compact, the browser Full, each under its own key', () => {
  assert.equal(presetOf(defaultCard('widget')), 'compact');
  assert.equal(presetOf(defaultCard('web')), 'full');
  assert.notEqual(cardStorageKey('widget'), cardStorageKey('web'));
});

test('normalizeCard keeps known parts and values only; parts the progress bar replaced are dropped', () => {
  assert.deepEqual(normalizeCard({ rel: 'hide', dep: 'needs', prs: 'hide', folder: 'needs', nope: 'hide', sum: 'show', id: 42, phases: 'hide' }, 'web'), { rel: 'hide', phases: 'hide' });
  // A Compact saved before the progress bar is still Compact.
  assert.equal(presetOf(normalizeCard({ rel: 'hide', via: 'hide', dep: 'needs', next: 'needs', folder: 'hide', id: 'hide', src: 'hide', prompt: 'hide', linked: 'hide' }, 'widget')), 'compact');
  assert.deepEqual(normalizeCard(null, 'widget'), defaultCard('widget'));
  assert.deepEqual(normalizeCard([], 'web'), {});
  assert.deepEqual(normalizeCard('x', 'web'), {});
  assert.deepEqual(normalizeCard({}, 'widget'), {}, 'a stored empty choice is Full, not the default');
});

test('classes, presets and the count of parts not shown', () => {
  const s = { rel: 'hide', phases: 'hide' };
  assert.deepEqual(cardClasses(s), ['cv-h-rel', 'cv-h-phases']);
  assert.equal(choiceOf(s, 'sum'), 'show');
  assert.equal(hiddenCount(s), 2);
  assert.equal(presetOf(s), null);
  assert.equal(presetOf({ ...CARD_PRESETS.minimal }), 'minimal');
  assert.deepEqual(Object.keys(PRESET_NAMES), Object.keys(CARD_PRESETS));
  // Compact as approved (the PR / STG / deploy / next-step parts are the progress bar now, always shown).
  assert.deepEqual(CARD_PRESETS.compact, { rel: 'hide', folder: 'hide', id: 'hide', src: 'hide', prompt: 'hide', linked: 'hide' });
  for (const gone of ['prs', 'stg', 'via', 'dep', 'next']) assert.ok(!CARD_ITEMS.some((i) => i.id === gone), gone);
  // Every preset only uses known parts and values they allow.
  for (const p of Object.values(CARD_PRESETS)) assert.deepEqual(normalizeCard(p, 'web'), p);
});

test('every choice has its CSS rule on the list', () => {
  for (const it of CARD_ITEMS) {
    assert.ok(css.includes(`.cv-root.cv-h-${it.id} `), `cv-h-${it.id}`);
    assert.equal(css.includes(`.cv-root.cv-n-${it.id} `), !!it.three, `cv-n-${it.id}`);
  }
  assert.ok(css.includes('.cv-empty'));
});

test('Task settings has the Cards tab; the filter bar has no button for it', () => {
  const html = fs.readFileSync(new URL('../../ui/public/index.html', import.meta.url), 'utf8');
  for (const id of ['st-tab-cards', 'st-panel-cards', 'i-eye']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(!html.includes('id="cv-btn"'));
});

test('the sample card has every part, and every part has its picture', () => {
  const card = sampleCard();
  const part = {
    rel: 'class="rel-wrap"', sum: 'class="task-sum"', due: 'class="q-due task-due', folder: 'class="folder"', branch: 'class="branch"',
    when: 'class="when"', id: 'class="id"', src: 'class="src"', prompt: 'class="row-preview"', linked: 'class="key-src sure"',
    phases: 'class="pg-sec"', front: 'class="front-badge"',
  };
  // Where it is: always shown, so it is in the sample but has no choice.
  assert.ok(card.includes('class="pg-bar"') && card.includes('class="next pg-now'));
  assert.deepEqual(Object.keys(part).sort(), CARD_ITEMS.map((i) => i.id).sort());
  for (const [id, cls] of Object.entries(part)) assert.ok(card.includes(cls), id);
  for (const it of CARD_ITEMS) {
    assert.ok(SAMPLE[it.id], it.id);
    assert.ok(partHtml(it.id).length > 20, it.id);
    // "Needs me" parts show both: when it needs you, and otherwise.
    if (it.three) {
      assert.ok(SAMPLE[it.id].needs, `${it.id} needs`);
      assert.notEqual(partHtml(it.id, 'needs'), partHtml(it.id, 'base'), it.id);
      assert.ok(it.needs, `${it.id} says when it needs you`);
    }
  }
  // Made-up data only: one key shape, no real names.
  assert.deepEqual([...new Set(card.match(/\b[A-Z]{2,}-\d+\b/g))].sort(), ['ABC-120', 'ABC-123']);
  assert.ok(!/<script|on[a-z]+=|href="http/i.test(card + CARD_ITEMS.map((i) => partHtml(i.id, 'needs')).join('')));
});

test('Follow the terminal in front: a List switch, on unless turned off', () => {
  const it = CARD_ITEMS.find((i) => i.id === 'front');
  assert.equal(it && it.group, 'list');
  assert.ok(!it.three);
  // Every preset leaves it on: it is not a part of the card's size.
  for (const p of Object.values(CARD_PRESETS)) assert.equal(choiceOf(p, 'front'), 'show');
  assert.deepEqual(normalizeCard({ front: 'hide' }, 'widget'), { front: 'hide' });
  assert.deepEqual(normalizeCard({ front: 'needs' }, 'web'), {});
  // The sample shows the marked row; hidden, CSS takes the mark off it.
  assert.ok(sampleCard().includes('class="row in-front"'));
  assert.ok(css.includes('.cv-root.cv-h-front .row.in-front'));
});

test('sameCard compares by what shows', () => {
  assert.ok(sameCard({}, { rel: undefined }));
  assert.ok(sameCard(CARD_PRESETS.compact, { ...CARD_PRESETS.compact }));
  assert.ok(!sameCard({}, { rel: 'hide' }));
});
