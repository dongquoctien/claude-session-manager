import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findChatToken, chatGet, threadName, postOf, mergeAsks, postState } from '../src/teamChat.js';
import { isChatSend, readChatSends, senderOf } from '../src/chatSends.js';
import { normalizeSettings } from '../src/settings.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'csm-chat-'));
const URL1 = 'https://github.com/o/api/pull/12';

test('the token file is found by how it starts, never another tool\'s', () => {
  const home = tmp();
  for (const [n, t] of [['other', 'ghp_abcdefgh'], ['chat', 'tcpat_abcdefgh12']]) {
    fs.mkdirSync(path.join(home, '.config', n), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', n, 'token'), t);
  }
  assert.equal(findChatToken({ env: {}, home }), path.join(home, '.config', 'chat', 'token'));
  assert.equal(findChatToken({ env: { TC_CLI_TOKEN_FILE: path.join(home, '.config', 'other', 'token') }, home }), null);
  assert.equal(findChatToken({ env: {}, home: path.join(home, 'none') }), null);
});

test('only reads, only https, no redirect followed, errors never carry the token', async () => {
  const c = { site: 'https://chat.example.com', token: 'tcpat_secret123' };
  await assert.rejects(chatGet(c, 'send', {}), /only reads/);
  await assert.rejects(chatGet({ ...c, site: 'http://chat.example.com' }, 'read', {}), /https/);
  let seen;
  const ok = async (url, o) => { seen = { url: String(url), o }; return { status: 200, json: async () => ({ code: 200, response: { messages: [] } }) }; };
  assert.deepEqual(await chatGet(c, 'read', { room: 'A' }, { fetch: ok }), { messages: [] });
  assert.equal(seen.url, 'https://chat.example.com/open-api/cli');
  assert.equal(seen.o.redirect, 'manual');
  for (const f of [async () => { throw new Error('tcpat_secret123'); }, async () => ({ status: 302 }), async () => ({ status: 200, json: async () => ({ code: 404 }) })]) {
    await assert.rejects(chatGet(c, 'read', {}, { fetch: f }), (e) => !e.message.includes('secret') && e.message.length > 5);
  }
});

test('a thread\'s name and its short one', () => {
  const at = new Date(2026, 11, 23).getTime();
  assert.deepEqual(threadName('@all Tasks to deploy 31/12, put your PRs here https://x.example/y', at), { name: 'Tasks to deploy 31/12, put your PRs here', short: 'Deploy 31/12' });
  assert.equal(threadName('Dear @all deployment for tomorrow', at).short, 'Deploy thread, 23 Dec');
  assert.equal(threadName('https://x.example/a', at).name, 'Thread of 23 Dec');
  assert.ok(threadName('A long question about something else entirely', at).short.length <= 26);
});

test('a post = my own message that names PRs', () => {
  const m = { seq: 'ab'.repeat(32), mine: true, createdAt: 1000, text: `ABC-1 please review ${URL1} and ${URL1}/files` };
  assert.deepEqual(postOf(m, 'dev'), { seq: m.seq, room: 'dev', at: 1000, prs: ['o/api#12'], keys: ['ABC-1'] });
  assert.equal(postOf({ ...m, mine: false }, 'dev'), null);
  assert.equal(postOf({ ...m, text: 'no link' }, 'dev'), null);
  assert.equal(postOf(m, 'dev', { seq: 'cd'.repeat(32), text: 'Deploy 1/2', createdAt: 5 }).thread.short, 'Deploy 1/2');
});

test('the log\'s line of a post is the same request; others stay', () => {
  const T = 1_700_000_000_000;
  const post = { at: T, room: 'dev', prs: [] };
  const r = mergeAsks([{ at: T - 86400_000, to: 'someone' }, { at: T + 60_000, to: 'dev thread' }], [post]);
  assert.deepEqual(r.map((x) => [x.to, !!x.post]), [['someone', false], ['dev', true]]);
  assert.equal(mergeAsks([{ at: T, to: 'a' }, { at: T + 1000, to: 'b' }], [post]).length, 2, 'one post stands for one line');
});

test('posted only when every release PR out of draft was; skipped labels never count', () => {
  const o = { master: 'main', skipLabels: ['data'] };
  const pr = (x) => ({ state: 'OPEN', base: 'main', isDraft: false, labels: [], asks: [], ...x });
  const asked = [{ at: 1, to: 'dev', post: { thread: { seq: 's1' } } }];
  assert.equal(postState([pr({ asks: asked }), pr({})], o).state, 'none');
  assert.deepEqual(postState([pr({ asks: asked }), pr({ asks: asked })], o), { state: 'posted', n: 2, of: 2, threads: ['s1'] });
  assert.equal(postState([pr({ isDraft: true })], o).state, 'draft');
  assert.equal(postState([pr({ labels: ['Data'] })], o), null);
  assert.equal(postState([pr({ base: 'develop' }), pr({ state: 'MERGED' })], o), null);
});

test('which shell command sends a chat message', () => {
  for (const c of ['tc send "dev" -f a.txt', 'cd x && tc --json send dev "hi"', 'python -X utf8 /d/tc.py send dev hi', '~/bin/tc.cmd send dev hi']) assert.ok(isChatSend(c), c);
  for (const c of ['tc read dev', 'git send x', 'etc send x', 'tc thread abc', undefined]) assert.ok(!isChatSend(c), String(c));
});

const at = (s) => new Date(Date.UTC(2026, 0, 5, 10, 0, s)).toISOString();
const use = (id, s, command) => `${JSON.stringify({ type: 'assistant', timestamp: at(s), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })}\n`;
const res = (id, s) => `${JSON.stringify({ type: 'user', timestamp: at(s), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'sent' }] } })}\n`;

test('sends of a transcript, also when the result comes in a later pass', async () => {
  const f = path.join(tmp(), 'a.jsonl');
  fs.writeFileSync(f, `${JSON.stringify({ type: 'user', message: { content: 'please tc send it' } })}\n${use('t1', 1, 'tc send dev -f ABC-1.txt')}${res('t1', 3)}${use('t2', 10, 'tc send dev -f ABC-2.txt')}`);
  let e = await readChatSends(f);
  assert.equal(e.sends.length, 1);
  assert.deepEqual(e.sends[0].keys, ['ABC-1']);
  fs.appendFileSync(f, res('t2', 14));
  e = await readChatSends(f, JSON.parse(JSON.stringify(e)));
  assert.deepEqual(e.sends.map((x) => (x.to - x.from) / 1000), [2, 4]);
  assert.deepEqual(e.open, {});
  assert.equal(e.offset, fs.statSync(f).size);
});

test('two conversations posting at once: the one naming the ticket, then the nearest', () => {
  const s = (id, from, to, keys = []) => ({ id, sends: [{ from, to, keys }] });
  assert.equal(senderOf({ at: 10_000, keys: ['ABC-1'] }, [s('a', 9000, 11_000, ['ABC-2']), s('b', 6000, 7000, ['ABC-1'])]), 'b');
  assert.equal(senderOf({ at: 10_000, keys: [] }, [s('a', 13_000, 14_000), s('b', 9000, 10_500)]), 'b');
  assert.equal(senderOf({ at: 60_000, keys: [] }, [s('a', 0, 1000)]), null);
});

test('settings: an https address (a page of it may be pasted) and up to five rooms', () => {
  assert.deepEqual(normalizeSettings({}).chat, { site: '', rooms: [] });
  assert.deepEqual(normalizeSettings({ chat: { site: 'https://chat.example.com/page/main#m1', rooms: ['dev', 'dev', 1, 'x'.repeat(61)] } }).chat, { site: 'https://chat.example.com', rooms: ['dev'] });
  assert.equal(normalizeSettings({ chat: { site: 'http://chat.example.com' } }).chat.site, '');
});
