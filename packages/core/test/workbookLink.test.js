import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { isShareLink, shareRoot, recentWorkbooks, resolveShareLink } from '../src/workbookLink.js';
import { writeSheet } from '../src/excel.js';
import { cleanWorkbook } from '../src/settings.js';

const host = 'https://acme-my.sharepoint.com';
const link = `${host}/:x:/g/personal/pat_acme/AbC`;
const mine = `${host}/personal/pat_acme/Documents/Team%20files/Queue.xlsx`;
const sheet = (o = {}) => ({ ok: true, sheet: 'QUEUE', last: 2, rows: [{ row: 2, ticket: 'ABC-1' }], ms: 1, ...o });
const reader = (by) => { const seen = []; const f = async (u) => { seen.push(u); const r = by[u]; return (typeof r === 'function' ? r() : r) || { ok: false, code: 'open', error: 'x' }; }; f.seen = seen; return f; };

test('where a sharing link\'s file lives', () => {
  assert.equal(shareRoot(link), `${host}/personal/pat_acme/`);
  assert.equal(shareRoot('https://acme.sharepoint.com/:x:/s/Dev/AbC'), 'https://acme.sharepoint.com/sites/dev/');
  assert.equal(shareRoot('https://acme.sharepoint.com/:x:/t/Dev/AbC'), 'https://acme.sharepoint.com/teams/dev/');
  assert.equal(shareRoot(mine), null);
  assert.deepEqual([isShareLink(link), isShareLink(mine), isShareLink('C:\\a.xlsx'), isShareLink('')], [true, false, false, false]);
  assert.equal(cleanWorkbook(`${host}/:x:/r/personal/pat_acme/Documents/Queue.xlsx?d=w1&csf=1`), `${host}/personal/pat_acme/Documents/Queue.xlsx`, 'this kind names the file itself');
});

test('workbooks opened in Excel on this computer, newest first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-recent-'));
  const put = (n, url, at) => { fs.writeFileSync(path.join(dir, n), `[InternetShortcut]\r\nURL=${url}\r\n`); fs.utimesSync(path.join(dir, n), at, at); };
  put('Old.xlsx.url', `${host}/personal/pat_acme/Documents/Old.xlsx`, 1000);
  put('Queue.xlsx.url', mine, 2000);
  put('AbC.url', link, 3000);
  put('folder.url', `${host}/personal/pat_acme/Documents`, 3000);
  fs.writeFileSync(path.join(dir, 'x.LNK'), 'x');
  assert.deepEqual(await recentWorkbooks({ dir }), [mine, `${host}/personal/pat_acme/Documents/Old.xlsx`]);
  assert.deepEqual(await recentWorkbooks({ dir: path.join(dir, 'none') }), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the file is taken only when it holds what the link\'s download holds', async () => {
  const other = `${host}/personal/pat_acme/Documents/Queue%20old.xlsx`;
  const recent = async () => [other, 'https://acme-my.sharepoint.com/personal/lee_acme/Documents/Queue.xlsx', mine];
  const read = reader({ [`${link}?download=1`]: sheet(), [mine]: sheet(), [other]: sheet({ rows: [{ row: 2, ticket: 'ABC-9' }] }) });
  const r = await resolveShareLink(link, { recent, readSheet: read });
  assert.deepEqual([r.ok, r.workbook, r.read.sheet], [true, mine, 'QUEUE']);
  assert.ok(!read.seen.some((u) => u.includes('lee_acme')), 'another person\'s drive is not looked at');

  const twins = await resolveShareLink(link, { recent, readSheet: reader({ [`${link}?download=1`]: sheet(), [mine]: sheet(), [other]: sheet() }) });
  assert.deepEqual([twins.ok, twins.code], [false, 'link'], 'two files that match: not for csm to choose');
  const none = await resolveShareLink(link, { recent, readSheet: reader({ [`${link}?download=1`]: sheet({ last: 9, rows: [] }), [mine]: sheet(), [other]: sheet() }) });
  assert.match(none.error, /couldn't find the file/);
});

test('a cell changed between the two reads: compared once more', async () => {
  let n = 0;
  const r = await resolveShareLink(link, { recent: async () => [mine], readSheet: reader({ [`${link}?download=1`]: () => sheet({ rows: [{ row: 2, ticket: n++ ? 'ABC-1' : 'ABC-0' }] }), [mine]: sheet() }) });
  assert.equal(r.ok, true);
});

test('never opened here: says how, and starts no Excel', async () => {
  const read = reader({});
  const r = await resolveShareLink(link, { recent: async () => [], readSheet: read });
  assert.match(r.error, /sharing link.*Open in Desktop App.*Copy path/s);
  assert.equal(read.seen.length, 0);
});

test('nothing is ever written through a sharing link or a downloaded copy', async () => {
  const run = async () => { throw new Error('Excel was started'); };
  for (const u of [link, `${link}?download=1`, `${mine}?download=1`]) assert.equal((await writeSheet(u, { edits: [] }, { run, platform: 'win32' })).code, 'link');
});
