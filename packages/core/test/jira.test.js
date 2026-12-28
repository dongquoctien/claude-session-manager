import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchIssues, fetchUpdated, testJira, fetchFilter, searchFilter, fetchPersonFields, fetchTicketFacts } from '../src/jira.js';

const cred = { site: 'https://x.atlassian.net', email: 'me@example.com', token: 'tok' };
const issue = (key, extra = {}) => ({ key, fields: {
  summary: `Summary ${key}`, status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
  issuetype: { name: 'Story', subtask: false }, issuelinks: [], ...extra,
} });

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const { status = 200, body = {} } = handler(new URL(url), init) || {};
    return { status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

test('batches keys through search/jql with GET + Basic auth, no redirects', async () => {
  const f = fakeFetch((u) => ({ body: { issues: u.searchParams.get('jql').match(/[A-Z]+-\d+/g).map((k) => issue(k)) } }));
  const keys = Array.from({ length: 60 }, (_, i) => `ELS-${i + 1}`);
  const out = await fetchIssues(cred, keys, { fetch: f });
  assert.equal(out.size, 60);
  assert.equal(f.calls.length, 2);
  for (const c of f.calls) {
    assert.equal(c.init.method, 'GET');
    assert.equal(c.init.redirect, 'manual');
    assert.equal(c.init.headers.Authorization, `Basic ${Buffer.from('me@example.com:tok').toString('base64')}`);
    assert.ok(c.url.startsWith('https://x.atlassian.net/rest/api/3/search/jql?'));
  }
  assert.equal(out.get('ELS-1').status, 'In Progress');
});

test('a batch rejected with 400 falls back to one GET per key; missing keys are left out', async () => {
  const f = fakeFetch((u) => {
    if (u.pathname.endsWith('/search/jql')) return { status: 400 };
    const key = u.pathname.split('/').pop();
    return key === 'ELS-2' ? { status: 404 } : { body: issue(key) };
  });
  const out = await fetchIssues(cred, ['ELS-1', 'ELS-2', 'ELS-3'], { fetch: f });
  assert.deepEqual([...out.keys()], ['ELS-1', 'ELS-3']);
  assert.ok(f.calls.every((c) => c.init.method === 'GET'));
});

test('sub-task parent and related links are kept', async () => {
  const f = fakeFetch(() => ({ body: { issues: [issue('ELS-5121', {
    issuetype: { name: 'Sub-task', subtask: true },
    parent: { key: 'ELS-5120', fields: { summary: 'Parent', status: { name: 'Ready for Prod' }, issuetype: { name: 'Story' } } },
    issuelinks: [{ type: { name: 'Relates' }, outwardIssue: { key: 'BTBS-1702' } }],
  })] } }));
  const it = (await fetchIssues(cred, ['ELS-5121'], { fetch: f })).get('ELS-5121');
  assert.equal(it.subtask, true);
  assert.equal(it.parent.key, 'ELS-5120');
  assert.equal(it.parent.status, 'Ready for Prod');
  assert.deepEqual(it.links, [{ key: 'BTBS-1702', type: 'Relates' }]);
});

test('auth errors and redirects surface as errors; malformed keys are never sent', async () => {
  await assert.rejects(fetchIssues(cred, ['ELS-1'], { fetch: fakeFetch(() => ({ status: 401 })) }), /refused/);
  await assert.rejects(fetchIssues(cred, ['ELS-1'], { fetch: fakeFetch(() => ({ status: 302 })) }), /redirected/);
  const f = fakeFetch(() => ({ body: { issues: [] } }));
  await fetchIssues(cred, ['ELS-1) OR project = X', 'bad'], { fetch: f });
  assert.equal(f.calls.length, 0);
});

test('testJira calls /myself and reports ok / error only', async () => {
  const f = fakeFetch(() => ({ body: { displayName: 'Me' } }));
  assert.deepEqual(await testJira(cred, { fetch: f }), { ok: true, name: 'Me' });
  assert.ok(f.calls[0].url.endsWith('/rest/api/3/myself'));
  const bad = await testJira(cred, { fetch: fakeFetch(() => ({ status: 403 })) });
  assert.equal(bad.ok, false);
});

test('searchFilter: filter = <id>, page after page with nextPageToken, GET only', async () => {
  const f = fakeFetch((u) => {
    assert.equal(u.searchParams.get('jql'), 'filter = 777');
    const token = u.searchParams.get('nextPageToken');
    if (!token) return { body: { issues: [issue('ABC-1', { duedate: '2030-01-02', priority: { name: 'High' } })], nextPageToken: 'p2', isLast: false } };
    return { body: { issues: [issue('ABC-2', { parent: { key: 'ABC-1', fields: { summary: 's', status: { name: 'To Do' }, issuetype: { name: 'Story' } } } }), { key: 'bad key' }], isLast: true } };
  });
  const out = await searchFilter(cred, '777', { fetch: f });
  assert.equal(f.calls.length, 2);
  for (const c of f.calls) assert.equal(c.init.method, 'GET');
  assert.deepEqual(out.map((x) => x.key), ['ABC-1', 'ABC-2']);
  assert.equal(out[0].due, '2030-01-02');
  assert.equal(out[0].priority, 'High');
  assert.equal(out[0].project, 'ABC');
  assert.equal(out[1].parent, 'ABC-1');
  await assert.rejects(searchFilter(cred, '1 OR 1=1', { fetch: f }), /not a filter number/);
});

test('fetchFilter: the saved filter\'s name', async () => {
  const f = fakeFetch((u) => (u.pathname === '/rest/api/3/filter/55' ? { body: { id: '55', name: 'My overdue' } } : { status: 404 }));
  assert.deepEqual(await fetchFilter(cred, '55', { fetch: f }), { id: '55', name: 'My overdue' });
  await assert.rejects(fetchFilter(cred, '56', { fetch: f }));
});

test('ticket facts: due date, priority, and the people of Reporter and the co-worker fields', async () => {
  const f = fakeFetch((u) => (u.pathname.endsWith('/field')
    ? { body: [{ id: 'customfield_10', name: 'Coworkers' }, { id: 'customfield_11', name: 'QA' }, { id: 'customfield_12', name: 'Story points' }, { id: 'assignee', name: 'Tester' }] }
    : { body: { issues: [{ key: 'ABC-1', fields: { duedate: '2026-12-17', priority: { name: 'High' }, reporter: { displayName: 'Pat Doe' }, customfield_10: [{ displayName: 'Kim Lee' }], customfield_11: { value: 'Holly' } } }, { key: 'ABC-2', fields: {} }] } }));
  const ids = await fetchPersonFields(cred, { fetch: f });
  assert.deepEqual(ids, ['customfield_10', 'customfield_11']);
  const out = await fetchTicketFacts(cred, ['ABC-1', 'ABC-2'], [...ids, 'x&jql=1'], { fetch: f });
  assert.deepEqual(out.get('ABC-1'), { due: '2026-12-17', priority: 'High', people: ['Pat Doe', 'Kim Lee', 'Holly'] });
  assert.deepEqual(out.get('ABC-2'), { due: null, priority: null, people: [] });
  assert.equal(new URL(f.calls[1].url).searchParams.get('fields'), 'duedate,priority,reporter,customfield_10,customfield_11');
  assert.ok(f.calls.every((c) => c.init.method === 'GET'));
});

test('fetchUpdated: only the updated field, one search per 50 keys', async () => {
  const f = fakeFetch((u) => ({ body: { issues: u.searchParams.get('jql').match(/[A-Z]+-\d+/g).map((k) => ({ key: k, fields: { updated: `2026-12-27T10:00:00.000+0700 ${k}` } })) } }));
  const keys = Array.from({ length: 51 }, (_, i) => `ABC-${i + 1}`);
  const out = await fetchUpdated(cred, keys, { fetch: f });
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every((c) => c.init.method === 'GET' && new URL(c.url).searchParams.get('fields') === 'updated'));
  assert.equal(out.size, 51);
  assert.equal(out.get('ABC-7'), '2026-12-27T10:00:00.000+0700 ABC-7');
});

test('a task\'s due date is asked for and kept only as a YYYY-MM-DD date', async () => {
  const f = fakeFetch(() => ({ body: { issues: [
    issue('ELS-1', { duedate: '2026-12-22' }),
    issue('ELS-2', { duedate: '2026-12-22T10:00:00.000+0700' }),
    issue('ELS-3', { duedate: null }),
    issue('ELS-4'),
  ] } }));
  const out = await fetchIssues(cred, ['ELS-1', 'ELS-2', 'ELS-3', 'ELS-4'], { fetch: f });
  assert.ok(new URL(f.calls[0].url).searchParams.get('fields').split(',').includes('duedate'));
  assert.equal(out.get('ELS-1').due, '2026-12-22');
  assert.equal(out.get('ELS-2').due, null);
  assert.equal(out.get('ELS-3').due, null);
  assert.equal(out.get('ELS-4').due, null);
});
