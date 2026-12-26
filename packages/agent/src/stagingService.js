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
  readXlsxBuffer,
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
/** "Update the staging sheet" (every task at once): cells and tasks with rows to add, at most. */
const BULK_PICKS = 100;
const BULK_ADDS = 30;
/** Jira's due date / priority / tester of a ticket, as the Add dialog showed them: its Add uses them again. */
const FACTS_TTL_MS = 120_000;
/** A write that finished is still told to the page that started it for this long. */
const JOB_KEEP_MS = 10 * 60_000;
/** Downloaded from SharePoint (no Excel, under a second): read again when the page asks and the last read is older than this. */
const WEB_EVERY_MS = 60_000;
/** After a write: the shared file is downloaded every 2 seconds, up to 15 times, for the change. */
const WEB_TRIES = 15;
const WEB_POLL_MS = 2000;
/** Addresses the desktop app's sign-in can download. */
const SHAREPOINT = /^https:\/\/[a-z0-9-]+\.sharepoint\.com\//i;
/** Rows on their way: the others are finished and only shown. */
const ACTIVE = ['waiting', 'selected', 'batch', 'failed'];

const low = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const segs = (p) => String(p || '').toLowerCase().split(/[\\/]+/).filter(Boolean);

/**
 * The team's staging sheet for the page: a shared workbook, the user's rows
 * tied to their tasks, what differs from Jira, and the changes the user
 * confirmed.
 *
 *  - **downloaded from SharePoint** in the desktop app, once the user signed
 *    in there (desktop/src/msSession.js: the app's own browser cookies,
 *    no app registration), and read with core/xlsx.js — under a second, no
 *    Excel, the file as the server holds it. Read again when the page asks
 *    for its tasks and the last read is older than a minute; Jira's dates
 *    every `settings.staging.every` minutes. Through Excel instead while not
 *    signed in, when the download fails, and while Excel holds changes it
 *    could not upload (only closing the workbook in Excel tells whether they
 *    went);
 *  - else through a hidden Excel (core/excel.js), on demand only: when the
 *    page asks for its tasks and the last read is older than
 *    `settings.staging.every` minutes (the floating button's own polling
 *    never starts Excel), or Refresh;
 *  - one Excel at a time;
 *  - the page gets the user's own rows only, and it names changes by
 *    reference (row id + "set to selected" / "take the due date"): the cell
 *    values are built here;
 *  - a write says what each cell held when it was shown. Anything else in it
 *    now → nothing is written. Writes always go through Excel (it merges
 *    with other people's edits; uploading a whole file would not).
 *    Afterwards it is checked on the shared file: downloaded (signed in),
 *    else through its sharing link (`staging.link`), else on this
 *    computer's Excel copy;
 *  - **writes run in the background** (`job`): the request is checked at
 *    once (rows as shown, tokens, git, the settings) and answered with a
 *    job; the hidden Excel, the write and the check on the shared file take
 *    from seconds to over a minute, and the dialog used to wait for all of
 *    it. While a job is on its way its tasks are `busy`: no step, no other
 *    write of theirs;
 *  - **changes Excel could not upload** (its upload dialog had to be closed
 *    while the workbook closed: `pending`) stop every write until a read
 *    closes the workbook cleanly. Excel's cache keeps them and offers them
 *    again at each open; writing on top of a copy the team does not have yet
 *    is how two versions of a row are made.
 *
 * @param {Object} deps
 * @param {*} deps.taskService
 * @param {typeof coreReadSheet} [deps.readSheet] @param {typeof coreWriteSheet} [deps.writeSheet]
 * @param {typeof coreBranchPushState} [deps.branchPushState]
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 * @param {(url: string) => Promise<{ ok: true, buf: Buffer, ms?: number } | { ok: false, code: string, error: string }>} [deps.download]
 *   the workbook as SharePoint holds it, with the user's sign-in (desktop app only); code 'signin': not signed in
 * @param {(url: string) => Promise<{ ok: boolean, code?: string, error?: string }>} [deps.signIn]  opens the sign-in window
 * @param {() => Promise<void>} [deps.signOut]
 * @param {typeof readXlsxBuffer} [deps.readXlsx]
 */
