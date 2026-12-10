import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { cachedBranches, updateBranchHistory, resetBranchCache, branchCachePath } from '../src/branchHistory.js';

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
