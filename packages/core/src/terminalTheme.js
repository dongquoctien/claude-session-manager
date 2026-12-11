import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configDir } from './paths.js';
import { CSM_SCHEMES } from './settings.js';

/**
 * Terminal colours that follow csm: two Windows Terminal colour schemes in
 * csm's palette ("CSM Dark", "CSM Light"), installed as a WT *fragment* —
 * the user's own settings.json is never touched — and picked per launch with
 * `wt --colorScheme <name>` (launcher.js).
 *
 * Windows Terminal reads fragments when it starts, so a WT that was already
 * running only knows the new schemes after all its windows are closed once;
 * until then it ignores the unknown name and uses the profile's own colours.
 */

/** csm's palette (packages/ui/public/style.css) as full 16-colour tables. */
export const CSM_PALETTE = {
  dark: {
    background: '#1A1815',
    foreground: '#ECE6DB',
    cursorColor: '#D97757',
    selectionBackground: '#4A4236',
    black: '#2A2520',
    red: '#E06A5A',
    green: '#7FC8A0',
    yellow: '#E0A458',
    blue: '#74A9DD',
    purple: '#C08ADB',
    cyan: '#6CC4C4',
    white: '#D8D0C3',
    brightBlack: '#9A9286',
    brightRed: '#F08A7A',
    brightGreen: '#9FDCB8',
    brightYellow: '#F0C080',
    brightBlue: '#96C0EA',
    brightPurple: '#D4A8E8',
    brightCyan: '#8FD8D8',
    brightWhite: '#F7F3EC',
  },
  light: {
    background: '#F7F3EC',
    foreground: '#2B2620',
    cursorColor: '#C25D3C',
    selectionBackground: '#E3D8C6',
    black: '#2B2620',
    red: '#C84F3F',
    green: '#3F9D6E',
    yellow: '#B97F2E',
    blue: '#2F6DB3',
    purple: '#9A5FC0',
    cyan: '#2A8A8A',
    white: '#DDD3C4',
    brightBlack: '#7A7164',
    brightRed: '#A83A2C',
    brightGreen: '#2E7F56',
    brightYellow: '#946419',
    brightBlue: '#22578F',
    brightPurple: '#7C449E',
    brightCyan: '#1F6F6F',
    brightWhite: '#FFFDF8',
  },
};

/** The fragment: `{ schemes: [CSM Dark, CSM Light] }`. */
export function terminalFragment() {
  return {
    $help: 'Colour schemes of Claude Session Manager (csm). Written by csm; it is rewritten when csm changes them.',
    schemes: [
      { name: CSM_SCHEMES.dark, ...CSM_PALETTE.dark },
      { name: CSM_SCHEMES.light, ...CSM_PALETTE.light },
    ],
  };
}

/**
 * Where WT looks for fragments of an app installed for one user:
 * `%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\<app>\<file>.json`.
 * @param {string} [localAppData]
 */
export function fragmentPath(localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')) {
  return path.join(localAppData, 'Microsoft', 'Windows Terminal', 'Fragments', 'Claude Session Manager', 'csm.json');
}

/**
 * Write the fragment when it is missing or different (Windows only).
 * @param {{ file?: string, platform?: string }} [opts]
 * @returns {Promise<{ ok: boolean, path: string|null, written: boolean, error?: string }>}
 */
export async function installTerminalSchemes(opts = {}) {
  if ((opts.platform || process.platform) !== 'win32') return { ok: false, path: null, written: false, error: 'Windows Terminal only' };
  const file = opts.file || fragmentPath();
  const text = `${JSON.stringify(terminalFragment(), null, 2)}\n`;
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return { ok: true, path: file, written: false };
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, text, 'utf8');
    await fsp.rename(tmp, file);
    return { ok: true, path: file, written: true };
  } catch (err) {
    return { ok: false, path: file, written: false, error: String(err && err.message ? err.message : err) };
  }
}

/**
 * JSON with comments and trailing commas (Windows Terminal's settings.json)
 * → plain JSON text. Strings are kept as they are ("https://…" has `//`).
 * @param {string} text
 */
