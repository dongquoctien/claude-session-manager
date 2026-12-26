import { spawnPowerShell, PS_TYPE_LOADER, psUseType } from './powershell.js';

/**
 * Which Claude Code terminal the user is in: the window in front when it
 * hosts a running `claude`, else the highest such window in the z-order
 * (Windows). The Sessions list marks that conversation and scrolls to it.
 *
 * Verified on real windows (12 claude processes, one Windows Terminal
 * window each — see CLAUDE.md):
 *  - PID → window is the switch-to-window trick (focus.js):
 *    AttachConsole(pid) + GetConsoleWindow() = a PseudoConsoleWindow whose
 *    root owner is the exact WT window (a classic console: its own window).
 *    27ms for 12 PIDs, so it is done only when the set of PIDs changes or a
 *    terminal window it does not know comes to the front.
 *  - The foreground first: a claude terminal in front is the answer. Else
 *    (the list itself, a browser or an editor in front) the claude window
 *    highest in the z-order: still the terminal the user was in last. That
 *    also answers at start, with no history. The z-order alone was one click
 *    late: the foreground event comes before the window is moved up, so it
 *    is read again 300ms after each foreground change too.
 *  - A WT window's title is its selected tab's title, which is the console
 *    title claude sets (`✳ <name>` idle, `◑ <name>` working; 11 of 11
 *    equal). So when one window hosts several claude tabs, the tab is
 *    the one whose console title matches the window title (glyph left out).
 *    Only the matching PIDs are sent: the agent picks the one prompted last
 *    of what it gets, which with every tab's PID sent was always the same
 *    tab (seen with sessions opened as tabs: switching tabs never moved the
 *    mark). No tab matches (another program's tab is selected) → the claude
 *    tab picked last in that window.
 *  - Triggers: Windows' own events — EVENT_SYSTEM_FOREGROUND, and the
 *    window title changing (a tab switch) — no polling. The glyph flips
 *    now and then while claude works (◐/◑, measured), which only re-runs the
 *    z-order walk (~1ms).
 *
 * One PowerShell process (~65 MB, ~0 CPU while nothing changes), started
 * only while a list follows it (agent/src/front.js), fed the live PIDs on
 * stdin, one line per change. It prints:
 *   `ready` · `mapped <pid,…>` (PIDs it found a window for) ·
 *   `front <hwnd> <pid,…>` (the claude window on top and the PIDs that can
 *   be its selected tab: usually one; several when their titles tie; all of
 *   the window's when it can't tell).
 */

