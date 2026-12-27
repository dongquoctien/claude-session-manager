/**
 * Set up csm (agent/src/setupService.js): one dialog that checks this
 * computer, imports a setup pack, says which parts of the settings are done
 * (each with its Task settings tab) and what Auto still needs. Opens once on a
 * first run (no settings yet), and from Task settings › App › Run setup….
 * Also Export setup pack… (the team's settings + ticked skills; the Auto
 * checklist only when ticked).
 *
 * csm never installs software: missing tools show the command to copy.
 */

const PARTS = [
  ['jira', 'Jira', 'jira', (p) => p.done ? `${p.site ? p.site.replace(/^https:\/\//, '') : ''} · ${p.keys.join(', ')}` : 'Site, e-mail, token and your project keys'],
  ['commands', 'Commands', 'tasks', (p) => p.done ? 'The task command is set' : 'The command that works on a ticket (/your-skill {key})'],
  ['github', 'GitHub', 'github', (p) => p.done ? `${p.repos} repo${p.repos === 1 ? '' : 's'}` : 'The repos your PRs are in'],
  ['deploys', 'Deploys', 'deploys', (p) => p.done ? p.envs.join(' · ') : 'Environments and their deploy workflows (optional)'],
  ['comments', 'Jira comments', 'notify', (p) => p.done ? `On${p.qa ? ` · ${p.qa} QA` : ''}` : 'QA results and questions (optional)'],
  ['staging', 'Staging sheet', 'staging', (p) => p.done ? 'Set' : p.on ? 'Your name in the sheet is missing' : 'A shared workbook (optional)'],
  ['today', 'Today’s plan', 'today', (p) => p.done ? `${p.files} file${p.files === 1 ? '' : 's'}` : 'The file of your morning list (optional)'],
];

/**
 * @param {Object} ctx
 */
