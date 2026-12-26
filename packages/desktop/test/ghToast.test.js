import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GH_KINDS, ghToastText, ghToastXml, ghBreakdown, isJiraUrl } from '../src/ghToast.js';
import { ACTIVITY_KINDS } from '@csm/core';

const base = {
  repo: 'acme/api', number: 12, title: 'ABC-1 Keep the payment status', prUrl: 'https://github.com/acme/api/pull/12',
  base: 'master', key: 'ABC-1', by: 'lena', url: 'https://github.com/acme/api/pull/12#pullrequestreview-1', text: '', count: 1, mine: true,
};

test('the menu lists every kind the agent knows', () => {
  assert.deepEqual(GH_KINDS.map(([k]) => k), ACTIVITY_KINDS);
});

test('a review to answer: who, which PR, its summary, the key and "needs your answer"', () => {
  const t = ghToastText({ ...base, kind: 'comment', sub: 'review', count: 3, blocking: true, text: 'Verdict:   needs attention.\nThe guard runs late.' });
  assert.equal(t.title, 'lena reviewed api #12 (3)');
  assert.equal(t.body, 'Verdict: needs attention. The guard runs late.');
  assert.equal(t.sub, 'ABC-1 · needs your answer');
  assert.deepEqual(t.button, { label: 'Open on GitHub', url: base.url });
});

test('approval, merge, resolve, reply, reviewed merge', () => {
  assert.equal(ghToastText({ ...base, kind: 'approve' }).title, 'lena approved api #12');
  assert.equal(ghToastText({ ...base, kind: 'approve', sub: 'dismissed' }).title, "lena's approval of api #12 was dismissed");
  const m = ghToastText({ ...base, kind: 'merge', by: 'lead' });
  assert.equal(m.title, 'api #12 merged into master');
  assert.equal(m.body, 'ABC-1 Keep the payment status');
  assert.equal(m.sub, 'by lead');
  assert.equal(m.button.url, base.prUrl);
  const r = ghToastText({ ...base, kind: 'resolve', mine: false, by: 'kim', count: 2, text: '[HIGH] Close the stream', changesUrl: 'https://github.com/acme/api/pull/12/files/a..b' });
  assert.equal(r.title, 'kim resolved 2 of your comments');
  assert.match(r.body, /^api #12 · ABC-1 Keep the payment status · \[HIGH\] Close the stream$/);
  assert.deepEqual(r.button, { label: 'Changes since your review', url: 'https://github.com/acme/api/pull/12/files/a..b' });
  assert.equal(ghToastText({ ...base, kind: 'resolve', count: 1 }).title, 'lena resolved a thread on api #12');
  const p = ghToastText({ ...base, kind: 'reply', mine: false, by: 'tom', text: 'Agreed.' });
  assert.equal(p.title, 'tom replied to your comment');
  assert.equal(p.body, 'Agreed.');
  assert.equal(ghToastText({ ...base, kind: 'reviewedMerge', mine: false }).title, 'api #12 you reviewed was merged into master');
});

test('long text is cut, and a link that is not GitHub gives no button', () => {
  const t = ghToastText({ ...base, kind: 'comment', sub: 'conv', text: 'x'.repeat(500), url: 'javascript:alert(1)', prUrl: 'http://github.com/a' });
  assert.equal(t.body.length, 180);
  assert.ok(t.body.endsWith('…'));
  assert.equal(t.button, null);
});

test('the toast XML escapes everything other people wrote', () => {
  const t = ghToastText({ ...base, kind: 'comment', sub: 'conv', by: 'a"b', text: '</text><action content="x" arguments="file:///c:/"/> & \'q\'' });
  const xml = ghToastXml(t);
  assert.equal((xml.match(/<action /g) || []).length, 1);
  assert.equal((xml.match(/<text/g) || []).length, 3);
  assert.ok(xml.includes('&lt;/text&gt;&lt;action content=&quot;x&quot;'));
  assert.ok(xml.includes('&amp; &apos;q&apos;'));
  assert.ok(xml.includes('activationType="protocol" arguments="https://github.com/acme/api/pull/12#pullrequestreview-1"'));
  assert.ok(xml.includes('<audio silent="true"/>'));
  assert.ok(!ghToastXml({ title: 't', body: '', sub: '', button: null }).includes('<actions>'));
});

test('many at once: one line that counts them', () => {
  const list = [
    { ...base, kind: 'approve' }, { ...base, kind: 'approve' },
    { ...base, kind: 'comment', blocking: true }, { ...base, kind: 'comment' },
    { ...base, kind: 'merge' }, { ...base, kind: 'resolve', count: 3 },
  ];
  assert.equal(ghBreakdown(list), '1 review to answer, 1 comment, 2 approvals, 1 merged, 3 comments of yours resolved');
  assert.equal(ghBreakdown([{ ...base, kind: 'reply' }, { ...base, kind: 'comment', blocking: true }]), '1 review to answer, 1 reply');
});

test('Jira comments: QA failed / asked you; the button opens the ticket page only', () => {
  const j = { kind: 'qaFail', key: 'ABC-1', title: 'Mask e-mails', by: 'Kim', role: 'QA', text: 'Send Email fails', result: 'failed', env: 'stg',
    url: 'https://x.atlassian.net/browse/ABC-1?focusedCommentId=99', jira: true, mine: true, count: 1 };
  let t = ghToastText(j);
  assert.equal(t.title, 'QA failed · ABC-1');
  assert.equal(t.body, 'Kim: Send Email fails');
  assert.match(t.sub, /^STG/);
  assert.deepEqual(t.button, { label: 'Open in Jira', url: j.url });
  t = ghToastText({ ...j, kind: 'jiraAsk', role: 'Planner', by: 'Max', text: 'Cancelled rows?', due: Date.parse('2026-12-28T14:00:00') });
  assert.equal(t.title, 'Max (Planner) asked you · ABC-1');
  assert.match(t.sub, /^Reply by /);
  assert.equal(ghToastText({ ...j, url: 'https://x.atlassian.net/secure/Logout' }).button, null);
  assert.equal(ghToastText({ ...j, url: 'javascript:alert(1)' }).button, null);
  assert.equal(isJiraUrl('https://x.atlassian.net/browse/ABC-1'), true);
  assert.equal(isJiraUrl('http://x.atlassian.net/browse/ABC-1'), false);
  assert.equal(isJiraUrl('https://x.atlassian.net/browse/ABC-1?focusedCommentId=1&x=2'), false);
  assert.match(ghBreakdown([{ ...j }, { ...j, kind: 'jiraAsk' }, { ...j, kind: 'jiraAsk' }]), /1 QA failure.*2 questions for you|2 questions for you.*1 QA failure/);
});
