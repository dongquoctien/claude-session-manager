import { runPowerShell, psUseType, PS_TYPE_LOADER } from './powershell.js';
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
 *    (the COM binder is cached): InvokeMember instead.
 *
 * The script is constant: what to open and write travels as base64 JSON, so
 * no text of the sheet or the settings can become code.
 */

const PID_TYPE = String.raw`
using System;
using System.Runtime.InteropServices;
public static class CsmXl {
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int pid);
  public static int Pid(int hwnd) { int p; GetWindowThreadProcessId((IntPtr)hwnd, out p); return p; }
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
$xl = $null; $wb = $null; $code = 'excel'
try {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try { $xl = New-Object -ComObject Excel.Application } catch { throw 'Excel did not start. It has to be installed on this computer.' }
  [Console]::Out.WriteLine('XL ' + [CsmXl]::Pid($xl.Hwnd)); [Console]::Out.Flush()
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
  try { if ($wb) { $wb.Close($false) } } catch { $closed = $false }
  try {
    if ($xl) {
      # A file the user opened from Explorer meanwhile can land in this
      # instance: show it instead of closing it under them.
      if ($closed -and $xl.Workbooks.Count -gt 0) { $xl.ScreenUpdating = $true; $xl.EnableEvents = $true; $xl.DisplayAlerts = $true; $xl.Visible = $true; $xl.UserControl = $true }
      else { $xl.Quit() }
    }
  } catch { }
  [Console]::Out.WriteLine('END'); [Console]::Out.Flush()
}
`;

/** Field order of a row in the answer. */
const FIELD_LIST = Object.entries(SHEET_FIELDS).map(([name, titles]) => ({ name, titles }));

/**
 * @param {Object} req  what to open / write (data only)
 * @returns {string} the whole script
 */
export function excelScript(req) {
  const data = Buffer.from(JSON.stringify({ fields: FIELD_LIST, required: SHEET_REQUIRED, edits: [], adds: [], write: false, ...req }), 'utf8').toString('base64');
  return [
    PS_TYPE_LOADER,
    psUseType('CsmXl', PID_TYPE),
    `$Req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json`,
    COMMON,
    req.write ? WRITE_TAIL : READ_TAIL,
    END,
  ].join('\n');
}

/** The helper's answer: "XL <pid>" when Excel started, then "R <base64 JSON>". */
export function parseExcelOutput(stdout) {
  const pid = /^XL (\d+)\s*$/m.exec(stdout || '');
  const m = /^R ([A-Za-z0-9+/=]+)\s*$/m.exec(stdout || '');
  let result = null;
  if (m) { try { result = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')); } catch { /* cut off */ } }
  return { pid: pid ? Number(pid[1]) : null, result };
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
 * Read the table. Never throws.
 * @param {string} workbook  validated address or path (settings.cleanWorkbook)
 * @param {{ run?: typeof runPowerShell, platform?: string, timeoutMs?: number, kill?: (pid: number) => void }} [deps]
 * @returns {Promise<{ ok: true, sheet: string, last: number, rows: SheetRow[], ms: number }
 *   | { ok: false, code: string, error: string, lacks?: string[], sheet?: string }>}
 */
export async function readSheet(workbook, deps = {}) {
  if ((deps.platform || process.platform) !== 'win32') return NOT_HERE;
  const timeoutMs = deps.timeoutMs || 60_000;
  const r = await (deps.run || runPowerShell)(excelScript({ workbook }), { timeoutMs, endLine: 'END' });
  const { pid, result } = parseExcelOutput(r.stdout);
  if (!result) {
    // Only a reader is ever ended: it has nothing to lose (a writer may be saving).
    if (pid) { try { (deps.kill || process.kill)(pid); } catch { /* gone */ } }
    return { ok: false, code: 'timeout', error: `Excel did not answer${r.error ? ` (${r.error})` : ''}.` };
  }
  if (!result.ok) return result;
  const rows = (Array.isArray(result.rows) ? result.rows : []).map((a) => {
    const o = { row: a[0] };
    FIELD_LIST.forEach((f, i) => { o[f.name] = a[i + 1] ?? ''; });
    return o;
  });
  return { ok: true, sheet: result.sheet, last: result.last, rows, ms: result.ms };
}

/**
 * Write cells and / or add rows at the bottom, then save. All or nothing.
 * @param {string} workbook
 * @param {{ edits?: { id: string, match: Record<string, string>, field: string, from: string|number, to: string|number }[],
 *   adds?: Record<string, string|number>[] }} ops
 * @param {{ run?: typeof runPowerShell, platform?: string, timeoutMs?: number }} [deps]
 * @returns {Promise<{ ok: true, cells: number, added: { repo: string, row: number }[], ms: number }
 *   | { ok: false, code: string, error: string }>}
 */
export async function writeSheet(workbook, ops, deps = {}) {
  // What a sharing link opens is never the shared file itself.
  if (/^https:\/\/[^/]+\/:x:\//i.test(workbook) || /[?&]download=/i.test(workbook)) return { ok: false, code: 'link', error: 'a sharing link cannot be written to' };
  if ((deps.platform || process.platform) !== 'win32') return NOT_HERE;
  const r = await (deps.run || runPowerShell)(excelScript({ workbook, write: true, edits: ops.edits || [], adds: ops.adds || [] }), { timeoutMs: deps.timeoutMs || 120_000, endLine: 'END' });
  const { result } = parseExcelOutput(r.stdout);
  if (!result) return { ok: false, code: 'timeout', error: 'Excel did not finish. Open the workbook to see whether it was written.' };
  if (result.ok && !Array.isArray(result.added)) result.added = result.added ? [result.added] : [];
  return result;
}
