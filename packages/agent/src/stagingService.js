import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  configDir,
  cleanWorkbook,
  cachedCwds,
  readState,
  updateState,
  readSettings,
  writeSettings,
  isShareLink,
  resolveShareLink as coreResolveShareLink,
  readSheet as coreReadSheet,
  writeSheet as coreWriteSheet,
  branchPushState as coreBranchPushState,
  myStagingRows,
  listedRepos,
  stagingDiffs,
  stagingChip,
  stagingStep,
  stagingChange,
  stagingMissing,
  repoInMaster,
  notPushed,
  testerOf,
  sheetPriority,
  shortDate,
  dateCell,
  cellKey,
  SHEET_LABELS,
  STAGING_STATUS,
} from '@csm/core';

/** The user's rows as last read, so the chips show at once after a restart. */
export const STAGING_FILE = 'csm-staging.json';
/** "Is this branch pushed?" is asked again after this long. */
const GIT_TTL_MS = 60_000;
const MAX_PICKS = 50;
/** Rows on their way: the others are finished and only shown. */
const ACTIVE = ['waiting', 'selected', 'batch', 'failed'];

const low = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const segs = (p) => String(p || '').toLowerCase().split(/[\\/]+/).filter(Boolean);

/**
 * The team's staging sheet for the page: a shared workbook read through a
 * hidden Excel (core/excel.js), the user's rows tied to their tasks, what
 * differs from Jira, and the changes the user confirmed.
 *
 *  - read on demand only: when the page asks for its tasks and the last read
 *    is older than `settings.staging.every` minutes (the floating button's
 *    own polling never starts Excel), or Refresh;
 *  - one Excel at a time;
 *  - the page gets the user's own rows only, and it names changes by
 *    reference (row id + "set to selected" / "take the due date"): the cell
 *    values are built here;
 *  - a write says what each cell held when it was shown. Anything else in it
 *    now → nothing is written. Afterwards the sheet is read again to check.
 *
 * @param {Object} deps
 * @param {*} deps.taskService
 * @param {typeof coreReadSheet} [deps.readSheet] @param {typeof coreWriteSheet} [deps.writeSheet]
 * @param {typeof coreBranchPushState} [deps.branchPushState]
 * @param {() => number} [deps.now]
 */
