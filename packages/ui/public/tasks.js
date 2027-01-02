/**
 * Tasks — conversations tied to Jira tasks (see core/tasks.js).
 *
 *  - the "Tasks" layout: routines row, one group per task (head line sticky,
 *    PRs + next step under it), finished tasks folded, No task last;
 *  - the task chip / Link button on rows in every layout, and its menu;
 *  - the Link dialog and Task settings.
 *
 * Task-level data (Jira status, PRs, next step, routines) comes from
 * GET /api/tasks; rows are the ones app.js builds (buildRow), so open, star,
 * delete and live status work exactly as in Folders / Recent.
 */

import { createSettingsTabs, TAB_NAMES } from './settingsTabs.js';
import { createStaging } from './staging.js';
import { createDeploys, when as whenShort } from './deploys.js';
import { createProgress } from './progress.js';
import { createPosts } from './posts.js';
import { createBatch } from './batch.js';
import { dueChip, dueOptions, matchesDue, dueLabel } from './due.js';

const SOURCE_NOTE = {
  linked: 'linked by you',
  rename: 'via /rename',
  command: 'via its first command',
  prompt: 'guessed from the first prompt',
  aiTitle: 'guessed from the AI title',
};

const folderBase = (p) => String(p || '').split(/[\\/]+/).filter(Boolean).pop() || String(p || '');

/**
 * @param {Object} ctx  helpers from app.js
 */