export function stripJsonc(text) {
  let out = '';
  // A byte order mark is not JSON whitespace: JSON.parse would reject it.
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
    } else {
      out += c;
      i++;
    }
  }
  // trailing commas: `,` followed only by whitespace and `}` / `]`
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/**
 * Names of the colour schemes Windows Terminal has: from its settings.json
 * (Store and unpackaged installs; read only) and from the fragments. For the
 * scheme pickers in Task settings. Never throws.
 * @param {{ localAppData?: string }} [opts]
 * @returns {string[]}
 */
export function listTerminalSchemes(opts = {}) {
  const base = opts.localAppData || process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const names = new Set([CSM_SCHEMES.dark, CSM_SCHEMES.light]);
  const add = (json) => {
    for (const s of Array.isArray(json && json.schemes) ? json.schemes : []) {
      if (s && typeof s.name === 'string' && s.name.length <= 60) names.add(s.name);
    }
  };
  const files = [
    path.join(base, 'Packages', 'Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(base, 'Packages', 'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(base, 'Microsoft', 'Windows Terminal', 'settings.json'),
  ];
  for (const f of files) {
    try { add(JSON.parse(stripJsonc(fs.readFileSync(f, 'utf8')))); } catch { /* not there / not JSON */ }
  }
  try {
    const dir = path.join(base, 'Microsoft', 'Windows Terminal', 'Fragments');
    for (const app of fs.readdirSync(dir)) {
      for (const f of fs.readdirSync(path.join(dir, app))) {
        if (f.endsWith('.json')) {
          try { add(JSON.parse(stripJsonc(fs.readFileSync(path.join(dir, app, f), 'utf8')))); } catch { /* skip */ }
        }
      }
    }
  } catch { /* no fragments */ }
  return [...names].sort((a, b) => a.localeCompare(b));
}

// ------------------------------------------------------------ tab bar
//
// The tab bar (the title bar: tabs are drawn in it) is NOT part of a colour
// scheme: it comes from Windows Terminal's *theme*, one for the whole app, set
// only in settings.json — fragments can't hold themes (verified in WT's
// SettingsLoader::_parseFragment: profiles, schemes and actions only), and
// `wt` has no option for it. So a CSM Light tab sat under a dark tab bar.
// WT's themes accept the colour `terminalBackground` = "the background of the
// pane in front", re-read whenever the focus moves: a theme using it for the
// tab row follows every tab's own colours (Microsoft's "Seamless" example),
// and WT picks dark or light text and caption buttons from that colour.
// csm writes such a theme only when the user asks (Task settings): the edit
// is made in place — comments, order and spacing of the file are kept — and
// the file is copied to settings.json.csm-backup first.

/** Name of csm's theme in Windows Terminal's settings.json. */
export const CSM_TABBAR_THEME = 'CSM Follow';

/**
 * Windows Terminal's settings.json files on this machine: Store, Preview,
 * unpackaged. Each install has its own.
 * @param {string} [localAppData]
 * @returns {string[]}
 */
export function wtSettingsFiles(localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')) {
  return [
    path.join(localAppData, 'Packages', 'Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localAppData, 'Packages', 'Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe', 'LocalState', 'settings.json'),
    path.join(localAppData, 'Microsoft', 'Windows Terminal', 'settings.json'),
  ].filter((f) => fs.existsSync(f));
}

/**
 * The theme: tab row and the tab in front in the colour of the terminal in
 * front; the other tabs a light grey veil over it, so they stand apart on a
 * light row and on a dark one. (`terminalBackground` for them — a 30% tint of
 * their own colour — made tabs of the same scheme vanish into the row:
 * which tab was in front couldn't be told.)
 * @param {'dark'|'light'|'system'} applicationTheme  menus, command palette
 */
export function tabBarTheme(applicationTheme = 'dark') {
  return {
    name: CSM_TABBAR_THEME,
    tab: { background: 'terminalBackground', unfocusedBackground: '#8080802E', showCloseButton: 'always' },
    tabRow: { background: 'terminalBackground', unfocusedBackground: 'terminalBackground' },
    window: { applicationTheme },
  };
}

/**
 * Light or dark menus of the theme in use (`theme` = a name, or
 * `{ light, dark }` = follow Windows). A theme of the user's keeps its own.
 * @param {*} settings  parsed settings.json
 * @returns {'dark'|'light'|'system'}
 */
function applicationThemeOf(settings) {
  const t = settings && settings.theme;
  if (t && typeof t === 'object') return 'system';
  const name = typeof t === 'string' ? t.replace(/^legacy/i, '').toLowerCase() : 'dark';
  if (name === 'dark' || name === 'light' || name === 'system') return name;
  const own = Array.isArray(settings.themes) ? settings.themes.find((x) => x && x.name === t) : null;
  const app = own && own.window && own.window.applicationTheme;
  return app === 'light' || app === 'system' ? app : 'dark';
}

// A tiny JSONC scanner: where values are in the text, so one value can be
// replaced and the rest of the file stays byte for byte.

/** Skip whitespace and comments. */
function skipWs(text, i) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text.startsWith('//', i)) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      return i;
    }
  }
}

