import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createServer } from '../src/server.js';

// Whose pull requests: the gh account named in Task settings is passed to
// the PR fetch (a fake here); when that account can't be read, the last
// list is kept and the page is told how old it is.
const TOKEN = 'test-token-prs';
let baseUrl;
let server;
let cfg;
const fetches = [];
let signedIn = new Set(['work-me']);

before(async () => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-prs-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  fs.writeFileSync(path.join(cfg, 'csm-settings.json'), JSON.stringify({
    projectKeys: ['ABC'],
    githubRepos: ['o/app'],
    githubLogin: 'work-me',
  }));
  const folder = path.join(cfg, 'projects', 'D--app');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'c0000000-0000-4000-8000-000000000001.jsonl'),
    JSON.stringify({ type: 'user', message: { content: 'fix it' }, cwd: cfg, gitBranch: 'ABC-1-fix' }) + '\n');
  const { server: srv } = createServer({
    token: TOKEN,
    cacheMs: 0,
    installSchemes: false,
    branchHistory: false,
    taskDeps: {
      firstWaitMs: 2000,
      loadJiraToken: async () => null,
      fetchMyPrs: async (opts) => {
        fetches.push(opts.login);
        if (opts.login && !signedIn.has(opts.login)) return { ok: false, prs: [], login: opts.login, signedOut: true, error: `gh is not signed in as ${opts.login}` };
        return { ok: true, prs: [{ repo: 'o/app', number: 7, title: 'ABC-1 fix', url: 'u', base: 'main', head: 'ABC-1-fix', isDraft: false, state: 'OPEN', reviewDecision: null, unresolved: 0, key: 'ABC-1' }] };
      },
      ghStatus: async () => ({ installed: true, signedIn: true, login: 'home-me', accounts: [{ login: 'home-me', active: true, ok: true }, { login: 'work-me', active: false, ok: true }] }),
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

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(baseUrl + pathname, {
    method,
    headers: { 'x-csm-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('the PRs of the account in the settings, whichever gh account is active', async () => {
  const { body } = await api('/api/tasks');
  assert.deepEqual(fetches, ['work-me']);
  assert.equal(body.github.error, null);
  assert.equal(body.github.login, 'work-me');
  assert.ok(body.github.okAt);
  const g = await api('/api/settings?gh=1');
  assert.deepEqual(g.body.gh.accounts.map((a) => a.login), ['home-me', 'work-me'], 'Settings lists gh\'s accounts');
  assert.equal(g.body.settings.githubLogin, 'work-me');
});

test('signed out of that account: the last PRs are kept, with when they were read and why', async () => {
  const before = (await api('/api/tasks')).body;
  signedIn = new Set();
  const settings = (await api('/api/settings')).body.settings;
  await api('/api/settings', { method: 'POST', body: { settings } }); // saving refetches
  const { body } = await api('/api/tasks');
  assert.equal(fetches.at(-1), 'work-me');
  assert.match(body.github.error, /not signed in as work-me/);
  assert.equal(body.github.okAt, before.github.okAt, 'the list is from the last good read');
  const task = body.tasks['ABC-1'];
  assert.equal(task && task.prs.length, 1, 'its PR is still there');
});

test('an empty login = gh\'s active account (as before); a bad one is dropped', async () => {
  const settings = (await api('/api/settings')).body.settings;
  let saved = await api('/api/settings', { method: 'POST', body: { settings: { ...settings, githubLogin: '' } } });
  assert.equal(saved.body.settings.githubLogin, '');
  await api('/api/tasks');
  assert.equal(fetches.at(-1), null);
  saved = await api('/api/settings', { method: 'POST', body: { settings: { ...settings, githubLogin: 'x; rm -rf' } } });
  assert.equal(saved.body.settings.githubLogin, '');
});
