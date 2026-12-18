import fs from 'node:fs/promises';
import path from 'node:path';
import { readSheet as excelRead } from './excel.js';

/**
 * From a sharing link (https://….sharepoint.com/:x:/g/…) to the address of
 * the file itself.
 *
 * Excel needs the latter. Verified: Workbooks.Open of a sharing link, with or
 * without its query, "works" but opens the sign-in WEB PAGE as a one-cell
 * sheet (FileFormat 44). With ?download=1 it opens the real table, but that
 * is a downloaded copy: saving it would not reach the shared file.
 *
 * Office writes the address of every file opened in its desktop apps into
 * %APPDATA%\Microsoft\Office\Recent\<name>.url. A candidate from there is
 * taken only when it holds exactly what the link's download holds: changes
 * are written to it, so "looks like it" is not enough.
 */

/** @param {string} v  an address from cleanWorkbook */
export const isShareLink = (v) => /^https:\/\/[^/]+\/:x:\//i.test(v || '');

/**
 * Where the file of a sharing link is: "https://host/personal/owner/" (g/personal),
 * "https://host/sites/name/" (s) or "https://host/teams/name/" (t).
 * @param {string} link @returns {string|null}
 */
export function shareRoot(link) {
  const m = /^(https:\/\/[^/]+)\/:x:\/(?:g\/(personal|sites|teams)|([st]))\/([^/]+)\/[^/]+\/?$/i.exec(link || '');
  return m ? `${m[1]}/${m[2] || (m[3].toLowerCase() === 's' ? 'sites' : 'teams')}/${m[4]}/`.toLowerCase() : null;
}

/**
 * Workbooks on SharePoint that were opened in Excel on this computer, the
 * newest first.
 * @param {{ dir?: string }} [deps]
 * @returns {Promise<string[]>}
 */
export async function recentWorkbooks(deps = {}) {
  const dir = deps.dir || (process.env.APPDATA ? path.join(process.env.APPDATA, 'Microsoft', 'Office', 'Recent') : null);
  if (!dir) return [];
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => /\.url$/i.test(n));
  const all = await Promise.all(names.map(async (n) => {
    try {
      const f = path.join(dir, n);
      const [st, text] = await Promise.all([fs.stat(f), fs.readFile(f, 'utf8')]);
      const m = /^URL=(https:\/\/\S.*?)\s*$/im.exec(text);
      if (!m) return null;
      const u = new URL(m[1]);
      return /\.(xlsx|xlsm|xlsb)$/i.test(u.pathname) && !isShareLink(u.href) ? { at: st.mtimeMs, url: u.origin + u.pathname } : null;
    } catch {
      return null;
    }
  }));
  return [...new Set(all.filter(Boolean).sort((a, b) => b.at - a.at).map((x) => x.url))];
}

const MAX_TRIES = 3;

/**
 * @param {string} link  a sharing link from cleanWorkbook
 * @param {{ recent?: () => Promise<string[]>, readSheet?: typeof excelRead }} [deps]
 * @returns {Promise<{ ok: true, workbook: string, read: any } | { ok: false, code: 'link', error: string }>}
 *   read: what readSheet gave for it (so it need not be read again)
 */
export async function resolveShareLink(link, deps = {}) {
  const read = deps.readSheet || excelRead;
  const no = (error) => ({ ok: false, code: 'link', error });
  const HOW = 'Open it once in the Excel desktop app (in the browser: Editing › Open in Desktop App) and try again. Or in Excel: File › Info › Copy path, and paste that here.';
  const root = shareRoot(link);
  const found = root ? (await (deps.recent || recentWorkbooks)()).filter((u) => u.toLowerCase().startsWith(root)).slice(0, MAX_TRIES) : [];
  if (!found.length) return no(`This is a sharing link: it opens a web page, not the file itself. ${HOW}`);

  const same = (a, b) => a.ok && b.ok && a.sheet === b.sheet && JSON.stringify(a.rows) === JSON.stringify(b.rows);
  // Twice: somebody can change a cell between the two reads.
  for (let i = 0; i < 2; i++) {
    const [copy, first] = await Promise.all([read(`${link}?download=1`), read(found[0])]);
    if (!copy.ok) {
      return copy.code === 'sheet' ? copy : no(`csm couldn't check which file this sharing link leads to. ${HOW}`);
    }
    const hits = same(copy, first) ? [{ workbook: found[0], read: first }] : [];
    for (const u of found.slice(1)) {
      const r = await read(u);
      if (same(copy, r)) hits.push({ workbook: u, read: r });
    }
    if (hits.length === 1) return { ok: true, ...hits[0] };
    if (hits.length) return no('Two files you opened hold the same as this sharing link. In Excel, open the right one, then File › Info › Copy path, and paste that here.');
  }
  return no(`csm couldn't find the file of this sharing link among the ones you opened in Excel. ${HOW}`);
}
