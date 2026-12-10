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
  let i = 0;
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

/**
 * The colours of a terminal csm opens now.
 *  - `scheme`: WT colour scheme name, or null (keep the profile's own);
 *  - `claudeTheme`: 'light' when the terminal is light — claude's default dark
 *    theme paints dark boxes behind messages that are unreadable on a light
 *    background — passed as `claude --settings <file with {"theme":"light"}>`.
 * @param {import('./settings.js').Settings} settings
 * @param {'dark'|'light'|null|undefined} uiTheme  csm's theme right now (the page's)
 * @returns {{ scheme: string|null, claudeTheme: 'light'|null }}
 */
export function schemeFor(settings, uiTheme) {
  const mode = settings && settings.terminalColors;
  const names = (settings && settings.terminalSchemes) || CSM_SCHEMES;
  const theme = mode === 'dark' || mode === 'light' ? mode
    : mode === 'follow' && (uiTheme === 'dark' || uiTheme === 'light') ? uiTheme
      : null;
  if (!theme) return { scheme: null, claudeTheme: null };
  return { scheme: names[theme] || CSM_SCHEMES[theme], claudeTheme: theme === 'light' ? 'light' : null };
}

/**
 * A settings file csm owns, passed to claude with `--settings` so a
 * conversation in a light terminal uses claude's light theme. Only `theme` is
 * in it; claude merges it over the user's own settings for that process.
 * @param {'light'|'dark'} theme
 * @returns {string|null} its path, or null when it can't be written
 */
export function claudeThemeFile(theme) {
  if (theme !== 'light' && theme !== 'dark') return null;
  const file = path.join(configDir(), `csm-claude-theme-${theme}.json`);
  const text = `${JSON.stringify({ theme })}\n`;
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) fs.writeFileSync(file, text, 'utf8');
    return file;
  } catch {
    return null;
  }
}
