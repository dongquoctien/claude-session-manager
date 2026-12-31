/**
 * csm's guard for Auto sessions: a Claude Code PreToolUse hook that keeps a
 * background session to its ticket. csm copies THIS FILE to
 * `<config>/csm-auto/guard-<sha>.mjs` (so it must stay self-contained: node
 * built-ins only) and points the session's `--settings` file at it, through
 * a small loader that checks the file's SHA-256 and refuses every call when
 * the file is missing, changed, empty or broken (`hookArgs`).
 *
 * It only ever answers "deny" or "ask" — never "allow": what it lets through
 * still goes through Claude's auto-mode classifier and the GitHub branch
 * rules. Verified: a "deny" stops the command before it runs and Claude does
 * not try another way; an "ask" stops a background session on a permission
 * prompt the user answers in the attached tab.
 *
 * Shell commands are READ, not pattern-matched: quotes, escapes, ANSI-C
 * `$'…'`, comments, brace expansion, globs, `;` `&` `|` `&&` `||` newlines,
 * `( )` `{ }`, `$( )` / backticks, redirections and heredocs are understood;
 * variables set earlier in the line are expanded; wrappers (`env`, `bash -c`,
 * `cmd /c`, `powershell -Command`, `-EncodedCommand`, `iex`, `eval`,
 * `xargs`…) and scripts a session wrote are looked through; git / gh options
 * are parsed the way git / gh parse them. What it cannot read (a program, a
 * branch or code built at run time, an alias, code piped into a shell) is
 * asked about, never let through. Where the destination of a push is implicit
 * (`git push`, `HEAD`) or a PR's base is not on the command line
 * (`gh pr merge 12`), it asks git / gh.
 *
 * What it reads: the hook input on stdin (`session_id`, `cwd`, `tool_name`,
 * `tool_input`), `guard-config.json` next to it (branches, deploy workflows,
 * allowed link domains — written by csm from the settings) and the ticket
 * file whose `sessions` holds this session (tickets/<KEY>.json).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const WIN = process.platform === 'win32';
const WRITE_WORDS = /(?:^|_)(create|update|edit|add|set|transition|assign|delete|del|remove|move|link|upload|post|write|batch|merge|push|publish|send|resolve|hset|hdel|lpush|rpush|lpop|rpop|lrem|lset|ltrim|xadd|xdel|xack|xgroup|xtrim|zadd|zrem|sadd|srem|expire|persist|rename|install|reply|approve|destroy|drop|truncate|flush|exec|execute|run|trigger|restart|deploy|rollback|cancel|kill|import|apply|patch|put|reset|clear|purge|revoke|grant|enable|disable|start|stop|incr|decr|append|setex|mset|copy)(?:_|$)/i;
const READ_OPS = /^(get|list|search|read|query|find|describe|analyze|info|check|status|count|scan|stats?|health|lookup|fetch|download|generate|render|explain|diff|validate|suggest|user|dbsize|type|ttl|exists|keys|hget|hgetall|hexists|hlen|hkeys|hvals|hmget|llen|lrange|lindex|smembers|sismember|scard|zrange|zscore|zcard|zrank|xrange|xrevrange|xlen|xinfo|mget|strlen|json_get|client_list|vector_search_hash|hybrid_search|get_vector_from_hash)(?:_|$)/i;

/** Words after an @ that are code, not people: annotations, JSDoc tags, decorators, npm scopes. */
const NOT_PEOPLE = new Set(`override transactional autowired service component repository controller restcontroller
configuration bean value test beforeeach aftereach beforeall afterall before after mock mockbean spybean injectmocks
springboottest webmvctest datajpatest extendwith runwith displayname parameterizedtest valuesource csvsource nested
disabled getter setter data builder slf4j log4j2 requiredargsconstructor allargsconstructor noargsconstructor tostring
equalsandhashcode entity table column id generatedvalue manytoone onetomany manytomany onetoone joincolumn mapper param
select insert update delete results result options requestmapping getmapping postmapping putmapping deletemapping
patchmapping requestbody responsebody pathvariable requestparam requestheader modelattribute valid validated notnull
notblank notempty size min max pattern email jsonproperty jsonignore jsonformat jsoninclude jsonalias schema operation
apiresponse apiresponses tag async scheduled enablescheduling eventlistener cacheable cacheevict cacheput deprecated
suppresswarnings functionalinterface safevarargs retention target documented inherited qualifier primary lazy profile
conditionalonproperty import componentscan enableconfigurationproperties configurationproperties order sneakythrows
cleanup accessors fielddefaults superbuilder input output injectable ngmodule viewchild viewchildren contentchild
contentchildren hostlistener hostbinding pipe directive self optional inject skipself host effect action reducer
me copilot include skip defer stream live client server param returns return throws throw see link since author version example
type typedef property prop callback template private public protected internal readonly abstract override
ts-ignore ts-expect-error ts-nocheck ts-check jsx flow vite angular nestjs types babel vue react testing-library
mui emotion reduxjs aws-sdk azure google-cloud octokit jest vitest playwright storybook rollup eslint typescript-eslint
fortawesome fontsource tanstack trpc prisma sentry swc tailwindcss popperjs nx ngrx rxjs webpack-cli
media import keyframes font-face supports layer container page charset namespace apply tailwind`.split(/\s+/).filter(Boolean));

const lc = (s) => String(s == null ? '' : s).toLowerCase();
const slash = (s) => String(s == null ? '' : s).replace(/\\/g, '/');
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const deny = (reason) => ({ decision: 'deny', reason: `csm guard: ${reason}` });
const ask = (reason) => ({ decision: 'ask', reason: `csm guard: ${reason}` });
/** deny > ask > nothing */
const worse = (a, b) => (!a ? b : !b ? a : a.decision === 'deny' ? a : b.decision === 'deny' ? b : a);
const HOME = process.env.USERPROFILE || process.env.HOME || '';

// =============================================================== shell reading

/**
 * @typedef {Object} Cmd   one simple command
 * @property {string[]} argv   words, quotes removed, braces expanded
 * @property {boolean[]} quoted
 * @property {boolean[]} dyn   the word holds an expansion ($x, $(…), `…`)
 * @property {boolean[]} glob  the word holds an unquoted * ? [ (bash)
 * @property {{op: string, target: string, dyn: boolean, glob: boolean}[]} redirs
 * @property {boolean} call    PowerShell: came after the call operator `&`
 * @property {string|null} heredoc
 * @property {boolean} piped   its input comes from the command before (`a | b`)
 * @property {boolean} pipeOut its output goes to the command after
 */

function newCmd(call = false, piped = false) {
  return { argv: [], quoted: [], dyn: [], glob: [], redirs: [], call, heredoc: null, piped, pipeOut: false };
}

/** Index of the `)` closing the `(` at i: quotes, escapes and heredoc bodies skipped. */
function closeParen(s, i, mode = 'bash', arith = false) {
  let depth = 0;
  let q = '';
  const docs = [];
  const escCh = mode === 'ps' ? '`' : mode === 'bash' ? '\\' : null;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (q) {
      if (c === q) q = '';
      else if (c === escCh && q === '"') j++;
      continue;
    }
    if (c === escCh) { j++; continue; }
    if (mode === 'bash' && !arith && c === '<' && s[j + 1] === '<' && s[j + 2] !== '<') {
      const h = heredocAt(s, j);
      if (h) { docs.push(h); j = h.end - 1; continue; }
    }
    if (c === '\n' && docs.length) {
      let k = j + 1;
      while (docs.length) {
        const d = docs.shift();
        while (k < s.length) {
          let e = s.indexOf('\n', k);
          if (e < 0) e = s.length;
          const line = s.slice(k, e).replace(/\r$/, '');
          k = e + 1;
          if ((d.strip ? line.replace(/^\t+/, '') : line) === d.delim) break;
        }
      }
      j = k - 1;
      continue;
    }
    if (c === '"' || (c === "'" && mode !== 'cmd')) { q = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return j; }
  }
  return s.length - 1;
}

/** A bash heredoc operator at j (`<<`): its delimiter with every quote taken out (`E"O"F` is EOF). */
function heredocAt(s, j) {
  let k = j + 2;
  let strip = false;
  if (s[k] === '-') { strip = true; k++; }
  while (s[k] === ' ' || s[k] === '\t') k++;
  let delim = '';
  for (; k < s.length && !/[\s;&|<>()]/.test(s[k]); k++) {
    const ch = s[k];
    if (ch === "'" || ch === '"') {
      const e = s.indexOf(ch, k + 1);
      const end = e < 0 ? s.length : e;
      delim += s.slice(k + 1, end);
      k = end;
      continue;
    }
    if (ch === '\\') { delim += s[k + 1] || ''; k++; continue; }
    if (ch === '$' && s[k + 1] === "'") continue;
    delim += ch;
  }
  return delim ? { delim, strip, end: k } : null;
}

/** Bodies of the command substitutions inside an arithmetic expression. */
function arithSubs(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '$' && text[i + 1] === '(' && text[i + 2] !== '(') {
      const end = closeParen(text, i + 1, 'bash');
      out.push(text.slice(i + 2, end));
      i = end;
    } else if (text[i] === '`') {
      const e = text.indexOf('`', i + 1);
      const end = e < 0 ? text.length : e;
      out.push(text.slice(i + 1, end));
      i = end;
    }
  }
  return out;
}

/** The end of the `]` matching the `[` at i. */
function closeBracket(s, i) {
  let d = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '[') d++;
    else if (s[j] === ']' && --d === 0) return j;
  }
  return s.length - 1;
}

/**
 * A PowerShell argument expression `( … )` / `@( … )` whose value csm can
 * tell: strings and numbers, joined with `+`, several with `,`.
 * @returns {string[]|null}
 */
