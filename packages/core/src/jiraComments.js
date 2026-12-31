/**
 * Comments on the user's tickets: what QA reported (a failed or passed
 * test) and what someone asked the user. Read from Jira with GET only
 * (jira.js `get`, the saved site); nothing here can write a comment.
 *
 * Pure helpers are exported for tests: the Atlassian Document Format →
 * text walk, the working-hours reply clock, who answered what, the rules
 * used when Claude does not read a comment (claudeRead.js does).
 */

import { jiraGet } from './jira.js';

/** Comments of one ticket asked for, newest first. */
const COMMENTS_PAGE = 50;
/** Text of a comment kept and shown (others' words: shown as text only). */
export const COMMENT_TEXT_MAX = 4000;
/** A Jira account id (Atlassian Cloud: `557058:…`, `712020:…`, or 24 hex). */
export const ACCOUNT_RE = /^[A-Za-z0-9:_-]{6,128}$/;
const KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;

/**
 * "2026-12-25T20:43:12.345+0700" → ms. Jira writes the offset without a colon.
 * @param {*} s @returns {number|null}
 */
export function jiraTime(s) {
  if (typeof s !== 'string') return null;
  const t = Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(t) ? t : null;
}

/**
 * Plain text of an Atlassian Document Format body (Jira Cloud v3): blocks on
 * their own lines, mentions as `@Name`, media as `[image]`. Also the account
 * ids it mentions.
 * @param {*} doc
 * @returns {{ text: string, mentions: string[] }}
 */
export function adfText(doc) {
  const mentions = [];
  const out = [];
  const endsLine = () => { for (let i = out.length - 1; i >= 0; i--) if (out[i]) return out[i].endsWith('\n'); return true; };
  const dropLineEnd = () => { while (out.length && (out[out.length - 1] === '\n' || out[out.length - 1] === '')) out.pop(); };
  const BLOCK = new Set(['paragraph', 'heading', 'blockquote', 'codeBlock', 'listItem', 'tableRow', 'panel', 'rule', 'mediaSingle', 'mediaGroup', 'expand', 'nestedExpand', 'decisionItem', 'taskItem']);
  const walk = (n, depth) => {
    if (!n || typeof n !== 'object' || depth > 40) return;
    switch (n.type) {
      case 'text': out.push(typeof n.text === 'string' ? n.text : ''); return;
      case 'hardBreak': out.push('\n'); return;
      case 'mention': {
        const a = n.attrs || {};
        if (typeof a.id === 'string' && ACCOUNT_RE.test(a.id) && !mentions.includes(a.id)) mentions.push(a.id);
        const t = typeof a.text === 'string' && a.text ? a.text : '@someone';
        out.push(t.startsWith('@') ? t : `@${t}`);
        return;
      }
      case 'emoji': out.push((n.attrs && (n.attrs.text || n.attrs.shortName)) || ''); return;
      case 'inlineCard': case 'blockCard': out.push((n.attrs && n.attrs.url) || ''); return;
      case 'status': out.push((n.attrs && n.attrs.text) ? `[${n.attrs.text}]` : ''); return;
      case 'date': {
        const ts = Number(n.attrs && n.attrs.timestamp);
        out.push(Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : '');
        return;
      }
      case 'media': out.push('[image]'); return;
      case 'tableCell': case 'tableHeader':
        for (const c of n.content || []) walk(c, depth + 1);
        dropLineEnd();
        out.push(' | ');
        return;
      default: break;
    }
    const block = BLOCK.has(n.type);
    if (n.type === 'listItem') out.push('- ');
    for (const c of Array.isArray(n.content) ? n.content : []) walk(c, depth + 1);
    if (block && !endsLine()) out.push('\n');
  };
  walk(doc, 0);
  const text = out.join('')
    .replace(/[ \t]*\|[ \t]*\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, mentions };
}

/**
 * @typedef {Object} JiraComment
 * @property {string} id
 * @property {{ id: string, name: string }} by
 * @property {number} at       created (ms)
 * @property {string} text     ≤ COMMENT_TEXT_MAX
 * @property {string[]} mentions  account ids
 */

