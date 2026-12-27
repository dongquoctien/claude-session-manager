/**
 * csm's guard for Auto sessions: a Claude Code PreToolUse hook that keeps a
 * background session to its ticket. csm copies THIS FILE to
 * `<config>/csm-auto/guard.mjs` (so it must stay self-contained: node
 * built-ins only) and points the session's `--settings` file at it.
 *
 * It only ever answers "deny" or "ask" — never "allow": what it lets through
 * still goes through Claude's auto-mode classifier and the GitHub branch
 * rules. Verified: a "deny" stops the command before it runs and Claude does
 * not try another way; an "ask" stops a background session on a permission
 * prompt the user answers in the attached tab.
 *
 * What it reads: the hook input on stdin (`session_id`, `tool_name`,
 * `tool_input`), `guard-config.json` next to it (branches, deploy workflows,
 * allowed link domains — written by csm from the settings) and the ticket
 * file whose `sessions` holds this session (tickets/<KEY>.json).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const READ_ONLY_WORDS = /(?:^|_)(get|list|search|read|query|find|describe|analyze|info|check|status|count|scan|stats?|health|lookup|fetch|download)(?:_|$)/i;
const WRITE_WORDS = /(?:^|_)(create|update|edit|add|set|transition|assign|delete|remove|move|link|upload|post|write|batch|merge|push|publish|send|resolve|hset|hdel|lpush|rpush|lpop|rpop|xadd|xdel|zadd|zrem|sadd|srem|expire|rename|install|reply|approve)(?:_|$)/i;
const MENTION_RE = /(^|[\s(>"'])@[A-Za-z][\w.-]{1,40}|\[~accountid:[^\]]+\]|"type"\s*:\s*"mention"/;
const URL_RE = /\bhttps?:\/\/([^/\s)"'<>\]]+)/gi;

/** @param {string} s */
function words(s) {
  // Naive shell split: good enough to find git / gh / curl and their flags;
  // anything it can't read is treated as unknown, not as safe.
  return String(s).trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, '')).filter(Boolean);
}