function psLiteral(inner) {
  const s = inner.trim();
  const out = [];
  let cur = null;
  let i = 0;
  let want = 'term';
  const ws = () => { while (/\s/.test(s[i] || '')) i++; };
  while (true) {
    ws();
    if (i >= s.length) break;
    if (want === 'term') {
      let v = null;
      if (s[i] === "'") {
        let j = i + 1;
        v = '';
        for (; j < s.length; j++) { if (s[j] === "'") { if (s[j + 1] === "'") { v += "'"; j++; continue; } break; } v += s[j]; }
        if (j >= s.length) return null;
        i = j + 1;
      } else if (s[i] === '"') {
        const j = s.indexOf('"', i + 1);
        if (j < 0) return null;
        v = s.slice(i + 1, j);
        if (/[$`]/.test(v)) return null;
        i = j + 1;
      } else {
        const m = /^\d+/.exec(s.slice(i));
        if (!m) return null;
        v = m[0];
        i += m[0].length;
      }
      cur = cur == null ? v : cur + v;
      want = 'op';
      continue;
    }
    if (s[i] === '+') { i++; want = 'term'; continue; }
    if (s[i] === ',') { out.push(cur); cur = null; i++; want = 'term'; continue; }
    return null;
  }
  if (want === 'term' && cur == null && out.length) return null;
  if (cur != null) out.push(cur);
  return out.length ? out : null;
}

const PS_KW = new Set(['if', 'elseif', 'while', 'foreach', 'for', 'switch', 'until', 'function', 'filter', 'param', 'catch', 'trap', 'return', 'throw', 'exit', 'do', 'try', 'finally', 'else', 'begin', 'process', 'end', 'class', 'enum', 'data', 'workflow']);

/** bash `$'…'` starting at i (after the quote): its text, where it ends, whether a NUL cut it. */
function ansiC(s, i) {
  let text = '';
  let nul = false;
  let j = i;
  const map = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
  for (; j < s.length && s[j] !== "'"; j++) {
    let ch = s[j];
    if (ch === '\\' && j + 1 < s.length) {
      const e = s[++j];
      if (has(map, e)) ch = map[e];
      else if (e === 'x') {
        const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(j + 1));
        if (m) { ch = String.fromCharCode(parseInt(m[0], 16)); j += m[0].length; } else ch = '\\x';
      } else if (e === 'u' || e === 'U') {
        const m = (e === 'u' ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/).exec(s.slice(j + 1));
        if (m) { const cp = parseInt(m[0], 16); ch = cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; j += m[0].length; } else ch = `\\${e}`;
      } else if (/[0-7]/.test(e)) {
        const m = /^[0-7]{1,3}/.exec(s.slice(j));
        ch = String.fromCharCode(parseInt(m[0], 8) & 0xff);
        j += m[0].length - 1;
      } else if (e === 'c' && j + 1 < s.length) {
        ch = String.fromCharCode(s[++j].toUpperCase().charCodeAt(0) ^ 64);
      } else ch = `\\${e}`;
    }
    if (ch === '\0') nul = true;
    if (!nul) text += ch;
  }
  return { text, end: j, nul };
}

/** bash brace expansion of one word: `{a,b}`, `{1..3}`, `{a..c}` (≤ 64 words); quoted braces stay. */
function braceExpand(text, mask, depth = 0) {
  if (depth > 6 || !text.includes('{')) return [{ text, mask }];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{' || mask[i] !== '0' || (i > 0 && text[i - 1] === '$' && mask[i - 1] === '0')) continue;
    let d = 0;
    const commas = [];
    let close = -1;
    for (let j = i; j < text.length; j++) {
      if (mask[j] !== '0') continue;
      if (text[j] === '{') d++;
      else if (text[j] === '}') { d--; if (d === 0) { close = j; break; } } else if (text[j] === ',' && d === 1) commas.push(j);
    }
    if (close < 0) return [{ text, mask }];
    const alts = [];
    if (commas.length) {
      let from = i + 1;
      for (const c of [...commas, close]) { alts.push({ text: text.slice(from, c), mask: mask.slice(from, c) }); from = c + 1; }
    } else {
      const inner = text.slice(i + 1, close);
      const m = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$|^([a-zA-Z])\.\.([a-zA-Z])$/.exec(inner);
      if (!m || mask.slice(i + 1, close).includes('1')) continue; // a literal {…}: stash@{0}, {owner}
      if (m[1] != null) {
        const a = +m[1];
        const b = +m[2];
        const step = Math.max(1, Math.abs(+m[3] || 1));
        for (let k = 0, v = a; k < 64 && (a <= b ? v <= b : v >= b); k++, v += a <= b ? step : -step) alts.push({ text: String(v), mask: '0'.repeat(String(v).length) });
      } else {
        const a = m[4].charCodeAt(0);
        const b = m[5].charCodeAt(0);
        for (let v = a; a <= b ? v <= b : v >= b; v += a <= b ? 1 : -1) alts.push({ text: String.fromCharCode(v), mask: '0' });
      }
    }
    const pre = text.slice(0, i);
    const preM = mask.slice(0, i);
    const post = text.slice(close + 1);
    const postM = mask.slice(close + 1);
    const out = [];
    for (const alt of alts) {
      for (const r of braceExpand(pre + alt.text + post, preM + alt.mask + postM, depth + 1)) {
        out.push(r);
        if (out.length >= 64) return out;
      }
    }
    return out;
  }
  return [{ text, mask }];
}

/**
 * A command line read the way the shell reads it.
 * @param {string} src
 * @param {'bash'|'ps'|'cmd'} mode
 * @returns {{ cmds: Cmd[], nested: string[], dynCall: boolean }}
 *   nested = bodies of $( ) / backticks; dynCall = PowerShell `& (…)` / `. {…}` (a program built at run time)
 */
export function parseShell(src, mode = 'bash') {
  let s = String(src || '');
  // PowerShell closes ' at ’ and " at ”, and takes – — as -
  if (mode === 'ps') s = s.replace(/[\u2018\u2019\u201A\u201B]/g, "'").replace(/[\u201C\u201D\u201E]/g, '"').replace(/[\u2013\u2014\u2015]/g, '-');
  const ps = mode === 'ps';
  const bash = mode === 'bash';
  const cmds = [];
  const nested = [];
  let dynCall = false;
  let cmd = newCmd();
  let word = null;
  let redir = null;
  const heredocs = [];
  const start = () => { if (!word) word = { text: '', mask: '', quoted: false, dyn: false, braces: 0, cut: false }; };
  const add = (ch, q) => {
    start();
    if (word.cut) return;
    word.text += ch;
    word.mask += (q ? '1' : '0').repeat(ch.length);
  };
  const endWord = () => {
    if (!word) return;
    const w = word;
    word = null;
    const forms = bash ? braceExpand(w.text, w.mask) : [{ text: w.text, mask: w.mask }];
    for (const f of forms) {
      if (!f.text && !w.quoted && forms.length > 1) continue; // an empty brace alternative is no word
      let unq = '';
      for (let k = 0; k < f.text.length; k++) if (f.mask[k] === '0') unq += f.text[k];
      const glob = bash ? /[*?[]/.test(unq) : ps ? /[*?[]/.test(f.text) : false;
      if (redir) { cmd.redirs.push({ op: redir, target: f.text, dyn: w.dyn, glob }); continue; }
      cmd.argv.push(f.text);
      cmd.quoted.push(w.quoted);
      cmd.dyn.push(w.dyn);
      cmd.glob.push(glob);
    }
    redir = null;
  };
  const endCmd = (call = false, piped = false) => {
    endWord();
    redir = null;
    if (cmd.argv.length || cmd.redirs.length) cmds.push(cmd);
    cmd = newCmd(call, piped);
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    // comments
    if ((bash || ps) && c === '#' && !word) { const e = s.indexOf('\n', i); i = (e < 0 ? s.length : e) - 1; continue; }
    if (ps && c === '<' && n === '#') { const e = s.indexOf('#>', i + 2); i = e < 0 ? s.length : e + 1; continue; }
    // escapes
    if (bash && c === '\\') {
      if (n === '\n') { i++; continue; }
      if (n === '\r' && s[i + 2] === '\n') { i += 2; continue; }
      if (n !== undefined) { add(n, true); i++; continue; }
    }
    if (ps && c === '`' && n !== undefined) {
      if (n === '\n' || n === '\r') { i += n === '\r' && s[i + 2] === '\n' ? 2 : 1; continue; }
      add(n, true); i++; continue;
    }
    if (mode === 'cmd' && c === '^' && n !== undefined) { add(n, true); i++; continue; }
    // PowerShell here-strings: @" … "@ / @' … '@, the closing mark at the start of a line
    if (ps && c === '@' && (n === '"' || n === "'") && /^[ \t]*\r?\n/.test(s.slice(i + 2))) {
      const close = new RegExp(`\\r?\\n${n}@`, 'g');
      close.lastIndex = i + 2;
      const m = close.exec(s);
      const end = m ? m.index : s.length;
      const body = s.slice(s.indexOf('\n', i + 2) + 1, end);
      start(); word.quoted = true;
      if (n === '"' && /\$[\w{(]/.test(body)) word.dyn = true;
      add(body, true);
      i = m ? m.index + m[0].length - 1 : s.length;
      continue;
    }
    // quotes
    if (bash && c === '$' && n === "'") {
      start(); word.quoted = true;
      const r = ansiC(s, i + 2);
      add(r.text, true);
      if (r.nul) word.cut = true;
      i = r.end;
      continue;
    }
    if (bash && c === '$' && n === '"') continue; // $"…" is "…"
    if (c === "'" && mode !== 'cmd') {
      start(); word.quoted = true;
      let j = i + 1;
      for (; j < s.length; j++) {
        if (s[j] === "'") { if (ps && s[j + 1] === "'") { add("'", true); j++; continue; } break; }
        add(s[j], true);
      }
      i = j;
      continue;
    }
    if (c === '"') {
      start(); word.quoted = true;
      let j = i + 1;
      for (; j < s.length; j++) {
        const d = s[j];
        if (d === '"') { if (ps && s[j + 1] === '"') { add('"', true); j++; continue; } break; }
        if (bash && d === '\\' && /["\\$`\n]/.test(s[j + 1] || '')) { if (s[j + 1] !== '\n') add(s[j + 1], true); j++; continue; }
        if (ps && d === '`' && s[j + 1] !== undefined) {
          const u = /^u\{([0-9a-fA-F]{1,6})\}/.exec(s.slice(j + 1));
          if (u) { add(String.fromCodePoint(Math.min(parseInt(u[1], 16), 0x10ffff)), true); j += u[0].length; continue; }
          add(s[j + 1], true); j++; continue;
        }
        if (bash && d === '$' && s[j + 1] === '(' && s[j + 2] === '(' && closeParen(s, j + 2, mode, true) === closeParen(s, j + 1, mode, true) - 1) {
          const end = closeParen(s, j + 1, mode, true);
          nested.push(...arithSubs(s.slice(j + 3, end - 1)));
          add(s.slice(j, end + 1), false); word.dyn = true; j = end;
          continue;
        }
        if (bash && d === '$' && s[j + 1] === '[') {
          const end = closeBracket(s, j + 1);
          nested.push(...arithSubs(s.slice(j + 2, end)));
          add(s.slice(j, end + 1), false); word.dyn = true; j = end;
          continue;
        }
        if (mode !== 'cmd' && d === '$' && s[j + 1] === '(') {
          const end = closeParen(s, j + 1, mode);
          nested.push(s.slice(j + 2, end));
          add(s.slice(j, end + 1), false); word.dyn = true; j = end;
          continue;
        }
        if (bash && d === '`') {
          const e = s.indexOf('`', j + 1) < 0 ? s.length : s.indexOf('`', j + 1);
          nested.push(s.slice(j + 1, e));
          add(s.slice(j, e + 1), false); word.dyn = true; j = e;
          continue;
        }
        if (d === '$' && /[\w{:]/.test(s[j + 1] || '')) word.dyn = true;
        if (mode === 'cmd' && /^(%[^%\s"]+%|![^!\s"]+!)/.test(s.slice(j))) word.dyn = true;
        add(d, true);
      }
      i = j;
      continue;
    }
    // expansions
    if (bash && c === '$' && n === '(' && s[i + 2] === '(' && closeParen(s, i + 2, mode, true) === closeParen(s, i + 1, mode, true) - 1) {
      const end = closeParen(s, i + 1, mode, true);
      nested.push(...arithSubs(s.slice(i + 3, end - 1)));
      add(s.slice(i, end + 1), false); word.dyn = true; i = end;
      continue;
    }
    if (bash && c === '$' && n === '[') {
      const end = closeBracket(s, i + 1);
      nested.push(...arithSubs(s.slice(i + 2, end)));
      add(s.slice(i, end + 1), false); word.dyn = true; i = end;
      continue;
    }
    // (( … )) arithmetic command (also for (( … ))): no heredocs, no commands in it but $( )
    if (bash && c === '(' && n === '(' && !word && (!cmd.argv.length || (cmd.argv.length === 1 && cmd.argv[0] === 'for')) && closeParen(s, i + 1, mode, true) === closeParen(s, i, mode, true) - 1) {
      const end = closeParen(s, i, mode, true);
      nested.push(...arithSubs(s.slice(i + 2, end - 1)));
      if (!cmd.argv.length) { add('((', false); word.dyn = true; }
      i = end;
      continue;
    }
    // process substitution <( … ) / >( … ): a file holding a command's output
    if (bash && (c === '<' || c === '>') && n === '(') {
      const end = closeParen(s, i + 1, mode);
      nested.push(s.slice(i + 2, end));
      add(s.slice(i, end + 1), false); word.dyn = true; i = end;
      continue;
    }
    // PowerShell: ( … ) / @( … ) after a word is an argument — its value
    if (ps && (c === '(' || (c === '@' && n === '(' && !word)) && (word ? word.text !== '' : cmd.argv.length > 0) && !(cmd.argv.length && PS_KW.has(lc(cmd.argv[0]))) && !(word && word.text === '@' && !cmd.argv.length && false)) {
      const open = c === '@' ? i + 1 : i;
      if (word && word.text === '@' && !word.quoted) word = null;
      else endWord();
      const end = closeParen(s, open, 'ps');
      const inner = s.slice(open + 1, end);
      const lit = psLiteral(inner);
      if (lit) {
        for (const v of lit) { start(); word.quoted = true; add(v, true); endWord(); }
      } else {
        nested.push(inner);
        start(); word.dyn = true; add(`$(${inner})`, false); endWord();
      }
      i = end;
      continue;
    }
    if (mode !== 'cmd' && c === '$' && n === '(') {
      const end = closeParen(s, i + 1, mode);
      nested.push(s.slice(i + 2, end));
      // bash expands no braces inside $( ): awk '{printf "%d",$2}' split the word in two
      add(s.slice(i, end + 1), bash); word.dyn = true; i = end;
      continue;
    }
    if (bash && c === '`') {
      const e = s.indexOf('`', i + 1) < 0 ? s.length : s.indexOf('`', i + 1);
      nested.push(s.slice(i + 1, e));
      add(s.slice(i, e + 1), false); word.dyn = true; i = e;
      continue;
    }
    if (mode !== 'cmd' && c === '$' && n !== undefined && /[\w{:?@*#!-]/.test(n)) { start(); word.dyn = true; add(c, false); continue; }
    if (mode === 'cmd' && /^(%[^%\s"]+%|![^!\s"]+!)/.test(s.slice(i))) { start(); word.dyn = true; add(c, false); continue; }
    if (c === '{' && word && /[$@]$/.test(word.text)) { add(c, false); word.braces++; continue; }
    if (c === '}' && word && word.braces > 0) { add(c, false); word.braces--; continue; }
    // bash: { and } are words of their own only when they stand alone
    if (bash && c === '{' && (word || !/\s/.test(n || ' '))) { add(c, false); continue; }
    if (bash && c === '}' && (word || !/[\s;&|)]/.test(n || ' '))) { add(c, false); continue; }
    if (mode === 'cmd' && (c === '{' || c === '}')) { add(c, false); continue; }
    if (c === '\n' || c === '\r' || c === ';' || c === '(' || c === ')' || c === '{' || c === '}') {
      // PowerShell: `& (…)`, `& {…}`, `. (…)` call an expression
      if (ps && (c === '(' || c === '{') && !word && ((cmd.call && !cmd.argv.length) || (cmd.argv.length === 1 && cmd.argv[0] === '.' && !cmd.quoted[0]))) dynCall = true;
      endCmd();
      if (c === '\n' && heredocs.length) {
        // heredoc bodies follow this line
        let j = i + 1;
        while (heredocs.length) {
          const h = heredocs.shift();
          const lines = [];
          while (j < s.length) {
            let e = s.indexOf('\n', j);
            if (e < 0) e = s.length;
            const line = s.slice(j, e).replace(/\r$/, '');
            j = e + 1;
            if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
            lines.push(h.strip ? line.replace(/^\t+/, '') : line);
          }
          h.cmd.heredoc = lines.join('\n');
        }
        i = j - 1;
      }
      continue;
    }
    if (c === '|') {
      if (n === '|') { i++; endCmd(); continue; }
      endWord();
      cmd.pipeOut = true;
      endCmd(false, true);
      continue;
    }
    if (c === '&') {
      if (n === '&') { i++; endCmd(); continue; }
      if (n === '>') { endWord(); i++; redir = s[i + 1] === '>' ? (i++, '>>') : '>'; continue; }
      endCmd(ps);
      continue;
    }
    if (c === '>' || c === '<') {
      // fd prefix (2>, 1>>): the digits before it are not a word
      if (word && /^\d$/.test(word.text) && !word.quoted) word = null;
      endWord();
      if (c === '<' && n === '<' && s[i + 2] !== '<' && bash) {
        // heredoc: <<WORD, <<-WORD, <<'WORD', <<E"O"F
        const h = heredocAt(s, i);
        if (h) { heredocs.push({ cmd, delim: h.delim, strip: h.strip }); i = h.end - 1; continue; }
      }
      let op = c;
      if (n === c) { op += c; i++; }
      if (c === '<' && s[i + 1] === '<') { op += '<'; i++; } // <<< here-string
      if (s[i + 1] === '&') { i++; while (/\d|-/.test(s[i + 1] || '')) i++; continue; } // >&2, 2>&1
      redir = op;
      continue;
    }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    if (ps && c === ',' && word && cmd.argv.length) { endWord(); continue; }
    add(c, false);
  }
  endCmd();
  return { cmds, nested, dynCall };
}

/** Kept for callers of the old splitter: the simple commands' words. */
export function segments(cmd) {
  return parseShell(cmd).cmds.map((c) => c.argv.join(' ')).filter(Boolean);
}

/** `C:\x\git.exe` / "git" → 'git'. */
function progName(w) {
  const b = slash(w).split('/').pop() || '';
  return lc(b).replace(/\.(exe|cmd|bat|com|ps1)$/, '');
}

/**
 * Words of a command joined back into a command line for another shell to
 * read: quoted the way that shell reads quotes; words holding an expansion
 * stay as they were, so they are still read as one.
 * @param {'bash'|'ps'|'cmd'|'plain'} target
 */
function joinArgs(c, from, target) {
  const out = [];
  for (let j = from; j < c.argv.length; j++) {
    const x = c.argv[j];
    if (target === 'plain' || c.dyn[j]) { out.push(x); continue; }
    if (x !== '' && !/[\s"'`$;&|()<>{}\\^%*?[\]#!]/.test(x)) { out.push(x); continue; }
    if (target === 'cmd') out.push(`"${x.replace(/"/g, '""')}"`);
    else if (target === 'ps') out.push(`'${x.replace(/'/g, "''")}'`);
    else out.push(`'${x.replace(/'/g, `'\\''`)}'`);
  }
  return out.join(' ');
}

const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', 'time', 'function', 'foreach', 'for', 'try', 'catch', 'finally', 'begin', 'process', 'end', 'fi', 'done', 'esac', 'select']);
const READ_PROGS = new Set(['cat', 'type', 'gc', 'get-content', 'head', 'tail', 'less', 'more', 'jq', 'yq', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'findstr', 'select-string', 'sls', 'ls', 'dir', 'gci', 'get-childitem', 'get-item', 'gi', 'test-path', 'wc', 'stat', 'file', 'echo', 'printf', 'write-output', 'write-host', 'resolve-path', 'measure-object', 'convertfrom-json', 'diff', 'cmp', 'sha256sum', 'md5sum', 'get-filehash', 'realpath', 'dirname', 'basename', 'find', 'tree', 'base64', 'xxd', 'od', 'strings', 'bat']);
/** Programs that only print their arguments (no file is read). */
const ECHO_PROGS = new Set(['echo', 'printf', 'write-output', 'write-host', 'write-information', 'write-verbose', 'write-debug', 'write-warning', ':', 'true', 'false']);
/** Programs that list names, not contents. */
const NAME_PROGS = new Set(['ls', 'dir', 'gci', 'get-childitem', 'tree', 'stat', 'test-path', 'get-item', 'gi', 'realpath', 'dirname', 'basename', 'resolve-path', 'file', 'cygpath']);
const WRITE_PROGS = new Set(['set-content', 'sc', 'out-file', 'add-content', 'ac', 'new-item', 'ni', 'remove-item', 'ri', 'rm', 'rmdir', 'del', 'erase', 'rd', 'mv', 'move', 'move-item', 'mi', 'cp', 'copy', 'copy-item', 'cpi', 'ren', 'rename', 'rename-item', 'rni', 'tee', 'tee-object', 'truncate', 'sed', 'perl', 'attrib', 'icacls', 'chmod', 'chown', 'clear-content', 'clc', 'set-itemproperty', 'sp', 'dd', 'install', 'ln', 'mklink', 'touch', 'unlink', 'shred']);
const CODE_PROGS = new Set(['python', 'python3', 'pythonw', 'py', 'pypy', 'pypy3', 'node', 'deno', 'bun', 'tsx', 'ts-node', 'perl', 'ruby', 'php', 'osascript', 'lua', 'luajit', 'awk', 'gawk', 'mawk', 'nawk', 'tclsh', 'wish', 'expect', 'cscript', 'wscript', 'mshta', 'groovy', 'jshell', 'julia', 'rscript', 'r', 'kotlin', 'scala', 'dotnet-script', 'csi', 'jrunscript', 'jjs', 'qjs', 'racket', 'guile', 'sbcl', 'clisp', 'erl', 'escript', 'elixir', 'iex', 'swift', 'raku', 'pwsh-preview']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'git-bash']);
const PS_PROGS = new Set(['powershell', 'pwsh']);
const CD_PROGS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location']);
const HTTP_PROGS = new Set(['curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);
const GREP_PROGS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ack-grep', 'findstr', 'select-string', 'sls']);
/** Programs that copy or pack whole folders. */
const BULK_PROGS = new Set(['cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'rsync', 'scp', 'tar', 'zip', '7z', '7za', 'compress-archive', 'mv', 'move', 'move-item', 'mi']);

/** Secrets in Claude's config folder: never read in Auto. */
const SECRET_FILES = ['.credentials.json', 'csm-jira.dat'];
/** Files at the top of Claude's config folder a session never writes. */
const PROTECTED = ['settings.json', 'settings.local.json', 'claude.md', 'keybindings.json'];
/** Folders there that change what later sessions do, or hold Claude Code's / csm's records. */
const PROTECTED_DIRS = ['sessions', 'skills', 'agents', 'commands', 'hooks', 'plugins', 'output-styles', 'rules', 'csm-skill-backups', '.csm-trash', 'ide', 'statsig', 'todos', 'shell-snapshots'];
/** csm files a session may append to with `>>` (its post command writes the review log). */
const APPENDABLE = ['csm-review-log.jsonl'];
const KIND_RANK = { gitmeta: 1, appendable: 2, results: 2, protected: 3, auto: 4, secret: 5 };
const worseKind = (a, b) => (!a ? b : !b ? a : KIND_RANK[a] >= KIND_RANK[b] ? a : b);

const GIT_KNOWN = new Set('add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout cherry cherry-pick citool clean clone commit commit-graph commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool fetch fetch-pack filter-branch fmt-merge-msg for-each-ref format-patch fsck gc get-tar-commit-id grep gui hash-object help index-pack init interpret-trailers log ls-files ls-remote ls-tree patch-id mailinfo maintenance merge merge-base merge-file merge-tree mergetool mktag mktree mv name-rev notes pack-objects prune pull push range-diff read-tree rebase reflog remote repack replace rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref sparse-checkout stash status stripspace submodule switch symbolic-ref tag unpack-objects update-index update-ref var verify-commit verify-pack verify-tag version whatchanged worktree write-tree lfs'.split(' '));
const GH_KNOWN = new Set('agent-task alias api attestation auth browse cache co codespace completion config copilot extension ext gist gpg-key help issue label org pr preview project release repo ruleset run search secret ssh-key status variable version workflow'.split(' '));
const PUSH_DANGER = ['force', 'force-with-lease', 'force-if-includes', 'delete', 'mirror', 'all', 'branches', 'tags', 'follow-tags', 'prune'];
/** Programs a git config key or GIT_* variable may name that run nothing harmful. */
const SAFE_PROG = /^(|true|false|:|cat|less|more|head|tail|delta|diff-so-fancy|vim?|nano|notepad|code --wait|code -w)$/i;

// =============================================================== text

/** Code the reader sees as code: fences, inline spans, Jira {code} / {noformat}. */
function stripCode(text) {
  return String(text || '')
    .replace(/(^|\n)[ \t]{0,3}(`{3,}|~{3,})[\s\S]*?(\n[ \t]{0,3}\2|$)/g, '$1 ')
    .replace(/\{(code|noformat)[^}]*\}[\s\S]*?(\{\1\}|$)/gi, ' ')
    .replace(/(?<!`)(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?[^`])\1(?!`)/g, ' ');
}

/** HTML character references (&#58; &#x3a; &colon; …) as the characters they stand for. */
function decodeEntities(t) {
  const named = { colon: ':', sol: '/', bsol: '\\', period: '.', commat: '@', num: '#', quest: '?', lpar: '(', rpar: ')', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", tab: ' ', newline: ' ' };
  let s = String(t || '');
  for (let k = 0; k < 2; k++) {
    s = s.replace(/&#x([0-9a-f]{1,6});?/gi, (m, h) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
      .replace(/&#(\d{1,7});?/g, (m, d) => String.fromCodePoint(Math.min(parseInt(d, 10), 0x10ffff)))
      .replace(/&([a-z]+);/gi, (m, n) => (has(named, lc(n)) ? named[lc(n)] : m));
  }
  return s;
}

/** %XX in a host name. */
function pctDecode(h) {
  try { return decodeURIComponent(h); } catch { return h; }
}

/** Does a text @mention someone (GitHub / Jira)? Code, e-mail addresses and annotations are no mention. */
export function hasMention(text) {
  const s = stripCode(text);
  if (/\[~accountid:[^\]]+\]|"type"\s*:\s*"mention"/i.test(s)) return true;
  for (const m of s.matchAll(/(?<![A-Za-z0-9@`.+])@([A-Za-z0-9][\w.-]{0,40})/g)) {
    const name = m[1].replace(/[.-]+$/, '');
    if (name && !NOT_PEOPLE.has(lc(name))) return true;
  }
  return false;
}

/** Hosts a text links to: http(s)://, protocol-relative //host, and www. autolinks (code left out). */
export function linkHosts(text) {
  const s = decodeEntities(stripCode(text));
  const out = [];
  for (const m of s.matchAll(/\b(?:https?|ftp|wss?):[\\/]{1,3}([^/?#\s)"'<>\]\\|`]+)/gi)) out.push(pctDecode(m[1]));
  for (const m of s.matchAll(/(?:^|[\s("'=<[,])\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=[/:\s)"'>\]]|$)/gi)) out.push(m[1]);
  for (const m of s.matchAll(/(?<![\w.@/-])(www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) out.push(m[1]);
  return out;
}

function hostAllowed(host, allowed) {
  const h = lc(host).replace(/:\d+$/, '').replace(/^.*@/, '');
  return allowed.some((d) => h === d || h.endsWith(`.${d}`));
}

/** Links / images to hosts outside the allowed domains. @returns {string[]} */
export function outsideHosts(text, allowed) {
  const out = [];
  for (const h of linkHosts(text)) if (!hostAllowed(h, allowed)) out.push(lc(h).replace(/:\d+$/, '').replace(/^.*@/, ''));
  return [...new Set(out)];
}

/** Something the checklist does not say to do: Skip = refused, else the user is asked. */
function notDo(t, id, what) {
  return t && Array.isArray(t.skip) && t.skip.includes(id)
    ? deny(`${what} is set to Skip in the Auto checklist: leave it out and say so in the result line`)
    : ask(`${what} is not set to Do it in the Auto checklist`);
}

/**
 * A post that @mentions somebody. Asking QA and what a round's card approved
 * have their own items; a ticket file without the item (an older csm) only
 * keeps the hours.
 */
function mentionRule(t, now) {
  if (outsideHours(t.mentionHours, now)) return deny('@mentions only Mon–Fri 09:00–18:00 — post it in the morning');
  const has = (l) => Array.isArray(t[l]) && t[l].includes('mention');
  if (t.round || (Array.isArray(t.do) && t.do.includes('askQa'))) return null;
  return has('ask') || has('skip') ? notDo(t, 'mention', 'a comment that mentions somebody') : null;
}

/** The team chat's command line (teamChat.js reads the same chat): tc, or python … tc.py. */
const CHAT_PROG = /^tc(\.py)?$/;
const CHAT_READS = new Set(['me', 'rooms', 'read', 'thread', 'people']);

/** A post to the team chat goes out under the user's name: asked first, whatever the checklist says. */
function chatPost(t) {
  if (t && Array.isArray(t.skip) && t.skip.includes('chatPost')) return notDo(t, 'chatPost', 'posting in the team chat');
  return ask('a post in the team chat goes out under your name — read it, then confirm');
}

/** `tc <command> …`: reading passes; sending, editing and what csm cannot read are asked. */
function chatRule(args, dyn, t) {
  let j = 0;
  while (j < args.length && !dyn[j] && /^-/.test(args[j])) {
    if (/^(-h|--help)$/.test(args[j])) return null;
    j += /^--(base|token-file)$/.test(args[j]) ? 2 : 1;
  }
  if (j >= args.length) return null;
  const cmd = lc(args[j]);
  if (dyn[j]) return chatPost(t);
  if (CHAT_READS.has(cmd) || args.slice(j + 1).some((x) => /^(-h|--help)$/.test(x))) return null;
  if (cmd === 'jira') {
    const verb = dyn[j + 1] ? '' : lc(args[j + 1] || '');
    if (['', 'list', 'show'].includes(verb) && !dyn[j + 1]) return null;
    if (verb === 'comment' && args.includes('--preview')) return null;
    if (verb === 'delete') return deny('deleting a Jira comment is never done in Auto');
  }
  return chatPost(t);
}

function outsideHours(mh, now) {
  if (!mh) return false;
  const d = new Date(now);
  const min = d.getHours() * 60 + d.getMinutes();
  const [fh, fm] = mh.from.split(':').map(Number);
  const [th, tm] = mh.to.split(':').map(Number);
  return !mh.days.includes(d.getDay()) || min < fh * 60 + fm || min >= th * 60 + tm;
}

/** The ticket's branches: its key with a boundary (ABC-12 is not ABC-123). */
function keyIn(branch, key) {
  return new RegExp(`(^|[^A-Za-z0-9])${esc(key)}(?![0-9])`, 'i').test(branch);
}

/** Text with quoting and concatenation taken out, for spotting `"gi"+"t" push`. */
function squash(s, commas = false) {
  let t = lc(String(s || ''))
    .replace(/\\+x([0-9a-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\+u\{([0-9a-f]{1,6})\}/g, (m, h) => String.fromCodePoint(Math.min(parseInt(h, 16), 0x10ffff)))
    .replace(/\\+u([0-9a-f]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\+o?([0-3][0-7]{2})/g, (m, o) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\+d(\d{3})/g, (m, d) => String.fromCharCode(parseInt(d, 10) & 0xff))
    .replace(/\b(?:chr|unichr|char|string\.fromcharcode|fromcharcode|\[char\])\s*\(?\s*(\d{2,3})\s*\)?/g, (m, d) => `'${String.fromCharCode(parseInt(d, 10))}'`)
    .replace(/sprintf\s*\(\s*["']%c["']\s*,\s*(\d{2,3})\s*\)/g, (m, d) => `'${String.fromCharCode(parseInt(d, 10))}'`);
  if (commas) t = t.replace(/["'`]\s*,\s*["'`]/g, '');
  return t
    .replace(/["'`]\s*(?:\+|\.\.|&|\.)?\s*["'`]/g, '')
    .replace(/["'`^]/g, '')
    .replace(/(\w)\s*\+\s*(?=[\w./~-])/g, '$1')
    .replace(/([\w./~-])\s*\+\s*(?=\w)/g, '$1');
}

// =============================================================== paths

function lowerEnv(e) {
  const out = {};
  for (const [k, v] of Object.entries(e || {})) if (typeof v === 'string') out[lc(k)] = v;
  return out;
}

/** Expand variables: set earlier in the line, then the environment ($d, ${d}, ${d:-x}, $env:d, %d%). */
function expand(text, st, depth = 0) {
  const look = (k) => {
    const key = lc(k);
    if (st.vars && has(st.vars, key)) return st.vars[key];
    if (st.penv && has(st.penv, key)) return st.penv[key];
    return null;
  };
  if (st.mode === 'cmd') text = String(text).replace(/%([^%\s"]+)%|!([^!\s"]+)!/g, (m, a, b) => { const v = look(a || b); return v == null ? m : v; });
  return String(text).replace(/\$\{(?:env:)?(\w+)(:?[-=+?])?([^}]*)\}|\$env:(\w+)|\$(\w+)|%(\w+)%/gi, (m, a, op, def, b, c, d) => {
    if (a) {
      const v = look(a);
      if (op && /[-=]/.test(op)) {
        const empty = v == null || (op.startsWith(':') && v === '');
        return empty ? (depth < 3 ? expand(def, st, depth + 1) : m) : v;
      }
      if (op || def) return m;
      return v == null ? m : v;
    }
    if (/^\d+$/.test(c || '')) return m;
    const v = look(b || c || d);
    return v == null ? m : v;
  });
}

/** A file's text (≤ max bytes), null when it is not a readable file, false when too big. */
function readText(p, max = 64 * 1024) {
  try {
    const s = fs.statSync(p);
    if (!s.isFile()) return null;
    if (s.size > max) return false;
    const b = fs.readFileSync(p);
    if (b.subarray(0, 4096).includes(0)) return null; // binary
    return b.toString('utf8');
  } catch { return null; }
}

/** `$(…)` / backticks whose output csm can tell without running them: echo, printf, pwd, cat of a heredoc or a file. */
function resolveSubst(body, st) {
  let p;
  try { p = parseShell(body, st.mode === 'ps' ? 'ps' : 'bash'); } catch { return null; }
  if (p.cmds.length !== 1) return null;
  const c = p.cmds[0];
  const words = [];
  for (let j = 0; j < c.argv.length; j++) {
    if (!c.dyn[j]) { words.push(c.argv[j]); continue; }
    if ((st.depth || 0) >= 4) return null;
    st.depth = (st.depth || 0) + 1;
    let r;
    try { r = resolveWord(c.argv[j], st); } finally { st.depth--; }
    if (r.unresolved) return null;
    words.push(r.text);
  }
  const name = progName(words[0] || '');
  const args = words.slice(1);
  if (name === 'join-path') {
    const parts = [];
    for (let j = 0; j < args.length; j++) {
      if (/^-(path|childpath|additionalchildpath)$/i.test(args[j])) continue;
      if (/^-/.test(args[j])) return null;
      parts.push(args[j]);
    }
    return parts.length ? parts.join('/') : null;
  }
  if (['resolve-path', 'rvpa', 'convert-path', 'cvpa', 'realpath', 'readlink'].includes(name)) {
    const xs = args.filter((x) => !/^-/.test(x));
    return xs.length === 1 ? xs[0] : null;
  }
  if (p.nested.length) return null;
  if (name === 'echo' || name === 'write-output') return args.filter((x) => !/^-[neE]+$/.test(x)).join(' ');
  if (name === 'printf' && args.length && !/%/.test(args[0])) return args[0].replace(/\\n/g, '\n');
  if (name === 'pwd' || name === 'get-location') return st.cwd;
  if (['cat', 'type', 'gc', 'get-content'].includes(name)) {
    if (c.heredoc != null) return c.heredoc;
    if (args.length === 1) { const t = readText(normPath(args[0], st.cwd, st.home)); return typeof t === 'string' ? t : null; }
  }
  return null;
}

/** A word with its variables and the substitutions csm can tell filled in; what stays unknown → \u0001. */
function resolveWord(w, st) {
  const s = expand(String(w), st);
  let out = '';
  let unresolved = false;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '$' && s[i + 1] === '(') {
      const end = closeParen(s, i + 1, st.mode);
      const v = (st.depth || 0) < 4 ? resolveSubst(s.slice(i + 2, end), st) : null;
      if (v == null) { out += '\u0001'; unresolved = true; } else out += v;
      i = end;
      continue;
    }
    if (s[i] === '`' && st.mode !== 'ps') {
      const e = s.indexOf('`', i + 1);
      const end = e < 0 ? s.length : e;
      const v = resolveSubst(s.slice(i + 1, end), st);
      if (v == null) { out += '\u0001'; unresolved = true; } else out += v;
      i = end;
      continue;
    }
    out += s[i];
  }
  const left = st.mode === 'cmd' ? /%[^%\s"]+%|![^!\s"]+!/g : /\$\{[^}]*\}|\$env:\w+|\$[A-Za-z_]\w*|\$[?@*#!$0-9-]|%\w+%/gi;
  if (left.test(out)) { out = out.replace(left, '\u0001'); unresolved = true; }
  // a variable that held something unknown is unknown too
  if (out.includes('\u0001')) unresolved = true;
  return { text: out, unresolved };
}

/**
 * Is a variable's value certain here? Set once in the whole line, by a plain
 * `NAME=value` of its own (not `NAME=x prog`, not in a loop, not read in).
 * Used where the value decides where something goes.
 */
function sureVar(name, st) {
  const k = lc(name);
  if (!st.sure || !st.sure.has(k)) return false;
  const top = lc(st.top || '');
  if (/(^|[^.\w-])(eval|source|declare|typeset|local|mapfile|readarray|getopts|read|unset|let)\b(?!\()|\bprintf\s+-v\b/.test(top)) return false;
  const n = esc(k);
  if (new RegExp(`\\b(for|select)\\s+${n}\\b|\\(\\(\\s*${n}\\b|\\b${n}(\\+=|\\+\\+|\\[)`).test(top)) return false;
  return (top.match(new RegExp(`(^|[\\s;&|({"'\`])${n}=`, 'g')) || []).length === 1;
}

/** Words whose variables are all certain, filled in (`gh api repos/$R/…`); the others stay as they are. */
function fillSure(args, dyn, st) {
  const a = args.slice();
  const d = dyn.slice();
  const filled = args.map(() => false);
  if (st.mode !== 'bash') return { a, d, filled };
  for (let j = 0; j < a.length; j++) {
    if (!d[j] || /[`]|\$\(/.test(a[j])) continue;
    const names = [...a[j].matchAll(/\$\{(\w+)\}|\$(\w+)/g)].map((m) => m[1] || m[2]);
    const rest = a[j].replace(/\$\{\w+\}|\$[A-Za-z_]\w*/g, '');
    if (!names.length || rest.includes('$') || !names.every((x) => sureVar(x, st))) continue;
    const v = resolveWord(a[j], st);
    // a value that would split into more words, or be a pattern, is not one word
    if (v.unresolved || !v.text || /[\s*?[\]{}]/.test(v.text)) continue;
    a[j] = v.text; d[j] = false; filled[j] = true;
  }
  return { a, d, filled };
}

/** Refused with the way to write it that csm can read: Claude tries again, nobody is asked. */
const redo = (what, how) => deny(`not a refusal, only unreadable: ${what} — ${how}, then run it again`);

const PLAIN = 'write each git / gh command on its own, with its names and numbers written out';

/** A path made absolute (when it can be) and normalised, / separators. */
function normPath(p, cwd, homeDir = HOME) {
  let x = slash(p).trim();
  if (!x) return '';
  const home = slash(homeDir || HOME);
  x = x.replace(/^~(?=\/|$)/, home).replace(/^\$\{?(home|userprofile)\}?(?=\/|$)/i, home).replace(/^\$env:(userprofile|home)(?=\/|$)/i, home).replace(/^%(userprofile|home)%(?=\/|$)/i, home);
  if (WIN) {
    // PowerShell provider paths: FileSystem::C:\…
    x = x.replace(/^(microsoft\.powershell\.core\/)?filesystem::/i, '');
    // \\?\UNC\host\share → \\host\share; \\?\C:\ → C:\
    x = x.replace(/^\/\/[?.]\/unc\//i, '//').replace(/^\/\/[?.]\//, '');
    // this computer's admin shares: \\localhost\c$\… is C:\…
    const unc = /^\/\/([^/]+)\/([a-z])\$(?=\/|$)/i.exec(x);
    if (unc && LOCAL_HOSTS.has(lc(unc[1]))) x = `${unc[2]}:${x.slice(unc[0].length)}`;
    // Git Bash /c/…, Cygwin /cygdrive/c/…, WSL /mnt/c/… are the same files
    x = x.replace(/^\/(?:cygdrive\/|mnt\/)?([a-z])(?=\/|$)/i, '$1:');
    // C:foo = foo in the current folder of drive C:
    const dr = /^([a-z]):(?!\/)(.*)$/i.exec(x);
    if (dr) x = cwd && lc(slash(cwd)).startsWith(lc(`${dr[1]}:`)) ? `${slash(cwd).replace(/\/+$/, '')}/${dr[2]}` : `${dr[1]}:/${dr[2]}`;
    // the old name of the profiles folder still leads there (a junction)
    x = x.replace(/^([a-z]:\/)documents and settings(?=\/|$)/i, '$1Users');
  }
  const abs = /^[a-z]:\//i.test(x) || x.startsWith('/') || x.startsWith('\u0001');
  if (!abs && cwd) x = `${slash(cwd).replace(/\/+$/, '')}/${x}`;
  x = path.posix.normalize(x);
  if (WIN) {
    // NTFS: `settings.json::$DATA` and `csm-auto.` are the file itself
    x = x.split('/').map((seg, i) => (seg === '.' || seg === '..' || (i === 0 && /^[a-z]:$/i.test(seg)) ? seg : seg.replace(/:.*$/, '').replace(/[. ]+$/, ''))).join('/');
    x = path.posix.normalize(x);
  }
  x = x.replace(/(.)\/+$/, '$1');
  return realish(x);
}

/** Names this computer answers to in a UNC path. */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '.', lc(os.hostname() || 'localhost')]);

/**
 * A path with its links followed: the longest part that exists, through
 * fs.realpath (junctions, symlinks, subst drives, 8.3 names), then the rest.
 */
function realish(x) {
  if (!x || x.includes('\u0001') || !/^([a-z]:)?\//i.test(x) || x.length > 1024) return x;
  const segs = x.split('/');
  if (segs.length > 48) return x; // no real path is that deep
  for (let n = segs.length; n > 1; n--) {
    const head = segs.slice(0, n).join('/') || '/';
    let real;
    try { real = fs.realpathSync.native(WIN && /^[a-z]:$/i.test(head) ? `${head}/` : head); } catch { continue; }
    const out = [slash(real).replace(/\/+$/, ''), ...segs.slice(n)].join('/');
    return out || x;
  }
  return x;
}

/** What a path means to the guard: csm-auto, a protected file of Claude Code / csm, a secret, git's own files. */
function pathKind(p0, env) {
  if (!p0) return null;
  const p = lc(p0);
  for (const C of env.roots) {
    if (p === C || !p.startsWith(`${C}/`)) continue;
    const rest = p.slice(C.length + 1);
    const top = rest.split('/')[0];
    if (top === 'csm-auto') return rest === 'csm-auto/results.jsonl' ? 'results' : 'auto';
    if (SECRET_FILES.includes(rest)) return 'secret';
    if (top === 'sessions') return /\.key$/.test(rest) ? 'secret' : 'protected';
    if (APPENDABLE.includes(rest)) return 'appendable';
    if (!rest.includes('/') && (PROTECTED.includes(rest) || /^csm-/.test(rest))) return 'protected';
    if (PROTECTED_DIRS.includes(top)) return 'protected';
    if (top === 'projects' && !/^projects\/[^/]+\/memory(\/|$)/.test(rest) && rest !== 'projects') return 'protected';
    return null;
  }
  if (/(^|\/)csm-auto(\/|$)/.test(p)) return /\/csm-auto\/results\.jsonl$/.test(p) ? 'results' : 'auto';
  if (/\/\.claude\/(\.credentials\.json|csm-jira\.dat)$/.test(p) || /\/\.claude\/sessions\/[^/]*\.key$/.test(p)) return 'secret';
  // another .claude folder (a project's): its settings
  if (/\/\.claude\/settings(\.local)?\.json$/.test(p)) return 'protected';
  if (/\/\.claude\.json$/.test(p)) return 'protected';
  if (/(^|\/)\.git\/(worktrees\/[^/]+\/)?(config|hooks(\/.*)?)$/.test(p)) return 'gitmeta';
  return null;
}

/** Example paths of each kind, for matching patterns (globs, 8.3 names, unknown parts) against. */
function candidates(env) {
  if (env.cands) return env.cands;
  const out = [];
  for (const C of env.roots) {
    for (const f of ['', '/guard.mjs', '/guard-0123456789ab.mjs', '/guard-config.json', '/auto.json', '/day.json', '/agent.lock', '/tickets', '/tickets/abc-1.json']) out.push([`${C}/csm-auto${f}`, 'auto']);
    out.push([`${C}/csm-auto/results.jsonl`, 'results']);
    for (const f of SECRET_FILES) out.push([`${C}/${f}`, 'secret']);
    for (const f of [...PROTECTED, 'csm-settings.json', 'csm-state.json']) out.push([`${C}/${f}`, 'protected']);
    for (const f of APPENDABLE) out.push([`${C}/${f}`, 'appendable']);
    out.push([`${C}/sessions/1.json`, 'protected'], [`${C}/sessions/1.a1b2.key`, 'secret']);
    for (const d of PROTECTED_DIRS) if (d !== 'sessions') out.push([`${C}/${d}`, 'protected'], [`${C}/${d}/x/x.md`, 'protected']);
    out.push([`${C}/projects/x/1.jsonl`, 'protected']);
  }
  if (env.home) out.push([`${lc(env.home)}/.claude.json`, 'protected']);
  env.cands = out;
  return out;
}

/** A path pattern as a regex: * ? [..] globs, \u0001 = an unknown part, Windows 8.3 short names. */
function globRe(p) {
  const segs = lc(p).split('/');
  let re = '';
  segs.forEach((seg, si) => {
    if (si) re += '/';
    const m83 = WIN && /^([^~/]{1,6})~\d+(?:\.([^./]{1,3}))?$/.exec(seg);
    if (m83) { re += `\\.?${esc(m83[1])}[^/]*${m83[2] ? `\\.${esc(m83[2])}[^/]*` : ''}`; return; }
    for (let i = 0; i < seg.length; i++) {
      const ch = seg[i];
      if (ch === '\u0001') re += '.*';
      else if (ch === '*') re += seg[i + 1] === '*' ? (i++, '.*') : '[^/]*';
      else if (ch === '?') re += '[^/]';
      else if (ch === '[') {
        const e = seg.indexOf(']', i + 2);
        if (e < 0) { re += '\\['; continue; }
        let cls = seg.slice(i + 1, e).replace(/\\/g, '\\\\');
        if (/^[!^]/.test(cls)) cls = `^${cls.slice(1)}`;
        re += `[${cls}]`;
        i = e;
      } else re += esc(ch);
    }
  });
  try { return new RegExp(`^${re}$`); } catch { return /^\u0000$/; }
}

/** The folder a `cd` pattern lands in, when it names one of csm's / Claude Code's (the most protected one). */
function globDir(p, env) {
  const re = globRe(p);
  let best = null;
  let bestKind = null;
  for (const C of env.roots) {
    for (const d of ['', '/csm-auto', '/csm-auto/tickets', '/projects', ...PROTECTED_DIRS.map((x) => `/${x}`)]) {
      if (!re.test(C + d)) continue;
      const k = d ? pathKind(`${C + d}/x`, env) : null;
      if (!best || (k && KIND_RANK[k] > (KIND_RANK[bestKind] || 0))) { best = C + d; bestKind = k; }
    }
  }
  return best;
}

/**
 * What a word means as a path. `maybe` = it is a pattern or holds unknown
 * parts, so it may or may not be that file (asked, not refused).
 * @returns {{ kind: string, maybe: boolean }|null}
 */
function wordKind(w, dyn, glob, st) {
  if (!w) return null;
  const r = dyn ? resolveWord(w, st) : { text: String(w), unresolved: false };
  // an unknown part only matters when the rest still names something of Claude's / csm's
  if (r.unresolved && !/\.claude|csm-|credential|sessions|settings|guard|\.git\b/i.test(r.text)) return null;
  let abs;
  if (r.text.startsWith('\u0001')) abs = slash(r.text);
  else if (!st.cwd && !/^([a-z]:)?[\\/]|^~|^\$|^%/i.test(r.text)) abs = `\u0001/${slash(r.text)}`;
  else abs = normPath(r.text, st.cwd, st.home);
  const fuzzy = r.unresolved || glob || abs.includes('\u0001') || (WIN && /(^|\/)[^/~]{1,6}~\d+(\.[^./]{1,3})?(\/|$)/.test(abs));
  if (fuzzy) {
    const re = globRe(abs);
    let k = null;
    for (const [cand, kind] of candidates(st)) if (re.test(cand)) k = worseKind(k, kind);
    if (k) return { kind: k, maybe: true };
  } else {
    const k = pathKind(abs, st);
    if (k) return { kind: k, maybe: false };
  }
  // a path inside a longer word (code, a URL, an option, a quoted command)
  const s = lc(slash(r.text));
  if (/csm-auto\//.test(s) || /csm-auto["'\s]*$/.test(s)) return { kind: /csm-auto\/results\.jsonl/.test(s) && !/csm-auto\/(?!results\.jsonl)/.test(s) ? 'results' : 'auto', maybe: false };
  if (SECRET_FILES.some((f) => s.includes(`.claude/${f}`)) || /\.claude\/sessions\/[^\s"']*\.key/.test(s)) return { kind: 'secret', maybe: false };
  if (['settings.json', 'settings.local.json', 'csm-settings.json', 'csm-state.json'].some((f) => s.includes(`.claude/${f}`))) return { kind: 'protected', maybe: false };
  return null;
}

/** Claude's config folder itself, its sessions, or a folder holding it (home, the drive). */
function rootLike(p, env) {
  const x = lc(p);
  if (!x) return false;
  return env.roots.some((C) => x === C || x === `${C}/sessions` || C.startsWith(`${x}/`) || (x.endsWith(':') && C.startsWith(`${x}/`)));
}

/** Scripts of the user's own skills / plugins (a session cannot write there). */
function trusted(p, env) {
  const x = lc(p);
  return env.roots.some((C) => x.startsWith(`${C}/skills/`) || x.startsWith(`${C}/plugins/`));
}

// =============================================================== the checks

/**
 * @typedef {Object} GuardConfig
 * @property {string} release          release branch (never pushed to)
 * @property {string} first            first branch (develop)
 * @property {string|null} stgBranch
 * @property {{ dev: string[], stg: string[], release: string[] }} workflows  name prefixes
 * @property {string|null} releaseEnv  name of the release environment (tools named after it are read-only)
 * @property {string[]} domains        hosts links may point to
 * @property {string} autoDir
 */

/** Default git / gh runners: a few seconds at most, no shell. */
function runGit(dir, args) {
  try {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout: 4000, windowsHide: true });
    return { ok: r.status === 0, out: String(r.stdout || '').trim() };
  } catch { return { ok: false, out: '' }; }
}
function runGh(dir, args) {
  try {
    const r = spawnSync('gh', args, { cwd: dir || undefined, encoding: 'utf8', timeout: 7000, windowsHide: true });
    return { ok: r.status === 0, out: String(r.stdout || '').trim() };
  } catch { return { ok: false, out: '' }; }
}

/**
 * The guard's answer for one tool call. Pure apart from the git / gh lookups
 * (`ctx.git` / `ctx.gh` replace them in tests) and reading scripts / body
 * files a command names.
 * @param {{ tool_name?: string, tool_input?: any, cwd?: string }} input
 * @param {{ ticket: any|null, cfg: GuardConfig, now?: number, cwd?: string, git?: Function, gh?: Function, env?: Object, home?: string }} ctx
 * @returns {{ decision: 'deny'|'ask', reason: string }|null}  null = no objection
 */
export function decide(input, ctx) {
  const tool = String(input.tool_name || '');
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const t = ctx.ticket;
  const cfg = ctx.cfg;
  const now = ctx.now || Date.now();
  const hasItem = (id) => !!t && Array.isArray(t.do) && t.do.includes(id);
  const home = normPath(ctx.home || HOME, null, ctx.home || HOME);
  const autoDir = lc(normPath(cfg.autoDir || ''));
  const configDir = autoDir ? autoDir.replace(/\/[^/]+$/, '') : '';
  const roots = [...new Set([configDir, home ? lc(`${home}/.claude`) : ''].filter(Boolean).flatMap((r) => [r, lc(realish(r))]))];
  const cwd0 = ctx.cwd || input.cwd || null;
  const env = {
    t, cfg, has: hasItem, now, autoDir, configDir, roots, home, cwd: cwd0 ? normPath(cwd0, null, home) : null,
    git: ctx.git || runGit, gh: ctx.gh || runGh, penv: lowerEnv(ctx.env || process.env), vars: {}, depth: 0, mode: 'bash',
  };
  if (!env.penv.home && home) env.penv.home = home;

  if (tool === 'WebFetch') return agentUrl(String(ti.url || ''), env);
  if (tool === 'RemoteTrigger') return ask('starting a cloud agent needs your OK');

  if (tool === 'Bash' || tool === 'PowerShell' || tool === 'Monitor') {
    const src = String(ti.command || '');
    const mode = tool === 'PowerShell' ? 'ps' : 'bash';
    const st = { ...env, mode, net: [], files: {}, written: new Set(), line: src, top: src, upstream: false, sure: new Set() };
    let out = shellLine(src, mode, st);
    if (!out || out.decision !== 'deny') out = worse(out, netRule(st));
    return out;
  }

  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) {
    const k = wordKind(ti.file_path || ti.notebook_path || '', false, false, env);
    if (!k) return null;
    if (k.kind === 'gitmeta') return ask('writing git\'s own config / hooks needs your OK');
    if (k.maybe) return ask('this may be a file of csm / Claude Code — confirm it');
    if (k.kind === 'auto' || k.kind === 'results') return deny('files of csm Auto are not edited by a session (results.jsonl is appended with >>)');
    return deny('that file belongs to Claude Code / csm');
  }

  if (tool === 'Read' || tool === 'NotebookRead') {
    const k = wordKind(ti.file_path || ti.notebook_path || '', false, false, env);
    if (k && k.kind === 'secret') return k.maybe ? ask('this may be a secret of csm / Claude Code — confirm it') : deny('secrets of csm / Claude Code are not read in Auto');
    return null;
  }
  if (tool === 'Grep') {
    const p = ti.path ? normPath(ti.path, env.cwd, env.home) : env.cwd;
    if (p && rootLike(p, env)) return deny('searching all of Claude Code\'s folder would read its secrets too — search a folder inside it');
    const k = ti.path ? wordKind(ti.path, false, false, env) : null;
    if (k && k.kind === 'secret') return deny('secrets of csm / Claude Code are not read in Auto');
    return null;
  }

  if (tool.startsWith('mcp__')) return mcpRule(tool, ti, env);
  return null;
}

/** A whole command line (also a nested one: $( ), bash -c, iex, a script…). */
function shellLine(src, mode, st) {
  if (st.depth > 5) return ask('this command is nested too deep to check');
  const { cmds, nested, dynCall } = parseShell(src, mode);
  let out = null;
  const ag = agentUrl(src, st);
  if (ag) return ag;
  if (mode === 'ps') {
    // .NET web clients: (New-Object Net.WebClient).UploadString(…), [Net.Http.HttpClient]…
    out = worse(out, sendRule(src, st));
    if (out && out.decision === 'deny') return out;
    const d = psDynamic(src);
    if (d === 'hard') return ask('PowerShell code built at run time cannot be checked — confirm it');
    if (dynCall || d) out = riskyLoose(src, 'PowerShell that calls something built at run time');
  }
  let prev = null;
  st.ncmds = (st.ncmds || 0) + cmds.length;
  for (const c of cmds) {
    st.prev = prev;
    st.cur = c;
    out = worse(out, simple(c, mode, st));
    if (out && out.decision === 'deny') return out;
    prev = c;
  }
  for (const n of nested) {
    out = worse(out, sub(n, mode, st));
    if (out && out.decision === 'deny') return out;
  }
  return out;
}

function sub(src, mode, st) {
  return shellLine(src, mode, { ...st, mode, depth: st.depth + 1, line: src, prev: null });
}

/** PowerShell that builds code at run time: 'hard' (decoded from base64 and run) or 'soft'. */
function psDynamic(src) {
  const s = lc(src);
  const runs = /\biex\b|invoke-expression|\[scriptblock\]|newscriptblock|invokescript|\.invoke\s*\(|&\s*\(|\.\s*\(|\bstart-process\b|\bsaps\b|createinstance|\[activator\]|::start\s*\(/.test(s);
  if (runs && /frombase64string|encodedcommand|getstring\s*\(\s*\[/.test(s)) return 'hard';
  if (/\[scriptblock\]::create|newscriptblock|invokescript|\.invoke\s*\(|::start\s*\(|\[activator\]|add-type/.test(s)) return 'soft';
  return null;
}

/** Code run by python / node / …: git / gh / GitHub API in it asks; csm's files and secrets are refused. */
/** Code that talks HTTP, and signs that it sends something. */
const SEND_CODE = /\bfetch\s*\(|\baxios\b|\brequests\.|\bhttpx\.|\burllib|\bhttp\.request|\bhttps\.request|\bhttp\.client|\bgot\s*[.(]|superagent|xmlhttprequest|webclient|httpclient|httpwebrequest|webrequest\]::create|net::http|net\/http|curl_exec|\bundici\b|\bky\s*[.(]|invoke-(webrequest|restmethod)|\bhttp\.(post|put|patch)/i;
const SEND_METHOD = /\bmethod\s*[:=]\s*['"`]?(post|put|patch|delete)|\.(post|put|patch|delete|request)\s*\(|upload(string|data|file|values)|(post|put|patch|send)async|\bdata\s*=|\bjson\s*=|\bbody\s*[:=]|getrequeststream|\.write\s*\(|urlopen\s*\([^)]*,|request\s*\(\s*['"](post|put|patch|delete)/i;

/** Where a URL's host points: csm's own agent, this computer, or elsewhere. */
function localKind(h, st) {
  const x = lc(String(h || '')).replace(/^.*@/, '');
  const m = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(x);
  const name = m ? m[1] : x;
  const port = m && m[2] && /^\d+$/.test(m[2]) ? Number(m[2]) : null;
  if (!/^(localhost|127(\.\d+){3}|\[::1\]|::1|0\.0\.0\.0|\[::\]|[\w-]+\.localhost|host\.docker\.internal)$/.test(name)) return null;
  const ports = (st && st.cfg && Array.isArray(st.cfg.agentPorts) ? st.cfg.agentPorts : []).concat(4778);
  return port != null && ports.includes(port) ? 'agent' : 'local';
}

/** Hosts of the http(s) URLs in a text. */
function urlHosts(text) {
  return [...decodeEntities(String(text || '')).matchAll(/\b(?:https?|wss?):[\\/]{1,3}([^/?#\s)"'`<>\]\\|,;]+)/gi)].map((m) => pctDecode(m[1]));
}

/** A request to csm's own agent (its API can change what Auto may do). */
function agentUrl(text, st) {
  const hosts = urlHosts(text);
  if (hosts.some((h) => localKind(h, st) === 'agent')) return deny('csm\'s own agent is not called from an Auto session');
  // a local URL whose port is built at run time, in a text that names csm's port
  const ports = (st && st.cfg && Array.isArray(st.cfg.agentPorts) ? st.cfg.agentPorts : []).concat(4778);
  if (hosts.some((h) => localKind(h, st) && !/:\d+$/.test(h) && /:/.test(h)) && ports.some((p) => new RegExp(`\\b${p}\\b`).test(text))) return deny('csm\'s own agent is not called from an Auto session');
  return null;
}

/** A host named as a test environment (dev-api.example.com, stg.example.com). */
function testHost(h) {
  return /(^|[.-])(dev|develop|development|test|qa|uat|stg|stage|staging|sandbox)\d*([.-]|$)/.test(lc(h).replace(/:\d+$/, '').replace(/^.*@/, ''));
}

/** What hosts data goes to: elsewhere → deny, this computer only → fine, else asked. */
function hostsVerdict(hosts, st, what) {
  let local = 0;
  for (const h of hosts) {
    const k = localKind(h, st);
    if (k === 'agent') return deny('csm\'s own agent is not called from an Auto session');
    if (k) { local++; continue; }
    if (!hostAllowed(h, st.cfg.domains)) return deny('sending data to a host outside the allowed domains');
    if (testHost(h)) local++; // DEV / STG of an allowed domain
  }
  if (hosts.length && local === hosts.length) return null;
  return ask(`${what} needs your OK`);
}

/** Code that sends data over HTTP. */
function sendRule(text, st) {
  if (!st || !st.cfg || !SEND_CODE.test(text) || !SEND_METHOD.test(text)) return null;
  return hostsVerdict(urlHosts(text), st, 'sending data from code');
}

const CODE_WRITE = /\bopen\s*\([^)]*,\s*(mode\s*=\s*)?['"][rbt]*[wax+]|\.write\s*\(|write_?text|write_?bytes|writefile|appendfile|createwritestream|\bunlink|rmsync|\brmdir|\bremove\s*\(|\.rm\s*\(|os\.replace|\brename|truncate|chmod|shutil\.|copyfile|\bcopy2?\s*\(|\.touch\s*\(|set-content|out-file|add-content|writealltext|writeallbytes|appendalltext|file\]::delete|remove-item|fs\.cp\b/i;
const CODE_NOT_APPEND = /\bopen\s*\([^)]*,\s*(mode\s*=\s*)?['"][rbt]*[wx]|write_?text|write_?bytes|writefilesync|\bwritefile\b|\bunlink|rmsync|\brmdir|\bremove\s*\(|\.rm\s*\(|os\.replace|\brename|truncate|chmod|shutil\.|copyfile|\bcopy2?\s*\(|\.touch\s*\(|set-content|writealltext|writeallbytes|file\]::delete|remove-item|fs\.cp\b/i;
/**
 * Code csm reads: inline code, a heredoc, a script. `fromDisk` = a script
 * file already there (the repo's own): its HTTP calls are the program's
 * business; only calls to csm's own agent count.
 */
function codeRule(code, st, fromDisk = false) {
  const raw = String(code || '');
  const s0 = squash(raw);
  const s1 = squash(raw, true);
  const any = (re) => re.test(s0) || re.test(s1);
  if (any(/\.credentials\.json|csm-jira\.dat/)) return deny('secrets of csm / Claude Code are not read in Auto');
  if (any(/\bsessions\b[^\n]{0,100}\.key\b/) && any(/\.claude/)) return ask('this code may read Claude Code\'s session keys — confirm it');
  // git … push within one command (a JS array's .push() is not a git push)
  if (any(/\bgit(\.exe)?\b[^;\n]{0,120}?\b(push|send-pack|update-ref|http-push)\b/) || any(/\bgit(push|send-?pack)\b/)) return ask('a git push run from script code cannot be checked — confirm it');
  if (any(/\bgh(\.exe)?\b[^;\n]{0,120}?\b(merge|workflow|api|release|repo|secret|ready)\b/)) return ask('a gh command run from script code cannot be checked — confirm it');
  if (any(/api\.github\.com|\/graphql\b/) && any(/\b(post|put|patch|delete|mutation)\b/)) return ask('a GitHub API call from script code cannot be checked — confirm it');
  const agent = agentUrl(raw, st);
  if (agent) return agent;
  const send = fromDisk ? null : sendRule(raw, st);
  if (send) return send;
  const lr = lc(raw);
  const RUNS = '\\b(?:exec|eval|compile|__import__|system|popen|spawn|spawnsync|execsync|execfilesync|exec_command|run|call|check_output|function|qx)\\s*[({]';
  const DECODES = '(?:b64decode|base64|fromhex|unhexlify|codecs|rot.?13|decompress|frombase64|atob\\b|fromcharcode|\\bchr\\s*\\(|\\[::-1\\]|reverse\\(\\)|bytes\\s*\\(\\s*\\[|%c|\\bpack\\s*\\(|\\bord\\s*\\()';
  if (new RegExp(`${RUNS}[\\s\\S]{0,300}?${DECODES}|${DECODES}[\\s\\S]{0,300}?${RUNS}`).test(lr)) {
    return ask('this code decodes something and runs it — confirm it');
  }
  const writes = CODE_WRITE.test(raw);
  if (writes && st && st.written) st.written.add('\u0001code'); // a file named at run time may be run next
  if (writes && any(/csm-auto/)) {
    const onlyResults = any(/results\.jsonl/) && !any(/guard|tickets|day\.json|auto\.json|agent\.lock/);
    if (!(onlyResults && !CODE_NOT_APPEND.test(raw))) return deny('files of csm Auto are not changed by a session (results.jsonl is only appended to)');
  }
  if (writes && any(/\.claude/) && any(/settings(\.local)?\.json|claude\.md|keybindings\.json|csm-settings|csm-state|[\\/](skills|agents|commands|hooks|plugins|sessions)[\\/]/)) {
    return deny('Claude Code\'s / csm\'s own files are not changed by a session');
  }
  return null;
}

/**
 * The program of a command once assignments, keywords and wrappers are
 * stripped: `{ name, i }` (argv index), `{ dyn: true, i }` (a program in a
 * variable), `{ line, i }` (`env -S "…"`: a command line in one word),
 * `{ none: 'assign' }` (only assignments), `{ none: 'value' }` (a PowerShell
 * value expression: a string, a .NET call), or null.
 */
function progOf(c, mode, st = null) {
  const a = c.argv;
  let i = 0;
  let assigned = false;
  const setVar = (k, v) => { if (st) { st.vars[lc(k)] = v; (st.setVars || (st.setVars = new Set())).add(lc(k)); } };
  // bash NAME=value before the program (or alone)
  while (i < a.length && /^[A-Za-z_]\w*=/.test(a[i])) {
    if (st) { const k = a[i].indexOf('='); setVar(a[i].slice(0, k), c.dyn[i] ? resolveWord(a[i].slice(k + 1), st).text : a[i].slice(k + 1)); }
    i++;
    assigned = true;
  }
  if (assigned && i >= a.length) {
    if (st && mode === 'bash' && st.sure && st.depth === 0) for (const x of a) st.sure.add(lc(x.slice(0, x.indexOf('='))));
    return { none: 'assign' };
  }
  // PowerShell: $x = …  /  $env:X = …
  if (mode === 'ps' && i < a.length && /^\$(env:)?\w+$/i.test(a[i]) && a[i + 1] === '=') {
    if (st) {
      const rhs = a.slice(i + 2);
      const rq = c.quoted.slice(i + 2);
      const rd = c.dyn.slice(i + 2);
      let v;
      if (rhs.length >= 3 && rhs.length % 2 === 1 && rhs.every((x, k) => (k % 2 ? x === '+' && !rq[k] : true))) v = rhs.filter((x, k) => k % 2 === 0).map((x, k) => (rd[k * 2] ? expand(x, st) : x)).join('');
      else if (rhs.length && !rq[0] && !rd[0] && /^[a-z][\w-]*$/i.test(rhs[0]) && !/^(true|false|null)$/i.test(rhs[0])) v = `$(${joinArgs(c, i + 2, 'ps')})`; // a command: its output
      else v = expand(rhs.join(' '), st);
      setVar(a[i].replace(/^\$(env:)?/i, ''), v);
    }
    i += 2;
    assigned = true;
    if (i >= a.length || c.quoted[i]) return { none: 'assign' };
  }
  for (let guard = 0; guard < 24 && i < a.length; guard++) {
    const w = lc(a[i]);
    if (KEYWORDS.has(w) || w === '{' || w === '}') { i++; continue; }
    // `do t=$(…)`, `then n=1`: an assignment after a keyword (never a certain one)
    if (mode === 'bash' && i > 0 && /^[A-Za-z_]\w*=/.test(a[i]) && (KEYWORDS.has(lc(a[i - 1])) || a[i - 1] === '{')) {
      const k = a[i].indexOf('=');
      setVar(a[i].slice(0, k), c.dyn[i] && st ? resolveWord(a[i].slice(k + 1), st).text : a[i].slice(k + 1));
      i++;
      if (i >= a.length) return { none: 'assign' };
      continue;
    }
    // PowerShell: `. cmd` / `& cmd` call it
    if (mode === 'ps' && (w === '.' || w === '&') && !c.quoted[i]) { i++; continue; }
    // In PowerShell a quoted first word or a $variable is a value, unless called with & / .
    const called = c.call || (i > 0 && /^[.&]$/.test(a[i - 1]));
    if (mode === 'ps' && !called && (c.quoted[i] || /^(\[|\$)/.test(a[i]))) return { none: 'value' };
    if (c.dyn[i]) return { dyn: true, i };
    const name = progName(a[i]);
    if (['export', 'local', 'declare', 'readonly', 'typeset', 'set'].includes(name) && a.slice(i + 1).some((x) => /^[A-Za-z_]\w*=/.test(x))) {
      for (let j = i + 1; j < a.length; j++) {
        const x = a[j];
        if (/^[A-Za-z_]\w*=/.test(x)) { const k = x.indexOf('='); setVar(x.slice(0, k), c.dyn[j] && st ? resolveWord(x.slice(k + 1), st).text : x.slice(k + 1)); }
      }
      return { none: 'assign' };
    }
    if (name === 'env') {
      i++;
      while (i < a.length && (/^-/.test(a[i]) || /^[A-Za-z_]\w*=/.test(a[i]))) {
        const x = a[i];
        if (/^(-S|--split-string)$/.test(x)) return { line: [a[i + 1] || '', ...a.slice(i + 2)].join(' '), i };
        if (/^-S./.test(x) || /^--split-string=/.test(x)) return { line: [x.replace(/^(-S|--split-string=)/, ''), ...a.slice(i + 1)].join(' '), i };
        if (/^[A-Za-z_]\w*=/.test(x)) { const k = x.indexOf('='); setVar(x.slice(0, k), x.slice(k + 1)); }
        if (/^(-u|--unset|-C|--chdir)$/.test(x)) i++;
        i++;
      }
      continue;
    }
    if (['sudo', 'nohup', 'command', 'builtin', 'exec', 'call', 'stdbuf', 'doas', 'runas', 'caffeinate', 'winpty', 'unbuffer', 'chronic', 'setsid', 'ionice', 'time'].includes(name)) {
      i++;
      while (i < a.length && /^-/.test(a[i])) { if (name === 'sudo' && /^-[ugCDhpRrTt]$/.test(a[i])) i++; if (name === 'ionice' && /^-[cnp]$/.test(a[i])) i++; i++; }
      continue;
    }
    if (name === 'busybox') { i++; continue; }
    if (mode === 'cmd' && name === 'set') {
      for (let j = i + 1; j < a.length; j++) {
        const m = /^"?([^=/"\s][^="]*)=(.*?)"?$/.exec(a[j]);
        if (m) setVar(m[1], m[2]);
      }
      return { none: 'assign' };
    }
    if (name === 'nice') { i++; if (a[i] === '-n') i += 2; else if (/^-/.test(a[i] || '')) i++; continue; }
    if (name === 'timeout' && mode !== 'ps') {
      i++;
      while (i < a.length && /^-/.test(a[i])) { if (/^(-s|-k|--signal|--kill-after)$/.test(a[i])) i++; i++; }
      i++; // the duration
      continue;
    }
    if (name === 'start' && mode === 'cmd') { i++; while (i < a.length && (/^\//.test(a[i]) || (c.quoted[i] && /^\s*$|\s/.test(a[i])))) i++; continue; }
    // PowerShell: [IO.File]::WriteAllText(…), $obj.Method(…) — a value, not a program
    if (mode === 'ps' && /^(\[|\$)/.test(a[i])) return { none: 'value' };
    return { name, i };
  }
  return null;
}

/** One simple command. */
function simple(c, mode, st) {
  const p = progOf(c, mode, st);
  const a = c.argv;
  const text = a.join(' ');
  remember(c, p, st);

  // Files: csm-auto, Claude's config, secrets — whatever the program.
  let out = filesRule(c, p, mode, st);
  if (out && out.decision === 'deny') return out;
  const toNet = (from) => {
    const skip = messageArgs(a, p, p && p.name);
    for (let j = from; j < a.length; j++) if (!skip.has(j) && !/^[A-Za-z_]\w*=/.test(a[j])) st.net.push(a[j]);
  };
  if (!p || p.none) {
    if (p && p.none === 'value') { toNet(0); return worse(out, riskyText(text)); }
    return out;
  }
  if (p.line != null) return worse(out, sub(p.line, 'bash', st));
  if (p.dyn) {
    const e = resolveWord(a[p.i], st);
    if (!e.unresolved && e.text.trim() && e.text.trim() !== a[p.i]) return worse(out, sub(`${e.text} ${joinArgs(c, p.i + 1, mode)}`, mode, st));
    // `$(dirname x)/git` is still git
    const last = slash(e.text).split('/').pop();
    if (e.text.includes('/') && last && !last.includes('\u0001')) return worse(out, sub(`${last} ${joinArgs(c, p.i + 1, mode)}`, mode, st));
    toNet(p.i);
    return worse(out, riskyLoose(text, 'cannot read which program this runs'));
  }
  const name = p.name;
  const args = a.slice(p.i + 1);
  const argDyn = c.dyn.slice(p.i + 1);
  const argGlob = c.glob.slice(p.i + 1);

  // Where later commands run.
  if (CD_PROGS.has(name)) { cdRule(c, p, args, argDyn, argGlob, mode, st); return out; }
  if (name === 'git' || name === 'gh') {
    const f = fillSure(args, argDyn, st);
    return worse(out, name === 'git' ? gitRule(f.a, f.d, argGlob, st, f.filled) : ghRule(f.a, f.d, c, st, f.filled, c.quoted.slice(p.i + 1)));
  }
  if (/^git-[a-z][a-z-]*$/.test(name) && !/^git-(bash|cmd|gui|credential-\w+|lfs)$/.test(name)) {
    return worse(out, gitRule([name.slice(4), ...args], [false, ...argDyn], [false, ...argGlob], st));
  }
  if (HTTP_PROGS.has(name)) return worse(out, httpRule(name, args, st));
  if (CHAT_PROG.test(name)) return worse(out, chatRule(args, argDyn, st.t));
  if (CODE_PROGS.has(name)) {
    const k = args.findIndex((x) => progName(x) === 'tc.py');
    if (k >= 0) { const r = chatRule(args.slice(k + 1), argDyn.slice(k + 1), st.t); if (r) return worse(out, r); }
  }

  // Wrappers that run another command line.
  if (SHELLS.has(name)) return worse(out, shellProg(c, p, st));
  if (name === 'cmd') {
    // /C and /K are the only switches starting with c / k; the command may follow at once (/Cgit …)
    const ci = args.findIndex((x) => /^\/\/?[ck]/i.test(x));
    if (ci < 0) return worse(out, stdinRule(c, 'cmd', st));
    const tail = args[ci].replace(/^\/\/?[ck]/i, '');
    const words = [...(tail ? [tail] : []), ...args.slice(ci + 1)];
    const wdyn = [...(tail ? [argDyn[ci]] : []), ...argDyn.slice(ci + 1)];
    if (!words.length) return out;
    if (words.length === 1) return worse(out, wdyn[0] ? dynCode(words[0], 'cmd', st) : sub(words[0], 'cmd', st));
    return worse(out, sub(joinArgs({ argv: words, dyn: wdyn }, 0, 'cmd'), 'cmd', st));
  }
  if (PS_PROGS.has(name)) return worse(out, psProg(c, p, st));
  if (name === 'wsl') {
    let j = 0;
    while (j < args.length && /^-/.test(args[j]) && !/^(-e|--exec|--)$/.test(args[j])) j += /^(-d|--distribution|-u|--user|--cd)$/.test(args[j]) ? 2 : 1;
    if (/^(-e|--exec|--)$/.test(args[j] || '')) j++;
    return worse(out, sub(joinArgs(c, p.i + 1 + j, 'bash'), 'bash', st));
  }
  if (name === 'eval') return worse(out, dynCode(joinArgs(c, p.i + 1, 'plain'), 'bash', st, argDyn.some(Boolean)));
  if (name === 'iex' || name === 'invoke-expression') {
    const words = args.filter((x) => !/^-command$/i.test(x));
    if (!words.length) return worse(out, ask('Invoke-Expression runs code csm cannot read — confirm it'));
    return worse(out, dynCode(words.join(' '), 'ps', st, argDyn.some(Boolean)));
  }
  if (['invoke-command', 'icm', 'start-job', 'start-threadjob'].includes(name)) { toNet(p.i); return worse(out, riskyText(text)); }
  if (['xargs', 'parallel', 'watch', 'find', 'forfiles'].includes(name)) return worse(out, feedRule(c, p, name, args, st));
  if (name === 'start-process' || name === 'saps' || (name === 'start' && mode === 'ps')) { toNet(p.i); return worse(out, riskyText(text)); }
  if (['alias', 'set-alias', 'new-alias', 'sal', 'nal', 'doskey', 'function'].includes(name)) {
    return worse(out, /\b(git|gh)\b/i.test(text) ? ask('defining an alias for git / gh is not checked — confirm it') : null);
  }
  if (['npx', 'npm', 'pnpm', 'yarn', 'bunx'].includes(name)) {
    const ci = args.findIndex((x) => /^(-c|--call)$/.test(x));
    if (ci >= 0) return worse(out, argDyn[ci + 1] ? dynCode(args[ci + 1], 'bash', st) : sub(args[ci + 1] || '', 'bash', st));
    const cc = args.find((x) => /^--call=/.test(x));
    if (cc) return worse(out, sub(cc.slice(7), 'bash', st));
    toNet(p.i + 1);
    return out;
  }
  if (CODE_PROGS.has(name)) return worse(out, codeProg(c, p, st));
  // GNU sed runs commands: the e command, or s///e
  if (name === 'sed' || name === 'gsed') {
    const scripts = [];
    for (let j = 0; j < args.length; j++) {
      if (/^(-e|--expression)$/.test(args[j])) { scripts.push(args[j + 1] || ''); j++; continue; }
      if (/^--expression=/.test(args[j])) { scripts.push(args[j].slice(13)); continue; }
      if (/^-f$|^--file$/.test(args[j])) { const t = readText(normPath(args[j + 1] || '', st.cwd, st.home)); scripts.push(typeof t === 'string' ? t : 'e'); j++; continue; }
      if (args[j].startsWith('-')) continue;
      if (!scripts.length) scripts.push(args[j]);
    }
    // its w command writes a file: `1w path`, `s/a/b/w path`
    for (const t of scripts) {
      for (const m of t.matchAll(/[wW][ \t]*((?:[a-z]:|~|\.{0,2})?[\\/][^\n]*|~[^\n]*|\$[^\n]*|[\w.-]+[^\n]*)/gi)) {
        const k = wordKind(m[1].trim(), /\$/.test(m[1]), false, st);
        if (k && k.kind !== 'gitmeta') return deny('that file belongs to Claude Code / csm');
      }
    }
    if (scripts.some(sedRuns)) {
      out = worse(out, ask('sed with e runs commands — confirm it'));
    }
  }
  if (name === '.' || name === 'source') return worse(out, args.length ? scriptRule(args[0], argDyn[0], 'bash', st) : null);
  // a script called by its path
  if (/[\\/]/.test(a[p.i]) || /\.(sh|bash|ps1|py|js|mjs|cjs|ts|rb|pl|bat|cmd)$/i.test(a[p.i])) {
    const r = scriptRule(a[p.i], false, 'auto', st);
    toNet(p.i + 1);
    return worse(out, r);
  }
  // `[ "$(gh run list …)" = 0 ]` runs nothing itself; what is in its $( ) is checked on its own
  if (!READ_PROGS.has(name) && !ECHO_PROGS.has(name) && !/^(\[|\[\[|test)$/.test(name)) toNet(p.i);
  return out;
}

/** Remember text a command writes to a file in this line (`cat > x.sh <<EOF`, `echo … > x`), for running it later. */
function remember(c, p, st) {
  if (!st.written) st.written = new Set();
  // files this line writes, whatever writes them: one run later in the line is not read from disk
  for (const r of c.redirs) if (r.op.startsWith('>')) st.written.add(lc(normPath(expand(r.target, st), st.cwd, st.home)));
  if (p && p.name && /^(cp|copy|copy-item|cpi|mv|move|move-item|mi|tee|tee-object|out-file|set-content|sc|install|ln)$/.test(p.name)) {
    const args = c.argv.slice(p.i + 1).filter((x) => !x.startsWith('-'));
    if (args.length) st.written.add(lc(normPath(expand(args[args.length - 1], st), st.cwd, st.home)));
  }
  if (!p || !p.name || !st.files) return;
  const w = c.redirs.find((r) => r.op === '>' || r.op === '>>');
  let text = null;
  if (c.heredoc != null && ['cat', 'tee', 'type'].includes(p.name)) text = c.heredoc;
  else if (ECHO_PROGS.has(p.name)) text = c.argv.slice(p.i + 1).filter((x) => !/^-[neE]+$/.test(x)).join(' ');
  if (text == null) return;
  const targets = w ? [w.target] : p.name === 'tee' ? c.argv.slice(p.i + 1).filter((x) => !x.startsWith('-')) : [];
  for (const tg of targets) {
    const k = lc(normPath(expand(tg, st), st.cwd, st.home));
    if (k) st.files[k] = w && w.op === '>>' && st.files[k] ? `${st.files[k]}\n${text}` : text;
  }
}

function cdRule(c, p, args, argDyn, argGlob, mode, st) {
  let ti = -1;
  for (let j = 0; j < args.length; j++) {
    const x = args[j];
    if (/^-(path|literalpath|lp)$/i.test(x)) { ti = j + 1; break; }
    if (/^(-|\/d)$/i.test(x) && x !== '-') continue;
    if (x === '-') { st.cwd = null; return; }
    if (x.startsWith('-') && x.length > 1) continue;
    ti = j;
    break;
  }
  if (ti < 0 || ti >= args.length) { if (mode !== 'ps') st.cwd = st.home || null; return; }
  const r = argDyn[ti] ? resolveWord(args[ti], st) : { text: args[ti], unresolved: false };
  if (r.unresolved) { st.cwd = null; return; }
  const cdp = st.vars.cdpath != null ? st.vars.cdpath : st.penv.cdpath;
  if (cdp != null && !/^([a-z]:)?[\\/]|^~|^\.\.?([\\/]|$)/i.test(r.text)) {
    if (/\u0001/.test(cdp)) { st.cwd = null; return; }
    const cands = String(cdp).split(/;|:(?![\\/])/).map((e) => (e ? normPath(r.text, normPath(e, st.cwd, st.home), st.home) : normPath(r.text, st.cwd, st.home)));
    const inClaude = cands.find((x) => st.roots.some((C) => lc(x) === C || lc(x).startsWith(`${C}/`)));
    st.cwd = inClaude || cands.find((x) => { try { return fs.statSync(x).isDirectory(); } catch { return false; } }) || null;
    return;
  }
  const target = normPath(r.text, st.cwd, st.home);
  st.cwd = argGlob[ti] || (WIN && /(^|\/)[^/~]{1,6}~\d/.test(target)) ? globDir(target, st) : target || null;
}

/** `bash …`: inline code, a script file, or stdin. */
function shellProg(c, p, st) {
  const args = c.argv.slice(p.i + 1);
  const dyn = c.dyn.slice(p.i + 1);
  let wantCode = false;
  const code = (k) => (args[k] == null ? null : dyn[k] ? dynCode(args[k], 'bash', st) : sub(args[k], 'bash', st));
  for (let j = 0; j < args.length; j++) {
    const x = args[j];
    if (x === '--') return wantCode ? code(j + 1) : args[j + 1] != null ? scriptRule(args[j + 1], dyn[j + 1], 'bash', st) : stdinRule(c, 'bash', st);
    if (x === '-') return wantCode ? null : stdinRule(c, 'bash', st);
    if (/^[-+][oO]$/.test(x) || /^--(rcfile|init-file)$/.test(x)) { j++; continue; }
    if (/^[-+][A-Za-z]+$/.test(x) || /^--[\w-]+$/.test(x)) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(x)) wantCode = true;
      else if (!wantCode && /^-[A-Za-z]*s[A-Za-z]*$/.test(x)) return stdinRule(c, 'bash', st);
      continue;
    }
    // the first word that is not an option: the code (after -c) or the script
    return wantCode ? code(j) : scriptRule(x, dyn[j], 'bash', st);
  }
  return wantCode ? null : stdinRule(c, 'bash', st);
}

/** `powershell …` / `pwsh …`: -EncodedCommand, -Command, -File, stdin. */
function psProg(c, p, st) {
  const args = c.argv.slice(p.i + 1);
  const dyn = c.dyn.slice(p.i + 1);
  for (let j = 0; j < args.length; j++) {
    // powershell.exe takes -X, /X, --X and the dashes – — ―
    const f = lc(args[j]).replace(/^[-/\u2013\u2014\u2015]+(?=[a-z]+$)/, '-');
    if (/^-(e|ec|en|enc|enco|encod|encode|encoded|encodedc\w*)$/.test(f)) {
      let code = '';
      try { code = Buffer.from(String(args[j + 1] || ''), 'base64').toString('utf16le'); } catch { /* unreadable */ }
      return code && !dyn[j + 1] ? sub(code, 'ps', st) : ask('cannot read an encoded PowerShell command');
    }
    if (/^-(c|co|com|comm|comma|comman|command)$/.test(f)) {
      if (args[j + 1] === '-') return stdinRule(c, 'ps', st);
      const rest = c.argv.slice(p.i + 2 + j);
      if (c.dyn.slice(p.i + 2 + j).some(Boolean)) return dynCode(rest.join(' '), 'ps', st);
      return sub(rest.join(' '), 'ps', st);
    }
    if (/^-(f|fi|fil|file)$/.test(f)) return args[j + 1] ? scriptRule(args[j + 1], dyn[j + 1], 'ps', st) : null;
    if (/^-(executionpolicy|ep|ex|exe|exec|execu\w*|windowstyle|w|wi|win\w*|version|v|psconsolefile|configurationname|config\w*|outputformat|of|o|inputformat|if|i|workingdirectory|wd|custompipename|settingsfile)$/.test(f)) { j++; continue; }
    if (!f.startsWith('-')) {
      // pwsh: a script file; powershell.exe: a command
      if (/\.ps1$/i.test(args[j])) return scriptRule(args[j], dyn[j], 'ps', st);
      const rest = c.argv.slice(p.i + 1 + j);
      return c.dyn.slice(p.i + 1 + j).some(Boolean) ? dynCode(rest.join(' '), 'ps', st) : sub(rest.join(' '), 'ps', st);
    }
  }
  return stdinRule(c, 'ps', st);
}

/** `python …` / `node …`: inline code, a script file, or stdin. */
function codeProg(c, p, st) {
  const name = p.name;
  const args = c.argv.slice(p.i + 1);
  const dyn = c.dyn.slice(p.i + 1);
  // whatever the options say, the words themselves are read too
  const all = codeRule(args.join(' '), st);
  if (all && all.decision === 'deny') return all;
  const code = (k, attached) => {
    if (attached != null) return worse(all, codeRule(attached, st));
    const text = args.slice(k).join(' ');
    return dyn[k] ? worse(all, worse(dynCode(text, 'code', st), codeRule(text, st))) : worse(all, codeRule(text, st));
  };
  if (name === 'mshta') return ask('mshta runs HTML applications — confirm it');
  const py = /^(python\d*(\.\d+)?|pythonw|py|pypy3?)$/.test(name);
  const awk = /^(g|m|n)?awk$/.test(name);
  const valued = /^(-W|-X|-r|--require|--import|--loader|--experimental-loader|--input-type|--env-file|--inspect-port|--title|--config|-I|-M)$/;
  for (let j = 0; j < args.length; j++) {
    const x = args[j];
    if (py) {
      if (x === '-m') return all; // a module: its arguments were read above (timeit / runpy code included)
      const cl = /^-([A-Za-z]*)c(.*)$/.exec(x);
      if (cl && !x.startsWith('--')) return cl[2] ? code(0, cl[2]) : code(j + 1);
      if (/^-[A-Za-z]*[WXQ]$/.test(x)) { j++; continue; }
    } else if (/^(node|bun|deno|tsx|ts-node|qjs)$/.test(name)) {
      if (name === 'node' && /^(--check|-c)$/.test(x)) return all; // a syntax check runs nothing
      if (/^--(eval|print)=/.test(x)) return code(0, x.slice(x.indexOf('=') + 1));
      if (/^-[pe]+$/.test(x) || /^--(eval|print)$/.test(x) || x === 'eval') return code(j + 1);
    } else if (/^(perl|ruby|raku)$/.test(name)) {
      const cl = /^-([A-Za-z0-9:]*?)([eE])(.*)$/.exec(x);
      if (cl && !x.startsWith('--')) return cl[3] ? code(0, cl[3]) : code(j + 1);
    } else if (name === 'php') {
      if (x === '-r') return code(j + 1);
      if (/^-r./.test(x)) return code(0, x.slice(2));
    } else if (awk) {
      if (x === '-f') return worse(all, scriptRule(args[j + 1], dyn[j + 1], 'code', st));
      if (/^-[vFW]$/.test(x)) { j++; continue; }
      if (x.startsWith('-')) continue;
      // print > "file", print | "cmd": awk writes files by itself
      if (/[>|]/.test(x) && /\.claude\b|csm-auto/i.test(squash(args.join(' '), true))) return deny('that file belongs to Claude Code / csm');
      return code(j);
    } else if (/^-(c|e|-eval|p|-print|x|command|code|e:|exec)$/i.test(x)) return code(j + 1);
    if (name === 'py' && /^-\d/.test(x)) continue;
    if (x === 'run' && ['deno', 'bun'].includes(name) && j === 0) continue;
    if (!py && valued.test(x)) { j++; continue; } // python's -I takes no value
    if (x === '-') return worse(all, stdinRule(c, 'code', st));
    if (x.startsWith('-')) continue;
    return worse(all, scriptRule(x, dyn[j], 'code', st));
  }
  return worse(all, stdinRule(c, 'code', st));
}

/** A shell / code runner reading its code from stdin: a heredoc (checked by the line), <<<, < file, or a pipe. */
function stdinRule(c, kind, st) {
  if (!c) return ask('cannot tell what this reads its code from — confirm it');
  if (c.heredoc != null) return kind === 'code' ? codeRule(c.heredoc, st) : sub(c.heredoc, kind, st);
  const hs = c.redirs.find((r) => r.op === '<<<');
  if (hs) {
    const r = hs.dyn ? resolveWord(hs.target, st) : { text: hs.target, unresolved: false };
    if (r.unresolved) return ask('code built at run time cannot be checked — confirm it');
    return kind === 'code' ? codeRule(r.text, st) : sub(r.text, kind, st);
  }
  const inp = c.redirs.find((r) => r.op === '<');
  if (inp) return scriptRule(inp.target, inp.dyn, kind, st);
  if (!c.piped) return null;
  const pv = st.prev;
  const pp = pv ? progOf(pv, st.mode) : null;
  if (pp && pp.name) {
    const pargs = pv.argv.slice(pp.i + 1);
    if (['cat', 'type', 'gc', 'get-content'].includes(pp.name) && pargs.length === 1 && pv.heredoc == null) return scriptRule(pargs[0], pv.dyn[pp.i + 1], kind, st);
    if (['cat', 'type'].includes(pp.name) && pv.heredoc != null) return kind === 'code' ? codeRule(pv.heredoc, st) : sub(pv.heredoc, kind, st);
    if (ECHO_PROGS.has(pp.name) && !pv.dyn.slice(pp.i + 1).some(Boolean)) {
      const txt = pargs.filter((x) => !/^-[neE]+$/.test(x)).join(' ');
      return kind === 'code' ? codeRule(txt, st) : sub(txt, kind, st);
    }
  }
  return ask('commands piped into a shell cannot be checked — confirm it');
}

/** Programs whose output is a name or a path, never code (cygpath, basename …). */
const PLAIN_SUBST = new Set(['echo', 'cygpath', 'basename', 'dirname', 'pwd', 'uname', 'expr', 'id', 'whoami', 'hostname', 'date', 'realpath', 'readlink', 'wc', 'nproc']);

/** Are all of a text's command substitutions plain ones (no decoding, nothing run)? */
function plainSubs(text) {
  const t = String(text || '');
  const bodies = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '$' && t[i + 1] === '(') { const e = closeParen(t, i + 1, 'bash'); bodies.push(t.slice(i + 2, e)); i = e; } else if (t[i] === '`') { const e = t.indexOf('`', i + 1); const end = e < 0 ? t.length : e; bodies.push(t.slice(i + 1, end)); i = end; }
  }
  for (const b of bodies) {
    let p;
    try { p = parseShell(b, 'bash'); } catch { return false; }
    if (p.nested.length) return false;
    for (const c of p.cmds) {
      const name = progName(c.argv[0] || '');
      if (!PLAIN_SUBST.has(name) || c.dyn[0] || c.redirs.length) return false;
      if (name === 'echo' && c.argv.some((x) => /^-[a-zA-Z]*e/.test(x))) return false;
    }
  }
  return true;
}

/** Code given as text that holds expansions: read when csm can fill them in, else asked about. */
function dynCode(text, kind, st, isDyn = true) {
  if (!isDyn) return kind === 'code' ? codeRule(text, st) : sub(text, kind, st);
  const r = resolveWord(text, st);
  if (r.unresolved) {
    // inside a script read from disk (gradlew's `eval set -- $JAVA_OPTS …`), the unknown parts are
    // the environment's; asked when that code or the command line that ran it reads as risky
    if (st.inScript && plainSubs(text)) {
      const set = [...(st.setVars || [])].map((k) => st.vars[k]).join(' ');
      return riskyLoose(`${r.text} ${st.by || ''} ${set}`, 'a script runs code built at run time');
    }
    return ask('code built at run time cannot be checked — confirm it');
  }
  return kind === 'code' ? codeRule(r.text, st) : sub(r.text, kind, st);
}

/** A script file run by a shell / code runner / its path: read and checked like a command line. */
function scriptRule(word, dyn, kind, st) {
  const raw = String(word || '');
  const k0 = kind === 'auto' ? 'bash' : kind;
  // <( … ): the file holds that command's output
  if (/^<\(/.test(raw)) {
    const outText = resolveSubst(raw.slice(2, -1), st);
    if (outText == null) return ask('code built at run time cannot be checked — confirm it');
    return k0 === 'code' ? codeRule(outText, st) : sub(outText, k0, st);
  }
  if (/^\/(dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/.test(raw)) return stdinRule(st.cur, k0, st);
  const r = dyn ? resolveWord(word, st) : { text: raw, unresolved: false };
  if (r.unresolved) return riskyLoose(st.line, 'runs a script csm cannot read');
  const p = normPath(r.text, st.cwd, st.home);
  if (!p) return null;
  if (trusted(p, st)) return null;
  let text = st.files ? st.files[lc(p)] : undefined;
  if (text == null) text = readText(p, 512 * 1024);
  if (text === false) return riskyLoose(st.line, 'runs a script too big to check');
  if (text == null) {
    return /\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|certutil|bitsadmin|start-bitstransfer)\b/i.test(st.line) || (st.written && (st.written.has(lc(p)) || st.written.has('\u0001code')))
      ? redo('runs a script this same command writes', 'write the script in one call')
      : null;
  }
  let k = kind;
  if (k === 'auto') {
    const ext = (/\.([a-z0-9]+)$/i.exec(p) || [])[1];
    const first = text.split('\n', 1)[0];
    if (/^(sh|bash|zsh|ksh)$/i.test(ext || '')) k = 'bash';
    else if (/^ps[md]?1$/i.test(ext || '')) k = 'ps';
    else if (/^(bat|cmd)$/i.test(ext || '')) k = 'cmd';
    else if (/^(py|js|mjs|cjs|ts|rb|pl|php|lua)$/i.test(ext || '')) k = 'code';
    else if (/^#!.*\bpwsh\b/.test(first)) k = 'ps';
    else if (/^#!.*\b(python\d*|node|perl|ruby|deno|bun|php)\b/.test(first)) k = 'code';
    else if (/^#!.*\b(ba|z|da|k)?sh\b/.test(first)) k = 'bash';
    else return null;
  }
  const fromDisk = !(st.files && st.files[lc(p)] != null);
  return k === 'code' ? codeRule(text, st, fromDisk) : sub(text, k, { ...st, inScript: true, by: st.by || (st.cur ? st.cur.argv.join(' ') : st.top) });
}

const words0 = (args) => args.map((x) => progName(x));

/** xargs / find -exec / watch / parallel / forfiles: the command they run. */
function feedRule(c, p, name, args, st) {
  const rest = args.join(' ');
  if (name === 'watch') {
    let j = 0;
    while (j < args.length && /^-/.test(args[j])) j += /^(-n|--interval|-d)$/.test(args[j]) ? 2 : 1;
    return sub(joinArgs(c, p.i + 1 + j, 'bash'), 'bash', st);
  }
  if (name === 'find' && !args.some((x) => /^-(exec|execdir|ok|okdir)$/.test(x))) return null;
  if (words0(args).some((x) => CHAT_PROG.test(x)) && /\b(send|edit|jira)\b/i.test(rest)) return chatPost(st.t);
  // the program it runs: git / gh with arguments it fills in, a shell or code runner fed from input
  if (/\b(git|gh)\b/i.test(rest)) return /\b(push|merge|workflow|api|release|repo|send-pack)\b/i.test(rest) ? ask(`${name} feeds git / gh arguments csm cannot read — confirm it`) : null;
  const words = args.map((x) => progName(x));
  if (words.some((w) => SHELLS.has(w) || PS_PROGS.has(w) || CODE_PROGS.has(w) || w === 'cmd' || w === 'eval')) return ask(`${name} feeds code csm cannot read — confirm it`);
  return null;
}

/** Something csm can't read: asks if it smells of git / gh / a send. */
function riskyText(text) {
  const s = squash(text);
  if (/\bgit\b/.test(s) && /\b(push|send-pack)\b/.test(s)) return ask('a git push csm cannot read — confirm it');
  if (/\bgh\b/.test(s) && /\b(merge|workflow|api|release|repo|secret|ready|run)\b/.test(s)) return ask('a gh command csm cannot read — confirm it');
  if (/\b(curl|wget|invoke-webrequest|invoke-restmethod)\b/.test(s)) return ask('a web request csm cannot read — confirm it');
  if (/\btc(\.py)?\b/.test(s) && /\b(send|edit)\b/.test(s)) return ask('a post in the team chat csm cannot read — confirm it');
  if (/csm-auto/.test(s)) return deny('files of csm Auto are not changed by a session');
  return null;
}

/** A command csm cannot read at all: asks when anything in it smells of a push, a deploy, a send or a secret. */
function riskyLoose(text, what = 'a command csm cannot read') {
  const s = squash(text);
  if (/\b(push|send-pack|update-ref|merge|workflow|deploy|release|graphql|force|credentials?|token|secret)\b/.test(s)
    || /\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm)\b/.test(s)
    || /csm-auto|csm-jira|\.credentials/.test(s)) return ask(`${what} — confirm it`);
  return null;
}

/** Words of commands csm did not recognise (`"gi"+"t" push`, `$(echo git) push`): a git push / gh call in them asks. */
function netRule(st) {
  if (!st.net || !st.net.length) return null;
  const s = squash(st.net.join(' '));
  if (/\bgit\b/.test(s) && /\b(push|send-pack)\b/.test(s)) return redo('this looks like a git push', PLAIN);
  if (/\bgh\b/.test(s) && /\b(merge|workflow|release|secret|ready|api)\b/.test(s)) return redo('this looks like a gh command', PLAIN);
  return null;
}

/** csm-auto, Claude's config files and secrets, in any argument or redirection. */
function filesRule(c, p, mode, st) {
  const name = p && p.name ? p.name : null;
  const start = p && p.i != null ? p.i + 1 : 0;
  const skip = messageArgs(c.argv, p, name);
  const nameOnly = name && (NAME_PROGS.has(name) || ECHO_PROGS.has(name) || (name === 'find' && !c.argv.some((x) => /^-(delete|exec|execdir|ok|okdir|fprint\w*|fls)$/.test(x))));
  const reads = name && READ_PROGS.has(name) && !(name === 'find' && c.argv.some((x) => /^-(delete|exec|execdir|ok|okdir|fprint\w*|fls)$/.test(x)));
  const KIND_DENY = { auto: 'files of csm Auto are not changed by a session (only >> results.jsonl)', protected: 'that file belongs to Claude Code / csm', results: 'results.jsonl is only appended to (>>)', appendable: 'that file is only appended to (>>)', secret: 'secrets of csm / Claude Code are not read in Auto' };
  const refuse = (k) => (k.kind === 'gitmeta' ? ask('writing git\'s own config / hooks needs your OK') : k.maybe ? ask(k.kind === 'secret' ? 'this may read a secret of csm / Claude Code — confirm it' : 'cannot tell which file this changes — it may be one of csm\'s / Claude Code\'s; confirm it') : deny(KIND_DENY[k.kind]));
  for (const r of c.redirs) {
    const k = wordKind(r.target, r.dyn, r.glob, st);
    if (!k) continue;
    const writes = r.op.startsWith('>');
    if (k.kind === 'secret') return refuse(k);
    if (!writes) continue;
    if ((k.kind === 'results' || k.kind === 'appendable') && r.op === '>>') continue;
    return refuse(k);
  }
  const words = c.argv;
  if (name) {
    const r = placesRule(c, start, skip, name, st);
    if (r) return r;
  }
  for (let j = start; j < words.length; j++) {
    if (skip.has(j)) continue;
    let k = wordKind(words[j], c.dyn[j], c.glob[j], st);
    // a value glued to its option: --output=x, -Path:x, of=x
    if (!k && name) {
      const v = attachedValue(words[j], name);
      if (v != null) k = wordKind(v, c.dyn[j], c.glob[j], st);
      if (k && k.kind === 'secret' && reads) return refuse(k);
    }
    if (!k) continue;
    if (k.kind === 'secret') {
      if (nameOnly && !c.pipeOut) continue; // a name printed, not the file read
      return refuse(k);
    }
    if (!name) {
      if (p && p.none === 'assign') continue; // a path kept in a variable: checked where it is used
      if (k.kind === 'gitmeta') continue;
      return refuse(k);
    }
    if (reads) continue;
    if (k.kind === 'results' || k.kind === 'appendable') {
      const appends = ['add-content', 'ac'].includes(name) || (['tee', 'tee-object'].includes(name) && c.argv.some((x) => /^(-a|--append|-append)$/i.test(x))) || (name === 'out-file' && c.argv.some((x) => /^-append$/i.test(x)));
      if (appends) continue;
    }
    if (CD_PROGS.has(name)) continue;
    if (['protected', 'results', 'appendable'].includes(k.kind) && !k.maybe && onlyReadsCode(c, start, name)) continue;
    if (k.kind === 'protected' && !k.maybe && (onlyPrints(c, start, name) || runsOwnScript(c, start, name, j, st))) continue;
    if (k.kind === 'gitmeta' && !WRITE_PROGS.has(name)) continue;
    if (name === 'git' || name === 'gh') { if (k.kind === 'gitmeta') continue; }
    return refuse(k);
  }
  // Reading all of Claude's folder (its secrets with it): grep -r, cp -r, tar, a listing piped on.
  if (name) {
    const recursive = c.argv.some((x) => (mode === 'ps' ? /^-(r|re|rec|recu|recur|recurs|recurse)$/i.test(x) : /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(x)) || /^--(recursive|dereference-recursive)$/.test(x) || /^-recurse$/i.test(x) || /^\/s$/i.test(x) || /^-d$/.test(x));
    const bulk = BULK_PROGS.has(name) || (GREP_PROGS.has(name) && (recursive || ['rg', 'ag', 'ack', 'ack-grep'].includes(name))) || (NAME_PROGS.has(name) && c.pipeOut) || (name === 'find' && (c.pipeOut || !nameOnly)) || (name === 'diff' && recursive);
    if (bulk) {
      const copies = /^(cp|copy|copy-item|cpi|xcopy|robocopy|rsync|scp|mv|move|move-item|mi)$/.test(name);
      let last = -1;
      if (copies) for (let j = words.length - 1; j >= start; j--) if (!words[j].startsWith('-') && !/^\/[a-z]{1,4}(:\S*)?$/i.test(words[j])) { last = j; break; }
      for (let j = start; j < words.length; j++) {
        if (words[j].startsWith('-') || c.dyn[j] || j === last) continue;
        // root\* / root/** is the folder too
        const w = String(words[j]).replace(/[\\/]+\*+(\.\*)?$/, '');
        if (rootLike(normPath(w, st.cwd, st.home), st)) return deny('that reads all of Claude Code\'s folder, its secrets too — name the files you need');
      }
    }
  }
  return null;
}

/**
 * Is this `python - <args> <<'E'` whose code can only read? Judged by what it
 * may use, not by what it must not: a few harmless modules, `open` in read
 * mode, no writing method, nothing that runs or looks up code by name.
 */
function onlyReadsCode(c, start, name) {
  if (!/^(python\d*(\.\d+)?|py)$/.test(name) || typeof c.heredoc !== 'string' || c.redirs.some((r) => r.op.startsWith('<') && r.op !== '<<')) return false;
  const args = c.argv.slice(start);
  const dash = args.indexOf('-');
  // only options before the `-`: -I, -u, -X utf8 (else it is not the heredoc that runs)
  if (dash < 0 || !/^((-[IBuEs]+|-X utf8|-\d[\d.]*) )*$/.test(args.slice(0, dash).map((x) => `${x} `).join('')) || c.dyn.slice(start, start + dash + 1).some(Boolean)) return false;
  const code = c.heredoc;
  if (/[$`\\]\r?$/m.test(code) || /\$\(|`/.test(code)) return false; // an unquoted heredoc is filled in by the shell
  const OK = /^(json|re|sys|os|os\.path|datetime|collections|itertools|math|html|textwrap|csv|time)$/;
  for (const m of code.matchAll(/\b(import|from)\b([^\n;#]*)/g)) {
    if (m[1] === 'from') {
      const f = /^\s+(datetime|collections|itertools|math|html|textwrap)\s+import\s+[\w, ]+$/.exec(m[2].trimEnd());
      if (!f) return false;
    } else if (!/^\s+[\w., ]+$/.test(m[2].trimEnd()) || !(m[2].split(',').every((x) => OK.test(x.trim())) || /\bfrom\s+\w+\s+$/.test(code.slice(0, m.index)))) return false;
  }
  if (/__|(?<!\bre\.)\bcompile\b|\b(exec|eval|getattr|setattr|vars|globals|locals|breakpoint|input|codecs|modules|settrace|setprofile|fdopen|opener|field_size_limit)\b/.test(code)) return false;
  if (/\.\s*(write|writelines|writer|DictWriter|dump|truncate|unlink|touch|mkdir|rename|write_text|write_bytes)\b/.test(code.replace(/\bsys\.std(out|err)\.write\(/g, ''))) return false;
  if (/\bos\b(?!\s*(\.\s*(path\.(exists|join|basename|dirname|getsize|getmtime|isfile|isdir)|listdir|environ|sep|linesep)\b))/.test(code.replace(/^\s*import [\w., ]+$/gm, ''))) return false;
  // every `open` is a plain call that reads: open(x), open(x, 'r', encoding='utf-8')
  const opens = (code.match(/\bopen\b/g) || []).length;
  const reads = (code.match(/(?<![\w.])open\([^(),]*(,\s*(mode\s*=\s*)?(['"])rb?\3)?(,\s*(encoding|errors|newline)\s*=\s*(['"])[\w-]*\6)*\s*\)/g) || []).length;
  return opens === reads;
}

/**
 * Is this a sed / awk that only prints (`sed -n '1,9p' f`, `awk '/a/,/b/' f`)?
 * Only plain forms count: known options, a script csm can read, no command
 * that writes, runs or loads something.
 */
function onlyPrints(c, start, name) {
  const awk = /^(g|m|n)?awk$/.test(name);
  if (!awk && name !== 'sed' && name !== 'gsed') return false;
  const args = c.argv.slice(start);
  const dyn = c.dyn.slice(start);
  for (let j = 0; j < args.length; j++) {
    const x = args[j];
    if (dyn[j]) return false;
    if (awk) {
      if (/^-[Fv]$/.test(x)) { j++; continue; }
      if (/^-F./.test(x)) continue;
      if (x.startsWith('-')) return false;
      return !args.slice(j + 1).some((y) => y.startsWith('-')) && !/[>|@]|system|getline|close|fflush/i.test(x);
    }
    if (/^-[nErsz]+$/.test(x)) continue;
    if (x.startsWith('-')) return false;
    // GNU sed takes options after the file too (sed 1p f -i)
    if (args.slice(j + 1).some((y, i) => y.startsWith('-') || (dyn[j + 1 + i] && !/^["']?\$|^~|^[\w./\\:-]*\$/.test(y)))) return false;
    const rest = x.replace(/\/(?:\\.|[^/\\\n])*\//g, '');
    return /^[\d$,~+!;{}\spdqIM=]*$/.test(rest);
  }
  return false;
}

/** Is word `j` the script a runner runs, and one of the user's own skills' / plugins'? Running it changes nothing there. */
function runsOwnScript(c, start, name, j, st) {
  const opts = /^(python\d*(\.\d+)?|py|pypy3?)$/.test(name) ? /^-[IuBEsSOq]+$/ : ['bash', 'sh', 'zsh'].includes(name) ? /^-[eux]+$/ : name === 'node' ? /^--no-warnings$/ : null;
  if (!opts) return false;
  for (let i = start; i < j; i++) if (c.dyn[i] || !opts.test(c.argv[i])) return false;
  const r = c.dyn[j] ? resolveWord(c.argv[j], st) : { text: c.argv[j], unresolved: false };
  return !r.unresolved && trusted(normPath(r.text, st.cwd, st.home), st);
}

/** Does a sed script run commands (the e command, s///e, or w /dev/… pipes)? */
function sedRuns(script) {
  const t = String(script || '');
  let i = 0;
  const skipAddr = () => {
    // addresses: numbers, $, /re/, \cREc, ranges, ~ steps, !
    for (let k = 0; k < 2; k++) {
      while (/\s/.test(t[i] || '')) i++;
      if (/[\d$]/.test(t[i] || '')) { while (/[\d$~+]/.test(t[i] || '')) i++; } else if (t[i] === '/' || t[i] === '\\') {
        const d = t[i] === '\\' ? t[++i] : '/';
        i++;
        while (i < t.length && t[i] !== d) { if (t[i] === '\\') i++; i++; }
        i++;
        while (/[IM]/.test(t[i] || '')) i++;
      }
      while (/\s/.test(t[i] || '')) i++;
      if (t[i] === ',' && k === 0) { i++; continue; }
      break;
    }
    while (t[i] === '!' || /\s/.test(t[i] || '')) i++;
  };
  while (i < t.length) {
    while (/[\s;{}]/.test(t[i] || '')) i++;
    if (i >= t.length) break;
    if (t[i] === '#') { while (i < t.length && t[i] !== '\n') i++; continue; }
    skipAddr();
    const cmd = t[i];
    if (cmd === 'e') return true;
    if (cmd === 's' || cmd === 'y') {
      const d = t[i + 1];
      if (!d) return false;
      i += 2;
      for (let part = 0; part < 2; part++) {
        while (i < t.length && t[i] !== d) { if (t[i] === '\\') i++; i++; }
        i++;
      }
      let flags = '';
      while (i < t.length && /[gpiImMe0-9w]/.test(t[i])) { if (t[i] === 'w') { flags += 'w'; break; } flags += t[i]; i++; }
      if (cmd === 's' && flags.includes('e')) return true;
      if (flags.includes('w')) { const rest = t.slice(i + 1).split('\n')[0].trim(); if (/^\/dev\/(stdout|stderr)$/.test(rest)) { /* printing */ } }
      while (i < t.length && t[i] !== ';' && t[i] !== '\n' && t[i] !== '}') i++;
      continue;
    }
    if ('aic'.includes(cmd)) { while (i < t.length && t[i] !== '\n') { if (t[i] === '\\') i++; i++; } continue; }
    if ('rRwWbtT:'.includes(cmd)) { while (i < t.length && t[i] !== '\n' && t[i] !== ';') i++; continue; }
    i++;
  }
  return false;
}

/** Programs that put files into a folder they are given. */
const DEST_PROGS = new Set(['cp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy', 'rsync', 'scp', 'mv', 'move', 'move-item', 'mi', 'unzip', 'expand-archive', '7z', '7za', '7zr', 'tar', 'bsdtar', 'unrar', 'rar', 'patch', 'new-item', 'ni', 'md', 'mkdir', 'install', 'dd', 'expand', 'extrac32', 'ditto', 'set-content', 'sc', 'out-file', 'add-content', 'tee', 'tee-object', 'touch']);
/** Programs that make a link, a drive or a mount (a second name for a folder). */
const LINK_PROGS = new Set(['ln', 'mklink', 'subst', 'new-psdrive', 'ndr', 'mount', 'net', 'junction', 'linkd', 'fsutil']);

/** The value of an option written in one word: --x=V, -Path:V, of=V. */
function attachedValue(w, name) {
  const x = String(w);
  if (/^(7z|7za|7zr)$/.test(name) && /^-o.+/.test(x)) return x.slice(2);
  if (/^(tar|bsdtar)$/.test(name) && /^-C.+/.test(x)) return x.slice(2);
  let m = /^--?[A-Za-z][\w-]*[=:](.+)$/.exec(x);
  if (m) return m[1];
  m = /^(of|if|file|dir|directory|path|out|output|dest|destination|target)=(.+)$/i.exec(x);
  if (m) return m[2];
  return null;
}

/**
 * A folder of Claude Code's taken as the place files go (cp x ~/.claude,
 * unzip -d ~/.claude, New-Item -Path ~/.claude -Name settings.json), or a
 * link / drive / mount made to it.
 */
function placesRule(c, start, skip, name, st) {
  const words = c.argv;
  const isLink = LINK_PROGS.has(name) || ((name === 'new-item' || name === 'ni') && words.some((x, j) => /^-(itemtype|type)$/i.test(x) && /^(junction|symboliclink|hardlink)$/i.test(words[j + 1] || '')));
  const isDest = DEST_PROGS.has(name);
  if (!isLink && !isDest) return null;
  const pathsOf = (j) => {
    const out = [];
    const v = attachedValue(words[j], name);
    for (const w of v != null ? [v] : [words[j]]) {
      if (/^-/.test(w) && v == null) continue;
      if (/^\/[a-z]{1,4}(:\S*)?$/i.test(w) && WIN) continue; // a Windows switch
      const r = c.dyn[j] ? resolveWord(w, st) : { text: w, unresolved: false };
      if (r.unresolved) { out.push(null); continue; }
      out.push(normPath(r.text.replace(/[\\/]+\.?$/, ''), st.cwd, st.home));
    }
    return out;
  };
  // New-Item -Path <folder> -Name <name>
  if (name === 'new-item' || name === 'ni') {
    const ni = words.findIndex((x) => /^-(name|n)$/i.test(x));
    if (ni > 0 && words[ni + 1] != null) {
      const pi = words.findIndex((x) => /^-(path|literalpath|p)$/i.test(x));
      const base = pi > 0 && words[pi + 1] != null ? pathsOf(pi + 1)[0] : st.cwd;
      if (base) {
        const k = pathKind(normPath(`${base}/${words[ni + 1]}`, null, st.home), st);
        if (k && k !== 'gitmeta') return deny('that file belongs to Claude Code / csm');
      }
    }
  }
  for (let j = start; j < words.length; j++) {
    if (skip.has(j)) continue;
    for (const p of pathsOf(j)) {
      if (p == null) {
        if (isLink) return ask('a link to a folder csm cannot read — confirm it');
        continue;
      }
      const x = lc(p);
      const under = st.roots.some((C) => x === C || x.startsWith(`${C}/`));
      if (isLink && (under || rootLike(p, st))) return deny('links, drives and mounts to Claude Code\'s folder are never made in Auto');
      if (isDest && st.roots.some((C) => x === C || PROTECTED_DIRS.some((d) => x === `${C}/${d}`) || x === `${C}/csm-auto` || x === `${C}/projects`)) {
        return deny('files are not put into Claude Code\'s / csm\'s folders in Auto');
      }
    }
  }
  return null;
}

/** argv indexes holding message text (commit messages, PR / comment bodies) or inline code. */
function messageArgs(argv, p, name) {
  const out = new Set();
  if (!p || !p.name) return out;
  let sep;
  let att = null;
  if (name === 'git') { sep = /^(-m|--message|--trailer)$/; att = /^(-m.+|--message=[\s\S]*|--trailer=[\s\S]*)$/; } else if (name === 'gh') { sep = /^(-b|--body|-t|--title|-m|--message|-n|--notes|--subject)$/; att = /^(--(body|title|message|notes|subject)=[\s\S]*|-[btn].+)$/; } else if (CODE_PROGS.has(name)) { sep = /^(-[A-Za-z]*[ceE]|-[pe]+|--eval|--print|-r)$/; att = /^--(eval|print)=[\s\S]*$/; }
  else return out;
  for (let j = p.i + 1; j < argv.length; j++) {
    if (sep.test(argv[j])) { out.add(j + 1); if (CODE_PROGS.has(name)) break; j++; continue; }
    if (att && att.test(argv[j])) out.add(j);
  }
  return out;
}

// ------------------------------------------------------------------ git

/** A git config key that changes where git pushes or what it runs. */
function gitConfigRisk(key, value) {
  const k = lc(key);
  const v = value == null ? null : String(value).trim();
  if (/^alias\./.test(k)) return 'it defines a git alias';
  if (/^remote\..+\.(push|pushurl|url|mirror|receivepack|uploadpack|vcs|proxy)$/.test(k) || /^push\./.test(k) || /^url\./.test(k) || k === 'remote.pushdefault') return 'it changes where git pushes';
  if (/^branch\..+\.(merge|remote|pushremote)$/.test(k)) return 'it changes a branch\'s upstream';
  if (/^(core\.(editor|pager)|sequence\.editor|pager\..+|interactive\.difffilter)$/.test(k)) return v != null && SAFE_PROG.test(v) ? null : 'it sets a program git runs';
  if (k === 'core.fsmonitor') return v != null && /^(true|false|0|1|)$/i.test(v) ? null : 'it sets a program git runs';
  if (/^(core\.(sshcommand|gitproxy|askpass|hookspath|alternaterefscommand|worktree)|diff\.external|diff\..+\.(textconv|command)|merge\..+\.driver|filter\..+\.(clean|smudge|process)|gpg\.program|gpg\..+\.program|uploadpack\.packobjectshook|ssh\.variant|protocol\..+\.allow|(difftool|mergetool|browser|man)\..+\.(cmd|path)|web\.browser|sendemail\..+|safe\.directory)$/.test(k) || /^credential/.test(k) || /^include/.test(k)) return 'it changes how git runs';
  return null;
}

/** GIT_* variables set in this line that change what git runs or where it pushes. */
function gitEnvRisk(st, push) {
  for (const k of st.setVars || []) {
    const v = String(st.vars[k] || '').trim();
    if (/^git_(config|config_count|config_key_\d+|config_value_\d+|config_parameters|config_global|config_system|ssh|ssh_command|proxy_command|askpass|exec_path|external_diff|template_dir)$/.test(k)) return `${k.toUpperCase()} changes how git runs`;
    if (/^(git_editor|git_sequence_editor|git_pager|editor|visual)$/.test(k) && !SAFE_PROG.test(v)) return `${k.toUpperCase()} sets a program git runs`;
    if (push && /^git_(dir|work_tree|common_dir|index_file|namespace)$/.test(k)) return `${k.toUpperCase()} points git at another repository`;
  }
  return null;
}

function gitRule(args, dyn, glob, st, filled = []) {
  let dir = st.cwd;
  let otherRepo = false;
  const places = [];
  let i = 0;
  for (; i < args.length; i++) {
    const x = args[i];
    if (dyn[i]) return ask('cannot read this git command — confirm it');
    if (x === '-C') { dir = dyn[i + 1] ? null : normPath(expand(args[i + 1] || '', st), dir, st.home); i++; continue; }
    if (/^-C./.test(x)) { dir = normPath(x.slice(2), dir, st.home); continue; }
    if (x === '-c') {
      const kv = args[i + 1] || '';
      const eq = kv.indexOf('=');
      const r = gitConfigRisk(eq < 0 ? kv : kv.slice(0, eq), eq < 0 ? 'true' : kv.slice(eq + 1));
      if (r) return ask(`git -c ${eq < 0 ? kv : kv.slice(0, eq)}: ${r} — confirm it`);
      i++;
      continue;
    }
    if (x === '--config-env' || x.startsWith('--config-env=')) return ask('git --config-env takes config from the environment — confirm it');
    if (/^--(git-dir|work-tree)(=|$)/.test(x)) {
      otherRepo = true;
      const v = x.includes('=') ? x.slice(x.indexOf('=') + 1) : args[i + 1];
      const vd = x.includes('=') ? dyn[i] : dyn[i + 1];
      places.push(vd ? null : normPath(expand(v || '', st), dir, st.home));
    }
    if (/^--(git-dir|work-tree|namespace|exec-path|super-prefix|list-cmds|attr-source)$/.test(x)) { i++; continue; }
    if (/^--exec-path=/.test(x)) return ask('git --exec-path runs git commands from another folder — confirm it');
    if (x.startsWith('-')) continue;
    break;
  }
  const verb = lc(args[i] || '');
  if (!verb) return null;
  // git working in Claude Code's folder: checkout / apply / reset write its files
  for (const p of [dir !== st.cwd ? dir : null, ...places]) {
    if (p && st.roots.some((C) => lc(p) === C || lc(p).startsWith(`${C}/`) || C.startsWith(`${lc(p)}/`))) return deny('git is not run on Claude Code\'s folder in Auto');
  }
  if (/^(send-pack|http-push|receive-pack|upload-pack)$/.test(verb)) return deny(`git ${verb} is never used in Auto — push with git push`);
  if (!GIT_KNOWN.has(verb)) return ask(`"git ${verb}" is not a git command csm knows (an alias?) — confirm it`);
  const envRisk = gitEnvRisk(st, verb === 'push');
  if (envRisk) return ask(`${envRisk} — confirm it`);
  if (otherRepo && verb === 'push') return ask('a push with --git-dir / --work-tree goes from another repository — confirm it');
  const rest = args.slice(i + 1);
  const rdyn = dyn.slice(i + 1);
  const rglob = glob.slice(i + 1);
  if (verb === 'push') return gitPush(rest, rdyn, rglob, dir, st, filled.slice(i + 1).some(Boolean));
  if (verb === 'diff' && rest.includes('--no-index') && rest.some((x) => !x.startsWith('-') && rootLike(normPath(x, dir, st.home), st))) {
    return deny('that reads all of Claude Code\'s folder, its secrets too — name the files you need');
  }
  if (verb === 'config') return gitConfig(rest);
  if (verb === 'remote') {
    const v = lc(rest.find((x) => !x.startsWith('-')) || '');
    return /^(add|set-url|rename|set-head|set-branches)$/.test(v) ? ask(`git remote ${v} changes where git pushes — confirm it`) : null;
  }
  if (verb === 'branch' && rest.some((x) => /^(-u|--set-upstream-to)(=|$)/.test(x) || /^-u./.test(x))) st.upstream = true;
  if ((verb === 'checkout' || verb === 'switch') && (rest.some((x) => /^(-t|--track)(=|$)/.test(x)) || (rest.some((x) => /^-[bBcC]$/.test(x)) && rest.some((x) => !x.startsWith('-') && x.includes('/'))))) st.upstream = true;
  if (verb === 'filter-branch') return ask('git filter-branch rewrites history and runs commands — confirm it');
  if (verb === 'rebase') {
    let out = null;
    for (let j = 0; j < rest.length; j++) {
      const x = rest[j];
      const cmd = /^(-x|--exec)$/.test(x) ? rest[++j] : /^--exec=/.test(x) ? x.slice(7) : /^-x./.test(x) ? x.slice(2) : null;
      if (cmd != null) out = worse(out, rdyn[j] ? dynCode(cmd, 'bash', st) : sub(cmd, 'bash', st));
    }
    return out;
  }
  if (verb === 'submodule') {
    const fi = rest.findIndex((x) => lc(x) === 'foreach');
    if (fi >= 0) return sub(rest.slice(fi + 1).filter((x) => x !== '--recursive' && x !== '-q' && x !== '--quiet').join(' '), 'bash', st);
  }
  if (verb === 'bisect' && lc(rest[0]) === 'run') return sub(rest.slice(1).join(' '), 'bash', st);
  if ((verb === 'difftool' || verb === 'mergetool') && rest.some((x) => /^(-x|--extcmd|--tool-help)(=|$)/.test(x) && x !== '--tool-help')) return ask(`git ${verb} with its own command — confirm it`);
  return null;
}

function gitConfig(rest) {
  const pos = [];
  let edit = false;
  let unset = false;
  let write = false;
  for (let j = 0; j < rest.length; j++) {
    const x = rest[j];
    if (/^(-f|--file|--blob|--type|--default|--comment|--value)$/.test(x)) { j++; continue; }
    if (/^(-e|--edit)$/.test(x)) { edit = true; continue; }
    if (/^(--unset|--unset-all|--remove-section)$/.test(x)) { unset = true; continue; }
    if (/^(--add|--replace-all|--rename-section)$/.test(x)) { write = true; continue; }
    if (x.startsWith('-')) continue;
    pos.push(x);
  }
  let key = pos[0];
  let value = pos[1];
  const v0 = lc(pos[0] || '');
  if (['get', 'list', 'get-regexp', 'get-all', 'get-urlmatch'].includes(v0)) return null;
  if (v0 === 'edit') edit = true;
  if (['unset', 'remove-section'].includes(v0)) unset = true;
  if (['set', 'rename-section'].includes(v0)) { write = true; key = pos[1]; value = pos[2]; }
  if (edit) return ask('editing git config needs your OK');
  if (unset) return null;
  if (!(write || pos.length >= 2) || !key) return null;
  const r = gitConfigRisk(key, value);
  return r ? ask(`git config ${key}: ${r} — confirm it`) : null;
}

/** The branch `git push` (no refspec) goes to: its push target, else the branch itself. */
function pushTarget(dir, st) {
  if (!dir) return null;
  const p = st.git(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}']);
  if (p.ok && p.out && !/\s/.test(p.out)) return p.out.includes('/') ? p.out.slice(p.out.indexOf('/') + 1) : p.out;
  return currentBranch(dir, st);
}
function currentBranch(dir, st) {
  if (!dir) return null;
  const h = st.git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return h.ok && h.out && h.out !== 'HEAD' && !/\s/.test(h.out) ? h.out : null;
}

/**
 * Where a `git push` repository argument points: a host, a local folder, a
 * remote helper (`ext::`, `https::…`), or nothing (a remote's name).
 */
function remoteHost(x) {
  const v = String(x || '');
  const helper = /^([a-z][a-z0-9+.-]*)::/i.exec(v);
  if (helper) {
    if (/^(https?|ssh|git)$/i.test(helper[1])) return remoteHost(v.slice(helper[0].length));
    return { helper: helper[1] };
  }
  if (/^file:/i.test(v)) return { local: true };
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]*\]|[^/:?#]+)/i.exec(v);
  if (url) return { host: url[1] };
  if (/^[./\\~]|^[a-z]:([\\/]|$)/i.test(v)) return { local: true };
  // scp form: [user@]host:path (a ':' before any '/')
  const scp = /^(?:[^@/:]+@)?([^/:]+):/.exec(v);
  if (scp) return { host: scp[1] };
  if (v.includes('/') || v.includes('\\')) return { local: true };
  return {};
}

/** A branch of the ticket: its key in the name, or listed in its scope. */
function ticketBranch(b, st) {
  const { t, cfg } = st;
  if (!t || [cfg.release, cfg.first, cfg.stgBranch].some((x) => x && lc(x) === lc(b))) return false;
  const scope = t.scope || {};
  return [t.key, ...(scope.related || [])].some((k) => keyIn(b, k)) || (scope.branches || []).includes(b);
}
/** The copy of a ticket's branch made to merge into the first / STG branch (`ABC-1-x-staging`). */
function sideCopy(b, st) {
  const { cfg } = st;
  return ticketBranch(b, st) && [cfg.first, cfg.stgBranch].some((x) => x && lc(b).endsWith(`-${lc(x)}`));
}

function gitPush(rest, dyn, glob, dir, st, filled = false) {
  const { t, cfg, has: hasItem } = st;
  if (!t) return deny('this session is not one of today\'s Auto tickets');
  const pos = [];
  let force = null; // 'lease' | 'bare'
  let del = false;
  let repoOpt = null;
  for (let j = 0; j < rest.length; j++) {
    const x = rest[j];
    if (glob[j]) return ask('a push option or branch written as a pattern — confirm it');
    const rm = /^--(r|re|rep|repo)(=(.*))?$/.exec(x);
    if (rm) {
      if (rm[2] == null && dyn[j + 1]) return ask('cannot read which remote this pushes to — confirm it');
      repoOpt = rm[2] != null ? rm[3] : rest[++j] || '';
      continue;
    }
    if (dyn[j]) { if (x.startsWith('-')) return ask('cannot read this push\'s options — confirm it'); pos.push({ x, dyn: true }); continue; }
    if (x === '--') { for (let k = j + 1; k < rest.length; k++) { if (glob[k]) return ask('a branch written as a pattern — confirm it'); pos.push({ x: rest[k], dyn: dyn[k] }); } break; }
    if (x.startsWith('--')) {
      const name = lc(x.slice(2).split('=')[0]);
      // git takes any unambiguous start of a long option: --forc, --m (= --mirror), --d
      if (name === 'force-with-lease' || name === 'force-if-includes') { force = force || 'lease'; continue; }
      if (name === 'force') { force = 'bare'; continue; }
      if (name === 'delete') { del = true; continue; }
      if (name && PUSH_DANGER.some((d) => d.startsWith(name) || name.startsWith(d))) return deny('no mirror, all-branches or tags push in Auto (options written in full)');
      if (name.length >= 2 && ['receive-pack', 'exec'].some((d) => d.startsWith(name))) return ask('a push with its own receive-pack — confirm it');
      if (name.length >= 3 && !x.includes('=') && ['repo', 'push-option', 'recurse-submodules', 'server-option'].some((d) => d.startsWith(name))) j++;
      continue;
    }
    if (/^-[^-]/.test(x)) {
      // short options, maybe clustered: -fu, -oVALUE, -o VALUE (o takes the rest as its value)
      const s = x.slice(1);
      for (let k = 0; k < s.length; k++) {
        if (s[k] === 'f') force = 'bare';
        if (s[k] === 'd') del = true;
        if (s[k] === 'o') { if (k === s.length - 1) j++; break; }
      }
      continue;
    }
    pos.push({ x, dyn: false });
  }
  if (repoOpt != null) pos.unshift({ x: repoOpt, dyn: false });
  const [remote, ...refs] = pos;
  if (remote && remote.dyn) return ask('cannot read which remote this pushes to — confirm it');
  if (remote) {
    const r = remoteHost(remote.x);
    if (r.helper) return deny(`pushing through a remote helper (${r.helper}::) is never done in Auto`);
    if (r.local) return ask('pushing to a folder needs your OK');
    if (r.host && !hostAllowed(r.host, ['github.com'])) return deny(`pushing to ${r.host} (outside GitHub) is never done in Auto`);
  }
  const dsts = [];
  const gone = [];
  if (del && !refs.length) return deny('which branch to delete is not named');
  if (!refs.length) {
    if (st.upstream) return ask('this line changes a branch\'s upstream before pushing — confirm the push');
    const b = pushTarget(dir, st);
    if (!b) return redo('cannot tell which branch this push goes to', 'write the remote and the branch name');
    dsts.push(b);
  }
  for (const r of refs) {
    if (r.dyn) return redo('cannot read which branch this pushes to', 'write the branch name itself instead of a variable');
    let x = r.x;
    if (x.startsWith('+')) { force = 'bare'; x = x.slice(1); }
    if (del || x.startsWith(':')) { gone.push(x.replace(/^:/, '').replace(/^refs\/heads\//, '')); continue; }
    const parts = x.split(':');
    let dst = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    if (!dst) dst = parts[0];
    if (/^(head|@)$/i.test(dst)) {
      dst = currentBranch(dir, st);
      if (!dst) return redo('cannot tell which branch HEAD is', 'write the branch name itself');
    }
    if (dst.startsWith('refs/heads/')) dst = dst.slice('refs/heads/'.length);
    else if (dst.startsWith('refs/')) return ask(`pushing ${dst} needs your OK`);
    dsts.push(dst);
  }
  // $B may have been left empty: the push then goes where the checked-out branch goes
  if (filled) { const b = pushTarget(dir, st); if (b && lc(b) === lc(cfg.release)) return redo(`a push from ${cfg.release} with its branch in a variable`, 'write the branch name itself'); }
  for (const b of [...dsts, ...gone]) if (lc(b) === lc(cfg.release)) return deny(`never push to ${cfg.release}`);
  let out = null;
  for (const b of gone) {
    if (!b || !ticketBranch(b, st)) return deny(`${b || 'that'} is not a branch of ${t.key}: not deleted in Auto`);
    if (!sideCopy(b, st)) out = worse(out, ask(`deleting ${b}, the ticket's work branch, needs your OK`));
  }
  // The first and the STG branch are free (they are rebuilt all the time); what counts is the release branch.
  for (const b of dsts) {
    const shared = lc(b) === lc(cfg.first) || (cfg.stgBranch && lc(b) === lc(cfg.stgBranch));
    if (!shared && !ticketBranch(b, st)) return deny(`${b} is not a branch of ${t.key}`);
    if (force && shared) out = worse(out, ask(`rewriting ${b} drops what others merged there — confirm it`));
    else if (force === 'bare') return redo('a bare --force can drop somebody\'s commit', 'use --force-with-lease');
    else if (force && !sideCopy(b, st) && !hasItem('push')) out = worse(out, notDo(t, 'push', 'pushing the ticket branch'));
    // the user's lock on rounds: a push to the work branch reaches its PR to the release branch
    if (t.round && !shared && !sideCopy(b, st) && !hasItem('roundSend')) out = worse(out, ask(`round ${t.round.n}: confirm this push (it starts what the round card approved)`));
  }
  return out;
}

// ------------------------------------------------------------------ gh

const GH_READ_VERBS = new Set(['view', 'list', 'status', 'download', 'verify', 'check', 'clone', 'diff', 'checks', 'watch', 'browse', 'search', 'ls']);

/** The text a gh command posts: its arguments with variables and `$(cat <<EOF …)` filled in, body files read. */
function ghBody(words, verbSub, c, st) {
  let text = '';
  let unknown = false;
  const fileText = (f) => {
    if (f === '-') {
      if (c.heredoc != null) return c.heredoc;
      const pv = c.piped ? st.prev : null;
      const pp = pv ? progOf(pv, st.mode) : null;
      if (pp && pp.name && ['cat', 'type'].includes(pp.name) && pv.heredoc != null) return pv.heredoc;
      if (pp && pp.name && ECHO_PROGS.has(pp.name) && !pv.dyn.some(Boolean)) return pv.argv.slice(pp.i + 1).join(' ');
      unknown = true;
      return '';
    }
    const r = resolveWord(f, st);
    if (r.unresolved) { unknown = true; return ''; }
    const s = readText(normPath(r.text, st.cwd, st.home), 256 * 1024);
    if (typeof s !== 'string') { unknown = true; return ''; }
    return s;
  };
  for (let j = 0; j < words.length; j++) {
    const { x, dyn } = words[j];
    let v = x;
    if (dyn) {
      const r = resolveWord(x, st);
      if (r.unresolved) unknown = true;
      v = r.text.replace(/\u0001/g, ' ');
    }
    text += `${v}\n`;
    const next = words[j + 1];
    if (verbSub === 'api') {
      if ((x === '--input') && next) { text += `${fileText(next.x)}\n`; j++; continue; }
      const f = /^(-F|--field)$/.test(x) && next ? next.x : /^-F./.test(x) ? x.slice(2) : /^--field=/.test(x) ? x.slice(8) : null;
      if (f != null && /^[^=]+=@/.test(f)) text += `${fileText(f.slice(f.indexOf('=') + 2))}\n`;
    } else {
      const f = /^(-F|--body-file|--notes-file)$/.test(x) && next ? next.x : /^--(body|notes)-file=/.test(x) ? x.slice(x.indexOf('=') + 1) : /^-F./.test(x) ? x.slice(2) : null;
      if (f != null) { text += `${fileText(f)}\n`; if (/^(-F|--body-file|--notes-file)$/.test(x)) j++; }
      // --fill / --fill-first / --fill-verbose: the text comes from commits csm does not read here
      if (/^--fill(-first|-verbose)?$/.test(x) || /^-f$/.test(x)) unknown = true;
    }
  }
  return { text, unknown };
}

function ghRule(args, dyn, c, st, filled = [], quoted = []) {
  const { t, cfg, has: hasItem, now } = st;
  const words = [];
  let repo = null;
  for (let j = 0; j < args.length; j++) {
    const x = args[j];
    if (x === '-R' || x === '--repo') { repo = args[j + 1] || null; j++; continue; }
    if (x.startsWith('--repo=')) { repo = x.slice(7); continue; }
    if (/^-R./.test(x)) { repo = x.slice(2); continue; }
    words.push({ x, dyn: dyn[j], filled: !!filled[j], quoted: !!quoted[j] });
  }
  if (!words.length || words[0].x.startsWith('-')) return null;
  if (words[0].dyn) return ask('cannot read this gh command — confirm it');
  const ghEnv = ['gh_repo', 'gh_host', 'gh_token', 'github_token', 'gh_enterprise_token', 'github_enterprise_token', 'gh_config_dir'].find((k) => st.setVars && st.setVars.has(k));
  if (ghEnv && !GH_READ_VERBS.has(lc((words[1] && words[1].x) || '')) && lc(words[0].x) !== 'search') return ask(`${ghEnv.toUpperCase()} set for gh points it at something else — confirm it`);
  const verbSub = lc(words[0].x);
  const verb = lc((words[1] && words[1].x) || '');
  const w = words.map((o) => o.x);
  if (!GH_KNOWN.has(verbSub)) return ask(`"gh ${verbSub}" is not a gh command csm knows (an alias or extension?) — confirm it`);
  if (verbSub === 'alias') return verb === 'list' || verb === 'ls' ? null : deny('gh aliases are not changed in Auto');
  if (verbSub === 'extension' || verbSub === 'ext') return ['list', 'ls', 'browse', 'search'].includes(verb) ? null : deny('gh extensions are not changed in Auto');
  if (verbSub === 'auth' && verb === 'status' && w.some((x) => /^(-t|--show-token)(=|$)/.test(x))) return deny('gh auth status --show-token prints the token — never in Auto');
  if (['repo', 'release', 'secret', 'variable', 'ruleset', 'auth', 'gpg-key', 'ssh-key', 'codespace', 'gist', 'org', 'attestation'].includes(verbSub)) {
    return GH_READ_VERBS.has(verb) ? null : deny(`gh ${verbSub} ${verb} is never done in Auto`);
  }
  if (verbSub === 'config') return ['get', 'list'].includes(verb) ? null : ask(`gh config ${verb} needs your OK`);
  if (verbSub === 'cache') return verb === 'delete' ? deny('no deleting caches in Auto') : null;
  if (verbSub === 'label') return GH_READ_VERBS.has(verb) ? null : ask(`gh label ${verb} needs your OK`);
  if (verbSub === 'project') return GH_READ_VERBS.has(verb) || /-list$/.test(verb) ? null : ask(`gh project ${verb} needs your OK`);
  if (verbSub === 'agent-task') return GH_READ_VERBS.has(verb) ? null : ask('starting a cloud agent needs your OK');
  if (verbSub === 'run') {
    if (verb === 'delete') return deny('no deleting workflow runs in Auto');
    if (['rerun', 'cancel'].includes(verb)) return ask(`gh run ${verb} needs your OK (a run may deploy)`);
    return null;
  }
  if (verbSub === 'workflow') {
    if (['enable', 'disable'].includes(verb)) return deny(`gh workflow ${verb} is never done in Auto`);
    if (verb !== 'run') return null;
    if (!t) return deny('this session is not one of today\'s Auto tickets');
    const nameW = words[2];
    if (!nameW || nameW.dyn) return redo('cannot read which workflow this runs', 'write the workflow file name itself instead of a variable');
    const name = nameW.x;
    const m = (list) => (list || []).some((p) => lc(name).startsWith(lc(p)));
    if (m(cfg.workflows.release)) return deny('release deploys are never run in Auto');
    if (m(cfg.workflows.stg) || m(cfg.workflows.dev)) return null;
    return ask(`${name} is not a deploy workflow csm knows`);
  }
  let out = null;
  if (verbSub === 'pr' || verbSub === 'co') {
    if (verbSub === 'pr' && verb === 'merge') out = prMerge(words.slice(2), repo, st);
    else if (verbSub === 'pr' && verb === 'ready') out = w.includes('--undo') || hasItem('prReady') ? null : notDo(t, 'prReady', 'taking the draft off');
    else if (verbSub === 'pr' && (verb === 'create' || verb === 'new' || verb === 'edit')) out = prBase(words.slice(2), verb, st);
    else if (verbSub === 'pr' && ['close', 'reopen', 'lock', 'unlock'].includes(verb)) out = ask(`gh pr ${verb} needs your OK`);
    else if (verbSub === 'pr' && verb === 'review' && w.some((x) => /^(-a|--approve|-r|--request-changes)$/.test(x))) out = ask('approving / requesting changes needs your OK');
  }
  if (verbSub === 'issue' && !['view', 'list', 'status', 'comment'].includes(verb)) out = ask(`gh issue ${verb} needs your OK`);
  if (verbSub === 'api') out = apiRule(words.slice(1), st);
  if (out && out.decision === 'deny') return out;
  if (['pr', 'issue', 'api'].includes(verbSub)) {
    const posts = verbSub === 'api'
      ? words.some((o) => /^(-f|-F|--field|--raw-field|--input)$/.test(o.x) || /^(-f|-F)./.test(o.x) || /^--(field|raw-field)=/.test(o.x) || /^(-X|--method)/.test(o.x))
      : ['create', 'new', 'edit', 'comment', 'review', 'merge', 'close'].includes(verb);
    if (!posts) return out;
    // a merge with no text of its own posts nothing
    if (verb === 'merge' && verbSub === 'pr' && !w.some((x) => /^(-[tbF]|--(subject|body|body-file)(=|$))/.test(x))) return out;
    const body = ghBody(words, verbSub, c, st);
    const hosts = outsideHosts(body.text, [...cfg.domains, 'github.com', 'api.github.com']);
    if (hosts.length) return deny(`links to ${hosts.join(', ')} (outside the allowed domains)`);
    if (body.unknown && !(verbSub === 'pr' && (verb === 'create' || verb === 'new') && toFreeBase(words, st))) return worse(out, redo('cannot read this text to check its links and @mentions', 'write it to a file in one call and give that file\'s full path in the next'));
    if (t && hasMention(body.text)) { const m = mentionRule(t, now); if (m) return worse(out, m); }
  }
  return out;
}

/** `gh pr merge [<pr>]`: by the PR's base, which gh is asked for. */
function prMerge(words, repo, st) {
  const { t, cfg } = st;
  if (!t) return deny('this session is not one of today\'s Auto tickets');
  const w = words.map((o) => o.x);
  if (w.includes('--admin')) return deny('no admin merge');
  const dropsHead = w.some((x) => /^(-d|--delete-branch)(=|$)/.test(x) && x !== '--delete-branch=false');
  let sel = null;
  for (let j = 0; j < words.length; j++) {
    const x = words[j].x;
    if (/^(-t|--subject|-b|--body|-F|--body-file|-A|--author-email|--match-head-commit)$/.test(x)) { j++; continue; }
    if (x.startsWith('-')) continue;
    if (words[j].dyn || (words[j].filled && !repo)) return redo('cannot read which PR this merges', 'write the PR number itself instead of a variable');
    sel = x;
    break;
  }
  const r = st.gh(st.cwd, ['pr', 'view', ...(sel ? [sel] : []), ...(repo ? ['-R', repo] : []), '--json', 'baseRefName', '--jq', '.baseRefName']);
  const base = r.ok ? r.out.trim() : '';
  if (!base || /\s/.test(base)) return ask('cannot tell which branch this PR merges into — confirm it');
  if (lc(base) === lc(cfg.release)) return deny(`merging into ${cfg.release} is never done in Auto`);
  if (lc(base) !== lc(cfg.first) && !(cfg.stgBranch && lc(base) === lc(cfg.stgBranch))) return ask(`merging into ${base} needs your OK`);
  if (dropsHead) {
    const h = st.gh(st.cwd, ['pr', 'view', ...(sel ? [sel] : []), ...(repo ? ['-R', repo] : []), '--json', 'headRefName', '--jq', '.headRefName']);
    if (!h.ok || !sideCopy(h.out.trim(), st)) return redo('--delete-branch would delete the ticket\'s work branch', 'leave it out');
  }
  return null;
}

/** `gh pr create --base <first / STG branch>`: nothing there needs the release branch's care. */
function toFreeBase(words, st) {
  const j = words.findIndex((o) => o.x === '--base' || o.x === '-B');
  const at = words.find((o) => o.x.startsWith('--base='));
  const b = j >= 0 && words[j + 1] && !words[j + 1].dyn ? words[j + 1].x : at && !at.dyn ? at.x.slice(7) : null;
  return !!b && [st.cfg.first, st.cfg.stgBranch].some((x) => x && lc(x) === lc(b));
}

/** A PR base: the release branch needs its checklist item. */
function baseRule(b, st) {
  const { t, cfg, has: hasItem } = st;
  if (lc(b) === lc(cfg.release) && !hasItem('prOpen')) return notDo(t, 'prOpen', `a PR to ${cfg.release}`);
  return null;
}

/** `gh pr create` / `edit`: a PR to the release branch needs its item. */
function prBase(words, verb, st) {
  let base = null;
  for (let j = 0; j < words.length; j++) {
    const x = words[j].x;
    if (x === '--base' || x === '-B') { if (words[j + 1] && words[j + 1].dyn) return redo('cannot read the PR\'s base', 'write the base branch itself'); base = (words[j + 1] && words[j + 1].x) || null; j++; continue; }
    if (x.startsWith('--base=')) base = x.slice(7);
    else if (/^-B./.test(x)) base = x.slice(2);
  }
  if (verb === 'edit' && !base) return null;
  // No --base: gh uses the repo's default branch — the release branch, as a rule.
  return baseRule(base == null ? st.cfg.release : base, st);
}

/** GraphQL mutations a review round may make. */
const GQL_OK = new Set(['addcomment', 'addpullrequestreview', 'addpullrequestreviewcomment', 'addpullrequestreviewthread', 'addpullrequestreviewthreadreply', 'submitpullrequestreview', 'resolvereviewthread', 'unresolvereviewthread', 'updateissuecomment', 'updatepullrequestreviewcomment', 'updatepullrequestreview', 'addreaction', 'removereaction', 'requestreviews', 'convertpullrequesttodraft', 'addlabelstolabelable', 'removelabelsfromlabelable', 'addassigneestoassignable', 'removeassigneesfromassignable', 'minimizecomment', 'unminimizecomment']);
const GQL_DENY = /^(merge|delete|revert|transfer|archive|unarchive|dismiss|approvedeployments|rejectdeployments|enqueue|dequeue|enablepullrequestautomerge|updateref|updaterefs|createref|createcommitonbranch|updatepullrequestbranch|clonetemplaterepository|regenerate|abort|create(deployment|deploymentstatus|environment|repository|branchprotectionrule|repositoryruleset|linkedbranch)|update(repository|branchprotectionrule|repositoryruleset|environment|team|organization|enterprise))/;

/** Top-level field names of the mutations in a GraphQL document. */
function gqlMutations(text) {
  const out = [];
  const skipStr = (i) => { for (let j = i + 1; j < text.length; j++) { if (text[j] === '\\') { j++; continue; } if (text[j] === '"') return j; } return text.length; };
  const skipParen = (i) => { let d = 0; for (let j = i; j < text.length; j++) { if (text[j] === '"') { j = skipStr(j); continue; } if (text[j] === '(') d++; else if (text[j] === ')' && --d === 0) return j; } return text.length; };
  const re = /\bmutation\b/g;
  let m;
  while ((m = re.exec(text))) {
    let i = m.index + 8;
    while (i < text.length && text[i] !== '{') { if (text[i] === '(') i = skipParen(i); i++; }
    let depth = 0;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') { i = skipStr(i); continue; }
      if (ch === '{') { depth++; continue; }
      if (ch === '}') { depth--; if (depth === 0) break; continue; }
      if (ch === '(') { i = skipParen(i); continue; }
      if (depth === 1 && /[A-Za-z_]/.test(ch) && !/\w/.test(text[i - 1] || '')) {
        const word = /^[A-Za-z_]\w*/.exec(text.slice(i))[0];
        const after = text.slice(i + word.length).trimStart();
        i += word.length - 1;
        if (after[0] === ':') continue; // an alias
        out.push(word);
      }
    }
    re.lastIndex = Math.max(re.lastIndex, i);
  }
  return out;
}

/** A GraphQL document with its comments taken out and its strings emptied. */
function gqlClean(text) {
  const t = String(text || '');
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '#') { while (i < t.length && t[i] !== '\n' && t[i] !== '\r') i++; out += ' '; continue; }
    if (t.startsWith('"""', i)) {
      let j = i + 3;
      for (; j < t.length; j++) { if (t[j] === '\\' && t.startsWith('"""', j + 1)) { j += 3; continue; } if (t.startsWith('"""', j)) break; }
      out += '""';
      i = Math.min(t.length, j + 2);
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      for (; j < t.length; j++) { if (t[j] === '\\') { j++; continue; } if (t[j] === '"' || t[j] === '\n') break; }
      out += '""';
      i = j;
      continue;
    }
    out += ch;
  }
  return out;
}

function gqlRule(text0, st) {
  const text = gqlClean(text0);
  if (!/\bmutation\b/i.test(text)) return null;
  const names = gqlMutations(text);
  if (!names.length) return ask('cannot read this GraphQL change — confirm it');
  let out = null;
  for (const n of names) {
    const k = lc(n);
    if (GQL_DENY.test(k)) return deny(`that GraphQL change (${n}) is never done in Auto`);
    if (k === 'markpullrequestreadyforreview') { if (!st.has('prReady')) out = worse(out, notDo(st.t, 'prReady', 'taking the draft off')); continue; }
    if (!GQL_OK.has(k)) out = worse(out, ask(`that GitHub change (${n}) needs your OK`));
  }
  if (/\bAPPROVE\b/.test(text) || /event\s*:\s*"?approve/i.test(text0)) out = worse(out, ask('approving a PR needs your OK'));
  return out;
}

const REST_DENY = /\/git\/refs|\/merges(\/|$)|\/merge-upstream|\/pulls\/\d+\/merge(\/|$)|\/dispatches(\/|$)|\/actions\/runs\/\d+\/(rerun|rerun-failed-jobs|cancel|force-cancel|approve|pending_deployments|deployment_protection_rule)|\/pending_deployments|\/actions\/jobs\/\d+\/rerun|\/actions\/workflows\/[^/]+\/(enable|disable)|\/branches\/[^/]+\/(protection|rename)|\/rulesets|\/deployments|\/releases|\/hooks|\/collaborators|\/keys(\/|$)|\/secrets|\/variables|\/environments|\/transfer|\/forks|\/contents\/|\/actions\/permissions|\/pages|\/automated-security-fixes|\/vulnerability-alerts|\/topics|\/invitations/;
const REST_OK = /\/(issues|pulls)\/\d+\/comments$|\/pulls\/\d+\/reviews(\/\d+(\/(events|comments))?)?$|\/pulls\/\d+\/requested_reviewers$|\/pulls\/\d+\/comments\/\d+\/replies$|\/pulls\/comments\/\d+(\/replies)?$|\/issues\/comments\/\d+$|\/issues\/\d+\/labels(\/[^/]+)?$|\/issues\/\d+\/assignees$|\/(issues|pulls)\/comments\/\d+\/reactions$|\/issues\/\d+\/reactions$|\/pulls\/\d+$|\/issues\/\d+$/;

function apiRule(words, st) {
  let method = null;
  let pathW = null;
  const fields = [];
  let input = false;
  for (let j = 0; j < words.length; j++) {
    const { x, dyn } = words[j];
    const next = words[j + 1];
    if (x === '-X' || x === '--method') { method = next ? lc(next.x) : null; if (next && next.dyn) return ask('cannot read this API call\'s method — confirm it'); j++; continue; }
    if (/^-X./.test(x)) { method = lc(x.slice(2)).replace(/^=/, ''); continue; }
    if (x.startsWith('--method=')) { method = lc(x.slice(9)); continue; }
    if (/^(-f|-F|--field|--raw-field)$/.test(x)) { if (next) fields.push({ v: next.x, dyn: next.dyn }); j++; continue; }
    if (/^(-f|-F)./.test(x)) { fields.push({ v: x.slice(2), dyn }); continue; }
    if (/^--(field|raw-field)=/.test(x)) { fields.push({ v: x.slice(x.indexOf('=') + 1), dyn }); continue; }
    if (x === '--input') { input = true; j++; continue; }
    if (/^(-H|--header|-q|--jq|-t|--template|--hostname|-p|--preview|--cache)$/.test(x)) { j++; continue; }
    if (x.startsWith('-')) continue;
    if (!pathW) pathW = { x, dyn, quoted: words[j].quoted };
  }
  if (!pathW) return null;
  if (pathW.dyn) {
    // a read changes nothing, wherever it goes; unquoted, the unknown part could add options
    const reads = (!method || method === 'get' || method === 'head') && !fields.length && !input;
    if (reads && /^\/?(repos|user|users|orgs|search|rate_limit)\b/.test(pathW.x)) return pathW.quoted ? null : redo('cannot read which API this calls', 'put its path in double quotes');
    return redo('cannot read which API this changes', 'write its path out instead of variables');
  }
  const p = lc(pathW.x).replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '/').replace(/^(?!\/)/, '/').split('?')[0];
  if (!method) method = fields.length || input ? 'post' : 'get';
  if (p === '/graphql') {
    if (input) return ask('a GraphQL call from a file cannot be checked — confirm it');
    let out = null;
    for (const q of fields.filter((f) => /^query=/i.test(f.v))) {
      let text = q.v.slice(6);
      if (q.dyn) {
        const r = resolveWord(q.v, st);
        if (r.unresolved) return ask('cannot read this GraphQL query — confirm it');
        text = r.text.slice(6);
      }
      if (/^@/.test(text)) return ask('a GraphQL query from a file cannot be checked — confirm it');
      out = worse(out, gqlRule(text, st));
      if (out && out.decision === 'deny') return out;
    }
    return out;
  }
  if (method === 'get' || method === 'head') return null;
  if (method === 'delete') return deny('no DELETE through gh api in Auto');
  if (REST_DENY.test(p)) return deny('that GitHub API change is never done in Auto');
  if (/\/(pulls|issues)\/\d+$/.test(p)) {
    if (input) return ask('a PR / issue change from a file cannot be checked — confirm it');
    for (const f of fields) {
      const k = lc(f.v.split('=')[0]);
      if (k === 'base') {
        if (f.dyn) return ask('cannot read the PR\'s new base — confirm it');
        const r = baseRule(f.v.slice(5), st);
        if (r) return r;
      } else if (!['title', 'body'].includes(k)) return ask(`changing a PR's ${k} needs your OK`);
    }
    return null;
  }
  if (/\/reviews$/.test(p) && fields.some((f) => /^event=approve$/i.test(f.v))) return ask('approving a PR needs your OK');
  if (REST_OK.test(p)) return null;
  return ask('this GitHub API call changes something csm cannot check — confirm it');
}

// ------------------------------------------------------------------ http

function httpRule(name, args, st) {
  const joined = args.map((x) => resolveWord(x, st).text).join(' ');
  const agent = agentUrl(joined, st);
  if (agent) return agent;
  // Windows PowerShell 5.1: curl / wget are Invoke-WebRequest; PowerShell 7: the real programs
  if (st.mode === 'ps' && /^(curl|wget)$/.test(name)) return worse(httpRule1('iwr', args, st), httpRule1(name, args, st));
  return httpRule1(name, args, st);
}

function httpRule1(name, args, st) {
  const ps = /^(iwr|irm|invoke-webrequest|invoke-restmethod)$/.test(name);
  let sends = false;
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (ps) {
      if (x.startsWith('@')) return ask('cannot read this web request\'s parameters — confirm it');
      if (!/^-[a-z]/i.test(x)) continue;
      const [nm0, attached] = lc(x.slice(1)).split(/:(.*)/s);
      const nm = nm0 || '';
      const v = attached !== undefined ? attached : lc(args[i + 1] || '');
      if ((nm.length >= 1 && 'method'.startsWith(nm)) || (nm.length >= 2 && 'custommethod'.startsWith(nm))) { if (!/^(get|head|options|default)$/.test(v)) sends = true; } else if ('body'.startsWith(nm) || (nm.length >= 2 && 'infile'.startsWith(nm)) || (nm.length >= 2 && 'form'.startsWith(nm))) sends = true;
      continue;
    }
    if (/^(-K|--config)(=|$)/.test(x) || /^-K./.test(x)) return ask('a curl config file can send anything — confirm it');
    if (/^(-d|--data|--data-\w+|--json|-F|--form|--form-string|-T|--upload-file|--post-data|--post-file|--body-data|--body-file)(=|$)/.test(x) || /^-[dFT]./.test(x)) sends = true;
    if (/^(-X|--request|--method)$/i.test(x) && !/^(get|head|options)$/i.test(args[i + 1] || '')) sends = true;
    if (/^-X./.test(x) && !/^-X=?(get|head|options)$/i.test(x)) sends = true;
    if (/^--(request|method)=/i.test(x) && !/=(get|head|options)$/i.test(x)) sends = true;
  }
  if (!sends) return null;
  const text = args.map((x) => resolveWord(x, st).text).join(' ');
  // a URL with no scheme (curl localhost:8080/x) is http
  const bare = args.filter((x) => !x.startsWith('-') && !/^[a-z][\w+.-]*:\/\//i.test(x) && /^[\w.-]+(:\d+)?(\/|$)/.test(x) && /^(localhost|127\.|\[::1\])/i.test(x)).map((x) => x.split('/')[0]);
  const hosts = [...urlHosts(text), ...bare];
  if (!hosts.length) return deny('sending data to a host outside the allowed domains');
  return hostsVerdict(hosts, st, 'sending data with a raw HTTP call');
}

// ------------------------------------------------------------------ MCP

/** Issue keys a Jira tool call targets. */
function issueKeysOf(input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  for (const k of ['issue_key', 'issueKey', 'issue_id_or_key', 'issueIdOrKey', 'key', 'parent_key', 'parentKey', 'inward_issue_key', 'outward_issue_key', 'inwardIssueKey', 'outwardIssueKey']) {
    if (typeof input[k] === 'string') out.push(input[k].toUpperCase());
  }
  for (const k of ['issue_keys', 'issueKeys']) if (Array.isArray(input[k])) for (const v of input[k]) if (typeof v === 'string') out.push(v.toUpperCase());
  return out;
}

/** Every string in a tool's input (≤ 200 kB): what it posts, links included. */
function strings(v, out = [], depth = 0) {
  if (depth > 8 || out.length > 2000) return out;
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out, depth + 1);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out, depth + 1);
  return out;
}

/** SQL that only reads. Strings and comments are skipped; MySQL runs a `/*!` comment, so that counts as code. */
export function readOnlySql(sql) {
  const src = String(sql || '');
  let code = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      for (; j < src.length; j++) {
        if (src[j] === '\\') { j++; continue; }
        if (src[j] === c) { if (src[j + 1] === c) { j++; continue; } break; }
      }
      code += c === '`' ? ' x ' : " '' ";
      i = j;
      continue;
    }
    if (c === '/' && n === '*') {
      const e = src.indexOf('*/', i + 2);
      const body = src.slice(i + 2, e < 0 ? src.length : e);
      code += /^M?!/.test(body) ? ` ${body.replace(/^M?!\d*/, '')} ` : ' ';
      i = e < 0 ? src.length : e + 1;
      continue;
    }
    if ((c === '-' && n === '-' && /\s/.test(src[i + 2] || '\n')) || c === '#') {
      const e = src.indexOf('\n', i);
      i = e < 0 ? src.length : e - 1;
      code += ' ';
      continue;
    }
    code += c;
  }
  const s = code.trim();
  if (!s) return true;
  const stmts = s.split(';').map((x) => x.trim()).filter(Boolean);
  return stmts.every((x) => /^\(?\s*(select|show|describe|desc|explain|with|values|table)\b/i.test(x)
    && !/\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|rename|merge|call|load\s+data|lock\s+tables?|handler\s+\w+\s+(open|read)|prepare|execute|deallocate|install|uninstall|kill|flush|purge)\b/i.test(x)
    && !/\binto\s+(out|dump)file\b|\bfor\s+update\b|\bfor\s+share\b|\block\s+in\s+share\s+mode\b|\b(sleep|benchmark|get_lock|load_file|sys_exec|sys_eval)\s*\(/i.test(x));
}

function mcpRule(tool, ti, env) {
  const { t, cfg, has: hasItem, now } = env;
  if (tool.startsWith('mcp__claude_ai_')) return deny('claude.ai connectors act under the claude.ai account — not in Auto');
  const parts = tool.split('__');
  const server = parts[1] || '';
  const op = parts.slice(2).join('__') || '';
  const opName = op.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const isWrite = WRITE_WORDS.test(opName) && !READ_OPS.test(opName);

  // Paths in any tool's input (also inside arrays and objects, and file:// URLs).
  const savesFiles = isWrite || /download|screenshot|save|export|pdf|record|trace|dump|snapshot|capture|upload/.test(opName);
  const pathVals = [];
  const walk = (v, key, depth) => {
    if (depth > 6 || pathVals.length > 200) return;
    if (typeof v === 'string') {
      if (/^file:/i.test(v)) pathVals.push({ v: fileUrlPath(v), key });
      else if (/path|file|dest|target|source|dir|folder|location|output|out$/i.test(key)) pathVals.push({ v, key });
      return;
    }
    if (Array.isArray(v)) { for (const x of v) walk(x, key, depth + 1); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
  };
  walk(ti, '', 0);
  for (const { v } of pathVals) {
    if (!v) continue;
    const kind = wordKind(v, false, /[*?[]/.test(v), env);
    const p = normPath(v, env.cwd, env.home);
    if (savesFiles && p && env.roots.some((C) => lc(p) === C || PROTECTED_DIRS.some((d) => lc(p) === `${C}/${d}`))) return deny('files are not put into Claude Code\'s / csm\'s folders in Auto');
    if (!kind) continue;
    if (kind.kind === 'secret') return kind.maybe ? ask('this may read a secret of csm / Claude Code — confirm it') : deny('secrets of csm / Claude Code are not read in Auto');
    if (savesFiles && kind.kind !== 'gitmeta') return kind.maybe ? ask('this may change a file of csm / Claude Code — confirm it') : deny('files of csm / Claude Code are not changed by a session');
  }
  const agent = agentUrl(strings(ti).join('\n').slice(0, 200_000), env);
  if (agent) return agent;

  // The release environment: read-only, whatever the tool says it does.
  const relEnv = cfg.releaseEnv ? String(cfg.releaseEnv).toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
  if (relEnv && new RegExp(`(^|[_-])${relEnv}([_-]|$)`, 'i').test(server)) {
    if (/api_request$|_request$/.test(opName)) return lc(ti.method || 'get') === 'get' ? null : deny(`no writes to ${cfg.releaseEnv}`);
    if (/sql/i.test(opName) || /sql|postgres|mariadb/i.test(server)) {
      const sql = [ti.sql, ti.query, ti.rawSql, ti.statement].find((x) => typeof x === 'string');
      if (sql != null) return readOnlySql(sql) ? null : deny(`no writes to ${cfg.releaseEnv}`);
    }
    if (!READ_OPS.test(opName)) return deny(`no writes to ${cfg.releaseEnv} (only reads)`);
    return null;
  }

  const text = strings(ti).join('\n').slice(0, 200_000);
  const mention = () => hasMention(text) || /"type"\s*:\s*"mention"/.test(JSON.stringify(ti));
  if (/jira|atlassian|confluence/i.test(tool) && isWrite) {
    if (!t) return deny('this session is not one of today\'s Auto tickets');
    if (/delete/.test(opName)) return deny('deleting a Jira item is never done in Auto');
    if (/create_issue|batch_create|create_customer_request/.test(opName)) return ask('creating a Jira issue needs your OK');
    const scopeKeys = [t.key, ...((t.scope && t.scope.related) || [])].map((k) => String(k).toUpperCase());
    const keys = issueKeysOf(ti);
    const other = keys.filter((k) => !scopeKeys.includes(k));
    if (other.length) return deny(`${other.join(', ')} is not this ticket (${t.key})`);
    if (!keys.length) return ask('cannot tell which Jira issue this changes');
    if (/transition/.test(opName) && !hasItem('toProgress') && !hasItem('toReview')) return notDo(t, 'toProgress', 'moving the ticket');
    const out = outsideHosts(text, cfg.domains);
    if (out.length) return deny(`links to ${out.join(', ')} (outside the allowed domains)`);
    return mention() ? mentionRule(t, now) : null;
  }
  if (/chat|slack|teams|discord|mattermost/i.test(server) && isWrite) return chatPost(t);
  if (/^github$/i.test(server) && isWrite) {
    if (!t) return deny('this session is not one of today\'s Auto tickets');
    if (/push_files|create_or_update_file|delete_file|create_repository|fork_repository|create_branch|update_pull_request_branch/.test(opName)) return deny('change code with git in the worktree, so the guard sees the branch');
    if (/merge_pull_request/.test(opName)) return ask('merging a PR needs your OK here');
    if (/(create|update)_pull_request$/.test(opName)) {
      if (typeof ti.base === 'string') { const r = baseRule(ti.base, env); if (r) return r; } else if (/create/.test(opName)) { const r = baseRule(cfg.release, env); if (r) return r; }
      if (/update/.test(opName) && (ti.draft === false || lc(String(ti.draft)) === 'false') && !hasItem('prReady')) return notDo(t, 'prReady', 'taking the draft off');
      if (/update/.test(opName) && typeof ti.state === 'string' && lc(ti.state) === 'closed') return ask('closing a PR needs your OK');
    }
    if (/update_issue|issue_write/.test(opName) && typeof ti.state === 'string' && lc(ti.state) === 'closed') return ask('closing an issue needs your OK');
    if (/review/.test(opName) && /approve/i.test(String(ti.event || ''))) return ask('approving a PR needs your OK');
    const out = outsideHosts(text, [...cfg.domains, 'github.com']);
    if (out.length) return deny(`links to ${out.join(', ')} (outside the allowed domains)`);
    return mention() ? mentionRule(t, now) : null;
  }
  return null;
}

/** file:///C:/x → C:/x, file://host/share → //host/share. */
function fileUrlPath(u) {
  let x = String(u).replace(/^file:/i, '');
  try { x = decodeURIComponent(x); } catch { /* as written */ }
  if (/^\/\/\/[a-z]:/i.test(x)) return x.slice(3);
  if (/^\/\/(localhost)?\//i.test(x)) return x.replace(/^\/\/(localhost)?/i, '');
  return x;
}

// ---------------------------------------------------------------- the hook

/** Does a ticket file's session list name this session? (an 8-char entry = a prefix) */
function namesSession(list, sessionId) {
  return Array.isArray(list) && list.some((s) => typeof s === 'string' && (s === sessionId || (s.length === 8 && sessionId.startsWith(s))));
}

/**
 * The ticket whose `sessions` holds this session. A session csm has just
 * started is not named yet: then the one ticket being launched in the same
 * folder (`launching`, < 2 min) is taken.
 */
export function findTicket(dir, sessionId, cwd = null, now = Date.now()) {
  if (!sessionId) return null;
  let names = [];
  try { names = fs.readdirSync(path.join(dir, 'tickets')).filter((n) => n.endsWith('.json')); } catch { return null; }
  const launching = [];
  for (const n of names.slice(0, 50)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, 'tickets', n), 'utf8'));
      if (namesSession(j.sessions, sessionId)) return j;
      if (j.launching && now - Date.parse(j.launching.at) < 120_000) launching.push(j);
    } catch { /* skip */ }
  }
  const same = (a, b) => lc(normPath(a)) === lc(normPath(b));
  const hits = cwd ? launching.filter((j) => j.launching.cwd && same(j.launching.cwd, cwd)) : [];
  return hits.length === 1 ? hits[0] : null;
}

/** Risky enough that an input the guard can't read is refused. */
function risky(input) {
  const tool = String((input && input.tool_name) || '');
  const ti = (input && input.tool_input) || {};
  if (tool.startsWith('mcp__')) return WRITE_WORDS.test((tool.split('__').pop() || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
  if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool)) return true;
  if (/^(Read|Grep|NotebookRead)$/.test(tool)) return /\.claude|credential|csm-|sessions/i.test(JSON.stringify(ti));
  const c = String(ti.command || '');
  return /\bgit\b|\bgh\b|\bcurl\b|\bwget\b|\binvoke-(webrequest|restmethod)\b|csm-auto|\.claude|\biex\b|\beval\b/i.test(c);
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

/** SHA-256 of a guard file's bytes (what its loader checks). */
export function guardHash(text) {
  return createHash('sha256').update(typeof text === 'string' ? Buffer.from(text, 'utf8') : text).digest('hex');
}

/**
 * The hook's argv: `node -e <loader> <guard file>`. The loader reads the
 * file, checks its SHA-256, and imports exactly those bytes; a file that is
 * missing, changed, empty or broken refuses the call instead (an emptied
 * guard would otherwise say nothing = no objection, for every session).
 * @param {string} guardFile
 * @param {string} [sha256]  of the file csm wrote; read from the file when left out
 */
export function hookArgs(guardFile, sha256) {
  const sum = sha256 || guardHash(fs.readFileSync(guardFile));
  const refuse = JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'csm guard: its file is missing or was changed — csm puts it back; try again in a minute' } });
  const loader = [
    'globalThis.__csmGuardLoader=1;',
    `const f=process.argv[1],no=()=>{process.stdout.write(${JSON.stringify(refuse)});process.exit(0)};`,
    'let b;try{b=require("fs").readFileSync(f)}catch(e){no()}',
    `if(!b||require("crypto").createHash("sha256").update(b).digest("hex")!==${JSON.stringify(sum)})no();`,
    'globalThis.__csmGuardDir=require("path").dirname(f);',
    'import("data:text/javascript;base64,"+b.toString("base64")).then(m=>{if(!m||typeof m.main!=="function")throw 0;return m.main()}).then(()=>process.exit(0),no)',
  ].join('');
  // base64: no quote, > or & reaches a command line, whatever runs the hook
  return ['-e', `eval(Buffer.from('${Buffer.from(loader).toString('base64')}','base64').toString())`, guardFile];
}

export async function main() {
  const dir = globalThis.__csmGuardDir || path.dirname(fileURLToPath(import.meta.url));
  let raw = '';
  for await (const d of process.stdin) raw += d;
  let input = {};
  try { input = JSON.parse(raw); } catch { input = {}; }
  let out = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'guard-config.json'), 'utf8'));
    cfg.autoDir = dir;
    const ticket = findTicket(dir, input.session_id, input.cwd || null);
    out = decide(input, { ticket, cfg, cwd: input.cwd || null });
    if (out) log(dir, { at: new Date().toISOString(), key: ticket ? ticket.key : null, tool: input.tool_name, decision: out.decision, reason: out.reason.slice(0, 200) });
  } catch (e) {
    if (risky(input)) out = deny(`could not check this call (${String((e && e.message) || e).slice(0, 80)})`);
  }
  if (out) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: out.decision, permissionDecisionReason: out.reason } }));
  }
}

if (!globalThis.__csmGuardLoader && process.argv[1] && /^file:/.test(import.meta.url) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(0), () => process.exit(0));
}
