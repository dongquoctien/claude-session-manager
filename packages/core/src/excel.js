import fs from 'node:fs';
import path from 'node:path';
import { runPowerShell, psUseType, PS_TYPE_LOADER } from './powershell.js';
import { configDir } from './paths.js';
import { SHEET_FIELDS, SHEET_REQUIRED } from './stagingSheet.js';

/**
 * Read and write a table of a shared Excel workbook (OneDrive / SharePoint)
 * through a hidden Excel of its own: it is already signed in as the user, so
 * csm needs no app registration and no password. Windows with Excel only.
 *
 * Verified on a real shared workbook (~350 rows):
 *  - a read takes 2–3s, a write + save ~2.5s; the process uses ~260 MB and
 *    can linger up to a minute after Quit (not waited for);
 *  - PowerShell itself does not always exit once Excel has quit (2 of 12
 *    reads hung until they were killed, the answer long there): the script
 *    ends with an END line, and csm goes on when it sees it;
 *  - Workbooks.Open takes the file's own address (spaces as %20). A sharing
 *    link opens the sign-in page instead: workbookLink.js. The first open of
 *    a cold instance can fail: tried 3 times;
 *  - New-Object always starts a new process, so the user's own Excel window
 *    is never touched;
 *  - setting Value2 from PowerShell breaks when a number follows a string
 *    (the COM binder is cached): InvokeMember instead;
 *  - hidden as it is, Excel can put a dialog on the screen while the
 *    workbook closes ("Performing cleanup", changes it could not upload) and
 *    wait on it for good: watched and closed (see PID_TYPE), and said in the
 *    answer (`close`, `uploaded`);
 *  - readers left running are ended by the next read (csm-excel.json).
 *
 * The script is constant: what to open and write travels as base64 JSON, so
 * no text of the sheet or the settings can become code.
 */

/*
 * Windows of our Excel. Hidden as it is, Office still puts some dialogs on
 * the screen. Seen on a shared workbook with changes Excel could not upload
 * (its own, or left by another Excel on this computer): Close shows
 * "Performing cleanup — Excel is uploading your most recent changes" with
 * one button, Cancel, and waits on it for good. csm had its answer, ended
 * the PowerShell at the time-out, and left the Excel and its dialog on the
 * user's screen; every read after that left one more (the Office cache keeps
 * the changes, so each open tries again). WM_CLOSE = Cancel: tried on that
 * dialog, gone in < 300ms; Office keeps the changes for the next open.
 */