/**
 * The newest comments of a ticket. Bots (app accounts) are left out.
 * GET /rest/api/3/issue/<key>/comment?orderBy=-created
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string} key
 * @returns {Promise<JiraComment[]>} oldest first
 */
export async function fetchComments(cred, key, deps = {}) {
  if (!KEY_RE.test(String(key))) throw new Error('not a ticket key');
  const data = await jiraGet(cred, `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${COMMENTS_PAGE}`, deps);
  const out = [];
  for (const c of Array.isArray(data && data.comments) ? data.comments : []) {
    if (!c || !/^\d{1,15}$/.test(String(c.id))) continue;
    const a = c.author || {};
    if (a.accountType === 'app' || typeof a.accountId !== 'string' || !ACCOUNT_RE.test(a.accountId)) continue;
    const at = jiraTime(c.created);
    if (!at) continue;
    const { text, mentions } = adfText(c.body);
    out.push({
      id: String(c.id),
      by: { id: a.accountId, name: String(a.displayName || 'Someone').slice(0, 80) },
      at,
      text: text.slice(0, COMMENT_TEXT_MAX),
      mentions: mentions.slice(0, 20),
    });
  }
  return out.sort((x, y) => x.at - y.at);
}

/**
 * Who the token belongs to (their comments answer the others).
 * @returns {Promise<{ id: string, name: string }|null>}
 */
export async function fetchMyself(cred, deps = {}) {
  const me = await jiraGet(cred, '/rest/api/3/myself', deps);
  return me && typeof me.accountId === 'string' && ACCOUNT_RE.test(me.accountId)
    ? { id: me.accountId, name: String(me.displayName || '').slice(0, 80) } : null;
}

/**
 * People of the site by name (Task settings › Jira comments › Add someone).
 * GET /rest/api/3/user/search?query=
 * @returns {Promise<{ id: string, name: string }[]>}
 */
export async function searchUsers(cred, query, deps = {}) {
  const q = String(query || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60);
  if (q.length < 2) return [];
  const list = await jiraGet(cred, `/rest/api/3/user/search?query=${encodeURIComponent(q)}&maxResults=10`, deps);
  return (Array.isArray(list) ? list : [])
    .filter((u) => u && u.accountType === 'atlassian' && u.active !== false && typeof u.accountId === 'string' && ACCOUNT_RE.test(u.accountId))
    .map((u) => ({ id: u.accountId, name: String(u.displayName || '').slice(0, 80) }))
    .slice(0, 10);
}

// ------------------------------------------------------------ reply clock

/** Working hours: Monday to Friday, 09:00–18:00 local time. */
export const WORK_START = 9;
export const WORK_END = 18;

/**
 * When a question asked at `at` should be answered: `hours` working hours
 * later, counting only Monday–Friday 09:00–18:00 (local time). Asked in the
 * evening or at the weekend, the clock starts at the next working morning.
 * @param {number} at  ms
 * @param {number} hours
 * @returns {number} ms
 */
export function workingDue(at, hours) {
  let left = Math.max(0, Number(hours) || 0) * 3600_000;
  const d = new Date(at);
  for (let i = 0; i < 400; i++) {
    const day = d.getDay();
    const start = new Date(d); start.setHours(WORK_START, 0, 0, 0);
    const end = new Date(d); end.setHours(WORK_END, 0, 0, 0);
    if (day === 0 || day === 6 || d >= end) {
      d.setDate(d.getDate() + 1);
      d.setHours(WORK_START, 0, 0, 0);
      continue;
    }
    if (d < start) d.setTime(start.getTime());
    const room = end.getTime() - d.getTime();
    if (left <= room) return d.getTime() + left;
    left -= room;
    d.setDate(d.getDate() + 1);
    d.setHours(WORK_START, 0, 0, 0);
  }
  return d.getTime();
}

// ------------------------------------------------------------ reading

