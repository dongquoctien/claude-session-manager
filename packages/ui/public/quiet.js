/**
 * Quiet mode (core quiet.js): a strip above the list while csm reads nothing
 * from outside by itself, with its switch, and the section in Task settings ›
 * App. Conversations, switching, opening and Running work as always.
 */
const DAY = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

/** "until Monday" ('' = until it is switched off). @param {number|null} until @param {number} now */
export function untilText(until, now) {
  if (!until) return '';
  if (until - now > 7 * 86400_000) return `until ${new Date(until).toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
  return `until ${DAY[new Date(until).getDay()]}`;
}

/** "17:42", "Fri 17:42", "Dec 18, 17:42". @param {number} at @param {number} now */
export function readText(at, now) {
  if (sameDay(at, now)) return hhmm(at);
  if (now - at < 6 * 86400_000) return `${DAY[new Date(at).getDay()].slice(0, 3)} ${hhmm(at)}`;
  return `${new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${hhmm(at)}`;
}

/**
 * What the strip says of an /api/tasks answer; null = no strip.
 * @param {any} info @param {number} now
 */
export function quietStrip(info, now) {
  const c = (info && info.configured) || {};
  if (!info || !info.quiet || !info.quiet.on || !(c.jira || c.github || c.staging || c.deploys || info.staging || info.deploys)) return null;
  const at = Math.max((info.jira && info.jira.at) || 0, (info.github && info.github.okAt) || 0);
  const noPrs = !!(c.github && !(info.github && info.github.okAt));
  return {
    head: `Quiet mode ${untilText(info.quiet.until, now)}`.trim(),
    note: [at ? `read ${readText(at, now)}` : 'nothing read yet', noPrs && at ? 'no pull requests yet' : ''].filter(Boolean).join(', '),
  };
}

/** What switching it off / on gives, for the toast. @param {any} q  the answer of /api/quiet */
export function switchedText(q) {
  if (q.on) return q.until ? `Quiet mode is on ${untilText(q.until, Date.now())}. csm only manages your sessions.` : 'Quiet mode is on until you turn it off. csm only manages your sessions.';
  return q.until ? 'Quiet mode is off until midnight. csm is reading again.' : 'Quiet mode is off. csm is reading again.';
}

/**
 * @param {Object} ctx
 * @param {Function} ctx.api @param {Function} ctx.el @param {Function} ctx.icon @param {Function} ctx.toast
 * @param {(o: any) => Promise<any>} ctx.reload  read the tasks again and paint the list
 * @param {() => void} ctx.changed  it was switched
 */
export function createQuiet(ctx) {
  const { api, el, icon, toast } = ctx;
  const $strip = document.getElementById('quiet-strip');
  const $text = document.getElementById('set-quiet-text');
  const $btn = document.getElementById('set-quiet-btn');
  const $days = document.getElementById('set-quiet-days');
  let painted = '';
  let again = null;

  async function set(on) {
    const q = await api('/api/quiet', { method: 'POST', body: JSON.stringify({ on }) });
    toast(switchedText(q), 'ok');
    switched(on);
    return q;
  }

  /** Off: what is due is read in the background, so ask again when GitHub is in (~6s). */
  function switched(on) {
    ctx.changed();
    ctx.reload(on ? { now: true } : {});
    clearTimeout(again);
    if (!on) again = setTimeout(() => ctx.reload({}), 8000);
  }

  function button(text, title, run) {
    const b = el('button', 'btn btn-ghost btn-sm', text);
    b.type = 'button';
    b.title = title;
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { await run(); } catch (err) { toast(err.message, 'warn'); }
      b.disabled = false;
    });
    return b;
  }

  /** @param {any} info  the last /api/tasks answer */
  function paint(info) {
    const s = quietStrip(info, Date.now());
    $strip.hidden = !s;
    const key = s ? `${s.head}|${s.note}` : '';
    if (key === painted) return; // a button being pressed stays
    painted = key;
    if (!s) { $strip.replaceChildren(); return; }
    const text = el('span', 'grow');
    text.append(el('b', null, s.head), el('span', 'qm-note', ` · ${s.note}`));
    text.title = 'Jira, GitHub, the staging sheet, deploys and the team chat are not read by themselves. Your sessions work as always.';
    $strip.replaceChildren(icon('moon'), text,
      button('Read now', 'Read everything once; quiet mode stays on', () => ctx.reload({ force: true })),
      button('Turn off', 'Read by itself again', () => set(false)));
  }

  // ---- Task settings › App
  function paintSwitch(q) {
    $text.textContent = q.on ? `On now${q.until ? `, ${untilText(q.until, Date.now())}` : ', until you turn it off'}.`
      : q.until ? 'Off until midnight.' : 'Off now.';
    $btn.textContent = q.on ? 'Turn off' : 'Turn on now';
    $btn.onclick = async () => {
      $btn.disabled = true;
      try { paintSwitch(await set(!q.on)); } catch (err) { toast(err.message, 'warn'); }
      $btn.disabled = false;
    };
  }
  return {
    paint,
    /** Switched from the floating button's menu. */
    switched,
    settingsOpen(s, q) {
      for (const cb of $days.querySelectorAll('input')) cb.checked = s.quiet.days.includes(Number(cb.value));
      if (q) paintSwitch(q);
    },
    settingsCollect(s) {
      s.quiet = { days: [...$days.querySelectorAll('input:checked')].map((cb) => Number(cb.value)).sort() };
    },
  };
}
