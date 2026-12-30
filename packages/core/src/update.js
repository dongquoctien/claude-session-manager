import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * "Check for updates" (desktop app): the latest release of csm's public
 * repository on GitHub, and its Windows installer, verified against the
 * SHA-256 digest GitHub publishes for the asset before it is run.
 *
 * No token, no account: one anonymous GET to the GitHub API with a generic
 * User-Agent. Nothing about the user or this machine is sent.
 */

export const RELEASE_REPO = 'dongquoctien/claude-session-manager';
const API = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${RELEASE_REPO}/releases/download/`;
const USER_AGENT = 'claude-session-manager-update-check';

/**
 * Compare two versions `1.2.3` (a leading `v` is ignored; anything after
 * `-` / `+` too). @returns {number} <0, 0, >0
 */
export function compareVersions(a, b) {
  const parts = (v) => String(v || '').trim().replace(/^v/i, '').split(/[-+]/)[0].split('.').map((x) => Number.parseInt(x, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length, 3); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * The Windows installer of a release: an `.exe` asset named like
 * "… Setup <version>.exe", downloaded from this repository's releases, with
 * a sha256 digest.
 * @param {*} release  GitHub release JSON
 * @returns {{ name: string, url: string, size: number, sha256: string|null }|null}
 */
export function pickInstaller(release) {
  const assets = release && Array.isArray(release.assets) ? release.assets : [];
  const a = assets.find((x) => x && typeof x.name === 'string' && /setup.*\.exe$/i.test(x.name)
    && typeof x.browser_download_url === 'string' && x.browser_download_url.startsWith(DOWNLOAD_PREFIX));
  if (!a) return null;
  const m = /^sha256:([0-9a-f]{64})$/i.exec(typeof a.digest === 'string' ? a.digest : '');
  return { name: a.name, url: a.browser_download_url, size: Number(a.size) || 0, sha256: m ? m[1].toLowerCase() : null };
}

/**
 * Is a newer release out?
 * @param {string} current  this app's version
 * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [deps]
 * @returns {Promise<{ ok: true, available: boolean, version: string, current: string, page: string,
 *   notes: string, installer: ReturnType<typeof pickInstaller> } | { ok: false, error: string }>}
 */
export async function checkForUpdate(current, deps = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs || 10_000);
  try {
    const res = await (deps.fetch || fetch)(API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT },
      signal: ctrl.signal,
    });
    if (res.status === 403 || res.status === 429) return { ok: false, error: 'GitHub is rate-limiting update checks; try again later.' };
    if (!res.ok) return { ok: false, error: `GitHub answered HTTP ${res.status}` };
    const r = await res.json();
    const version = String((r && r.tag_name) || '').replace(/^v/i, '');
    if (!/^\d+\.\d+\.\d+/.test(version)) return { ok: false, error: 'The latest release has no version number.' };
    const page = typeof r.html_url === 'string' && r.html_url.startsWith(`https://github.com/${RELEASE_REPO}/`) ? r.html_url : `https://github.com/${RELEASE_REPO}/releases/latest`;
    return {
      ok: true,
      available: compareVersions(version, current) > 0,
      version,
      current: String(current),
      page,
      notes: typeof r.body === 'string' ? r.body.slice(0, 4000) : '',
      installer: pickInstaller(r),
    };
  } catch (err) {
    return { ok: false, error: err && err.name === 'AbortError' ? 'GitHub did not answer within 10s' : String(err && err.message ? err.message : err) };
  } finally {
    clearTimeout(timer);
  }
}

/** A download that gets no data for this long is given up (ms). */
export const STALL_MS = 60_000;
const DOWNLOAD_DIR_PREFIX = 'csm-update-';

/**
 * Download the installer to a new temp folder and check its SHA-256 against
 * the digest GitHub published. A file that doesn't match is deleted, and so
 * is a download that was cancelled, stalled or failed.
 *
 * - `onProgress(done, total)` after every chunk (total 0 when unknown);
 * - `signal` cancels it (→ `{ ok: false, cancelled: true }`);
 * - no data for `stallMs` (default 60 s) gives up, connecting included:
 *   a stuck connection used to wait forever with nothing on screen.
 * @param {NonNullable<ReturnType<typeof pickInstaller>>} installer
 * @param {{ fetch?: typeof fetch, dir?: string, onProgress?: (done: number, total: number) => void,
 *           signal?: AbortSignal, stallMs?: number }} [deps]
 * @returns {Promise<{ ok: true, file: string } | { ok: false, error: string, cancelled?: boolean }>}
 */
