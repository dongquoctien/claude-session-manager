/**
 * Deploys on each task (agent/src/deployService.js): one line under the PR
 * chips — DEV ✓ 10:48 · STG ✓ 09:52 · PROD not yet — and its details popup,
 * the "merge it again" step after a reset, the Deployed filter and the
 * status text to paste into a report. Used by tasks.js and plan.js.
 *
 * Workflow names, branches and logins come from GitHub: text nodes only.
 */

/** Icon of each cell state. */
export const STATE_ICON = { on: 'check', wait: 'clock', run: 'loader', fail: 'circle-alert', gone: 'history', behind: 'circle-alert', in: 'git-merge', master: 'git-merge', none: '' };

const DAY = 86400_000;
const pad2 = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const dayMonth = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
/** "10:48" today, "yesterday 09:53", "21 Dec 16:05". */
export function when(ms, now = Date.now()) {
  if (!ms) return '';
  const d = new Date(ms).toDateString();
  if (d === new Date(now).toDateString()) return hhmm(ms);
  if (d === new Date(now - DAY).toDateString()) return `yesterday ${hhmm(ms)}`;
  return `${dayMonth(ms)} ${hhmm(ms)}`;
}
/** Today: the time; else the day. */
const short = (ms, now) => (new Date(ms).toDateString() === new Date(now).toDateString() ? hhmm(ms) : dayMonth(ms));
const repoName = (r) => String(r || '').split('/').pop();
const s = (n) => (n === 1 ? '' : 's');

/**
 * What the line says after an environment's name.
 * @param {*} c  a cell of t.deploy.cells
 * @param {string} master  the release branch
 */
export function cellText(c, master, now = Date.now()) {
  const part = c.of > 1 && c.n < c.of && c.state !== 'none' ? ` · ${c.n} of ${c.of} repos` : '';
  const one = (st) => c.repos.find((x) => x.state === st);
  switch (c.state) {
    case 'on': {
      const via = c.repos.find((x) => x.state === 'on' && x.via);
      return `${c.at ? short(c.at, now) : 'deployed'}${via ? ` · via ${via.via}` : ''}${part}`;
    }
    case 'wait': return `${c.release ? `in ${master}, next release` : 'merged, not deployed'}${part}`;
    case 'run': return `deploying${part}`;
    case 'fail': return c.of > 1 ? `${repoName(one('fail').repo)} failed` : 'deploy failed';
    case 'gone': { const g = one('gone'); return `removed ${g && g.lost ? dayMonth(g.lost.at) : ''}`.trim(); }
    case 'behind': return `${c.commits.behind} commit${s(c.commits.behind)} missing`;
    case 'in': return `${c.release ? `in ${master}` : 'merged'}${part}`;
    case 'master': return `via ${master}`;
    default: return c.release ? 'not yet' : 'no';
  }
}

/** The state in words (the popup's environment head). */
export function cellPhrase(c, master) {
  const n = c.of > 1 ? c.repos.filter((x) => x.state === c.state).length : 0;
  const where = (st) => (c.of > 1 ? ` in ${c.repos.filter((x) => x.state === st).map((x) => repoName(x.repo)).join(', ')}` : '');
  switch (c.state) {
    case 'on': return c.n < c.of ? `Deployed in ${n} of ${c.of} repos` : 'Deployed';
    case 'wait': return c.release ? `In ${master}, not released yet` : `Merged, not deployed since${where('wait')}`;
    case 'run': return `Deploying${where('run')}`;
    case 'fail': return `Not deployed${where('fail')}: deploys failing`;
    case 'gone': return `Removed by a reset${where('gone')}`;
    case 'behind': return `${c.commits.behind} commit${s(c.commits.behind)} missing${where('behind')}`;
    case 'in': return c.release ? `In ${master}` : 'Merged (no deploy runs to check)';
    case 'master': return `In ${master}: ${c.branch} gets it from there`;
    default: return c.release ? `Not in ${master} yet` : `Not in ${c.branch}`;
  }
}

