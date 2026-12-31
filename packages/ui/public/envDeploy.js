/**
 * Deploy STG (Auto's Watching list): tickets merged into staging can wait
 * there for hours when nobody deploys. The button opens what the deploy would
 * bring (from GitHub: other people's work too) with a heads-up message to
 * copy into the team's chat; only Deploy now starts anything. The agent does
 * it (agent/src/envDeployService.js).
 */
const pad = (n) => String(n).padStart(2, '0');

/** Date and time of an instant in a zone ('' = this computer's). */
function inZone(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { ...(tz ? { timeZone: tz } : {}), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(ms).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** "15:00-15:10 AAA (17:00-17:10 BBB)", or one time without `to`. */
export function zonedTime(from, to, zones) {
  const list = zones && zones.length ? zones : [{ name: '', tz: '' }];
  const one = (z) => `${inZone(from, z.tz).time}${to ? `-${inZone(to, z.tz).time}` : ''}${z.name ? ` ${z.name}` : ''}`;
  return `${one(list[0])}${list.length > 1 ? ` (${list.slice(1).map(one).join(', ')})` : ''}`;
}

const repoShort = (r) => r.split('/').pop();
/** "api (web, jobs), site (web)" */
export function servicesText(items) {
  const by = new Map();
  for (const x of items) by.set(x.repo, [...(by.get(x.repo) || []), x.name]);
  return [...by].map(([r, names]) => `${repoShort(r)} (${names.join(', ')})`).join(', ');
}

export function whenLine(o) {
  const to = o.start + o.minutes * 60_000;
  return `- Where / when: ${o.env}, ${inZone(o.start, o.zones && o.zones[0] && o.zones[0].tz).day} ${zonedTime(o.start, to, o.zones)}, ~${o.minutes} minute${o.minutes === 1 ? '' : 's'}`;
}

/**
 * The message that tells the team before a deploy.
 * @param {{ env: string, items: any[], tickets: Record<string, {summary: string, who: string}>, start: number, minutes: number, zones: any[], affects: any[], me: string }} o
 */
export function headsUp(o) {
  const keys = [...new Set(o.items.flatMap((x) => x.keys))];
  const who = [...new Set(o.items.flatMap((x) => (o.affects || []).filter((a) => x.name.toLowerCase().includes(a.run.toLowerCase())).map((a) => a.who.replace(/\.$/, ''))))];
  return [
    'Heads-up:',
    `- What: ${o.env} deploy — ${servicesText(o.items)}`,
    ...keys.map((k) => { const t = o.tickets[k] || {}; return `  - ${[k, t.summary, t.who].filter(Boolean).join(' — ')}`; }),
    whenLine(o),
    `- Who is affected: ${who.length ? who.join('; ') : `anyone testing on ${o.env}`}. Requests can fail for a short time while the service restarts.`,
    ...(o.me ? [`- Contact: ${o.me}`] : []),
  ].join('\n');
}

/** The message once it is over. */
export function doneText(d, zones) {
  const ok = d.items.filter((x) => x.state === 'ok');
  return `Done: ${d.env} deploy of ${servicesText(ok)} finished at ${zonedTime(d.done, null, zones)}.${d.keys.length ? ` ${d.keys.join(', ')} ${d.keys.length === 1 ? 'is' : 'are'} on ${d.env}.` : ''}`;
}

const span = (ms) => { const m = Math.max(0, Math.floor(ms / 60_000)); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${pad(m % 60)}m`; };
const OLD_MS = 4 * 3600_000;

/** @param {{ api: Function, el: Function, icon: Function, toast: Function, rerender: () => void, reload: () => void, askQa: (keys: string[], env: string) => void }} ctx */
export function createEnvDeploy(ctx) {
  const { api, el, icon, toast } = ctx;
  const $overlay = document.getElementById('envdep-overlay');
  const $modal = $overlay.firstElementChild;
  let st = null;
  let timer = null;
  let data = null;

  const hhmm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const active = () => !!(st && st.last && !st.last.done);

  async function load() {
    const was = active();
    try { st = await api('/api/env-deploy'); } catch { return; }
    clearTimeout(timer);
    if (active()) timer = setTimeout(load, 20_000);
    else if (was && st.last) {
      const bad = st.last.items.filter((x) => x.state !== 'ok');
      toast(bad.length ? `${st.last.env} deploy: ${bad.map((x) => x.name).join(', ')} did not finish well.` : `${st.last.env} deploy finished ${hhmm(st.last.done)}.`, bad.length ? 'err' : 'ok');
      setTimeout(ctx.reload, 6000);
    }
    ctx.rerender();
  }

  function btn(cls, ic, label, title, fn) {
    const b = el('button', `btn btn-sm ${cls}`);
    b.type = 'button';
    if (ic) b.append(icon(ic));
    b.append(el('span', null, label));
    b.title = title;
    b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); });
    return b;
  }
  const copy = async (text, said) => {
    try { await navigator.clipboard.writeText(text); toast(said, 'ok'); return true; } catch { toast('The clipboard refused: select the text and copy it.', 'err'); return false; }
  };
  const runBtn = (x) => btn('btn-ghost', 'external-link', 'Open run', 'On GitHub', () => window.open(x.url, '_blank', 'noopener'));

  /** The heading of "Onto staging". @param {{ since: number|null }[]} waiting */
  function head(title, waiting) {
    const h = el('div', 'au-lane au-lane-b');
    const say = el('span', 'grow', title);
    h.append(say);
    if (!st || !st.env) return h;
    const d = st.last;
    if (d && !d.done) {
      say.append(` · deploying since ${hhmm(d.at)}`);
      const x = d.items.find((i) => i.url);
      if (x) h.append(runBtn(x));
      return h;
    }
    if (waiting.length) {
      const at = Math.min(...waiting.map((w) => w.since || Infinity));
      const old = Number.isFinite(at) ? Date.now() - at : 0;
      say.append(el('span', old > OLD_MS ? 'au-old' : '', ` · ${waiting.length} waiting${old ? `, oldest ${span(old)}` : ''}`));
    }
    const bad = d && d.items.find((i) => i.state === 'failed' || i.state === 'unknown');
    if (bad) {
      say.append(el('span', 'au-bad', ` · ${bad.name} ${bad.state === 'failed' ? 'deploy failed' : 'deploy: no answer'} ${hhmm(d.done)}`));
      if (bad.url) h.append(runBtn(bad));
    }
    h.append(btn('btn-primary', 'play', `Deploy ${st.env.name}`, 'See what would go up and copy the message for the team; nothing starts yet', open));
    return h;
  }

  /** The heading of "QA": a deploy that just finished. @param {string[]} toAsk */
  function doneHead(title, toAsk) {
    const h = el('div', 'au-lane au-lane-b');
    const say = el('span', 'grow', title);
    h.append(say);
    const d = st && st.last;
    if (!d || !d.done || !d.items.some((x) => x.state === 'ok')) return h;
    say.append(` · deployed ${hhmm(d.done)}`);
    h.append(btn('btn-ghost', 'copy', 'Copy “Done”', doneText(d, st.zones), () => copy(doneText(d, st.zones), 'Copied: paste it under your heads-up.')));
    const keys = toAsk.filter((k) => d.keys.includes(k));
    if (keys.length) h.append(btn('btn-primary', 'user-check', `Ask QA (${keys.length})`, 'Draft one comment per ticket; posted after your OK', () => ctx.askQa(keys, d.env)));
    return h;
  }

  // ------------------------------------------------------------ dialog

  function close() {
    $overlay.hidden = true;
    data = null;
    $overlay.ownerDocument.removeEventListener('keydown', onKey, true);
  }
  function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }
  $overlay.addEventListener('mousedown', (e) => { if (e.target === $overlay) close(); });

  const frame = (...body) => {
    const h = el('div', 'modal-head');
    const x = el('button', 'icon-btn');
    x.type = 'button';
    x.setAttribute('aria-label', 'Close');
    x.append(icon('x'));
    x.addEventListener('click', close);
    h.append(icon('layers', 'modal-icon'), el('h2', null, `Deploy ${st.env.name}`), el('span', 'grow'), x);
    $modal.replaceChildren(h, ...body);
  };

  async function open() {
    if ($overlay.hidden) { $overlay.hidden = false; $overlay.ownerDocument.addEventListener('keydown', onKey, true); }
    frame(el('div', 'pl-empty', `Reading ${st.env.branch} on GitHub…`));
    const mine = (data = {});
    let r;
    try { r = await api('/api/env-deploy/info'); } catch (e) { if (data === mine) frame(el('div', 'pl-empty', `Couldn't read it: ${e.message}`)); return; }
    if (data !== mine) return;
    data = r;
    paint(r);
  }

  function paint(r) {
    if (!r.items.length) { frame(el('div', 'pl-empty', `Nothing waits: every deploy of ${r.env} has what is on ${r.branch}.`)); return; }
    const on = new Set(r.items.filter((x) => x.known && !x.running).map((x) => x.id));
    if (!on.size) for (const x of r.items) if (!x.running && x.keys.length) on.add(x.id);
    const body = el('div', 'ed-body');
    const list = el('div', 'ed-tks');
    const start = el('input', 'field-input');
    start.type = 'time';
    // in five minutes, on a round five
    const soon = new Date(Math.ceil((Date.now() + 300_000) / 300_000) * 300_000);
    start.value = `${pad(soon.getHours())}:${pad(soon.getMinutes())}`;
    start.setAttribute('aria-label', 'Start at');
    const mins = el('input', 'field-input ed-min');
    mins.type = 'number'; mins.min = '1'; mins.max = '240';
    mins.setAttribute('aria-label', 'Minutes');
    const text = el('textarea', 'field-input ed-msg');
    text.spellcheck = false;
    text.setAttribute('aria-label', 'Message for the team');
    const go = el('button', 'btn btn-primary');
    go.type = 'button';
    go.append(icon('play'), el('span', null, 'Deploy now'));
    const picked = () => r.items.filter((x) => on.has(x.id));
    const startAt = () => {
      const [h, m] = (start.value || '0:0').split(':').map(Number);
      const d = new Date(); d.setHours(h, m, 0, 0);
      return d.getTime();
    };
    const opts = () => ({ env: r.env, items: picked(), tickets: r.tickets, start: startAt(), minutes: Math.max(1, Math.round(Number(mins.value)) || 10), zones: st.zones, affects: st.affects, me: st.me });
    const again = () => {
      const p = picked();
      const keys = [...new Set(p.flatMap((x) => x.keys))];
      list.replaceChildren(...keys.map((k) => {
        const t = r.tickets[k] || {};
        const row = el('div', 'ed-tk');
        const s = el('span', 'ed-sum', t.summary || '');
        s.title = t.summary || '';
        row.append(el('b', null, k), s, el('span', 'au-dim', t.who || ''));
        return row;
      }));
      const noKey = Math.max(0, ...p.map((x) => x.noKey));
      if (noKey) list.append(el('div', 'au-dim', `and ${noKey} merge${noKey === 1 ? '' : 's'} that name no ticket`));
      if (p.some((x) => x.truncated)) list.append(el('div', 'au-dim', 'More than 250 commits: this list may not be complete.'));
      go.disabled = !p.length;
      if (p.length) mins.value = String(Math.max(5, Math.ceil(Math.max(...p.map((x) => x.minutes)) / 5) * 5));
      text.value = p.length ? headsUp(opts()) : '';
    };
    /** Only the time changes: what the user typed elsewhere stays. */
    const retime = () => { text.value = text.value.replace(/^- Where \/ when:.*$/m, () => whenLine(opts())); };
    start.addEventListener('input', retime);
    mins.addEventListener('input', retime);

    body.append(el('div', 'ed-h', '1 · What goes up'));
    // Services csm knows nothing about: folded, they are rarely what is wanted.
    const other = el('details', 'ed-more');
    const known = r.items.some((x) => x.known);
    for (const x of r.items) {
      const l = el('label', `ed-sv${x.running ? ' off' : ''}`);
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = on.has(x.id);
      cb.disabled = !!x.running;
      cb.addEventListener('change', () => { if (cb.checked) on.add(x.id); else on.delete(x.id); again(); });
      const t = el('span');
      const d = new Date(x.at);
      const day = d.toDateString() === new Date().toDateString() ? 'today' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
      t.append(el('b', null, `${repoShort(x.repo)} · ${x.name}`), el('small', null, x.running
        ? `${x.running.by || 'Somebody'} is deploying it now, since ${hhmm(x.running.at)}`
        : `last deployed ${hhmm(x.at)} ${day} · ${x.keys.length} ticket${x.keys.length === 1 ? '' : 's'} not in it${x.reset ? ' · the branch was reset since' : ''}${x.known || known ? '' : ' · csm does not know if it needs this (Task settings › Deploys › Services)'}`));
      l.append(cb, t);
      (known && !x.known ? other : body).append(l);
    }
    if (other.childElementCount) {
      other.prepend(el('summary', null, `${other.childElementCount} other service${other.childElementCount === 1 ? '' : 's'} behind ${r.branch}: csm does not know if they need a deploy`));
      body.append(other);
    }
    body.append(list, el('div', 'ed-h', '2 · Tell the team'));
    const f = el('div', 'ed-f');
    f.append(el('span', null, 'Start at'), start, el('span', null, 'for about'), mins, el('span', null, 'minutes'));
    const teams = /^https:\/\/teams\./.test(st.chat || '');
    const cp = btn('btn-ghost', 'copy', st.chat ? `Copy and open ${teams ? 'Teams' : 'the chat'}` : 'Copy', 'Copies the message; you paste and send it', async () => {
      if (await copy(text.value, st.chat ? 'Copied: paste it in the chat with Ctrl+V.' : 'Copied.') && st.chat) window.open(st.chat, '_blank', 'noopener');
    });
    const ac = el('div', 'ed-f');
    ac.append(cp, el('span', 'au-dim', st.chat ? 'Paste it there with Ctrl+V, then Enter' : 'The chat’s link goes in Task settings › Deploys'));
    body.append(f, text, ac);
    if (!r.jira) body.append(el('div', 'au-dim', 'Jira could not be read: titles and names are missing.'));

    const foot = el('div', 'modal-actions');
    const no = el('button', 'btn btn-ghost', 'Cancel');
    no.type = 'button';
    no.addEventListener('click', close);
    go.addEventListener('click', async () => {
      go.disabled = true;
      try {
        st = await api('/api/env-deploy/start', { method: 'POST', body: JSON.stringify({ picks: [...on] }) });
        close();
        toast(`${r.env} deploy started.`, 'ok');
        clearTimeout(timer);
        timer = setTimeout(load, 8000);
        ctx.rerender();
      } catch (e) {
        toast(e.message, 'err');
        load();
        // The branch moved, or somebody deploys: what is shown is not true any more.
        if (data === r) open();
      }
    });
    foot.append(el('span', 'grow au-dim', 'Replaces the build QA tests now'), no, go);
    frame(body, foot);
    again();
  }

  /** A waiting ticket's line while the deploy that brings it runs. */
  const running = (key) => (active() && st.last.keys.includes(key) ? `Deploying to ${st.last.env} · ${st.last.items.map((x) => x.name).join(', ')}` : null);

  return { load, head, doneHead, active, running, dialogOpen: () => !$overlay.hidden, overlay: $overlay };
}