export function createSetup(ctx) {
  const { api, el, icon, toast } = ctx;
  const $ = (id) => document.getElementById(id);
  const $overlay = $('setup-overlay');
  const $modal = $overlay.querySelector('.modal-setup');
  const $packOverlay = $('pack-overlay');
  const $packModal = $packOverlay.querySelector('.modal-pack');
  let data = null;
  /** The pack being imported: { pack, preview, name } */
  let incoming = null;
  let applying = false;
  /** This csm's version (for a pack's minCsm). */
  let appVersion = null;

  const line = (ok, label, text, extra) => {
    const d = el('div', `su-line ${ok === true ? 'ok' : ok === false ? 'no' : 'opt'}`);
    d.append(icon(ok === true ? 'circle-check' : ok === false ? 'circle-alert' : 'hourglass'), el('b', null, label), el('span', 'su-txt', text || ''));
    if (extra) d.append(extra);
    return d;
  };
  const small = (label, onClick, cls = 'btn-ghost') => {
    const b = el('button', `btn ${cls} btn-sm`, label);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  const copy = (cmd) => small('Copy', async () => {
    try { await navigator.clipboard.writeText(cmd); toast(`Copied: ${cmd}`); } catch { toast('Could not copy', 'warn'); }
  });

  async function load() {
    try { data = await api('/api/setup/check'); } catch (e) { data = { error: e.message || String(e) }; }
    paint();
  }

  function paint() {
    const head = el('div', 'modal-head');
    head.append(icon('sparkles', 'modal-icon modal-icon-accent'), el('h2', null, 'Set up csm'));
    const body = el('div', 'su-body');
    if (!data) body.append(el('p', 'hint', 'Checking this computer…'));
    else if (data.error) body.append(el('p', 'su-err', data.error));
    else {
      body.append(computer(data.computer));
      body.append(packSection());
      body.append(partsSection(data.parts));
      body.append(autoSection(data));
    }
    const actions = el('div', 'modal-actions');
    const again = el('button', 'btn btn-ghost');
    again.type = 'button';
    again.append(icon('refresh'), el('span', null, 'Check again'));
    again.addEventListener('click', () => { data = null; paint(); load(); });
    const later = el('button', 'btn btn-ghost', 'Later');
    later.type = 'button';
    later.title = 'Close; Task settings › App › Run setup… opens it again';
    later.addEventListener('click', close);
    const done = el('button', 'btn btn-primary', 'Done');
    done.type = 'button';
    done.addEventListener('click', async () => {
      try { await api('/api/setup/done', { method: 'POST', body: JSON.stringify({ done: true }) }); } catch { /* still close */ }
      close();
    });
    actions.append(again, el('span', 'grow'), later, done);
    $modal.replaceChildren(head, body, actions);
  }

  function computer(c) {
    const sec = el('section', 'su-sec');
    sec.append(el('h3', null, 'This computer'));
    const cl = c.claude;
    const clText = cl.state === 'none' ? 'Not installed — opening and starting conversations, Auto and AI reading wait for it'
      : `${cl.version || 'installed'}${cl.state === 'signedout' ? ' · not signed in' : cl.plan ? ` · ${cl.plan}` : ''}${cl.shim ? ' · npm install (Auto needs the native one)' : !cl.auto && cl.state === 'ok' ? ` · Auto needs ${cl.min}+` : ''}`;
    sec.append(line(cl.state === 'ok' && cl.auto && !cl.shim ? true : false, 'Claude Code', clText,
      cl.state !== 'ok' || cl.shim || !cl.auto ? small('How…', () => ctx.claude && ctx.claude.openDialog()) : null));
    if (c.wt !== null) sec.append(line(c.wt, 'Windows Terminal', c.wt ? 'Found' : 'Not found — sessions open in PowerShell windows', c.wt ? null : copy('winget install Microsoft.WindowsTerminal')));
    sec.append(line(!!c.git, 'Git', c.git ? `${c.git}` : 'Not found — needed to say whether a branch is pushed', c.git ? null : copy('winget install Git.Git')));
    const gh = c.gh;
    sec.append(line(gh ? gh.installed && gh.signedIn : false, 'GitHub CLI', !gh || !gh.installed ? 'Not installed — PRs and GitHub activity need it' : gh.signedIn ? `Signed in${gh.login ? ` as ${gh.login}` : ''}` : 'Not signed in',
      !gh || !gh.installed ? copy('winget install GitHub.cli') : !gh.signedIn ? copy('gh auth login') : null));
    sec.append(line(c.node ? true : null, 'Node.js', c.node ? 'Found (Auto’s guard runs on it)' : 'Not found — only Auto needs it', c.node ? null : copy('winget install OpenJS.NodeJS.LTS')));
    return sec;
  }

  function packSection() {
    const sec = el('section', 'su-sec');
    const h = el('h3', null, 'Setup pack');
    sec.append(h);
    if (!incoming) {
      sec.append(el('p', 'hint', 'A teammate’s pack fills in the team’s settings (Jira site and keys, repos, commands, deploys, routines…) and installs the skills those commands run. Nothing changes until you confirm.'));
      const inp = el('input');
      inp.type = 'file';
      inp.accept = '.csmpack,.json,application/json';
      inp.hidden = true;
      inp.addEventListener('change', () => { const f = inp.files && inp.files[0]; if (f) readPack(f); });
      sec.append(inp, small('Import a setup pack…', () => { inp.value = ''; inp.click(); }));
      return sec;
    }
    const { preview: p, name } = incoming;
    const top = el('div', 'su-pack-head');
    top.append(icon('file-code'), el('b', null, name), el('span', 'su-txt', p.app ? `from csm ${p.app}` : ''));
    top.append(small('Cancel', () => { incoming = null; paint(); }));
    sec.append(top);
    if (p.minCsm && appVersion && cmpVer(appVersion, p.minCsm) < 0) sec.append(el('p', 'su-err', `This pack needs csm ${p.minCsm} or newer (this is ${appVersion}). Update first (button menu › Check for updates).`));
    const s = p.settings;
    const set = el('label', 'toggle su-item');
    const setCb = el('input');
    setCb.type = 'checkbox';
    setCb.checked = true;
    set.append(setCb, el('span', null, `Use the team’s settings: ${[s.site ? s.site.replace(/^https:\/\//, '') : null, s.keys.length ? s.keys.join(', ') : null, s.repos ? `${s.repos} repos` : null, s.routines ? `${s.routines} routines` : null, s.filters ? `${s.filters} Jira filters` : null, s.envs.length ? s.envs.join('/') : null, s.staging ? 'staging sheet' : null, s.people ? `${s.people} people` : null].filter(Boolean).join(' · ') || 'nothing set'}`));
    sec.append(set);
    sec.append(el('p', 'hint su-indent', `Kept as they are here: your Jira e-mail and token, GitHub account, name in the staging sheet, plan files, terminal and notifications.${s.siteKept ? ' Your Jira site stays too: a token is stored for it.' : ''}`));
    const skillBoxes = [];
    if (p.skills.length) {
      sec.append(el('div', 'field-label', `Skills (${p.skills.length})`));
      for (const k of p.skills) {
        const l = el('label', 'toggle su-item');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = k.state === 'new';
        cb.disabled = k.state === 'same';
        cb.dataset.skill = k.name;
        skillBoxes.push(cb);
        const used = s.commands.includes(k.name);
        l.append(cb, el('b', null, k.name), el('span', 'su-txt', `${k.files} file${k.files === 1 ? '' : 's'} · ${kb(k.size)}${used ? ' · run by a command' : ''}${k.auto ? ' · knows --auto' : ''} · ${k.state === 'new' ? 'new here' : k.state === 'same' ? 'already the same here' : 'yours differs — replaced, yours kept as a backup'}`));
        sec.append(l);
      }
    }
    let autoCb = null;
    if (p.auto) {
      const l = el('label', 'toggle su-item');
      autoCb = el('input');
      autoCb.type = 'checkbox';
      autoCb.checked = false;
      l.append(autoCb, el('span', null, `Use the pack’s Auto checklist (${p.auto.preset === 'custom' ? 'its own choice' : p.auto.presetName}) instead of mine`));
      sec.append(l, el('p', 'hint su-indent', 'Off: Auto stays as it is here (a new computer starts at Careful). You can look at it in Task settings › Auto first.'));
    }
    const go = small('Apply', async (e) => {
      if (applying) return;
      const skills = skillBoxes.filter((b) => b.checked && !b.disabled).map((b) => b.dataset.skill);
      if (!setCb.checked && !skills.length && !(autoCb && autoCb.checked)) return toast('Nothing ticked', 'warn');
      applying = true;
      e.currentTarget.disabled = true;
      try {
        const r = await api('/api/setup/apply', { method: 'POST', body: JSON.stringify({ pack: incoming.pack, settings: setCb.checked, skills, autoItems: !!(autoCb && autoCb.checked) }) });
        const n = r.installed.filter((i) => i.state !== 'same').length;
        toast(`${setCb.checked ? 'Settings saved' : 'Done'}${n ? ` · ${n} skill${n === 1 ? '' : 's'} installed` : ''}${r.backups ? ' · your old ones are in csm-skill-backups' : ''}`);
        incoming = null;
        if (ctx.settingsChanged) ctx.settingsChanged();
        await load();
      } catch (err) {
        toast(`Could not apply: ${err.message || err}`, 'warn');
        paint();
      } finally { applying = false; }
    }, 'btn-primary');
    sec.append(go);
    return sec;
  }

  async function readPack(file) {
    if (file.size > 8 * 1024 * 1024) return toast(`${file.name} is too big for a setup pack.`, 'warn');
    let pack;
    try { pack = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); } catch { return toast(`${file.name} is not a setup pack.`, 'warn'); }
    if (!appVersion) { try { appVersion = (await api('/api/settings')).version || null; } catch { /* unknown */ } }
    try {
      const preview = await api('/api/setup/preview', { method: 'POST', body: JSON.stringify({ pack }) });
      incoming = { pack, preview, name: file.name };
      paint();
    } catch (e) { toast(e.message || String(e), 'warn'); }
  }

  function partsSection(parts) {
    const sec = el('section', 'su-sec');
    sec.append(el('h3', null, 'Settings'));
    for (const [k, label, tab, text] of PARTS) {
      const p = parts[k];
      const optional = !['jira', 'commands', 'github'].includes(k);
      sec.append(line(p.done ? true : optional ? null : false, label, text(p), small(p.done ? 'Open' : 'Set up', async () => {
        close();
        await ctx.openSettings(tab);
      })));
    }
    return sec;
  }

  function autoSection(d) {
    const a = d.auto;
    const sec = el('section', 'su-sec');
    sec.append(el('h3', null, 'Auto (optional)'));
    sec.append(el('p', 'hint', 'Claude works on the tickets you pick for the day in background sessions, asking you only what the checklist leaves out. A new computer starts at Careful.'));
    sec.append(line(true, 'Checklist', a.preset === 'custom' ? 'Your own choice' : a.presetName, small('Open', async () => { close(); await ctx.openSettings('auto'); })));
    sec.append(line(a.folder ? (a.trusted === false ? false : true) : null, 'Start folder', a.folder ? `${a.folder}${a.trusted === false ? ' — not trusted by Claude yet: open claude there once and answer its question' : ''}` : 'Known after the first task you start from csm'));
    for (const k of a.skills) {
      sec.append(line(k.here && k.auto ? true : k.here ? null : false, `/${k.name}`, !k.here ? 'Not installed here (a setup pack can bring it)' : k.auto ? 'Knows --auto' : 'Does not know --auto yet: Auto runs it, but it will ask like a normal run'));
    }
    if (!a.node) sec.append(line(false, 'Node.js', 'Auto’s guard needs it'));
    return sec;
  }

  function onKey(e) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (!$packOverlay.hidden) closePack(); else close();
  }
  function open() {
    $overlay.hidden = false;
    data = null;
    incoming = null;
    paint();
    load();
    $overlay.ownerDocument.addEventListener('keydown', onKey, true);
  }
  function close() {
    $overlay.hidden = true;
    $overlay.ownerDocument.removeEventListener('keydown', onKey, true);
  }
  $overlay.addEventListener('mousedown', (e) => { if (e.target === $overlay) close(); });

  // ---------------------------------------------------------- Export setup pack

  async function openPack() {
    $packOverlay.hidden = false;
    $packOverlay.ownerDocument.addEventListener('keydown', onKey, true);
    $packModal.replaceChildren(el('p', 'hint su-pad', 'Reading your skills…'));
    let r;
    try { r = await api('/api/setup/skills'); } catch (e) { $packModal.replaceChildren(el('p', 'su-err su-pad', e.message || String(e))); return; }
    const head = el('div', 'modal-head');
    head.append(icon('download', 'modal-icon modal-icon-accent'), el('h2', null, 'Export setup pack'));
    const body = el('div', 'su-body');
    body.append(el('p', 'hint', 'For a teammate: the team’s settings (never the Jira token, your e-mail, GitHub account, name in the staging sheet, plan files or notifications) and the skills you tick.'));
    const boxes = [];
    if (r.skills.length) {
      body.append(el('div', 'field-label', 'Skills'));
      for (const k of r.skills) {
        const l = el('label', 'toggle su-item');
        const cb = el('input');
        cb.type = 'checkbox';
        cb.checked = k.used;
        cb.dataset.skill = k.name;
        boxes.push(cb);
        l.append(cb, el('b', null, k.name), el('span', 'su-txt', `${k.files} file${k.files === 1 ? '' : 's'} · ${kb(k.size)}${k.used ? ' · run by your commands' : ''}${k.auto ? ' · knows --auto' : ''}`));
        body.append(l);
      }
      body.append(el('p', 'hint', 'Copied as they are. Files that look like they hold a secret (.env, keys, tokens, cookies, login states) are left out — still, read what a skill holds before you share it.'));
    } else body.append(el('p', 'hint', 'No skills in ~/.claude/skills.'));
    const al = el('label', 'toggle su-item');
    const autoCb = el('input');
    autoCb.type = 'checkbox';
    autoCb.checked = false;
    al.append(autoCb, el('span', null, `Include my Auto checklist (${r.auto.preset === 'custom' ? 'my own choice' : r.auto.presetName})`));
    body.append(al, el('p', 'hint su-indent', 'Off by default. Included, the teammate sees it as one more choice; it is never applied by itself.'));
    const actions = el('div', 'modal-actions');
    const cancel = el('button', 'btn btn-ghost', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', closePack);
    const go = el('button', 'btn btn-primary');
    go.type = 'button';
    go.append(icon('download'), el('span', null, 'Export'));
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        const out = await api('/api/setup/export', { method: 'POST', body: JSON.stringify({ skills: boxes.filter((b) => b.checked).map((b) => b.dataset.skill), auto: autoCb.checked }) });
        const day = new Date();
        const name = `csm-setup-${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}.csmpack`;
        const doc = $packModal.ownerDocument;
        const url = URL.createObjectURL(new Blob([JSON.stringify(out.pack)], { type: 'application/json' }));
        const a = doc.createElement('a');
        a.href = url;
        a.download = name;
        doc.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
        const skipped = out.pack.skipped || [];
        toast(`Exported ${name}${skipped.length ? ` · left out ${skipped.length} file${skipped.length === 1 ? '' : 's'} that looked secret: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? '…' : ''}` : ''}`);
        closePack();
      } catch (e) {
        toast(`Could not export: ${e.message || e}`, 'warn');
      } finally { go.disabled = false; }
    });
    actions.append(cancel, go);
    $packModal.replaceChildren(head, body, actions);
  }
  function closePack() {
    $packOverlay.hidden = true;
    if ($overlay.hidden) $packOverlay.ownerDocument.removeEventListener('keydown', onKey, true);
  }
  $packOverlay.addEventListener('mousedown', (e) => { if (e.target === $packOverlay) closePack(); });

  $('set-setup-run').addEventListener('click', () => { ctx.closeSettings && ctx.closeSettings(); open(); });
  $('set-pack-export').addEventListener('click', () => openPack());

  /**
   * First run: no settings yet and setup never finished → open it once the
   * start screen is gone.
   */
  async function firstRun() {
    let s;
    try { s = (await api('/api/settings')).settings; } catch { return; }
    if (!s || s.jiraSite || s.projectKeys.length || s.taskCommand || s.githubRepos.length) return;
    let d;
    try { d = await api('/api/setup/check'); } catch { return; }
    if (d.done) return;
    for (let i = 0; i < 60 && document.body.classList.contains('starting'); i++) await new Promise((r) => setTimeout(r, 1000));
    if (!document.body.classList.contains('starting')) open();
  }

  return { open, close, openPack, firstRun };
}

function kb(n) {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}
function cmpVer(a, b) {
  const pa = String(a).split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}
