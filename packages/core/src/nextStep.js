/**
 * The one next thing to do on a task, from its Jira status, its pull requests
 * and its worktrees. Pure: everything comes in as arguments; statuses, base
 * branch names and commands come from the user's settings.
 *
 * Rules, first match wins:
 *  1. feedback       an open PR has changes requested, unresolved review threads,
 *                    or a review summary / comment not answered yet (also on a
 *                    finished task: the PR is still open)
 *  2. prPost         status is "ready" and a PR to master is still a draft
 *  3. reapprove      a push dismissed the approval of a PR to master, out of draft
 *  4. askReview      status is "ready", a PR to master is out of draft, and no
 *                    review request is recorded for it, nor any review
 *  5. askAgain       a PR to master was sent for review, and nobody reviewed it
 *                    for `remindDays` working days since
 *  6. qaTesting      status is "in review" and a PR to master is a draft (info only)
 *  7. openPrMaster   status is "merged" or later and there is no PR to master
 *  8. openPrDevelop  status is "in progress", a task branch exists, no PR to develop
 *  9. cleanWorktree  the task is finished and a worktree folder is still on disk
 * PRs with a label in `skipLabels` get no review request steps (3–5).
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
 * @property {string[]} [labels]
 * @property {string[]} [approvedBy]
 * @property {number|null} [pushedAt]  the last push (a force push, else the head commit's time)
 * @property {{ by: string, at: number }[]} [approvedBefore]  approvals still counted, given before pushedAt
 * @property {{ by: string[], at: number|null }|null} [dismissed]  approvals a push dismissed
 * @property {{ kind: string, by: string, at: number, text: string, url: string }[]} [toAnswer]
 * @property {number|null} [lastOtherAt]  newest review / comment by someone else
 * @property {import('./github.js').PrComment[]} [discussion]  every comment, marked, for the PR details
 * @property {{ at: number, to: string }[]} [asks]  review requests, oldest first
 */

/** @typedef {{ t: string, b?: boolean, code?: boolean }} Seg  a piece of text; b = bold */

/**
 * @typedef {Object} NextStep
 * @property {string} id           rule id (also the settings.rules.commands key, or an alias of one)
 * @property {'action'|'info'|'remind'} kind
 * @property {Seg[]} text
 * @property {string|null} command first command of the button (null = text only)
 * @property {string} [repo]       repo the step is about, when it is one PR
 */

/** Commands of rules that reuse another rule's command (settings.RULE_ALIASES). */
const ALIAS = { askReview: 'prPost', askAgain: 'prPost', reapprove: 'prPost' };

/** @param {string|null|undefined} status @param {string[]} list */
function isIn(status, list) {
  if (!status || !Array.isArray(list)) return false;
  const s = status.toLowerCase();
  return list.some((x) => x.toLowerCase() === s);
}

