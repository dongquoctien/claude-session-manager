import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { branchPushState } from '../src/gitPushed.js';

// A throwaway clone with a throwaway remote.
let dir;
let repo;
const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-pushed-'));
  repo = path.join(dir, 'api');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '--bare', '-q', path.join(dir, 'remote.git')], { windowsHide: true });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1\n');
  git('add', '.');
  git('commit', '-q', '-m', 'one');
  git('remote', 'add', 'origin', path.join(dir, 'remote.git'));
  git('checkout', '-q', '-b', 'ABC-1-fix');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('never pushed → pushed → a commit ahead → a change not committed, also seen from another folder', async () => {
  assert.deepEqual(await branchPushState(repo, 'ABC-1-fix'), { known: true, ahead: 0, dirty: 0, noRemote: true });
  git('push', '-q', 'origin', 'ABC-1-fix');
  assert.deepEqual(await branchPushState(repo, 'ABC-1-fix'), { known: true, ahead: 0, dirty: 0, noRemote: false });
  fs.writeFileSync(path.join(repo, 'a.txt'), '2\n');
  git('commit', '-q', '-am', 'two');
  fs.writeFileSync(path.join(repo, 'a.txt'), '3\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'untracked files do not count\n');
  assert.deepEqual(await branchPushState(repo, 'ABC-1-fix'), { known: true, ahead: 1, dirty: 1, noRemote: false });
  const tree = path.join(dir, 'tree');
  git('worktree', 'add', '-q', tree, 'main');
  assert.equal((await branchPushState(tree, 'ABC-1-fix')).dirty, 1, 'looks where the branch is checked out');
});

test('not known: no such branch here, no repository, or not a branch name', async () => {
  for (const [f, b] of [[repo, 'ABC-9-x'], [dir, 'ABC-1-fix'], [repo, '--all'], [repo, ''], [null, 'main']]) {
    assert.equal((await branchPushState(f, b)).known, false, String(b));
  }
});
