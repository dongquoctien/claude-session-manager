import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excelScript, parseExcelOutput, readSheet, writeSheet } from '../src/excel.js';

// Excel itself is never started here: the PowerShell run is faked.
// The helper's output: Excel started, the result; then END once it has closed.
const answerOnly = (o, pid = 4321) => `XL ${pid}\r\nR ${Buffer.from(JSON.stringify(o), 'utf8').toString('base64')}\r\n`;
const answer = (o, pid) => `${answerOnly(o, pid)}END\r\n`;
const book = 'https://acme-my.sharepoint.com/personal/team/Documents/Queue.xlsx';

test('everything that comes from outside goes into the script as base64 only', () => {
  const bad = "x'); Remove-Item C:\\ -Recurse; ('Đặng";
  const s = excelScript({ workbook: bad, write: true, adds: [{ ticket: bad }] });
  assert.ok(!s.includes('Remove-Item'));
  const blob = /FromBase64String\('([A-Za-z0-9+/=]+)'\)\) \| ConvertFrom-Json/.exec(s)[1];
  const req = JSON.parse(Buffer.from(blob, 'base64').toString('utf8'));
  assert.equal(req.workbook, bad);
  assert.equal(req.adds[0].ticket, bad);
});

test('a read opens read-only with macros off, and has no code that saves', () => {
  const s = excelScript({ workbook: book });
  assert.match(s, /AutomationSecurity\s*=\s*3/);
  assert.ok(!/\.Save\(\)/.test(s), 'the reader cannot save');
  assert.match(excelScript({ workbook: book, write: true }), /\.Save\(\)/);
});

test('rows come back as named cells', async () => {
  const run = async () => ({ stdout: answer({ ok: true, sheet: 'QUEUE', last: 3, ms: 900, rows: [[2, 1, 'ABC-1', 'api', 'ABC-1-x', 'Sam', null, 46023, 'High', 'Waiting', 'ghi chú']] }) });
  const r = await readSheet(book, { run, platform: 'win32' });
  assert.equal(r.ok, true);
  assert.equal(r.last, 3);
  assert.deepEqual([r.rows[0].row, r.rows[0].ticket, r.rows[0].tester, r.rows[0].due, r.rows[0].note], [2, 'ABC-1', '', 46023, 'ghi chú']);
});

test('no answer: a reader is ended, a writer is left alone (it may be saving)', async () => {
  const killed = [];
  const run = async () => ({ stdout: 'XL 77\r\n', error: 'timed out' });
  const r = await readSheet(book, { run, platform: 'win32', kill: (p) => killed.push(p) });
  assert.equal(r.code, 'timeout');
  assert.deepEqual(killed, [77]);
  const w = await writeSheet(book, { edits: [] }, { run, platform: 'win32', kill: (p) => killed.push(p) });
  assert.equal(w.code, 'timeout');
  assert.deepEqual(killed, [77]);
});

test('refusals pass through; one added row is still a list', async () => {
  const run = (o) => async () => ({ stdout: answer(o) });
  assert.deepEqual(await readSheet(book, { run: run({ ok: false, code: 'sheet', error: 'x', lacks: ['status'] }), platform: 'win32', kill: () => {} }), { ok: false, code: 'sheet', error: 'x', lacks: ['status'] });
  assert.deepEqual((await writeSheet(book, {}, { run: run({ ok: true, cells: 8, added: { repo: 'api', row: 9 } }), platform: 'win32' })).added, [{ repo: 'api', row: 9 }]);
  assert.equal((await readSheet(book, { run: run({}), platform: 'linux' })).code, 'platform');
  const bad = parseExcelOutput('R not-base64!');
  assert.deepEqual([bad.pid, bad.result, bad.close, bad.ended], [null, null, null, false]);
});

// What the helper prints when the workbook has closed: C = how, then END.
const closing = (o) => `C ${Buffer.from(JSON.stringify({ closed: true, dialog: '', up: 0, cleared: false, dismissed: false, ...o }), 'utf8').toString('base64')}\r\nEND\r\n`;
const rows = { ok: true, sheet: 'Q', last: 1, ms: 1, rows: [] };

