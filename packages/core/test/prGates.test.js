import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSettings } from '../src/settings.js';
import { postGates, askGates, headingsOf } from '../src/prGates.js';

const settings = normalizeSettings({
  projectKeys: ['ABC'], githubRepos: ['o/app'], skipPrLabels: ['data-fix'],
  rules: { masterBranch: 'main', ready: ['Ready for Prod'] },
  batch: { sections: ['Test evidence'] },
});
const pr = (o) => ({ repo: 'o/app', number: 5, base: 'main', state: 'OPEN', labels: [], asks: [], approvedBy: ['lena'], toAnswer: [], unresolved: 0, ...o });
const task = (o) => ({ key: 'ABC-1', issue: { status: 'Ready for Prod', summary: 'Login' }, prs: [pr()], ...o });
const fact = (o) => new Map([['o/app#5', { isDraft: false, mergeable: 'MERGEABLE', ci: 'SUCCESS', behind: 0, headings: ['Test evidence (STG)'], ...o }]]);
const bad = (g) => g.gates.filter((x) => x.cls === 'bad').map((x) => x.text);

test('a ready PR is ticked; draft and behind are things the command does', () => {
  const a = postGates(task(), fact(), settings);
  assert.deepEqual([a.ok, a.tick, a.behind, bad(a)], [true, true, 0, []]);
  const b = postGates(task(), fact({ isDraft: true, behind: 7 }), settings);
  assert.deepEqual([b.ok, b.tick, b.behind], [true, true, 1]);
  assert.deepEqual(b.gates.filter((x) => x.cls === 'do').map((x) => x.text), ['app #5 draft → ready', '7 behind main → rebase']);
});

test('a conflict, failed CI, a missing heading, commits not on staging: offered, not ticked', () => {
  for (const f of [{ mergeable: 'CONFLICTING' }, { ci: 'FAILURE' }, { headings: [] }]) {
    const g = postGates(task(), fact(f), settings);
    assert.deepEqual([g.ok, g.tick, bad(g).length], [true, false, 1]);
  }
  const g = postGates(task({ deploy: { cells: [{ env: 'STG', state: 'behind', commits: { have: 1, total: 3 }, repos: [] }] } }), fact(), settings);
  assert.deepEqual([g.tick, bad(g)], [false, ['STG 1/3 commits']]);
  const unread = task({ deploy: { cells: [{ env: 'STG', state: 'on', commits: null, repos: [] }] } });
  assert.deepEqual([postGates(unread, fact(), settings, { pending: true }).tick, postGates(unread, fact(), settings).tick], [false, true]);
  assert.equal(postGates(task(), new Map(), settings).tick, false); // GitHub gave no answer
});

test('not ready in Jira or no PR: cannot be ticked; a data fix has no test round', () => {
  const t = task({ issue: { status: 'In Review', summary: '' } });
  assert.equal(postGates(t, fact(), settings).ok, false);
  assert.equal(postGates({ ...t, prs: [pr({ labels: ['data-fix'] })] }, fact(), settings).ok, true);
  assert.equal(postGates(task({ prs: [] }), fact(), settings).ok, false);
  assert.equal(postGates(task({ prs: [pr({ via: 'other' })] }), fact(), settings).ok, false);
});

test('posted already: left unticked, can be ticked again', () => {
  const g = postGates(task({ prs: [pr({ asks: [{ at: 5 }] })] }), fact(), settings);
  assert.deepEqual([g.ok, g.tick, g.note], [true, false, 'posted · tick to post again']);
});

test('asking QA: only what is on the environment is ticked', () => {
  const on = (state) => askGates(task({ deploy: { cells: [{ env: 'STG', state, at: 1, commits: { have: 2, total: 2 }, repos: [] }] } }), 'STG');
  assert.deepEqual([on('on').tick, on('run').tick, on('run').ok, on('none').ok], [true, false, true, false]);
  assert.equal(askGates(task(), 'STG').ok, false);
  const passed = askGates(task({ deploy: { cells: [{ env: 'STG', state: 'on', at: 1, repos: [] }] } }), 'STG', ['Ready for Prod']);
  assert.deepEqual([passed.ok, passed.tick, passed.note], [true, false, 'QA passed it already']);
});

test('headings of a description', () => {
  assert.deepEqual(headingsOf('## Test evidence\nx\n### **Deploy** ##\n# A'), ['Test evidence', 'Deploy', 'A']);
});
