/**
 * The one next thing to do on a task, from its Jira status, its pull requests
 * and its worktrees. Pure: everything comes in as arguments; statuses, base
 * branch names and commands come from the user's settings.
 *
 * Rules, first match wins:
 *  1. feedback       a PR has changes requested or unresolved review threads
 *  2. prPost         status is "ready" and a PR to master is still a draft
 *  3. qaTesting      status is "in review" and a PR to master is a draft (info only)
 *  4. openPrMaster   status is "merged" or later and there is no PR to master
 *  5. openPrDevelop  status is "in progress", a task branch exists, no PR to develop
 *  6. cleanWorktree  the task is finished and a worktree folder is still on disk
 */

/**
 * @typedef {Object} TaskPr
 * @property {string} repo         owner/name
 * @property {number} number
 * @property {string} base         base branch
 * @property {string} head         head branch
 * @property {boolean} isDraft
 * @property {string} state        OPEN | MERGED | CLOSED
 * @property {string|null} reviewDecision  APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | null
 * @property {number} unresolved   unresolved review threads
 * @property {string} url
 */

/** @typedef {{ t: string, b?: boolean, code?: boolean }} Seg  a piece of text; b = bold */

/**
 * @typedef {Object} NextStep
 * @property {string} id           rule id (also the settings.rules.commands key)
 * @property {'action'|'info'} kind
 * @property {Seg[]} text
 * @property {string|null} command first command of the button (null = text only)
 * @property {string} [repo]       repo the step is about, when it is one PR
 */

/** @param {string|null|undefined} status @param {string[]} list */
function isIn(status, list) {
  if (!status || !Array.isArray(list)) return false;
  const s = status.toLowerCase();
  return list.some((x) => x.toLowerCase() === s);
}

/** @param {TaskPr} p */
const short = (p) => `${p.repo.split('/').pop()} #${p.number}`;

/**
 * @param {Object} t
 * @param {string} t.key
 * @param {string|null} t.status        Jira status name (null = unknown)
 * @param {TaskPr[]} t.prs
 * @param {boolean} t.finished          status is one of the finished ones
 * @param {string[]} t.worktrees        worktree folders of its sessions still on disk
 * @param {boolean} t.hasBranch         one of its sessions is on a branch named for it
 * @param {import('./settings.js').Rules} rules
 * @returns {NextStep|null}
 */
export function nextStep(t, rules) {
  const prs = Array.isArray(t.prs) ? t.prs : [];
  const open = prs.filter((p) => p.state === 'OPEN');
  const master = rules.masterBranch;
  const develop = rules.developBranch;
  const cmd = (id) => {
    const c = rules.commands && rules.commands[id];
    return c ? c.replaceAll('{key}', t.key) : null;
  };
  const statusSeg = { t: t.status || '', b: true };

  if (!t.finished) {
    const review = open.find((p) => p.reviewDecision === 'CHANGES_REQUESTED' || p.unresolved > 0);
    if (review) {
      const text = review.unresolved > 0
        ? [{ t: `${review.unresolved} review comment${review.unresolved === 1 ? '' : 's'} on ` }, { t: short(review), b: true }, { t: ` ${review.unresolved === 1 ? 'is' : 'are'} not answered yet.` }]
        : [{ t: 'Changes requested on ' }, { t: short(review), b: true }, { t: '. Answer the review.' }];
      return { id: 'feedback', kind: 'action', text, command: cmd('feedback'), repo: review.repo };
    }

    const drafts = open.filter((p) => p.base === master && p.isDraft);
    if (drafts.length && isIn(t.status, rules.ready)) {
      const n = drafts.length;
      return {
        id: 'prPost',
        kind: 'action',
        text: [statusSeg, { t: `, but ${n === 1 ? 'the PR' : `${n} PRs`} to ` }, { t: master, code: true },
          { t: ` ${n === 1 ? 'is' : 'are'} still ${n === 1 ? 'a draft' : 'drafts'}. Take ${n === 1 ? 'it' : 'them'} out of draft and ask for review.` }],
        command: cmd('prPost'),
      };
    }
    if (drafts.length && isIn(t.status, rules.inReview)) {
      const ready = rules.ready && rules.ready[0];
      return {
        id: 'qaTesting',
        kind: 'info',
        text: [{ t: 'QA is testing. Keep the PRs to ' }, { t: master, code: true },
          { t: ' as drafts' }, ...(ready ? [{ t: ' until ' }, { t: ready, b: true }] : []), { t: '.' }],
        command: null,
      };
    }

    const toMaster = prs.some((p) => p.base === master && p.state !== 'CLOSED');
    const pastMerge = isIn(t.status, rules.merged) || isIn(t.status, rules.inReview) || isIn(t.status, rules.ready);
    if (pastMerge && !toMaster) {
      return {
        id: 'openPrMaster',
        kind: 'action',
        text: [statusSeg, { t: ', and no PR to ' }, { t: master, code: true }, { t: ' yet. Open it (a draft until it is ready to release).' }],
        command: cmd('openPrMaster'),
      };
    }

    const toDevelop = prs.some((p) => p.base === develop && p.state !== 'CLOSED');
    if (isIn(t.status, rules.inProgress) && t.hasBranch && !toDevelop && develop !== master) {
      return {
        id: 'openPrDevelop',
        kind: 'action',
        text: [statusSeg, { t: ' on a task branch, and no PR to ' }, { t: develop, code: true }, { t: ' yet. Open the PR.' }],
        command: cmd('openPrDevelop'),
      };
    }
    return null;
  }

  if (t.worktrees && t.worktrees.length) {
    const n = t.worktrees.length;
    return {
      id: 'cleanWorktree',
      kind: 'action',
      text: [statusSeg, { t: `, and ${n === 1 ? 'its worktree folder is' : `${n} worktree folders are`} still on disk. Clean up the worktree.` }],
      command: cmd('cleanWorktree'),
    };
  }
  return null;
}