export async function downloadInstaller(installer, deps = {}) {
  if (!installer || !installer.url.startsWith(DOWNLOAD_PREFIX)) return { ok: false, error: 'Not an installer of this app.' };
  if (!installer.sha256) return { ok: false, error: 'The release has no SHA-256 digest for the installer, so it can\'t be checked. Download it from the release page instead.' };
  const name = path.basename(installer.name).replace(/[^\w .-]/g, '_');
  const stallMs = deps.stallMs || STALL_MS;
  const ctl = new AbortController();
  let why = null; // 'cancelled' | 'stalled'
  const stop = (reason) => { if (!why) why = reason; ctl.abort(); };
  const onCancel = () => stop('cancelled');
  if (deps.signal) {
    if (deps.signal.aborted) return { ok: false, cancelled: true, error: 'Cancelled.' };
    deps.signal.addEventListener('abort', onCancel, { once: true });
  }
  let timer = null;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => stop('stalled'), stallMs); };
  let dir;
  let out;
  try {
    dir = await fsp.mkdtemp(path.join(deps.dir || os.tmpdir(), DOWNLOAD_DIR_PREFIX));
    alive();
    const res = await (deps.fetch || fetch)(installer.url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'follow', signal: ctl.signal });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
    const file = path.join(dir, name);
    const hash = crypto.createHash('sha256');
    out = fs.createWriteStream(file);
    const total = Number(res.headers.get('content-length')) || installer.size || 0;
    let done = 0;
    if (deps.onProgress) deps.onProgress(0, total);
    for await (const chunk of res.body) {
      if (why) break;
      alive();
      hash.update(chunk);
      done += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      if (deps.onProgress) deps.onProgress(done, total);
    }
    if (why) throw new Error(why);
    clearTimeout(timer);
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    out = null;
    const got = hash.digest('hex');
    if (got !== installer.sha256) {
      await fsp.rm(dir, { recursive: true, force: true });
      return { ok: false, error: 'The download does not match the SHA-256 GitHub published; it was deleted.' };
    }
    return { ok: true, file };
  } catch (err) {
    clearTimeout(timer);
    // Close the file before deleting its folder (Windows refuses to delete an open file).
    // A write still on its way then fails with ERR_STREAM_DESTROYED: expected, not a crash.
    if (out) { const w = out; w.on('error', () => {}); w.destroy(); if (!w.closed) await new Promise((r) => w.once('close', r)); }
    if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    if (why === 'cancelled') return { ok: false, cancelled: true, error: 'Cancelled.' };
    if (why === 'stalled') return { ok: false, error: `The download stopped: no data for ${Math.round(stallMs / 1000)} s. Check the connection and try again.` };
    return { ok: false, error: String(err && err.message ? err.message : err) };
  } finally {
    clearTimeout(timer);
    if (deps.signal) deps.signal.removeEventListener('abort', onCancel);
  }
}

/**
 * How far a download is, in words: "72% · 73 of 101 MB" (just "73 MB"
 * while the size is not known).
 * @param {number} done  bytes
 * @param {number} total bytes, 0 = unknown
 */
export function progressText(done, total) {
  const mb = (n) => (n >= 10e6 ? Math.round(n / 1e6) : Math.round(n / 1e5) / 10);
  if (!total) return `${mb(done)} MB`;
  const pct = Math.min(100, Math.floor((done / total) * 100));
  return `${pct}% · ${mb(done)} of ${mb(total)} MB`;
}

/**
 * Delete what earlier downloads left in the temp folder (`csm-update-*`):
 * a download cut off when the app quit, or the installer that ran (it can't
 * delete its own folder). One still in use (the running installer) is
 * skipped quietly; `keep` is never touched.
 * @param {{ dir?: string, keep?: string|null }} [o]
 * @returns {Promise<number>} folders removed
 */
export async function cleanDownloads(o = {}) {
  const base = o.dir || os.tmpdir();
  let names;
  try { names = await fsp.readdir(base, { withFileTypes: true }); } catch { return 0; }
  let n = 0;
  for (const d of names) {
    if (!d.isDirectory() || !d.name.startsWith(DOWNLOAD_DIR_PREFIX)) continue;
    const full = path.join(base, d.name);
    if (o.keep && path.resolve(full) === path.resolve(o.keep)) continue;
    try { await fsp.rm(full, { recursive: true }); n++; } catch { /* in use: next time */ }
  }
  return n;
}

/**
 * How the installer runs for an update: by itself, opening the app again when
 * done (electron-builder's NSIS flags), when the app is installed for this user
 * only. Installed for all users → [] = its wizard, which asks for admin rights.
 * @param {string} execPath the running app
 * @param {string} [localAppData] %LOCALAPPDATA%
 * @returns {string[]}
 */
export function installArgs(execPath, localAppData) {
  if (!localAppData) return [];
  const rel = path.win32.relative(localAppData, execPath);
  const inside = !!rel && !rel.startsWith('..') && !path.win32.isAbsolute(rel);
  return inside ? ['/S', '--updated', '--force-run'] : [];
}
