import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHAREPOINT, downloadUrls, downloadVerdict, isZip } from '../src/msUrls.js';

// The desktop app's SharePoint download (msSession.js): which addresses,
// where from, and what an answer means. Made-up tenants only.
const FILE = 'https://acme-my.sharepoint.com/personal/sam_acme_com/Documents/Team%20Chat%20Files/Q.xlsx';
const LINK = 'https://acme-my.sharepoint.com/:x:/g/personal/sam_acme_com/AbC?e=xyz';
const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]);

test('only SharePoint Online addresses are fetched with the sign-in', () => {
  assert.ok(SHAREPOINT.test(FILE));
  assert.ok(SHAREPOINT.test(LINK));
  for (const u of ['http://acme.sharepoint.com/x', 'https://acme.sharepoint.com.evil.example/x', 'https://evil.example/acme.sharepoint.com/x', 'https://sharepoint.com/x', 'C:\\x\\Q.xlsx']) {
    assert.ok(!SHAREPOINT.test(u), u);
  }
});

test('a file: ?download=1, then SharePoint\'s download page; a sharing link: ?download=1 only', () => {
  assert.deepEqual(downloadUrls(`${FILE}?web=1#x`), [
    `${FILE}?download=1`,
    `https://acme-my.sharepoint.com/personal/sam_acme_com/_layouts/15/download.aspx?SourceUrl=${encodeURIComponent('/personal/sam_acme_com/Documents/Team Chat Files/Q.xlsx')}`,
  ]);
  assert.deepEqual(downloadUrls(LINK), ['https://acme-my.sharepoint.com/:x:/g/personal/sam_acme_com/AbC?download=1']);
  assert.equal(downloadUrls('https://acme.sharepoint.com/sites/team/Shared%20Documents/Q.xlsx')[1].startsWith('https://acme.sharepoint.com/sites/team/_layouts/15/download.aspx?SourceUrl='), true);
});

test('what an answer means: the workbook, the sign-in page, or another page', () => {
  assert.ok(isZip(ZIP));
  assert.ok(!isZip(Buffer.from('<html>')));
  assert.deepEqual(downloadVerdict({ status: 200, ok: true, url: FILE, buf: ZIP }), { ok: true });
  // Not signed in: Microsoft's sign-in page, the company's own, SharePoint's own sign-in step, or refused.
  for (const res of [
    { status: 200, ok: true, url: 'https://login.microsoftonline.com/common/oauth2/authorize?x', buf: Buffer.from('<html>') },
    { status: 200, ok: true, url: 'https://sso.acme.example/adfs/ls', buf: Buffer.from('<html>') },
    { status: 200, ok: true, url: 'https://acme-my.sharepoint.com/_forms/default.aspx?ReturnUrl=x', buf: Buffer.from('<html>') },
    { status: 403, ok: false, url: FILE, buf: Buffer.from('') },
    { status: 401, ok: false, url: FILE, buf: Buffer.from('') },
  ]) assert.equal(downloadVerdict(res).code, 'signin', res.url);
  assert.deepEqual(downloadVerdict({ status: 200, ok: true, url: FILE, buf: Buffer.from('<html>') }), { ok: false, code: 'http', error: 'SharePoint gave back a page, not the workbook' });
  assert.deepEqual(downloadVerdict({ status: 404, ok: false, url: FILE, buf: Buffer.from('') }), { ok: false, code: 'http', error: 'SharePoint answered 404' });
});
