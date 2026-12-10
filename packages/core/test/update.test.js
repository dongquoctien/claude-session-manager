import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { compareVersions, pickInstaller, checkForUpdate, downloadInstaller, RELEASE_REPO } from '../src/update.js';

const DL = `https://github.com/${RELEASE_REPO}/releases/download/v9.9.9/`;
const BYTES = Buffer.from('not really an installer');
const SHA = crypto.createHash('sha256').update(BYTES).digest('hex');
const release = (extra = {}) => ({
  tag_name: 'v9.9.9',
  html_url: `https://github.com/${RELEASE_REPO}/releases/tag/v9.9.9`,
  body: 'What changed',
  assets: [
    { name: 'latest.yml', browser_download_url: `${DL}latest.yml`, size: 300 },
    { name: 'Claude.Session.Manager.Setup.9.9.9.exe', browser_download_url: `${DL}Claude.Session.Manager.Setup.9.9.9.exe`, size: BYTES.length, digest: `sha256:${SHA}` },
  ],
  ...extra,
});

test('compareVersions', () => {
  assert.ok(compareVersions('0.6.0', '0.5.9') > 0);
  assert.ok(compareVersions('v0.5.10', '0.5.9') > 0);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.ok(compareVersions('1.0.0-beta', '1.0.1') < 0);
});

test('pickInstaller: the Setup .exe of this repo, with its sha256', () => {
  const i = pickInstaller(release());
  assert.equal(i.name, 'Claude.Session.Manager.Setup.9.9.9.exe');
  assert.equal(i.sha256, SHA);
  // an asset hosted anywhere else is ignored
  assert.equal(pickInstaller(release({ assets: [{ name: 'x Setup 1.exe', browser_download_url: 'https://evil.example/x Setup 1.exe' }] })), null);
  assert.equal(pickInstaller({ assets: [{ name: 'a Setup.exe', browser_download_url: `${DL}a Setup.exe` }] }).sha256, null);
});

test('checkForUpdate: newer / same / rate-limited / network error', async () => {
  const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });
  const r = await checkForUpdate('0.5.1', { fetch: ok(release()) });
  assert.equal(r.ok, true);
  assert.equal(r.available, true);
  assert.equal(r.version, '9.9.9');
  assert.equal(r.installer.sha256, SHA);
  assert.equal((await checkForUpdate('9.9.9', { fetch: ok(release()) })).available, false);
  const limited = await checkForUpdate('0.5.1', { fetch: async () => ({ ok: false, status: 403 }) });
  assert.equal(limited.ok, false);
  assert.match(limited.error, /rate-limiting/);
  const down = await checkForUpdate('0.5.1', { fetch: async () => { throw new Error('offline'); } });
  assert.deepEqual(down, { ok: false, error: 'offline' });
  // the page link only ever points at this repository
  const odd = await checkForUpdate('0.5.1', { fetch: ok(release({ html_url: 'https://evil.example/' })) });
  assert.equal(odd.page, `https://github.com/${RELEASE_REPO}/releases/latest`);
});

function streamOf(buf) {
  return {
    ok: true, status: 200, headers: new Map([['content-length', String(buf.length)]]),
    body: (async function* gen() { yield buf.subarray(0, 5); yield buf.subarray(5); })(),
  };
}

test('downloadInstaller checks the SHA-256 and deletes a file that does not match', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-upd-'));
  const inst = pickInstaller(release());
  const good = await downloadInstaller(inst, { fetch: async () => streamOf(BYTES), dir });
  assert.equal(good.ok, true);
  assert.deepEqual(fs.readFileSync(good.file), BYTES);
  const bad = await downloadInstaller(inst, { fetch: async () => streamOf(Buffer.from('tampered bytes!!')), dir });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /does not match/);
  // only the good download's folder is left
  assert.deepEqual(fs.readdirSync(dir), [path.basename(path.dirname(good.file))]);
  const noSha = await downloadInstaller({ ...inst, sha256: null }, { fetch: async () => streamOf(BYTES), dir });
  assert.equal(noSha.ok, false);
  const elsewhere = await downloadInstaller({ ...inst, url: 'https://evil.example/x.exe' }, { fetch: async () => streamOf(BYTES), dir });
  assert.equal(elsewhere.ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});
