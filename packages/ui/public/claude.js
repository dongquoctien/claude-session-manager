/**
 * Claude Code on this computer (GET /api/claude): a strip above the list
 * when it is missing or signed out, and a dialog that says how to install it.
 * csm never installs anything: it shows the official commands to copy.
 *
 * Without Claude Code the list, Jira, GitHub, the staging sheet and deploys
 * all work; opening a conversation, New session, Start / next steps, Auto and
 * Claude reading Jira comments wait for it.
 */

/**
 * @param {Object} ctx
 */
export function createClaude(ctx) {
  const { api, el, icon, toast } = ctx;
  const $banner = document.getElementById('claude-banner');
  const $overlay = document.getElementById('claude-overlay');
  const $modal = $overlay.querySelector('.modal-claude');
  let st = null;
  let dismissed = sessionStorage.getItem('csm-claude-banner') === '1';

  async function check(fresh) {
    try {
      st = await api(`/api/claude${fresh ? '?fresh=1' : ''}`);
    } catch { st = null; }
    paintBanner();
    if (!$overlay.hidden) paintDialog();
    return st;
  }

  function why(s) {
    if (!s) return '';
    if (s.state === 'none') return 'Claude Code is not installed on this computer';
    if (s.state === 'signedout') return 'Claude Code is not signed in';
    return '';
  }

  function paintBanner() {
    const w = why(st);
    $banner.hidden = !w || dismissed;
    if (!w) return;
    const x = el('button', 'icon-btn');
    x.type = 'button';
    x.setAttribute('aria-label', 'Hide until the next start');
    x.title = 'Hide until the next start';
    x.append(icon('x'));
    x.addEventListener('click', () => { dismissed = true; sessionStorage.setItem('csm-claude-banner', '1'); paintBanner(); });
    const more = el('button', 'btn btn-link btn-sm', st.state === 'none' ? 'How to install…' : 'How to sign in…');
    more.type = 'button';
    more.addEventListener('click', () => openDialog());
    $banner.replaceChildren(icon('circle-alert'), el('span', 'grow', `${w}. The list, Jira and GitHub work; opening a conversation, New session and Auto wait for it.`), more, x);
  }

  function copyRow(cmd) {
    const row = el('div', 'cl-cmd');
    row.append(el('code', null, cmd));
    const b = el('button', 'btn btn-ghost btn-sm');
    b.type = 'button';
    b.append(icon('file-text'), el('span', null, 'Copy'));
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(cmd); toast('Copied — paste it in a terminal'); } catch { toast('Could not copy: select the text instead', 'warn'); }
    });
    row.append(b);
    return row;
  }

  function paintDialog() {
    const head = el('div', 'modal-head');
    head.append(icon('sparkles', 'modal-icon modal-icon-accent'), el('h2', null, 'Claude Code'));
    const body = el('div', 'cl-body');
    const s = st || {};
    const line = (ok, text) => { const d = el('div', `cl-line ${ok ? 'ok' : 'no'}`); d.append(icon(ok ? 'circle-check' : 'circle-alert'), el('span', null, text)); return d; };
    if (!st) body.append(el('p', 'hint', 'Could not ask the agent.'));
    else {
      body.append(line(s.state !== 'none', s.state === 'none' ? 'Not installed (not on PATH, not in the usual folders)' : `Installed${s.version ? ` · version ${s.version}` : ''}${s.onPath ? '' : ' · found outside PATH'}`));
      if (s.state !== 'none') body.append(line(s.state === 'ok', s.state === 'ok' ? `Signed in${s.plan ? ` · ${s.plan}` : ''}` : 'Not signed in'));
      if (s.state !== 'none') {
        // features.auto is false while signed out too: say which it is.
        const why = s.shim ? 'Auto needs the native install (this one is the npm package)'
          : s.features && s.features.auto ? 'Auto works with this version'
            : s.state === 'signedout' ? 'Auto works once Claude Code is signed in' : 'Auto needs version 2.1.233 or newer';
        body.append(line(!!(s.features && s.features.auto) && !s.shim, why));
      }
    }
    if (s.state === 'none' || s.shim) {
      body.append(el('div', 'field-label', 'Install it (in PowerShell or a terminal)'));
      const cmds = s.platform === 'win32' ? (s.install && s.install.windows) || [] : (s.install && s.install.unix) || [];
      for (const c of cmds) body.append(copyRow(c));
      body.append(el('p', 'hint', 'Then open a new terminal, run claude once and sign in. csm finds it by itself (also when it is not on PATH yet).'));
    } else if (s.state === 'signedout') {
      body.append(el('div', 'field-label', 'Sign in'));
      body.append(copyRow('claude auth login'));
    } else if (s.state === 'ok' && s.features && !s.features.auto) {
      body.append(el('div', 'field-label', 'Update it'));
      body.append(copyRow('claude update'));
    }
    if (s.install && /^https:\/\//.test(s.install.docs || '')) {
      const a = el('a', 'btn btn-link btn-sm', 'Setup guide on code.claude.com');
      a.href = s.install.docs;
      a.target = '_blank';
      a.rel = 'noopener';
      body.append(a);
    }
    const actions = el('div', 'modal-actions');
    const again = el('button', 'btn btn-ghost');
    again.type = 'button';
    again.append(icon('refresh'), el('span', null, 'Check again'));
    again.addEventListener('click', async () => {
      again.disabled = true;
      await check(true);
      again.disabled = false;
      toast(st && st.state === 'ok' ? `Claude Code ${st.version || ''} is ready` : why(st) || 'Checked');
    });
    const close = el('button', 'btn btn-primary', 'Close');
    close.type = 'button';
    close.addEventListener('click', closeDialog);
    actions.append(again, close);
    $modal.replaceChildren(head, body, actions);
  }

  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeDialog(); } }
  function openDialog() {
    $overlay.hidden = false;
    paintDialog();
    check(true);
    $overlay.ownerDocument.addEventListener('keydown', onKey, true);
  }
  function closeDialog() {
    $overlay.hidden = true;
    $overlay.ownerDocument.removeEventListener('keydown', onKey, true);
  }
  $overlay.addEventListener('mousedown', (e) => { if (e.target === $overlay) closeDialog(); });

  /** A 409 `needClaude` from any action: show the dialog (once per 30s). */
  let lastNeed = 0;
  function needed() {
    if (Date.now() - lastNeed < 30_000) return;
    lastNeed = Date.now();
    dismissed = false;
    openDialog();
  }

  check(false);
  return { check, openDialog, needed, state: () => st };
}
