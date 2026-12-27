/**
 * Where the `claude` CLI is, which version, and whether it is signed in.
 *
 * csm works without Claude Code (the Tasks view only reads Jira, GitHub, the
 * staging sheet and the deploys), but every Open / New session / next step
 * starts `claude`, and Claude reads Jira comments with it. Verified:
 *  - The native install puts `claude.exe` in `%USERPROFILE%\.local\bin` and
 *    adds that folder to the USER Path. An app started before the install
 *    keeps its old PATH, so `where.exe` alone said "not installed" until csm
 *    was restarted. So: `where.exe`, then the known install folders, then the
 *    Path as the registry has it now. The full path found is what csm spawns
 *    (also through `wt -- <path>`).
 *  - `claude --version` (~0.1s) → "2.1.358 (Claude Code)".
 *  - `claude auth status --json` (~0.2s) → `loggedIn`, `subscriptionType`,
 *    and also the account's email and organisation: only the first two are
 *    read; the rest is never kept, shown or logged.
 *  - "Not found" used to be remembered until the agent restarted
 *    (chatter.resolveClaudeBin). Now a result is kept 10 minutes, and
 *    `fresh` asks again at once (Check again, Setup, a launch that failed).
 */

import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Auto (background sessions in auto mode, guard hook) needs at least this. */
export const AUTO_MIN_VERSION = '2.1.233';
/** How long a result is trusted before asking again. */
export const STATUS_TTL_MS = 10 * 60_000;

const isWin = process.platform === 'win32';

/** @param {string} a @param {string} b @returns {number} <0, 0, >0 */
export function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** @param {string} out  `claude --version` output @returns {string|null} */
export function parseVersion(out) {
  const m = /(\d+\.\d+\.\d+)/.exec(String(out || ''));
  return m ? m[1] : null;
}

/**
 * `claude auth status --json`, reduced to what csm may keep.
 * @param {string} out
 * @returns {{ loggedIn: boolean, plan: string|null }|null}
 */
export function parseAuth(out) {
  let j;
  try { j = JSON.parse(String(out || '').trim()); } catch { return null; }
  if (!j || typeof j !== 'object' || typeof j.loggedIn !== 'boolean') return null;
  const plan = typeof j.subscriptionType === 'string' && /^[a-z_]{1,20}$/i.test(j.subscriptionType) ? j.subscriptionType.toLowerCase() : null;
  return { loggedIn: j.loggedIn, plan };
}

/** Folders the official installers use. @returns {string[]} */
export function knownFolders(env = process.env) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  if (isWin) {
    return [
      path.join(home, '.local', 'bin'),
      env.APPDATA ? path.join(env.APPDATA, 'npm') : '',
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links') : '',
    ].filter(Boolean);
  }
  return [path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
}

/** File names of the CLI in a folder, best first. */
function names() {
  return isWin ? ['claude.exe', 'claude.cmd'] : ['claude'];
}

/**
 * The Path as the registry has it now (user + machine), %VARS% expanded —
 * what a program started after the install would get.
 * @param {(cmd: string, args: string[]) => string} [run]
 * @returns {string[]}
 */
export function registryPath(run = regRun) {
  if (!isWin) return [];
  const out = [];
  for (const key of ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment']) {
    const text = run('reg.exe', ['query', key, '/v', 'Path']);
    const m = /\bPath\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(text || '');
    if (!m) continue;
    for (const part of m[1].split(';')) {
      const p = part.trim().replace(/%([^%]+)%/g, (_, v) => process.env[v] || process.env[v.toUpperCase()] || `%${v}%`);
      if (p && !p.includes('%')) out.push(p);
    }
  }
  return out;
}

function regRun(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return r.status === 0 ? r.stdout : '';
  } catch { return ''; }
}

/**
 * Find the CLI. Never throws.
 * @param {{ which?: () => string[], exists?: (p: string) => boolean, regPath?: () => string[], env?: NodeJS.ProcessEnv }} [d]
 * @returns {{ bin: string|null, onPath: boolean }}
 */
export function findClaude(d = {}) {
  const exists = d.exists || ((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } });
  const which = d.which || whichClaude;
  const pick = (list) => {
    // .exe before .cmd: an npm shim can't be spawned without a shell.
    const ok = list.filter((p) => p && exists(p));
    return ok.find((p) => !/\.cmd$/i.test(p)) || ok[0] || null;
  };
  const onPath = pick(which());
  if (onPath) return { bin: onPath, onPath: true };
  const folders = [...knownFolders(d.env), ...(d.regPath || registryPath)()];
  const seen = new Set();
  const candidates = [];
  for (const f of folders) {
    const k = f.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    for (const n of names()) candidates.push(path.join(f, n));
  }
  return { bin: pick(candidates), onPath: false };
}

