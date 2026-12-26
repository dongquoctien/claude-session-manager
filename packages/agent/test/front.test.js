import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFrontHub } from '../src/front.js';
import { createServer } from '../src/server.js';

const A = '11111111-aaaa-4bbb-8ccc-00000000000a';
const B = '11111111-aaaa-4bbb-8ccc-00000000000b';
const C = '11111111-aaaa-4bbb-8ccc-00000000000c';

/** A live hub that sends what the test sets. */
function fakeLive(snapshot) {
  const subs = new Set();
  let snap = snapshot;
  return {
    subscribe(fn) { subs.add(fn); fn(snap); return () => subs.delete(fn); },
    push(next) { snap = next; for (const fn of subs) fn(snap); },
    get size() { return subs.size; },
  };
}

/** The window helper, driven by the test. */
function fakeWatcher() {
  const made = [];
  const createWatcher = (o) => {
    const w = { o, pids: null, stopped: false, setPids(p) { this.pids = p; }, stop() { this.stopped = true; } };
    made.push(w);
    return w;
  };
  return { createWatcher, made };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('the window decides; nothing is sent before it answers', async () => {
  const live = fakeLive({ [A]: { pid: 1, promptedAt: 100 }, [B]: { pid: 2, promptedAt: 900 } });
  const { createWatcher, made } = fakeWatcher();
  const hub = createFrontHub({ liveHub: live, createWatcher, supported: true, firstWaitMs: 1000, graceMs: 10 });
  const got = [];
  const off = hub.subscribe((f) => got.push(f));
  assert.deepEqual(made[0].pids, [1, 2], 'the helper gets the live PIDs');
  assert.equal(got.length, 0, 'no guess from prompts while the window may still answer');
  made[0].o.onMapped([1, 2]);
  made[0].o.onFront({ hwnd: 5, pids: [1] });
  assert.deepEqual(got.map((f) => [f.id, f.via]), [[A, 'window']]);
  made[0].o.onFront({ hwnd: 5, pids: [1] });
  assert.equal(got.length, 1, 'same one: not sent again');
  // A prompt to a window the helper knows (a scheduled job, say) does not move it.
  live.push({ [A]: { pid: 1, promptedAt: 100 }, [B]: { pid: 2, promptedAt: 2000 } });
  assert.equal(got.length, 1);
  // Two tabs with the same title: the one prompted last.
  made[0].o.onFront({ hwnd: 6, pids: [1, 2] });
  assert.deepEqual(got.map((f) => f.id), [A, B]);
  // A second list gets the current one at once.
  const late = [];
  const off2 = hub.subscribe((f) => late.push(f.id));
  assert.deepEqual(late, [B]);
  off(); off2();
  await tick(30);
  assert.equal(made[0].stopped, true, 'the helper stops after the grace time');
  assert.equal(live.size, 0);
});

test('tabs of one window: the selected tab, not the one prompted last', () => {
  // Sessions opened as tabs (`wt -w csm new-tab`): B was prompted last, the
  // user switches tabs. The helper sends the tab whose title is the window's.
  const live = fakeLive({ [A]: { pid: 1, promptedAt: 100 }, [B]: { pid: 2, promptedAt: 900 } });
  const { createWatcher, made } = fakeWatcher();
  const hub = createFrontHub({ liveHub: live, createWatcher, supported: true, firstWaitMs: 1000 });
  const got = [];
  hub.subscribe((f) => got.push(f.id));
  made[0].o.onMapped([1, 2]);
  for (const pid of [1, 2, 1]) made[0].o.onFront({ hwnd: 6, pids: [pid] });
  assert.deepEqual(got, [A, B, A]);
  hub.close();
});

test('a prompt moves the mark only for a process the window cannot place', () => {
  const live = fakeLive({ [A]: { pid: 1, promptedAt: 100 }, [C]: { pid: 3, promptedAt: 50 } });
  const { createWatcher, made } = fakeWatcher();
  const hub = createFrontHub({ liveHub: live, createWatcher, supported: true, firstWaitMs: 1000 });
  const got = [];
  hub.subscribe((f) => got.push(f.id));
  made[0].o.onMapped([1]); // pid 3 runs in an editor's terminal
  made[0].o.onFront({ hwnd: 5, pids: [1] });
  live.push({ [A]: { pid: 1, promptedAt: 100 }, [C]: { pid: 3, promptedAt: 500 } });
  assert.deepEqual(got, [A, C]);
  assert.equal(hub.front.via, 'prompt');
  hub.close();
});

test('no answer from the window in time: the conversation prompted last', async () => {
  const live = fakeLive({ [A]: { pid: 1, promptedAt: 100 }, [B]: { pid: 2, promptedAt: 900 } });
  const { createWatcher } = fakeWatcher();
  const hub = createFrontHub({ liveHub: live, createWatcher, supported: true, firstWaitMs: 10 });
  const got = [];
  hub.subscribe((f) => got.push([f.id, f.via]));
  await tick(40);
  assert.deepEqual(got, [[B, 'prompt']]);
  hub.close();
});

test('elsewhere (no helper): the conversation prompted last, then each new prompt', () => {
  const live = fakeLive({ [A]: { pid: 1, promptedAt: 100 }, [B]: { pid: 2, promptedAt: 900 } });
  let made = 0;
  const hub = createFrontHub({ liveHub: live, createWatcher: () => { made++; }, supported: false });
  const got = [];
  hub.subscribe((f) => got.push(f.id));
  live.push({ [A]: { pid: 1, promptedAt: 1500 }, [B]: { pid: 2, promptedAt: 900 } });
  assert.deepEqual(got, [B, A]);
  assert.equal(made, 0);
  hub.close();
});

test('a list back within the grace time keeps the helper', async () => {
  const live = fakeLive({ [A]: { pid: 1 } });
  const { createWatcher, made } = fakeWatcher();
  const hub = createFrontHub({ liveHub: live, createWatcher, supported: true, graceMs: 40, firstWaitMs: 1000 });
  const off = hub.subscribe(() => {});
  off();
  await tick(10);
  const off2 = hub.subscribe(() => {});
  await tick(60);
  assert.equal(made.length, 1);
  assert.equal(made[0].stopped, false);
  off2();
  hub.close();
  assert.equal(made[0].stopped, true);
});

test('/api/front: token required; sends the conversation in front', async () => {
  // A throwaway ~/.claude whose registry has one open conversation: this process.
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-front-cfg-'));
  fs.mkdirSync(path.join(cfg, 'sessions'));
  fs.writeFileSync(path.join(cfg, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: A, status: 'idle', startedAt: Date.now() }));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  const { createWatcher, made } = fakeWatcher();
  const { server } = createServer({ token: 'front-token', cacheMs: 0, live: { verify: false }, front: { createWatcher, supported: true, firstWaitMs: 5000 } });
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const status = await new Promise((r) => http.get({ host: '127.0.0.1', port, path: '/api/front' }, (res) => { res.resume(); r(res.statusCode); }));
    assert.equal(status, 401);
    const data = await new Promise((resolve, reject) => {
      const rq = http.get({ host: '127.0.0.1', port, path: '/api/front?token=front-token' }, (res) => {
        assert.match(res.headers['content-type'], /text\/event-stream/);
        let buf = '';
        res.on('data', (c) => {
          buf += c;
          const m = /event: front\ndata: (.*)\n\n/.exec(buf);
          if (m) { rq.destroy(); resolve(JSON.parse(m[1])); }
        });
      });
      rq.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
      setTimeout(() => {
        assert.deepEqual(made[0].pids, [process.pid], 'the helper got the open PIDs');
        made[0].o.onMapped([process.pid]);
        made[0].o.onFront({ hwnd: 1, pids: [process.pid] });
      }, 100);
      setTimeout(() => { rq.destroy(); reject(new Error('no front event')); }, 3000);
    });
    assert.deepEqual([data.id, data.via], [A, 'window']);
  } finally {
    server.close();
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    fs.rmSync(cfg, { recursive: true, force: true });
  }
});
