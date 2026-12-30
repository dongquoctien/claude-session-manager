import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';
import { createChatService } from '../src/chatService.js';
import { normalizeSettings } from '@csm/core';

// The team chat is a fake: nothing leaves the machine, no token is read.
const T = 'test-token-chat';
const ID = 'c0000000-0000-4000-8000-000000000001';
const hex = (c) => c.repeat(64);
const NOW = Date.now();
const root = { seq: hex('a'), mine: false, createdAt: NOW - 7200_000, text: '@all deploy 31/12: your PRs here', replies: 1 };
let room = [root];
let replies = [{ seq: hex('b'), mine: true, createdAt: NOW - 3600_000, text: 'ABC-1 https://github.com/o/api/pull/1' },
  { seq: hex('c'), mine: false, createdAt: NOW - 3500_000, text: 'https://github.com/o/api/pull/2 private words' }];
let down = false;
const calls = [];
const get = async (c, command, payload) => {
  calls.push([c.site, command, payload.room || payload.message]);
  if (down) throw new Error('The chat did not answer');
  if (command === 'read') {
    if (payload.room !== 'dev') throw Object.assign(new Error('Not found in the chat'), { code: 404 });
    return { messages: room };
  }
  return { root, replies };
};
let cfg;
let base;
let server;
const api = async (p, body) => {
  const r = await fetch(`${base}${p}`, { headers: { 'x-csm-token': T, 'content-type': 'application/json' }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  return { status: r.status, body: await r.json() };
};
const pr = (n, o = {}) => ({ repo: 'o/api', number: n, title: `ABC-${n} x`, url: `https://github.com/o/api/pull/${n}`, base: 'main', head: `ABC-${n}-x`, isDraft: false, state: 'OPEN', reviewDecision: null, unresolved: 0, labels: [], key: `ABC-${n}`, ...o });

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-chat-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    jiraSite: 'https://example.atlassian.net', jiraEmail: 'me@example.com', projectKeys: ['ABC'], githubRepos: ['o/api'], skipPrLabels: ['data'],
    rules: { masterBranch: 'main', ready: ['Ready'], commands: { prPost: '/post {key}' } }, chat: { site: 'https://chat.example.com', rooms: ['dev'] },
  }));
  const dir = path.join(cfg, 'projects', 'D--api');
  fs.mkdirSync(dir, { recursive: true });
  const line = (o) => `${JSON.stringify(o)}\n`;
  fs.writeFileSync(path.join(dir, `${ID}.jsonl`), line({ type: 'user', message: { content: 'go' }, cwd: cfg, gitBranch: 'ABC-1-x' })
    + line({ type: 'assistant', timestamp: new Date(NOW - 3602_000).toISOString(), message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'tc send "dev" -f ABC-1.txt --thread x' } }] } })
    + line({ type: 'user', timestamp: new Date(NOW - 3599_000).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }));
  const issue = (k) => [k, { key: k, summary: k, status: 'Ready', type: 'Bug', subtask: false, parent: null, links: [] }];
  server = createServer({
    token: T, cacheMs: 0, installSchemes: false, wtSettingsFiles: [], live: () => new Map(),
    chatDeps: { get, loadToken: () => 'tcpat_test' },
    taskDeps: {
      loadJiraToken: async () => ({ email: 'me@example.com', token: 'x' }), fetchIssues: async (c, ks) => new Map(ks.map(issue)),
      fetchMyPrs: async () => ({ ok: true, prs: [pr(1), pr(2), pr(3, { labels: ['data'] })] }), ghStatus: async () => ({ ok: true }),
    },
    activityDeps: { probe: async () => ({ ok: false }), probeActivity: async () => ({ ok: false }) },
    commentDeps: { fetchComments: async () => [], fetchMyself: async () => ({ accountId: 'me' }), claudeAvailable: () => false },
  }).server;
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); server.closeAllConnections(); fs.rmSync(cfg, { recursive: true, force: true }); });

test('a posted PR: thread, link, and the conversation that sent it; another person\'s post does not count', async () => {
  await api('/api/tasks?force=1'); // the ticket of a PR without a conversation is only known after the PRs
  const { body } = await api('/api/tasks?force=1');
  assert.equal(body.chat.ok, true);
  const a = body.tasks['ABC-1'];
  assert.deepEqual(a.post, { state: 'posted', n: 1, of: 1, threads: [root.seq] });
  assert.equal(a.prs[0].asks[0].post.url, `https://chat.example.com/page/main#m${root.seq}`);
  assert.equal(a.prs[0].asks[0].post.session.id, ID);
  const b = body.tasks['ABC-2'];
  assert.equal(b.post.state, 'none');
  assert.equal(b.next.id, 'askReview');
  assert.equal(b.next.chat, 'dev');
  assert.equal(body.tasks['ABC-3'], undefined, 'a data PR is left alone');
  const kept = fs.readFileSync(path.join(cfg, 'csm-chat-posts.json'), 'utf8');
  assert.ok(!kept.includes('private words') && !kept.includes('tcpat_'), 'no text of others, no token');
  assert.ok(!JSON.stringify(body).includes('tcpat_'));
});

test('the chat does not answer: the last posts stay, "not posted" is not claimed', async () => {
  down = true;
  const { body } = await api('/api/tasks?force=1');
  down = false;
  assert.equal(body.chat.ok, false);
  assert.equal(body.tasks['ABC-1'].post.state, 'posted');
  assert.equal(body.tasks['ABC-2'].next.chat, undefined);
});

test('a post taken back is no longer there', async () => {
  const was = replies;
  replies = [];
  const { body } = await api('/api/tasks?force=1');
  replies = was;
  assert.equal(body.tasks['ABC-1'].post.state, 'none');
});

test('Test reads the rooms typed at the saved address only', async () => {
  calls.length = 0;
  const { body } = await api('/api/chat/test', { site: 'https://evil.example', rooms: ['dev', 'nope'] });
  assert.deepEqual(body.rooms.map((r) => [r.room, r.ok]), [['dev', true], ['nope', false]]);
  assert.ok(calls.length && calls.every((c) => c[0] === 'https://chat.example.com'));
  assert.equal((await api('/api/chat/test', { rooms: [] })).status, 400);
  assert.equal((await api('/api/settings')).body.chatToken, true);
});

test('off until an address and a room are set; a post typed by hand has no conversation', async () => {
  const svc = createChatService({ get, loadToken: () => 'tcpat_test' });
  assert.equal(svc.maybeRead(normalizeSettings({}), []), null);
  const s = normalizeSettings({ chat: { site: 'https://other.example.com', rooms: ['dev'] } });
  assert.equal(svc.postsByPr(s).size, 0, 'posts of another address are not used');
  await svc.maybeRead(s, [], { force: true });
  assert.equal(svc.postsByPr(s).get('o/api#1')[0].session, null);
});
