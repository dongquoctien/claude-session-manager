import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { parseFrontLine, frontScript, createFrontWatcher } from '../src/frontWindow.js';
import { spawnPowerShell } from '../src/powershell.js';

const win = process.platform === 'win32';

test('parseFrontLine: ready, mapped, front — anything else is ignored', () => {
  assert.deepEqual(parseFrontLine('ready\r'), { kind: 'ready' });
  assert.deepEqual(parseFrontLine('mapped 12,34'), { kind: 'mapped', pids: [12, 34] });
  assert.deepEqual(parseFrontLine('mapped '), { kind: 'mapped', pids: [] });
  assert.deepEqual(parseFrontLine('front 1444280 54264'), { kind: 'front', hwnd: 1444280, pids: [54264] });
  assert.deepEqual(parseFrontLine('front 7 3,1'), { kind: 'front', hwnd: 7, pids: [3, 1] });
  for (const bad of ['', 'front 7', 'front x 1', 'mapped a', 'front 7 0', 'Exception: boom']) assert.equal(parseFrontLine(bad), null, bad);
});

test('the helper script: .NET only on its path, reads PIDs until stdin closes', () => {
  const s = frontScript();
  for (const cmd of ['ConvertFrom-Json', 'ConvertTo-Json', 'Get-Process', 'Start-Sleep', 'Get-Date', 'New-Object', 'Join-Path', 'Add-Type -AssemblyName', 'Get-CimInstance', 'Select-Object']) {
    assert.ok(!s.includes(cmd), cmd);
  }
  assert.match(s, /\[CsmFront\]::Start\(\)/);
  assert.match(s, /\$null -eq \$l\) \{ break \}/);
  // Titles, z-order, the two Windows events; never a title written or a window moved.
  for (const want of ['EnumWindows', 'EV_FOREGROUND = 3', 'EV_NAMECHANGE = 0x800C', 'GetAncestor(con, 3)', 'SetConsoleCtrlHandler']) assert.ok(s.includes(want), want);
  // The window in front decides when it is a claude terminal (the z-order lags the event), and a second look follows.
  assert.match(s, /IntPtr top = FrontRoot\(\);/);
  assert.match(s, /if \(roots\.Contains\(fg\) && Usable\(fg\)\) return fg;/);
  assert.match(s, /if \(ev == EV_FOREGROUND\) Later\(300\);/);
  assert.match(s, /SetTimer\(IntPtr\.Zero, UIntPtr\.Zero, ms, IntPtr\.Zero\)/);
  // Several claude tabs in one window: only the PIDs whose title is the
  // window's are sent. With every tab's PID the agent took the one prompted
  // last whatever tab was selected (switching tabs never moved the mark).
  assert.match(s, /if \(pick\.Count > 0\) cands = pick;/);
  assert.ok(!/if \(!pick\.Contains\(p\)\) pick\.Add\(p\)/.test(s), 'the other tabs are not appended');
  assert.match(s, /lastTab\.TryGetValue\(top, out t\) && cands\.Contains\(t\)/, 'no title match: the tab picked last');
  for (const never of ['SetConsoleTitle', 'SetForegroundWindow', 'SetWindowPos', 'keybd_event']) assert.ok(!s.includes(never), never);
});

/** A fake helper process: records stdin, prints what the test says. */
function fakeSpawn() {
  const made = [];
  const spawn = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stdout.setEncoding = () => {};
    c.lines = [];
    c.ended = false;
    c.killed = false;
    c.stdin = { write: (l) => { c.lines.push(l); }, end: () => { c.ended = true; } };
    c.kill = () => { c.killed = true; };
    c.say = (text) => c.stdout.emit('data', text);
    made.push(c);
    return c;
  };
  return { spawn, made };
}

test('createFrontWatcher: PID lines on change only, parsed output, split lines joined', () => {
  const { spawn, made } = fakeSpawn();
  const fronts = [];
  const mapped = [];
  const w = createFrontWatcher({ spawn, onFront: (f) => fronts.push(f), onMapped: (p) => mapped.push(p) });
  w.setPids([30, 10, 10, 20, -1, 1.5]);
  w.setPids([20, 10, 30]); // same set
  w.setPids([]);
  assert.deepEqual(made[0].lines, ['10 20 30\n', '\n']);
  made[0].say('ready\nmapped 10,2');
  made[0].say('0\nfront 99 10\r\nnoise\n');
  assert.deepEqual(mapped, [[10, 20]]);
  assert.deepEqual(fronts, [{ hwnd: 99, pids: [10] }]);
  assert.equal(w.running, true);
  w.stop();
  assert.equal(made[0].ended, true, 'stop closes stdin: the helper ends by itself');
  made[0].say('front 98 20\n');
  assert.equal(fronts.length, 1, 'nothing after stop');
});

test('createFrontWatcher: restarted after it ends, with the last PIDs; gives up after 5 ends', async () => {
  const { spawn, made } = fakeSpawn();
  const w = createFrontWatcher({ spawn, onFront: () => {}, restartMs: 5 });
  w.setPids([7]);
  made[0].emit('exit', 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(made.length, 2);
  assert.deepEqual(made[1].lines, ['7\n'], 'the new helper gets the PIDs at once');
  for (let i = 1; i < 5; i++) {
    made[made.length - 1].emit('exit', 1);
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(w.gaveUp, true);
  assert.equal(made.length, 5);
  w.stop();
});

test('the real helper starts, answers and ends when stdin closes', { skip: !win, timeout: 60_000 }, async () => {
  const c = spawnPowerShell(frontScript());
  let out = '';
  c.stdout.setEncoding('utf8');
  const seen = (re) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no ${re} in ${JSON.stringify(out)}`)), 45_000);
    const check = () => { if (re.test(out)) { clearTimeout(t); c.stdout.off('data', on); resolve(); } };
    const on = (d) => { out += d; check(); };
    c.stdout.on('data', on);
    check();
  });
  await seen(/^ready\r?$/m);
  // A PID with no console (none can have 4,000,000,000): mapped to nothing.
  c.stdin.write('4000000000\n');
  await seen(/^mapped \r?$/m);
  const exited = new Promise((r) => c.once('exit', r));
  c.stdin.end();
  const code = await Promise.race([exited, new Promise((r) => setTimeout(() => r('still running'), 10_000))]);
  if (code === 'still running') c.kill();
  assert.notEqual(code, 'still running');
});
