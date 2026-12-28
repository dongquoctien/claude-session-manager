import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { daysUntil, dueChip, dueBucket, matchesDue, dueOptions, dueLabel, DUE_BUCKETS } from '../../ui/public/due.js';

// Due dates in the list (ui/public/due.js): a task's Jira due date on its
// card and the Due filter. Counted against the page's clock, local days.
const MON = new Date(2026, 11, 28, 10, 0).getTime(); // Mon 28 Dec 2026, 10:00 local

test('days are counted in local calendar days, also across midnight', () => {
  assert.equal(daysUntil('2026-12-28', MON), 0);
  assert.equal(daysUntil('2026-12-29', MON), 1);
  assert.equal(daysUntil('2026-12-25', MON), -3);
  assert.equal(daysUntil('2027-01-04', MON), 7);
  assert.equal(daysUntil('2026-12-28', new Date(2026, 11, 28, 23, 59).getTime()), 0);
  assert.equal(daysUntil('2026-12-28', new Date(2026, 11, 29, 0, 1).getTime()), -1, 'overdue from the next morning');
  for (const bad of ['2026-13-01', '2026-12-00', 'x', '', null, undefined, 20261228, '2026-12-28T10:00']) assert.equal(daysUntil(bad, MON), null, String(bad));
});

test('the chip is worded like the From Jira rows: red overdue, amber today', () => {
  const c = (iso) => { const x = dueChip(iso, MON); return x && [x.text, x.cls]; };
  assert.deepEqual(c('2026-12-27'), ['overdue 1 day', 'over']);
  assert.deepEqual(c('2026-12-22'), ['overdue 6 days', 'over']);
  assert.deepEqual(c('2026-12-28'), ['due today', 'today']);
  assert.deepEqual(c('2026-12-29'), ['due tomorrow', '']);
  assert.deepEqual(c('2026-12-31'), ['due Thu', '']);
  assert.deepEqual(c('2027-01-04'), ['due Jan 4', '']);
  assert.deepEqual(c('2027-01-20'), ['due Jan 20', ''], 'next year but soon: no year');
  assert.deepEqual(c('2028-03-01'), ['due Mar 1, 2028', ''], 'far off in another year: with the year');
  assert.equal(dueChip('nope', MON), null);
  // The tooltip has the full date and how far it is.
  assert.match(dueChip('2026-12-22', MON).long, /22 Dec 2026 \(6 days ago\)$/);
  assert.match(dueChip('2026-12-28', MON).long, /\(today\)$/);
  assert.match(dueChip('2027-01-04', MON).long, /\(in 7 days\)$/);
});

test('filter buckets: overdue counts until the task is finished, whatever its phase', () => {
  const t = (date, finished = false) => ({ finished, due: date ? { date, key: 'ABC-1' } : null });
  assert.equal(dueBucket(t('2026-12-01'), MON), 'over');
  assert.equal(dueBucket(t('2026-12-28'), MON), 'today');
  assert.equal(dueBucket(t('2026-12-29'), MON), 'week');
  assert.equal(dueBucket(t('2027-01-04'), MON), 'week', '7 days ahead is still the next 7 days');
  assert.equal(dueBucket(t('2027-01-05'), MON), 'later');
  assert.equal(dueBucket(t(null), MON), 'none');
  assert.equal(dueBucket(t('garbage'), MON), 'none');
  assert.equal(dueBucket(t('2026-12-01', true), MON), null, 'a finished task is in no bucket');
  assert.equal(dueBucket(null, MON), null, 'a conversation with no task is in no bucket');
  assert.equal(matchesDue(null, '', MON), true);
  assert.equal(matchesDue(t('2026-12-01'), 'over', MON), true);
  assert.equal(matchesDue(t('2026-12-01'), 'today', MON), false);
  assert.equal(matchesDue(null, 'none', MON), false);
});

test('options count conversations, every bucket offered, an empty one too', () => {
  const tasks = {
    a: { finished: false, due: { date: '2026-12-20', key: 'ABC-1' } },
    b: { finished: false, due: { date: '2026-12-28', key: 'ABC-2' } },
    c: { finished: false, due: null },
    d: { finished: true, due: { date: '2026-12-01', key: 'ABC-4' } },
  };
  const sessions = [{ t: 'a' }, { t: 'a' }, { t: 'b' }, { t: 'c' }, { t: 'd' }, { t: null }];
  const opts = dueOptions(sessions, (s) => (s.t ? tasks[s.t] : null), MON);
  assert.deepEqual(opts, [
    { value: '', label: 'Any due date' },
    { value: 'over', label: 'Overdue (2)' },
    { value: 'today', label: 'Due today (1)' },
    { value: 'week', label: 'Next 7 days (0)' },
    { value: 'later', label: 'Later (0)' },
    { value: 'none', label: 'No due date (1)' },
  ]);
  assert.equal(dueLabel('over'), 'Overdue');
  assert.equal(dueLabel(''), '');
  assert.equal(dueLabel('x'), '');
  assert.deepEqual(DUE_BUCKETS.map((b) => b.value), ['over', 'today', 'week', 'later', 'none']);
});

test('the page has the Due filter in the bar and in Filters, and its icon', () => {
  const html = fs.readFileSync(new URL('../../ui/public/index.html', import.meta.url), 'utf8');
  for (const id of ['due-dd', 'due-dd-pop', 'i-calendar-clock']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('data-pin="due"'));
  const app = fs.readFileSync(new URL('../../ui/public/app.js', import.meta.url), 'utf8');
  assert.match(app, /const FILTER_KEYS = \[[^\]]*'due'/);
});
