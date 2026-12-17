import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextStep, inMaster } from '../src/nextStep.js';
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
  ['ready, master PR out of draft and asked for review -> nothing', t({ status: 'Ready for Prod', prs: [pr({ asks: [{ at: Date.now(), to: '' }] })] }), null, null],
  ['ready, master PR out of draft, nobody asked -> ask for review', t({ status: 'Ready for Prod', prs: [pr({})] }), 'askReview', '/pr-post ELS-1'],
  ['ready, master PR approved -> nothing', t({ status: 'Ready for Prod', prs: [pr({ reviewDecision: 'APPROVED' })] }), null, null],
  ['finished + worktree on disk -> clean', t({ status: 'Done', finished: true, worktrees: ['D:/w/ELS-1'] }), 'cleanWorktree', '/clean-worktree'],
  ['finished, no worktree -> nothing', t({ status: 'Done', finished: true, prs: [pr({ state: 'MERGED', unresolved: 3 })] }), null, null],
  ['finished, but its open PR has comments to answer -> feedback', t({ status: 'Done', finished: true, worktrees: ['D:/w/ELS-1'], prs: [pr({ unresolved: 3 })] }), 'feedback', '/pr-feedback ELS-1'],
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

// ---- review requests (asks), summaries / comments to answer, dismissed approvals ----
const MON = new Date(2026, 11, 14, 10, 0).getTime(); // Mon 14 Dec, local time
const THU = new Date(2026, 11, 10, 10, 57).getTime();
const FRI = new Date(2026, 11, 11, 9, 0).getTime();
const opts = { now: MON, remindDays: 2, skipLabels: ['VOC'] };

test('working days: Thu -> Mon is 2, Fri -> Mon is 1, same day is 0', async () => {
  const { workingDaysBetween, dayLabel } = await import('../src/nextStep.js');
  assert.equal(workingDaysBetween(THU, MON), 2);
  assert.equal(workingDaysBetween(FRI, MON), 1);
  assert.equal(workingDaysBetween(MON, MON + 3600_000), 0);
  assert.equal(dayLabel(THU), 'Thu 10 Dec');
});

test('a review summary or a comment not answered -> feedback that names who and what', () => {
  const c = { kind: 'review', by: 'rev1', at: FRI, text: 'Verdict: needs-attention. One MEDIUM item needs action before merge.', url: 'u' };
  const s = nextStep(t({ status: 'Ready for Prod', prs: [pr({ number: 2163, toAnswer: [c] })] }), rules, opts);
  assert.equal(s.id, 'feedback');
  assert.equal(s.command, '/pr-feedback ELS-1');
  assert.equal(text(s), 'rev1 reviewed oh-api #2163 on Fri 11 Dec (“Verdict: needs-attention. One MEDIUM item needs action befo…”). Not answered yet.');
  const two = nextStep(t({ prs: [pr({ number: 7, unresolved: 1, toAnswer: [{ ...c, kind: 'comment', by: 'rev2' }] })] }), rules, opts);
  assert.equal(text(two), '2 review comments on oh-api #7 are not answered yet (rev2).');
});

test('asked, no review for 2 working days -> ask again (remind); a review since, or too soon -> nothing', () => {
  const asks = [{ at: new Date(2026, 11, 9, 9).getTime(), to: 'room' }, { at: THU, to: 'thread' }];
  const s = nextStep(t({ status: 'Ready for Prod', prs: [pr({ number: 2147, asks })] }), rules, opts);
  assert.equal(s.id, 'askAgain');
  assert.equal(s.kind, 'remind');
  assert.equal(s.command, '/pr-post ELS-1');
  assert.equal(text(s), 'Asked for a review of oh-api #2147 2 times, the last on Thu 10 Dec (2 working days ago). No review yet. Ask again.');
  assert.equal(nextStep(t({ status: 'Ready for Prod', prs: [pr({ asks, lastOtherAt: FRI })] }), rules, opts), null, 'someone reviewed since');
  assert.equal(nextStep(t({ status: 'Ready for Prod', prs: [pr({ asks: [{ at: FRI, to: '' }] })] }), rules, opts), null, 'only 1 working day');
  assert.equal(nextStep(t({ status: 'Ready for Prod', prs: [pr({ asks })] }), rules, { ...opts, remindDays: 0 }), null, 'reminders off');
  assert.equal(nextStep(t({ status: 'Ready for Prod', prs: [pr({ asks, isDraft: true })] }), rules, opts).id, 'prPost', 'a draft is posted first');
});