export function createStagingService(deps) {
  const { taskService } = deps;
  const readSheet = deps.readSheet || coreReadSheet;
  const writeSheet = deps.writeSheet || coreWriteSheet;
  const pushState = deps.branchPushState || coreBranchPushState;
  const resolveLink = deps.resolveShareLink || ((link) => coreResolveShareLink(link, { readSheet }));
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => { setTimeout(r, ms); }));
  const download = deps.download || null;
  const readXlsx = deps.readXlsx || readXlsxBuffer;
  const file = () => path.join(configDir(), STAGING_FILE);

  /**
   * pending: Excel had changes to the workbook it could not upload (when,
   * the dialog it showed, whether they were csm's own write).
   * source: how the last read was made (downloaded from SharePoint, or Excel).
   * @type {{ v: 1, id: string, at: number, sheet: string, last: number, mine: any[], listed: Record<string, string[]>, facts: Record<string, any>,
   *   factsAt?: number, factsKeys?: string, excelAt?: number,
   *   pending?: { at: number, dialog: string, mine: boolean, expect?: { edits: any[], adds: any[] } }|null, source?: 'web'|'excel' }|null}
   */
  let st = null;
  let loaded = false;
  let running = null;
  /** Last try (worked or not), of which workbook, and its error. */
  let tried = { id: '', at: 0, error: null };
  const gitSeen = new Map();
  /**
   * The last download of the workbook (desktop app): ok, not signed in
   * ('signin'), or failed; of which workbook. Kept in memory only: the
   * sign-in itself is the app's cookies.
   * @type {{ id: string, state: 'ok'|'signin'|'error', error: string|null, at: number } | null}
   */
  let web = null;

  const on = (settings) => !!(settings.staging.workbook && settings.staging.name);
  /** The desktop app can download this workbook once signed in. */
  const canWeb = (settings) => !!download && SHAREPOINT.test(settings.staging.workbook);
  /** It was downloaded last time, so it is read every minute, not every N. */
  const webOk = (settings) => !!(web && web.id === idOf(settings) && web.state === 'ok');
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

  /**
   * Writes on their way or just finished: queued (another Excel first) ›
   * writing › checking (on the shared file) › done | failed.
   * @type {{ id: string, kind: 'write'|'add'|'bulk', what: string, keys: string[], state: string, at: number, end: number|null,
   *   result: any, error: string|null, status: number, done: Promise<any> }[]}
   */
  const writes = [];
  let jobSeq = 0;
  /**
   * Run a write as a job. `fn(set)` does it, calling set('writing') /
   * set('checking') as it goes; its answer (or error) is kept for the page.
   * @param {'write'|'add'|'bulk'} kind @param {string} what  in words, for the page
   * @param {string[]} keys  the tasks it writes rows of: busy until it ends
   */
  function startJob(kind, what, keys, fn) {
    const t = now();
    for (let i = writes.length - 1; i >= 0; i--) if (writes[i].end && t - writes[i].end > JOB_KEEP_MS) writes.splice(i, 1);
    // Queued only behind another write (a read in the way takes a moment, not a write's time).
    const state = writes.some((j) => !j.end) ? 'queued' : 'writing';
    const job = { id: `w${++jobSeq}${t.toString(36)}`, kind, what, keys: [...new Set(keys)], state, at: t, end: null, result: null, error: null, status: 0, done: null };
    job.done = fn((s) => { job.state = s; });
    job.done.then((r) => { job.result = r; job.state = 'done'; }, (err) => {
      job.error = String((err && err.message) || err);
      job.status = (err && err.status) || 500;
      job.state = 'failed';
    }).finally(() => { job.end = now(); });
    writes.push(job);
    return job;
  }
  /** What the page may see of a job: no rows, no cells. */
  const jobView = (j) => ({ id: j.id, kind: j.kind, what: j.what, keys: j.keys, state: j.state, at: j.at, end: j.end, error: j.error, status: j.status, result: j.result });
  /** The write on its way for this task, if any. */
  const busyOf = (key) => writes.find((j) => !j.end && j.keys.includes(key)) || null;
  /** Background: answer with the job at once. Else wait for it (tests, older pages). */
  const answer = async (job, background) => (background ? { job: jobView(job) } : job.done);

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
      // Kept: its download is the shared file itself, to check writes on.
      if (!saved.staging.link) saved.staging.link = link;
      await writeSettings(saved);
    }
    return { settings: { ...settings, staging: { ...settings.staging, workbook: r.workbook, link: settings.staging.link || link } }, read: r.read };
  }

  /** Excel's upload dialog had to be closed: what it held is on this computer only. */
  const stuckOf = (close, mine) => (close && close.dismissed ? { at: now(), dialog: close.dialog, mine } : null);
  const PENDING = 'Excel has changes to the staging workbook that it could not upload to the shared file yet';
  /** The rows hold what a write set (edits) and added (adds). */
  const holds = (rows, edits, adds) => (edits || []).every((e) => rows.some((x) => ['ticket', 'repo', 'branch', 'assignee'].every((k) => same(x[k], e.match[k])) && same(x[e.field], e.to)))
    && (adds || []).every((a) => rows.some((x) => ['ticket', 'repo', 'branch', 'assignee', 'status'].every((k) => same(x[k], a[k]))));
  /** A write Excel saved here but has not uploaded: the shared file shows it → it went. */
  const landed = (rows, p) => !!(p && p.expect && holds(rows, p.expect.edits, p.expect.adds));
  /** Writes wait while Excel holds changes the team does not have. */
  function pendingCheck(c) {
    if (!c || !c.pending) return;
    throw bad(409, `${PENDING} (${c.pending.mine ? 'csm\'s last write, ' : ''}seen ${hhmm(c.pending.at)}). Open the workbook in Excel and let it finish uploading (or do what it asks), then Refresh here. Nothing was written.`);
  }
  const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

  const cellSame = (x, y) => (typeof x === 'number' && typeof y === 'number' ? Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x)) : x === y);
  /** Two reads of the sheet hold the same: same sheet, same rows, same cells. */
  const sameTable = (a, b) => a.sheet === b.sheet && a.rows.length === b.rows.length
    && a.rows.every((x, i) => Object.keys(x).every((k) => cellSame(x[k], b.rows[i][k])));

  /**
   * Download the workbook (its own address, else the sharing link beside it)
   * and read it — no Excel. Remembers whether the user is signed in.
   * @returns {Promise<{ ok: true, sheet: string, last: number, rows: any[], close: null } | { ok: false, code: string, error: string } | null>}
   *   null: this agent can't download (browser-only agent, not SharePoint)
   */
  async function webRead(settings) {
    if (!canWeb(settings)) return null;
    const id = idOf(settings);
    const urls = [settings.staging.workbook, settings.staging.link].filter((u, i, a) => u && SHAREPOINT.test(u) && a.indexOf(u) === i);
    let d = null;
    for (const u of urls) {
      d = await download(u).catch((err) => ({ ok: false, code: 'net', error: String((err && err.message) || err) }));
      if (d.ok || d.code === 'signin') break;
    }
    const r = d.ok ? readXlsx(d.buf) : d;
    const state = r.ok ? 'ok' : d.code === 'signin' ? 'signin' : 'error';
    web = { id, state, error: state === 'error' ? String(r.error || '').slice(0, 300) : null, at: now() };
    return r;
  }

  /**
   * Read the sheet now — downloaded when it can be, else through Excel —
   * then what Jira says of the rows still on their way.
   * @param {{ fresh?: boolean, excel?: boolean, web?: boolean }} [opts]
   *   fresh: Refresh (Jira's dates too); excel: Excel's own view; web: the download only (no Excel when it fails)
   */
  async function readNow(given, opts = {}) {
    const own = await ownAddress(given);
    const settings = own.settings;
    const id = idOf(settings);
    const prev = current(settings);
    const every = settings.staging.every * 60_000;
    // Changes Excel could not upload: only Excel can tell whether they went (Refresh, or every N minutes).
    let askExcel = !opts.web && (!!opts.excel || !!(prev && prev.pending && (opts.fresh || now() - (prev.excelAt || 0) > every)));
    let r = null;
    let source = 'excel';
    // A write of csm's that the shared file did not show yet: a download that
    // shows it says the upload went, no Excel needed.
    const waiting = !opts.excel && prev && prev.pending && prev.pending.expect;
    if (!own.read && (!askExcel || waiting)) {
      const w = await webRead(settings);
      if (w && w.ok && (!askExcel || landed(w.rows, prev.pending))) { r = w; source = 'web'; askExcel = false; }
    }
    if (!r && opts.web) return { ok: false, error: (web && web.error) || 'not downloaded' };
    if (!r) r = own.read || await readSheet(settings.staging.workbook);
    tried = { id, at: now(), error: r.ok ? null : explain(r) };
    if (!r.ok) return { ok: false, error: tried.error };
    const mine = myStagingRows(r.rows, settings.staging.name);
    // Closed cleanly (or the upload went through while it closed): nothing is held any more.
    // A download says nothing of it.
    let pending = prev ? prev.pending || null : null;
    if (source === 'excel') {
      const p = stuckOf(r.close, false);
      pending = p && pending ? { ...p, at: pending.at, mine: pending.mine, ...(pending.expect ? { expect: pending.expect } : {}) } : p;
    } else if (landed(r.rows, pending)) {
      pending = null;
    }
    st = {
      v: 1, id, at: now(), sheet: r.sheet, last: r.last, mine,
      // Rows csm added that the shared file does not show yet: not offered again.
      listed: listedRepos(pending && pending.expect ? [...r.rows, ...pending.expect.adds] : r.rows),
      facts: (prev && prev.facts) || {}, factsAt: prev ? prev.factsAt || 0 : 0, factsKeys: prev ? prev.factsKeys || '' : '',
      excelAt: source === 'excel' ? now() : (prev && prev.excelAt) || 0,
      pending, source,
    };
    const keys = [...new Set(mine.filter((x) => ACTIVE.includes(x.kind) && x.key).map((x) => x.key))].slice(0, 100);
    // Jira's dates: when the rows on their way changed, on Refresh, and every N minutes (a download is read far more often).
    if (opts.fresh || st.factsKeys !== keys.join(',') || now() - st.factsAt > every) {
      try {
        const got = await taskService.ticketFacts(settings, keys);
        st.facts = Object.fromEntries([...got].map(([k, f]) => [k, { due: f.due, priority: f.priority, tester: testerOf(f.people, settings.staging.testers) }]));
        st.factsAt = now();
        st.factsKeys = keys.join(',');
      } catch { /* Jira later: the last facts stay */ }
    }
    await save();
    return { ok: true, rows: r.rows, source };
  }

  /** @param {{ fresh?: boolean, excel?: boolean, web?: boolean }} [opts] */
  function read(settings, opts = {}) {
    if (!on(settings)) return Promise.resolve({ ok: false, error: 'No workbook is set up.' });
    if (!running) running = turn(() => readNow(settings, opts)).finally(() => { running = null; });
    return running;
  }

  /** The last try is older than the interval: a minute while downloads work, else N minutes (Excel). */
  function due(settings) {
    const c = current(settings);
    const last = Math.max(c ? c.at : 0, tried.id === idOf(settings) ? tried.at : 0);
    // Only Excel can clear it (N minutes) — unless it is a write of csm's a download can see land.
    const pendingWait = c && c.pending && !c.pending.expect;
    return now() - last > (webOk(settings) && !pendingWait ? WEB_EVERY_MS : settings.staging.every * 60_000);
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
      pending: c && c.pending ? { at: c.pending.at, mine: !!c.pending.mine, ...(c.pending.expect ? { waiting: true } : {}) } : null,
      // Downloaded from SharePoint, else read through Excel.
      source: c ? c.source || 'excel' : null,
      // The desktop app can download it (can); signed in or not, and the last download's error.
      web: canWeb(settings) ? { can: true, state: web && web.id === id ? web.state : null, error: web && web.id === id ? web.error : null, signIn: !!deps.signIn } : { can: false },
      // Writes are checked on the shared file (downloaded, or through its sharing link), else this computer's Excel copy.
      checks: webOk(settings) || settings.staging.link ? 'shared' : 'local',
      // Writes on their way (the page that started one asks /api/staging/jobs how it went).
      jobs: writes.filter((j) => !j.end).map((j) => ({ id: j.id, what: j.what, keys: j.keys, state: j.state })),
    };
    if (!c) return data;

    const diffs = new Map(c.mine.map((r) => [r.id, r.dup ? {} : stagingDiffs(r, r.key ? c.facts[r.key] : null)]));
    for (const [rid, d] of diffs) for (const take of Object.keys(d)) data.staging.diffs.push({ id: rid, take });
    data.staging.diffs = data.staging.diffs.slice(0, MAX_PICKS);

    const taskOf = (key) => taskKeyOf(data, key);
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
      // A write of csm's for this task is on its way: that is the step until it ends.
      const busy = busyOf(t.key);
      if (busy) {
        t.staging.busy = { what: busy.what, state: busy.state };
        t.staging.step = { id: 'stgWriting', kind: 'info', text: [{ t: busy.state === 'queued' ? 'Waiting for another write to the staging sheet' : 'Writing to the staging sheet…' }], label: null };
        for (const r of t.staging.rows) r.sets = [];
      }
      const shownStep = t.staging.step;
      const was = counts(t);
      // "QA is testing, keep the PRs as drafts" says less than the sheet does.
      if (shownStep && t.next && t.next.id === 'qaTesting') t.next = null;
      if (!was && shownStep && (shownStep.kind === 'action' || shownStep.kind === 'remind')) data.actionable += 1;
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
  /** The task a key is filed under in this answer (a sub-task rolls up into its parent). */
  const taskKeyOf = (data, key) => (data.tasks[key] ? key : taskService.rollupOf(key));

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
  function plan(settings, data, picks, max = MAX_PICKS) {
    const c = current(settings);
    if (!c) throw bad(409, 'The sheet has not been read yet.');
    pendingCheck(c);
    if (!Array.isArray(picks) || !picks.length) throw bad(400, 'nothing to change');
    const one = planner(c, data);
    const seen = new Set();
    const out = [];
    for (const p of picks.slice(0, max)) {
      const r = one(p);
      const cell = `${r.change.id}\n${r.change.field}`;
      if (seen.has(cell)) continue;
      seen.add(cell);
      out.push(r);
    }
    return out;
  }

  /** One pick → the cell it changes, or an error (status 409) saying why not. */
  function planner(c, data) {
    const shown = new Map(Object.values(data.tasks).flatMap((t) => (t.staging ? t.staging.rows : [])).map((r) => [r.id, r]));
    return (p) => {
      const row = p && typeof p.id === 'string' ? c.mine.find((r) => r.id === p.id) : null;
      if (!row) throw bad(409, 'One of these rows is not in the sheet as it was shown any more. Refresh and look again.');
      const busy = row.key ? busyOf(taskKeyOf(data, row.key)) : null;
      if (busy) throw bad(409, `csm is writing ${row.key} to the staging sheet right now (${busy.what}): wait for it to finish.`);
      const pick = typeof p.set === 'string' ? { set: p.set } : { take: String(p.take) };
      const s = shown.get(row.id);
      if (pick.set !== undefined && !row.dup) {
        if (s && s.notPushed) throw bad(409, `${row.key} (${row.repo}): ${s.notPushed}.`);
        if (!s || !s.sets.includes(pick.set)) throw bad(409, `${row.key || row.repo} (${row.repo}) is ${row.status || 'without a status'}: it can't be set to ${STAGING_STATUS[pick.set] || 'that'} now.`);
      }
      const r = stagingChange(row, pick, { diffs: stagingDiffs(row, row.key ? c.facts[row.key] : null), why: (s && s.why) || whyOf(row, pick.set), now: now() });
      if (r.error) throw bad(409, r.error);
      return { ...r, tok: r.change.tok };
    };
  }

  const same = (a, b) => low(a) === low(b);
  /** How long the shared file may take to show a write Excel has uploaded. */
  const SHARED_RETRY_MS = 4000;
  /**
   * After a write: check that every cell and row is there.
   *  1. On the shared file, downloaded (signed in in the desktop app): every
   *     2 seconds, up to 30s, while Excel's upload lands; each download also
   *     refreshes the rows shown. No Excel.
   *  2. Else (or not there in time) through its sharing link (its download
   *     is what the server holds), and on this computer's Excel copy, which
   *     alone can't tell: Excel's cache holds the write whether it reached
   *     the shared file or not.
   * @param {boolean|null} uploaded  what the write said (false: Excel could not upload it)
   * @returns {Promise<{ verified: 'shared'|'local'|false, shared: boolean|null, on: 'web'|'link'|'excel'|null, late?: boolean }>}
   *   shared: the shared file was read and shows it (true) / does not (false) / not read (null);
   *   on: what showed it; late: the download did not show it within 30s
   */
  async function verify(settings, edits, adds, uploaded) {
    const has = (rows) => holds(rows, edits, adds);
    let late = false;
    let downloaded = false;
    if (uploaded !== false && webOk(settings)) {
      for (let i = 0; i < WEB_TRIES; i++) {
        if (i) await sleep(WEB_POLL_MS);
        const r = await read(settings, { web: true });
        if (!r.ok) break; // signed out, network: the ways below
        downloaded = true;
        if (has(r.rows)) return { verified: 'shared', shared: true, on: 'web' };
      }
      late = downloaded;
    }
    let shared = null;
    const link = settings.staging.link;
    if (link && uploaded !== false && !downloaded) {
      for (let i = 0; i < 2 && !shared; i++) {
        if (i) await sleep(SHARED_RETRY_MS);
        const r = await turn(() => readSheet(`${link}?download=1`));
        if (r.ok) shared = has(r.rows);
      }
    }
    if (late) shared = false;
    const r = await read(settings, { excel: true });
    const local = r.ok && has(r.rows);
    if (late && local) await holdLate(settings, edits, adds);
    const out = { verified: shared ? 'shared' : local ? 'local' : false, shared, on: shared ? 'link' : local ? 'excel' : null };
    return late ? { ...out, late } : out;
  }

  /**
   * Excel saved a write here but the shared file did not show it: Excel had
   * not uploaded it (seen on the real workbook — the row was in Excel's cache
   * only, every open met "Performing cleanup", and csm, reading downloads,
   * offered the same Add again). Held like changes found at a read, until a
   * download shows it or a read closes the workbook cleanly.
   */
  async function holdLate(settings, edits, adds) {
    const c = current(settings);
    if (!c) return;
    const expect = { edits: edits.map(({ match, field, to }) => ({ match, field, to })), adds };
    // (Its rows are listed already: the Excel read just before had them.)
    c.pending = { ...(c.pending || { at: now(), dialog: '' }), mine: true, expect };
    await save();
  }

  /** A write went through: Excel could not upload it → held, like changes found at a read. */
  async function afterWrite(settings, r) {
    if (r.uploaded !== false) return;
    const c = current(settings);
    if (c) { c.pending = stuckOf({ dismissed: true, dialog: 'upload' }, true); await save(); }
  }

  const STUCK_HINT = 'If the sheet here still does not show it, Excel on this computer holds an earlier change it has not uploaded yet (csm is checking): open the workbook in Excel and let it finish, then Refresh.';
  /**
   * @param {*} r @param {*[]} picks
   * @param {boolean} [diverged]  the rows were shown from a download: what
   *   Excel found may be a change of csm's it never uploaded, not a colleague's
   */
  function failed(r, picks, diverged = false, adds = []) {
    const hint = diverged ? ` ${STUCK_HINT}` : '';
    if (r.code === 'changed' || r.code === 'twice') {
      const p = picks.find((x) => x.edit.id === r.error);
      const what = p ? `${p.change.key || ''} (${p.change.repo})`.trim() : 'one of the rows';
      return bad(409, r.code === 'changed' ? `Somebody changed ${what} since it was read. Nothing was written: look again.${hint}` : `${what} is in the sheet twice. Nothing was written.${hint}`);
    }
    if (r.code === 'exists') {
      // Excel names the repo; several tasks may add that repo in one write.
      const of = adds.filter((a) => a.repo === r.error);
      const what = of.length === 1 && adds.length > 1 ? `${of[0].ticket} (${r.error})` : r.error;
      return bad(409, `${what} has a row for this branch in the workbook as Excel opens it. Nothing was written: look again.${hint}`);
    }
    return bad(502, explain(r, r.code !== 'timeout'));
  }

  /**
   * A write Excel refused because the sheet is not what was shown. Read again:
   * through Excel when the rows came from a download, since only Excel can
   * tell whether it holds changes it never uploaded (then `pending`).
   */
  function afterRefused(settings, r) {
    const c = current(settings);
    const diverged = !!(c && c.source === 'web') && ['exists', 'changed', 'twice'].includes(r.code);
    if (r.code !== 'timeout') read(settings, diverged ? { excel: true } : {}).catch(() => {});
    return diverged;
  }

  /**
   * Write what the user confirmed. `tok` of each pick must be the one it was
   * shown with.
   * @param {{ id: string, set?: string, take?: string, tok: string }[]} picks
   */
  async function write(settings, data, picks, opts = {}) {
    const list = checked(plan(settings, data, picks), picks);
    const edits = list.map((x) => x.edit);
    const keys = list.map((x) => x.change.key).filter(Boolean).map((k) => taskKeyOf(data, k));
    const what = list.length === 1 ? `${list[0].change.key || list[0].change.repo} (${list[0].change.repo}): ${list[0].change.column} → ${list[0].change.to}` : `${list.length} cells of ${[...new Set(keys)].join(', ') || 'your rows'}`;
    const job = startJob('write', what, keys, async (set) => {
      const r = await commit(settings, list, edits, [], set);
      return { ok: true, cells: edits.length, uploaded: r.uploaded, ...r.check };
    });
    return answer(job, opts.background);
  }

  /** Each change as it was shown: the same token, or nothing is written. */
  function checked(list, picks) {
    for (const x of list) {
      const p = picks.find((q) => q && q.id === x.change.id && (q.set !== undefined ? q.set === x.change.set : q.take === x.change.take));
      if (!p || p.tok !== x.tok) throw bad(409, 'The sheet or Jira changed since this was shown. Nothing was written: look again.');
    }
    return list;
  }

  /**
   * Write through Excel (when its turn comes: one Excel at a time), then
   * check it on the shared file.
   */
  async function commit(settings, list, edits, adds, set) {
    const r = await turn(() => {
      // A write queued before this one may have left changes Excel could not upload.
      pendingCheck(current(settings));
      set('writing');
      return writeSheet(settings.staging.workbook, { edits, adds });
    });
    if (!r.ok) throw failed(r, list, afterRefused(settings, r), adds);
    await afterWrite(settings, r);
    set('checking');
    return { added: r.added || [], uploaded: r.uploaded ?? null, check: await verify(settings, edits, adds, r.uploaded) };
  }

  /** Jira's facts of these tickets, the ones fetched a moment ago reused (the dialog showed them). */
  const factsSeen = new Map();
  async function factsOf(settings, keys) {
    const fresh = (k) => { const x = factsSeen.get(k); return x && now() - x.at < FACTS_TTL_MS ? x : null; };
    const ask = keys.filter((k) => !fresh(k));
    if (ask.length) {
      const got = await taskService.ticketFacts(settings, ask);
      for (const k of ask) factsSeen.set(k, { at: now(), f: got.get(k) || null });
      for (const [k, x] of factsSeen) if (now() - x.at > FACTS_TTL_MS) factsSeen.delete(k);
    }
    return new Map(keys.map((k) => [k, (factsSeen.get(k) || {}).f || null]));
  }

  /** The repos of a task with no row yet, as the Add dialog shows them (git asked again). */
  async function addRows(settings, c, data, sessions, key) {
    const t = data.tasks[key];
    if (!t || t.finished) throw bad(404, 'Nothing to add for this task.');
    const busy = busyOf(key);
    if (busy) throw bad(409, `csm is writing ${key} to the staging sheet right now (${busy.what}): wait for it to finish.`);
    const listed = Object.entries(c.listed).filter(([k]) => t.keys.includes(k) || taskService.rollupOf(k) === key).flatMap(([, r]) => r);
    const missing = stagingMissing({ prs: t.prs, listed }, settings.rules, { skipLabels: settings.skipPrLabels, stageBranches: stageBranches(settings) });
    if (!missing.length) throw bad(409, `Every repo of ${key} has a row already.`);
    await checkGit(missing.map((m) => ({ repo: m.repo, branch: m.branch, folder: folderOf(m.repo, sessions.filter((s) => s.task && s.task.key && t.keys.includes(s.task.key)), sessions) })), true);
    const rows = missing.map((m, i) => {
      const k = cellKey(m.branch);
      return { repo: m.repo, branch: m.branch, ticket: k && t.keys.includes(k) ? k : key, row: c.last + 1 + i, notPushed: notPushed(gitOf(m.repo, m.branch)), known: !!(gitOf(m.repo, m.branch) || {}).known };
    });
    return { t, rows };
  }

  /** Due date, priority and tester a task's new rows get, from Jira. */
  function addFacts(settings, key, rows, facts) {
    const f = facts.get(rows[0].ticket) || facts.get(key) || null;
    return {
      due: f && f.due ? { iso: f.due, text: shortDate(f.due, now()) } : null,
      priority: f ? sheetPriority(f.priority) : '',
      tester: f ? testerOf(f.people, settings.staging.testers) : '',
    };
  }

  /** The "Add to the staging sheet" dialog of a task. */
  async function addInfo(settings, data, sessions, key) {
    const c = current(settings);
    if (!c) throw bad(404, 'Nothing to add for this task.');
    pendingCheck(c);
    const { t, rows } = await addRows(settings, c, data, sessions, key);
    let facts = new Map();
    let jiraError = null;
    try { facts = await factsOf(settings, [...new Set([key, ...rows.map((r) => r.ticket)])]); } catch (err) { jiraError = String((err && err.message) || err); }
    return { key, summary: (t.issue && t.issue.summary) || '', rows, ...addFacts(settings, key, rows, facts), testers: settings.staging.testers, jiraError };
  }

  /**
   * The rows of one task the user confirmed: only repos it lacks, one of the
   * testers in the settings (or none), Waiting or Selected; the rest comes
   * from the PRs and Jira.
   * @param {{ rows: any[], due: { iso: string }|null, priority: string }} info
   * @param {{ key: string, repos: string[], status: string, tester: string }} body
   */
  function newRows(settings, info, body) {
    const want = Array.isArray(body.repos) ? body.repos : [];
    const rows = info.rows.filter((r) => want.includes(r.repo));
    if (!rows.length) throw bad(400, `Tick at least one repo${info.key ? ` of ${info.key}` : ''}.`);
    if (!['waiting', 'selected'].includes(body.status)) throw bad(400, 'status must be waiting or selected');
    const tester = typeof body.tester === 'string' ? body.tester : '';
    if (tester && !settings.staging.testers.includes(tester)) throw bad(400, 'That tester is not in Task settings.');
    if (body.status === 'selected') {
      const late = rows.find((r) => r.notPushed);
      if (late) throw bad(409, `${info.key ? `${info.key} ` : ''}${late.repo}: ${late.notPushed}. Add it as Waiting, or push it first.`);
    }
    return rows.map((r) => ({
      ticket: r.ticket, repo: r.repo, branch: r.branch, assignee: settings.staging.name,
      tester, due: info.due ? dateCell(info.due.iso) : '', priority: info.priority, status: STAGING_STATUS[body.status],
    }));
  }

  /**
   * Add the rows the user confirmed for one task.
   * @param {{ key: string, repos: string[], status: string, tester: string }} body
   */
  async function add(settings, data, sessions, body, opts = {}) {
    const info = await addInfo(settings, data, sessions, body.key);
    const adds = newRows(settings, info, body);
    const job = startJob('add', `Add ${body.key} (${adds.map((a) => a.repo).join(', ')}) as ${adds[0].status}`, [body.key], async (set) => {
      const r = await commit(settings, [], [], adds, set);
      return { ok: true, added: r.added, uploaded: r.uploaded, ...r.check };
    });
    return answer(job, opts.background);
  }

  /**
   * "Update the staging sheet": what the sheet asks of every task at once.
   * Per task the rows it lacks (ticked when its step says to add them) and
   * the cells that can change: its step's changes ticked, what else differs
   * from Jira not. Tasks with a write on its way are left out.
   */
  async function bulkInfo(settings, data, sessions) {
    const c = current(settings);
    if (!c) throw bad(409, 'The sheet has not been read yet.');
    pendingCheck(c);
    const list = Object.values(data.tasks).filter((t) => t.staging && !t.staging.busy && !busyOf(t.key));
    const want = list.filter((t) => !t.finished && !t.staging.skip && t.staging.missing.length).slice(0, BULK_ADDS);
    const found = new Map();
    await Promise.all(want.map(async (t) => {
      try { found.set(t.key, (await addRows(settings, c, data, sessions, t.key)).rows); } catch { /* nothing to add after all */ }
    }));
    let facts = new Map();
    let jiraError = null;
    const ask = [...new Set([...found].flatMap(([k, rows]) => [k, ...rows.map((r) => r.ticket)]))];
    if (ask.length) { try { facts = await factsOf(settings, ask); } catch (err) { jiraError = String((err && err.message) || err); } }
    const one = planner(c, data);
    const tasks = [];
    let picks = 0;
    for (const t of list) {
      const st = t.staging;
      const step = st.step || null;
      const rec = new Set(step && step.changes ? step.changes.map((x) => `${x.id}\n${x.set}`) : []);
      const changes = [];
      const seen = new Set();
      for (const r of st.rows) {
        for (const p of [...r.sets.map((set) => ({ id: r.id, set })), ...Object.keys(r.diffs).map((take) => ({ id: r.id, take }))]) {
          if (picks >= BULK_PICKS) break;
          let x;
          try { x = one(p); } catch { continue; }
          const cell = `${x.change.id}\n${x.change.field}`;
          if (seen.has(cell)) continue;
          seen.add(cell);
          picks += 1;
          changes.push({ ...x.change, rec: p.set !== undefined && rec.has(`${p.id}\n${p.set}`) });
        }
      }
      const rows = found.get(t.key) || [];
      const recAdd = step && step.id === 'stgAdd' ? step.add || [] : [];
      const add = rows.length ? {
        rows: rows.map((r) => ({ ...r, rec: recAdd.includes(r.repo) })),
        status: step && step.id === 'stgAdd' && step.status === 'selected' ? 'selected' : 'waiting',
        ...addFacts(settings, t.key, rows, facts),
      } : null;
      if (!changes.length && !add) continue;
      tasks.push({ key: t.key, summary: (t.issue && t.issue.summary) || '', status: t.issue ? t.issue.status : null, step: step && step.text ? step.text : null, add, changes });
    }
    // What the sheet asks for first, then the rest; each by key.
    const asks = (x) => (x.changes.some((ch) => ch.rec) || (x.add && x.add.rows.some((r) => r.rec)) ? 0 : 1);
    tasks.sort((a, b) => asks(a) - asks(b) || a.key.localeCompare(b.key, undefined, { numeric: true }));
    return { tasks, next: c.last + 1, testers: settings.staging.testers, jiraError };
  }

  /**
   * Write what the user ticked in "Update the staging sheet": new rows of
   * several tasks and cells of several rows, in ONE Excel write (all checks
   * first: one row that is not as shown writes nothing).
   * @param {{ adds?: { key: string, repos: string[], status: string, tester: string }[], changes?: { id: string, set?: string, take?: string, tok: string }[] }} body
   */
  async function bulk(settings, data, sessions, body, opts = {}) {
    const c = current(settings);
    if (!c) throw bad(409, 'The sheet has not been read yet.');
    pendingCheck(c);
    const wantAdds = (Array.isArray(body.adds) ? body.adds : []).filter((a) => a && typeof a.key === 'string');
    const picks = Array.isArray(body.changes) ? body.changes : [];
    if (!wantAdds.length && !picks.length) throw bad(400, 'Tick at least one row or cell.');
    if (wantAdds.length > BULK_ADDS || picks.length > BULK_PICKS) throw bad(400, `At most ${BULK_ADDS} tasks to add and ${BULK_PICKS} cells at once.`);
    if (new Set(wantAdds.map((a) => a.key)).size !== wantAdds.length) throw bad(400, 'A task is in the list twice.');
    const list = picks.length ? checked(plan(settings, data, picks, BULK_PICKS), picks) : [];
    const found = await Promise.all(wantAdds.map(async (a) => {
      if (!data.tasks[a.key]) throw bad(404, `${a.key} is not one of your tasks.`);
      return { a, rows: (await addRows(settings, c, data, sessions, a.key)).rows };
    }));
    let facts = new Map();
    const ask = [...new Set(found.flatMap(({ a, rows }) => [a.key, ...rows.map((r) => r.ticket)]))];
    if (ask.length) { try { facts = await factsOf(settings, ask); } catch { /* the cells stay empty, as the dialog said */ } }
    const adds = found.flatMap(({ a, rows }) => newRows(settings, { key: a.key, rows, ...addFacts(settings, a.key, rows, facts) }, a));
    const edits = list.map((x) => x.edit);
    const keys = [...wantAdds.map((a) => a.key), ...list.map((x) => x.change.key).filter(Boolean).map((k) => taskKeyOf(data, k))];
    const n = new Set(keys).size;
    const what = [adds.length ? `add ${adds.length} row${adds.length === 1 ? '' : 's'}` : '', edits.length ? `change ${edits.length} cell${edits.length === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
    const job = startJob('bulk', `${what[0].toUpperCase()}${what.slice(1)} (${n} task${n === 1 ? '' : 's'})`, keys, async (set) => {
      const r = await commit(settings, list, edits, adds, set);
      return { ok: true, cells: edits.length, added: r.added, uploaded: r.uploaded, ...r.check };
    });
    return answer(job, opts.background);
  }

  /** Writes on their way, and those that ended in the last minutes (for the page that started them). */
  function jobList() {
    return writes.filter((j) => !j.end || now() - j.end <= JOB_KEEP_MS).map(jobView);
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
    const typed = cleanWorkbook(body.link);
    if (typed && !isShareLink(typed)) throw bad(400, 'The sharing link is a link from Share › Copy link (https://….sharepoint.com/:x:/…), or empty.');
    const r = await turn(async () => {
      if (!isShareLink(workbook)) return readSheet(workbook);
      const l = await resolveLink(workbook);
      return l.ok ? { ...l.read, workbook: l.workbook, link: workbook } : l;
    });
    if (!r.ok) return { ok: false, error: explain(r) };
    // A sharing link typed beside the address must lead to the same file:
    // writes are checked through it.
    let linkOk = null;
    if (typed && !r.link) {
      const d = await turn(() => readSheet(`${typed}?download=1`));
      linkOk = d.ok && d.sheet === r.sheet && JSON.stringify(d.rows) === JSON.stringify(r.rows);
    }
    // Downloaded with the desktop app's sign-in: reads would skip Excel.
    const address = r.workbook || workbook;
    let webTest = null;
    if (download && SHAREPOINT.test(address)) {
      const d = await download(address).catch((err) => ({ ok: false, code: 'net', error: String((err && err.message) || err) }));
      const x = d.ok ? readXlsx(d.buf) : null;
      webTest = d.ok ? { state: x.ok && sameTable(x, r) ? 'same' : 'differs', ms: d.ms ?? null } : { state: d.code === 'signin' ? 'signin' : 'error', error: String(d.error || '').slice(0, 300) };
    }
    const name = typeof body.name === 'string' ? body.name : '';
    const mine = myStagingRows(r.rows, name);
    const names = new Map();
    for (const x of r.rows) { const a = String(x.assignee || '').trim(); if (a) names.set(a, (names.get(a) || 0) + 1); }
    return {
      ok: true,
      // A sharing link was typed: the file's own address, to be saved instead
      // (and the link beside it, to check writes through).
      ...(r.workbook ? { workbook: r.workbook, link: r.link } : {}),
      ...(linkOk !== null ? { linkOk } : {}),
      ...(webTest ? { web: webTest } : {}),
      ms: now() - t0,
      sheet: r.sheet,
      rows: r.rows.length,
      mine: mine.length,
      active: mine.filter((x) => ACTIVE.includes(x.kind)).length,
      names: mine.length ? [] : [...names].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([n]) => n),
    };
  }

  /**
   * Sign in to SharePoint in the desktop app's own window (for the saved
   * workbook's site), then read the sheet downloaded. Takes nothing else.
   */
  async function signIn(settings) {
    if (!on(settings)) throw bad(409, 'No workbook is set up.');
    if (!canWeb(settings) || !deps.signIn) throw bad(409, 'Signing in is only in the desktop app, for a workbook on SharePoint (https://….sharepoint.com/…).');
    const r = await deps.signIn(settings.staging.workbook);
    if (!r.ok) return { ok: false, code: r.code || 'closed', error: r.error || 'Not signed in.' };
    const got = await read(settings, { fresh: true });
    return { ok: true, read: got.ok, source: got.source || null };
  }

  /** Forget the desktop app's SharePoint sign-in. */
  async function signOut(settings) {
    if (!deps.signOut) throw bad(409, 'Signing in is only in the desktop app.');
    await deps.signOut();
    if (on(settings)) web = { id: idOf(settings), state: 'signin', error: null, at: now() };
    return { ok: true };
  }

  return { on, read, maybeRead, startRead, attach, plan, write, addInfo, add, bulkInfo, bulk, jobs: jobList, skip, test, signIn, signOut };
}