const PID_TYPE = String.raw`
using System;
using System.Text;
using System.Threading;
using System.Runtime.InteropServices;
public static class CsmXl {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static int Pid(int hwnd) { int p; GetWindowThreadProcessId((IntPtr)hwnd, out p); return p; }
  static string ClassOf(IntPtr h) { var c = new StringBuilder(256); GetClassName(h, c, 256); return c.ToString(); }
  static string TitleOf(IntPtr h) { var t = new StringBuilder(256); GetWindowText(h, t, 256); return t.ToString(); }
  /** A visible window of the process: its main window (XLMAIN) when main, else anything else (a dialog). */
  static IntPtr Find(int pid, bool main) {
    IntPtr hit = IntPtr.Zero;
    EnumProc cb = (h, l) => {
      int p; GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h) && (ClassOf(h) == "XLMAIN") == main) { hit = h; return false; }
      return true;
    };
    EnumWindows(cb, IntPtr.Zero);
    GC.KeepAlive(cb);
    return hit;
  }
  /** Its main window is on screen: the user works in it now (a file opened from Explorer can land in it). */
  public static bool Shown(int pid) { return Find(pid, true) != IntPtr.Zero; }
  /** Close the dialog it shows, if any (WM_CLOSE = its Cancel / X). */
  public static void Dismiss(int pid) { IntPtr d = Find(pid, false); if (d != IntPtr.Zero) PostMessage(d, 0x0010, IntPtr.Zero, IntPtr.Zero); }

  static Thread watcher;
  static volatile bool stop;
  /** What the watch saw: the first dialog's title, whether one went away by itself, whether csm closed one. */
  public static volatile string Seen = "";
  public static volatile bool Cleared;
  public static volatile bool Dismissed;
  public static volatile int UpMs;
  /** While the workbook closes: note a dialog, close it once it has been up for after ms. */
  public static void Watch(int pid, int after) {
    stop = false; Seen = ""; Cleared = false; Dismissed = false; UpMs = 0;
    watcher = new Thread(() => {
      var sw = System.Diagnostics.Stopwatch.StartNew();
      IntPtr cur = IntPtr.Zero; long since = 0, posted = -1;
      while (!stop) {
        IntPtr d = Find(pid, false);
        long t = sw.ElapsedMilliseconds;
        if (d != IntPtr.Zero) {
          if (d != cur) { cur = d; since = t; posted = -1; if (Seen.Length == 0) { string s = TitleOf(d); Seen = s.Length > 0 ? s : ClassOf(d); } }
          if (t - since > UpMs) UpMs = (int)(t - since);
          if (t - since >= after && (posted < 0 || t - posted >= 2000)) { PostMessage(d, 0x0010, IntPtr.Zero, IntPtr.Zero); Dismissed = true; posted = t; }
        } else if (cur != IntPtr.Zero) {
          if (posted < 0) Cleared = true;
          cur = IntPtr.Zero;
        }
        Thread.Sleep(200);
      }
    });
    watcher.IsBackground = true;
    watcher.Start();
  }
  public static void Unwatch() { stop = true; if (watcher != null) watcher.Join(1000); watcher = null; }
}
`;

