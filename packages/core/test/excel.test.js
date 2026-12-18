import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excelScript, parseExcelOutput, readSheet, writeSheet } from '../src/excel.js';

// Excel itself is never started here: the PowerShell run is faked.
const answer = (o, pid = 4321) => `XL ${pid}\r\nR ${Buffer.from(JSON.stringify(o), 'utf8').toString('base64')}\r\n`;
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
  assert.deepEqual(await readSheet(book, { run: run({ ok: false, code: 'sheet', error: 'x', lacks: ['status'] }), platform: 'win32' }), { ok: false, code: 'sheet', error: 'x', lacks: ['status'] });
  assert.deepEqual((await writeSheet(book, {}, { run: run({ ok: true, cells: 8, added: { repo: 'api', row: 9 } }), platform: 'win32' })).added, [{ repo: 'api', row: 9 }]);
  assert.equal((await readSheet(book, { run: run({}), platform: 'linux' })).code, 'platform');
  assert.deepEqual(parseExcelOutput('R not-base64!'), { pid: null, result: null });
});
