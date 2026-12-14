import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './paths.js';

/**
 * Review requests: each time the user asked someone to review a PR (a post in
 * a team chat, a direct message). csm cannot see those, so any tool may add a
 * line to `~/.claude/csm-review-log.jsonl` when it asks:
 *
 *   {"pr":"https://github.com/<owner>/<repo>/pull/<n>","at":"<ISO time>","to":"<where, short>"}
 *
 * csm reads it to say how many times a PR was sent for review and to remind
 * the user when nobody has reviewed it since (a PR posted several times got
 * its first review only on day 5). "Asked again" in the page adds a line too;
 * its Undo adds `{"pr":…,"cancel":"<at of that line>"}` (the file is only ever
 * appended to, also by other tools).
 */

export const REVIEW_LOG_NAME = 'csm-review-log.jsonl';
/** Read at most the last 1 MB (thousands of requests). */
const MAX_BYTES = 1 << 20;
const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,7})(?:[/?#].*)?$/;

/** @returns {string} */
export function reviewLogPath() {
  return path.join(configDir(), REVIEW_LOG_NAME);
}

/**
 * `owner/repo#n` (owner/repo lower-cased) of a GitHub PR URL, else null.
 * @param {*} url @returns {string|null}
 */
export function prRefOfUrl(url) {
  const m = typeof url === 'string' ? PR_URL_RE.exec(url.trim()) : null;
  return m ? `${m[1].toLowerCase()}#${Number(m[2])}` : null;
}

/** @param {string} repo owner/name @param {number} number */
export const prRef = (repo, number) => `${String(repo).toLowerCase()}#${Number(number)}`;

/** Where it was sent: one short line, no control characters. */
function cleanTo(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
}

/**
 * @typedef {{ at: number, to: string }} ReviewAsk
 */

/**
 * Parse the log. Bad lines are skipped; a `cancel` line removes the request
 * of that PR made at that time.
 * @param {string} text
 * @returns {Map<string, ReviewAsk[]>}  PR ref -> requests, oldest first
 */
export function parseReviewLog(text) {
  /** @type {Map<string, Map<number, string>>} */
  const byPr = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object') continue;
    const ref = prRefOfUrl(o.pr);
    if (!ref) continue;
    if (o.cancel !== undefined) {
      const t = Date.parse(o.cancel);
      if (Number.isFinite(t) && byPr.has(ref)) byPr.get(ref).delete(t);
      continue;
    }
    const at = Date.parse(o.at);
    if (!Number.isFinite(at)) continue;
    if (!byPr.has(ref)) byPr.set(ref, new Map());
    byPr.get(ref).set(at, cleanTo(o.to));
  }
  const out = new Map();
  for (const [ref, m] of byPr) {
    if (!m.size) continue;
    out.set(ref, [...m].map(([at, to]) => ({ at, to })).sort((a, b) => a.at - b.at));
  }
  return out;
}

/** @type {{ key: string, value: Map<string, ReviewAsk[]> }|null} */
let cache = null;

/**
 * The log, re-read only when the file changed.
 * @returns {Map<string, ReviewAsk[]>}
 */
export function readReviewLog() {
  const file = reviewLogPath();
  let st;
  try { st = fs.statSync(file); } catch { return new Map(); }
  const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (cache && cache.key === key) return cache.value;
  let text = '';
  try {
    if (st.size > MAX_BYTES) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(MAX_BYTES);
        fs.readSync(fd, buf, 0, MAX_BYTES, st.size - MAX_BYTES);
        text = buf.toString('utf8');
        text = text.slice(text.indexOf('\n') + 1); // drop the cut first line
      } finally { fs.closeSync(fd); }
    } else {
      text = fs.readFileSync(file, 'utf8');
    }
  } catch { return new Map(); }
  const value = parseReviewLog(text);
  cache = { key, value };
  return value;
}

/** How many requests the log holds, and over which days (Task settings). */
export function reviewLogStats() {
  const log = readReviewLog();
  let count = 0;
  let first = null;
  let last = null;
  for (const list of log.values()) {
    count += list.length;
    for (const a of list) {
      if (first === null || a.at < first) first = a.at;
      if (last === null || a.at > last) last = a.at;
    }
  }
  return { path: reviewLogPath(), prs: log.size, count, first, last };
}

/**
 * Add a line. `url` must be a GitHub PR URL; callers check it is one of the
 * user's open PRs.
 * @param {{ url: string, at?: number, to?: string, cancel?: number }} e
 * @returns {Promise<number>} the time written (ms)
 */
export async function appendReviewLog(e) {
  if (!prRefOfUrl(e.url)) throw new Error('not a GitHub pull request URL');
  const at = Number.isFinite(e.at) ? e.at : Date.now();
  const line = e.cancel !== undefined
    ? { pr: e.url, cancel: new Date(e.cancel).toISOString() }
    : { pr: e.url, at: new Date(at).toISOString(), to: cleanTo(e.to) };
  await fsp.mkdir(configDir(), { recursive: true });
  await fsp.appendFile(reviewLogPath(), `${JSON.stringify(line)}\n`, 'utf8');
  return at;
}
