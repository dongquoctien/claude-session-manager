/**
 * The pure part of msSession.js (no Electron): which addresses are fetched,
 * where a workbook is downloaded from, and what an answer means.
 */

/** Only SharePoint Online addresses are ever fetched with the user's sign-in. */
export const SHAREPOINT = /^https:\/\/[a-z0-9-]+\.sharepoint\.com\//i;

/** A sharing link (https://….sharepoint.com/:x:/…). */
const isShareLink = (u) => /^https:\/\/[^/]+\/:x:\//i.test(u);

/**
 * Where the file itself is downloaded: `?download=1` (sharing link or the
 * file's address), else SharePoint's download page for that file.
 * @param {string} url @returns {string[]}
 */
export function downloadUrls(url) {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  const out = [`${u.href}?download=1`];
  if (!isShareLink(url)) {
    // /sites/<name>/… /teams/<name>/… /personal/<owner>/…: the site is its first two folders.
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length > 3 && /^(sites|teams|personal)$/i.test(segs[0])) {
      out.push(`${u.origin}/${segs[0]}/${segs[1]}/_layouts/15/download.aspx?SourceUrl=${encodeURIComponent(decodeURIComponent(u.pathname))}`);
    }
  }
  return out;
}

/** An .xlsx (a zip) and not a web page. */
export const isZip = (buf) => !!buf && buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;

/**
 * What a download answer means.
 * @param {{ status: number, ok: boolean, url: string, buf: Buffer }} res  url: where it landed after redirects
 * @returns {{ ok: true } | { ok: false, code: 'signin'|'http', error: string }}
 *   signin: the sign-in page (Microsoft's or the company's own), or refused
 */
export function downloadVerdict(res) {
  if (res.ok && isZip(res.buf)) return { ok: true };
  let host = '';
  try { host = new URL(res.url).host.toLowerCase(); } catch { /* none */ }
  if (res.status === 401 || res.status === 403 || !host.endsWith('.sharepoint.com') || /\/_forms\/|\/_layouts\/15\/authenticate/i.test(res.url)) {
    return { ok: false, code: 'signin', error: 'not signed in to SharePoint' };
  }
  return { ok: false, code: 'http', error: res.ok ? 'SharePoint gave back a page, not the workbook' : `SharePoint answered ${res.status}` };
}