test('a dialog Excel showed while closing: csm closed it (held), or it went away (uploaded)', async () => {
  const run = (out) => async () => ({ stdout: out });
  const ok = { run: run(answerOnly(rows) + closing({})), platform: 'win32' };
  assert.equal((await readSheet(book, ok)).close, null, 'closed cleanly');
  const held = await readSheet(book, { run: run(answerOnly(rows) + closing({ dialog: 'Performing cleanup', up: 8000, dismissed: true })), platform: 'win32' });
  assert.deepEqual(held.close, { dialog: 'Performing cleanup', dismissed: true, cleared: false });
  const went = await readSheet(book, { run: run(answerOnly(rows) + closing({ dialog: 'Performing cleanup', up: 2000, cleared: true })), platform: 'win32' });
  assert.deepEqual(went.close, { dialog: 'Performing cleanup', dismissed: false, cleared: true });
  const w = (out) => writeSheet(book, { edits: [] }, { run: run(out), platform: 'win32' });
  const wrote = { ok: true, cells: 1, added: [], ms: 1 };
  assert.equal((await w(answerOnly(wrote) + closing({}))).uploaded, true);
  assert.equal((await w(answerOnly(wrote) + closing({ dialog: 'Performing cleanup', dismissed: true }))).uploaded, false, 'saved here, not on the shared file');
  assert.equal((await w(answerOnly(wrote))).uploaded, null, 'did not finish: not known');
});

test('a reader that has its answer but never got to the end is ended too; a writer never', async () => {
  const killed = [];
  const stuck = async () => ({ stdout: answerOnly(rows, 88), error: 'timed out' });
  const r = await readSheet(book, { run: stuck, platform: 'win32', kill: (p) => killed.push(p) });
  assert.equal(r.ok, true, 'the answer is kept');
  assert.deepEqual(killed, [88]);
  await readSheet(book, { run: async () => ({ stdout: answerOnly(rows, 89) + closing({}) }), platform: 'win32', kill: (p) => killed.push(p) });
  assert.deepEqual(killed, [88], 'one that ended is left to quit by itself');
  await writeSheet(book, { edits: [] }, { run: stuck, platform: 'win32', kill: (p) => killed.push(p) });
  assert.deepEqual(killed, [88]);
});

test('readers of ours left running are ended by the next read: only stuck ones, by PID and start time', async () => {
  let now = 10_000_000;
  let list = [
    { pid: 11, start: '134426847012800734', at: now - 10 * 60_000 },
    { pid: 12, start: '134426860213420332', at: now - 60_000 },
  ];
  const ours = { load: () => list.slice(), save: (l) => { list = l; } };
  let req = null;
  const run = async (script) => {
    req = JSON.parse(Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)\) \| ConvertFrom-Json/.exec(script)[1], 'base64').toString('utf8'));
    return { stdout: `K 11 ended\r\nXL 13 134426872477182855\r\n${answerOnly(rows, 13).replace(/^XL 13\r\n/, '')}${closing({})}` };
  };
  await readSheet(book, { run, platform: 'win32', ours, now: () => now });
  assert.deepEqual(req.sweep, [{ pid: 11, start: '134426847012800734' }], 'a minute old: may still be at work');
  assert.equal(req.waitMs, 8000);
  assert.deepEqual(list.map((o) => [o.pid, o.start]), [[12, '134426860213420332'], [13, '134426872477182855']], 'the ended one is dropped, the new one listed; FILETIMEs stay strings');
  const w = JSON.parse(Buffer.from(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(excelScript({ workbook: book, write: true }))[1], 'base64').toString('utf8'));
  assert.deepEqual([w.sweep, w.waitMs], [[], 60_000], 'a writer ends nobody, and gives its upload a minute');
});

test('the watch of dialogs only ever closes a window of its own Excel', () => {
  const s = excelScript({ workbook: book });
  assert.match(s, /\[CsmXl\]::Watch\(\$xlPid, \[int\]\$Req\.waitMs\)/);
  assert.match(s, /\[CsmXl\]::Unwatch\(\)/);
  assert.match(s, /GetWindowThreadProcessId\(h, out p\);\s*if \(p == pid/, 'windows are matched to the PID');
  assert.match(s, /if \(\[CsmXl\]::Shown\(\$p\.Id\)\) \{ \$state = 'shown' \}/, 'an Excel on screen is the user\'s: never ended');
});