export function createStagingService(deps) {
  const { taskService } = deps;
  const readSheet = deps.readSheet || coreReadSheet;
  const writeSheet = deps.writeSheet || coreWriteSheet;
  const pushState = deps.branchPushState || coreBranchPushState;
  const resolveLink = deps.resolveShareLink || ((link) => coreResolveShareLink(link, { readSheet }));
  const now = deps.now || Date.now;
  const file = () => path.join(configDir(), STAGING_FILE);

  /** @type {{ v: 1, id: string, at: number, sheet: string, last: number, mine: any[], listed: Record<string, string[]>, facts: Record<string, any> }|null} */
  let st = null;
  let loaded = false;
  let running = null;
  /** Last try (worked or not), of which workbook, and its error. */
  let tried = { id: '', at: 0, error: null };
  const gitSeen = new Map();

  const on = (settings) => !!(settings.staging.workbook && settings.staging.name);
  /** Branches of the deploy environments (Task settings › Deploys): a PR merged into one is on its way to staging. */
  const stageBranches = (settings) => ((settings.deploys && settings.deploys.envs) || []).map((e) => e.branch).filter(Boolean);
  /** The saved rows are of this workbook and this name. */
  const idOf = (settings) => crypto.createHash('sha256').update(`${settings.staging.workbook}\n${low(settings.staging.name)}`).digest('hex').slice(0, 16);

  function current(settings) {
    if (!loaded) {
      loaded = true;
      try {
        const d = JSON.parse(fs.readFileSync(file(), 'utf8'));
        if (d && d.v === 1 && Array.isArray(d.mine) && d.listed && typeof d.listed === 'object') st = { facts: {}, ...d };
      } catch { /* never read yet */ }
    }
    return st && st.id === idOf(settings) ? st : null;
  }
  async function save() {
    const f = file();
    const tmp = `${f}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(st), 'utf8');
      await fsp.rename(tmp, f);
    } catch { /* the next read writes it again */ }
  }

  let chain = Promise.resolve();
  /** One Excel at a time. */
  function turn(fn) {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  }

  /** A failed read / write in words. `nothing`: say that nothing was written. */
  function explain(r, nothing = false) {
    const end = nothing ? ' Nothing was written.' : '';
    const said = String(r.error || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (r.code === 'open') return `Excel couldn't open the workbook: ${said}${end}`;
    if (r.code === 'sheet') return (r.lacks && r.lacks.length ? `No sheet of the workbook has ${r.lacks.length === 1 ? 'a column' : 'columns'} titled ${r.lacks.map((f) => SHEET_LABELS[f] || f).join(', ')}.` : said) + end;
    if (r.code === 'link') return (/sharing link/.test(said) ? said : 'SharePoint gave back a web page instead of the workbook: the address is wrong, or the account Excel is signed in with can\'t open it.') + end;
    if (r.code === 'readonly') return `Excel could only open the workbook read-only.${end}`;
    if (r.code === 'write' || r.code === 'save') return `Excel couldn't ${r.code} it: ${said}${end}`;
    return said || 'Excel gave no answer.';
  }

  /**
   * A sharing link that was saved is replaced by the file's own address the
   * first time it is read: nothing can be written through a link.
   */
  async function ownAddress(settings) {
    const link = settings.staging.workbook;
    if (!isShareLink(link)) return { settings, read: null };
    const r = await resolveLink(link);
    if (!r.ok) return { settings, read: r };
    const saved = readSettings();
    if (saved.staging.workbook === link) {
      saved.staging.workbook = r.workbook;
      await writeSettings(saved);
    }
    return { settings: { ...settings, staging: { ...settings.staging, workbook: r.workbook } }, read: r.read };
  }

  /** Read the sheet now, then what Jira says of the rows still on their way. */
  async function readNow(given) {
    const own = await ownAddress(given);
    const settings = own.settings;
    const id = idOf(settings);
    const r = own.read || await readSheet(settings.staging.workbook);
    tried = { id, at: now(), error: r.ok ? null : explain(r) };
    if (!r.ok) return { ok: false, error: tried.error };
    const mine = myStagingRows(r.rows, settings.staging.name);
    const prev = current(settings);
    st = { v: 1, id, at: now(), sheet: r.sheet, last: r.last, mine, listed: listedRepos(r.rows), facts: (prev && prev.facts) || {} };
    const keys = [...new Set(mine.filter((x) => ACTIVE.includes(x.kind) && x.key).map((x) => x.key))].slice(0, 100);
    try {
      const got = await taskService.ticketFacts(settings, keys);
      st.facts = Object.fromEntries([...got].map(([k, f]) => [k, { due: f.due, priority: f.priority, tester: testerOf(f.people, settings.staging.testers) }]));
    } catch { /* Jira later: the last facts stay */ }
    await save();
    return { ok: true, rows: r.rows };
  }

  function read(settings) {
    if (!on(settings)) return Promise.resolve({ ok: false, error: 'No workbook is set up.' });
    if (!running) running = turn(() => readNow(settings)).finally(() => { running = null; });
    return running;
  }

  /** The last try is older than the interval. */
  function due(settings) {
    const c = current(settings);
    const last = Math.max(c ? c.at : 0, tried.id === idOf(settings) ? tried.at : 0);
    return now() - last > settings.staging.every * 60_000;
  }

  /** The page asked for its tasks: read in the background when it is time. */
  function maybeRead(settings) {
    if (!on(settings) || running) return;
    if (due(settings)) read(settings).catch(() => {});
  }

  /** The desktop app starts (startupService.js): read it if it is time, and say how that went. */
  function startRead(settings) {
    if (!on(settings)) return null;
    return (async () => {
      if (running || due(settings)) await read(settings);
      const saved = readSettings(); // a sharing link was replaced by the file's address
      const c = current(saved);
      const error = tried.id === idOf(saved) ? tried.error : null;
      return error ? { state: 'bad', at: c ? c.at : null, error } : { state: 'ok', n: c ? c.mine.filter((r) => ACTIVE.includes(r.kind)).length : 0 };
    })();
  }

  /** A folder here of `repo`: one a conversation of the task worked in, else any conversation's. */
  function folderOf(repo, taskSessions, sessions) {
    const name = repo.toLowerCase();
    const seen = new Set();
    const places = (list) => list.flatMap((s) => [s.cwd, ...(cachedCwds(s.file) || [])]).filter((c) => c && !seen.has(c) && seen.add(c));
    for (const list of [taskSessions, sessions]) {
      const dirs = places(list);
      for (const test of [(x) => x === name, (x) => x.startsWith(`${name}-`)]) {
        const hit = dirs.find((c) => segs(c).some(test) && fs.existsSync(c));
        if (hit) return hit;
      }
    }
    return null;
  }

  const gitKey = (repo, branch) => `${repo}|${branch}`.toLowerCase();
  async function checkGit(wants, fresh) {
    await Promise.all(wants.map(async ({ repo, branch, folder }) => {
      const k = gitKey(repo, branch);
      const had = gitSeen.get(k);
      if (had && !fresh && now() - had.at < GIT_TTL_MS) return;
      const state = folder ? await pushState(folder, branch).catch(() => null) : null;
      gitSeen.set(k, { at: now(), state });
    }));
  }
  const gitOf = (repo, branch) => (gitSeen.get(gitKey(repo, branch)) || {}).state || null;

  /**
   * Add the sheet to a /api/tasks answer: `data.staging` (state, what differs
   * from Jira) and `task.staging` (its rows, chip and next step).
   * @param {any} data  taskService.info
   * @param {any[]} sessions
   * @param {import('@csm/core').Settings} settings
   * @param {{ fresh?: boolean }} [opts]  fresh: ask git again now
   */
  async function attach(data, sessions, settings, opts = {}) {
    if (!on(settings)) { data.staging = null; return data; }
    const c = current(settings);
    const id = idOf(settings);
    const url = settings.staging.workbook;
    data.staging = {
      at: c ? c.at : null,
      refreshing: !!running,
      error: tried.id === id ? tried.error : null,
      sheet: c ? c.sheet : null,
      url: /^https:/.test(url) ? url + (/\.(xlsx|xlsm|xlsb)$/i.test(url) ? '?web=1' : '') : null,
      diffs: [],
    };
    if (!c) return data;

    const diffs = new Map(c.mine.map((r) => [r.id, r.dup ? {} : stagingDiffs(r, r.key ? c.facts[r.key] : null)]));
    for (const [rid, d] of diffs) for (const take of Object.keys(d)) data.staging.diffs.push({ id: rid, take });
    data.staging.diffs = data.staging.diffs.slice(0, MAX_PICKS);

    const taskOf = (key) => (data.tasks[key] ? key : taskService.rollupOf(key));
    const rowsBy = new Map();
    for (const r of c.mine) if (r.key) { const k = taskOf(r.key); rowsBy.set(k, [...(rowsBy.get(k) || []), r]); }
    const listedBy = new Map();
    for (const [key, repos] of Object.entries(c.listed)) { const k = taskOf(key); listedBy.set(k, [...(listedBy.get(k) || []), ...repos]); }
    const skipped = readState().stagingSkip || {};

    const jobs = Object.values(data.tasks).map((t) => ({
      t,
      rows: rowsBy.get(t.key) || [],
      listed: listedBy.get(t.key) || [],
      status: t.issue ? t.issue.status : null,
    }));
    const wants = [];
    for (const j of jobs) {
      if (j.t.finished) continue;
      const mine = sessions.filter((s) => s.task && s.task.key && taskOf(s.task.key) === j.t.key);
      for (const r of j.rows) if (r.kind === 'waiting' || r.kind === 'failed') wants.push({ repo: r.repo, branch: r.branch, folder: folderOf(r.repo, mine, sessions) });
    }
    await checkGit(wants, opts.fresh);

    const master = settings.rules.masterBranch;
    const o = { now: now(), skipLabels: settings.skipPrLabels, stageBranches: stageBranches(settings) };
    const counts = (t) => t.next && (t.next.kind === 'action' || t.next.kind === 'remind') && (!t.finished || t.next.id === 'feedback');
    for (const { t, rows, listed, status } of jobs) {
      const about = { status, finished: t.finished, rows, listed, prs: t.prs, skip: !!skipped[t.key], git: gitOf };
      const step = stagingStep(about, settings.rules, o);
      const missing = t.finished ? [] : stagingMissing(about, settings.rules, o);
      if (!rows.length && !step && !(about.skip && missing.length)) continue;
      const closing = new Set(step && step.id === 'stgClose' ? step.changes.map((x) => x.id) : []);
      t.staging = {
        chip: stagingChip(rows) || { kind: 'none', label: about.skip ? 'Not needed' : 'Not in the sheet', n: 0, of: 0, tester: '' },
        step,
        skip: about.skip,
        missing: missing.map((m) => m.repo),
        rows: rows.slice().sort((a, b) => a.row - b.row).map((r) => {
          const why = t.finished ? '' : notPushed(gitOf(r.repo, r.branch));
          const sets = [];
          if (!r.dup) {
            if (r.kind === 'waiting' && !t.finished && !why) sets.push('selected');
            if (r.kind === 'failed' && !t.finished && !why) sets.push('batch');
            if (closing.has(r.id)) sets.push('passed');
          }
          const d = diffs.get(r.id) || {};
          return {
            id: r.id, row: r.row, key: r.key, repo: r.repo, branch: r.branch, tester: r.tester, priority: r.priority, status: r.status, kind: r.kind, note: r.note, dup: r.dup,
            due: r.due ? shortDate(r.due, o.now) : '',
            diffs: { ...d, ...(d.due ? { due: shortDate(d.due, o.now) } : {}) },
            sets,
            notPushed: r.kind === 'waiting' || r.kind === 'failed' ? why : '',
          };
        }),
      };
      const was = counts(t);
      // "QA is testing, keep the PRs as drafts" says less than the sheet does.
      if (step && t.next && t.next.id === 'qaTesting') t.next = null;
      if (!was && step && (step.kind === 'action' || step.kind === 'remind')) data.actionable += 1;
      // Why a row may be set to QA Passed, for the confirm dialog.
      for (const r of t.staging.rows) {
        if (!r.sets.includes('passed')) continue;
        const m = repoInMaster(t.prs, r.repo, master);
        r.why = m ? `In ${master}${m.at ? ` since ${shortDate(cellDay(m.at), o.now)}` : ''}` : `The ticket is ${status || 'finished'}`;
      }
    }
    return data;
  }
  const cellDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  const bad = (status, error) => Object.assign(new Error(error), { status });
  const WHY = { selected: 'Its branch is pushed', batch: 'The fix is pushed' };
  /** Why a row may move on. No folder of the repo here → csm can't know, and says so. */
  const whyOf = (row, set) => {
    if (!WHY[set]) return '';
    const g = gitOf(row.repo, row.branch);
    return g && g.known ? WHY[set] : `Not checked: no folder of ${row.repo} here has this branch`;
  };

  /**
   * The cells these picks change, as the user will see them (and as they are
   * written if they confirm).
   * @param {any} data  a /api/tasks answer after attach({ fresh: true })
   * @param {{ id: string, set?: string, take?: string }[]} picks
   */
  function plan(settings, data, picks) {
    const c = current(settings);
    if (!c) throw bad(409, 'The sheet has not been read yet.');
    if (!Array.isArray(picks) || !picks.length) throw bad(400, 'nothing to change');
    const shown = new Map(Object.values(data.tasks).flatMap((t) => (t.staging ? t.staging.rows : [])).map((r) => [r.id, r]));
    const seen = new Set();
    const out = [];
    for (const p of picks.slice(0, MAX_PICKS)) {
      const row = p && typeof p.id === 'string' ? c.mine.find((r) => r.id === p.id) : null;
      if (!row) throw bad(409, 'One of these rows is not in the sheet as it was shown any more. Refresh and look again.');
      const pick = typeof p.set === 'string' ? { set: p.set } : { take: String(p.take) };
      const s = shown.get(row.id);
      if (pick.set !== undefined && !row.dup) {
        if (s && s.notPushed) throw bad(409, `${row.key} (${row.repo}): ${s.notPushed}.`);
        if (!s || !s.sets.includes(pick.set)) throw bad(409, `${row.key || row.repo} (${row.repo}) is ${row.status || 'without a status'}: it can't be set to ${STAGING_STATUS[pick.set] || 'that'} now.`);
      }
      const r = stagingChange(row, pick, { diffs: stagingDiffs(row, row.key ? c.facts[row.key] : null), why: (s && s.why) || whyOf(row, pick.set), now: now() });
      if (r.error) throw bad(409, r.error);
      const cell = `${row.id}\n${r.change.field}`;
      if (seen.has(cell)) continue;
      seen.add(cell);
      out.push({ ...r, tok: r.change.tok });
    }
    return out;
  }

  const same = (a, b) => low(a) === low(b);
  /** After a write: read again and check that every cell and row is there. */
  async function verify(settings, edits, adds) {
    const r = await read(settings);
    if (!r.ok) return false;
    return edits.every((e) => r.rows.some((x) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => same(x[k], e.match[k])) && same(x[e.field], e.to)))
      && adds.every((a) => r.rows.some((x) => ['ticket', 'repo', 'branch', 'assignee', 'status'].every((k) => same(x[k], a[k]))));
  }

  function failed(r, picks) {
    if (r.code === 'changed' || r.code === 'twice') {
      const p = picks.find((x) => x.edit.id === r.error);
      const what = p ? `${p.change.key || ''} (${p.change.repo})`.trim() : 'one of the rows';
      return bad(409, r.code === 'changed' ? `Somebody changed ${what} since it was read. Nothing was written: look again.` : `${what} is in the sheet twice. Nothing was written.`);
    }
    if (r.code === 'exists') return bad(409, `${r.error} has a row for this branch by now. Nothing was written: look again.`);
    return bad(502, explain(r, r.code !== 'timeout'));
  }

  /**
   * Write what the user confirmed. `tok` of each pick must be the one it was
   * shown with.
   * @param {{ id: string, set?: string, take?: string, tok: string }[]} picks
   */
  async function write(settings, data, picks) {
    const list = plan(settings, data, picks);
    for (const x of list) {
      const p = picks.find((q) => q.id === x.change.id && (q.set !== undefined ? q.set === x.change.set : q.take === x.change.take));
      if (!p || p.tok !== x.tok) throw bad(409, 'The sheet or Jira changed since this was shown. Nothing was written: look again.');
    }
    const edits = list.map((x) => x.edit);
    const r = await turn(() => writeSheet(settings.staging.workbook, { edits }));
    if (!r.ok) {
      if (r.code !== 'timeout') read(settings).catch(() => {});
      throw failed(r, list);
    }
    return { ok: true, cells: edits.length, verified: await verify(settings, edits, []) };
  }

  /** The "Add to the staging sheet" dialog of a task. */
  async function addInfo(settings, data, sessions, key) {
    const c = current(settings);
    const t = data.tasks[key];
    if (!c || !t || t.finished) throw bad(404, 'Nothing to add for this task.');
    const listed = Object.entries(c.listed).filter(([k]) => t.keys.includes(k) || taskService.rollupOf(k) === key).flatMap(([, r]) => r);
    const missing = stagingMissing({ prs: t.prs, listed }, settings.rules, { skipLabels: settings.skipPrLabels, stageBranches: stageBranches(settings) });
    if (!missing.length) throw bad(409, `Every repo of ${key} has a row already.`);
    await checkGit(missing.map((m) => ({ repo: m.repo, branch: m.branch, folder: folderOf(m.repo, sessions.filter((s) => s.task && s.task.key && t.keys.includes(s.task.key)), sessions) })), true);
    const rows = missing.map((m, i) => {
      const k = cellKey(m.branch);
      return { repo: m.repo, branch: m.branch, ticket: k && t.keys.includes(k) ? k : key, row: c.last + 1 + i, notPushed: notPushed(gitOf(m.repo, m.branch)), known: !!(gitOf(m.repo, m.branch) || {}).known };
    });
    let facts = new Map();
    let jiraError = null;
    try { facts = await taskService.ticketFacts(settings, [...new Set([key, ...rows.map((r) => r.ticket)])]); } catch (err) { jiraError = String((err && err.message) || err); }
    const f = facts.get(rows[0].ticket) || facts.get(key) || null;
    return {
      key,
      summary: (t.issue && t.issue.summary) || '',
      rows,
      due: f && f.due ? { iso: f.due, text: shortDate(f.due, now()) } : null,
      priority: f ? sheetPriority(f.priority) : '',
      tester: f ? testerOf(f.people, settings.staging.testers) : '',
      testers: settings.staging.testers,
      jiraError,
    };
  }

  /**
   * Add the rows the user confirmed: only repos of that task, one of the
   * testers in the settings (or none), Waiting or Selected; the rest comes
   * from the PRs and Jira.
   * @param {{ key: string, repos: string[], status: string, tester: string }} body
   */
  async function add(settings, data, sessions, body) {
    const info = await addInfo(settings, data, sessions, body.key);
    const want = Array.isArray(body.repos) ? body.repos : [];
    const rows = info.rows.filter((r) => want.includes(r.repo));
    if (!rows.length) throw bad(400, 'Tick at least one repo.');
    if (!['waiting', 'selected'].includes(body.status)) throw bad(400, 'status must be waiting or selected');
    if (body.tester && !settings.staging.testers.includes(body.tester)) throw bad(400, 'That tester is not in Task settings.');
    if (body.status === 'selected') {
      const late = rows.find((r) => r.notPushed);
      if (late) throw bad(409, `${late.repo}: ${late.notPushed}. Add it as Waiting, or push it first.`);
    }
    const adds = rows.map((r) => ({
      ticket: r.ticket, repo: r.repo, branch: r.branch, assignee: settings.staging.name,
      tester: body.tester || '', due: info.due ? dateCell(info.due.iso) : '', priority: info.priority, status: STAGING_STATUS[body.status],
    }));
    const r = await turn(() => writeSheet(settings.staging.workbook, { adds }));
    if (!r.ok) {
      if (r.code !== 'timeout') read(settings).catch(() => {});
      throw failed(r, []);
    }
    return { ok: true, added: r.added, verified: await verify(settings, [], adds) };
  }

  /** "Not needed on staging" for a task (or back). */
  async function skip(key, yes) {
    await updateState((s) => {
      const m = s.stagingSkip && typeof s.stagingSkip === 'object' ? s.stagingSkip : {};
      if (yes) m[key] = now(); else delete m[key];
      s.stagingSkip = Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 500));
    });
  }

  /** Task settings › Staging › Test: read the workbook being typed. */
  async function test(body) {
    const workbook = cleanWorkbook(body.workbook);
    if (!workbook) throw bad(400, 'Paste the address of the workbook (https://….sharepoint.com/…: its sharing link works), or a full path to an .xlsx file.');
    const t0 = now();
    const r = await turn(async () => {
      if (!isShareLink(workbook)) return readSheet(workbook);
      const l = await resolveLink(workbook);
      return l.ok ? { ...l.read, workbook: l.workbook } : l;
    });
    if (!r.ok) return { ok: false, error: explain(r) };
    const name = typeof body.name === 'string' ? body.name : '';
    const mine = myStagingRows(r.rows, name);
    const names = new Map();
    for (const x of r.rows) { const a = String(x.assignee || '').trim(); if (a) names.set(a, (names.get(a) || 0) + 1); }
    return {
      ok: true,
      // A sharing link was typed: the file's own address, to be saved instead.
      ...(r.workbook ? { workbook: r.workbook } : {}),
      ms: now() - t0,
      sheet: r.sheet,
      rows: r.rows.length,
      mine: mine.length,
      active: mine.filter((x) => ACTIVE.includes(x.kind)).length,
      names: mine.length ? [] : [...names].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n]) => n),
    };
  }

  return { on, read, maybeRead, startRead, attach, plan, write, addInfo, add, skip, test };
}
