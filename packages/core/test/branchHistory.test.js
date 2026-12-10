import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { cachedBranches, cachedCwds, updateBranchHistory, resetBranchCache, branchCachePath } from '../src/branchHistory.js';

let cfg;
before(() => {
  cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-branch-'));
  process.env.CLAUDE_CONFIG_DIR = cfg;
  resetBranchCache();
});
after(() => { delete process.env.CLAUDE_CONFIG_DIR; resetBranchCache(); });

const line = (b) => JSON.stringify({ type: 'user', gitBranch: b, message: { content: 'x' } }) + '\n';
const size = (f) => fs.statSync(f).size;

test('collects every branch, then reads only what was appended', async () => {
  const f = path.join(cfg, 's.jsonl');
  fs.writeFileSync(f, line('develop') + line('ELS-1-a') + line('develop'));
  assert.equal(cachedBranches(f), null);
  assert.equal(await updateBranchHistory([{ file: f, size: size(f) }]), 1);
  assert.deepEqual(cachedBranches(f).sort(), ['ELS-1-a', 'develop']);
  // A partial last line is not consumed until it is complete.
  fs.appendFileSync(f, line('ELS-2-b') + '{"gitBranch":"ELS-3');
  await updateBranchHistory([{ file: f, size: size(f) }]);
  assert.deepEqual(cachedBranches(f).sort(), ['ELS-1-a', 'ELS-2-b', 'develop']);
  fs.appendFileSync(f, '-c"}\n');
  await updateBranchHistory([{ file: f, size: size(f) }]);
  assert.ok(cachedBranches(f).includes('ELS-3-c'));
  // Saved, and reloaded from disk.
  assert.ok(fs.existsSync(branchCachePath()));
  resetBranchCache();
  assert.ok(cachedBranches(f).includes('ELS-3-c'));
});

test('a rewritten (smaller) file is read again from the start', async () => {
  const f = path.join(cfg, 'r.jsonl');
  fs.writeFileSync(f, line('a') + line('b') + line('c'));
  await updateBranchHistory([{ file: f, size: size(f) }]);
  fs.writeFileSync(f, line('z'));
  await updateBranchHistory([{ file: f, size: size(f) }]);
  assert.deepEqual(cachedBranches(f), ['z']);
});

test('also collects the folders it worked in (a cd into a worktree keeps the old branch)', async () => {
  const f = path.join(cfg, 'w.jsonl');
  const rec = (cwd) => JSON.stringify({ type: 'user', cwd, gitBranch: 'develop', message: { content: 'x' } }) + '\n';
  fs.writeFileSync(f, rec('D:\\Code\\oh-api') + rec('D:\\Code\\oh-api\\.claude\\worktree\\ELS-8-fix'));
  await updateBranchHistory([{ file: f, size: size(f) }]);
  assert.deepEqual(cachedBranches(f), ['develop']);
  assert.deepEqual(cachedCwds(f), ['D:\\Code\\oh-api', 'D:\\Code\\oh-api\\.claude\\worktree\\ELS-8-fix'], 'backslashes unescaped');
  fs.appendFileSync(f, rec('/d/Code/oh-api/.claude/worktree/ELS-9-next'));
  assert.equal(await updateBranchHistory([{ file: f, size: size(f) }]), 1, 'a new folder counts as a change');
  assert.equal(cachedCwds(f).length, 3);
});

test('a cache written before folders were collected (v1) is read again', async () => {
  const f = path.join(cfg, 'old.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', cwd: 'C:\\x', gitBranch: 'ELS-1-a' }) + '\n');
  fs.writeFileSync(branchCachePath(), JSON.stringify({ v: 1, files: { [f]: { size: size(f), offset: size(f), branches: ['ELS-1-a'] } } }));
  resetBranchCache();
  assert.equal(cachedBranches(f), null, 'v1 entries are not trusted');
  await updateBranchHistory([{ file: f, size: size(f) }]);
  assert.deepEqual(cachedCwds(f), ['C:\\x']);
  assert.equal(JSON.parse(fs.readFileSync(branchCachePath(), 'utf8')).v, 2);
});
