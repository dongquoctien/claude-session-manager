/**
 * Review posts in the team chat (Task settings › GitHub › Team chat): the
 * lines of a PR's details, and the Review post filter. The agent reads the
 * chat; nothing here sends anything.
 */

/**
 * @param {{ el: any, icon: any, info: () => any, when: (ms: number) => string, openSession: (s: { id: string, slug: string, title: string }) => void }} h
 */
export function createPosts(h) {
  const { el, icon } = h;
  const chat = () => (h.info() && h.info().chat) || null;

  /** A link into the saved chat, opened in the browser. */
  function chatLink(url, text) {
    const c = chat();
    if (!c || !String(url).startsWith(`${c.site}/`)) return null;
    const a = el('a', 'pp-mini');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.append(icon('external-link'), el('span', null, text));
    return a;
  }

  /** One request: where and when it was posted, and the conversation that did. */
  function row(a) {
    const p = a.post;
    const box = el('div', 'pp-post');
    const w = el('span', 'w');
    w.append(el('b', null, p ? (p.thread ? p.thread.name : p.room) : a.to || 'Asked for review'), el('span', 't', `· ${h.when(a.at)}`));
    w.title = [...w.children].map((x) => x.textContent).join(' ');
    box.append(icon(p && p.thread ? 'message-circle' : 'send'), w);
    const l = p && chatLink(p.url, p.thread ? 'Open thread' : 'Open post');
    if (l) box.append(l);
    if (p) {
      const by = el('span', 's');
      if (p.session) {
        const b = el('button', 'lnk', p.session.title || p.session.id.slice(0, 8));
        b.type = 'button';
        b.title = `Open “${p.session.title}”, the conversation that posted it`;
        b.addEventListener('click', () => h.openSession(p.session));
        by.append('posted by ', b);
      } else by.append(p.gone ? 'posted by a conversation that is no longer here' : 'posted by hand, or its conversation is not known yet');
      box.append(by);
    }
    return box;
  }

  /** Does this PR go through a review: a release PR without a skipped label? */
  const counts = (p) => !!chat() && p.base === h.master() && !(p.labels || []).some((l) => chat().skip.includes(String(l).toLowerCase()));

  /** The requests of one PR, newest first; `null` = nothing to say here. */
  function list(p) {
    const c = chat();
    if (!c || (!(p.asks || []).length && (p.isDraft || !counts(p)))) return null;
    const asks = [...(p.asks || [])].reverse();
    const box = el('div', 'pp-posts');
    if (asks.length) box.append(...asks.map(row));
    else {
      const r = el('div', `pp-post${c.ok ? ' miss' : ''}`);
      const w = el('span', 'w');
      if (c.ok) w.append('Not found in ', el('b', null, c.rooms.join(' / ')), ' or its threads');
      else w.append(c.error || 'The chat was not read yet');
      w.title = w.textContent;
      r.append(icon(c.ok ? 'circle-alert' : 'message-circle'), w);
      box.append(r);
    }
    return box;
  }

  // ------------------------------------------------------------ filter

  const threads = (tasks) => {
    const out = new Map();
    for (const t of tasks) for (const p of t.prs || []) for (const a of p.asks || []) {
      const x = a.post && a.post.thread;
      if (x && t.post && t.post.threads.includes(x.seq)) out.set(x.seq, { ...x, at: Math.max(a.at, (out.get(x.seq) || {}).at || 0) });
    }
    return [...out.values()].sort((a, b) => b.at - a.at);
  };
  /** Does a task pass the filter value? */
  function matches(t, v) {
    if (!v) return true;
    const s = t && t.post;
    if (!s) return false;
    return v.startsWith('thread:') ? s.threads.includes(v.slice(7)) : s.state === v;
  }
  const allTasks = () => Object.values((h.info() && h.info().tasks) || {});
  function label(v) {
    if (v.startsWith('thread:')) {
      const x = threads(allTasks()).find((y) => y.seq === v.slice(7));
      return `Posted in ${x ? x.short : 'a thread'}`;
    }
    return { posted: 'Posted', none: 'Not posted', draft: 'PR still a draft' }[v] || '';
  }
  /** Options with how many tasks (null: the chat is not set up, or was never read). */
  function filterOptions(sessions, taskOf, current) {
    const c = chat();
    if (!c || !c.okAt) return null;
    const mine = [...new Set(sessions.map(taskOf).filter((t) => t && t.post))];
    const n = (v) => mine.filter((t) => matches(t, v)).length;
    const opts = [{ value: '', label: 'Any review post' }, { value: 'posted', label: `Posted (${n('posted')})` }];
    for (const x of threads(mine)) opts.push({ value: `thread:${x.seq}`, label: `In ${x.short} (${n(`thread:${x.seq}`)})` });
    opts.push({ value: 'none', label: `Not posted (${n('none')})` }, { value: 'draft', label: `PR still a draft (${n('draft')})` });
    if (current && !opts.some((o) => o.value === current)) opts.push({ value: current, label: label(current) });
    return opts;
  }

  return { on: () => !!chat(), counts, readAt: () => { const c = chat(); return c ? c.okAt : null; }, list, matches, label, filterOptions };
}