/** The cell's tooltip: one line per repo. */
export function cellTitle(c, master, now = Date.now()) {
  const lines = c.repos.map((x) => {
    const r = repoName(x.repo);
    switch (x.state) {
      case 'on': return `${r}: deployed ${when(x.at, now)}${x.latest.length ? ` (${x.latest.length} of ${x.builds.length} workflow${s(x.builds.length)})` : ''}${x.via ? `, via ${x.via}` : ''}`;
      case 'wait': return c.release ? `${r}: in ${master} since ${when(x.merged && x.merged.at, now)}, after the last deploy` : `${r}: in ${c.branch}, not deployed since its last change (${when(x.newest, now)})`;
      case 'run': return `${r}: deploying since ${when(x.running && x.running.at, now)}`;
      case 'fail': return `${r}: ${x.failing ? `the ${x.failing.n} deploy${s(x.failing.n)} since ${when(x.failing.since, now)} failed` : 'deploys failing'}`;
      case 'gone': return `${r}: taken out of ${c.branch} by the reset on ${when(x.lost.at, now)}${x.lost.by ? ` (${x.lost.by})` : ''}`;
      case 'behind': return `${r}: ${x.commits.have} of ${x.commits.total} commits of ${x.commits.branch} in ${c.branch}`;
      case 'in': return `${r}: in ${c.release ? master : c.branch}`;
      case 'master': return `${r}: in ${master}`;
      default: return `${r}: not in ${c.release ? master : c.branch}`;
    }
  });
  return `${c.env} (${c.branch})\n${lines.join('\n')}`;
}

/** One environment for a report: "STG ✓ 09:52", "DEV ✗ removed by a reset 15 Dec". */
export function cellReport(c, master, now = Date.now()) {
  const fails = c.repos.filter((x) => x.state === 'fail').map((x) => repoName(x.repo));
  switch (c.state) {
    case 'on': return `${c.env} ✓ ${c.at ? short(c.at, now) : ''}${c.n < c.of ? ` (${c.n} of ${c.of} repos)` : ''}`.replace(/ +$/, '');
    case 'wait': return `${c.env} ${c.release ? `in ${master}, not released` : 'merged, not deployed'}`;
    case 'run': return `${c.env} deploying`;
    case 'fail': return `${c.env} ✗ ${c.of > 1 ? `${fails.join(', ')} ` : ''}not deployed (deploys failing)`;
    case 'gone': { const g = c.repos.find((x) => x.state === 'gone'); return `${c.env} ✗ removed by a reset${g && g.lost ? ` ${dayMonth(g.lost.at)}` : ''}`; }
    case 'behind': return `${c.env} ✗ ${c.commits.have} of ${c.commits.total} commits`;
    case 'in': return `${c.env} ${c.release ? `in ${master}` : 'merged'}`;
    case 'master': return `${c.env} via ${master}`;
    default: return `${c.env} –`;
  }
}

/**
 * Lines to paste into a report, one per task: "KEY  DEV ✓ 10:48 · STG ✓ 09:52 · PROD –".
 * @param {{ key: string, cells: any[]|null }[]} list
 */
export function reportText(list, master, now = Date.now()) {
  const w = Math.max(0, ...list.map((x) => x.key.length));
  return list.map((x) => `${x.key.padEnd(w)}  ${x.cells && x.cells.length ? x.cells.map((c) => cellReport(c, master, now)).join(' · ') : 'no deploy info'}`).join('\n');
}

/** Workflow names without the part they share ("deploy-dev api", "deploy-dev jobs" → "api", "jobs"). */
export function shortNames(names) {
  if (names.length < 2) return names.slice();
  const words = names.map((n) => n.split(' '));
  let k = 0;
  while (words.every((w) => w.length > k + 1 && w[k] === words[0][k])) k++;
  return words.map((w) => w.slice(k).join(' '));
}

/**
 * @param {Object} h  helpers of tasks.js
 * @param {Function} h.api @param {Function} h.el @param {Function} h.icon @param {Function} h.toast
 * @param {() => any} h.info   the last /api/tasks answer
 * @param {(opts?: any) => Promise<any>} h.load
 * @param {() => void} h.rerender
 * @param {(btn: HTMLElement, build: () => HTMLElement) => void} h.openPop
 * @param {() => void} h.closeMenu
 * @param {() => string} h.master
 */