/** Index just past the value that starts at `i`. */
function valueEnd(text, i) {
  const c = text[i];
  if (c === '"') {
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    return j + 1;
  }
  if (c === '{' || c === '[') {
    let depth = 0;
    let j = i;
    while (j < text.length) {
      j = skipWs(text, j);
      const d = text[j];
      if (d === '"') { j = valueEnd(text, j); continue; }
      if (d === '{' || d === '[') depth++;
      else if (d === '}' || d === ']') { depth--; if (depth === 0) return j + 1; }
      j++;
    }
    throw new Error('unclosed { or [');
  }
  let j = i;
  while (j < text.length && !/[\s,}\]/]/.test(text[j])) j++;
  if (j === i) throw new Error(`unexpected "${c}"`);
  return j;
}

/**
 * The members of the object at `open` (`{`).
 * @returns {{ key: string, start: number, end: number }[]}  value spans
 */
function objectMembers(text, open) {
  const out = [];
  let i = skipWs(text, open + 1);
  while (i < text.length && text[i] !== '}') {
    const kEnd = valueEnd(text, i);
    const key = JSON.parse(text.slice(i, kEnd));
    i = skipWs(text, kEnd);
    if (text[i] !== ':') throw new Error(`":" expected after "${key}"`);
    const start = skipWs(text, i + 1);
    const end = valueEnd(text, start);
    out.push({ key, start, end });
    i = skipWs(text, end);
    if (text[i] === ',') i = skipWs(text, i + 1);
  }
  return out;
}

/** The elements of the array at `open` (`[`). @returns {{ start: number, end: number }[]} */
function arrayElements(text, open) {
  const out = [];
  let i = skipWs(text, open + 1);
  while (i < text.length && text[i] !== ']') {
    const end = valueEnd(text, i);
    out.push({ start: i, end });
    i = skipWs(text, end);
    if (text[i] === ',') i = skipWs(text, i + 1);
  }
  return out;
}

/** Whitespace at the start of the line `i` is on. */
function lineIndent(text, i) {
  const ls = text.lastIndexOf('\n', i - 1) + 1;
  return /^[ \t]*/.exec(text.slice(ls))[0];
}

/** One indent step of the file (WT writes 4 spaces). */
function indentUnit(text) {
  const m = /\n([ \t]+)"/.exec(text);
  return m ? m[1] : '    ';
}

/** `value` as JSON, its later lines indented to sit at `indent`. */
function jsonAt(value, unit, indent) {
  return JSON.stringify(value, null, unit).replace(/\n/g, `\n${indent}`);
}

/**
 * Turn csm's tab bar on or off in the text of a settings.json. Pure: the
 * text in, the new text out; only the `theme` value changes and, when
 * turning on, csm's entry in `themes` is added (or rewritten).
 * @param {string} text
 * @param {{ follow: boolean, restore?: * }} opts
 *   restore: the `theme` value to put back (what it was before), when known
 * @returns {{ text: string, changed: boolean, previous: * }}
 *   previous: the `theme` value the text had (undefined = none)
 */