const COMMON = String.raw`
$ErrorActionPreference = 'Stop'
function Send-Result($o) {
  $j = $o | ConvertTo-Json -Depth 6 -Compress
  [Console]::Out.WriteLine('R ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($j)))
}
function Get-Text($v) {
  if ($null -eq $v -or $v -is [int]) { return '' }   # an error cell (#REF!) comes as Int32; numbers are doubles
  if ($v -is [double]) { return $v.ToString([Globalization.CultureInfo]::InvariantCulture) }
  return ([string]$v).Trim()
}
function Get-ColName([int]$n) {
  $s = ''
  while ($n -gt 0) { $m = ($n - 1) % 26; $s = [string][char](65 + $m) + $s; $n = [int][Math]::Floor(($n - $m) / 26) }
  return $s
}
function Set-Prop($obj, [string]$name, $val) {
  [void][System.__ComObject].InvokeMember($name, [Reflection.BindingFlags]::SetProperty, $null, $obj, @($val))
}
function Open-Book([bool]$ro) {
  for ($i = 1; ; $i++) {
    try { $b = $xl.Workbooks.Open($Req.workbook, 0, $ro); if ($b) { return $b }; throw 'Excel returned no workbook' }
    catch { if ($i -ge 3) { throw }; [Threading.Thread]::Sleep(1500) }
  }
}
# The visible sheet whose header row (one of the first 5) has every required
# column title. Not found: the closest one, with what it lacks.
function Find-Sheet($book) {
  $best = $null
  foreach ($ws in $book.Worksheets) {
    if ($ws.Visible -ne -1) { continue }
    $ur = $ws.UsedRange
    $lastRow = $ur.Row + $ur.Rows.Count - 1
    $lastCol = [Math]::Min(60, $ur.Column + $ur.Columns.Count - 1)
    if ($lastCol -lt 2) { continue }
    $top = $ws.Range('A1:' + (Get-ColName $lastCol) + '5').Value2
    for ($r = 1; $r -le 5; $r++) {
      $titles = @{}
      for ($c = 1; $c -le $lastCol; $c++) {
        $t = ((Get-Text $top[$r, $c]) -replace '\s+', ' ').ToLowerInvariant()
        if ($t -and -not $titles.ContainsKey($t)) { $titles[$t] = $c }
      }
      if (-not $titles.Count) { continue }
      $cols = @{}
      foreach ($f in $Req.fields) {
        foreach ($a in $f.titles) { if ($titles.ContainsKey($a)) { $cols[$f.name] = $titles[$a]; break } }
      }
      $lacks = @($Req.required | Where-Object { -not $cols.ContainsKey($_) })
      if ($null -eq $best -or $lacks.Count -lt $best.lacks.Count) {
        $best = @{ ws = $ws; name = [string]$ws.Name; head = $r; cols = $cols; last = $lastRow; lastCol = $lastCol; lacks = $lacks }
      }
      if (-not $lacks.Count) { return $best }
    }
  }
  return $best
}
function Read-Rows($s) {
  $out = New-Object System.Collections.Generic.List[object]
  $n = $s.last - $s.head
  if ($n -gt 0) {
    $v = $s.ws.Range('A' + ($s.head + 1) + ':' + (Get-ColName $s.lastCol) + $s.last).Value2
    for ($i = 1; $i -le $n; $i++) {
      $o = @{ row = $s.head + $i }
      $any = $false
      foreach ($f in $Req.fields) {
        $x = ''
        if ($s.cols.ContainsKey($f.name)) { $x = $v[$i, $s.cols[$f.name]] }
        if ($x -isnot [double]) { $x = Get-Text $x }
        $o[$f.name] = $x
        if ($f.name -ne 'no' -and $x -isnot [double] -and $x -ne '') { $any = $true }
      }
      if ($any) { [void]$out.Add($o) }
    }
  }
  return ,$out
}
function Send-Line([string]$tag, $o) {
  $j = $o | ConvertTo-Json -Depth 3 -Compress
  [Console]::Out.WriteLine($tag + ' ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($j))); [Console]::Out.Flush()
}
# Readers of ours that did not end (their PowerShell was ended, the app
# quit): ended now, unless their window is on screen (the user's now). A PID
# counts only with the same start time: PIDs are reused.
foreach ($o in @($Req.sweep)) {
  if ($null -eq $o) { continue }
  $state = 'gone'
  try {
    $p = [Diagnostics.Process]::GetProcessById([int]$o.pid)
    if ($p.ProcessName -eq 'EXCEL' -and $p.StartTime.ToFileTimeUtc().ToString() -eq [string]$o.start) {
      if ([CsmXl]::Shown($p.Id)) { $state = 'shown' }
      else {
        [CsmXl]::Dismiss($p.Id)
        if (-not $p.WaitForExit(1500)) { $p.Kill() }
        $state = 'ended'
      }
    }
  } catch { }
  [Console]::Out.WriteLine('K ' + [int]$o.pid + ' ' + $state)
}
$xl = $null; $wb = $null; $code = 'excel'; $xlPid = 0
try {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try { $xl = New-Object -ComObject Excel.Application } catch { throw 'Excel did not start. It has to be installed on this computer.' }
  $xlPid = [CsmXl]::Pid($xl.Hwnd)
  $xlStart = ''
  try { $xlStart = [Diagnostics.Process]::GetProcessById($xlPid).StartTime.ToFileTimeUtc().ToString() } catch { }
  [Console]::Out.WriteLine('XL ' + $xlPid + ' ' + $xlStart); [Console]::Out.Flush()
  $xl.Visible = $false
  $xl.DisplayAlerts = $false
  $xl.AutomationSecurity = 3        # macros off
  $xl.ScreenUpdating = $false
  $xl.EnableEvents = $false
  $code = 'open'
  $wb = Open-Book (-not $Req.write)
  if ($Req.write) {
    try { $wb.AutoSaveOn = $false } catch { }   # nothing is kept before every check passed
    if ($wb.ReadOnly) { $code = 'readonly'; throw 'Excel could only open the workbook read-only.' }
  }
  # A sharing link, or an address this account can't open: Excel shows the
  # site's web page as a sheet (44 = xlHtml, 45 = web archive).
  if ($wb.FileFormat -eq 44 -or $wb.FileFormat -eq 45) { $code = 'link'; throw 'a web page came back instead of the workbook' }
  $code = 'sheet'
  $s = Find-Sheet $wb
  if ($null -eq $s) { throw 'The workbook has no visible sheet with a header row.' }
  if ($s.lacks.Count) {
    Send-Result @{ ok = $false; code = 'sheet'; sheet = $s.name; lacks = @($s.lacks); error = 'no sheet has every column' }
    return
  }
  $rows = Read-Rows $s
  $last = $s.head
  foreach ($o in $rows) { if ($o.row -gt $last) { $last = $o.row } }
`;