const FRONT_CS = String.raw`
using System; using System.Collections.Generic; using System.IO; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public static class CsmFront {
  public delegate void WinEventProc(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time);
  public delegate bool CtrlProc(uint type);
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr mod, WinEventProc proc, uint pid, uint tid, uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr h);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr h, uint a, uint b);
  [DllImport("user32.dll")] static extern bool PeekMessage(out MSG m, IntPtr h, uint a, uint b, uint remove);
  [DllImport("user32.dll")] static extern bool PostThreadMessage(uint tid, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern UIntPtr SetTimer(IntPtr h, UIntPtr id, uint ms, IntPtr proc);
  [DllImport("user32.dll")] static extern bool KillTimer(IntPtr h, UIntPtr id);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int size);
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll")] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern uint GetConsoleTitle(StringBuilder s, uint n);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(CtrlProc h, bool add);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  const uint EV_FOREGROUND = 3, EV_NAMECHANGE = 0x800C, SKIP_OWN = 2;
  const uint WM_QUIT = 0x12, WM_TIMER = 0x113, WM_REMAP = 0x8001;

  // Delegates handed to Windows: kept here so the GC never collects them.
  static WinEventProc onEvent; static CtrlProc onCtrl; static EnumProc onEnum;
  static StreamWriter output;
  static readonly object gate = new object();
  static uint[] wanted = new uint[0];
  static bool pidsChanged = true;
  static uint loopThread; static Thread thread;
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  // Used on the loop thread only.
  static Dictionary<uint, IntPtr> rootOf = new Dictionary<uint, IntPtr>();
  static Dictionary<uint, string> titleOf = new Dictionary<uint, string>();
  static HashSet<IntPtr> roots = new HashSet<IntPtr>();
  static DateTime mappedAt = DateTime.MinValue, titlesAt = DateTime.MinValue;
  static IntPtr nameHook = IntPtr.Zero; static uint nameHookPid = 0;
  static IntPtr zFound = IntPtr.Zero;
  static UIntPtr recheck = UIntPtr.Zero;
  // Per window hosting several claude tabs: the tab picked last by its title.
  static Dictionary<IntPtr, uint> lastTab = new Dictionary<IntPtr, uint>();
  // The window title a late second look was asked for (once per title).
  static string retried = "";
  static string last = "";

  public static void Start() {
    // Our own writer on the stdout pipe, made before any AttachConsole.
    output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
    output.AutoFlush = true;
    // Ctrl+C pressed in a terminal while we are attached to it must not end us.
    onCtrl = t => true;
    SetConsoleCtrlHandler(onCtrl, true);
    onEnum = EnumCb;
    onEvent = OnEvent;
    thread = new Thread(Loop);
    thread.IsBackground = true;
    thread.Start();
    ready.WaitOne(5000);
    Say("ready");
  }

  public static void SetPids(string line) {
    var list = new List<uint>();
    foreach (var p in (line ?? "").Split(new[] { ' ', ',' }, StringSplitOptions.RemoveEmptyEntries)) {
      uint v; if (uint.TryParse(p, out v) && v > 0 && !list.Contains(v)) list.Add(v);
    }
    list.Sort();
    lock (gate) { wanted = list.ToArray(); pidsChanged = true; }
    PostThreadMessage(loopThread, WM_REMAP, IntPtr.Zero, IntPtr.Zero);
  }

  public static void Stop() {
    PostThreadMessage(loopThread, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
    if (thread != null) thread.Join(2000);
  }

  static void Say(string s) { lock (gate) { try { output.Write(s + "\n"); } catch { } } }

  static void Loop() {
    MSG m;
    PeekMessage(out m, IntPtr.Zero, 0, 0, 0); // makes this thread's message queue
    loopThread = GetCurrentThreadId();
    IntPtr fg = SetWinEventHook(EV_FOREGROUND, EV_FOREGROUND, IntPtr.Zero, onEvent, 0, 0, SKIP_OWN);
    ready.Set();
    Safe();
    while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) {
      if (m.message == WM_REMAP) Safe();
      else if (m.message == WM_TIMER) {
        KillTimer(IntPtr.Zero, new UIntPtr((ulong)m.wParam.ToInt64()));
        recheck = UIntPtr.Zero;
        Safe();
      }
    }
    UnhookWinEvent(fg);
    if (nameHook != IntPtr.Zero) UnhookWinEvent(nameHook);
  }

  static void OnEvent(IntPtr hook, uint ev, IntPtr hwnd, int obj, int child, uint thread, uint time) {
    // Title changes: only a root window's own title (OBJID_WINDOW, CHILDID_SELF).
    if (ev == EV_NAMECHANGE && (obj != 0 || child != 0 || !roots.Contains(hwnd))) return;
    Safe();
    // Windows says "foreground changed" before it has finished moving the
    // window up the z-order: look again a moment later.
    if (ev == EV_FOREGROUND) Later(300);
  }

  static void Safe() { try { Evaluate(); } catch { } }

  static void Evaluate() {
    uint[] want; bool changed;
    lock (gate) { want = wanted; changed = pidsChanged; pidsChanged = false; }
    bool remap = changed;
    if (!remap) foreach (var r in roots) if (!IsWindow(r)) { remap = true; break; }
    if (!remap) {
      // A terminal window we do not know came to the front: a tab dragged into
      // a window of its own, or a claude that has only just started.
      IntPtr fg = GetForegroundWindow();
      if (fg != IntPtr.Zero && !roots.Contains(fg) && IsTerminal(fg) && (DateTime.UtcNow - mappedAt).TotalMilliseconds > 1500) remap = true;
    }
    if (remap) Map(want);
    IntPtr top = FrontRoot();
    if (top == IntPtr.Zero) return;
    var cands = new List<uint>();
    foreach (var kv in rootOf) if (kv.Value == top) cands.Add(kv.Key);
    cands.Sort();
    if (cands.Count > 1) {
      string w = WinTitle(top);
      var pick = ByTitle(w, cands);
      if (pick.Count == 0) {
        // Titles change (claude names the conversation): read them again, at
        // most every 400ms, and once more a moment later when that was too soon
        // (two quick tab switches) — no event may come after this one.
        if ((DateTime.UtcNow - titlesAt).TotalMilliseconds > 400) { ReadTitles(cands); pick = ByTitle(w, cands); }
        else if (retried != w) { retried = w; Later(450); }
      }
      if (pick.Count == 1) lastTab[top] = pick[0];
      // No claude tab has the window's title (a tab of another program is
      // selected): the claude tab of this window picked last, if still there.
      else if (pick.Count == 0) { uint t; if (lastTab.TryGetValue(top, out t) && cands.Contains(t)) pick.Add(t); }
      // Only the tabs that can be the selected one: the agent takes the one
      // prompted last of several (titles tie), so the rest must not be sent.
      if (pick.Count > 0) cands = pick;
    }
    HookTitles(top);
    string line = "front " + top.ToInt64() + " " + string.Join(",", cands);
    if (line != last) { last = line; Say(line); }
  }

  static bool IsTerminal(IntPtr h) {
    var c = Cls(h);
    return c == "CASCADIA_HOSTING_WINDOW_CLASS" || c == "ConsoleWindowClass";
  }

  static void Map(uint[] want) {
    var r2 = new Dictionary<uint, IntPtr>(); var t2 = new Dictionary<uint, string>();
    foreach (var pid in want) {
      IntPtr root; string title;
      if (Probe(pid, out root, out title)) { r2[pid] = root; t2[pid] = title; }
    }
    rootOf = r2; titleOf = t2; roots = new HashSet<IntPtr>(r2.Values);
    mappedAt = titlesAt = DateTime.UtcNow;
    var keep = new Dictionary<IntPtr, uint>();
    foreach (var kv in lastTab) if (r2.ContainsKey(kv.Value) && r2[kv.Value] == kv.Key) keep[kv.Key] = kv.Value;
    lastTab = keep;
    var ids = new List<uint>(r2.Keys); ids.Sort();
    Say("mapped " + string.Join(",", ids));
  }

  // While attached to the process's console nothing is written (Say).
  static bool Probe(uint pid, out IntPtr root, out string title) {
    root = IntPtr.Zero; title = "";
    FreeConsole();
    if (!AttachConsole(pid)) return false;
    try {
      IntPtr con = GetConsoleWindow();
      var sb = new StringBuilder(1024); GetConsoleTitle(sb, 1024); title = sb.ToString();
      if (con == IntPtr.Zero) return false;
      if (Cls(con) == "PseudoConsoleWindow") {
        IntPtr o = GetAncestor(con, 3); // GA_ROOTOWNER: the WT window hosting the tab
        if (o == IntPtr.Zero || o == con) return false;
        root = o;
      } else root = con;
      return true;
    } finally { FreeConsole(); }
  }

  static void ReadTitles(List<uint> pids) {
    foreach (var pid in pids) {
      FreeConsole();
      if (!AttachConsole(pid)) continue;
      try { var sb = new StringBuilder(1024); GetConsoleTitle(sb, 1024); titleOf[pid] = sb.ToString(); }
      finally { FreeConsole(); }
    }
    titlesAt = DateTime.UtcNow;
    retried = "";
  }

  // Evaluate again in ms (one timer: a later call replaces an earlier one).
  static void Later(uint ms) {
    if (recheck != UIntPtr.Zero) KillTimer(IntPtr.Zero, recheck);
    recheck = SetTimer(IntPtr.Zero, UIntPtr.Zero, ms, IntPtr.Zero);
  }

  static string WinTitle(IntPtr h) { var sb = new StringBuilder(1024); GetWindowText(h, sb, 1024); return sb.ToString(); }

  // The PIDs whose console title is the window's title (= its selected tab's).
  static List<uint> ByTitle(string title, List<uint> cands) {
    string w = Norm(title);
    var out1 = new List<uint>();
    if (w.Length == 0) return out1;
    foreach (var p in cands) { string t; if (titleOf.TryGetValue(p, out t) && Norm(t) == w) out1.Add(p); }
    return out1;
  }

  // The status glyph claude puts first (✳ ◑ ◐ …) changes; the name does not.
  static string Norm(string s) {
    if (s == null) return "";
    int i = 0; while (i < s.Length && !char.IsLetterOrDigit(s[i])) i++;
    return s.Substring(i).Trim().ToLowerInvariant();
  }

  // The window in front, when it is a claude terminal; else the claude terminal
  // highest in the z-order (the list, a browser, an editor in front). The
  // z-order alone answered one click late: when the foreground event comes,
  // the window clicked is not on top of it yet (seen on Windows 11 + WT).
  static IntPtr FrontRoot() {
    IntPtr fg = GetForegroundWindow();
    if (fg != IntPtr.Zero) {
      if (roots.Contains(fg) && Usable(fg)) return fg;
      IntPtr r = GetAncestor(fg, 2); // GA_ROOT
      if (r != IntPtr.Zero && roots.Contains(r) && Usable(r)) return r;
    }
    return TopRoot();
  }

  static bool Usable(IntPtr h) { return IsWindowVisible(h) && !IsIconic(h); }

  static IntPtr TopRoot() {
    zFound = IntPtr.Zero;
    if (roots.Count > 0) EnumWindows(onEnum, IntPtr.Zero); // top of the z-order first
    return zFound;
  }

  static bool EnumCb(IntPtr h, IntPtr l) {
    if (!roots.Contains(h)) return true;
    if (!Usable(h) || Cloaked(h)) return true;
    zFound = h;
    return false;
  }

  // On another virtual desktop: "visible" but not on screen.
  static bool Cloaked(IntPtr h) {
    int v = 0;
    try { return DwmGetWindowAttribute(h, 14, out v, 4) == 0 && v != 0; } catch { return false; }
  }

  // A tab switch changes the window's title, not the foreground: follow the
  // titles of the process that hosts the window on top (one WindowsTerminal.exe
  // usually hosts them all).
  static void HookTitles(IntPtr top) {
    uint p; GetWindowThreadProcessId(top, out p);
    if (p == 0 || p == nameHookPid) return;
    if (nameHook != IntPtr.Zero) UnhookWinEvent(nameHook);
    nameHook = SetWinEventHook(EV_NAMECHANGE, EV_NAMECHANGE, IntPtr.Zero, onEvent, p, 0, SKIP_OWN);
    nameHookPid = p;
  }

  static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
}`;