export function editTabBarTheme(text, opts) {
  const parsed = JSON.parse(stripJsonc(text));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json is not a JSON object');
  const previous = parsed.theme;
  const open = skipWs(text, text.charCodeAt(0) === 0xfeff ? 1 : 0);
  if (text[open] !== '{') throw new Error('settings.json is not a JSON object');
  const members = objectMembers(text, open);
  const member = (k) => members.find((m) => m.key === k);
  const unit = indentUnit(text);
  const edits = []; // { start, end, text }, applied from the end
  const head = []; // members to add at the top of the object

  if (opts.follow) {
    const theme = tabBarTheme(applicationThemeOf(parsed));
    const themes = member('themes');
    if (themes && text[themes.start] === '[') {
      const items = arrayElements(text, themes.start);
      const mine = items.find((it) => {
        try { return JSON.parse(stripJsonc(text.slice(it.start, it.end))).name === CSM_TABBAR_THEME; } catch { return false; }
      });
      if (mine) {
        edits.push({ start: mine.start, end: mine.end, text: jsonAt(theme, unit, lineIndent(text, mine.start)) });
      } else {
        const outer = lineIndent(text, themes.start);
        const inner = outer + unit;
        edits.push(items.length
          ? { start: themes.start + 1, end: themes.start + 1, text: `\n${inner}${jsonAt(theme, unit, inner)},` }
          : { start: themes.start, end: themes.end, text: `[\n${inner}${jsonAt(theme, unit, inner)}\n${outer}]` });
      }
    } else if (themes) {
      throw new Error('"themes" in settings.json is not a list');
    } else {
      head.push(['themes', [theme]]);
    }
    const cur = member('theme');
    if (cur) edits.push({ start: cur.start, end: cur.end, text: JSON.stringify(CSM_TABBAR_THEME) });
    else head.push(['theme', CSM_TABBAR_THEME]);
  } else {
    const cur = member('theme');
    // Put back only csm's own: a theme the user chose since then stays.
    if (cur && previous === CSM_TABBAR_THEME) {
      const own = Array.isArray(parsed.themes) ? parsed.themes.find((x) => x && x.name === CSM_TABBAR_THEME) : null;
      const back = opts.restore !== undefined && opts.restore !== CSM_TABBAR_THEME ? opts.restore
        : (own && own.window && own.window.applicationTheme) || 'dark';
      edits.push({ start: cur.start, end: cur.end, text: jsonAt(back, unit, lineIndent(text, cur.start)) });
    }
  }

  if (head.length) {
    const indent = members.length ? lineIndent(text, members[0].start) : unit;
    const add = head.map(([k, v]) => `\n${indent}${JSON.stringify(k)}: ${jsonAt(v, unit, indent)},`).join('');
    // An empty object gets no trailing comma: `{ "theme": … }`.
    edits.push({ start: open + 1, end: open + 1, text: members.length ? add : add.replace(/,$/, '\n') });
  }
  if (!edits.length) return { text, changed: false, previous };

  // Same line ends as the file (JSON.stringify puts no raw newline in a string).
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text.replace(/\n/g, eol) + out.slice(e.end);
  // Never write something Windows Terminal can't read.
  const check = JSON.parse(stripJsonc(out));
  if (opts.follow && (check.theme !== CSM_TABBAR_THEME || !check.themes.some((x) => x && x.name === CSM_TABBAR_THEME))) {
    throw new Error('the edit did not take');
  }
  return { text: out, changed: out !== text, previous };
}

/**
 * Whether Windows Terminal's tab bar follows the terminal colours now, per
 * settings.json. Never throws.
 * @param {{ files?: string[] }} [opts]
 * @returns {{ files: { path: string, follows: boolean, theme: *, error?: string }[], follows: boolean }}
 */