const READ_TAIL = String.raw`
  $list = New-Object System.Collections.Generic.List[object]
  foreach ($o in $rows) {
    $a = New-Object System.Collections.Generic.List[object]
    [void]$a.Add($o.row)
    foreach ($f in $Req.fields) { [void]$a.Add($o[$f.name]) }
    [void]$list.Add($a)
  }
  Send-Result @{ ok = $true; sheet = $s.name; head = $s.head; last = $last; rows = $list; ms = [int]$sw.ElapsedMilliseconds }
`;

/*
 * Every check first, then every cell, then one Save: an edit whose cell is
 * not what was shown, or a new row that is already there, writes nothing.
 * Rows are found by what they hold (ticket, repo, branch, assignee, status),
 * never by the number they had: people add and delete rows all day.
 */
const WRITE_TAIL = String.raw`
  $ws = $s.ws
  $sets = New-Object System.Collections.Generic.List[object]
  foreach ($e in $Req.edits) {
    $hit = @($rows | Where-Object {
      $row = $_
      $same = $true
      foreach ($k in 'ticket', 'repo', 'branch', 'assignee', 'status') { if ((Get-Text $row[$k]) -ne [string]$e.match.$k) { $same = $false } }
      $same
    })
    if ($hit.Count -ne 1) { $code = $(if ($hit.Count) { 'twice' } else { 'changed' }); throw ([string]$e.id) }
    if (-not $s.cols.ContainsKey($e.field)) { $code = 'sheet'; throw ('The sheet has no column for ' + $e.field) }
    $from = $e.from; if ($from -isnot [string]) { $from = [double]$from }
    if ((Get-Text $hit[0][$e.field]) -cne (Get-Text $from)) { $code = 'changed'; throw ([string]$e.id) }
    [void]$sets.Add(@{ row = $hit[0].row; col = $s.cols[$e.field]; val = $e.to; id = [string]$e.id })
  }
  $next = $last
  $added = New-Object System.Collections.Generic.List[object]
  foreach ($n in $Req.adds) {
    $dup = @($rows | Where-Object { (Get-Text $_.ticket) -like ('*' + $n.ticket + '*') -and (Get-Text $_.repo) -eq $n.repo -and (Get-Text $_.branch) -eq $n.branch })
    if ($dup.Count) { $code = 'exists'; throw ([string]$n.repo) }
    $next++
    foreach ($f in $Req.fields) {
      if ($f.name -eq 'no' -or -not $s.cols.ContainsKey($f.name)) { continue }
      $val = $n.($f.name)
      if ($null -eq $val -or $val -eq '') { continue }
      [void]$sets.Add(@{ row = $next; col = $s.cols[$f.name]; val = $val; id = [string]$n.repo; isNew = $true })
    }
    [void]$added.Add(@{ repo = [string]$n.repo; row = $next })
  }
  $code = 'write'
  foreach ($x in $sets) {
    $cell = $ws.Cells.Item($x.row, $x.col)
    $val = $x.val; if ($val -isnot [string]) { $val = [double]$val }
    if ($x.isNew -and $val -is [double] -and $cell.NumberFormat -eq 'General' -and $x.row -gt $s.head + 1) {
      Set-Prop $cell 'NumberFormat' ([string]$ws.Cells.Item($x.row - 1, $x.col).NumberFormat)
    }
    Set-Prop $cell 'Value2' $val
  }
  if ($s.cols.ContainsKey('no')) {
    # The running number: the formula of the row above, or its number + 1.
    foreach ($a in $added) {
      $cell = $ws.Cells.Item($a.row, $s.cols['no'])
      if ([string]$cell.Formula -ne '' -or $a.row -le $s.head + 1) { continue }
      $prev = $ws.Cells.Item($a.row - 1, $s.cols['no'])
      if ($prev.HasFormula) { Set-Prop $cell 'FormulaR1C1' ([string]$prev.FormulaR1C1) }
      elseif ($prev.Value2 -is [double]) { Set-Prop $cell 'Value2' ($prev.Value2 + 1) }
    }
  }
  foreach ($x in $sets) {
    $val = $x.val; if ($val -isnot [string]) { $val = [double]$val }
    if ((Get-Text $ws.Cells.Item($x.row, $x.col).Value2) -cne (Get-Text $val)) { throw 'A cell did not take its new value.' }
  }
  $code = 'save'
  $wb.Save()
  Send-Result @{ ok = $true; sheet = $s.name; cells = $sets.Count; added = $added; ms = [int]$sw.ElapsedMilliseconds }
`;

