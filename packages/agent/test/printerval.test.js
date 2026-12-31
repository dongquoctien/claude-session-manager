import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskService } from '../src/taskService.js';
import { normalizeSettings } from '../../core/src/index.js';

test('PRs are read on their own interval, asking for as many open ones as there were + 10', async (t) => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-pr-int-'));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfg;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    fs.rmSync(cfg, { recursive: true, force: true });
  });
  let clock = Date.now();
  let open = 3;
  const asked = [];
  let jira = 0;
  const svc = createTaskService({
    now: () => clock,
    firstWaitMs: 2000,
    loadJiraToken: async () => ({ email: 'me@example.com', token: 'x' }),
    fetchIssues: async () => { jira++; return new Map(); },
    fetchMyPrs: async (o) => {
      asked.push(o.first);
      return { ok: true, prs: Array.from({ length: Math.min(open, o.first || 100) }, (_, i) => ({ repo: 'o/r', number: i + 1, state: 'OPEN', key: null })) };
    },
  });
  const s = normalizeSettings({ jiraSite: 'https://example.atlassian.net', jiraEmail: 'me@example.com', projectKeys: ['ABC'], githubRepos: ['o/r'], refreshMinutes: 2, prMinutes: 15 });
  const pass = async (min) => { clock += min * 60_000; await svc.ensureFresh(s, [], { extraKeys: ['ABC-1'] }); await new Promise((r) => setTimeout(r, 150)); };
  await pass(0);
  assert.deepEqual(asked, [undefined], 'nothing known yet: all of them');
  const first = jira;
  await pass(3);
  await pass(3);
  assert.equal(jira, first + 2, 'Jira every 2 minutes');
  assert.equal(asked.length, 1, 'GitHub not before its 15 minutes');
  await pass(10);
  assert.deepEqual(asked, [undefined, 13], '3 open + 10');
  open = 20;
  await pass(16);
  assert.deepEqual(asked, [undefined, 13, 13, undefined], 'as many as asked for: there may be more, all of them');
  await svc.ensureFresh(s, [], { force: true, extraKeys: ['ABC-1'] });
  assert.equal(asked.at(-1), 30);
});