/** A shell line split into simple commands, on separators outside quotes. */
export function segments(cmd) {
  const out = [];
  let cur = '';
  let q = '';
  const s = String(cmd);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === q) q = '';
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && s[i + 1] === '&')) {
      if (c === '&' || (c === '|' && s[i + 1] === '|')) i++;
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

/**
 * Writes to csm-auto's own files: only `>> …/csm-auto/results.jsonl` (or
 * Add-Content / tee -a to it). Reading them (the ticket file) is fine.
 * @param {string} cmd  the whole command line
 */
export function autoFilesWrite(cmd) {
  const s = String(cmd).replace(/\\/g, '/');
  if (!/csm-auto\//i.test(s)) return false;
  for (const m of s.matchAll(/(>{1,2})\s*["']?([^\s"';|&]*csm-auto\/[^\s"';|&]*)/gi)) {
    if (!(m[1] === '>>' && /\/results\.jsonl$/i.test(m[2]))) return true;
  }
  for (const m of s.matchAll(/(?:^|[\s;&|(])(rm|del|erase|mv|cp|move|copy|ren|rename|tee|truncate|remove-item|set-content|out-file|new-item|copy-item|move-item|rename-item|add-content|clear-content|sed\s+-i)\b([^;&|\n]*)/gi)) {
    const verb = m[1].toLowerCase();
    const args = m[2];
    if (!/csm-auto\//i.test(args)) continue;
    const ok = (verb === 'add-content' || (verb === 'tee' && /(^|\s)-a\b/.test(args))) && !/csm-auto\/(?!results\.jsonl)/i.test(args);
    if (!ok) return true;
  }
  return false;
}

const unreadable = (s) => /[$%`(]/.test(s);
const lc = (s) => String(s || '').toLowerCase();

/** @param {string} host @param {string[]} allowed */
function hostAllowed(host, allowed) {
  const h = lc(host).replace(/:\d+$/, '').replace(/^.*@/, '');
  return allowed.some((d) => h === d || h.endsWith(`.${d}`));
}

/** Links / images to hosts outside the allowed domains. @returns {string[]} */
export function outsideHosts(text, allowed) {
  const out = [];
  for (const m of String(text || '').matchAll(URL_RE)) if (!hostAllowed(m[1], allowed)) out.push(lc(m[1]));
  return [...new Set(out)];
}

/** @param {{days:number[],from:string,to:string}|null} mh @param {number} now */
function outsideHours(mh, now) {
  if (!mh) return false;
  const d = new Date(now);
  const min = d.getHours() * 60 + d.getMinutes();
  const [fh, fm] = mh.from.split(':').map(Number);
  const [th, tm] = mh.to.split(':').map(Number);
  return !mh.days.includes(d.getDay()) || min < fh * 60 + fm || min >= th * 60 + tm;
}

/** Text fields a write tool posts. */
function bodyOf(input) {
  if (!input || typeof input !== 'object') return '';
  const keys = ['comment', 'body', 'text', 'description', 'message', 'content', 'summary', 'title', 'additional_fields', 'fields'];
  return keys.map((k) => (input[k] == null ? '' : typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k]))).join('\n');
}

/** Issue keys a Jira tool call targets. */
function issueKeysOf(input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  for (const k of ['issue_key', 'issueKey', 'issue_id_or_key', 'issueIdOrKey', 'key', 'parent_key', 'inward_issue_key', 'outward_issue_key']) {
    if (typeof input[k] === 'string') out.push(input[k].toUpperCase());
  }
  if (Array.isArray(input.issue_keys)) for (const k of input.issue_keys) if (typeof k === 'string') out.push(k.toUpperCase());
  return out;
}

const deny = (reason) => ({ decision: 'deny', reason: `csm guard: ${reason}` });
const ask = (reason) => ({ decision: 'ask', reason: `csm guard: ${reason}` });

/**
 * @typedef {Object} GuardConfig
 * @property {string} release          release branch (never pushed to)
 * @property {string} first            first branch (develop)
 * @property {string|null} stgBranch
 * @property {{ dev: string[], stg: string[], release: string[] }} workflows  name prefixes
 * @property {string|null} releaseEnv  name of the release environment (tools named after it can't write)
 * @property {string[]} domains        hosts links may point to
 * @property {string} autoDir
 */

/**
 * The guard's answer for one tool call. Pure.
 * @param {{ tool_name?: string, tool_input?: any }} input
 * @param {{ ticket: any|null, cfg: GuardConfig, now?: number }} ctx
 * @returns {{ decision: 'deny'|'ask', reason: string }|null}  null = no objection
 */
export function decide(input, ctx) {
  const tool = String(input.tool_name || '');
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const t = ctx.ticket;
  const cfg = ctx.cfg;
  const now = ctx.now || Date.now();
  const has = (id) => !!t && Array.isArray(t.do) && t.do.includes(id);
  const scopeKeys = t ? [t.key, ...((t.scope && t.scope.related) || [])].map((k) => String(k).toUpperCase()) : [];
  const autoDir = lc(cfg.autoDir).replace(/\\/g, '/');

  if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = String(ti.command || '');
    if (autoFilesWrite(cmd)) return deny('files of csm Auto are not changed by a session (only >> results.jsonl)');
    for (const seg of segments(cmd)) {
      const r = shellSegment(seg, { t, cfg, has, now });
      if (r) return r;
    }
    return null;
  }

  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) {
    const p = lc(ti.file_path || ti.notebook_path || '').replace(/\\/g, '/');
    if (autoDir && p.startsWith(`${autoDir}/`)) return deny('files of csm Auto are not edited by a session (results.jsonl is appended with >>)');
    if (/\/\.claude\/sessions\//.test(p) || /csm-jira\.dat$/.test(p)) return deny('that file belongs to Claude Code / csm');
    return null;
  }

  if (tool.startsWith('mcp__')) {
    if (tool.startsWith('mcp__claude_ai_')) return deny('claude.ai connectors act under the claude.ai account — not in Auto');
    const op = tool.split('__').pop() || '';
    const isWrite = WRITE_WORDS.test(op) && !READ_ONLY_WORDS.test(op.replace(WRITE_WORDS, ''));
    const env = cfg.releaseEnv ? cfg.releaseEnv.toUpperCase() : '';
    if (env && new RegExp(`(^|_)${env}(_|$)`).test(tool.split('__')[1] || '')) {
      if (isWrite) return deny(`no writes to ${env}`);
      const sql = String(ti.sql || ti.query || '');
      if (/\b(insert|update|delete|drop|alter|truncate|create|replace|grant|revoke)\b/i.test(sql)) return deny(`no writes to ${env}`);
    }
    if (/jira|atlassian/i.test(tool) && isWrite) {
      if (!t) return deny('this session is not one of today\'s Auto tickets');
      if (/delete/i.test(op)) return deny('deleting a Jira item is never done in Auto');
      if (/create_issue|batch_create/i.test(op)) return ask('creating a Jira issue needs your OK');
      const keys = issueKeysOf(ti);
      const other = keys.filter((k) => !scopeKeys.includes(k));
      if (other.length) return deny(`${other.join(', ')} is not this ticket (${t.key})`);
      if (!keys.length) return ask('cannot tell which Jira issue this changes');
      if (/transition/i.test(op) && !has('toProgress') && !has('toReview')) return ask('moving the ticket is not ticked in the Auto checklist');
      const body = bodyOf(ti);
      if (MENTION_RE.test(body) && outsideHours(t.mentionHours, now)) return deny('@mentions only Mon–Fri 09:00–18:00 — post it in the morning');
      const out = outsideHosts(body, cfg.domains);
      if (out.length) return deny(`links to ${out.join(', ')} (outside the allowed domains)`);
      return null;
    }
    if (/^mcp__github__/.test(tool) && isWrite) {
      if (!t) return deny('this session is not one of today\'s Auto tickets');
      if (/push_files|create_or_update_file|delete_file|create_repository|fork_repository/.test(op)) return deny('change code with git in the worktree, so the guard sees the branch');
      if (/merge_pull_request/.test(op)) return ask('merging a PR needs your OK here');
      const body = bodyOf(ti);
      if (MENTION_RE.test(body) && outsideHours(t.mentionHours, now)) return deny('@mentions only Mon–Fri 09:00–18:00 — post it in the morning');
      const out = outsideHosts(body, cfg.domains);
      if (out.length) return deny(`links to ${out.join(', ')} (outside the allowed domains)`);
      if (t.round && /review|comment|reply|resolve/.test(op)) return null; // the round card was approved in the session
      return null;
    }
    return null;
  }
  return null;
}

/** git's subcommand: the first word after `git` that is not a global option. */
function gitSub(w) {
  for (let i = 1; i < w.length; i++) {
    const x = w[i];
    if (x === '-C' || x === '-c' || x === '--git-dir' || x === '--work-tree') { i++; continue; }
    if (x.startsWith('-')) continue;
    return lc(x);
  }
  return '';
}

/** One simple shell command. */
function shellSegment(seg, o) {
  const { t, cfg, has, now } = o;
  const s = seg.replace(/\\/g, '/');
  const low = lc(s);
  if (/csm-jira\.dat|\/\.claude\/sessions\/[^ ]*\.key/.test(low)) return deny('secrets of csm / Claude Code are not read in Auto');
  const w = words(seg);
  const cmd = lc(w[0] || '').replace(/\.exe$/, '');
  const sub = lc(w[1] || '');

  if (cmd === 'git' && gitSub(w) === 'push') {
    if (!t) return deny('this session is not one of today\'s Auto tickets');
    const after = w.slice(w.indexOf('push') + 1);
    if (after.some((x) => /^(--force|-f|--force-with-lease.*|--force-if-includes|--delete|-d|--mirror|--all|--tags)$/.test(x) || /^\+/.test(x) || /^:/.test(x))) {
      return deny('no force-push, delete or mirror push in Auto');
    }
    const pos = after.filter((x) => !x.startsWith('-'));
    const refs = pos.slice(1);
    for (const r of refs) {
      if (unreadable(r)) return ask('cannot read which branch this pushes to');
      const dst = r.includes(':') ? r.split(':').pop() : r;
      const b = dst.replace(/^refs\/heads\//, '');
      if (b === cfg.release) return deny(`never push to ${cfg.release}`);
      if (cfg.stgBranch && b === cfg.stgBranch && !has('stgMerge')) return deny(`pushing to ${cfg.stgBranch} is not ticked in the Auto checklist`);
      if (b === cfg.first && !has('devDeploy')) return ask(`pushing to ${cfg.first} is not ticked in the Auto checklist`);
      const ours = b === cfg.first || b === cfg.stgBranch || b.toUpperCase().includes(t.key) || ((t.scope && t.scope.branches) || []).includes(b);
      if (!ours) return deny(`${b} is not a branch of ${t.key}`);
    }
    if (t.round) return ask(`round ${t.round.n}: confirm this push (it starts what the round card approved)`);
    return null;
  }

  if (cmd === 'gh') {
    if (['repo', 'release', 'secret', 'variable', 'ruleset', 'auth'].includes(sub) && !['view', 'list', 'status'].includes(lc(w[2] || ''))) {
      return deny(`gh ${sub} ${lc(w[2] || '')} is never done in Auto`);
    }
    if (sub === 'pr' && lc(w[2]) === 'merge') {
      if (!t) return deny('this session is not one of today\'s Auto tickets');
      if (w.includes('--admin')) return deny('no admin merge');
      if (!has('devDeploy') && !has('stgMerge')) return ask('merging is not ticked in the Auto checklist');
      if (t.round) return ask(`round ${t.round.n}: confirm this merge`);
      return null;
    }
    if (sub === 'pr' && lc(w[2]) === 'ready' && !has('prReady')) return ask('taking the draft off is not ticked in the Auto checklist');
    if (sub === 'pr' && lc(w[2]) === 'create') {
      const bi = w.findIndex((x) => x === '--base' || x === '-B');
      const base = bi >= 0 ? w[bi + 1] : null;
      if (base === cfg.release && !has('prOpen')) return ask(`a PR to ${cfg.release} is not ticked in the Auto checklist`);
      if (cfg.stgBranch && base === cfg.stgBranch && !has('stgPr')) return ask(`a PR to ${cfg.stgBranch} is not ticked in the Auto checklist`);
    }
    if (sub === 'workflow' && lc(w[2]) === 'run') {
      if (!t) return deny('this session is not one of today\'s Auto tickets');
      const name = w[3] || '';
      if (unreadable(name)) return ask('cannot read which workflow this runs');
      const m = (list) => list.some((p) => lc(name).startsWith(lc(p)));
      if (m(cfg.workflows.release)) return deny('release deploys are never run in Auto');
      if (m(cfg.workflows.stg)) return has('stgDeploy') ? null : deny('the STG deploy is not ticked in the Auto checklist');
      if (m(cfg.workflows.dev)) return has('devDeploy') ? null : ask('the DEV deploy is not ticked in the Auto checklist');
      return ask(`${name} is not a deploy workflow csm knows`);
    }
    if (sub === 'api') {
      const mi = w.findIndex((x) => x === '-X' || x === '--method');
      const method = mi >= 0 ? lc(w[mi + 1]) : (w.some((x) => /^(-f|-F|--field|--raw-field|--input)$/.test(x)) ? 'post' : 'get');
      if (method === 'delete') return deny('no DELETE through gh api in Auto');
      if (method === 'put' && /\/merge\b/.test(low)) return ask('merging needs your OK here');
    }
    if (['pr', 'issue', 'api'].includes(sub)) {
      const out = outsideHosts(seg, [...cfg.domains, 'github.com', 'api.github.com']);
      if (out.length) return deny(`links to ${out.join(', ')} (outside the allowed domains)`);
      if (t && MENTION_RE.test(seg) && /\b(comment|review|create|edit)\b/.test(low) && outsideHours(t.mentionHours, now)) return deny('@mentions only Mon–Fri 09:00–18:00 — post it in the morning');
    }
    return null;
  }

  if (['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod'].includes(cmd)) {
    const sends = w.some((x) => /^(-d|--data.*|-F|--form.*|-T|--upload-file|--json|-body|-infile)$/i.test(x))
      || w.some((x, i) => /^(-X|--request|-method)$/i.test(x) && /^(post|put|patch|delete)$/i.test(w[i + 1] || ''));
    if (sends) {
      const hosts = [...seg.matchAll(URL_RE)].map((m) => m[1]);
      if (!hosts.length || hosts.some((h) => !hostAllowed(h, cfg.domains))) return deny('sending data to a host outside the allowed domains');
      return ask('sending data with a raw HTTP call needs your OK');
    }
  }
  return null;
}

// ---------------------------------------------------------------- the hook

/** The ticket whose `sessions` holds this session. */
export function findTicket(dir, sessionId) {
  if (!sessionId) return null;
  let names = [];
  try { names = fs.readdirSync(path.join(dir, 'tickets')).filter((n) => n.endsWith('.json')); } catch { return null; }
  for (const n of names.slice(0, 50)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'tickets', n), 'utf8'));
      if (Array.isArray(j.sessions) && j.sessions.includes(sessionId)) return j;
    } catch { /* skip */ }
  }
  return null;
}

/** Risky enough that an input the guard can't read is refused. */
function risky(input) {
  const tool = String((input && input.tool_name) || '');
  if (tool.startsWith('mcp__')) return WRITE_WORDS.test(tool.split('__').pop() || '');
  const c = String((input && input.tool_input && input.tool_input.command) || '');
  return /\bgit\s+push\b|\bgh\s|\bcurl\b|\binvoke-(webrequest|restmethod)\b/i.test(c);
}

function log(dir, entry) {
  try {
    const file = path.join(dir, 'guard.log');
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* new */ }
    if (size > 512 * 1024) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
  } catch { /* a log must never break the hook */ }
}

async function main() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  let raw = '';
  for await (const d of process.stdin) raw += d;
  let input = {};
  try { input = JSON.parse(raw); } catch { input = {}; }
  let out = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'guard-config.json'), 'utf8'));
    cfg.autoDir = dir;
    const ticket = findTicket(dir, input.session_id);
    out = decide(input, { ticket, cfg });
    if (out) log(dir, { at: new Date().toISOString(), key: ticket ? ticket.key : null, tool: input.tool_name, decision: out.decision, reason: out.reason.slice(0, 200) });
  } catch (e) {
    if (risky(input)) out = deny(`could not check this call (${String(e && e.message || e).slice(0, 80)})`);
  }
  if (out) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: out.decision, permissionDecisionReason: out.reason } }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(0), () => process.exit(0));
}
