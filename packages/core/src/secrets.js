import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './paths.js';
import { runPowerShell } from './powershell.js';

/**
 * The Jira API token csm uses for read-only status lookups. Its own token —
 * not mcp-atlassian's, not anything in ~/.claude.json.
 *
 * Windows: encrypted with DPAPI for the current Windows user
 * (`ProtectedData`, CurrentUser scope, csm-specific entropy) into
 * `~/.claude/csm-jira.dat`; only this user on this machine can decrypt it.
 * Elsewhere: only the environment (`CSM_JIRA_TOKEN`, `CSM_JIRA_EMAIL`).
 * The token is used by the local agent only; it is never sent to the page.
 * It travels to the PowerShell helper over stdin, never on a command line.
 */

const ENTROPY = 'csm-jira-token-v1';

/** @returns {string} */
export function jiraTokenPath() {
  return path.join(configDir(), 'csm-jira.dat');
}

/** @param {string} s @returns {string} PowerShell single-quoted literal */
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * @param {'Protect'|'Unprotect'} op
 * @param {string} b64 input bytes, base64
 * @returns {Promise<string|null>} output bytes, base64
 */
async function dpapi(op, b64, run = runPowerShell) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "[void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    `$in = [Convert]::FromBase64String(${psq(b64)})`,
    `$ent = [Text.Encoding]::UTF8.GetBytes(${psq(ENTROPY)})`,
    `$out = [Security.Cryptography.ProtectedData]::${op}($in, $ent, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('\n');
  const r = await run(script, { timeoutMs: 15000 });
  const out = (r.stdout || '').trim();
  return r.ok && /^[A-Za-z0-9+/=]+$/.test(out) ? out : null;
}

/** @returns {{ email: string, token: string }|null} */
function fromEnv() {
  const token = process.env.CSM_JIRA_TOKEN;
  if (!token) return null;
  return { email: process.env.CSM_JIRA_EMAIL || '', token };
}

/** Whether a token is available (file or environment). Cheap. */
export function hasJiraToken() {
  if (fromEnv()) return true;
  return process.platform === 'win32' && fs.existsSync(jiraTokenPath());
}

/**
 * Encrypt and store the token. Windows only.
 * @param {{ email: string, token: string }} cred
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function saveJiraToken(cred, deps = {}) {
  if ((deps.platform || process.platform) !== 'win32') {
    return { ok: false, error: 'Storing the token is Windows-only; set CSM_JIRA_TOKEN and CSM_JIRA_EMAIL instead.' };
  }
  const token = typeof cred.token === 'string' ? cred.token.trim() : '';
  const email = typeof cred.email === 'string' ? cred.email.trim() : '';
  if (!token || token.length > 2000 || /[\s"]/.test(token)) return { ok: false, error: 'That does not look like an API token.' };
  const plain = Buffer.from(JSON.stringify({ email, token }), 'utf8').toString('base64');
  const enc = await dpapi('Protect', plain, deps.run);
  if (!enc) return { ok: false, error: 'Windows could not encrypt the token (DPAPI).' };
  const file = jiraTokenPath();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, enc, 'utf8');
  await fsp.rename(tmp, file);
  return { ok: true };
}

/**
 * Decrypt the stored token (or take it from the environment).
 * @returns {Promise<{ email: string, token: string }|null>}
 */
export async function loadJiraToken(deps = {}) {
  const env = fromEnv();
  if (env) return env;
  if ((deps.platform || process.platform) !== 'win32') return null;
  let enc;
  try {
    enc = fs.readFileSync(jiraTokenPath(), 'utf8').trim();
  } catch {
    return null;
  }
  const plain = await dpapi('Unprotect', enc, deps.run);
  if (!plain) return null;
  try {
    const v = JSON.parse(Buffer.from(plain, 'base64').toString('utf8'));
    return v && typeof v.token === 'string' ? { email: String(v.email || ''), token: v.token } : null;
  } catch {
    return null;
  }
}

/** Remove the stored token. */
export async function deleteJiraToken() {
  try {
    await fsp.unlink(jiraTokenPath());
  } catch { /* already gone */ }
}
