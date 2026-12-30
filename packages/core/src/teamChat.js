import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prRefOfUrl } from './reviewLog.js';

/**
 * The team chat, read only: which of the user's PRs were posted for review,
 * in which room or thread, and when (Task settings › GitHub › Team chat).
 * The chat's own command line tool (`tc`) talks to `<site>/open-api/cli` with
 * a personal token kept in a file; csm uses the same address and the same
 * file, and only the two commands that read. Reading marks nothing as read.
 */

const TOKEN_PREFIX = 'tcpat_';
/** The only commands csm ever sends. */
const READS = new Set(['read', 'thread']);
const TIMEOUT_MS = 8000;
/** The most the chat gives of a room at once. */
export const ROOM_LIMIT = 200;
const PR_URL_G = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d{1,7}(?!\d)/g;
const KEY_G = /\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/g;

/** @param {string} file */
function startsAsToken(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(TOKEN_PREFIX.length);
    fs.readSync(fd, b, 0, b.length, 0);
    return b.toString('latin1') === TOKEN_PREFIX;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * The file the chat's command line tool keeps its token in: the one it is
 * told to use, else `~/.config/<tool>/token` that starts like one (only those
 * first characters are read here).
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [o]
 * @returns {string|null}
 */
export function findChatToken(o = {}) {
  const env = o.env || process.env;
  if (env.TC_CLI_TOKEN_FILE) return startsAsToken(env.TC_CLI_TOKEN_FILE) ? env.TC_CLI_TOKEN_FILE : null;
  const dir = path.join(o.home || os.homedir(), '.config');
  let names;
  try { names = fs.readdirSync(dir).slice(0, 500); } catch { return null; }
  for (const n of names) {
    const f = path.join(dir, n, 'token');
    if (startsAsToken(f)) return f;
  }
  return null;
}

/** @returns {string|null} the token; it goes to the saved chat address only */
export function loadChatToken() {
  const f = findChatToken();
  if (!f) return null;
  try {
    const t = fs.readFileSync(f, 'utf8').trim();
    return /^tcpat_[\w.-]{8,400}$/.test(t) ? t : null;
  } catch {
    return null;
  }
}

/**
 * One read. Throws with a message for the user; `.code` = the chat's (404 = no such room / message).
 * @param {{ site: string, token: string }} c
 * @param {'read'|'thread'} command
 * @param {any} payload
 * @param {{ fetch?: typeof fetch }} [deps]
 */
export async function chatGet(c, command, payload, deps = {}) {
  if (!READS.has(command)) throw new Error('csm only reads the chat');
  const url = new URL('/open-api/cli', c.site);
  if (url.protocol !== 'https:') throw new Error('The chat address must be https://');
  let res;
  try {
    res = await (deps.fetch || fetch)(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${c.token}` },
      body: JSON.stringify({ command, payload }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error('The chat did not answer (is the company network on?)');
  }
  const fail = (code) => Object.assign(new Error(code === 401 || code === 403 ? 'The chat refused the token: make a new one in the chat'
    : code === 404 ? 'Not found in the chat' : `The chat answered ${code}`), { code });
  if (res.status !== 200) throw fail(res.status);
  let data;
  try { data = await res.json(); } catch { throw new Error('That address is not the chat (no data came back)'); }
  if (!data || data.code !== 200 || !data.response) throw fail(data && Number.isInteger(data.code) ? data.code : 'with something unknown');
  return data.response;
}

const DAY = (ms) => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * A thread's name from its first message: its first line without mentions
 * and links, and a short one for a card ("Deploy 31/12").
 * @param {string} text @param {number} at
 * @returns {{ name: string, short: string }}
 */
export function threadName(text, at) {
  const line = String(text || '').split(/\r?\n/).map((l) => l
    .replace(/https?:\/\/\S+/g, ' ').replace(/(^|\s)@\S+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
    .find((l) => l) || '';
  const name = clip(line, 90) || `Thread of ${DAY(at)}`;
  const d = /(?<!\d)([0-3]?\d)\/([01]?\d)(?![\d/])/.exec(line);
  const deploy = /\b(deploy(ment)?|release)\b/i.exec(line);
  if (deploy) return { name, short: `${/^r/i.test(deploy[1]) ? 'Release' : 'Deploy'} ${d ? `${d[1]}/${d[2]}` : `thread, ${DAY(at)}`}` };
  return { name, short: clip(name, 26) };
}

/**
 * A message of the user's that names PRs, else null.
 * @param {any} m  a message as the chat gives it
 * @param {string} room
 * @param {any} [root]  the thread's first message
 */
export function postOf(m, room, root) {
  if (!m || !m.mine || m.failed || typeof m.seq !== 'string' || !/^[0-9a-f]{16,128}$/i.test(m.seq) || !Number.isFinite(m.createdAt)) return null;
  const text = typeof m.text === 'string' ? m.text : '';
  const prs = [...new Set((text.match(PR_URL_G) || []).map(prRefOfUrl).filter(Boolean))].slice(0, 30);
  if (!prs.length) return null;
  const r = root && root.seq !== m.seq ? root : null;
  return {
    seq: m.seq,
    room,
    at: m.createdAt,
    prs,
    keys: [...new Set(text.match(KEY_G) || [])].slice(0, 20),
    ...(r ? { thread: { seq: r.seq, ...threadName(r.text, r.createdAt) } } : {}),
  };
}

/** The page of a message in the chat. @param {string} site @param {string} seq */
export const chatUrl = (site, seq) => `${site}/page/main#m${seq}`;

/** Within this, a line of the review log and a chat post are the same request. */
const SAME_MS = 10 * 60_000;

/**
 * Every request made for one PR: the chat's posts, and the review log's lines
 * the chat does not show (asked some other way, or before the chat was read).
 * @param {{ at: number, to: string }[]} log
 * @param {any[]} posts  of this PR
 */
export function mergeAsks(log, posts) {
  const mine = posts.map((p) => ({ at: p.at, to: p.thread ? `${p.room} thread` : p.room, post: p }));
  const free = new Set(mine);
  const rest = log.filter((a) => {
    const m = [...free].find((x) => Math.abs(x.at - a.at) < SAME_MS);
    if (m) free.delete(m);
    return !m;
  });
  return [...rest, ...mine].sort((a, b) => a.at - b.at);
}

/**
 * Was a task's release PR posted? Of its open PRs to `master` that go
 * through a review (one with a skipped label never counts): `none` while any
 * of those out of draft was not.
 * @param {any[]} prs @param {{ master: string, skipLabels: string[] }} o
 * @returns {{ state: 'posted'|'none'|'draft', n: number, of: number, threads: string[] }|null}
 */
export function postState(prs, o) {
  const skip = new Set(o.skipLabels.map((l) => l.toLowerCase()));
  const mine = (prs || []).filter((p) => p.state === 'OPEN' && p.base === o.master && !(p.labels || []).some((l) => skip.has(String(l).toLowerCase())));
  if (!mine.length) return null;
  const ready = mine.filter((p) => !p.isDraft);
  const posted = ready.filter((p) => p.asks && p.asks.length);
  const threads = [...new Set(mine.flatMap((p) => (p.asks || []).map((a) => a.post && a.post.thread && a.post.thread.seq).filter(Boolean)))];
  return { state: !ready.length ? 'draft' : posted.length === ready.length ? 'posted' : 'none', n: posted.length, of: ready.length, threads };
}