test('a push dismissed the approval -> ask for a review again, unless asked after it', () => {
  const p = pr({ number: 2052, reviewDecision: 'REVIEW_REQUIRED', dismissed: { by: ['a1', 'a2'], at: MON - 3600_000 }, asks: [{ at: THU, to: '' }] });
  const s = nextStep(t({ status: 'Ready for Prod', prs: [p] }), rules, opts);
  assert.equal(s.id, 'reapprove');
  assert.equal(s.command, '/pr-post ELS-1');
  assert.equal(text(s), 'A push on Mon 14 Dec dismissed the approval of a1, a2 on oh-api #2052. Ask for a review again.');
  assert.equal(nextStep(t({ status: 'Ready for Prod', prs: [{ ...p, asks: [{ at: MON, to: '' }] }] }), rules, opts), null);
});

test('PRs with a skipped label (e.g. VOC) get no review request steps, but comments still count', () => {
  assert.equal(nextStep(t({ status: 'Ready for Prod', prs: [pr({ labels: ['voc'] })] }), rules, opts), null);
  const c = { kind: 'comment', by: 'x', at: FRI, text: 'why?', url: 'u' };
  assert.equal(nextStep(t({ prs: [pr({ labels: ['VOC'], toAnswer: [c] })] }), rules, opts).id, 'feedback');
});

test('inMaster: the PRs to master of the conversation\'s repo, else of the whole task, all merged', () => {
  const pr = (repo, number, state, base = 'main', closedAt = null) => ({ repo: `o/${repo}`, number, state, base, closedAt, url: `u${number}` });
  const api = pr('api', 10, 'MERGED', 'main', 200);
  const web = pr('web', 11, 'OPEN');
  const dev = pr('api', 9, 'MERGED', 'develop', 100);
  // The api conversation: its repo's PR is merged; the web one is still open.
  assert.deepEqual(inMaster([api, web, dev], 'main', 'D:\\Code\\api'), { repo: 'o/api', number: 10, url: 'u10', at: 200, count: 1 });
  assert.equal(inMaster([api, web, dev], 'main', 'D:\\Code\\web'), null, 'its repo\'s PR is open');
  // A worktree inside the checkout, or next to it.
  assert.equal(inMaster([api, web], 'main', 'D:\\Code\\api\\.claude\\worktree\\ABC-1-x').number, 10);
  assert.equal(inMaster([api, web], 'main', '/home/me/api-ABC-1').number, 10);
  assert.equal(inMaster([api, web], 'main', 'D:\\Code\\apiserver'), null, 'not the api repo: the whole task, one PR still open');
  // A folder of no PR's repo, or no folder: the whole task.
  assert.equal(inMaster([api, web], 'main', 'D:\\Code\\docs'), null);
  const web2 = pr('web', 12, 'MERGED', 'main', 300);
  assert.deepEqual(inMaster([api, web2], 'main', 'D:\\Code\\docs'), { repo: 'o/web', number: 12, url: 'u12', at: 300, count: 2 }, 'the newest of them');
  assert.equal(inMaster([api, web2], 'main', null).count, 2);
  // Only PRs to master count; one closed without merging is left out.
  assert.equal(inMaster([dev], 'main', 'D:\\Code\\api'), null, 'merged into develop only');
  assert.equal(inMaster([api, pr('api', 13, 'CLOSED')], 'main', 'D:\\Code\\api').number, 10);
  assert.equal(inMaster([pr('api', 13, 'CLOSED')], 'main', null), null);
  assert.equal(inMaster([], 'main', null), null);
  assert.equal(inMaster([api], '', null), null, 'no master branch set');
});