export function createDeploys(h) {
  const { el, icon, toast } = h;
  const of = (g) => (g && g.t && g.t.deploy) || null;
  const on = () => !!(h.info() && h.info().deploys);

  function stateIcon(st) {
    return STATE_ICON[st] ? icon(STATE_ICON[st]) : null;
  }

  /** The line under the PR chips: a button that opens the details. */
  function line(g) {
    const d = of(g);
    if (!d || !d.cells.length) return null;
    const master = h.master();
    const wrap = el('div', 'env-wrap');
    // Show on cards › Deploys › Needs me: only when a reset removed it or deploys fail.
    if (d.cells.some((c) => ['gone', 'fail', 'behind'].includes(c.state))) wrap.classList.add('cv-needs');
    const b = el('button', 'env-line');
    b.type = 'button';
    b.setAttribute('aria-haspopup', 'dialog');
    b.setAttribute('aria-expanded', 'false');
    b.append(icon('layers'));
    const now = Date.now();
    for (const c of d.cells) {
      const x = el('span', `x ${c.state}`);
      x.append(el('b', null, c.env));
      const i = stateIcon(c.state);
      if (i) x.append(i);
      x.append(el('span', 't', cellText(c, master, now)));
      x.title = cellTitle(c, master, now);
      b.append(x);
    }
    b.setAttribute('aria-label', `Deploys of ${g.rk}: ${d.cells.map((c) => cellReport(c, master, now)).join(', ')}`);
    b.addEventListener('click', (e) => { e.stopPropagation(); h.openPop(b, () => pop(g)); });
    wrap.append(b);
    return wrap;
  }

  function evLine(cls, iconName, parts) {
    const l = el('div', `ev-l${cls ? ` ${cls}` : ''}`);
    l.append(icon(iconName));
    const t = el('span');
    for (const p of parts) if (p) t.append(typeof p === 'string' ? document.createTextNode(p) : p);
    l.append(t);
    return l;
  }
  const dim = (t) => el('span', 'd', t);
  function link(label, url) {
    if (!/^https:\/\/github\.com\//.test(url || '')) return null;
    const a = el('a', 'lnk', label);
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return a;
  }

  /** One repo of one environment, in the details. */
  function repoLines(c, x, many, master, now) {
    const out = [];
    // Several repos: each one under its own name (a line of its own).
    if (many) {
      const rp = el('div', `ev-rp ${x.state}`);
      rp.append(icon('folder'), el('span', 'm', repoName(x.repo)));
      out.push(rp);
    }
    const builds = x.builds || [];
    const latest = builds.filter((b) => x.latest.includes(b.name));
    const older = builds.filter((b) => x.older.includes(b.name));
    const names = shortNames(builds.map((b) => b.name));
    const nameOf = (b) => names[builds.indexOf(b)];
    if (c.release) {
      if (x.merged) {
        const pr = x.merged.url ? link(`PR #${x.merged.number}`, x.merged.url) : null;
        out.push(evLine('', 'git-merge', [dim(`In ${master} since ${when(x.merged.at, now)}`), pr ? ' · ' : '', pr]));
      } else {
        const o = x.open;
        out.push(evLine('sub', o && o.draft ? 'git-pull-request-draft' : 'git-pull-request', [o ? `Its PR #${o.number} to ${master} is ${o.draft ? 'a draft' : 'open'}` : `No PR to ${master} yet`]));
      }
    } else if (x.newest != null) {
      const pr = x.pr && x.pr.url ? link(`PR #${x.pr.number}`, x.pr.url) : null;
      out.push(evLine('', 'git-merge', [dim(`In ${c.branch}, last change ${when(x.newest, now)}`), x.via ? dim(` · via ${x.via}`) : '', pr ? ' · ' : '', pr]));
    } else if (x.state === 'gone' && x.lost) {
      out.push(evLine('wn', 'history', [`In ${c.branch}${x.lost.since ? ` from ${when(x.lost.since, now)}` : ''} until `, el('b', null, when(x.lost.at, now)), `, when ${x.lost.by ? '' : 'someone '}`, x.lost.by ? el('b', null, x.lost.by) : '', ` reset ${c.branch}`]));
      if (x.rebuilt) out.push(evLine('sub', 'ban', [`${c.env} runs a build without it since the reset`]));
      else if (x.stillRuns) out.push(evLine('sub', 'clock', [`${c.env} still runs a build from before the reset, with it`]));
    } else if (x.state === 'master') {
      out.push(evLine('sub', 'git-merge', [`In ${master}: ${c.branch} has it again after its next reset to ${master}`]));
    } else {
      out.push(evLine('sub', 'ban', [`Not in ${c.branch}`]));
    }
    if (!c.release && x.commits && x.commits.total) {
      const m = x.commits;
      const all = m.have === m.total;
      out.push(evLine(all ? 'ok' : x.state === 'behind' ? 'er' : 'sub', all ? 'check' : 'circle-alert', [`${m.have} of ${m.total} commits of `, el('span', 'm', m.branch), m.missing.length ? dim(`: missing ${m.missing.slice(0, 3).map((k) => k.oid.slice(0, 7)).join(', ')}${m.missing.length > 3 ? '…' : ''}`) : '']));
    }
    if (x.lacking && x.lacking.length) out.push(evLine('wn', 'hourglass', [`Still to deploy: ${x.lacking.join(', ')}`, dim(' (Task settings › Deploys › Services)')]));
    if (latest.length) {
      const at = Math.max(...latest.map((b) => b.at));
      out.push(evLine('ok', 'check', [latest.map(nameOf).join(', '), dim(` deployed ${when(at, now)}${!c.release && x.newest != null ? ', with its last change' : ''}`)]));
    }
    if (older.length && x.state !== 'gone') out.push(evLine('sub', 'check', [older.map(nameOf).join(', '), dim(' deployed before its last change')]));
    if (x.running) out.push(evLine('', 'loader', [`Deploying since ${when(x.running.at, now)}`, dim(` · ${x.running.name}`), x.running.url ? ' · ' : '', link('Open the run', x.running.url)]));
    if (x.failing) {
      out.push(evLine('er', 'circle-alert', [`${x.failing.n === 1 ? 'The deploy' : `The ${x.failing.n} deploys`} since ${when(x.failing.since, now)} failed (last ${when(x.failing.at, now)}): ${c.env} runs a build without it. `, link('Open the last run', x.failing.url)]));
    }
    if (c.release && x.state === 'wait') {
      const last = builds.slice().sort((a, b) => b.at - a.at)[0];
      if (last) out.push(evLine('sub', 'clock', [`Merged after the last deploy (${last.title} ${when(last.at, now)}): it goes out with the next release`]));
    }
    if (!builds.length && x.state !== 'none' && x.state !== 'gone' && x.state !== 'master') {
      out.push(evLine('sub', 'layers', [h.info().deploys.envs.find((e) => e.name === c.env)?.deploys ? `No successful deploy of ${c.branch} found in its last runs` : 'No deploy workflows set up for it: Task settings › Deploys']));
    }
    if (x.truncated) out.push(evLine('sub', 'alert', [`${c.branch} is more than 1,000 commits ahead of ${master}: older ones were not read`]));
    return out;
  }

  /** The details popup. */
  function pop(g) {
    const d = of(g);
    const all = h.info().deploys || {};
    const master = h.master();
    const now = Date.now();
    const box = el('div', 'pr-pop env-pop');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', `Deploys of ${g.rk}`);
    const head = el('div', 'pp-head');
    const ttl = el('span');
    ttl.append(el('b', null, 'Deploys'), ` · ${g.rk}`);
    head.append(icon('layers'), ttl, el('span', 'grow'));
    if (all.at) head.append(el('span', null, `read ${when(all.at, now)}`));
    box.append(head);
    if (all.error) box.append(evLine('er ev-err', 'circle-alert', [all.error]));
    for (const c of d.cells) {
      const ev = el('div', 'ev');
      const eh = el('div', 'ev-h');
      eh.append(el('span', `tag ${c.state}`, c.env), el('code', null, c.branch), el('span', 'grow'), el('span', `st2 ${c.state}`, cellPhrase(c, master)));
      ev.append(eh);
      const many = c.repos.length > 1;
      for (const x of c.repos) for (const l of repoLines(c, x, many, master, now)) ev.append(l);
      box.append(ev);
    }
    // The resets of its repos' branches (14 days), and whether it lost anything.
    const repos = new Set(d.cells.flatMap((c) => c.repos.map((x) => x.repo.toLowerCase())));
    const resets = (all.resets || []).filter((r) => repos.has(r.repo.toLowerCase()));
    if (resets.length) {
      const seen = new Set();
      const list = [];
      for (const r of resets) {
        const k = `${r.branch}|${new Date(r.at).toISOString().slice(0, 16)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        list.push(`${r.branch} ${when(r.at, now)}${r.by ? ` (${r.by})` : ''}`);
      }
      const lost = d.cells.some((c) => c.state === 'gone');
      const rs = el('div', 'ev-reset');
      rs.append(icon('history'), el('span', null, `Last resets: ${list.slice(0, 4).join(', ')}.${lost ? '' : ` Nothing of ${g.rk} was lost.`}`));
      box.append(rs);
    }
    const foot = el('div', 'ev-foot');
    const copy = el('button', 'lnk-btn');
    copy.type = 'button';
    copy.append(icon('file-text'), el('span', null, 'Copy status'));
    copy.title = 'Copy one line for a report: where this task is deployed';
    copy.addEventListener('click', async (e) => {
      e.stopPropagation();
      const sum = g.t.issue && g.t.issue.summary ? ` ${g.t.issue.summary}` : '';
      const text = `${g.rk}${sum}\n${d.cells.map((c) => cellReport(c, master)).join(' · ')}`;
      try { await navigator.clipboard.writeText(text); toast('Status copied.', 'ok'); } catch { toast("Couldn't copy it: the clipboard refused.", 'err'); }
    });
    const again = el('button', 'lnk-btn');
    again.type = 'button';
    again.append(icon('refresh'), el('span', null, 'Refresh'));
    again.title = 'Read the branches and deploy runs again now';
    again.addEventListener('click', (e) => { e.stopPropagation(); refresh(again); });
    foot.append(copy, again, el('span', 'grow'), el('span', null, 'Esc to close'));
    box.append(foot);
    return box;
  }

  async function refresh(b) {
    b.disabled = true;
    b.classList.add('busy');
    try {
      const r = await h.api('/api/deploys/refresh', { method: 'POST', body: '{}' });
      h.closeMenu();
      await h.load({ force: false });
      h.rerender();
      if (r && r.error) toast(`Deploys: ${r.error}`, 'err');
    } catch (err) {
      toast(`Couldn't read the deploys: ${err.message}`, 'err');
      b.disabled = false;
      b.classList.remove('busy');
    }
  }

  // ------------------------------------------------------------ filter

  /**
   * The Deployed filter: "On DEV", "Waiting for PROD", "Removed by a reset".
   * @param {(s: any) => any} taskOf  a conversation → its task info (t) or null
   */
  function filterOptions(sessions, taskOf, current) {
    const all = h.info() && h.info().deploys;
    if (!all) return null;
    const opts = [];
    for (const e of all.envs) {
      opts.push({ value: `on:${e.name}`, label: `On ${e.name}` });
      if (e.release) opts.push({ value: `wait:${e.name}`, label: `Waiting for ${e.name}` });
    }
    opts.push({ value: 'behind', label: 'Missing commits' });
    opts.push({ value: 'gone', label: 'Removed by a reset' });
    const out = [{ value: '', label: 'Any deploy state' }];
    for (const o of opts) {
      const n = sessions.filter((x) => matches(taskOf(x), o.value)).length;
      if (n || o.value === current) out.push({ value: o.value, label: `${o.label} (${n})` });
    }
    return out;
  }
  /** Does a task pass the Deployed filter value? */
  function matches(t, v) {
    if (!v) return true;
    const d = t && t.deploy;
    if (!d) return false;
    if (v === 'behind') return d.cells.some((c) => c.state === 'behind');
    if (v === 'gone') return d.cells.some((c) => c.state === 'gone');
    const [kind, env] = v.split(':');
    const c = d.cells.find((x) => x.env === env);
    if (!c) return false;
    if (kind === 'on') return c.state === 'on';
    if (kind === 'wait') return c.release && ['wait', 'run', 'fail', 'in'].includes(c.state);
    return false;
  }
  const label = (v) => {
    if (!v) return '';
    if (v === 'behind') return 'Missing commits';
    if (v === 'gone') return 'Removed by a reset';
    const [kind, env] = v.split(':');
    return kind === 'on' ? `On ${env}` : `Waiting for ${env}`;
  };

  return {
    on,
    line,
    pop,
    step: (g) => { const d = of(g); return (d && d.step) || null; },
    filterOptions,
    matches,
    label,
    report: (list) => reportText(list, h.master()),
  };
}
