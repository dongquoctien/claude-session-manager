import { execFile } from 'node:child_process';

/** One git command in `folder`: its output, or null when it fails. Read-only, takes no locks. */
function git(folder, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, ...args], {
      windowsHide: true, timeout: 8000, maxBuffer: 1 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

/**
 * Is everything of `branch` on the remote? Looks only at what this clone
 * knows (no fetch): a push from here moves origin/<branch> right away.
 *
 *  - ahead: commits on the local branch that origin/<branch> does not have
 *  - dirty: changed files not committed, in the folder where the branch is
 *    checked out (a worktree or the main checkout); untracked files don't count
 *  - noRemote: the branch was never pushed from this clone
 *  - known: false when this clone has no such branch at all
 *
 * @param {string} folder  any folder of the repository (worktrees share branches)
 * @param {string} branch
 * @param {{ git?: typeof git }} [deps]
 * @returns {Promise<{ known: boolean, ahead: number, dirty: number, noRemote: boolean }>}
 */
export async function branchPushState(folder, branch, deps = {}) {
  const run = deps.git || git;
  const none = { known: false, ahead: 0, dirty: 0, noRemote: false };
  if (!folder || !/^[A-Za-z0-9][\w./+#@-]{0,200}$/.test(branch || '')) return none;
  const refs = await run(folder, ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`, `refs/remotes/origin/${branch}`]);
  if (refs === null) return none;
  const list = refs.split(/\r?\n/);
  const local = list.includes(`refs/heads/${branch}`);
  const remote = list.includes(`refs/remotes/origin/${branch}`);
  if (!local) return remote ? { ...none, known: true } : none;
  const [count, trees] = await Promise.all([
    remote ? run(folder, ['rev-list', '--count', `refs/remotes/origin/${branch}..refs/heads/${branch}`]) : null,
    run(folder, ['worktree', 'list', '--porcelain']),
  ]);
  let at = null;
  for (const block of String(trees || '').split(/\r?\n\r?\n/)) {
    const p = /^worktree (.+)$/m.exec(block);
    if (p && new RegExp(`^branch refs/heads/${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?$`, 'm').test(block)) at = p[1].trim();
  }
  const st = at ? await run(at, ['status', '--porcelain', '--untracked-files=no']) : '';
  return {
    known: true,
    ahead: remote ? Number(String(count || '0').trim()) || 0 : 0,
    dirty: String(st || '').split(/\r?\n/).filter(Boolean).length,
    noRemote: !remote,
  };
}
