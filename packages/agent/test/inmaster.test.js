import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// "In master": conversations whose task's PR to master is merged — the PR of
// the repo the conversation worked in, else every PR to master of the task.
const TOKEN = 'test-token-inmaster';
let baseUrl;
let server;
let cfg;
const ID = (n) => `c0000000-0000-4000-8000-00000000000${n}`;

const pr = (o) => ({ title: 't', base: 'main', isDraft: false, state: 'OPEN', reviewDecision: null, unresolved: 0, labels: [], approvedBy: [], dismissed: null, toAnswer: [], lastOtherAt: null, ...o, url: `https://github.com/${o.repo}/pull/${o.number}` });
const MERGED_AT = new Date(2026, 11, 16, 17, 40).getTime();
const prList = [
  // ABC-1: the App PR to main is merged, the Web one is still open.
  pr({ repo: 'o/App', number: 7, head: 'ABC-1-fix', key: 'ABC-1', state: 'MERGED', closedAt: MERGED_AT }),
  pr({ repo: 'o/Web', number: 8, head: 'ABC-1-fix', key: 'ABC-1' }),
  // ABC-2: merged into main, but its conversation only guessed the key.
  pr({ repo: 'o/App', number: 9, head: 'ABC-2-x', key: 'ABC-2', state: 'MERGED', closedAt: MERGED_AT }),
  // ABC-3: merged into develop only.
  pr({ repo: 'o/App', number: 10, head: 'ABC-3-x', key: 'ABC-3', base: 'develop', state: 'MERGED', closedAt: MERGED_AT }),
];

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-inmaster-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    projectKeys: ['ABC'],
    githubRepos: ['o/App', 'o/Web'],
    rules: { masterBranch: 'main' },
  }));
  const folder = path.join(cfg, 'projects', 'D--work');
  fs.mkdirSync(folder, { recursive: true });
  const conv = (n, cwd, branch, prompt) => {
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(folder, `${ID(n)}.jsonl`), `${JSON.stringify({ type: 'user', message: { content: prompt }, cwd, gitBranch: branch })}\n`);
  };
  conv(1, path.join(cfg, 'code', 'App', '.claude', 'worktree', 'ABC-1-fix'), 'ABC-1-fix', 'fix it');
  conv(2, path.join(cfg, 'code', 'Web'), 'ABC-1-fix', 'the web side');
  conv(3, path.join(cfg, 'code', 'App'), 'develop', 'ABC-2 why does it fail');
  conv(4, path.join(cfg, 'code', 'App'), 'ABC-3-x', 'go');
  const { server: srv } = createServer({
    token: TOKEN,
    cacheMs: 0,
    installSchemes: false,
    branchHistory: false,
    taskDeps: {
      firstWaitMs: 2000,
      loadJiraToken: async () => null,
      fetchMyPrs: async (opts) => ({ ok: true, prs: opts.openOnly ? prList.filter((p) => p.state === 'OPEN') : prList }),
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'me', accounts: [] }),
    },
  });
  server = srv;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.rmSync(cfg, { recursive: true, force: true });
});

async function api(pathname) {
  const res = await fetch(baseUrl + pathname, { headers: { 'x-csm-token': TOKEN } });
  return { status: res.status, body: await res.json() };
}

test('in master: by the repo the conversation worked in, sure keys only; the task when all are merged', async () => {
  const { body } = await api('/api/tasks');
  assert.deepEqual(body.inMaster[ID(1)], { repo: 'o/App', number: 7, url: 'https://github.com/o/App/pull/7', at: MERGED_AT, count: 1 },
    'a worktree of App: the App PR is merged');
  assert.equal(body.inMaster[ID(2)], undefined, 'Web: its PR to main is still open');
  assert.equal(body.tasks['ABC-1'].inMaster, null, 'the task: one PR to main is still open');
  assert.equal(body.inMaster[ID(3)], undefined, 'a guessed key is not enough');
  assert.equal(body.tasks['ABC-2'].inMaster.number, 9, 'the task itself is in main');
  assert.equal(body.inMaster[ID(4)], undefined, 'merged into develop only');
  assert.equal(body.tasks['ABC-3'].inMaster, null);
});