/** `where.exe claude` / `which claude`: every hit, full paths. */
function whichClaude() {
  try {
    const r = spawnSync(isWin ? 'where.exe' : 'which', isWin ? ['claude'] : ['-a', 'claude'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    if (r.status !== 0) return [];
    return String(r.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

/**
 * Run the CLI with FIXED arguments (never user text): an npm `.cmd` shim
 * needs cmd.exe, the native `.exe` is spawned directly.
 * @param {string} bin @param {string[]} args @param {number} timeoutMs
 * @returns {Promise<string|null>} stdout, null on failure
 */
function runFixed(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    const cmd = isWin && /\.cmd$/i.test(bin) ? 'cmd.exe' : bin;
    const argv = cmd === 'cmd.exe' ? ['/d', '/s', '/c', `"${bin}" ${args.join(' ')}`] : args;
    try {
      execFile(cmd, argv, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, env: cleanEnv(), windowsVerbatimArguments: cmd === 'cmd.exe' }, (err, stdout) => {
        resolve(err && !stdout ? null : String(stdout || ''));
      });
    } catch { resolve(null); }
  });
}

/** The env of a Claude session must not leak into a child (it would think it is a sub-session). */
function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^CLAUDECODE$|^CLAUDE_CODE_(CHILD_SESSION|SESSION_ID|MESSAGING_)|^CLAUDE_PID$/.test(k)) delete env[k];
  return env;
}

/**
 * @typedef {Object} ClaudeStatus
 * @property {'ok'|'none'|'signedout'} state
 * @property {string|null} bin        full path to spawn
 * @property {boolean} onPath         false: found, but not on this process's PATH
 * @property {boolean} shim           an npm .cmd shim (Auto refuses it: its prompt would go through cmd.exe)
 * @property {string|null} version
 * @property {boolean|null} loggedIn  null: could not tell
 * @property {string|null} plan       subscription type, e.g. "max"
 * @property {{ auto: boolean }} features
 * @property {number} at
 */

/**
 * @param {{ find?: typeof findClaude, run?: typeof runFixed, now?: () => number }} [d]
 * @returns {Promise<ClaudeStatus>}
 */
export async function probeClaude(d = {}) {
  const now = d.now || Date.now;
  const { bin, onPath } = (d.find || findClaude)();
  const base = { bin, onPath, shim: !!bin && /\.cmd$/i.test(bin), version: null, loggedIn: null, plan: null, features: { auto: false }, at: now() };
  if (!bin) return { ...base, state: 'none' };
  const run = d.run || runFixed;
  const [v, a] = await Promise.all([run(bin, ['--version'], 8000), run(bin, ['auth', 'status', '--json'], 8000)]);
  const version = parseVersion(v);
  const auth = parseAuth(a);
  const loggedIn = auth ? auth.loggedIn : null;
  const state = loggedIn === false ? 'signedout' : 'ok';
  const auto = state === 'ok' && !base.shim && !!version && compareVersions(version, AUTO_MIN_VERSION) >= 0;
  return { ...base, state, version, loggedIn, plan: auth ? auth.plan : null, features: { auto } };
}

/** @type {{ value: ClaudeStatus|null, pending: Promise<ClaudeStatus>|null }} */
const cache = { value: null, pending: null };

/**
 * The cached status, asked again after {@link STATUS_TTL_MS} or with `fresh`.
 * Callers at the same time share one probe.
 * @param {{ fresh?: boolean, probe?: typeof probeClaude, now?: () => number }} [o]
 * @returns {Promise<ClaudeStatus>}
 */
export function claudeStatus(o = {}) {
  const now = (o.now || Date.now)();
  if (!o.fresh && cache.value && now - cache.value.at < STATUS_TTL_MS) return Promise.resolve(cache.value);
  if (cache.pending) return cache.pending;
  cache.pending = (o.probe || probeClaude)().then((v) => {
    cache.value = v;
    binCache = { bin: v.bin, at: v.at };
    return v;
  }).finally(() => { cache.pending = null; });
  return cache.pending;
}

/** The last status known, without asking (null before the first probe). */
export function lastClaudeStatus() {
  return cache.value;
}

/** Tests: forget what was found. */
export function resetClaudeStatus() {
  cache.value = null;
  binCache = { bin: null, at: 0 };
  cache.pending = null;
}

/** The sync lookup's own cache: a path found is kept like the status, "none" one minute. */
let binCache = { bin: /** @type {string|null} */ (null), at: 0 };

/**
 * The bin to spawn right now, synchronously: the last probe's full path, else
 * a quick lookup. null = not on this computer.
 * @returns {string|null}
 */
export function claudeBinNow() {
  const v = cache.value;
  const now = Date.now();
  if (v && now - v.at < STATUS_TTL_MS && (v.bin || now - v.at < 60_000)) return v.bin;
  if (binCache.at && now - binCache.at < (binCache.bin ? STATUS_TTL_MS : 60_000)) return binCache.bin;
  binCache = { bin: findClaude().bin, at: now };
  return binCache.bin;
}

/** What to show to install it (the official commands; csm never installs software). */
export const INSTALL = {
  docs: 'https://code.claude.com/docs/en/setup',
  windows: ['irm https://claude.ai/install.ps1 | iex', 'winget install Anthropic.ClaudeCode'],
  unix: ['curl -fsSL https://claude.ai/install.sh | bash'],
};
