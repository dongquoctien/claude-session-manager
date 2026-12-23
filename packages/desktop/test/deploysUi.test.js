import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cellText, cellReport, reportText, shortNames, cellPhrase, when } from '../../ui/public/deploys.js';

// The deploy line's words and the report text (ui/public/deploys.js), pure.
const NOW = new Date(2026, 11, 23, 11, 0).getTime();
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();
const repo = (o) => ({ repo: 'o/api', state: 'on', at: null, latest: [], older: [], builds: [], via: null, lost: null, ...o });
const cell = (o) => ({ env: 'DEV', branch: 'develop', release: false, state: 'on', at: null, of: 1, n: 1, repos: [repo({})], ...o });

test('when: today the time, yesterday, else the day', () => {
  assert.equal(when(at(23, 9, 52), NOW), '09:52');
  assert.equal(when(at(22, 17, 20), NOW), 'yesterday 17:20');
  assert.equal(when(at(15, 14, 48), NOW), '15 Dec 14:48');
});

test('cellText: what the line says per state', () => {
  assert.equal(cellText(cell({ at: at(23, 10, 48) }), 'main', NOW), '10:48');
  assert.equal(cellText(cell({ at: at(21, 16, 5) }), 'main', NOW), '21 Dec');
  assert.equal(cellText(cell({ at: at(23, 10, 48), of: 2, n: 1 }), 'main', NOW), '10:48 · 1 of 2 repos');
  assert.equal(cellText(cell({ at: at(23, 10, 48), repos: [repo({ via: 'ABC-5-base' })] }), 'main', NOW), '10:48 · via ABC-5-base');
  assert.equal(cellText(cell({ state: 'wait' }), 'main', NOW), 'merged, not deployed');
  assert.equal(cellText(cell({ state: 'wait', release: true, env: 'PROD' }), 'main', NOW), 'in main, next release');
  assert.equal(cellText(cell({ state: 'fail', of: 2, repos: [repo({}), repo({ repo: 'o/other-api', state: 'fail' })] }), 'main', NOW), 'other-api failed');
  assert.equal(cellText(cell({ state: 'gone', repos: [repo({ state: 'gone', lost: { at: at(15, 14, 48) } })] }), 'main', NOW), 'removed 15 Dec');
  assert.equal(cellText(cell({ state: 'master' }), 'main', NOW), 'via main');
  assert.equal(cellText(cell({ state: 'none', release: true }), 'main', NOW), 'not yet');
  assert.equal(cellText(cell({ state: 'none' }), 'main', NOW), 'no');
});

test('cellPhrase names the repos a state is about', () => {
  const c = cell({ env: 'STG', state: 'fail', of: 2, repos: [repo({}), repo({ repo: 'o/other-api', state: 'fail' })] });
  assert.equal(cellPhrase(c, 'main'), 'Not deployed in other-api: deploys failing');
  assert.equal(cellPhrase(cell({ of: 2, n: 1, repos: [repo({}), repo({ state: 'none' })] }), 'main'), 'Deployed in 1 of 2 repos');
});

test('report: one line per ticket, aligned keys', () => {
  const a = [cell({ at: at(23, 10, 48) }), cell({ env: 'STG', branch: 'staging', state: 'fail', of: 2, repos: [repo({}), repo({ repo: 'o/other-api', state: 'fail' })] }), cell({ env: 'PROD', release: true, state: 'none' })];
  const b = [cell({ state: 'gone', repos: [repo({ state: 'gone', lost: { at: at(15, 14, 48) } })] }), cell({ env: 'STG', at: at(23, 9, 52) }), cell({ env: 'PROD', release: true, state: 'wait' })];
  assert.equal(cellReport(a[1], 'main', NOW), 'STG ✗ other-api not deployed (deploys failing)');
  assert.equal(reportText([{ key: 'ABC-97', cells: a }, { key: 'ABC-5103', cells: b }, { key: 'ABC-1', cells: null }], 'main', NOW), [
    'ABC-97    DEV ✓ 10:48 · STG ✗ other-api not deployed (deploys failing) · PROD –',
    'ABC-5103  DEV ✗ removed by a reset 15 Dec · STG ✓ 09:52 · PROD in main, not released',
    'ABC-1     no deploy info',
  ].join('\n'));
});

test('shortNames drops the words every workflow name shares', () => {
  assert.deepEqual(shortNames(['deploy-dev jobs', 'deploy-dev site']), ['jobs', 'site']);
  assert.deepEqual(shortNames(['release app v2.0.0', 'release web v2.0.0']), ['app v2.0.0', 'web v2.0.0']);
  assert.deepEqual(shortNames(['dev pipeline']), ['dev pipeline']);
  assert.deepEqual(shortNames(['X', 'X']), ['X', 'X']);
});

test('a reset notification says which ticket, which branch, who', async () => {
  const { ghToastText, ghToastXml } = await import('../src/ghToast.js');
  const t = ghToastText({ kind: 'reset', key: 'ABC-5', title: 'Send invoices', repo: 'o/api', base: 'develop', env: 'DEV', by: 'lead', url: 'https://github.com/o/api/activity?ref=refs%2Fheads%2Fdevelop', number: 0 });
  assert.equal(t.title, 'develop was reset: ABC-5 was taken out');
  assert.equal(t.body, 'lead reset develop (DEV). ABC-5 Send invoices');
  assert.equal(t.sub, 'api');
  assert.deepEqual(t.button, { label: 'Branch activity', url: 'https://github.com/o/api/activity?ref=refs%2Fheads%2Fdevelop' });
  assert.match(ghToastXml(t), /arguments="https:\/\/github\.com\/o\/api\/activity\?ref=refs%2Fheads%2Fdevelop"/);
  assert.equal(ghToastText({ kind: 'reset', key: 'ABC-5', repo: 'o/api', base: 'develop', url: 'https://evil.example/' }).button, null);
});
