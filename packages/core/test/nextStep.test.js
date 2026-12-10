import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextStep } from '../src/nextStep.js';
import { normalizeSettings } from '../src/settings.js';

const rules = normalizeSettings({ rules: {
  developBranch: 'develop', masterBranch: 'master',
  inProgress: ['In Progress'], merged: ['Merged'], inReview: ['In Review'], ready: ['Ready for Prod'],
  commands: { openPrDevelop: '/open-pr', openPrMaster: '/open-pr', prPost: '/pr-post {key}', feedback: '/pr-feedback {key}', cleanWorktree: '/clean-worktree' },
} }).rules;

const pr = (o) => ({ repo: 'o/oh-api', number: 1, base: 'master', head: 'ELS-1-x', isDraft: false, state: 'OPEN', reviewDecision: null, unresolved: 0, url: '', ...o });
const t = (o) => ({ key: 'ELS-1', status: null, prs: [], finished: false, worktrees: [], hasBranch: false, ...o });
const text = (s) => s.text.map((x) => x.t).join('');

const CASES = [
  ['unresolved threads -> feedback', t({ status: 'In Progress', prs: [pr({ base: 'develop', unresolved: 2 })] }), 'feedback', '/pr-feedback ELS-1'],
  ['changes requested -> feedback', t({ status: 'Ready for Prod', prs: [pr({ isDraft: true, reviewDecision: 'CHANGES_REQUESTED' })] }), 'feedback', '/pr-feedback ELS-1'],
  ['ready + draft to master -> pr post', t({ status: 'Ready for Prod', prs: [pr({ isDraft: true }), pr({ number: 2, isDraft: true })] }), 'prPost', '/pr-post ELS-1'],
  ['in review + draft -> keep it (info)', t({ status: 'In Review', prs: [pr({ isDraft: true })] }), 'qaTesting', null],
  ['merged, no PR to master -> open it', t({ status: 'Merged', prs: [pr({ base: 'develop', state: 'MERGED' })] }), 'openPrMaster', '/open-pr'],
  ['merged with a closed master PR -> open again', t({ status: 'Merged', prs: [pr({ state: 'CLOSED' })] }), 'openPrMaster', '/open-pr'],
  ['in progress, task branch, no PR -> open to develop', t({ status: 'In Progress', hasBranch: true }), 'openPrDevelop', '/open-pr'],
  ['in progress, no branch -> nothing', t({ status: 'In Progress' }), null, null],
  ['in progress, PR to develop open -> nothing', t({ status: 'In Progress', hasBranch: true, prs: [pr({ base: 'develop' })] }), null, null],
  ['ready, master PR not a draft -> nothing', t({ status: 'Ready for Prod', prs: [pr({})] }), null, null],
  ['finished + worktree on disk -> clean', t({ status: 'Done', finished: true, worktrees: ['D:/w/ELS-1'] }), 'cleanWorktree', '/clean-worktree'],
  ['finished, no worktree -> nothing', t({ status: 'Done', finished: true, prs: [pr({ unresolved: 3 })] }), null, null],
  ['no Jira status: only PR rules', t({ prs: [pr({ isDraft: true })] }), null, null],
];

for (const [name, input, id, command] of CASES) {
  test(name, () => {
    const s = nextStep(input, rules);
    if (id === null) return assert.equal(s, null);
    assert.equal(s.id, id);
    assert.equal(s.command, command);
  });
}

test('text names the PR and the count; no command configured -> text only', () => {
  const s = nextStep(t({ status: 'Ready for Prod', prs: [pr({ isDraft: true }), pr({ number: 2, isDraft: true })] }), rules);
  assert.equal(text(s), 'Ready for Prod, but 2 PRs to master are still drafts. Take them out of draft and ask for review.');
  const f = nextStep(t({ prs: [pr({ base: 'develop', unresolved: 1, number: 1866 })] }), rules);
  assert.equal(text(f), '1 review comment on oh-api #1866 is not answered yet.');
  const bare = normalizeSettings({ rules: { ready: ['Ready for Prod'], masterBranch: 'master' } }).rules;
  assert.equal(nextStep(t({ status: 'Ready for Prod', prs: [pr({ isDraft: true })] }), bare).command, null);
});

test('statuses compare case-insensitively (Jira may return caps)', () => {
  assert.equal(nextStep(t({ status: 'READY FOR PROD', prs: [pr({ isDraft: true })] }), rules).id, 'prPost');
});