/**
 * The helper's script: load the type, start it, then one line of PIDs per
 * change until stdin closes (the agent stopped following, or died).
 * Hot path rules as in focus.js: .NET calls only, no cmdlet that loads a module.
 * @returns {string}
 */
export function frontScript() {
  return String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
${PS_TYPE_LOADER}
${psUseType('CsmFront', FRONT_CS)}
[CsmFront]::Start()
while ($true) {
  $l = [Console]::In.ReadLine()
  if ($null -eq $l) { break }
  [CsmFront]::SetPids($l)
}
[CsmFront]::Stop()
`;
}

/**
 * One line the helper printed.
 * @param {string} line
 * @returns {{ kind: 'ready' } | { kind: 'mapped', pids: number[] } | { kind: 'front', hwnd: number, pids: number[] } | null}
 */
export function parseFrontLine(line) {
  const s = String(line || '').trim();
  if (s === 'ready') return { kind: 'ready' };
  const pids = (t) => (t || '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0);
  let m = /^mapped(?: ([\d,]*))?$/.exec(s);
  if (m) return { kind: 'mapped', pids: pids(m[1]) };
  m = /^front (\d+) ([\d,]+)$/.exec(s);
  if (m) {
    const list = pids(m[2]);
    return list.length ? { kind: 'front', hwnd: Number(m[1]), pids: list } : null;
  }
  return null;
}

/** Only Windows has the helper; elsewhere the list follows the last prompt only. */
export const frontSupported = () => process.platform === 'win32';

/**
 * Run the helper and keep it running: restarted 3s after it ends by itself,
 * given up after 5 such ends in 10 minutes (the list then follows prompts
 * only). Nothing to set up and nothing left behind: closing its stdin ends it.
 *
 * @param {Object} opts
 * @param {(f: { hwnd: number, pids: number[] }) => void} opts.onFront
 * @param {(pids: number[]) => void} [opts.onMapped]
 * @param {(script: string) => any} [opts.spawn]  testing
 * @param {number} [opts.restartMs]
 * @returns {{ setPids: (pids: number[]) => void, stop: () => void, readonly running: boolean, readonly gaveUp: boolean }}
 */
export function createFrontWatcher(opts) {
  const spawn = opts.spawn || spawnPowerShell;
  const restartMs = opts.restartMs ?? 3000;
  /** @type {any} */ let child = null;
  let stopped = false;
  let gaveUp = false;
  /** @type {string|null} */ let pidLine = null;
  /** @type {number[]} */ let ends = [];
  /** @type {NodeJS.Timeout|null} */ let timer = null;

  function start() {
    timer = null;
    let c;
    try { c = spawn(frontScript()); } catch { ended(); return; }
    child = c;
    let buf = '';
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const msg = parseFrontLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (!msg || stopped) continue;
        if (msg.kind === 'front') opts.onFront({ hwnd: msg.hwnd, pids: msg.pids });
        else if (msg.kind === 'mapped' && opts.onMapped) opts.onMapped(msg.pids);
      }
    });
    c.on('error', () => {});
    c.on('exit', () => { if (child === c) { child = null; ended(); } });
    if (pidLine !== null) c.stdin.write(pidLine + '\n');
  }

  function ended() {
    if (stopped) return;
    const now = Date.now();
    ends = ends.filter((t) => now - t < 10 * 60_000);
    ends.push(now);
    if (ends.length >= 5) { gaveUp = true; return; }
    timer = setTimeout(start, restartMs);
    if (timer.unref) timer.unref();
  }

  start();
  return {
    setPids(pids) {
      const line = [...new Set((pids || []).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b).join(' ');
      if (line === pidLine) return;
      pidLine = line;
      if (child) { try { child.stdin.write(line + '\n'); } catch { /* exiting: restarted with the line */ } }
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      const c = child;
      child = null;
      if (!c) return;
      try { c.stdin.end(); } catch { /* gone */ }
      const kill = setTimeout(() => { try { c.kill(); } catch { /* gone */ } }, 2000);
      if (kill.unref) kill.unref();
      c.once('exit', () => clearTimeout(kill));
    },
    get running() { return !!child; },
    get gaveUp() { return gaveUp; },
  };
}