export function createTasks(ctx) {
  const { api, el, icon, toast, timeAgo } = ctx;
  const $ = (id) => document.getElementById(id); // resolved now, while still in the page
  /** @type {any} last /api/tasks answer */
  let info = null;
  let loading = null;
  let showFinished = false;
  let openMenu = null;
  /** PRs (`owner/repo#n`, lower-case) with GitHub activity not read yet (activity.js): a blue dot. */
  let unreadPrs = new Set();
  const prRefOf = (p) => `${String(p.repo).toLowerCase()}#${p.number}`;
  /** PR details: the open PRs the user folded (true) or unfolded (false), by URL, until the page reloads. */
  const ppFolded = new Map();
  /** After a size change inside the PR details: place it again, unless its frame is fixed (`fixPopFrame`). */
  const refitPop = () => { if (openMenu && !openMenu.menu.dataset.fold) fitMenu(openMenu.menu); };
  /** Routine chips in the Routines row (one less in a narrow list, see CSS). */
  const ROUTINE_CHIPS = 4;

  const $count = $('tasks-count');
  const $sync = $('jira-sync');
  const $syncText = $('jira-sync-text');
  const $settingsBtn = $('task-settings');

  // ---------------------------------------------------------------- data

  /**
   * Fetch /api/tasks. `key`: one task's session just went idle (refresh it
   * now); `force`: Settings changed.
   */
  let soonAgain = 0;
  function load(opts = {}) {
    if (loading && !opts.force && !opts.key && !opts.queue && !opts.now) return loading;
    // now: what the agent has read so far, without waiting for the rest
    const qs = opts.now ? '?now=1' : opts.force ? '?force=1' : opts.key ? `?refresh=${encodeURIComponent(opts.key)}` : opts.queue ? '?queue=1' : '';
    const p = api(`/api/tasks${qs}`)
      .then((d) => {
        info = d;
        paintChrome();
        // The staging sheet or the Jira comments are being read (a few
        // seconds): ask again for them.
        clearTimeout(soonAgain);
        if ((d.staging && d.staging.refreshing) || (d.comments && d.comments.reading) || (d.deploys && d.deploys.refreshing)) soonAgain = setTimeout(() => { if (!document.hidden) load().then(() => { if (!openMenu) ctx.rerenderIfTasks(); }); }, 4000);
        return d;
      })
      .catch(() => info)
      .finally(() => { if (loading === p) loading = null; });
    loading = p;
    return p;
  }

  const rollupOf = (key) => (info && info.rollup && info.rollup[key]) || key;
  const taskInfo = (rk) => (info && info.tasks && info.tasks[rk]) || null;
  const issueOf = (key) => {
    const t = taskInfo(key);
    if (t && t.issue && t.issue.key === key) return t.issue;
    return t ? t.issue : null;
  };
  const jiraUrl = (key) => (info && info.jiraSite ? `${info.jiraSite}/browse/${encodeURIComponent(key)}` : null);

  function paintChrome() {
    const n = info ? info.actionable : 0;
    $count.textContent = String(n);
    $count.hidden = !n;
    const jira = info && info.configured && info.configured.jira;
    // PRs that couldn't be read (gh signed out of the account in Task
    // settings…): the last list is kept, the label says from when.
    const g = (info && info.github) || {};
    const ghErr = !!(info && info.configured && info.configured.github && g.error);
    const quiet = !!(info && info.quiet && info.quiet.on);
    $sync.hidden = !jira && !ghErr;
    $('jira-sync-icon').setAttribute('href', quiet ? '#i-moon' : '#i-ticket');
    if (ctx.quiet) ctx.quiet().paint(info);
    const j = (info && info.jira) || {};
    if (quiet) {
      $syncText.textContent = 'Quiet';
      $sync.classList.remove('err');
      $sync.title = `Quiet mode: csm reads nothing by itself${j.at ? ` (Jira was read ${new Date(j.at).toLocaleString()})` : ''} — click for Task settings`;
    } else if (jira && j.error) {
      $syncText.textContent = 'Jira · error';
      $sync.classList.add('err');
      $sync.title = `Jira: ${j.error} — click for Task settings`;
    } else if (ghErr) {
      const at = g.okAt ? new Date(g.okAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : null;
      $syncText.textContent = at ? `PRs from ${at}` : 'PRs · error';
      $sync.classList.add('err');
      $sync.title = `Pull requests: ${g.error}${at ? ` — the ones read at ${at} are shown` : ''} — click for Task settings`;
    } else if (jira) {
      $syncText.textContent = j.at ? `Jira · ${timeAgo(j.at)}` : 'Jira · no token';
      $sync.classList.remove('err');
      $sync.title = j.at ? `Jira statuses read ${new Date(j.at).toLocaleTimeString()} — click for Task settings` : 'Add a Jira API token in Task settings to see statuses';
    }
  }

  // ------------------------------------------------------------ pieces

  function statusKind(issue) {
    if (!issue || !issue.status) return 'todo';
    const s = issue.status.toLowerCase();
    const has = (list) => Array.isArray(list) && list.some((x) => x.toLowerCase() === s);
    const k = (info && info.statusKinds) || {};
    if (has(info && info.finishedStatuses)) return 'done';
    if (has(k.ready)) return 'ready';
    if (has(k.inReview)) return 'review';
    if (has(k.merged)) return 'merged';
    if (has(k.inProgress)) return 'progress';
    if (issue.statusCategory === 'done') return 'done';
    if (issue.statusCategory === 'indeterminate') return 'progress';
    return 'todo';
  }

  function pill(issue) {
    const p = el('span', `st st-${statusKind(issue)}`, issue.status);
    p.title = `Jira status: ${issue.status}`;
    return p;
  }

  // ------------------------------------------------------------ in master
  // A conversation whose work is in master: the PR to master of its task (in
  // the repo it worked in, else every one of the task) is merged. The agent
  // decides (sure keys only); here it is shown and filtered on.

  /** The release branch's name (Task settings), "master" by default. */
  const masterName = () => (info && info.prRules && info.prRules.master) || 'master';
  /** The merged PR that puts this conversation's work in master, or null. */
  const inMasterOf = (s) => (info && info.inMaster && info.inMaster[s.id]) || null;

  /**
   * The "in master" badge: outlined, so it never reads as the Jira status
   * "Merged" (a filled pill, often meaning merged into develop).
   * @param {{ repo: string, number: number, at: number|null, count: number }} m
   * @param {'session'|'task'} scope
   */
  function inMasterBadge(m, scope) {
    const b = el('span', 'in-master');
    b.append(icon('git-merge'), el('span', null, `in ${masterName()}`));
    const pr = `${m.repo.split('/').pop()} #${m.number}`;
    const when = m.at ? `, merged ${whenLabel(m.at)}` : '';
    b.title = scope === 'task'
      ? `Every PR to ${masterName()} of this task is merged (${m.count === 1 ? pr : `${m.count} PRs, the last ${pr}`}${when})`
      : `${pr} → ${masterName()}${when}. The work of this conversation is in ${masterName()}.`;
    return b;
  }

  /** Comments on an open PR not answered yet: unresolved threads + reviews / comments since the user's last reply. */
  const toAnswer = (p) => (p.unresolved || 0) + ((p.toAnswer && p.toAnswer.length) || 0);
  const isApproved = (p) => p.reviewDecision === 'APPROVED' || !!(p.isDraft && p.approvedBy && p.approvedBy.length);
  /** "Approved (2)": how many people's approvals GitHub still counts (none known → just "Approved"). */
  const approvedText = (p) => {
    const c = (p.approvedBy || []).length;
    return c ? `Approved (${c})` : 'Approved';
  };
  const prName = (p) => `${p.repo.split('/').pop()} #${p.number}`;
  /**
   * An open PR to master, out of draft, not approved, without a skipped
   * label: someone has to review it. `asked`: when the user last asked
   * (null = never); `answered`: someone reviewed / commented since.
   */
  function reviewWait(p) {
    const r = (info && info.prRules) || {};
    if (p.state !== 'OPEN' || p.isDraft || isApproved(p) || (r.master && p.base !== r.master)) return null;
    const skip = (r.skipLabels || []).map((l) => l.toLowerCase());
    if ((p.labels || []).some((l) => skip.includes(String(l).toLowerCase()))) return null;
    const asks = p.asks || [];
    const asked = asks.length ? asks[asks.length - 1].at : null;
    return { n: asks.length, asked, answered: asked ? p.lastOtherAt > asked : !!p.lastOtherAt };
  }

  function prKind(p) {
    if (p.state === 'MERGED') return { cls: 'merged', icon: 'git-merge', label: 'Merged' };
    if (p.state === 'CLOSED') return { cls: 'draft', icon: 'git-pull-request', label: 'Closed' };
    const n = toAnswer(p);
    if (p.reviewDecision === 'CHANGES_REQUESTED' || n > 0) {
      const parts = [];
      if (p.reviewDecision === 'CHANGES_REQUESTED') parts.push('Changes requested');
      if (n > 0) parts.push(`${n} to answer`);
      return { cls: 'changes', icon: 'git-pull-request', label: parts.join(' · ') };
    }
    const dismissed = p.dismissed && p.dismissed.by && p.dismissed.by.length;
    if (p.isDraft) {
      return { cls: 'draft', icon: 'git-pull-request-draft', label: isApproved(p) ? `Draft · ${approvedText(p)}` : dismissed ? 'Draft · Approval dismissed' : 'Draft' };
    }
    if (p.reviewDecision === 'APPROVED') return { cls: 'approved', icon: 'git-pull-request', label: approvedText(p) };
    if (dismissed) return { cls: 'dismissed', icon: 'git-pull-request', label: 'Approval dismissed' };
    const w = reviewWait(p);
    if (w && w.n && !w.answered) return { cls: 'open', icon: 'git-pull-request', label: `Open · ${posts.on() ? 'posted' : 'asked'} ${w.n}×` };
    return { cls: 'open', icon: 'git-pull-request', label: 'Open' };
  }

  /** GitHub activity not read yet on a PR (the bell's popup has it). */
  function newDot() {
    const d = el('span', 'gh-new');
    d.title = 'New GitHub activity: see the bell';
    return d;
  }

  const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  /** "Fri 11 Dec 17:19" (local); today → "today at 09:13". */
  function whenLabel(ms) {
    const d = new Date(ms);
    if (d.toDateString() === new Date().toDateString()) return `today at ${hhmm(ms)}`;
    return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${hhmm(ms)}`;
  }
  const names = (list) => {
    const out = [];
    list.forEach((n, i) => { if (i) out.push(i === list.length - 1 ? ' and ' : ', '); out.push(el('b', null, n)); });
    return out;
  };
  /** An https link that opens in the browser (GitHub only). */
  function extLink(url, text, cls = '') {
    const a = el('a', cls, text);
    if (/^https:\/\/github\.com\//.test(url || '')) { a.href = url; a.target = '_blank'; a.rel = 'noopener'; }
    return a;
  }

  /**
   * The PR details: every open PR with its state, who approved, what is not
   * answered yet (with the comment and a link), and how often a review was
   * asked for, with "Asked again" for a request made outside csm. Merged
   * ones folded. Opened from the PR summary chip.
   */
  function prPop(g) {
    const prs = g.t.prs;
    const pop = el('div', 'pr-pop');
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', `Pull requests of ${g.rk}`);
    pop.addEventListener('click', (e) => e.stopPropagation());
    const open = prs.filter((p) => p.state === 'OPEN');
    const closed = prs.filter((p) => p.state !== 'OPEN').sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
    const head = el('div', 'pp-head');
    if (open.length > 1) {
      // Several repos, each with its comments: every open PR folds (below).
      const repos = new Set(open.map((p) => String(p.repo).toLowerCase())).size;
      head.append(icon('git-pull-request'), el('b', null, `${open.length} open PRs`), el('span', null, `· ${repos} repo${repos === 1 ? '' : 's'}`));
    } else {
      head.append(icon('git-pull-request'), el('b', null, `${prs.length} PR${prs.length === 1 ? '' : 's'}`));
    }
    const via = (prs.find((p) => p.via) || {}).via;
    if (via) {
      const v = el('span', 'pp-via', `· via ${via}`);
      v.title = `No PR names ${g.rk}. These are the PRs of ${via}, the branch its conversation worked on.`;
      head.append(v);
    }
    head.append(el('span', 'grow'));
    const all = open.length > 1 ? el('button', 'pp-all') : null;
    if (all) {
      all.type = 'button';
      head.append(all);
    }
    const okAt = info && info.github && info.github.okAt;
    if (okAt) {
      const chatAt = posts.readAt();
      const r = el('span', null, `read ${hhmm(okAt)}`);
      r.title = `Read from GitHub at ${hhmm(okAt)}${chatAt ? `, from the chat at ${hhmm(chatAt)}` : ''}; again every few minutes, and when a conversation of the task goes idle`;
      if (all) head.append(el('span', null, '·'));
      head.append(r);
    }
    pop.append(head);

    if (open.length) {
      pop.append(el('div', 'pp-sec', `Open · ${open.length}`));
      const folds = [];
      const relabel = () => {
        const any = folds.some((x) => x.folded());
        all.textContent = any ? 'Expand all' : 'Collapse all';
        all.title = any ? 'Show every PR in full' : 'Fold every PR to one line';
      };
      // The popup's frame is fixed while it is open (fixPopFrame): folding
      // changes what scrolls inside it, never its size or its place.
      const changed = relabel;
      for (const p of open) {
        const box = ppOpen(p);
        if (all) folds.push(ppFoldable(box, p, changed));
        pop.append(box);
      }
      if (all) {
        pop.dataset.fold = '1';
        relabel();
        all.addEventListener('click', () => {
          const unfold = folds.some((x) => x.folded());
          for (const x of folds) x.set(!unfold);
          pop.scrollTop = 0;
          changed();
        });
      }
    }
    if (closed.length) {
      const list = el('div', 'pp-closed');
      for (const p of closed) list.append(ppClosed(p));
      if (open.length) {
        const fold = el('div', 'pp-fold');
        const bases = {};
        for (const p of closed.filter((x) => x.state === 'MERGED')) bases[p.base] = (bases[p.base] || 0) + 1;
        const nMerged = closed.filter((x) => x.state === 'MERGED').length;
        const parts = Object.entries(bases).map(([b, n]) => `${n} to ${b}`).join(', ');
        const nClosed = closed.length - nMerged;
        fold.append(icon('git-merge'), el('span', null, `${nMerged ? `${nMerged} merged${parts ? `: ${parts}` : ''}` : ''}${nMerged && nClosed ? ' · ' : ''}${nClosed ? `${nClosed} closed` : ''}`));
        const show = el('button', 'pp-mini');
        show.type = 'button';
        show.append(icon('chevron-down'), el('span', null, 'Show'));
        list.hidden = true;
        show.addEventListener('click', () => {
          list.hidden = !list.hidden;
          show.lastChild.textContent = list.hidden ? 'Show' : 'Hide';
          refitPop();
        });
        fold.append(show);
        pop.append(fold, list);
      } else {
        pop.append(el('div', 'pp-sec', `${closed.some((p) => p.state === 'MERGED') ? 'Merged' : 'Closed'} · ${closed.length}`), list);
      }
    }
    const foot = el('div', 'pp-foot');
    const single = prs.length === 1 ? prs[0] : null;
    const searchKey = via ? (via.match(/[A-Z][A-Z0-9]+-\d+/) || [g.rk])[0] : g.rk;
    const url = single ? single.url : `https://github.com/pulls?q=${encodeURIComponent(`is:pr author:@me ${searchKey}`)}`;
    const l = extLink(url, '');
    l.append(icon('external-link'), el('span', null, single ? ` ${prName(single)} on GitHub` : ` ${searchKey} PRs on GitHub`));
    foot.append(l, el('span', 'grow'), el('span', null, 'Esc to close'));
    pop.append(foot);
    return pop;
  }

  /** An open PR that needs the user: comments to answer, changes asked for, an approval dismissed. */
  function needsYou(p) {
    return toAnswer(p) > 0 || p.reviewDecision === 'CHANGES_REQUESTED'
      || !!(!isApproved(p) && p.dismissed && p.dismissed.by && p.dismissed.by.length);
  }

  /**
   * Several open PRs (a task in several repos, each with its comments): each
   * one folds to its top line + a summary. Folded at first unless it needs
   * the user; what the user folds / unfolds is kept (`ppFolded`).
   * @returns {{ folded: () => boolean, set: (folded: boolean) => void }}
   */
  function ppFoldable(box, p, onChange) {
    box.classList.add('fx');
    const top = box.firstChild;
    const body = el('div', 'pp-body');
    while (top.nextSibling) body.append(top.nextSibling);
    const sum = ppSummary(p);
    box.append(sum, body);
    const tg = el('button', 'pp-tg');
    tg.type = 'button';
    tg.append(icon('chevron-down'));
    top.append(tg);
    const key = p.url || prRefOf(p);
    const set = (folded) => {
      body.hidden = folded;
      sum.hidden = !folded;
      box.classList.toggle('folded', folded);
      tg.setAttribute('aria-expanded', String(!folded));
      tg.title = folded ? 'Show its reviews, comments and requests' : 'Fold it to one line';
    };
    set(ppFolded.has(key) ? ppFolded.get(key) : !needsYou(p));
    // The whole top line toggles; its links (the PR's name, ↗) still open GitHub.
    top.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      const folded = !body.hidden;
      ppFolded.set(key, folded);
      // The line just clicked stays under the pointer: when it was stuck at
      // the top of a long PR, folding puts it back in its place, above.
      const scroller = box.closest('.pr-pop');
      const y = top.getBoundingClientRect().top;
      set(folded);
      if (scroller) scroller.scrollTop += top.getBoundingClientRect().top - y;
      onChange();
    });
    return { folded: () => body.hidden, set: (folded) => { ppFolded.set(key, folded); set(folded); } };
  }

  /** A folded PR's one line: approvals, comments (what is to answer), review requests. */
  function ppSummary(p) {
    const n = toAnswer(p);
    const list = Array.isArray(p.discussion) ? p.discussion : [];
    const plural = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    const approvedBy = p.approvedBy || [];
    const dismissed = !isApproved(p) && p.dismissed && p.dismissed.by && p.dismissed.by.length;
    const span = el('span');
    let cls = '';
    let ic = 'user-check';
    if (n) {
      cls = 'blk';
      ic = 'circle-alert';
      const other = list.filter((c) => !c.blocking).length;
      span.append(el('span', 'x', `${n} to answer`), other ? ` · ${plural(other, 'other comment')}` : '');
    } else {
      if (p.reviewDecision === 'CHANGES_REQUESTED') {
        cls = 'blk';
        ic = 'circle-alert';
        span.append(el('span', 'x', 'Changes requested'));
      } else if (dismissed) {
        cls = 'warn';
        ic = 'circle-alert';
        span.append(el('span', 'w', 'Approval dismissed'));
      } else if (isApproved(p)) {
        cls = 'ok';
        const a = el('span', 'a', approvedBy.length ? 'Approved by ' : 'Approved');
        a.append(...names(approvedBy));
        span.append(a);
      } else {
        span.append(list.length ? 'No approval yet' : 'No review yet');
      }
      const calm = !cls || cls === 'ok';
      span.append(list.length ? ` · ${plural(list.length, 'comment')}${calm ? ', nothing to answer' : ''}` : ' · no comments');
    }
    const asks = (p.asks || []).length;
    if (asks) span.append(` · ${posts.on() ? 'posted' : 'asked'} ${asks}×`);
    else if (posts.on() && posts.counts(p) && !p.isDraft && info.chat.ok) span.append(' · ', el('span', 'w', 'not posted'));
    const line = el('div', `pp-sum${cls ? ` ${cls}` : ''}`);
    line.append(icon(ic), span);
    line.title = span.textContent;
    return line;
  }

  function ppTop(p, states) {
    const top = el('div', 'pp-top');
    top.append(icon(prKind(p).icon));
    const name = extLink(p.url, prName(p), 'pp-name');
    name.title = `${p.repo} #${p.number}: ${p.title || ''}\n${p.head} → ${p.base}`;
    top.append(name, el('span', 'base', `→ ${p.base}`), el('span', 'grow'));
    for (const [cls, label] of states) top.append(el('span', `pp-state s-${cls}`, label));
    const ext = extLink(p.url, '', 'pp-ext');
    ext.title = 'Open on GitHub';
    ext.append(icon('external-link'));
    top.append(ext);
    return top;
  }

  function ppLine(cls, iconName, ...parts) {
    const line = el('div', `pp-line ${cls}`);
    const span = el('span');
    span.append(...parts.map((x) => (typeof x === 'string' ? document.createTextNode(x) : x)));
    line.append(icon(iconName), span);
    return line;
  }

  function ppOpen(p) {
    const box = el('div', 'pp-pr');
    const states = [];
    const n = toAnswer(p);
    const dismissed = !isApproved(p) && p.dismissed && p.dismissed.by && p.dismissed.by.length ? p.dismissed : null;
    if (p.isDraft) states.push(['draft', 'Draft']);
    if (isApproved(p)) states.push(['approved', approvedText(p)]);
    if (dismissed) states.push(['dismissed', 'Approval dismissed']);
    if (p.reviewDecision === 'CHANGES_REQUESTED') states.push(['answer', 'Changes requested']);
    if (n) states.push(['answer', `${n} to answer`]);
    if (!states.length) states.push(['open', 'Open']);
    box.append(ppTop(p, states));
    const approvedBy = p.approvedBy || [];
    if (approvedBy.length) {
      box.append(ppLine('ok', 'user-check', 'Approved by ', ...names(approvedBy), n ? '' : ' · nothing to answer'));
      // Still counted by GitHub, but given before the last push (a rebase
      // that left the diff as it was, or a repo that keeps stale approvals).
      const old = (p.approvedBefore || []).filter((a) => approvedBy.includes(a.by));
      if (old.length && p.pushedAt) {
        const line = old.length === 1
          ? ppLine('old', 'history', el('b', null, old[0].by), ` approved ${whenLabel(old[0].at)}, before the last push (${whenLabel(p.pushedAt)})`)
          : ppLine('old', 'history', ...names(old.map((a) => a.by)), ` approved before the last push (${whenLabel(p.pushedAt)})`);
        line.title = `${old.map((a) => `${a.by}: approved ${whenLabel(a.at)}`).join('\n')}\nLast push: ${whenLabel(p.pushedAt)}\nGitHub still counts ${old.length === 1 ? 'this approval' : 'these approvals'}.`;
        box.append(line);
      }
    } else if (p.reviewDecision === 'APPROVED') {
      box.append(ppLine('ok', 'user-check', 'Approved', n ? '' : ' · nothing to answer'));
    }
    if (dismissed) {
      box.append(ppLine('warn', 'circle-alert', `A push${dismissed.at ? ` ${whenLabel(dismissed.at)}` : ''} dismissed the approval of `, ...names(dismissed.by),
        `. ${dismissed.by.length === 1 ? 'It needs' : 'They need'} to approve again.`));
    }
    const approved = approvedBy.length || p.reviewDecision === 'APPROVED';
    if (!approved && !dismissed) {
      box.append(ppLine('', 'user-check', 'No approval yet', p.requested ? ` · review requested from ${p.requested} ${p.requested === 1 ? 'person' : 'people'}` : ''));
    }
    ppComments(box, p, n, approved);
    box.append(...askLine(p));
    return box;
  }

  /** Comments shown under "Other comments" before "+N more". */
  const OTHER_SHOWN = 3;

  /**
   * Every comment of an open PR (`p.discussion`, newest first): those that
   * block the merge under "Blocking" (all of them), the rest under "Other
   * comments", each tagged and linked to its reply.
   */
  function ppComments(box, p, n, approved) {
    // An agent without `discussion` (none so far) still has toAnswer.
    const list = Array.isArray(p.discussion) ? p.discussion
      : (p.toAnswer || []).map((c) => ({ ...c, st: 'blk', blocking: true, reply: null }));
    const blocking = list.filter((c) => c.blocking);
    const other = list.filter((c) => !c.blocking);
    if (blocking.length) {
      box.append(ppGrp(`Blocking · ${n || blocking.length}`, true));
      for (const c of blocking) box.append(ppCm(c));
    } else if (!n && list.length && !approved) {
      box.append(ppLine('ok', 'circle-check', 'Nothing to answer · nothing blocks the merge'));
    }
    // Threads past the 100 GitHub sends (or none sent): still counted.
    const shownThreads = list.reduce((k, c) => k + (c.kind === 'thread' && c.st === 'blk' ? 1 : 0)
      + (c.threads || []).filter((t) => t.st === 'blk').length, 0);
    const more = (p.unresolved || 0) - shownThreads;
    if (more > 0) {
      box.append(ppLine('err', 'message-circle', `${more} ${shownThreads ? 'more ' : ''}unresolved review thread${more === 1 ? '' : 's'} `, extLink(`${p.url}/files`, 'Open ↗')));
    }
    if (other.length) {
      box.append(ppGrp(`Other comments · ${other.length}`, false));
      const rest = [];
      other.forEach((c, i) => { const card = ppCm(c); if (i >= OTHER_SHOWN) { card.hidden = true; rest.push(card); } box.append(card); });
      if (rest.length) {
        const b = el('button', 'pp-mini pp-more');
        b.type = 'button';
        b.append(icon('chevron-down'), el('span', null, `+${rest.length} more`));
        b.addEventListener('click', () => {
          for (const card of rest) card.hidden = false;
          b.remove();
          refitPop();
        });
        box.append(b);
      }
    } else if (!list.length && !n && !approved) {
      box.append(ppLine('', 'message-circle', 'No comments'));
    }
  }

  function ppGrp(label, blk) {
    const g = el('div', `pp-grp${blk ? ' blk' : ''}`);
    g.append(icon(blk ? 'circle-alert' : 'message-circle'), document.createTextNode(label));
    return g;
  }

  /** "today 16:03" / "16 Dec 16:03": short enough for a comment's head line. */
  function dayTime(ms) {
    const d = new Date(ms);
    if (d.toDateString() === new Date().toDateString()) return `today ${hhmm(ms)}`;
    return `${d.getDate()} ${MONTHS[d.getMonth()]} ${hhmm(ms)}`;
  }

  const CM_KIND = { review: 'review', comment: 'comment', approval: 'approval', dismissed: 'dismissed review' };
  const CM_ICON = { review: 'message-circle', comment: 'message-circle', approval: 'user-check', dismissed: 'user-check' };

  /** A comment's tag and why (its tooltip). */
  function cmTag(c) {
    const thread = c.kind === 'thread';
    if (c.st === 'blk') {
      return thread
        ? ['Unresolved', 'Not resolved yet: a repo that requires resolved conversations holds the merge until it is']
        : ['Not answered', 'A review with comments: answer it (a comment or a review of yours) before the merge'];
    }
    if (c.st === 'done') {
      return thread
        ? ['Resolved', c.resolvedBy ? `Resolved by ${c.resolvedBy}` : 'Resolved']
        : ['Answered', 'You commented or reviewed after it'];
    }
    return ['No answer needed', c.kind === 'comment'
      ? 'A comment in the Conversation tab: GitHub never holds the merge on one'
      : 'A note that came with the review: nothing to answer'];
  }

  /** One comment (or review thread) of a PR: who, when, tag, link, the text, and its reply. */
  function ppCm(c, nested = false) {
    const thread = c.kind === 'thread';
    const card = el('div', `pp-cm ${c.st}`);
    const top = el('div', 'pp-cm-top');
    if (thread) {
      const loc = el('span', 'loc', c.loc || 'review thread');
      loc.title = c.path || '';
      top.append(icon('file-code'), loc);
      if (!nested) {
        const meta = el('span', 'meta', ` · ${c.by} · ${dayTime(c.at)}`);
        meta.title = `${c.by} · ${whenLabel(c.at)}`;
        top.append(meta);
      }
    } else {
      const meta = el('span', 'meta', ` · ${CM_KIND[c.kind] || c.kind} · ${dayTime(c.at)}`);
      meta.title = `${CM_KIND[c.kind] || c.kind} · ${whenLabel(c.at)}`;
      top.append(icon(c.st === 'done' ? 'circle-check' : CM_ICON[c.kind] || 'message-circle'), el('b', null, c.by), meta);
    }
    const [label, why] = cmTag(c);
    const tag = el('span', `pp-tag t-${c.st}`, label);
    tag.title = why;
    const ext = extLink(c.url, '', 'pp-ext');
    ext.title = `Open this ${thread ? 'thread' : CM_KIND[c.kind] || 'comment'} on GitHub`;
    ext.append(icon('external-link'));
    top.append(el('span', 'grow'), tag, ext);
    const q = el('span', 'pp-quote', c.text || '(no text)');
    q.title = c.text || '';
    card.append(top, q);
    if (c.reply) card.append(ppReply(c));
    for (const t of c.threads || []) card.append(ppCm(t, true));
    return card;
  }

  /** ↳ the reply: a thread's last comment, else the user's next comment / review. */
  function ppReply(c) {
    const r = c.reply;
    const line = el('div', 'pp-reply');
    const span = el('span');
    if (c.kind === 'thread') {
      span.append(el('b', null, r.by), ` replied${r.at ? ` · ${dayTime(r.at)}` : ''}`);
      if (c.replies > 1) span.append(` · ${c.replies} replies`);
      if (c.resolvedBy) span.append(` · resolved by ${c.resolvedBy}`);
    } else {
      span.append(el('b', null, r.kind === 'comment' ? 'Your comment' : 'Your review'), r.at ? ` · ${dayTime(r.at)}` : '');
    }
    span.title = span.textContent;
    const ext = extLink(r.url, '', 'pp-ext');
    ext.title = c.kind === 'thread' ? 'Open the reply on GitHub' : 'Open your answer on GitHub';
    ext.append(icon('external-link'));
    line.append(icon('corner-down-right'), span, ext);
    return line;
  }

  /** How often a review was asked for, with "Asked again" (a request made outside csm). */
  function askLine(p) {
    const asks = p.asks || [];
    const last = asks[asks.length - 1];
    const parts = asks.length
      ? ['Asked for review ', el('b', null, `${asks.length}×`), ` · ${whenLabel(last.at)}${last.to ? ` · ${last.to}` : ''}`]
      : ['No review request recorded'];
    // The team chat is set up: every request with its thread and conversation below.
    if (posts.on() && !asks.length && !posts.counts(p)) return [];
    const list = posts.list(p);
    if (posts.on()) parts.splice(0, parts.length, ...(asks.length ? ['Posted for review ', el('b', null, `${asks.length}×`)] : ['Not posted for review']));
    const line = ppLine('ask', 'send', ...parts);
    if (asks.length > 1 && !posts.on()) line.title = asks.map((a) => `${whenLabel(a.at)}${a.to ? ` · ${a.to}` : ''}`).join('\n');
    const b = el('button', 'pp-mini');
    b.type = 'button';
    b.append(icon('plus'), el('span', null, posts.on() ? 'Asked elsewhere' : 'Asked again'));
    b.title = 'You asked for a review some other way (a direct message, a call): count it';
    b.addEventListener('click', () => markAsked(p, b));
    line.append(b);
    if (!list) return [line];
    return [line, list];
  }

  async function markAsked(p, b) {
    b.disabled = true;
    try {
      const r = await api('/api/pr/asked', { method: 'POST', body: JSON.stringify({ repo: p.repo, number: p.number }) });
      const name = prName(p);
      toast(`Counted a review request for ${name}.`, 'ok', {
        label: 'Undo',
        fn: async () => {
          try {
            await api('/api/pr/asked', { method: 'POST', body: JSON.stringify({ repo: p.repo, number: p.number, cancel: r.at }) });
            toast(`${name}: request taken back.`, 'ok');
          } catch (err) {
            toast(`Couldn't undo it: ${err.message}`, 'err');
          }
          await load();
          ctx.rerender();
        },
      });
      closeMenu();
      await load();
      ctx.rerender();
    } catch (err) {
      toast(`Couldn't count it: ${err.message}`, 'err');
      b.disabled = false;
    }
  }

  function ppClosed(p) {
    const box = el('div', 'pp-pr closed');
    const k = prKind(p);
    box.append(ppTop(p, [[p.state === 'MERGED' ? 'merged' : 'draft', k.label]]));
    if (p.closedAt) box.lastChild.insertBefore(el('span', 'pp-when', whenLabel(p.closedAt)), box.lastChild.querySelector('.pp-state'));
    return box;
  }

  /**
   * A PR details popup whose PRs fold: its height is fixed once, at what it
   * needs with every PR unfolded and every comment shown (capped by its
   * max-height), so folding / unfolding / "+N more" never resizes it — and
   * fitMenu places it once, never flipping it above / below its chip. It
   * used to follow its content: each fold resized it and fitMenu placed it
   * again (above the chip it grew upward, and it could jump below it).
   * The merged / closed list is left out: shown, it scrolls inside.
   * The height is also kept to the room beside its chip (in the widget,
   * the card's), or the card cut its bottom off where nothing scrolls to.
   */
  function fixPopFrame(pop) {
    const shown = [...pop.querySelectorAll('[hidden]')].filter((x) => !x.classList.contains('pp-sum') && !x.closest('.pp-closed'));
    const sums = [...pop.querySelectorAll('.pp-sum:not([hidden])')];
    for (const x of shown) x.hidden = false;
    for (const x of sums) x.hidden = true;
    const cs = pop.ownerDocument.defaultView.getComputedStyle(pop);
    const h = pop.scrollHeight + parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth); // border-box
    for (const x of shown) x.hidden = true;
    for (const x of sums) x.hidden = false;
    const doc = pop.ownerDocument;
    const win = doc.defaultView;
    const box = doc.body.classList.contains('widget') ? doc.body.getBoundingClientRect() : { top: 0, bottom: win.innerHeight };
    const a = pop.parentElement.getBoundingClientRect();
    const below = box.bottom - 8 - (a.bottom + 6); // fitMenu's PAD and the 6px gap
    const above = a.top - 6 - (box.top + 8);
    const want = Math.min(h, parseFloat(cs.maxHeight) || h);
    // fitMenu then opens it above the chip only when it doesn't fit below.
    pop.style.height = `${Math.floor(Math.min(want, want > below && above > below ? above : Math.max(below, 0) || want))}px`;
    // Each PR's top line sticks under the popup's head while its comments scroll.
    const head = pop.querySelector('.pp-head');
    if (head) pop.style.setProperty('--pp-head-h', `${head.offsetHeight}px`);
  }

  /** Open (or close) the popup of a chip in a task's head: the PR details, its staging rows. */
  function togglePop(btn, build) {
    const same = openMenu && openMenu.chip === btn;
    closeMenu();
    if (same) return;
    const menu = build();
    btn.parentElement.append(menu);
    if (menu.dataset.fold) fixPopFrame(menu);
    btn.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    const doc = btn.ownerDocument;
    const onDoc = (e) => { if (!menu.contains(e.target) && !btn.contains(e.target)) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); btn.focus(); } };
    doc.addEventListener('click', onDoc, true);
    doc.addEventListener('keydown', onKey, true);
    openMenu = { menu, chip: btn, doc, onDoc, onKey };
    fitMenu(menu);
  }

  /** The team's staging sheet: the STG chip, its popup, next step and dialogs. */
  const staging = createStaging({
    api, el, icon, toast, load, closeMenu,
    info: () => info || {},
    rerender: () => ctx.rerender(),
    menuOpen: () => !!(openMenu && openMenu.menu.isConnected),
    openPop: togglePop,
    overlay: $('stg-overlay'),
  });

  /** Deploys: the DEV / STG / PROD line under the PR chips, its popup, the filter. */
  const deploys = createDeploys({
    api, el, icon, toast, load, closeMenu,
    info: () => info || {},
    rerender: () => ctx.rerender(),
    openPop: togglePop,
    master: () => masterName(),
  });

  /** Review posts in the team chat: the lines in a PR's details, the filter. */
  const posts = createPosts({
    el, icon,
    info: () => info,
    when: whenLabel,
    master: () => masterName(),
    openSession: (x) => {
      closeMenu();
      ctx.doOpen(ctx.allSessions().find((y) => y.id === x.id) || { id: x.id, projectSlug: x.slug, title: x.title, cwdExists: true });
    },
  });

  /** Where each task is (DEV / STG / PR / PROD): the bar, the line under it, its popup. */
  const progress = createProgress({
    el, icon, closeMenu,
    quiet: () => !!(info && info.quiet && info.quiet.on),
    openPop: togglePop,
    prPop: (g) => prPop(g),
    deployPop: (g) => (g.t && g.t.deploy && g.t.deploy.cells && g.t.deploy.cells.length ? deploys.pop(g) : null),
    hasDeploys: (g) => !!(g.t && g.t.deploy && g.t.deploy.cells && g.t.deploy.cells.length),
    sheet: (g) => staging.sheet(g),
    sheetRun: (g, b) => staging.run(g, b),
    runStep: (g, n, b) => runStep(g, n, b),
    jiraUrl: (key) => jiraUrl(key),
    when: (ms) => whenShort(ms),
    // GitHub activity not read yet on one of its PRs: a blue dot on the PR phase.
    unread: (g) => ((g.t && g.t.prs) || []).some((p) => unreadPrs.has(prRefOf(p))),
    newDot,
    // "Not needed" on the commits an environment lacks (or asked for again).
    skipCommits: async (g, c, undo) => {
      try {
        await api('/api/deploys/skip', { method: 'POST', body: JSON.stringify({ key: g.rk, branch: c.branch, undo }) });
        closeMenu();
        await load();
        ctx.rerender();
        toast(undo ? 'Asked for again.' : `Not asked for until ${g.rk} gets a new commit.`, 'ok');
      } catch (err) {
        toast(`Couldn't change it: ${err.message}`, 'err');
      }
    },
    // A Jira comment needs no answer (or does again): the list is read again.
    dismiss: async (id, undo) => {
      try {
        await api('/api/comments/dismiss', { method: 'POST', body: JSON.stringify({ id, undo }) });
        closeMenu();
        await load();
        ctx.rerender();
        toast(undo ? 'Counted as a question again.' : 'Marked: no answer needed.', 'ok');
      } catch (err) {
        toast(`Couldn't change it: ${err.message}`, 'err');
      }
    },
  });

  /** Select tasks: tick several cards, one action for all of them. */
  const batch = createBatch({
    api, el, icon, toast, load, closeMenu,
    info: () => info || {},
    rerender: () => ctx.rerender(),
    master: () => masterName(),
    openPop: togglePop,
    runStep: (g, n, b) => runStep(g, n, b),
    placement: () => ctx.placement(),
    placedWhere: () => ctx.placedWhere(),
    doneOpening: () => ctx.doneOpening(),
    skipPerms: () => ctx.skipPerms(),
    changed: (on) => { if (ctx.pickChanged) ctx.pickChanged(on); },
    overlay: $('batch-overlay'),
  });

  function miniBtn(cls, iconName, label, title, onClick) {
    const b = el('button', `mini-btn ${cls}`);
    b.type = 'button';
    b.append(icon(iconName));
    if (label) b.append(el('span', null, label));
    b.title = title;
    b.setAttribute('aria-label', title);
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(b); });
    return b;
  }

  // --------------------------------------------------------- row parts

  /**
   * Task bits in a row's meta line. `inTask`: the row sits in that task's
   * group (Tasks layout), so only what the group head doesn't say is shown.
   */
  function decorateMeta(meta, s, inTask) {
    const t = s.task;
    const wrap = el('span', 'chip-wrap');
    if (t && t.key) {
      const rk = rollupOf(t.key);
      if (inTask) {
        if (!t.sure) {
          // Chip and its two buttons first, the note last: on a narrow card the
          // note shortens (…) and the buttons stay put, clear of the open icon.
          const note = SOURCE_NOTE[t.source] || 'guessed';
          wrap.append(taskChip(s, t.key, rk, true));
          wrap.append(miniBtn('ok', 'check', 'Confirm', `Yes, this conversation is about ${t.key}`, (b) => confirmGuess(s, b)));
          wrap.append(miniBtn('no', 'x', '', `Not ${t.key} — move it to No task`, (b) => dismissGuess(s, b)));
          const src = el('span', 'key-src', note);
          src.title = `${t.key}: ${note}`;
          wrap.append(src);
        } else {
          if (t.key !== rk) wrap.append(taskChip(s, t.key, rk, false, true));
          const visible = [s.title, s.branch, s.taskBranch && s.taskBranch.name, s.cwd].some((x) => x && x.toUpperCase().includes(t.key));
          if (SOURCE_NOTE[t.source] && (!visible || t.source === 'linked')) wrap.append(el('span', 'key-src sure', SOURCE_NOTE[t.source]));
        }
      } else {
        wrap.append(taskChip(s, t.key, rk, !t.sure));
        const issue = issueOf(rk);
        if (t.sure && issue && issue.status) wrap.append(pill(issue));
      }
    }
    if (t && t.routine && (!t.key || !inTask)) {
      const r = info && info.routines.find((x) => x.id === t.routine);
      const tag = el('span', 'routine-tag');
      tag.append(icon('repeat'), el('span', null, r ? r.label : t.routine));
      tag.title = `Routine — started with ${s.firstCommand || 'its command'}`;
      wrap.append(tag);
    }
    const merged = inMasterOf(s);
    if (merged) wrap.append(inMasterBadge(merged, 'session'));
    if (t && t.source === 'multi') {
      const n = el('span', 'multi-note');
      n.append(icon('layers'), el('span', null, `${t.branchKeys} task branches · not filed`));
      n.title = 'This conversation sat on branches of several tasks, so it is not filed under any. Link it by hand if it belongs to one.';
      wrap.append(n);
    }
    if (wrap.childNodes.length) {
      const badge = meta.querySelector('.live-badge');
      if (badge) badge.after(wrap); else meta.prepend(wrap);
    }
  }

  /** The key chip; click → its menu. */
  function taskChip(s, key, rk, guess, subtask) {
    const c = el('button', `task-chip${guess ? ' guess' : ''}`);
    c.type = 'button';
    if (subtask) {
      c.append(icon('corner-left-up'), el('span', null, key), el('span', 'up', 'sub-task'));
      c.title = `${key} is a sub-task of ${rk}`;
    } else {
      c.append(icon('ticket'), el('span', null, guess ? `${key}?` : key));
      if (rk !== key) {
        const up = el('span', 'up');
        up.append(icon('corner-left-up'), el('span', null, rk));
        c.append(up);
      }
      c.title = guess ? `Guessed: ${key} (${SOURCE_NOTE[s.task.source] || ''}) — click to confirm or change` : `${key} — click for options`;
    }
    c.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleMenu(c, s, key, rk, guess);
    });
    return c;
  }

  /** "Link task" button on a row (shown on hover). */
  function linkButton(s) {
    const b = el('button', 'row-tag');
    b.type = 'button';
    b.title = s.task && s.task.key ? `Change the task of this conversation (${s.task.key})` : 'Link this conversation to a Jira task';
    b.setAttribute('aria-label', b.title);
    b.append(icon('link'));
    b.addEventListener('click', (e) => { e.stopPropagation(); openLink(s); });
    return b;
  }

  // ---------------------------------------------------------- chip menu

  /**
   * Keep an open chip menu inside what is visible: the card in the desktop
   * widget (the body, which clips and scrolls), else the window. It opens
   * below its chip from the chip's left edge; near the right edge it slides
   * left, near the bottom it opens upward when there is room above.
   * @param {HTMLElement} menu  absolutely placed in its chip's wrapper
   */
  function fitMenu(menu) {
    const doc = menu.ownerDocument;
    const win = doc.defaultView;
    const box = doc.body.classList.contains('widget')
      ? doc.body.getBoundingClientRect()
      : { left: 0, top: 0, right: doc.documentElement.clientWidth, bottom: win.innerHeight };
    const PAD = 8;
    menu.style.left = '';
    menu.style.top = '';
    menu.style.bottom = '';
    menu.style.maxWidth = '';
    menu.style.minWidth = '';
    const room = box.right - box.left - 2 * PAD;
    if (menu.offsetWidth > room) { menu.style.minWidth = '0'; menu.style.maxWidth = `${room}px`; }
    let r = menu.getBoundingClientRect();
    const over = r.right - (box.right - PAD);
    if (over > 0) menu.style.left = `${-Math.min(over, r.left - (box.left + PAD))}px`;
    r = menu.getBoundingClientRect();
    const anchor = menu.parentElement.getBoundingClientRect();
    if (r.bottom > box.bottom - PAD && anchor.top - r.height - 6 >= box.top + PAD) {
      menu.style.top = 'auto';
      menu.style.bottom = 'calc(100% + 6px)';
    }
  }

  function closeMenu() {
    if (!openMenu) return;
    const { menu, chip, doc, onDoc, onKey } = openMenu;
    menu.remove();
    chip.classList.remove('open');
    if (chip.hasAttribute('aria-expanded')) chip.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('click', onDoc, true);
    doc.removeEventListener('keydown', onKey, true);
    openMenu = null;
  }

  function toggleMenu(chip, s, key, rk, guess) {
    const same = openMenu && openMenu.chip === chip;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu');
    menu.setAttribute('role', 'menu');
    const item = (iconName, label, fn, cls = '') => {
      const li = el('li', `dropdown-option ${cls}`);
      li.setAttribute('role', 'menuitem');
      li.tabIndex = -1;
      li.append(icon(iconName), el('span', null, label));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
    };
    const sep = () => menu.append(el('li', 'sep'));
    if (guess) {
      item('check', `Yes, it is ${key}`, () => confirmGuess(s));
      item('x', `Not ${key}`, () => dismissGuess(s));
      sep();
      item('link', 'Link to another task…', () => openLink(s));
    } else {
      const url = jiraUrl(rk);
      if (url) item('external-link', `Open ${rk} in Jira`, () => window.open(url, '_blank', 'noopener'));
      const n = ctx.allSessions().filter((x) => x.task && x.task.key && rollupOf(x.task.key) === rk).length;
      item('ticket', `Show all ${n} session${n === 1 ? '' : 's'} of this task`, () => ctx.showTask(rk));
      item('plus', `New session for ${rk}…`, () => ctx.openNewDialog({ taskKey: rk }));
      sep();
      item('link', 'Link to another task…', () => openLink(s));
      item('unlink', 'Unlink', () => link(s, null), 'danger');
    }
    const wrap = chip.parentElement;
    wrap.append(menu);
    chip.classList.add('open');
    const doc = chip.ownerDocument; // the page, or the floating window
    const onDoc = (e) => { if (!menu.contains(e.target) && e.target !== chip) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); chip.focus(); } };
    doc.addEventListener('click', onDoc, true);
    doc.addEventListener('keydown', onKey, true);
    openMenu = { menu, chip, doc, onDoc, onKey };
    fitMenu(menu);
  }

  // ------------------------------------------------------------ actions

  async function link(s, key) {
    try {
      const r = await api('/api/task/link', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug, key }) });
      toast(r.key ? `Linked to ${r.key}` : 'Unlinked — the conversation is in No task now', 'ok');
      await ctx.refresh();
      load();
      return r;
    } catch (err) {
      toast(`Couldn't change the task: ${err.message}`, 'err');
      throw err;
    }
  }

  async function confirmGuess(s, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/task/confirm', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug }) });
      toast(`Linked to ${r.key}`, 'ok');
      await ctx.refresh();
    } catch (err) {
      toast(`Couldn't confirm: ${err.message}`, 'err');
      if (btn) btn.disabled = false;
    }
  }

  async function dismissGuess(s, btn) {
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/task/dismiss', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug }) });
      toast(`Not ${r.key} — it won't be guessed again`, 'ok');
      await ctx.refresh();
    } catch (err) {
      toast(`Couldn't dismiss: ${err.message}`, 'err');
      if (btn) btn.disabled = false;
    }
  }

  async function startNew(body, btn, what) {
    if (btn) { btn.disabled = true; }
    try {
      const r = await api('/api/new', {
        method: 'POST',
        body: JSON.stringify({ skipPermissions: ctx.skipPerms(), ...body, ...(await ctx.placement()) }),
      });
      const where = r.placing ? ` — ${ctx.placedWhere()}` : '';
      toast(`${what} is starting in ${folderBase(r.cwd)}${where}.`, 'ok');
      ctx.doneOpening();
    } catch (err) {
      toast(`Couldn't start it: ${err.message}`, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function openRoutine(r) {
    const s = r.last && ctx.allSessions().find((x) => x.id === r.last.id);
    if (s) return ctx.doOpen(s);
    try {
      const res = await api('/api/routine/open', { method: 'POST', body: JSON.stringify({ routineId: r.id, skipPermissions: ctx.skipPerms(), ...(await ctx.placement()) }) });
      toast(res.action === 'switched' ? `Switched to ${res.title}` : `Opening ${res.title}…`, 'ok');
      ctx.doneOpening();
    } catch (err) {
      if (/no session yet/.test(err.message)) ctx.openNewDialog({ firstCommand: { kind: 'routine', id: r.id }, firstCommandText: r.command });
      else toast(`Couldn't open ${r.label}: ${err.message}`, 'err');
    }
  }

  // -------------------------------------------------------- Tasks layout

  /**
   * The Routines row: the first 4 routines (Task settings order) as chips,
   * 3 in a narrow list (widget / pinned window, by CSS), the rest in the +N
   * menu. Both +N buttons are rendered; CSS shows the one that fits.
   */
  function routinesRow() {
    const row = el('div', 'routine-row');
    const lbl = el('span', 'lbl');
    lbl.append(icon('repeat'), el('span', null, 'Routines'));
    lbl.title = 'Routines (Task settings › Routines sets them and their order)';
    row.append(lbl);
    const list = info.routines;
    list.forEach((r, i) => {
      const chip = routineChip(r);
      if (i >= ROUTINE_CHIPS) chip.classList.add('rc-over');
      else if (i === ROUTINE_CHIPS - 1) chip.classList.add('rc-last');
      row.append(chip);
    });
    const more = (from, cls) => {
      const wrap = el('span', `routine-chip rc-more ${cls}`);
      const b = el('button', null, `+${list.length - from}`);
      b.type = 'button';
      b.title = `${list.length - from} more routine${list.length - from === 1 ? '' : 's'}`;
      b.setAttribute('aria-haspopup', 'menu');
      b.addEventListener('click', (e) => { e.stopPropagation(); moreRoutinesMenu(wrap, b, list.slice(from)); });
      wrap.append(b);
      return wrap;
    };
    if (list.length > ROUTINE_CHIPS) row.append(more(ROUTINE_CHIPS, 'rc-more-wide'));
    if (list.length > ROUTINE_CHIPS - 1) row.append(more(ROUTINE_CHIPS - 1, 'rc-more-narrow'));
    return row;
  }

  /** The routines behind +N: open / resume one, or change the order. */
  function moreRoutinesMenu(wrap, anchor, rest) {
    const same = openMenu && openMenu.chip === anchor;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu q-menu');
    menu.setAttribute('role', 'menu');
    const item = (iconName, label, fn, note) => {
      const li = el('li', 'dropdown-option');
      li.setAttribute('role', 'menuitem');
      li.append(icon(iconName), el('span', null, label));
      if (note) li.append(el('small', null, note));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
      return li;
    };
    for (const r of rest) {
      const li = item(r.last && r.last.live ? 'app-window' : 'repeat', r.label, () => openRoutine(r), r.last ? timeAgo(r.last.mtime) : 'new');
      li.title = r.last
        ? `${r.last.live ? 'Switch to' : 'Resume'} the latest ${r.label} session (${r.command})`
        : `Start a ${r.label} session (${r.command})`;
    }
    menu.append(el('li', 'sep'));
    item('grip-vertical', 'Change the order…', () => openSettings('tasks').then(() => {
      const sec = document.getElementById('set-routines-sec');
      if (sec) sec.scrollIntoView({ block: 'start' });
    }));
    wrap.append(menu);
    const doc = wrap.ownerDocument;
    const onDoc = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); anchor.focus(); } };
    doc.addEventListener('click', onDoc, true);
    doc.addEventListener('keydown', onKey, true);
    openMenu = { menu, chip: anchor, doc, onDoc, onKey };
    fitMenu(menu);
  }

  /** One routine chip: open / resume it, ▾ for a new session or an older one. */
  function routineChip(r) {
    const chip = el('span', 'routine-chip');
    chip.dataset.routine = r.id; // its conversation in front marks it (front.js)
    const main = el('button', 'rc-main');
    main.type = 'button';
    main.append(el('span', null, r.label));
    if (r.last) main.append(el('span', 'when', timeAgo(r.last.mtime)));
    main.title = r.last
      ? `${r.last.live ? 'Switch to' : 'Resume'} the latest ${r.label} session (${r.command})`
      : `Start a ${r.label} session (${r.command})`;
    main.addEventListener('click', () => openRoutine(r));
    const more = el('button', 'more');
    more.type = 'button';
    more.title = `${r.label}: new session, or an older one`;
    more.setAttribute('aria-label', more.title);
    more.append(icon('chevron-down'));
    more.addEventListener('click', (e) => { e.stopPropagation(); routineMenu(chip, more, r); });
    chip.append(main, more);
    return chip;
  }

  function routineMenu(chip, anchor, r) {
    const same = openMenu && openMenu.chip === anchor;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu');
    const item = (iconName, label, fn) => {
      const li = el('li', 'dropdown-option');
      li.append(icon(iconName), el('span', null, label));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
    };
    item('plus', `New ${r.label} session (${r.command})`, () => ctx.openNewDialog({
      firstCommand: { kind: 'routine', id: r.id }, firstCommandText: r.command, cwd: r.last ? r.last.cwd : undefined,
    }));
    const mine = ctx.allSessions().filter((s) => s.task && s.task.routine === r.id).sort((a, b) => b.mtime - a.mtime).slice(0, 6);
    if (mine.length) menu.append(el('li', 'sep'));
    for (const s of mine) item(s.live ? 'app-window' : 'play', `${s.title} · ${timeAgo(s.mtime)}`, () => ctx.doOpen(s));
    chip.style.position = 'relative';
    chip.append(menu);
    const doc = chip.ownerDocument;
    const onDoc = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); } };
    doc.addEventListener('click', onDoc, true);
    doc.addEventListener('keydown', onKey, true);
    openMenu = { menu, chip: anchor, doc, onDoc, onKey };
    fitMenu(menu);
  }

  function taskHead(g) {
    const head = el('div', 'task-head');
    const line = el('div', 'task-line');
    const issue = g.t && g.t.issue;
    const url = jiraUrl(g.rk);
    const key = el(url ? 'a' : 'span', 'task-key');
    key.append(icon('ticket'), el('span', null, g.rk));
    if (url) {
      key.href = url;
      key.target = '_blank';
      key.rel = 'noopener';
      key.title = `Open ${g.rk} in Jira`;
      key.append(icon('external-link', 'ext'));
    }
    line.append(key);
    if (ctx.auto && ctx.auto()) line.append(...ctx.auto().chips(g.rk));
    if (g.planN) {
      const tag = el('span', 'pl-tag', `Today #${g.planN}`);
      tag.title = `Number ${g.planN} in today's plan`;
      line.append(tag);
    }
    if (issue && issue.status) line.append(pill(issue));
    if (g.t && g.t.inMaster) line.append(inMasterBadge(g.t.inMaster, 'task'));
    // Its Jira due date (none once finished): red when overdue, amber today.
    const dc = g.t && !g.t.finished && g.t.due ? dueChip(g.t.due.date) : null;
    if (dc) {
      const d = el('span', `q-due task-due${dc.cls ? ` ${dc.cls}` : ''}`);
      d.append(icon('calendar-clock'), el('span', null, dc.text));
      d.title = `Jira due date: ${dc.long}${g.t.due.key !== g.rk ? `, of its sub-task ${g.t.due.key}` : ''}`;
      line.append(d);
    }
    // Without a Jira summary: a PR title, else a conversation title — minus
    // the key itself (a session renamed to just the key says nothing more).
    const strip = (t) => String(t || '').replace(/^[\s[(]*/, '').replace(new RegExp(`^(?:\\w+\\()?${g.rk}\\b[\\])]*[\\s:.,—–-]*`, 'i'), '').trim();
    const prTitle = ((g.t && g.t.prs) || []).map((p) => strip(p.title)).find(Boolean);
    const sessTitle = g.items.slice().sort((a, b) => b.mtime - a.mtime).map((x) => strip(x.title)).find((t) => t && !/^untitled/i.test(t));
    const text = (issue && issue.summary) || prTitle || sessTitle;
    if (text) {
      const sum = el('span', `task-sum${issue && issue.summary ? '' : ' from-title'}`, text);
      sum.title = issue && issue.summary ? `${issue.type ? issue.type + ': ' : ''}${issue.summary}`
        : prTitle ? 'Title of its PR (no Jira summary)' : 'Title of its newest conversation (no Jira summary)';
      line.append(sum);
    } else {
      line.append(el('span', 'grow-gap'));
    }
    if (issue && issue.links && issue.links.length) {
      const rel = el('span', 'rel-wrap');
      for (const l of issue.links.slice(0, 2)) {
        const u = jiraUrl(l.key);
        const c = el(u ? 'a' : 'span', 'rel-chip');
        c.append(icon('link'), el('span', null, `related ${l.key}`));
        c.title = `${l.type}: ${l.key} (not merged into this task)`;
        if (u) { c.href = u; c.target = '_blank'; c.rel = 'noopener'; }
        rel.append(c);
      }
      line.append(rel);
    }
    // A PR-only group (no conversation here): the repos of its PRs.
    const repos = g.items.length ? [...new Set(g.items.map((s) => folderBase(s.projectLabel)))]
      : [...new Set(((g.t && g.t.prs) || []).map((p) => p.repo.split('/').pop()))];
    const r = el('span', 'task-repos');
    r.append(icon('folder'), el('span', null, repos.slice(0, 3).join(' · ') + (repos.length > 3 ? ` +${repos.length - 3}` : '')));
    r.title = repos.join('\n');
    line.append(r);
    if (g.items.length) line.append(el('span', 'group-count', String(g.items.length)));
    line.append(miniBtn('task-new', 'plus', '', `New session for ${g.rk}`, () => ctx.openNewDialog({ taskKey: g.rk })));
    head.append(line);
    return head;
  }

  /**
   * Run a task's next step in the conversation that did the task's work: it
   * knows the branch and the worktree (a new session in the main checkout
   * had to guess, and opened a PR from develop). Not running → the agent
   * resumes it with the command as its next message. Running → switched to,
   * and the command is on the clipboard to paste: nothing can type into a
   * live terminal. Copied first, while this page still has the focus.
   */
  async function runStep(g, n, b) {
    const run = g.t.runIn;
    let copied = false;
    if (run.live) {
      try { await navigator.clipboard.writeText(n.command); copied = true; } catch { /* no clipboard here */ }
    }
    const paste = copied ? `${n.command} is copied: paste it there (Ctrl+V) and press Enter.` : `Type ${n.command} there.`;
    b.disabled = true;
    try {
      const r = await api('/api/open', {
        method: 'POST',
        body: JSON.stringify({
          id: run.id, slug: run.slug, fork: false, skipPermissions: ctx.skipPerms(),
          command: { kind: 'rule', id: n.id, key: g.rk, ...(n.id === 'remerge' ? { branch: n.branch } : {}), ...(n.env && n.id === 'askQa' ? { env: n.env } : {}) }, ...(await ctx.placement()),
        }),
      });
      const name = `“${r.title || run.title}”`;
      if (r.action === 'focused') toast(`Switched to ${name}, which is open. ${paste}`, 'ok');
      else if (r.action === 'flashed') toast(`${name} is open; Windows kept the focus here, so its taskbar button is flashing. ${paste}`, 'warn');
      else if (r.action === 'running') toast(`${name} is open, but its window couldn't be brought up. ${paste}`, 'warn');
      else toast(`Resuming ${name} with ${r.command || n.command}${r.placing ? ` — ${ctx.placedWhere()}` : ''}.`, 'ok');
      if (r.action === 'focused' || r.action === 'launched') ctx.doneOpening();
    } catch (err) {
      toast(`Couldn't run it: ${err.message}`, 'err');
    } finally {
      b.disabled = false;
    }
  }

  /**
   * GitHub activity: a comment on one of the task's PRs → its "Answer the
   * review" step, when it has one and a conversation to run it in.
   * @param {string|null} key
   */
  function feedbackStep(key) {
    if (!key) return null;
    const rk = rollupOf(key);
    const t = taskInfo(rk);
    if (!t || !t.next || t.next.id !== 'feedback' || !t.next.command || !t.runIn || !t.runIn.cwd) return null;
    return { command: t.next.command, title: t.runIn.title, live: !!t.runIn.live, run: (b) => runStep({ t, rk }, t.next, b) };
  }

  /**
   * GitHub activity: a reset took a task out of a branch → its "merge it
   * again" step, when it has one and a conversation to run it in.
   * @param {string|null} key @param {string} [branch]  the reset's branch
   */
  function remergeStep(key, branch) {
    if (!key) return null;
    const rk = rollupOf(key);
    const t = taskInfo(rk);
    const d = t && t.deploy;
    const r = d && (d.remerge || []).find((x) => x.branch === branch);
    const n = r ? { ...d.step, ...r } : d && d.step;
    if (!n || !n.command || !t.runIn || !t.runIn.cwd) return null;
    return { command: n.command, title: t.runIn.title, live: !!t.runIn.live, run: (b) => runStep({ t, rk }, n, b) };
  }

  /**
   * Jira comments: QA's failure or question on a task → its Fix / Reply,
   * when the task has that step and a conversation to run it in. A Reply
   * belongs to one comment (`commentId`): someone else's question on the
   * same ticket may be a planner's, which gets no command.
   * @param {string|null} key @param {'qaFix'|'qaReply'|'askQa'} id @param {string} [commentId]
   */
  function commentStep(key, id, commentId) {
    if (!key) return null;
    const rk = rollupOf(key);
    const t = taskInfo(rk);
    const it = t && t.progress ? t.progress.items.find((i) => i.src === 'comments' && i.id === id && i.command && (!commentId || i.commentId === commentId)) : null;
    if (!it || !t.runIn || !t.runIn.cwd) return null;
    const n = { id: it.id, command: it.command, ...(it.env ? { env: it.env } : {}) };
    return { command: it.command, title: t.runIn.title, live: !!t.runIn.live, run: (b) => runStep({ t, rk }, n, b) };
  }

  function removedLine(g) {
    const list = g.t.removed;
    const n = list.length;
    const fmt = (ms) => new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const first = Math.min(...list.map((r) => r.firstAt || r.lastAt));
    const last = Math.max(...list.map((r) => r.lastAt));
    const span = fmt(first) === fmt(last) ? fmt(last) : `${fmt(first)} – ${fmt(last)}`;
    const folders = [...new Set(list.map((r) => folderBase(r.cwd)).filter(Boolean))].slice(0, 3).join(', ');
    const line = el('div', 'removed-line');
    line.append(icon('history'), el('span', null,
      `${n} older session${n === 1 ? '' : 's'} of ${g.rk} ${n === 1 ? 'was' : 'were'} deleted by Claude Code (30-day cleanup) · ${span}${folders ? ` · ${folders}` : ''}`));
    line.title = list.map((r) => `${r.title} — last active ${new Date(r.lastAt).toLocaleString()}`).join('\n');
    return line;
  }

  /** Tasks whose earlier Auto steps are shown. */
  const olderShown = new Set();
  function taskGroup(g) {
    const sec = el('section', 'group task-group');
    sec.dataset.task = g.rk;
    sec.append(taskHead(g));
    batch.decorate(g, sec);
    const box = el('div', 'task-info');
    // Where it is and what to do now: replaces the PR chips, the STG chip,
    // the deploy line and the next step (progress.js).
    const c = info && info.configured;
    const pg = g.t && c && (c.jira || c.github) ? progress.block(g) : null;
    // Its Auto session at work or waiting: that line, instead of the task's own.
    const al = ctx.auto && ctx.auto() ? ctx.auto().cardLine(g.rk) : null;
    if (al && pg) { const now = pg.querySelector('.pg-now'); if (now) now.replaceWith(al); else pg.append(al); }
    if (pg) box.append(pg); else if (al) box.append(al);
    sec.append(box);
    const noop = () => {};
    // QA failed / asked you (Jira comments): on the conversation that did the work.
    const qm = pg && g.t && g.t.runIn ? progress.mark(g) : null;
    const au = ctx.auto && ctx.auto();
    const older = au && g.items.length > 1 ? g.items.filter((s) => au.isOlder(s)) : [];
    const fold = older.length && older.length < g.items.length && !olderShown.has(g.rk) ? new Set(older) : null;
    for (const s of g.items.slice().sort((a, b) => b.mtime - a.mtime)) {
      if (fold && fold.has(s)) continue;
      const row = ctx.buildRow(s, { showFolder: true, syncGroupCheck: noop, inTask: g.rk }).row;
      if (qm && s.id === g.t.runIn.id) {
        const m = el('span', `qa-mark ${qm.cls}`);
        const ic = icon(qm.icon);
        if (qm.icon === 'loader') ic.classList.add('spin');
        m.append(ic, el('span', null, qm.text));
        m.title = qm.title;
        const meta = row.querySelector('.row-meta');
        const live = meta && meta.querySelector('.live-badge');
        if (live) live.after(m); else if (meta) meta.prepend(m);
      }
      sec.append(row);
    }
    if (older.length && older.length < g.items.length) {
      const l = el('div', 'removed-line');
      const n = older.length;
      l.append(icon('history'), el('span', null, `${n} earlier Auto step${n === 1 ? '' : 's'} · already part of the conversation above`));
      l.title = 'Auto goes on in a new conversation at every step; it starts with everything the one before holds.';
      const b = el('button', 'au-lnk', fold ? 'Show' : 'Hide');
      b.type = 'button';
      b.addEventListener('click', () => { if (olderShown.has(g.rk)) olderShown.delete(g.rk); else olderShown.add(g.rk); ctx.rerender(); });
      l.append(b);
      sec.append(l);
    }
    if (g.t && g.t.removed && g.t.removed.length) sec.append(removedLine(g));
    if (g.t && g.t.orphan) {
      // An open PR that needs the user, of a task with no conversation here.
      const line = el('div', 'removed-line');
      const run = g.t.runIn;
      line.append(icon('ticket'), el('span', null,
        `No conversation is filed under ${g.rk}${run ? ` (its work was in “${run.title}”)` : ''}. Shown because its open PR needs you.`));
      sec.append(line);
    }
    return sec;
  }

  /** A phase's heading in the Tasks layout: "STG · 3 tasks · 1 needs you". */
  function phaseHead(name, n, needs) {
    const h = el('div', 'pg-sec');
    h.append(el('b', null, name), el('span', null, `${n} task${n === 1 ? '' : 's'}`));
    if (needs) h.append(el('span', 'nd', `${needs} need${needs === 1 ? 's' : ''} you`));
    h.append(el('span', 'line'));
    return h;
  }

  function foldedLine(done) {
    const line = el('div', 'task-folded');
    const sessions = done.reduce((n, g) => n + g.items.length, 0);
    const statuses = [...new Set(done.map((g) => g.t.issue && g.t.issue.status).filter(Boolean))];
    const worktrees = done.reduce((n, g) => n + (g.t.worktrees || []).length, 0);
    const grow = el('span', 'grow');
    grow.append(el('b', null, `${done.length} finished task${done.length === 1 ? '' : 's'}`),
      el('span', null, ` · ${sessions} session${sessions === 1 ? '' : 's'}, ${showFinished ? 'shown below' : 'folded'}${statuses.length ? ` (${statuses.join(', ')})` : ''}`));
    if (worktrees) grow.append(el('span', null, ` · ${worktrees} worktree${worktrees === 1 ? '' : 's'} still on disk`));
    const merged = done.reduce((n, g) => n + g.items.filter(inMasterOf).length, 0);
    if (merged) {
      const b = el('span', 'in-master');
      b.append(icon('git-merge'), el('span', null, `${merged} in ${masterName()}`));
      b.title = `${merged} of these sessions have their work in ${masterName()} (the PR to ${masterName()} is merged)`;
      grow.append(' · ', b);
    }
    line.append(icon('circle-check'), grow);
    const show = el('button', 'btn btn-ghost', showFinished ? 'Hide' : 'Show');
    show.type = 'button';
    show.addEventListener('click', () => { showFinished = !showFinished; ctx.rerender(); });
    const acts = el('div', 'tf-acts');
    acts.append(show);
    line.append(acts);
    const clean = done.find((g) => g.t.next && g.t.next.id === 'cleanWorktree' && g.t.next.command);
    if (clean) {
      const mains = [...new Set(done.flatMap((g) => g.t.cleanupIn || []))];
      for (const main of mains.length ? mains : [clean.t.runIn && clean.t.runIn.cwd].filter(Boolean)) {
        const b = el('button', 'btn btn-ghost');
        b.type = 'button';
        b.append(icon('play'), el('span', null, mains.length > 1 ? `Clean up worktrees (${folderBase(main)})` : 'Clean up worktrees'));
        b.title = `Start a new claude session in ${main} that runs ${clean.t.next.command}`;
        b.addEventListener('click', () => startNew({ cwd: main, firstCommand: { kind: 'rule', id: 'cleanWorktree' } }, b, clean.t.next.command));
        acts.append(b);
      }
    }
    const trash = el('button', 'btn btn-ghost');
    trash.type = 'button';
    trash.append(icon('trash'), el('span', null, 'Move their sessions to trash…'));
    trash.addEventListener('click', async () => {
      const items = done.flatMap((g) => g.items);
      const ok = await ctx.confirmModal({
        title: `Move the ${items.length} session${items.length === 1 ? '' : 's'} of ${done.length} finished task${done.length === 1 ? '' : 's'} to the trash?`,
        path: 'They can be restored from csm\'s trash (csm trash / csm restore).',
      });
      if (!ok) return;
      try {
        const r = await api('/api/delete-bulk', { method: 'POST', body: JSON.stringify({ items: items.map((s) => ({ id: s.id, slug: s.projectSlug })) }) });
        toast(`Moved ${r.deleted} session${r.deleted === 1 ? '' : 's'} to the trash${r.failed ? ` (${r.failed} failed)` : ''}`, r.failed ? 'err' : 'ok');
        ctx.refresh();
      } catch (err) {
        toast(`Couldn't move them: ${err.message}`, 'err');
      }
    });
    acts.append(trash);
    return line;
  }

  function noTaskGroup(items) {
    const sec = el('section', 'group');
    const head = el('div', 'group-head');
    head.append(icon('unlink', 'notask-icon'), el('span', 'group-label notask', 'No task'), el('span', 'group-count', String(items.length)));
    sec.append(head);
    const noop = () => {};
    for (const s of items.slice().sort((a, b) => b.mtime - a.mtime)) sec.append(ctx.buildRow(s, { showFolder: true, syncGroupCheck: noop, inTask: '' }).row);
    return sec;
  }

  /**
   * The Tasks layout into `list`. `opts.plan` (the "Today's plan" filter):
   * one group per ticket of the plan, in the plan's order, tagged with its
   * number — a conversation that worked on several tickets (VOC) shows under
   * the plan's ticket it counts for, not under the task it is filed under.
   * `opts.orphans`: also the groups of open PRs that need the user but have no
   * conversation here (the unfiltered list only).
   * `opts.inMaster` (the "In master" filter): every group, finished ones too.
   * @param {{ plan?: { groupOf: (s: any) => string|null, order: (key: string) => number }, orphans?: boolean, inMaster?: boolean }} [opts]
   */
  function render(list, sessions, opts = {}) {
    const strip = batch.begin();
    if (strip) list.append(strip);
    renderGroups(list, sessions, opts);
    batch.end(list);
  }
  function renderGroups(list, sessions, opts) {
    if (opts.inMaster) {
      // The "In master" filter: every group, newest first — finished ones too.
      const groups = new Map();
      for (const s of sessions) {
        const k = s.task && s.task.key;
        if (!k) continue;
        const rk = rollupOf(k);
        if (!groups.has(rk)) groups.set(rk, []);
        groups.get(rk).push(s);
      }
      const all = [...groups.entries()].map(([rk, items]) => ({ rk, items, t: taskInfo(rk), last: Math.max(...items.map((x) => x.mtime)) }))
        .sort((a, b) => b.last - a.last);
      for (const g of all) list.append(taskGroup(g));
      return;
    }
    if (opts.plan) {
      const groups = new Map();
      for (const s of sessions) {
        const k = opts.plan.groupOf(s);
        if (!k) continue;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(s);
      }
      const all = [...groups.entries()].map(([rk, items]) => ({
        rk, items, t: taskInfo(rk), last: Math.max(...items.map((s) => s.mtime)), planN: opts.plan.order(rk),
      })).sort((a, b) => a.planN - b.planN || b.last - a.last);
      for (const g of all) list.append(taskGroup(g));
      return;
    }
    if (info && info.configured && !info.configured.keys) {
      const hint = el('div', 'task-folded task-setup');
      hint.append(icon('ticket'), el('span', 'grow', 'Add your Jira project keys (e.g. ABC) in Task settings to file conversations under their tasks.'));
      const b = el('button', 'btn btn-primary', 'Task settings');
      b.type = 'button';
      b.addEventListener('click', () => openSettings('tasks'));
      hint.append(b);
      list.append(hint);
    }
    if (info && info.routines && info.routines.length) list.append(routinesRow());
    const autoStrip = ctx.auto && ctx.auto() ? ctx.auto().strip() : null;
    if (autoStrip) list.append(autoStrip);
    const queue = queueBlock();
    if (queue) list.append(queue);
    // Several tasks the staging sheet asks something of: one Update for all; csm's writes on their way.
    const sheetStrip = staging.strip();
    if (sheetStrip) list.append(sheetStrip);
    const groups = new Map();
    const noTask = [];
    for (const s of sessions) {
      const k = s.task && s.task.key;
      // A routine session (its first command is a routine's) lives in the
      // Routines row (chip = latest, its menu = the others), not in No task.
      if (!k && s.task && s.task.routine && info && info.routines.some((r) => r.id === s.task.routine)) continue;
      if (!k) { noTask.push(s); continue; }
      const rk = rollupOf(k);
      if (!groups.has(rk)) groups.set(rk, []);
      groups.get(rk).push(s);
    }
    const all = [...groups.entries()].map(([rk, items]) => ({
      rk, items, t: taskInfo(rk), last: Math.max(...items.map((s) => s.mtime)),
    }));
    // Open PRs that need the user, of tasks with no conversation here — only
    // in the unfiltered list (a search or the Running filter shows conversations).
    if (opts.orphans && info && info.tasks) {
      for (const t of Object.values(info.tasks)) {
        if (!t.orphan || groups.has(t.key)) continue;
        const at = Math.max(0, ...t.prs.flatMap((p) => (p.toAnswer || []).map((c) => c.at)));
        all.push({ rk: t.key, items: [], t, last: at });
      }
    }
    const asks = (n) => !!n && (n.kind === 'action' || n.kind === 'remind');
    const todo = (g) => (g.t && (progress.needs(g) || asks(g.t.next) || asks(staging.step(g)) || asks(deploys.step(g))) ? 1 : 0);
    // A finished task stays up while its open PR has comments to answer, or
    // its row in the staging sheet is still being deployed.
    const isDone = (g) => g.t && g.t.finished && !(g.t.next && g.t.next.id === 'feedback') && !staging.step(g);
    const active = all.filter((g) => !isDone(g)).sort((a, b) => (todo(b) - todo(a)) || (b.last - a.last));
    const done = all.filter(isDone).sort((a, b) => b.last - a.last);
    if (ctx.cardView && ctx.cardView.grouped() && active.some((g) => progress.phaseOf(g))) {
      // Under their phase, in the order work goes: DEV, STG, PR, PROD.
      const PHASES = ['dev', 'stg', 'pr', 'prod'];
      const at = (g) => { const p = progress.phaseOf(g); return p === 'done' ? 3 : p ? PHASES.indexOf(p) : 4; };
      for (let i = 0; i <= 4; i++) {
        const here = active.filter((g) => at(g) === i);
        if (!here.length) continue;
        const one = here.find((g) => g.t && g.t.progress);
        const name = i < 4 && one ? one.t.progress.phases[i].name : 'Other';
        list.append(phaseHead(name, here.length, here.filter(todo).length));
        for (const g of here) list.append(taskGroup(g));
      }
    } else {
      for (const g of active) list.append(taskGroup(g));
    }
    if (done.length) {
      list.append(foldedLine(done));
      if (showFinished) for (const g of done) list.append(taskGroup(g));
    }
    if (noTask.length) list.append(noTaskGroup(noTask));
  }

  // ------------------------------------------------------- From Jira queue
  //
  // Tickets of the user's saved Jira filters (Task settings) that have no
  // conversation yet, on top of the Tasks layout, each with a button that
  // starts one: a new session running the filter's command, or the command
  // sent to the session the filter names (e.g. "VOC"). The agent checks the
  // ticket is in the filter and builds the command; the page names both.

  const QUEUE_FOLD_KEY = 'csm-queue-folded';
  let queueFolded = (() => { try { return localStorage.getItem(QUEUE_FOLD_KEY) === '1'; } catch (e) { return false; } })();
  let queueShowOthers = false;
  /** "Jira filters" on the filter bar: filters switched off (+ OTHER). Not saved: all on at every start. */
  const jfOff = new Set();
  const OTHER = '(other)';
  const queueOf = () => (info && info.queue) || null;

  /**
   * Short filter names for tags: the words every name starts with go, then
   * the words a name shares with another at its start ("My Due Date
   * Overdue" / "My Due Date This Week" / "My Requests" → Overdue / This Week / Requests).
   * @param {string[]} names
   */
  function shortNames(names) {
    const words = names.map((n) => String(n || '').split(/\s+/).filter(Boolean));
    let common = 0;
    if (words.length > 1) while (words.every((w) => w.length > common + 1 && w[common] === words[0][common])) common++;
    const rest = words.map((w) => w.slice(common));
    return rest.map((w, i) => {
      let strip = 0;
      rest.forEach((o, j) => {
        if (j === i) return;
        let k = 0;
        while (k < w.length - 1 && k < o.length && w[k] === o[k]) k++;
        strip = Math.max(strip, k);
      });
      return w.slice(strip).join(' ') || names[i];
    });
  }

  function filterTag(f, short, o = {}) {
    const t = el('span', `q-tag${f.run === 'resume' ? ' res' : ''}${o.off ? ' off' : ''}${f.error ? ' err' : ''}`, o.count != null ? `${short} ${o.count}` : short);
    t.title = `${f.name} (filter ${f.id})${o.off ? ' — off in Jira filters' : ''}${f.error ? ` — couldn't be read: ${f.error}` : ''}`;
    return t;
  }

  /** Where a ticket's button goes, in words. */
  function whereText(f) {
    if (f.run === 'resume' && f.target) return `in the session “${f.target.title}”${f.target.live ? ' (open)' : ''}`;
    const base = f.folder ? `new session · ${folderBase(f.folder)}` : 'new session · choose a folder';
    return f.run === 'resume' ? `${base} (no session named “${f.session}” yet)` : base;
  }

  /** Why a ticket is not listed, in words. */
  function whyText(it) {
    if (it.why === 'sessions') return `has ${it.sessions} session${it.sessions === 1 ? '' : 's'}`;
    if (it.why === 'skipped') return `a ${it.project} ticket (not listed)`;
    if (it.why === 'hidden') return 'hidden until tomorrow';
    if (it.why === 'doneIn') {
      const t = String(it.via || '');
      return `done in “${t.length > 40 ? `${t.slice(0, 39)}…` : t}”`;
    }
    if (it.why === 'started') return 'started from here';
    return '';
  }

  /** From Jira's "Not done in …": the "Done in another conversation" mark goes (Today's plan). */
  async function notDoneIn(it) {
    try {
      await api('/api/plan/done-in', { method: 'POST', body: JSON.stringify({ keys: [it.key], id: null }) });
      toast(`${it.key} is listed again`, 'ok');
      await load();
      ctx.rerender();
    } catch (err) {
      toast(`Couldn't change it: ${err.message}`, 'err');
    }
  }

  /** New session dialog preset for a ticket (another folder, or no folder known yet). */
  function queuePreset(it) {
    return {
      taskKey: it.linkable ? it.key : undefined,
      name: `${it.key} ${it.summary || ''}`.trim().slice(0, 80),
      firstCommand: { kind: 'filter', id: it.filter, key: it.key },
      firstCommandText: it.command || '',
    };
  }

  async function startQueue(it, f, mode, btn) {
    const resume = mode !== 'new' && f.run === 'resume' && f.target;
    // An open session can't be typed into: copy first, while this page still
    // has the focus (the clipboard refuses a page that lost it).
    let copied = false;
    if (resume && f.target.live) {
      try { await navigator.clipboard.writeText(it.command); copied = true; } catch (e) { /* no clipboard here */ }
    }
    const paste = copied ? `${it.command} is copied: paste it there (Ctrl+V) and press Enter.` : `Type ${it.command} there.`;
    if (btn) btn.disabled = true;
    try {
      const r = await api('/api/queue/start', {
        method: 'POST',
        body: JSON.stringify({ filter: f.id, key: it.key, ...(mode === 'new' ? { mode: 'new' } : {}), skipPermissions: ctx.skipPerms(), ...(await ctx.placement()) }),
      });
      const name = `“${r.title || (f.target && f.target.title) || ''}”`;
      if (r.action === 'focused') toast(`Switched to ${name}, which is open. ${paste}`, 'ok');
      else if (r.action === 'flashed') toast(`${name} is open; Windows kept the focus here, so its taskbar button is flashing. ${paste}`, 'warn');
      else if (r.action === 'running') toast(`${name} is open, but its window couldn't be brought up. ${paste}`, 'warn');
      else if ('firstCommand' in r) toast(`${it.key} is starting in ${folderBase(r.cwd)} with ${r.firstCommand}${r.placing ? ` — ${ctx.placedWhere()}` : ''}.`, 'ok');
      else toast(`Resuming ${name} with ${r.command || it.command}${r.placing ? ` — ${ctx.placedWhere()}` : ''}.`, 'ok');
      if (r.action === 'focused' || r.action === 'launched') ctx.doneOpening();
      load().then(() => ctx.rerenderIfTasks());
    } catch (err) {
      if (/No folder to start it in yet/.test(err.message)) ctx.openNewDialog(queuePreset(it));
      else toast(`Couldn't start ${it.key}: ${err.message}`, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function hideQueue(it, hide) {
    try {
      await api('/api/queue/hide', { method: 'POST', body: JSON.stringify({ key: it.key, hide }) });
      toast(hide ? `${it.key} is hidden until tomorrow` : `${it.key} is listed again`, 'ok');
      await load();
      ctx.rerender();
    } catch (err) {
      toast(`Couldn't change it: ${err.message}`, 'err');
    }
  }

  function queueMenu(wrap, anchor, it, f) {
    const same = openMenu && openMenu.chip === anchor;
    closeMenu();
    if (same) return;
    const menu = el('ul', 'dropdown-menu chip-menu q-menu');
    menu.setAttribute('role', 'menu');
    const item = (iconName, label, fn, note) => {
      const li = el('li', 'dropdown-option');
      li.setAttribute('role', 'menuitem');
      li.append(icon(iconName), el('span', null, label));
      if (note) li.append(el('small', null, note));
      li.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
      menu.append(li);
    };
    if (it.command) {
      if (f.run === 'resume' && f.target) {
        item('history', `Resume “${f.target.title}” with it`, () => startQueue(it, f, 'default'), 'default');
        item('plus', f.folder ? `New session in ${folderBase(f.folder)} instead` : 'New session instead…', () => (f.folder ? startQueue(it, f, 'new') : ctx.openNewDialog(queuePreset(it))));
      } else if (f.folder) {
        item('play', `Start in ${folderBase(f.folder)}`, () => startQueue(it, f, 'new'), f.folder);
      }
      item('folder-open', 'Start in another folder…', () => ctx.openNewDialog(queuePreset(it)));
      menu.append(el('li', 'sep'));
    }
    const url = jiraUrl(it.key);
    if (url) item('external-link', `Open ${it.key} in Jira`, () => window.open(url, '_blank', 'noopener'));
    if (it.why === 'hidden') item('history', 'List it again', () => hideQueue(it, false));
    else if (!it.why) item('clock', 'Hide until tomorrow', () => hideQueue(it, true));
    if (it.why === 'sessions') item('ticket', `Show its session${it.sessions === 1 ? '' : 's'}`, () => ctx.showTask(it.key));
    if (it.why === 'doneIn') item('unlink', `Not done in “${it.via}” · list it again`, () => notDoneIn(it));
    wrap.append(menu);
    const doc = wrap.ownerDocument;
    const onDoc = (e) => { if (!menu.contains(e.target) && !anchor.contains(e.target)) closeMenu(); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeMenu(); anchor.focus(); } };
    doc.addEventListener('click', onDoc, true);
    doc.addEventListener('keydown', onKey, true);
    openMenu = { menu, chip: anchor, doc, onDoc, onKey };
    fitMenu(menu);
  }

  function queueRow(it, q, short, other) {
    const f = q.filters.find((x) => x.id === it.filter) || { id: it.filter, run: 'new' };
    const row = el('div', `q-row${other ? ' other' : ''}`);
    row.dataset.key = it.key;
    const main = el('div', 'q-main');
    const l1 = el('div', 'q-l1');
    const url = jiraUrl(it.key);
    const key = el(url ? 'a' : 'span', 'task-key');
    key.append(icon('ticket'), el('span', null, it.key));
    if (url) {
      key.href = url;
      key.target = '_blank';
      key.rel = 'noopener';
      key.title = `Open ${it.key} in Jira`;
      key.append(icon('external-link', 'ext'));
    }
    l1.append(key);
    if (it.status) l1.append(pill({ status: it.status, statusCategory: it.statusCategory }));
    if (it.dueLabel) {
      const d = el('span', `q-due ${it.dueLabel.cls}`);
      d.append(icon('calendar-clock'), el('span', null, it.dueLabel.text));
      d.title = `Jira due date: ${it.due}`;
      l1.append(d);
    }
    if (it.priority && /^(highest|high)$/i.test(it.priority)) {
      const p = el('span', 'q-prio', it.priority);
      p.title = `Priority: ${it.priority}`;
      l1.append(p);
    }
    const sum = el('span', 'q-sum', it.summary || '');
    sum.title = `${it.type ? `${it.type}: ` : ''}${it.summary || ''}`;
    l1.append(sum);
    const l2 = el('div', 'q-l2');
    for (const id of it.in) {
      const ff = q.filters.find((x) => x.id === id);
      if (ff) l2.append(filterTag(ff, short.get(id), { off: jfOff.has(id) }));
    }
    if (other) l2.append(el('span', 'q-why', whyText(it)));
    if (it.command) {
      const c = el('code', null, it.command);
      c.title = it.command;
      l2.append(c, el('span', 'arrow', '→'), el('span', 'where', whereText(f)));
    } else {
      l2.append(el('span', 'q-why', 'no command: set one in Task settings'));
    }
    main.append(l1, l2);
    const go = el('span', 'q-go');
    const resume = f.run === 'resume' && f.target;
    const b = el('button', `btn ${resume || other ? 'btn-ghost' : 'btn-primary'}`);
    b.type = 'button';
    b.append(icon(resume ? 'history' : 'play'), el('span', null, resume ? `Resume ${f.session}` : 'Start'));
    b.title = !it.command ? 'Set a command for this filter (or the task command) in Task settings'
      : resume ? `${f.target.live ? 'Switch to' : 'Resume'} the session “${f.target.title}” (${f.target.cwd}) and ${f.target.live ? 'copy' : 'send it'} ${it.command}`
        : f.folder ? `New session in ${f.folder} that runs ${it.command}` : `New session that runs ${it.command}: choose its folder`;
    b.disabled = !it.command;
    b.addEventListener('click', () => startQueue(it, f, 'default', b));
    const more = el('button', 'more');
    more.type = 'button';
    more.title = 'More: another folder, open in Jira, hide until tomorrow';
    more.setAttribute('aria-label', more.title);
    more.append(icon('chevron-down'));
    more.addEventListener('click', (e) => { e.stopPropagation(); queueMenu(go, more, it, f); });
    go.append(b, more);
    row.append(main, go);
    return row;
  }

  /** The "From Jira" block (null when no filter is set up). */
  function queueBlock() {
    const q = queueOf();
    if (!q || !q.filters.length) return null;
    const names = shortNames(q.filters.map((f) => f.name));
    const short = new Map(q.filters.map((f, i) => [f.id, names[i]]));
    const on = (id) => !jfOff.has(id);
    const items = q.items.filter((it) => it.in.some(on));
    const others = q.others.filter((it) => it.in.some(on));
    const sec = el('section', `queue${queueFolded ? ' folded' : ''}`);
    const head = el('div', 'queue-head');
    const ttl = el('button', 'ttl');
    ttl.type = 'button';
    ttl.append(icon('ticket'), el('span', null, 'From Jira'));
    const n = el('span', 'n', String(items.length));
    n.title = 'Tickets in your Jira filters with no session yet';
    ttl.append(n);
    ttl.title = queueFolded ? 'Show the tickets' : 'Fold';
    const fold = () => {
      queueFolded = !queueFolded;
      try { localStorage.setItem(QUEUE_FOLD_KEY, queueFolded ? '1' : '0'); } catch (e) { /* ignore */ }
      ctx.rerender();
    };
    ttl.addEventListener('click', fold);
    head.append(ttl);
    const fsum = el('span', 'fsum');
    for (const f of q.filters) fsum.append(filterTag(f, short.get(f.id), { count: f.count, off: !on(f.id) }));
    head.append(fsum, el('span', 'grow'));
    const errs = q.filters.filter((f) => f.error);
    const sync = el('button', `sync-t${errs.length ? ' err' : ''}`,
      !jiraOn() ? 'Jira is not set up' : q.refreshing && !q.at ? 'reading Jira…'
        : errs.length ? `${errs.length} filter${errs.length === 1 ? '' : 's'} couldn't be read` : q.at ? `Jira ${timeAgo(q.at)}` : 'not read yet');
    sync.type = 'button';
    sync.title = errs.length ? `${errs.map((f) => `${f.name}: ${f.error}`).join('\n')}\nClick to read them again` : 'Read the filters again now';
    sync.addEventListener('click', async () => {
      sync.disabled = true;
      sync.textContent = 'reading Jira…';
      await load({ queue: true });
      ctx.rerender();
    });
    const fb = el('button', 'fold');
    fb.type = 'button';
    fb.title = queueFolded ? 'Show the tickets' : 'Fold';
    fb.setAttribute('aria-label', fb.title);
    fb.setAttribute('aria-expanded', String(!queueFolded));
    fb.append(icon(queueFolded ? 'chevron-right' : 'chevron-down'));
    fb.addEventListener('click', fold);
    head.append(sync, fb);
    sec.append(head);
    if (queueFolded) return sec;
    if (!items.length) {
      sec.append(el('div', 'q-empty', !jiraOn() || !q.at ? 'Add the Jira site and token in Task settings to read your filters.'
        : jfOff.size ? 'Nothing new in the filters that are on.' : 'Nothing new: every ticket of your filters already has a session.'));
    }
    for (const it of items) sec.append(queueRow(it, q, short, false));
    if (others.length) {
      const line = el('div', 'q-hidden');
      const grow = el('span', 'grow');
      grow.append(el('span', null, 'Not listed: '));
      const parts = others.slice(0, 3).map((it) => `${it.key} ${whyText(it)}`);
      grow.append(el('span', null, parts.join(' · ') + (others.length > 3 ? ` · +${others.length - 3} more` : '')));
      grow.title = others.map((it) => `${it.key} ${whyText(it)} — ${it.summary}`).join('\n');
      const b = el('button', 'lnk', queueShowOthers ? 'Hide' : 'Show');
      b.type = 'button';
      b.addEventListener('click', () => { queueShowOthers = !queueShowOthers; ctx.rerender(); });
      line.append(icon('layers'), grow, b);
      sec.append(line);
      if (queueShowOthers) for (const it of others) sec.append(queueRow(it, q, short, true));
    }
    return sec;
  }

  // ------------------------------------------ "Jira filters" (filter bar)

  /** @type {WeakMap<object, Map<string, Set<string>>>} */
  const memberCache = new WeakMap();
  function memberSets(q) {
    let m = memberCache.get(q);
    if (!m) {
      m = new Map(q.filters.map((f) => [f.id, new Set((q.members && q.members[f.id]) || [])]));
      memberCache.set(q, m);
    }
    return m;
  }
  /** Filters a conversation's task is in (by its key, or the task it rolls up into). */
  function filtersOf(s, q) {
    const k = s.task && s.task.key;
    if (!k) return [];
    const rk = rollupOf(k);
    const out = [];
    for (const [id, keys] of memberSets(q)) if (keys.has(k) || keys.has(rk)) out.push(id);
    return out;
  }
  /** Options of the "Jira filters" multi-check, with how many of `sessions` are in each. Null without filters. */
  function jiraFilterOptions(sessions) {
    const q = queueOf();
    if (!q || !q.filters.length) return null;
    const counts = new Map();
    let other = 0;
    for (const s of sessions) {
      const ids = filtersOf(s, q);
      if (!ids.length) other++;
      for (const id of ids) counts.set(id, (counts.get(id) || 0) + 1);
    }
    return [
      ...q.filters.map((f) => ({ id: f.id, label: f.name, n: counts.get(f.id) || 0, tickets: f.total, on: !jfOff.has(f.id) })),
      { id: OTHER, label: 'Other conversations', note: '(in no filter)', n: other, on: !jfOff.has(OTHER), other: true },
    ];
  }
  /** Does a conversation pass the "Jira filters" multi-check? */
  function matchesJiraFilters(s) {
    if (!jfOff.size) return true;
    const q = queueOf();
    if (!q) return true;
    const ids = filtersOf(s, q);
    return ids.length ? ids.some((id) => !jfOff.has(id)) : !jfOff.has(OTHER);
  }
  /** Turn one option on / off; `only` keeps just that one on. */
  function setJiraFilter(id, on, only = false) {
    const q = queueOf();
    const all = q ? [...q.filters.map((f) => f.id), OTHER] : [OTHER];
    if (only) { jfOff.clear(); for (const x of all) if (x !== id) jfOff.add(x); }
    else if (on) jfOff.delete(id);
    else jfOff.add(id);
  }
  /** Short label of the narrowing, e.g. "1 of 4". */
  function jiraFilterLabel() {
    const q = queueOf();
    const total = q ? q.filters.length + 1 : 1;
    return `${total - [...jfOff].filter((x) => x === OTHER || (q && q.filters.some((f) => f.id === x))).length} of ${total}`;
  }
  /** Names of the filters that are on (for the "hidden by" line). */
  function jiraFilterOnNames() {
    const q = queueOf();
    if (!q) return [];
    const names = shortNames(q.filters.map((f) => f.name));
    const out = q.filters.map((f, i) => (jfOff.has(f.id) ? null : names[i])).filter(Boolean);
    if (!jfOff.has(OTHER)) out.push('other conversations');
    return out;
  }

  // --------------------------------------------------------- Link dialog

  const $linkOverlay = $('link-overlay');
  const $linkForm = $('link-form');
  const $linkConv = $('link-conv');
  const $linkKey = $('link-key');
  const $linkPreview = $('link-preview');
  const $linkSuggWrap = $('link-sugg-wrap');
  const $linkSugg = $('link-sugg');
  const $linkError = $('link-error');
  const $linkUnlink = $('link-unlink');
  const $linkSave = $('link-save');
  let linkFor = null;
  let linkDoc = null;
  let previewTimer = null;
  let previewSeq = 0;

  function setLinkError(msg) {
    $linkError.textContent = msg || '';
    $linkError.hidden = !msg;
  }

  function localKey(v) {
    const m = /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-(\d{1,7})(?![0-9])/.exec(v || '');
    return m ? `${m[1].toUpperCase()}-${Number(m[2])}` : null;
  }

  async function paintPreview() {
    const key = localKey($linkKey.value);
    const seq = ++previewSeq;
    if (!key) { $linkPreview.hidden = true; return; }
    let r;
    try {
      r = await api(`/api/task/preview?key=${encodeURIComponent(key)}`);
    } catch (err) {
      if (seq !== previewSeq) return;
      $linkPreview.replaceChildren(el('div', 'l3', err.message));
      $linkPreview.hidden = false;
      return;
    }
    if (seq !== previewSeq) return;
    const l1 = el('div', 'l1');
    const k = el('span', 'task-key');
    k.append(icon('ticket'), el('span', null, r.key));
    l1.append(k);
    if (r.issue && r.issue.status) l1.append(pill(r.issue));
    if (r.issue && r.issue.type) l1.append(el('span', 'key-src', r.issue.type));
    const parts = [l1];
    if (r.issue && r.issue.summary) parts.push(el('div', 'l2', r.issue.summary));
    const others = r.sessions - (linkFor && linkFor.task && linkFor.task.key === r.key ? 1 : 0);
    let note = others > 0
      ? `${others} other conversation${others === 1 ? ' is' : 's are'} linked to this task (${r.folders.map(folderBase).join(', ')}).`
      : 'No other conversation is linked to this task yet.';
    if (r.issue && r.issue.subtask && r.issue.parent) note += ` It is a sub-task of ${r.issue.parent.key}, so it shows under that task.`;
    else if (!r.issue && info && info.configured && info.configured.jira) note += ' Jira has no such issue (or it is not visible to your token).';
    parts.push(el('div', 'l3', note));
    $linkPreview.replaceChildren(...parts);
    $linkPreview.hidden = false;
  }

  function openLink(s) {
    closeMenu();
    linkFor = s;
    setLinkError('');
    const meta = el('div', 'm');
    const f = el('span', 'f');
    f.append(icon('folder'), el('span', null, folderBase(s.projectLabel)));
    meta.append(f);
    if (s.branch) {
      const b = el('span', 'b');
      b.append(icon('git-branch'), el('span', null, s.branch));
      meta.append(b);
    }
    meta.append(el('span', null, timeAgo(s.mtime)), el('span', null, s.id.slice(0, 8)));
    $linkConv.replaceChildren(el('div', 't', s.title), meta);
    const cur = s.task && s.task.key;
    $linkKey.value = cur && s.task.sure ? cur : '';
    $linkUnlink.hidden = !(cur && s.task.sure);
    // Suggestions: the guess, then tasks worked on recently.
    const sugg = [];
    if (cur && !s.task.sure) {
      const c = el('button', 'task-chip guess');
      c.type = 'button';
      c.append(icon('ticket'), el('span', null, `${cur}? ${SOURCE_NOTE[s.task.source] ? SOURCE_NOTE[s.task.source].replace('guessed ', '') : ''}`));
      c.addEventListener('click', () => { $linkKey.value = cur; paintPreview(); $linkKey.focus(); });
      sugg.push(c);
    }
    const recent = ctx.allSessions()
      .filter((x) => x.task && x.task.key && x.task.sure && x.task.key !== cur)
      .sort((a, b) => b.mtime - a.mtime)
      .map((x) => rollupOf(x.task.key));
    for (const k of [...new Set(recent)].slice(0, 4)) {
      const c = el('button', 'task-chip');
      c.type = 'button';
      c.append(icon('ticket'), el('span', null, k));
      const issue = issueOf(k);
      c.title = issue && issue.summary ? issue.summary : k;
      c.addEventListener('click', () => { $linkKey.value = k; paintPreview(); $linkKey.focus(); });
      sugg.push(c);
    }
    $linkSugg.replaceChildren(...sugg);
    $linkSuggWrap.hidden = !sugg.length;
    $linkPreview.hidden = true;
    $linkOverlay.hidden = false;
    linkDoc = $linkOverlay.ownerDocument;
    linkDoc.addEventListener('keydown', onLinkKey, true);
    $linkKey.focus();
    $linkKey.select();
    if ($linkKey.value) paintPreview();
  }

  function closeLink() {
    $linkOverlay.hidden = true;
    if (linkDoc) linkDoc.removeEventListener('keydown', onLinkKey, true);
    linkDoc = null;
    linkFor = null;
  }
  function onLinkKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeLink(); }
  }

  $linkKey.addEventListener('input', () => {
    setLinkError('');
    clearTimeout(previewTimer);
    previewTimer = setTimeout(paintPreview, 250);
  });
  $('link-cancel').addEventListener('click', closeLink);
  $linkOverlay.addEventListener('click', (e) => { if (e.target === $linkOverlay) closeLink(); });
  $linkUnlink.addEventListener('click', async () => {
    const s = linkFor;
    if (!s) return;
    try { await link(s, null); closeLink(); } catch (err) { setLinkError(err.message); }
  });
  $linkForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = linkFor;
    if (!s) return;
    const v = $linkKey.value.trim();
    if (!v) { setLinkError('Type a task key or paste its Jira link.'); return; }
    $linkSave.disabled = true;
    try {
      const r = await api('/api/task/link', { method: 'POST', body: JSON.stringify({ id: s.id, slug: s.projectSlug, key: v }) });
      closeLink();
      toast(`Linked to ${r.key}`, 'ok');
      await ctx.refresh();
      load();
    } catch (err) {
      setLinkError(err.message);
    } finally {
      $linkSave.disabled = false;
    }
  });

  // ----------------------------------------------------- Task settings

  const $setOverlay = $('settings-overlay');
  const $setForm = $('settings-form');
  const $setError = $('settings-error');
  const $setRoutines = $('set-routines');
  const $setTokenState = $('set-token-state');
  const $setToken = $('set-token');
  const $setGh = $('set-gh');
  const $setGhLogin = $('set-gh-login');
  const $setFile = $('set-file-state');
  const $setGhWarn = $('set-gh-warn');
  /** gh's accounts from the last /api/settings?gh=1 (null = not known yet). */
  let ghAccounts = null;
  let ghActive = null;

  /** Task settings › Pull requests of: gh's accounts + "the active one". */
  function paintGhLogin(value) {
    const opt = (v, label) => { const o = el('option', null, label); o.value = v; return o; };
    $setGhLogin.replaceChildren();
    const list = ghAccounts || [];
    for (const a of list) $setGhLogin.append(opt(a.login, `${a.login}${a.active ? ' (active now)' : ''}${a.ok ? '' : ' (sign-in has a problem)'}`));
    if (value && !list.some((a) => a.login === value)) $setGhLogin.append(opt(value, ghAccounts ? `${value} (not signed in to gh)` : value));
    $setGhLogin.append(opt('', `The active gh account${ghActive ? ` (now ${ghActive})` : ''}`));
    $setGhLogin.value = value || '';
    paintGhWarn();
  }
  function paintGhWarn() {
    const v = $setGhLogin.value;
    const a = ghAccounts && ghAccounts.find((x) => x.login === v);
    const bad = !!(v && ghAccounts && (!a || !a.ok));
    $setGhWarn.hidden = !bad;
    if (bad) {
      $setGhWarn.replaceChildren(icon('hourglass'), el('span', null,
        `${v} is not signed in to gh: run gh auth login and sign in as ${v}. Until then the PRs read last are kept, and the header says from when.`));
    }
  }
  $setGhLogin.addEventListener('change', paintGhWarn);
  let setDoc = null;
  let current = null;
  let hasToken = false;
  /** @type {Map<string, { get: () => string[], set: (v: string[]) => void }>} */
  const pills = new Map();

  /** A list edited as removable pills + an input (Enter / comma / blur adds). */
  function pillEdit(box) {
    let values = [];
    const upper = box.dataset.upper === '1';
    const input = el('input', 'pill-input');
    input.type = 'text';
    input.spellcheck = false;
    input.placeholder = box.dataset.placeholder || 'add';
    input.setAttribute('aria-label', input.placeholder);
    const paint = () => {
      const nodes = values.map((v, i) => {
        const p = el('span', 'p');
        p.append(el('span', null, v));
        const x = el('button', 'pill-x');
        x.type = 'button';
        x.title = `Remove ${v}`;
        x.setAttribute('aria-label', x.title);
        x.append(icon('x'));
        x.addEventListener('click', () => { values.splice(i, 1); paint(); input.focus(); });
        p.append(x);
        return p;
      });
      box.replaceChildren(...nodes, input);
    };
    const add = () => {
      for (const part of input.value.split(',')) {
        let v = part.trim();
        if (upper) v = v.toUpperCase();
        if (v && !values.includes(v)) values.push(v);
      }
      input.value = '';
      paint();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); input.focus(); }
      else if (e.key === 'Backspace' && !input.value && values.length) { values.pop(); paint(); input.focus(); }
    });
    input.addEventListener('blur', () => { if (input.value.trim()) add(); });
    box.addEventListener('click', (e) => { if (e.target === box) input.focus(); });
    // peek: what it would hold, without turning the word being typed into a pill
    return { get: (peek) => { if (!peek && input.value.trim()) add(); return peek && input.value.trim() ? [...values, input.value.trim()] : values.slice(); }, set: (v) => { values = (v || []).slice(); paint(); } };
  }
  for (const box of $setForm.querySelectorAll('.pill-edit')) pills.set(box.dataset.list, pillEdit(box));

  let dragRoutine = null;

  /**
   * One routine in the settings table. The order is the saved order: the
   * first ones are the chips of the Routines row (the rest are behind +N)
   * and the button's menu follows it. Reorder by dragging the grip, or with
   * ↑ / ↓ while it has the focus.
   */
  function routineRow(r = { commands: [], label: '' }) {
    const tr = el('tr', 'rt-row');
    const grip = el('button', 'rt-grip');
    grip.type = 'button';
    grip.title = 'Drag to change the order (or ↑ / ↓): the first ones are shown in the Routines row';
    grip.setAttribute('aria-label', 'Move this routine up or down');
    grip.append(icon('grip-vertical'));
    // Only the grip starts a drag: the inputs keep normal text selection.
    grip.addEventListener('mousedown', () => { tr.draggable = true; });
    grip.addEventListener('mouseup', () => { tr.draggable = false; });
    tr.addEventListener('dragstart', (e) => {
      if (!tr.draggable) return;
      dragRoutine = tr;
      tr.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', 'routine'); } catch (err) { /* ignore */ }
    });
    tr.addEventListener('dragend', () => { tr.classList.remove('dragging'); tr.draggable = false; dragRoutine = null; });
    tr.addEventListener('dragover', (e) => {
      if (!dragRoutine || dragRoutine === tr || dragRoutine.parentElement !== tr.parentElement) return;
      e.preventDefault();
      const b = tr.getBoundingClientRect();
      tr.parentElement.insertBefore(dragRoutine, e.clientY < b.top + b.height / 2 ? tr : tr.nextSibling);
    });
    grip.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      const up = e.key === 'ArrowUp';
      const sib = up ? tr.previousElementSibling : tr.nextElementSibling;
      if (!sib) return;
      tr.parentElement.insertBefore(tr, up ? sib : sib.nextSibling);
      grip.focus();
    });
    const cmd = el('input', 'field-input mono');
    cmd.value = r.commands.join(' ');
    cmd.placeholder = '/command  /another-one';
    cmd.spellcheck = false;
    cmd.setAttribute('aria-label', 'First command(s), separated by spaces');
    const label = el('input', 'field-input');
    label.value = r.label;
    label.placeholder = 'Review PR';
    label.setAttribute('aria-label', 'Shown as');
    const x = el('button', 'pill-x');
    x.type = 'button';
    x.title = 'Remove this routine';
    x.setAttribute('aria-label', x.title);
    x.append(icon('trash'));
    x.addEventListener('click', () => tr.remove());
    const td = (n, cls) => { const c = el('td', cls); c.append(n); return c; };
    tr.append(td(grip, 'drag'), td(cmd, 'rt-cmd'), td(label), td(x));
    tr._get = () => ({ id: r.id, label: label.value.trim(), commands: cmd.value.split(/\s+/).filter(Boolean) });
    return tr;
  }

  // ------------------------------------------ settings: Jira filters

  const $setFilters = $('set-filters');
  const $setFilterIn = $('set-filter-add-in');
  const $setFilterErr = $('set-filter-error');
  let dragRow = null;

  /** One saved filter in the settings table: drag to reorder, command, where it runs. */
  function filterRow(f) {
    const tr = el('tr', 'qf-row');
    tr.dataset.id = f.id;
    const grip = el('td', 'drag');
    grip.append(icon('grip-vertical'));
    grip.title = 'Drag: a ticket in two filters uses the command of the upper one';
    tr.draggable = true;
    tr.addEventListener('dragstart', (e) => { dragRow = tr; tr.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', f.id); } catch (err) { /* ignore */ } });
    tr.addEventListener('dragend', () => { tr.classList.remove('dragging'); dragRow = null; });
    tr.addEventListener('dragover', (e) => {
      if (!dragRow || dragRow === tr) return;
      e.preventDefault();
      const r = tr.getBoundingClientRect();
      tr.parentElement.insertBefore(dragRow, e.clientY < r.top + r.height / 2 ? tr : tr.nextSibling);
    });
    // The name Jira gave it (saved when it was added, else from the last read).
    const known = queueOf() && queueOf().filters.find((x) => x.id === f.id);
    const fname = f.name || (known && !/^Filter \d+$/.test(known.name) ? known.name : '');
    const nameTd = el('td', 'qf-name');
    nameTd.append(el('b', null, fname || `Filter ${f.id}`));
    const site = current && current.settings && current.settings.jiraSite;
    const fid = el(site ? 'a' : 'div', 'fid', `filter ${f.id}`);
    if (site) { fid.href = `${site}/issues/?filter=${encodeURIComponent(f.id)}`; fid.target = '_blank'; fid.rel = 'noopener'; fid.title = 'Open the filter in Jira'; }
    nameTd.append(fid);
    const cmdTd = el('td');
    const cmd = el('input', 'field-input mono');
    cmd.value = f.command || '';
    cmd.placeholder = (current && current.settings.taskCommand) || '/command {key}';
    cmd.spellcheck = false;
    cmd.setAttribute('aria-label', `Command for ${fname || f.id}`);
    const how = el('div', 'qf-in');
    const run = el('select', 'field-input qf-run');
    for (const [v, label] of [['new', 'New session · last task folder'], ['resume', 'Resume the session named…']]) {
      const o = el('option', null, label);
      o.value = v;
      run.append(o);
    }
    run.value = f.run === 'resume' ? 'resume' : 'new';
    run.setAttribute('aria-label', 'Where the button runs it');
    const sess = el('input', 'field-input qf-sess');
    sess.value = f.session || '';
    sess.placeholder = 'session name';
    sess.setAttribute('aria-label', 'Name of the session to resume (its /rename)');
    const now = el('span', 'qf-now');
    const paintNow = () => {
      sess.hidden = run.value !== 'resume';
      const qf = queueOf() && queueOf().filters.find((x) => x.id === f.id);
      if (run.value === 'resume') {
        const same = qf && qf.run === 'resume' && qf.session.toLowerCase() === sess.value.trim().toLowerCase();
        now.textContent = !sess.value.trim() ? 'name the session' : same && qf.target ? `now ${qf.target.cwd}${qf.target.live ? ' (open)' : ''}` : same ? 'none with that name yet → a new session' : '';
      } else {
        now.textContent = qf && qf.folder ? `now ${qf.folder}` : '';
      }
    };
    run.addEventListener('change', paintNow);
    sess.addEventListener('input', paintNow);
    paintNow();
    how.append(run, sess, now);
    cmdTd.append(cmd, how);
    const x = el('button', 'pill-x');
    x.type = 'button';
    x.title = 'Remove this filter';
    x.setAttribute('aria-label', x.title);
    x.append(icon('trash'));
    x.addEventListener('click', () => tr.remove());
    const xTd = el('td');
    xTd.append(x);
    tr.append(grip, nameTd, cmdTd, xTd);
    tr._get = () => ({ id: f.id, name: fname, command: cmd.value.trim(), run: run.value, session: sess.value.trim() });
    return tr;
  }

  async function addFilter() {
    const v = $setFilterIn.value.trim();
    $setFilterErr.hidden = true;
    if (!v) return;
    const m = /^(\d{1,12})$/.exec(v) || /[?&]filter=(\d{1,12})(?:&|#|$)/.exec(v);
    if (!m) { $setFilterErr.textContent = 'Paste a filter link (…/issues/?filter=12345) or its number.'; $setFilterErr.hidden = false; return; }
    const id = String(Number(m[1]));
    if ([...$setFilters.children].some((tr) => tr.dataset.id === id)) { $setFilterErr.textContent = `Filter ${id} is already in the list.`; $setFilterErr.hidden = false; return; }
    const btn = $('set-filter-add');
    btn.disabled = true;
    let name = '';
    try {
      const r = await api(`/api/jira/filter?id=${encodeURIComponent(id)}`);
      if (r.ok) name = r.name;
      else { $setFilterErr.textContent = `${r.error} It is added anyway; the name shows once Jira can read it.`; $setFilterErr.hidden = false; }
    } catch (err) {
      $setFilterErr.textContent = err.message;
      $setFilterErr.hidden = false;
    } finally {
      btn.disabled = false;
    }
    $setFilters.append(filterRow({ id, name, command: '', run: 'new', session: '' }));
    $setFilterIn.value = '';
  }
  $('set-filter-add').addEventListener('click', addFilter);
  $setFilterIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addFilter(); } });

  // --------------------------------------- settings: terminal + trash

  /**
   * Windows Terminal's tab bar: drawn from its theme (one for all its
   * windows), not from a tab's colours — csm can switch it to its theme
   * "CSM Follow", whose tab bar takes the colour of the terminal in front.
   * @param {{ follows: boolean, files: { path: string, follows: boolean, theme: *, error?: string }[] }|null} tb
   */
  function paintTabBar(tb) {
    const row = $('set-term-tabbar');
    row.hidden = !tb || !tb.files || !tb.files.length;
    if (row.hidden) return;
    const text = $('set-term-tabbar-text');
    const btn = $('set-term-tabbar-btn');
    const other = tb.files.find((f) => !f.follows) || tb.files[0];
    const themeName = (v) => (v == null ? 'dark' : typeof v === 'string' ? v : 'as Windows');
    const broken = tb.files.find((f) => f.error);
    row.classList.toggle('on', tb.follows);
    if (tb.follows) {
      text.textContent = 'It takes the colour of the terminal in front: light above a light one, dark above a dark one (Windows Terminal theme “CSM Follow”, in all its windows).';
      btn.textContent = 'Put the old theme back';
    } else {
      text.textContent = `Windows Terminal draws it from its theme (“${themeName(other.theme)}” now), the same in all its windows, so it doesn't change with a tab's colours. `
        + 'csm can set a theme whose tab bar takes the colour of the terminal in front. It edits Windows Terminal\'s settings.json for that and keeps a copy as settings.json.csm-backup.';
      btn.textContent = 'Make it follow the terminal';
    }
    if (broken) text.textContent += ` Couldn't read ${broken.path}: ${broken.error}`;
    btn.disabled = false;
    btn.onclick = async () => {
      btn.disabled = true;
      setSetError('');
      try {
        const r = await api('/api/terminal/tabbar', { method: 'POST', body: JSON.stringify({ follow: !tb.follows }) });
        paintTabBar(r.tabBar);
        toast(r.tabBar.follows ? 'The tab bar of Windows Terminal follows the terminal colours now' : 'Windows Terminal has its old theme back', 'ok');
      } catch (err) {
        setSetError(`Couldn't change Windows Terminal's theme: ${err.message}`);
        btn.disabled = false;
      }
    };
  }

  function paintTerminal(t) {
    const box = $('set-term-state');
    box.replaceChildren();
    $('set-term-sec').classList.toggle('na', !t || !t.wt);
    paintTabBar(t && t.wt ? t.tabBar : null);
    if (!t || !t.wt) {
      box.append(el('span', null, 'Windows Terminal is not installed here: terminals keep their own colours.'));
      return;
    }
    const list = $('set-term-schemes');
    list.replaceChildren(...(t.schemes || []).map((n) => { const o = document.createElement('option'); o.value = n; return o; }));
    if (t.installed) {
      box.className = 'hint';
      box.append(icon('circle-check'), el('span', null, ` CSM Dark and CSM Light are installed (${t.fragment}). Windows Terminal reads new schemes when it starts: if it was already open, close all its windows once. In a light terminal claude starts in its light theme.`));
    } else {
      box.className = 'hint';
      box.append(el('span', null, 'CSM Dark and CSM Light are added to Windows Terminal the first time they are used. '));
      const b = el('button', 'btn btn-ghost', 'Add them now');
      b.type = 'button';
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          const r = await api('/api/terminal/install', { method: 'POST', body: '{}' });
          paintTerminal({ ...t, installed: true, fragment: r.path });
        } catch (err) { setSetError(err.message); b.disabled = false; }
      });
      box.append(b);
    }
  }

  const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
  async function paintTrash() {
    const box = $('set-trash-text');
    const btn = $('set-trash-empty');
    btn.hidden = true;
    box.textContent = 'Reading the trash…';
    let t;
    try { t = await api('/api/trash?days=30'); } catch (err) { box.textContent = `Couldn't read the trash: ${err.message}`; return; }
    if (!t.count) { box.textContent = 'The trash is empty.'; return; }
    box.textContent = `${t.count} conversation${t.count === 1 ? '' : 's'} · ${fmtBytes(t.bytes)}. `
      + (t.older ? `${t.older} of them were deleted more than ${t.days} days ago (${fmtBytes(t.olderBytes)}).` : `None was deleted more than ${t.days} days ago.`);
    btn.hidden = !t.older;
    btn.onclick = async () => {
      const ok = await ctx.confirmModal({
        heading: 'Delete for good?',
        title: `${t.older} conversation${t.older === 1 ? '' : 's'} deleted more than ${t.days} days ago (${fmtBytes(t.olderBytes)})`,
        path: '',
        confirmLabel: 'Delete for good',
        note: 'They are removed from csm\'s trash for good: they can\'t be restored afterwards.',
      });
      if (!ok) return;
      btn.disabled = true;
      try {
        const r = await api('/api/trash/empty', { method: 'POST', body: JSON.stringify({ olderThanDays: t.days }) });
        toast(`Deleted ${r.removed} conversation${r.removed === 1 ? '' : 's'} from the trash for good`, 'ok');
      } catch (err) {
        toast(`Couldn't empty the trash: ${err.message}`, 'err');
      } finally {
        btn.disabled = false;
        paintTrash();
      }
    };
  }

  function paintToken() {
    $setTokenState.replaceChildren();
    if (hasToken) {
      $setTokenState.append(icon('shield-check'), el('span', null, ' A token is stored (encrypted). Paste a new one to replace it. '));
      const rm = el('button', 'btn btn-text-danger', 'Remove it');
      rm.type = 'button';
      rm.addEventListener('click', async () => {
        try {
          await api('/api/settings/jira-token', { method: 'POST', body: JSON.stringify({ clear: true }) });
          hasToken = false;
          paintToken();
          load({ force: true });
        } catch (err) { setSetError(err.message); }
      });
      $setTokenState.append(rm);
    } else {
      $setTokenState.append(el('span', null, current && !current.canStoreToken
        ? 'No token stored. Outside Windows, set CSM_JIRA_TOKEN and CSM_JIRA_EMAIL before starting csm.'
        : 'No token stored. Create one at id.atlassian.com → Security → API tokens.'));
    }
  }

  function setSetError(msg) {
    $setError.textContent = msg || '';
    $setError.hidden = !msg;
  }

  /** @param {string} [tab]  the tab to show (settingsTabs.js), else the last one used */
  async function openSettings(tab) {
    closeMenu();
    setSetError('');
    let r;
    try {
      r = await api('/api/settings');
    } catch (err) {
      toast(`Couldn't read the settings: ${err.message}`, 'err');
      return;
    }
    current = r;
    hasToken = r.hasJiraToken;
    fill(r.settings);
    $setToken.value = '';
    $setFilterIn.value = '';
    $setFilterErr.hidden = true;
    $('set-stg-state').replaceChildren();
    $setFile.hidden = true;
    paintReviewLog(r.reviewLog);
    $('set-chat-token').className = r.chatToken ? 'ok-line' : 'hint';
    $('set-chat-token').replaceChildren(...(r.chatToken ? [icon('circle-check'), el('span', null, 'The token of the chat\'s command line tool is on this computer. It is only sent to the saved chat address.')]
      : [el('span', null, 'No token found: make one in the chat\'s settings for its command line tool (tc), and csm uses the same file.')]));
    paintTerminal(r.terminal);
    paintTrash();
    paintToken();
    $setGh.replaceChildren(el('span', null, 'Checking gh…'));
    ghAccounts = null;
    ghActive = null;
    paintGhLogin(r.settings.githubLogin || '');
    api('/api/settings?gh=1').then((g) => {
      const gh = g.gh || {};
      $setGh.replaceChildren();
      const others = (gh.accounts || []).filter((a) => a.login !== gh.login).map((a) => a.login);
      if (gh.signedIn) { $setGh.className = 'ok-line'; $setGh.append(icon('circle-check'), el('span', null, `gh is signed in${gh.login ? ` as ${gh.login}${others.length ? ` (active), also ${others.join(', ')}` : ''}` : ''}`)); }
      else { $setGh.className = 'hint'; $setGh.append(el('span', null, gh.installed ? 'gh is installed but not signed in — run gh auth login. PRs stay hidden until then.' : 'gh (GitHub CLI) is not installed — PRs stay hidden.')); }
      if (gh.installed) {
        ghAccounts = gh.accounts || [];
        ghActive = gh.login || null;
        if (!ghAccounts.length && gh.login) ghAccounts = [{ login: gh.login, active: true, ok: true }]; // gh without --json
        paintGhLogin($setGhLogin.value);
      }
    }).catch(() => {});
    $setOverlay.hidden = false;
    setDoc = $setOverlay.ownerDocument;
    setDoc.addEventListener('keydown', onSetKey, true);
    // Cards (cardView.js): kept in this window, saved with the rest.
    if (ctx.cardView) ctx.cardView.opened($('st-panel-cards'), setTabs.paint);
    setTabs.opened(typeof tab === 'string' ? tab : undefined);
    $setForm.querySelector('.st-tab[aria-selected="true"]').focus();
  }

  /** Put settings in the form: when it opens, and from Import. */
  function fill(s) {
    $('set-site').value = s.jiraSite;
    $('set-email').value = s.jiraEmail;
    $('set-taskcmd').value = s.taskCommand;
    for (const cb of $setForm.querySelectorAll('[data-src]')) cb.checked = s.keySources[cb.dataset.src] !== false;
    pills.get('projectKeys').set(s.projectKeys);
    pills.get('finishedStatuses').set(s.finishedStatuses);
    pills.get('githubRepos').set(s.githubRepos);
    for (const k of ['inProgress', 'merged', 'inReview', 'ready', 'released']) pills.get(`rules.${k}`).set(s.rules[k]);
    $('set-refresh').value = String(s.refreshMinutes);
    $('set-pr-every').value = String(s.prMinutes);
    $('set-idle').checked = s.refreshOnIdle;
    $('set-rq-on').checked = s.reviewRemindDays > 0;
    $('set-rq-days').value = String(s.reviewRemindDays || 2);
    $('set-rq-days').disabled = !(s.reviewRemindDays > 0);
    $('set-approvals').value = String(s.approvalsNeeded || 1);
    pills.get('skipPrLabels').set(s.skipPrLabels || []);
    $('set-chat-site').value = s.chat.site;
    pills.get('chatRooms').set(s.chat.rooms);
    $('set-chat-state').replaceChildren();
    $('set-develop').value = s.rules.developBranch;
    $('set-master').value = s.rules.masterBranch;
    for (const inp of $setForm.querySelectorAll('[data-rule]')) inp.value = s.rules.commands[inp.dataset.rule] || '';
    $setRoutines.replaceChildren(...s.routines.map((x) => routineRow(x)));
    $setFilters.replaceChildren(...s.jiraFilters.map((f) => filterRow(f)));
    pills.get('skipProjects').set(s.skipProjects);
    $('set-q-hide').checked = s.queueHideStarted;
    $('set-q-menu').checked = s.queueInMenu;
    $('set-term').value = s.terminalColors;
    $('set-term-tabs').checked = !!s.terminalTabs;
    $('set-term-dark').value = s.terminalSchemes.dark;
    $('set-term-light').value = s.terminalSchemes.light;
    $('set-stg-book').value = s.staging.workbook;
    $('set-stg-link').value = s.staging.link || '';
    $('set-stg-name').value = s.staging.name;
    pills.get('stagingTesters').set(s.staging.testers);
    $('set-stg-every').value = String(s.staging.every);
    for (const tr of $('set-deploy-envs').children) {
      const e = s.deploys.envs[Number(tr.dataset.env)] || { name: '', branch: '', workflows: [] };
      tr.querySelector('[data-f=name]').value = e.name;
      tr.querySelector('[data-f=branch]').value = e.branch;
      tr.querySelector('[data-f=workflows]').value = e.workflows.join(', ');
    }
    $('set-remerge').value = s.deploys.remerge;
    $('set-askqa').value = s.deploys.askQa;
    $('set-services').value = s.deploys.services.map((x) => `${x.folder} = ${x.runs.join(', ')}`).join('\n');
    $('set-dep-chat').value = s.deploys.chat || '';
    $('set-dep-zones').value = (s.deploys.zones || []).map((z) => `${z.name} = ${z.tz}`).join(', ');
    $('set-dep-affects').value = (s.deploys.affects || []).map((a) => `${a.run} = ${a.who}`).join('\n');
    $('set-batch-post').value = s.batch.post;
    $('set-batch-sections').value = s.batch.sections.join(', ');
    $('set-deploy-every').value = String(s.deploys.every);
    paintGhLogin(s.githubLogin || '');
    if (ctx.hooks && ctx.hooks.settingsOpen) ctx.hooks.settingsOpen(s);
    if (ctx.quiet) ctx.quiet().settingsOpen(s, current && current.quiet);
  }

  /** Task settings › Review requests: what the log holds. */
  function paintReviewLog(st) {
    const box = $('set-rq-stats');
    box.replaceChildren();
    if (!st || !st.count) {
      box.className = 'hint';
      box.append(el('span', null, 'No request recorded yet.'));
      return;
    }
    const day = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    const span = day(st.first) === day(st.last) ? day(st.last) : `${day(st.first)} – ${day(st.last)}`;
    box.className = 'ok-line';
    box.append(icon('circle-check'), el('span', null, `${st.count} request${st.count === 1 ? '' : 's'} read, for ${st.prs} PR${st.prs === 1 ? '' : 's'} (${span})`));
  }
  /** Team chat › Test: the rooms typed, at the saved address (the agent sends the token nowhere else). */
  $('set-chat-test').addEventListener('click', async () => {
    const out = $('set-chat-state');
    const say = (cls, text) => { const x = el('span', cls); if (cls === 'ok-line') x.append(icon('circle-check')); x.append(el('span', null, text)); return x; };
    const s = collect(true).chat;
    if (!s.site || s.site !== current.settings.chat.site) return out.replaceChildren(say('hint', 'Save the address first, then test.'));
    $('set-chat-test').disabled = true;
    out.replaceChildren(say('hint', 'Reading…'));
    try {
      const r = await api('/api/chat/test', { method: 'POST', body: JSON.stringify({ rooms: s.rooms }) });
      out.replaceChildren(...(r.rooms || []).map((x) => (x.ok
        ? say('ok-line', `${x.room}: ${x.n} post${x.n === 1 ? '' : 's'} with your PRs${x.since ? ` since ${new Date(x.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}` : ''}`)
        : say('gh-warn', `${x.room}: ${x.error}`))), ...(r.error ? [say('gh-warn', r.error)] : []));
    } catch (err) {
      out.replaceChildren(say('gh-warn', err.message));
    } finally {
      $('set-chat-test').disabled = false;
    }
  });
  $('set-rq-on').addEventListener('change', () => { $('set-rq-days').disabled = !$('set-rq-on').checked; });

  function closeSettings() {
    $setOverlay.hidden = true;
    setTabs.closed();
    if (setDoc) setDoc.removeEventListener('keydown', onSetKey, true);
    setDoc = null;
  }
  function onSetKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSettings(); }
  }

  /**
   * The settings as the form has them. `peek`: only looking (which tabs have
   * changes): the word being typed in a list of pills stays as it is.
   */
  function collect(peek = false) {
    const s = JSON.parse(JSON.stringify(current.settings));
    s.jiraSite = $('set-site').value.trim();
    s.jiraEmail = $('set-email').value.trim();
    s.taskCommand = $('set-taskcmd').value.trim();
    for (const cb of $setForm.querySelectorAll('[data-src]')) s.keySources[cb.dataset.src] = cb.checked;
    s.projectKeys = pills.get('projectKeys').get(peek);
    s.finishedStatuses = pills.get('finishedStatuses').get(peek);
    s.githubRepos = pills.get('githubRepos').get(peek);
    s.githubLogin = $setGhLogin.value;
    for (const k of ['inProgress', 'merged', 'inReview', 'ready', 'released']) s.rules[k] = pills.get(`rules.${k}`).get(peek);
    s.refreshMinutes = Number($('set-refresh').value);
    s.prMinutes = Number($('set-pr-every').value) || s.prMinutes;
    s.refreshOnIdle = $('set-idle').checked;
    s.reviewRemindDays = $('set-rq-on').checked ? Number($('set-rq-days').value) || 2 : 0;
    s.approvalsNeeded = Math.min(5, Math.max(1, Math.round(Number($('set-approvals').value) || 1)));
    s.skipPrLabels = pills.get('skipPrLabels').get(peek);
    const chatSite = $('set-chat-site').value.trim();
    // A page of the chat may be pasted: only its address counts.
    s.chat = { site: /^https:\/\/[^/]+\//.test(chatSite) ? chatSite.split('/').slice(0, 3).join('/') : chatSite, rooms: pills.get('chatRooms').get(peek) };
    s.rules.developBranch = $('set-develop').value.trim();
    s.rules.masterBranch = $('set-master').value.trim();
    for (const inp of $setForm.querySelectorAll('[data-rule]')) s.rules.commands[inp.dataset.rule] = inp.value.trim();
    s.routines = [...$setRoutines.children].map((tr) => tr._get()).filter((x) => x.label || x.commands.length);
    s.jiraFilters = [...$setFilters.children].map((tr) => tr._get());
    s.skipProjects = pills.get('skipProjects').get(peek);
    s.queueHideStarted = $('set-q-hide').checked;
    s.queueInMenu = $('set-q-menu').checked;
    s.terminalColors = $('set-term').value;
    s.terminalTabs = $('set-term-tabs').checked;
    s.terminalSchemes = { dark: $('set-term-dark').value.trim(), light: $('set-term-light').value.trim() };
    s.staging = {
      workbook: $('set-stg-book').value.trim().replace(/^"(.*)"$/, '$1'),
      link: $('set-stg-link').value.trim().replace(/^"(.*)"$/, '$1'),
      name: $('set-stg-name').value.trim(),
      testers: pills.get('stagingTesters').get(peek),
      every: Number($('set-stg-every').value) || 15,
    };
    s.deploys = {
      envs: [...$('set-deploy-envs').children].map((tr) => ({
        name: tr.querySelector('[data-f=name]').value.trim(),
        branch: tr.querySelector('[data-f=branch]').value.trim(),
        workflows: tr.querySelector('[data-f=workflows]').value.split(',').map((x) => x.trim()).filter(Boolean),
      })).filter((e) => e.name || e.branch || e.workflows.length),
      remerge: $('set-remerge').value.trim(),
      askQa: $('set-askqa').value.trim(),
      services: $('set-services').value.split('\n').map((l) => l.split('=')).filter((p) => p[0].trim())
        .map(([folder, ...runs]) => ({ folder: folder.trim().replace(/^\/+|\/+$/g, ''), runs: runs.join('=').split(',').map((x) => x.trim()).filter(Boolean) })),
      every: Number($('set-deploy-every').value) || 5,
      chat: $('set-dep-chat').value.trim(),
      zones: $('set-dep-zones').value.split(',').map((x) => x.split('=').map((y) => y.trim())).filter((p) => p[0]).map(([name, tz]) => ({ name, tz: tz || '' })),
      affects: $('set-dep-affects').value.split('\n').map((x) => x.split('=')).filter((p) => p[0].trim()).map(([run, ...who]) => ({ run: run.trim(), who: who.join('=').trim() })),
    };
    s.batch = { post: $('set-batch-post').value.trim(), sections: $('set-batch-sections').value.split(',').map((x) => x.trim()).filter(Boolean) };
    if (ctx.hooks && ctx.hooks.settingsCollect) ctx.hooks.settingsCollect(s);
    if (ctx.quiet) ctx.quiet().settingsCollect(s);
    return s;
  }
  const setTabs = createSettingsTabs($setForm, {
    collect: () => collect(true),
    extra: () => [...($setToken.value.trim() ? ['jira'] : []), ...(ctx.cardView && ctx.cardView.changed() ? ['cards'] : [])],
  });
  $('set-stg-test').addEventListener('click', () => staging.test($('set-stg-test'), $('set-stg-state'), {
    workbook: $('set-stg-book').value.trim().replace(/^"(.*)"$/, '$1'),
    link: $('set-stg-link').value.trim().replace(/^"(.*)"$/, '$1'),
    name: $('set-stg-name').value.trim(),
  }, (address, link) => {
    $('set-stg-book').value = address;
    if (link && !$('set-stg-link').value.trim()) $('set-stg-link').value = link;
    setTabs.paint();
  }));

  /**
   * What the server dropped as invalid, so the user is told instead of losing
   * it silently, and the tab each one is on.
   * @returns {{ tab: string, text: string }[]}
   */
  function dropped(sent, saved) {
    const list = [];
    let tab = 'tasks';
    const out = { push: (text) => list.push({ tab, text }) };
    if (sent.jiraSite && !saved.jiraSite) out.push('Jira site (must be https://…)');
    if (sent.taskCommand && !saved.taskCommand) out.push('task command (must start with /)');
    if (sent.auto && sent.auto.command && !(saved.auto && saved.auto.command)) out.push('command for Auto (must start with /)');
    const lost = (a, b) => a.filter((x) => !b.includes(x));
    const pk = lost(sent.projectKeys.map((x) => x.toUpperCase()), saved.projectKeys);
    if (pk.length) out.push(`project keys ${pk.join(', ')}`);
    if (sent.routines.length !== saved.routines.length) out.push('a routine without a label or a /command');
    tab = 'github';
    const repos = lost(sent.githubRepos, saved.githubRepos);
    if (repos.length) out.push(`repositories ${repos.join(', ')} (owner/name)`);
    if (sent.chat && sent.chat.site && !saved.chat.site) out.push('team chat address (must be https://…)');
    tab = 'next';
    for (const k of Object.keys(sent.rules.commands)) if (sent.rules.commands[k] && !saved.rules.commands[k]) out.push(`command “${sent.rules.commands[k]}”`);
    tab = 'jira';
    for (const f of sent.jiraFilters) {
      const g = saved.jiraFilters.find((x) => x.id === f.id);
      if (f.command && g && !g.command) out.push(`command “${f.command}” of filter ${f.id}`);
    }
    const sp = lost(sent.skipProjects.map((x) => x.toUpperCase()), saved.skipProjects);
    if (sp.length) out.push(`projects ${sp.join(', ')}`);
    tab = 'app';
    for (const k of ['dark', 'light']) if (sent.terminalSchemes[k] && sent.terminalSchemes[k] !== saved.terminalSchemes[k]) out.push(`scheme name “${sent.terminalSchemes[k]}”`);
    tab = 'today';
    if (sent.plan) for (const p of lost(sent.plan.files, saved.plan.files)) out.push(`plan file “${p}” (a full path to a .md or .txt file)`);
    tab = 'deploys';
    for (const e of sent.deploys.envs) if (!saved.deploys.envs.some((x) => x.branch === e.branch)) out.push(`environment “${e.name || e.branch}” (a short name and a branch, each once)`);
    for (const [a, b] of [[sent.deploys.askQa, saved.deploys.askQa], [sent.batch.post, saved.batch.post]]) if (a && !b) out.push(`command “${a}”`);
    for (const x of sent.deploys.services) if (!saved.deploys.services.some((y) => y.folder.toLowerCase() === x.folder.toLowerCase())) out.push(`service folder “${x.folder}”`);
    if (sent.deploys.chat && !saved.deploys.chat) out.push('link of the team chat (https://…)');
    for (const z of sent.deploys.zones || []) if (!saved.deploys.zones.some((x) => x.name === z.name)) out.push(`time zone “${z.name} = ${z.tz}” (like CET = Europe/Paris)`);
    for (const a of sent.deploys.affects || []) if (!saved.deploys.affects.some((x) => x.run === a.run)) out.push(`who is affected “${a.run}” (service = people)`);
    if (sent.deploys.remerge && !saved.deploys.remerge) out.push(`command “${sent.deploys.remerge}”`);
    tab = 'staging';
    if (sent.staging.workbook && !saved.staging.workbook) out.push('workbook (an https://….sharepoint.com/… address, or a full path to an .xlsx file)');
    if (sent.staging.link && !saved.staging.link) out.push('sharing link (Share › Copy link: https://….sharepoint.com/:x:/…)');
    if (sent.staging.name && !saved.staging.name) out.push(`name “${sent.staging.name}”`);
    const ts = lost(sent.staging.testers, saved.staging.testers);
    if (ts.length) out.push(`tester ${ts.join(', ')}`);
    return list;
  }

  $('set-routine-add').addEventListener('click', () => {
    const tr = routineRow();
    $setRoutines.append(tr);
    tr.querySelector('input').focus();
  });
  $('settings-cancel').addEventListener('click', closeSettings);
  $setOverlay.addEventListener('click', (e) => { if (e.target === $setOverlay) closeSettings(); });
  $('set-test').addEventListener('click', async () => {
    const btn = $('set-test');
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = 'Testing…';
    try {
      const r = await api('/api/jira/test', {
        method: 'POST',
        body: JSON.stringify({ site: $('set-site').value.trim(), email: $('set-email').value.trim(), token: $setToken.value.trim() || undefined }),
      });
      $setTokenState.replaceChildren();
      if (r.ok) { $setTokenState.className = 'ok-line'; $setTokenState.append(icon('circle-check'), el('span', null, `Jira answered${r.name ? `: signed in as ${r.name}` : ''}.`)); }
      else { $setTokenState.className = 'hint err'; $setTokenState.append(el('span', null, r.error || 'Jira refused.')); }
    } catch (err) {
      $setTokenState.className = 'hint err';
      $setTokenState.replaceChildren(el('span', null, err.message));
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  });
  $setForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    setSetError('');
    const save = $('settings-save');
    save.disabled = true;
    // Cards are this window's own (localStorage): kept whatever the agent says.
    if (ctx.cardView) ctx.cardView.commit();
    try {
      const sent = collect();
      const r = await api('/api/settings', { method: 'POST', body: JSON.stringify({ settings: sent }) });
      const token = $setToken.value.trim();
      if (token) {
        await api('/api/settings/jira-token', { method: 'POST', body: JSON.stringify({ email: r.settings.jiraEmail, token }) });
        $setToken.value = '';
      }
      const lost = dropped(sent, r.settings);
      current.settings = r.settings;
      if (lost.length) {
        await openSettings(lost[0].tab); // shows what was kept, on the tab of the first one
        setSetError(`Saved, but these were not valid and were left out: ${lost.map((x) => x.text).join('; ')}.`);
      } else {
        closeSettings();
        toast('Task settings saved', 'ok');
      }
      if (ctx.hooks && ctx.hooks.settingsSaved) ctx.hooks.settingsSaved(r.settings);
      await ctx.refresh();
      load({ force: true }).then(() => ctx.rerender());
    } catch (err) {
      setSetError(err.message);
    } finally {
      save.disabled = false;
    }
  });

  // ----------------------------------------------- settings file (App tab)

  /** The line under Export / Import: what happened, then what to look at. */
  function paintFile(kind, text, more = []) {
    $setFile.replaceChildren();
    $setFile.hidden = false;
    const head = el('div', kind === 'err' ? 'new-error' : 'ok-line');
    if (kind !== 'err') head.append(icon('circle-check'));
    head.append(el('span', null, text));
    $setFile.append(head);
    for (const m of more) {
      const line = el('div', 'hint');
      line.append(icon('circle-alert'), el('span', null, m));
      $setFile.append(line);
    }
    $setFile.scrollIntoView({ block: 'nearest' });
  }

  /** Export: what is saved (not what is being typed), plus this window's Cards choice. */
  $('set-export').addEventListener('click', () => {
    const out = {
      csm: 'settings',
      version: current.version || '',
      exportedAt: new Date().toISOString(),
      settings: current.settings,
      ...(ctx.cardView ? { cards: ctx.cardView.state() } : {}),
    };
    const day = new Date();
    const name = `csm-settings-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}.json`;
    const doc = $setForm.ownerDocument;
    const url = URL.createObjectURL(new Blob([`${JSON.stringify(out, null, 2)}\n`], { type: 'application/json' }));
    const a = doc.createElement('a');
    a.href = url;
    a.download = name;
    doc.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    const unsaved = setTabs.changes();
    paintFile('ok', `Exported to ${name}. The Jira token is not in it.`,
      unsaved.length ? [`Exported what is saved: the changes not saved yet (${unsaved.map((x) => TAB_NAMES[x]).join(', ')}) are not in it.`] : []);
  });

  $('set-import').addEventListener('click', () => {
    const inp = $('set-import-file');
    inp.value = '';
    inp.click();
  });
  $('set-import-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) await importSettings(file);
  });

  /**
   * A file exported here (`{csm: 'settings', settings, cards}`), or a copy of
   * csm-settings.json itself. The agent checks every field as on a save; the
   * dialog is filled with what is valid and nothing is kept until Save.
   * @param {File} file
   */
  async function importSettings(file) {
    if (file.size > 1_000_000) return paintFile('err', `${file.name} is too big for a settings file.`);
    let raw;
    try {
      raw = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
    } catch {
      return paintFile('err', `${file.name} is not a JSON file.`);
    }
    const wrapped = raw && raw.csm === 'settings' && raw.settings && typeof raw.settings === 'object';
    const sent = wrapped ? raw.settings : raw;
    const known = Object.keys(current.settings);
    if (!sent || typeof sent !== 'object' || Array.isArray(sent) || !Object.keys(sent).some((k) => known.includes(k))) {
      return paintFile('err', `${file.name} is not a csm settings file.`);
    }
    let s;
    try {
      s = (await api('/api/settings/check', { method: 'POST', body: JSON.stringify({ settings: sent }) })).settings;
    } catch (err) {
      return paintFile('err', `Couldn't read ${file.name}: ${err.message}`);
    }
    const notes = [];
    // The stored Jira token goes to the saved site: a file must not move it elsewhere.
    const site = current.settings.jiraSite;
    if (hasToken && site && s.jiraSite !== site) {
      if (s.jiraSite) notes.push(`The file names another Jira site (${s.jiraSite}). ${site} is kept, because your stored token is sent to it: change the site on the Tasks tab and paste that site's token.`);
      s.jiraSite = site;
      if (!s.jiraEmail) s.jiraEmail = current.settings.jiraEmail;
    }
    // The chat's token is on this computer: a file never says where it goes.
    const mine = current.settings.chat.site;
    if (s.chat.site !== mine) {
      if (s.chat.site) notes.push(`The file names a team chat (${s.chat.site}). Your token would be sent there, so it is not taken over: type the address yourself on the GitHub tab.`);
      s.chat.site = mine;
    }
    let lost = [];
    try { lost = dropped(overlay(s, sent), s); } catch { /* an odd file: what is valid is shown */ }
    if (lost.length) notes.push(`Not valid, left out: ${lost.map((x) => x.text).join('; ')}.`);
    current = { ...current, settings: s };
    fill(s);
    if (wrapped && raw.cards && typeof raw.cards === 'object' && ctx.cardView) ctx.cardView.load(raw.cards);
    setTabs.paint();
    const from = wrapped && raw.exportedAt && Number.isFinite(Date.parse(raw.exportedAt))
      ? ` (exported ${new Date(raw.exportedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}${raw.version ? ` from version ${raw.version}` : ''})` : '';
    setTimeout(() => {
      const ch = setTabs.changes();
      paintFile('ok', ch.length
        ? `Read ${file.name}${from}. Check the tabs marked with a dot (${ch.map((x) => TAB_NAMES[x]).join(', ')}), then Save. Cancel keeps your settings as they are.`
        : `Read ${file.name}${from}: the same as your settings, nothing to save.`, notes);
    }, 80);
  }

  /**
   * `raw` laid over `base` where the types agree (so `dropped` can compare
   * what the file asked for with what was kept, whatever the file left out).
   */
  function overlay(base, raw) {
    if (Array.isArray(base)) return Array.isArray(raw) ? raw : base;
    if (base && typeof base === 'object') {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
      const out = { ...base };
      for (const k of Object.keys(base)) if (k in raw) out[k] = overlay(base[k], raw[k]);
      return out;
    }
    return typeof raw === typeof base ? raw : base;
  }

  $settingsBtn.addEventListener('click', () => openSettings());
  $sync.addEventListener('click', () => openSettings());

  // ------------------------------------------------- new-session helpers

  /**
   * A ticket of the saved Jira filters ("From Jira", last read), also the
   * ones folded away — except another team's project (skipProjects).
   * @returns {{ key: string, summary: string, status: string|null,
   *   statusCategory?: string, filter: string, filterName: string,
   *   command: string|null, linkable: boolean, due: string|null,
   *   dueLabel: { text: string, cls: string }|null }|null}
   */
  function jiraTicket(key) {
    const q = queueOf();
    if (!q || !key) return null;
    const it = [...(q.items || []), ...(q.others || [])].find((x) => x.key === key && x.why !== 'skipped');
    if (!it) return null;
    const names = shortNames(q.filters.map((f) => f.name));
    const i = q.filters.findIndex((f) => f.id === it.filter);
    return {
      key: it.key,
      summary: it.summary || '',
      status: it.status || null,
      statusCategory: it.statusCategory,
      filter: it.filter,
      filterName: i >= 0 ? names[i] : it.filter,
      command: it.command || null,
      linkable: !!it.linkable,
      due: it.due || null,
      dueLabel: it.dueLabel || null,
    };
  }

  /**
   * The New session dialog's Task list: active (not finished) tasks that have
   * conversations, most recent first, then the tickets of the saved Jira
   * filters that are not among them, in the "From Jira" order (due date,
   * priority, filter). A ticket with no conversation yet is what a new
   * session is most often for, and it used to be missing: typing its key
   * said "None of your tasks matches".
   */
  function taskOptions() {
    const seen = new Map();
    for (const s of ctx.allSessions().slice().sort((a, b) => b.mtime - a.mtime)) {
      const k = s.task && s.task.key && s.task.sure ? rollupOf(s.task.key) : null;
      if (!k || seen.has(k)) continue;
      const t = taskInfo(k);
      if (t && t.finished) continue;
      seen.set(k, { key: k, summary: (t && t.issue && t.issue.summary) || s.title, status: t && t.issue ? t.issue.status : null });
    }
    const out = [...seen.values()].slice(0, 30);
    const q = queueOf();
    if (q) {
      const listed = new Set(out.map((o) => o.key));
      for (const it of [...(q.items || []), ...(q.others || [])]) {
        if (listed.has(it.key) || it.why === 'skipped') continue;
        listed.add(it.key);
        const j = jiraTicket(it.key);
        if (j) out.push({ key: j.key, summary: j.summary, status: j.status, jira: j });
      }
    }
    return out;
  }

  /** Jira status pill of a key: its task's, else the ticket's in a Jira filter. */
  function optionPill(key) {
    const p = issueOf(rollupOf(key));
    if (p && p.status) return pill(p);
    const j = jiraTicket(key);
    return j && j.status ? pill({ status: j.status, statusCategory: j.statusCategory }) : null;
  }

  /**
   * A Task list entry's "From Jira" filter tag and due date, then its status
   * pill (pushed to the right).
   * @param {{ key: string, jira?: ReturnType<typeof jiraTicket> }} o
   * @returns {Node[]}
   */
  function optionBadges(o) {
    const out = [];
    const j = o.jira || null;
    if (j) {
      const f = ((queueOf() || {}).filters || []).find((x) => x.id === j.filter);
      if (f) out.push(filterTag(f, j.filterName));
      if (j.dueLabel) {
        const d = el('span', `q-due ${j.dueLabel.cls}`);
        d.append(icon('calendar-clock'), el('span', null, j.dueLabel.text));
        d.title = `Jira due date: ${j.due}`;
        out.push(d);
      }
    }
    const p = optionPill(o.key);
    if (p) out.push(p);
    return out;
  }

  /** Folders of a task's conversations (newest first). */
  function taskFolders(key) {
    const out = [];
    for (const s of ctx.allSessions().slice().sort((a, b) => b.mtime - a.mtime)) {
      if (s.cwd && s.task && s.task.key && rollupOf(s.task.key) === key && !out.includes(s.cwd)) out.push(s.cwd);
    }
    return out;
  }

  // ------------------------------------------------------------- live

  /** A session of a task went from working to idle: refresh that task now. */
  function onLive(prev, next) {
    if (!prev || !info || !info.configured || !info.configured.jira) return;
    for (const [id, l] of Object.entries(prev)) {
      const now = next[id];
      if (l.status === 'busy' && (!now || now.status !== 'busy')) {
        const s = ctx.allSessions().find((x) => x.id === id);
        const k = s && s.task && s.task.key;
        if (k) load({ key: rollupOf(k) }).then(() => ctx.rerenderIfTasks());
      }
    }
  }

  // ------------------------------------------------- Jira status filter

  /** The status filter's value for "No task" (no Jira status is named this). */
  const NO_TASK = '(no task)';
  const KIND_ORDER = ['todo', 'progress', 'review', 'merged', 'ready', 'done'];

  /** True when Jira is set up in Task settings — the status filter shows only then. */
  const jiraOn = () => !!(info && info.configured && info.configured.jira);

  /**
   * Options of the status filter for these conversations: every status their
   * tasks are in (guessed keys too, as the Tasks layout files them), in
   * workflow order (to do → done) with how many, then No task. The current
   * value stays listed even when nothing matches it any more.
   * @param {object[]} sessions @param {string} current
   */
  function statusOptions(sessions, current) {
    const seen = new Map();
    let none = 0;
    for (const s of sessions) {
      if (!(s.task && s.task.key)) { none++; continue; }
      const i = issueOf(rollupOf(s.task.key));
      if (!i || !i.status) continue;
      const e = seen.get(i.status) || { status: i.status, kind: statusKind(i), n: 0 };
      e.n++;
      seen.set(i.status, e);
    }
    if (current && current !== NO_TASK && !seen.has(current)) seen.set(current, { status: current, kind: statusKind({ status: current }), n: 0 });
    const list = [...seen.values()].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || a.status.localeCompare(b.status));
    return [
      { value: '', label: 'All statuses' },
      ...list.map((e) => ({ value: e.status, label: `${e.status} (${e.n})` })),
      { value: NO_TASK, label: `No task (${none})` },
    ];
  }

  /** A conversation's task (rolled up), or null. */
  const taskOfSession = (s) => (s.task && s.task.key ? taskInfo(rollupOf(s.task.key)) : null);

  /** Does this conversation pass the status filter `v` ('' = any)? */
  function matchesStatus(s, v) {
    if (!v) return true;
    if (v === NO_TASK) return !(s.task && s.task.key);
    const k = s.task && s.task.key;
    const i = k ? issueOf(rollupOf(k)) : null;
    return !!(i && i.status === v);
  }

  setInterval(() => { if (!document.hidden) load().then(() => { if (!openMenu) ctx.rerenderIfTasks(); }); }, 60_000);

  return {
    jiraOn,
    statusOptions,
    matchesStatus,
    /** The Deployed filter: options for these conversations (null: Deploys not set up). */
    deployOptions: (sessions, current) => deploys.filterOptions(sessions, taskOfSession, current),
    matchesDeploy: (s, v) => deploys.matches(taskOfSession(s), v),
    deployLabel: (v) => deploys.label(v),
    /** The Review post filter (null: no team chat read). */
    postOptions: (sessions, current) => posts.filterOptions(sessions, taskOfSession, current),
    matchesPost: (s, v) => posts.matches(taskOfSession(s), v),
    postLabel: (v) => posts.label(v),
    /** The Due filter (tasks' Jira due dates): options with counts, a match, its words. */
    dueOptions: (sessions) => dueOptions(sessions, taskOfSession),
    matchesDue: (s, v) => matchesDue(taskOfSession(s), v),
    dueLabel: (v) => dueLabel(v),
    /** Today's plan: a ticket's deploy cells, and the report lines. */
    deployCells: (key) => {
      const t = taskInfo(rollupOf(key));
      if (t && t.deploy) return t.deploy.cells;
      const x = info && info.deploys && info.deploys.extra && info.deploys.extra[key];
      return x ? x.cells : null;
    },
    deployReport: (list) => deploys.report(list),
    deploysOn: () => deploys.on(),
    /** How a status filter value reads in a chip. */
    statusLabel: (v) => (v === NO_TASK ? 'No task' : v),
    load,
    info: () => info,
    render,
    decorateMeta,
    linkButton,
    openLink,
    openSettings,
    closeSettings,
    taskOptions,
    jiraTicket,
    optionPill,
    optionBadges,
    taskFolders,
    issueOf,
    rollupOf,
    onLive,
    paintChrome,
    jiraFilterOptions,
    matchesJiraFilters,
    setJiraFilter,
    jiraFilterActive: () => jfOff.size > 0,
    resetJiraFilters: () => jfOff.clear(),
    jiraFilterLabel,
    jiraFilterOnNames,
    shortNames,
    queue: queueOf,
    fitMenu,
    menuOpen: () => !!(openMenu && openMenu.menu.isConnected),
    statusOf: (key) => { const i = issueOf(rollupOf(key)); return i ? i.status : null; },
    /** A status pill for an issue (`{ status, statusCategory }`). */
    pill,
    jiraUrl,
    masterName,
    /** The "In master" filter: the conversation's work is in master. */
    matchesInMaster: (s) => !!inMasterOf(s),
    /** Whether the "In master" filter can say anything: GitHub repos are set up. */
    inMasterOn: () => !!(info && info.configured && info.configured.github && info.inMaster),
    /** The status pill of a task (colour from Task settings), or null. */
    pillFor: (key) => { const i = issueOf(rollupOf(key)); return i && i.status ? pill(i) : null; },
    feedbackStep,
    remergeStep,
    commentStep,
    /** GitHub activity not read yet on these PRs; true when that changed (re-render). */
    setUnreadPrs(set) {
      const same = set.size === unreadPrs.size && [...set].every((r) => unreadPrs.has(r));
      unreadPrs = set;
      return !same;
    },
    /** Select tasks (batch.js): the mode's switch, and Post PR for one ticket. */
    picking: () => batch.on(),
    setPicking: (on) => batch.setMode(on),
    askQa: (keys, env) => batch.askQa(keys.map(rollupOf), env),
    postPr: (key) => batch.post(rollupOf(key)),
    overlays: [$linkOverlay, $setOverlay, staging.overlay, batch.overlay],
    dialogOpen: () => !$linkOverlay.hidden || !$setOverlay.hidden || staging.open() || batch.open(),
    closeMenu,
  };
}
