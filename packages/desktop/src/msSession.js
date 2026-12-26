import { BrowserWindow, session } from 'electron';
import { SHAREPOINT, downloadUrls, downloadVerdict } from './msUrls.js';

/**
 * The user's own Microsoft sign-in, inside the desktop app, so the staging
 * workbook can be downloaded straight from SharePoint (core/xlsx.js reads it
 * in milliseconds) instead of opening it in a hidden Excel.
 *
 * No app registration and no Graph permission: the user signs in once in an
 * ordinary browser window of the app (Microsoft's own sign-in pages, their
 * MFA), and SharePoint keeps them signed in with its cookies, as in a
 * browser. Those cookies stay in this app's own browser storage (a session
 * partition of its own, on this computer; Chromium encrypts cookies with the
 * user's Windows login), are only ever sent to SharePoint by Chromium itself,
 * and never reach the page, the agent's answers or a log.
 *
 * Only *.sharepoint.com addresses are fetched. Writes never go this way:
 * they stay on Excel (the workbook is edited by many people at once; Excel
 * merges, a whole-file upload would not).
 */

const PARTITION = 'persist:csm-microsoft';
const SIGN_IN_MS = 10 * 60_000;
const FETCH_MS = 60_000;

/**
 * @param {{ partition?: string, fetchMs?: number }} [opts]
 */
export function createMsSession(opts = {}) {
  const partition = opts.partition || PARTITION;
  const ses = () => session.fromPartition(partition);
  /** @type {Promise<any>|null} */
  let signing = null;

  /**
   * Download the workbook as SharePoint holds it now.
   * @param {string} url  the file's own address or a sharing link (https://….sharepoint.com/…)
   * @returns {Promise<{ ok: true, buf: Buffer, ms: number } | { ok: false, code: 'signin'|'http'|'net'|'url', error: string }>}
   *   signin: not signed in (or no longer)
   */
  async function download(url) {
    if (typeof url !== 'string' || !SHAREPOINT.test(url)) return { ok: false, code: 'url', error: 'only SharePoint addresses are read' };
    const t0 = Date.now();
    let last = { ok: false, code: 'http', error: 'no answer' };
    for (const u of downloadUrls(url)) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), opts.fetchMs || FETCH_MS);
      try {
        const res = await ses().fetch(u, { redirect: 'follow', cache: 'no-store', signal: ctl.signal });
        const buf = Buffer.from(await res.arrayBuffer());
        const v = downloadVerdict({ status: res.status, ok: res.ok, url: res.url, buf });
        if (v.ok) return { ok: true, buf, ms: Date.now() - t0 };
        if (v.code === 'signin') return v;
        last = v; // a page instead of the file: the next address
      } catch (err) {
        last = { ok: false, code: 'net', error: err && err.name === 'AbortError' ? 'SharePoint did not answer in time' : String((err && err.message) || err) };
      } finally {
        clearTimeout(timer);
      }
    }
    return last;
  }

  /**
   * Open a sign-in window on that SharePoint site and wait until the
   * workbook downloads (or the window is closed, or 10 minutes pass).
   * @param {string} url
   * @param {{ parent?: Electron.BrowserWindow, icon?: string }} [o]
   * @returns {Promise<{ ok: true } | { ok: false, code: 'closed'|'timeout'|'url', error: string }>}
   */
  function signIn(url, o = {}) {
    if (typeof url !== 'string' || !SHAREPOINT.test(url)) return Promise.resolve({ ok: false, code: 'url', error: 'only SharePoint addresses are read' });
    if (signing) return signing;
    signing = new Promise((resolve) => {
      const win = new BrowserWindow({
        width: 520,
        height: 700,
        title: 'Sign in to SharePoint — Claude Session Manager',
        autoHideMenuBar: true,
        // Above the floating list (always on top), where it was asked from.
        alwaysOnTop: true,
        ...(o.icon ? { icon: o.icon } : {}),
        webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      let done = false;
      let checking = false;
      const finish = (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ses().removeListener('will-download', onDl);
        if (!win.isDestroyed()) win.destroy();
        resolve(r);
      };
      const timer = setTimeout(() => finish({ ok: false, code: 'timeout', error: 'Sign-in was not finished within 10 minutes.' }), SIGN_IN_MS);
      // Sign-in pages need no other window; links never open inside this one.
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      // Landed on the site: try the download (the cookies are in place once it works).
      const check = async (_e, where) => {
        if (done || checking) return;
        let host = '';
        try { host = new URL(where).host.toLowerCase(); } catch { return; }
        if (!host.endsWith('.sharepoint.com')) return;
        checking = true;
        const r = await download(url);
        checking = false;
        if (r.ok) finish({ ok: true });
      };
      win.webContents.on('did-navigate', check);
      win.webContents.on('did-navigate-in-page', check);
      // The file itself came back to the window: signed in. Not saved anywhere.
      function onDl(e, item, wc) {
        if (wc !== win.webContents) return;
        e.preventDefault();
        check(null, item.getURL());
      }
      ses().on('will-download', onDl);
      win.on('closed', () => finish({ ok: false, code: 'closed', error: 'The sign-in window was closed.' }));
      const site = new URL(url);
      win.loadURL(`${site.origin}/`).catch(() => { /* a redirect to the sign-in page aborts the first load: fine */ });
    }).finally(() => { signing = null; });
    return signing;
  }

  /** Forget the sign-in (its cookies and storage). */
  async function signOut() {
    await ses().clearStorageData();
  }

  return { download, signIn, signOut };
}