const END = String.raw`
} catch {
  Send-Result @{ ok = $false; code = $code; error = [string]$_.Exception.Message }
} finally {
  $closed = $true
  # Close and Quit wait for Excel to upload what it holds for the workbook,
  # behind a dialog it shows on screen: watched, closed after waitMs.
  if ($xlPid) { [CsmXl]::Watch($xlPid, [int]$Req.waitMs) }
  try { if ($wb) { $wb.Close($false) } } catch { $closed = $false }
  try {
    if ($xl) {
      # A file the user opened from Explorer meanwhile can land in this
      # instance: show it instead of closing it under them.
      if ($closed -and $xl.Workbooks.Count -gt 0) { $xl.ScreenUpdating = $true; $xl.EnableEvents = $true; $xl.DisplayAlerts = $true; $xl.Visible = $true; $xl.UserControl = $true }
      else { $xl.Quit() }
    }
  } catch { }
  if ($xlPid) {
    [CsmXl]::Unwatch()
    Send-Line 'C' @{ closed = $closed; dialog = [string][CsmXl]::Seen; up = [int][CsmXl]::UpMs; cleared = [bool][CsmXl]::Cleared; dismissed = [bool][CsmXl]::Dismissed }
  }
  [Console]::Out.WriteLine('END'); [Console]::Out.Flush()
}
`;

/** Field order of a row in the answer. */
const FIELD_LIST = Object.entries(SHEET_FIELDS).map(([name, titles]) => ({ name, titles }));

/**
 * How long a dialog Excel shows while it closes may stay before csm closes
 * it (= its Cancel: Office keeps the changes and uploads them at the next
 * open). A reader gives an upload left from before a few seconds to finish;
 * a writer gives its own save the time to reach the shared file.
 */
export const READ_WAIT_MS = 8000;
export const WRITE_WAIT_MS = 60_000;

/**
 * @param {Object} req  what to open / write (data only)
 * @returns {string} the whole script
 */
export function excelScript(req) {
  const data = Buffer.from(JSON.stringify({
    fields: FIELD_LIST, required: SHEET_REQUIRED, edits: [], adds: [], write: false, sweep: [],
    waitMs: req.write ? WRITE_WAIT_MS : READ_WAIT_MS,
    ...req,
  }), 'utf8').toString('base64');
  return [
    PS_TYPE_LOADER,
    psUseType('CsmXl', PID_TYPE),
    `$Req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json`,
    COMMON,
    req.write ? WRITE_TAIL : READ_TAIL,
    END,
  ].join('\n');
}

const b64json = (b) => { try { return JSON.parse(Buffer.from(b, 'base64').toString('utf8')); } catch { return null; /* cut off */ } };

