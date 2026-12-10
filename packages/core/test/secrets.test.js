import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { saveJiraToken, loadJiraToken, deleteJiraToken, hasJiraToken, jiraTokenPath } from '../src/secrets.js';

let cfg;
before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-secrets-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  delete process.env.CSM_JIRA_TOKEN;
  delete process.env.CSM_JIRA_EMAIL;
});
after(() => { delete process.env.CLAUDE_CONFIG_DIR; });

test('DPAPI round-trip; the file never holds the token in clear', { skip: process.platform !== 'win32' }, async () => {
  const token = 'test-only-not-a-real-token-0123456789';
  assert.equal(hasJiraToken(), false);
  assert.deepEqual(await saveJiraToken({ email: 'me@example.com', token }), { ok: true });
  assert.equal(hasJiraToken(), true);
  const raw = fs.readFileSync(jiraTokenPath(), 'utf8');
  assert.ok(!raw.includes(token));
  assert.ok(!Buffer.from(raw, 'base64').toString('utf8').includes(token));
  assert.deepEqual(await loadJiraToken(), { email: 'me@example.com', token });
  await deleteJiraToken();
  assert.equal(hasJiraToken(), false);
  assert.equal(await loadJiraToken(), null);
});

test('rejects things that are not a token', async () => {
  const r = await saveJiraToken({ email: 'a@b.c', token: 'has space' }, { platform: 'win32', run: async () => ({ ok: true, stdout: 'AAAA' }) });
  assert.equal(r.ok, false);
});

test('outside Windows: environment only', async () => {
  const r = await saveJiraToken({ email: 'a@b.c', token: 'x' }, { platform: 'linux' });
  assert.equal(r.ok, false);
  process.env.CSM_JIRA_TOKEN = 'envtok';
  process.env.CSM_JIRA_EMAIL = 'e@x.y';
  assert.deepEqual(await loadJiraToken({ platform: 'linux' }), { email: 'e@x.y', token: 'envtok' });
  delete process.env.CSM_JIRA_TOKEN;
  delete process.env.CSM_JIRA_EMAIL;
});