/** Results a tester can report, worst first. */
export const RESULTS = ['failed', 'blocked', 'incomplete', 'passed', 'none'];
export const BAD_RESULTS = new Set(['failed', 'blocked', 'incomplete']);
export const ASKS = ['me', 'other', 'none'];
export const ENVS = ['dev', 'stg', 'prod', 'none'];

/**
 * The environment a comment speaks of, from its words ("Verify failed on
 * STG", "QA on DEV"), by the names of Task settings › Deploys.
 * @param {string} text
 * @param {{ dev: string, stg: string, prod: string }} names
 * @returns {'dev'|'stg'|'prod'|null}
 */
export function envOfText(text, names) {
  const t = String(text || '').slice(0, 400);
  const word = (n) => new RegExp(`(^|[^A-Za-z0-9])${String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`, 'i');
  const found = [];
  for (const id of ['prod', 'stg', 'dev']) {
    const alts = [names[id], ...({ dev: ['DEV'], stg: ['STG', 'staging'], prod: ['PROD', 'production'] }[id])];
    for (const n of alts) {
      if (!n) continue;
      const m = word(n).exec(t);
      if (m) { found.push([m.index, id]); break; }
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  return found.length ? found[0][1] : null;
}

/** The user's own comment asks for a test again ("please verify again", "ready for re-test"). */
const RETEST_RE = /\b(re-?verif\w*|re-?test\w*|(verify|test|check)\w*\s+(it\s+|this\s+)?again|please\s+(re-?)?verify|ready\s+for\s+(your\s+)?(re-?)?(test|verif|QA))/i;

/**
 * How a comment reads without Claude: never a verdict (a wrong red would be
 * worse than none), only "a tester replied" / "mentions you"; the user's own
 * comment asks for a test again when it says so in so many words.
 * @param {JiraComment} c
 * @param {{ meId: string|null, qa: boolean, own?: boolean }} o
 * @returns {{ result: 'none', ask: 'me'|'none', retest: boolean, env: null, summary: '', how: 'rules', replied: boolean }}
 */
export function readByRules(c, o) {
  const mentioned = !o.own && !!(o.meId && c.mentions && c.mentions.includes(o.meId));
  return { result: 'none', ask: mentioned ? 'me' : 'none', retest: !!o.own && RETEST_RE.test(c.text || ''), env: null, summary: '', how: 'rules', replied: !o.own && !!o.qa };
}

/**
 * Comments of others the user answered: a comment of the user's own after
 * them answers them.
 * @param {JiraComment[]} list  oldest first
 * @param {string|null} meId
 * @returns {Map<string, number>} comment id → when the user answered
 */
export function answeredBy(list, meId) {
  const out = new Map();
  if (!meId) return out;
  let next = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const c = list[i];
    if (c.by.id === meId) { next = c.at; continue; }
    if (next) out.set(c.id, next);
  }
  return out;
}

/**
 * A Jira link to one comment (the saved site only; key and id checked).
 * @param {string} site @param {string} key @param {string} [commentId]
 */
export function commentUrl(site, key, commentId) {
  if (!/^https:\/\/[^/]+$/.test(String(site || '')) || !KEY_RE.test(String(key))) return null;
  return `${site}/browse/${key}${commentId && /^\d{1,15}$/.test(commentId) ? `?focusedCommentId=${commentId}` : ''}`;
}

/**
 * A ticket's title and description as plain text; null = no such ticket.
 * @param {{ site: string, email: string, token: string }} cred
 * @param {string} key
 * @returns {Promise<{ summary: string, text: string }|null>}
 */
export async function fetchDescription(cred, key, deps = {}) {
  if (!/^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/.test(key)) return null;
  let it;
  try {
    it = await jiraGet(cred, `/rest/api/3/issue/${key}?fields=summary,description`, deps);
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
  const f = (it && it.fields) || {};
  return { summary: typeof f.summary === 'string' ? f.summary.slice(0, 300) : '', text: adfText(f.description).text.slice(0, 40_000) };
}