/**
 * The helper's answer, line by line:
 *  - "K <pid> ended|gone|shown": a reader of ours left from before;
 *  - "XL <pid> <start>": Excel started (start = its creation time as a
 *    Windows FILETIME, a string: it is larger than 2^53);
 *  - "R <base64 JSON>": the result;
 *  - "C <base64 JSON>": how the workbook closed ({ closed, dialog, up,
 *    cleared, dismissed }): a dialog Excel showed meanwhile, whether it went
 *    away by itself or csm closed it;
 *  - "END".
 */
export function parseExcelOutput(stdout) {
  const s = stdout || '';
  const xl = /^XL (\d+)(?: (\d+))?\s*$/m.exec(s);
  const r = /^R ([A-Za-z0-9+/=]+)\s*$/m.exec(s);
  const c = /^C ([A-Za-z0-9+/=]+)\s*$/m.exec(s);
  return {
    pid: xl ? Number(xl[1]) : null,
    start: xl && xl[2] ? xl[2] : null,
    result: r ? b64json(r[1]) : null,
    close: c ? b64json(c[1]) : null,
    swept: [...s.matchAll(/^K (\d+) (\w+)\s*$/gm)].map((m) => ({ pid: Number(m[1]), state: m[2] })),
    ended: /^END\r?$/m.test(s),
  };
}

const NOT_HERE = { ok: false, code: 'platform', error: 'Reading the staging sheet needs Windows with Excel.' };

/**
 * @typedef {Object} SheetRow  a row of the sheet, cells as they are (dates are serial numbers)
 * @property {number} row
 * @property {string|number} ticket @property {string|number} repo @property {string|number} branch
 * @property {string|number} assignee @property {string|number} tester @property {string|number} due
 * @property {string|number} priority @property {string|number} status @property {string|number} note
 */

/**
 * Readers csm started, kept in `csm-excel.json` until they are seen gone:
 * one still running a while after its run ended is stuck (its PowerShell was
 * ended at the time-out, the app quit) and the next read ends it. Writers are
 * never listed: one may still be saving.
 */
const OURS_FILE = 'csm-excel.json';
/** A reader of ours still running after this long is stuck: a read takes seconds. */
export const STUCK_MS = 3 * 60_000;
const MAX_OURS = 20;

/** @typedef {{ pid: number, start: string, at: number }} OurExcel */

/** @param {string} file @returns {{ load: () => OurExcel[], save: (list: OurExcel[]) => void }} */
export function oursFile(file) {
  const valid = (o) => o && Number.isInteger(o.pid) && o.pid > 0 && typeof o.start === 'string' && /^\d{1,25}$/.test(o.start) && Number.isFinite(o.at);
  return {
    load() {
      try { const a = JSON.parse(fs.readFileSync(file, 'utf8')); return Array.isArray(a) ? a.filter(valid) : []; } catch { return []; }
    },
    save(list) {
      const tmp = `${file}.${process.pid}.tmp`;
      try { fs.writeFileSync(tmp, JSON.stringify(list), 'utf8'); fs.renameSync(tmp, file); } catch { /* the next read tries again */ }
    },
  };
}

/** A faked run starts no Excel: nothing to keep track of. */
const oursOf = (deps) => (deps.ours !== undefined ? deps.ours : deps.run ? null : oursFile(path.join(configDir(), OURS_FILE)));

/**
 * Read the table. Never throws.
 * @param {string} workbook  validated address or path (settings.cleanWorkbook)
 * @param {{ run?: typeof runPowerShell, platform?: string, timeoutMs?: number, kill?: (pid: number) => void,
 *   ours?: ReturnType<typeof oursFile>|null, now?: () => number }} [deps]
 * @returns {Promise<{ ok: true, sheet: string, last: number, rows: SheetRow[], ms: number, close: CloseInfo|null }
 *   | { ok: false, code: string, error: string, lacks?: string[], sheet?: string }>}
 */