export function tabBarState(opts = {}) {
  const files = (opts.files || wtSettingsFiles()).map((f) => {
    try {
      const s = JSON.parse(stripJsonc(fs.readFileSync(f, 'utf8')));
      const own = Array.isArray(s.themes) ? s.themes.find((x) => x && x.name === CSM_TABBAR_THEME) : null;
      return { path: f, follows: s.theme === CSM_TABBAR_THEME && !!own, theme: s.theme === undefined ? null : s.theme };
    } catch (err) {
      return { path: f, follows: false, theme: null, error: String(err && err.message ? err.message : err) };
    }
  });
  return { files, follows: files.length > 0 && files.every((f) => f.follows) };
}

/**
 * Turn the tab bar's following on or off in every settings.json found.
 * Copies each file to `settings.json.csm-backup` before writing it.
 * @param {boolean} follow
 * @param {{ files?: string[], previous?: Record<string, *> }} [opts]
 *   previous: file → the `theme` value it had before csm's (to put back)
 * @returns {Promise<{ path: string, ok: boolean, changed: boolean, previous?: *, error?: string }[]>}
 */
export async function setTabBarFollows(follow, opts = {}) {
  const out = [];
  for (const file of opts.files || wtSettingsFiles()) {
    try {
      const text = await fsp.readFile(file, 'utf8');
      const prev = opts.previous && Object.prototype.hasOwnProperty.call(opts.previous, file) ? opts.previous[file] : undefined;
      const r = editTabBarTheme(text, { follow, restore: prev });
      if (r.changed) {
        await fsp.writeFile(`${file}.csm-backup`, text, 'utf8');
        const tmp = `${file}.${process.pid}.tmp`;
        await fsp.writeFile(tmp, r.text, 'utf8');
        await fsp.rename(tmp, file);
      }
      out.push({ path: file, ok: true, changed: r.changed, previous: r.previous });
    } catch (err) {
      out.push({ path: file, ok: false, changed: false, error: String(err && err.message ? err.message : err) });
    }
  }
  return out;
}

/**
 * The colours of a terminal csm opens now.
 *  - `scheme`: WT colour scheme name, or null (keep the profile's own);
 *  - `claudeTheme`: 'auto' whenever csm picks the colours, passed as
 *    `claude --settings <file with {"theme":"auto"}>`. Claude's own themes
 *    paint boxes behind messages in fixed colours over the terminal's default
 *    text colour: its light theme puts an expanded tool block on #FCFCFC, so
 *    in a dark tab that block is light text on white; its dark theme puts dark
 *    boxes in a light tab. "Auto (match terminal)" asks the terminal for its
 *    background (OSC 11) at start and again when the terminal reports a colour
 *    change (DEC mode 2031), so it matches the tab's REAL colours — also when
 *    WT ignored `--colorScheme` (scheme not loaded yet) or the tab's colours
 *    changed later. Forcing "light" did not: a tab that ended up dark got
 *    light-theme boxes.
 * @param {import('./settings.js').Settings} settings
 * @param {'dark'|'light'|null|undefined} uiTheme  csm's theme right now (the page's)
 * @returns {{ scheme: string|null, claudeTheme: 'auto'|null }}
 */
export function schemeFor(settings, uiTheme) {
  const mode = settings && settings.terminalColors;
  const names = (settings && settings.terminalSchemes) || CSM_SCHEMES;
  const theme = mode === 'dark' || mode === 'light' ? mode
    : mode === 'follow' && (uiTheme === 'dark' || uiTheme === 'light') ? uiTheme
      : null;
  if (!theme) return { scheme: null, claudeTheme: null };
  return { scheme: names[theme] || CSM_SCHEMES[theme], claudeTheme: 'auto' };
}

/**
 * A settings file csm owns, passed to claude with `--settings` so claude's
 * theme matches the terminal. Only `theme` is in it; claude merges it over
 * the user's own settings for that process.
 * @param {'auto'|'light'|'dark'} theme
 * @returns {string|null} its path, or null when it can't be written
 */
export function claudeThemeFile(theme) {
  if (theme !== 'auto' && theme !== 'light' && theme !== 'dark') return null;
  const file = path.join(configDir(), `csm-claude-theme-${theme}.json`);
  const text = `${JSON.stringify({ theme })}\n`;
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text, 'utf8');
    return file;
  } catch {
    return null;
  }
}
