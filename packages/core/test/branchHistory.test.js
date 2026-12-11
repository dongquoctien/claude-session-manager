import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { cachedBranches, cachedCwds, cachedTyped, typedText, typedKeys, updateBranchHistory, resetBranchCache, branchCachePath, MAX_KEYS_PER_PROMPT } from '../src/branchHistory.js';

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

test('a cache written before folders were collected (v1) or typed keys (v2) is read again', async () => {
  const f = path.join(cfg, 'old.jsonl');
  fs.writeFileSync(f, JSON.stringify({ type: 'user', cwd: 'C:\\x', gitBranch: 'ELS-1-a' }) + '\n');
  fs.writeFileSync(branchCachePath(), JSON.stringify({ v: 1, files: { [f]: { size: size(f), offset: size(f), branches: ['ELS-1-a'] } } }));
  resetBranchCache();
  assert.equal(cachedBranches(f), null, 'v1 entries are not trusted');
  await updateBranchHistory([{ file: f, size: size(f) }]);
  assert.deepEqual(cachedCwds(f), ['C:\\x']);
  assert.equal(JSON.parse(fs.readFileSync(branchCachePath(), 'utf8')).v, 3);
  fs.writeFileSync(branchCachePath(), JSON.stringify({ v: 2, files: { [f]: { size: size(f), offset: size(f), branches: ['ABC-1-a'], cwds: ['C:\\x'] } } }));
  resetBranchCache();
  assert.equal(cachedTyped(f), null, 'v2 entries have no typed keys: read again');
});

const at = (min) => new Date(Date.UTC(2026, 2, 2, 9, min)).toISOString();
const user = (content, extra = {}) => JSON.stringify({ type: 'user', timestamp: at(extra.min || 0), message: { role: 'user', content }, ...extra, min: undefined }) + '\n';

test('typedText: only what the user typed — not tool results, skill bodies, summaries or harness wrappers', () => {
  assert.equal(typedText({ type: 'user', message: { content: 'fix ABC-1' } }), 'fix ABC-1');
  assert.equal(typedText({ type: 'user', message: { content: [{ type: 'text', text: 'see ABC-2' }, { type: 'image' }] } }), 'see ABC-2');
  assert.equal(typedText({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ABC-3' }] } }), '');
  assert.equal(typedText({ type: 'user', isMeta: true, message: { content: 'Example: ABC-123-add-oauth' } }), '');
  assert.equal(typedText({ type: 'user', isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { content: 'ABC-1 ABC-2' } }), '');
  assert.equal(typedText({ type: 'assistant', message: { content: 'ABC-4' } }), '');
  assert.equal(typedText({ type: 'user', message: { content: '<local-command-stdout>ABC-5</local-command-stdout>' } }), '');
  // A slash command counts by its arguments.
  assert.equal(typedText({ type: 'user', message: { content: '<command-message>todo</command-message>\n<command-name>/todo</command-name>\n<command-args>ABC-6</command-args>' } }), 'ABC-6');
});

test('typedKeys: distinct keys; a dump of a whole board names none', () => {
  assert.deepEqual(typedKeys('ABC-1 then ABC-1 and XY-22, not UTF-8 lowercase abc-3'), ['ABC-1', 'XY-22', 'UTF-8']);
  const list = Array.from({ length: 18 }, (_, i) => `- ABC-${i + 1}: QA bug`).join('\n');
  assert.equal(typedKeys(`check these QA bugs:\n${list}`).length, 18, 'a pasted bug list is work');
  const board = Array.from({ length: MAX_KEYS_PER_PROMPT + 1 }, (_, i) => `ABC-${i + 1}`).join(' ');
  assert.deepEqual(typedKeys(board), []);
});

test('collects the keys typed in prompts: how many prompts named each, and the last time', async () => {
  const f = path.join(cfg, 'typed.jsonl');
  fs.writeFileSync(f,
    user('fix ABC-1 and ABC-2', { min: 1 })
    + JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ABC-9 too?' }] } }) + '\n'
    + user([{ type: 'tool_result', tool_use_id: 't1', content: 'ABC-8' }], { min: 2 })
    + user('Base directory for this skill: ABC-123', { min: 3, isMeta: true })
    + user('ABC-1 again', { min: 4 }));
  await updateBranchHistory([{ file: f, size: size(f) }]);
  assert.deepEqual(cachedTyped(f), { 'ABC-1': { n: 2, at: Date.parse(at(4)) }, 'ABC-2': { n: 1, at: Date.parse(at(1)) } });
  // Only appended bytes are read; new typed keys alone don't count as a change (no rescan).
  fs.appendFileSync(f, user('now XY-3', { min: 9 }));
  assert.equal(await updateBranchHistory([{ file: f, size: size(f) }]), 0);
  assert.deepEqual(cachedTyped(f)['XY-3'], { n: 1, at: Date.parse(at(9)) });
  assert.equal(cachedTyped(f)['ABC-1'].n, 2);
  resetBranchCache();
  assert.equal(cachedTyped(f)['XY-3'].n, 1, 'kept in the cache file');
});