export async function readSheet(workbook, deps = {}) {
  if ((deps.platform || process.platform) !== 'win32') return NOT_HERE;
  const timeoutMs = deps.timeoutMs || 60_000;
  const now = deps.now || Date.now;
  const ours = oursOf(deps);
  const kept = ours ? ours.load() : [];
  const sweep = kept.filter((o) => now() - o.at > STUCK_MS).slice(0, 5).map(({ pid, start }) => ({ pid, start }));
  const r = await (deps.run || runPowerShell)(excelScript({ workbook, sweep }), { timeoutMs, endLine: 'END' });
  const out = parseExcelOutput(r.stdout);
  if (ours) {
    const done = new Set(out.swept.map((x) => x.pid));
    const next = kept.filter((o) => !done.has(o.pid));
    if (out.pid && out.start) next.push({ pid: out.pid, start: out.start, at: now() });
    ours.save(next.slice(-MAX_OURS));
  }
  // A reader that did not get to the end is ended: it opened the workbook
  // read-only, it has nothing to lose (a writer may be saving: never).
  // (A faked run's PID is made up: never ended for real.)
  if (out.pid && !out.ended) { try { (deps.kill || (deps.run ? () => {} : process.kill))(out.pid); } catch { /* gone */ } }
  const { result } = out;
  if (!result) return { ok: false, code: 'timeout', error: `Excel did not answer${r.error ? ` (${r.error})` : ''}.` };
  if (!result.ok) return result;
  const rows = (Array.isArray(result.rows) ? result.rows : []).map((a) => {
    const o = { row: a[0] };
    FIELD_LIST.forEach((f, i) => { o[f.name] = a[i + 1] ?? ''; });
    return o;
  });
  return { ok: true, sheet: result.sheet, last: result.last, rows, ms: result.ms, close: closeInfo(out.close) };
}

/**
 * @typedef {Object} CloseInfo  a dialog Excel showed while the workbook closed
 * @property {string} dialog     its title
 * @property {boolean} dismissed csm closed it (Cancel): what Excel was uploading is not on the shared file yet
 * @property {boolean} cleared   it went away by itself: the upload finished
 */
/** @returns {CloseInfo|null} null: no dialog (or not known) */
function closeInfo(c) {
  if (!c || !c.dialog) return null;
  return { dialog: String(c.dialog).slice(0, 120), dismissed: !!c.dismissed, cleared: !!c.cleared && !c.dismissed };
}

/**
 * Write cells and / or add rows at the bottom, then save. All or nothing.
 * `uploaded`: the workbook closed with nothing left to upload (true), csm
 * had to close Excel's upload dialog — saved on this computer, not on the
 * shared file yet (false) — or it is not known (null: it did not finish).
 * @param {string} workbook
 * @param {{ edits?: { id: string, match: Record<string, string>, field: string, from: string|number, to: string|number }[],
 *   adds?: Record<string, string|number>[] }} ops
 * @param {{ run?: typeof runPowerShell, platform?: string, timeoutMs?: number }} [deps]
 * @returns {Promise<{ ok: true, cells: number, added: { repo: string, row: number }[], ms: number, uploaded: boolean|null }
 *   | { ok: false, code: string, error: string }>}
 */
export async function writeSheet(workbook, ops, deps = {}) {
  // What a sharing link opens is never the shared file itself.
  if (/^https:\/\/[^/]+\/:x:\//i.test(workbook) || /[?&]download=/i.test(workbook)) return { ok: false, code: 'link', error: 'a sharing link cannot be written to' };
  if ((deps.platform || process.platform) !== 'win32') return NOT_HERE;
  const r = await (deps.run || runPowerShell)(excelScript({ workbook, write: true, edits: ops.edits || [], adds: ops.adds || [] }), { timeoutMs: deps.timeoutMs || 150_000, endLine: 'END' });
  const out = parseExcelOutput(r.stdout);
  const { result } = out;
  if (!result) return { ok: false, code: 'timeout', error: 'Excel did not finish. Open the workbook to see whether it was written.' };
  if (result.ok) {
    if (!Array.isArray(result.added)) result.added = result.added ? [result.added] : [];
    const c = out.close;
    result.uploaded = !c || !out.ended ? null : c.dismissed ? false : c.closed ? true : null;
  }
  return result;
}