/** @param {TaskPr} p */
const short = (p) => `${p.repo.split('/').pop()} #${p.number}`;

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Thu 10 Dec" in local time. @param {number} ms */
export function dayLabel(ms) {
  const d = new Date(ms);
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/**
 * Working days (Mon–Fri) after the day of `from`, up to and including the
 * day of `to`, in local time: Thu → Mon = 2.
 * @param {number} from @param {number} to
 */
export function workingDaysBetween(from, to) {
  const d = new Date(from);
  d.setHours(12, 0, 0, 0);
  const end = new Date(to);
  end.setHours(12, 0, 0, 0);
  let n = 0;
  for (let i = 0; i < 400 && d < end; i++) {
    d.setDate(d.getDate() + 1);
    const w = d.getDay();
    if (w !== 0 && w !== 6) n += 1;
  }
  return n;
}

/** First ~60 characters of a comment, for a step's text. */
const clip = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * @param {Object} t
 * @param {string} t.key
 * @param {string|null} t.status        Jira status name (null = unknown)
 * @param {TaskPr[]} t.prs
 * @param {boolean} t.finished          status is one of the finished ones
 * @param {string[]} t.worktrees        worktree folders of its sessions still on disk
 * @param {boolean} t.hasBranch         one of its sessions is on a branch named for it
 * @param {import('./settings.js').Rules} rules
 * @param {{ now?: number, remindDays?: number, skipLabels?: string[], chat?: string }} [o]  chat: the rooms looked in, once read (else "not posted" is not known)
 * @returns {NextStep|null}
 */
export function nextStep(t, rules, o = {}) {
  const prs = Array.isArray(t.prs) ? t.prs : [];
  const open = prs.filter((p) => p.state === 'OPEN');
  const master = rules.masterBranch;
  const develop = rules.developBranch;
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const skipSet = new Set((o.skipLabels || []).map((l) => String(l).toLowerCase()));
  const skipped = (p) => (p.labels || []).some((l) => skipSet.has(String(l).toLowerCase()));
  const cmd = (id) => {
    const c = rules.commands && rules.commands[ALIAS[id] || id];
    return c ? c.replaceAll('{key}', t.key) : null;
  };
  const statusSeg = { t: t.status || '', b: true };
  const answers = (p) => (p.unresolved || 0) + ((p.toAnswer && p.toAnswer.length) || 0);

  const review = open.find((p) => p.reviewDecision === 'CHANGES_REQUESTED' || answers(p) > 0);
  if (review) {
    const list = review.toAnswer || [];
    const n = answers(review);
    let text;
    if (!n) {
      text = [{ t: 'Changes requested on ' }, { t: short(review), b: true }, { t: '. Answer the review.' }];
    } else if (n === 1 && list.length === 1) {
      const c = list[0];
      text = [{ t: c.by, b: true }, { t: c.kind === 'review' ? ' reviewed ' : ' commented on ' }, { t: short(review), b: true },
        { t: ` on ${dayLabel(c.at)}${c.text ? ` (“${clip(c.text)}”)` : ''}. Not answered yet.` }];
    } else {
      const who = [...new Set(list.map((c) => c.by))];
      text = [{ t: `${n} review comment${n === 1 ? '' : 's'} on ` }, { t: short(review), b: true },
        { t: ` ${n === 1 ? 'is' : 'are'} not answered yet${who.length ? ` (${who.slice(0, 3).join(', ')})` : ''}.` }];
    }
    return { id: 'feedback', kind: 'action', text, command: cmd('feedback'), repo: review.repo };
  }

  if (!t.finished) {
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

    // Out of draft, waiting for a review: has anybody been asked, and when?
    const waiting = open.filter((p) => p.base === master && !p.isDraft && p.reviewDecision !== 'APPROVED' && !skipped(p));
    const lastAsk = (p) => (p.asks && p.asks.length ? p.asks[p.asks.length - 1].at : null);
    const re = waiting.find((p) => p.dismissed && p.dismissed.by.length && !(lastAsk(p) > (p.dismissed.at || 0)));
    if (re) {
      const by = re.dismissed.by;
      return {
        id: 'reapprove',
        kind: 'remind',
        text: [{ t: `A push${re.dismissed.at ? ` on ${dayLabel(re.dismissed.at)}` : ''} dismissed the approval of ` }, { t: by.join(', '), b: true },
          { t: ' on ' }, { t: short(re), b: true }, { t: '. Ask for a review again.' }],
        command: cmd('reapprove'),
        repo: re.repo,
      };
    }
    const unasked = waiting.filter((p) => !lastAsk(p) && !p.lastOtherAt);
    if (unasked.length && isIn(t.status, rules.ready)) {
      const n = unasked.length;
      return {
        id: 'askReview',
        kind: 'action',
        text: [...(n === 1 ? [{ t: short(unasked[0]), b: true }] : [{ t: `${n} PRs to ` }, { t: master, code: true }]),
          { t: ` ${n === 1 ? 'is' : 'are'} out of draft, but ${o.chat ? `not posted in ${o.chat}` : `no review request is recorded for ${n === 1 ? 'it' : 'them'}`}. Ask for review.` }],
        command: cmd('askReview'),
        ...(o.chat ? { chat: o.chat } : {}),
        ...(n === 1 ? { repo: unasked[0].repo } : {}),
      };
    }
    const days = Number.isFinite(o.remindDays) ? o.remindDays : 0;
    if (days > 0) {
      const late = waiting.find((p) => {
        const at = lastAsk(p);
        return at && !(p.lastOtherAt > at) && workingDaysBetween(at, now) >= days;
      });
      if (late) {
        const n = late.asks.length;
        const at = lastAsk(late);
        const ago = workingDaysBetween(at, now);
        return {
          id: 'askAgain',
          kind: 'remind',
          text: [{ t: 'Asked for a review of ' }, { t: short(late), b: true },
            { t: ` ${n === 1 ? 'once' : `${n} times`}, ${n === 1 ? 'on' : 'the last on'} ${dayLabel(at)} (${ago} working day${ago === 1 ? '' : 's'} ago). No review yet. Ask again.` }],
          command: cmd('askAgain'),
          repo: late.repo,
        };
      }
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

/**
 * Is a conversation's work in master? Its task's PRs to `master` (closed
 * unmerged ones left out) — those of the repo the conversation worked in,
 * when it has any, else all of them — are merged, at least one. The repo of
 * a conversation = a segment of its folder named after the repo, or starting
 * with that name and a dash (a worktree folder next to the checkout).
 * Without `cwd`: the whole task.
 * @param {TaskPr[]} prs
 * @param {string} master   base branch of the release PR
 * @param {string|null} [cwd]
 * @returns {{ repo: string, number: number, url: string, at: number|null, count: number }|null}
 *   the newest of those PRs, and how many there are
 */
export function inMaster(prs, master, cwd) {
  if (!master) return null;
  const toMaster = (prs || []).filter((p) => p && p.base === master && p.state !== 'CLOSED');
  if (!toMaster.length) return null;
  const segs = String(cwd || '').toLowerCase().split(/[\\/]+/).filter(Boolean);
  const inRepo = (p) => {
    const name = String(p.repo || '').split('/').pop().toLowerCase();
    return !!name && segs.some((x) => x === name || x.startsWith(`${name}-`));
  };
  const own = segs.length ? toMaster.filter(inRepo) : [];
  const use = own.length ? own : toMaster;
  if (use.some((p) => p.state !== 'MERGED')) return null;
  const last = use.reduce((a, b) => ((b.closedAt || 0) > (a.closedAt || 0) ? b : a));
  return { repo: last.repo, number: last.number, url: last.url || '', at: last.closedAt || null, count: use.length };
}
