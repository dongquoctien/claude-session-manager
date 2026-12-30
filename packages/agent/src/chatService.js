import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { configDir, loadChatToken, chatGet, postOf, chatUrl, readChatSends, senderOf, ROOM_LIMIT } from '@csm/core';

const DAY_MS = 86400_000;
/** Posts kept (the chat gives the last 200 messages of a room only). */
const KEEP_MS = 90 * DAY_MS;
const MAX_POSTS = 1000;
const MAX_THREADS = 40;
/** After a conversation went idle: at most this often. */
const AGAIN_MS = 20_000;
/** A post this old whose conversation was not found was not sent by one (typed by hand). */
const SETTLED_MS = 10 * 60_000;

/** Run `fn` over a list, `n` at a time. */
async function pool(list, n, fn) {
  let i = 0;
  await Promise.all(new Array(Math.min(n, list.length)).fill(0).map(async () => { while (i < list.length) await fn(list[i++]); }));
}

/**
 * The user's review posts in the team chat (Task settings › GitHub › Team
 * chat): which PR, which room or thread, when, and which conversation sent
 * it. Reads only. Kept in `~/.claude/csm-chat-posts.json`: PRs, times,
 * message ids, the first line of a thread; no other text of anybody.
 * @param {{ now?: () => number, loadToken?: () => string|null, get?: typeof chatGet, readSends?: typeof readChatSends }} [deps]
 */
export function createChatService(deps = {}) {
  const now = deps.now || Date.now;
  const loadToken = deps.loadToken || loadChatToken;
  const get = deps.get || chatGet;
  const readSends = deps.readSends || readChatSends;
  const file = () => path.join(configDir(), 'csm-chat-posts.json');
  /** @type {{ site: string, okAt: number, posts: any[], files: Record<string, any> }} */
  let store = { site: '', okAt: 0, posts: [], files: {} };
  let at = 0;
  let error = null;
  let running = null;
  let gen = 0;
  try {
    const d = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (d && d.v === 1 && Array.isArray(d.posts)) store = { site: String(d.site || ''), okAt: Number(d.okAt) || 0, posts: d.posts, files: d.files || {} };
  } catch { /* none yet */ }

  const on = (settings) => !!(settings.chat && settings.chat.site && settings.chat.rooms.length);

  async function save() {
    const tmp = `${file()}.${process.pid}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify({ v: 1, ...store }), 'utf8');
      await fsp.rename(tmp, file());
    } catch { /* next read retries */ }
  }

  /** One room: its last messages and their threads → the posts of it now. */
  async function readRoom(c, room, before) {
    const { messages } = await get(c, 'read', { room, limit: ROOM_LIMIT });
    const list = Array.isArray(messages) ? messages : [];
    const since = list.length >= ROOM_LIMIT ? Math.min(...list.map((m) => m.createdAt)) : 0;
    const out = [];
    for (const m of list) if (!m.threadRootSeq) { const p = postOf(m, room); if (p) out.push(p); }
    const roots = new Set(list.filter((m) => m.replies > 0 && !m.threadRootSeq).sort((a, b) => b.createdAt - a.createdAt).map((m) => m.seq));
    // Threads that started before those messages, posted in lately.
    for (const p of before) if (p.thread && now() - p.at < 14 * DAY_MS) roots.add(p.thread.seq);
    const read = [...roots].slice(0, MAX_THREADS);
    await pool(read, 4, async (seq) => {
      let t;
      try { t = await get(c, 'thread', { message: seq }); } catch (err) { if (err.code === 404) return; throw err; }
      for (const m of t.replies || []) { const p = postOf(m, room, t.root); if (p) out.push(p); }
    });
    // What this read could not see stays as it was.
    const kept = before.filter((p) => (p.thread ? !read.includes(p.thread.seq) : p.at < since));
    return [...out, ...kept];
  }

  /** Which conversation sent the posts nobody was found for yet. */
  async function findSenders(sessions) {
    const open = store.posts.filter((p) => p.session === undefined);
    if (!open.length) return;
    const first = Math.min(...open.map((p) => p.at));
    const files = sessions.filter((s) => s.file && s.mtime >= first - 60_000);
    let all = true;
    await pool(files, 2, async (s) => {
      try { store.files[s.file] = await readSends(s.file, store.files[s.file]); } catch { all = false; }
    });
    const list = files.filter((s) => store.files[s.file]).map((s) => ({ id: s.id, sends: store.files[s.file].sends }));
    for (const p of open) {
      const id = senderOf(p, list);
      if (id) p.session = id;
      else if (all && now() - p.at > SETTLED_MS) p.session = null;
    }
    const here = new Set(sessions.map((s) => s.file));
    for (const f of Object.keys(store.files)) if (!here.has(f)) delete store.files[f];
  }

  function read(settings, sessions) {
    if (running) return running;
    const mine = gen;
    running = (async () => {
      const { site, rooms } = settings.chat;
      try {
        const token = loadToken();
        if (!token) throw new Error('No chat token found on this computer (the chat: Settings › CLI › make a token)');
        const old = store.site === site ? store : { site, okAt: 0, posts: [], files: store.files };
        const known = new Map(old.posts.map((p) => [p.seq, p.session]));
        const got = await Promise.all(rooms.map((room) => readRoom({ site, token }, room, old.posts.filter((p) => p.room === room))
          .catch((err) => { throw err.code === 404 ? new Error(`The chat has no room “${room}” you can read`) : err; })));
        if (mine !== gen) return;
        const posts = [...new Map(got.flat().map((p) => [p.seq, { ...p, session: known.get(p.seq) }])).values()]
          .filter((p) => now() - p.at < KEEP_MS).sort((a, b) => b.at - a.at).slice(0, MAX_POSTS);
        store = { ...old, posts, okAt: now() };
        error = null;
        await findSenders(await sessions);
        await save();
      } catch (err) {
        if (mine === gen) error = String(err && err.message ? err.message : err);
      } finally {
        if (mine === gen) { at = now(); running = null; }
      }
    })();
    return running;
  }

  return {
    on,
    /**
     * Read when due (Jira's and GitHub's interval), or soon after a task's
     * conversation went idle: it may have posted.
     * @param {any} settings @param {any[]|Promise<any[]>} sessions @param {{ force?: boolean, soon?: boolean }} [o]
     * @returns {Promise<void>|null}
     */
    maybeRead(settings, sessions, o = {}) {
      if (!on(settings)) return null;
      const age = now() - at;
      if (o.force || age > settings.refreshMinutes * 60_000 || (o.soon && age > AGAIN_MS)) return read(settings, sessions);
      return running;
    },
    /** The posts of the rooms in the settings, by PR (`owner/repo#n`). */
    postsByPr(settings) {
      const out = new Map();
      if (!on(settings) || store.site !== settings.chat.site) return out;
      for (const p of store.posts) {
        if (!settings.chat.rooms.includes(p.room)) continue;
        for (const ref of p.prs) { if (!out.has(ref)) out.set(ref, []); out.get(ref).push(p); }
      }
      return out;
    },
    /** A post for the page: where, its link, who sent it. */
    view(p, settings, byId) {
      const s = p.session ? byId.get(p.session) : null;
      return {
        room: p.room,
        url: chatUrl(settings.chat.site, p.thread ? p.thread.seq : p.seq),
        ...(p.thread ? { thread: p.thread } : {}),
        ...(s ? { session: { id: s.id, slug: s.projectSlug, title: s.title } } : p.session ? { gone: true } : {}),
      };
    },
    /** `ok`: the last read worked, so "not posted" is known. */
    state(settings) {
      if (!on(settings)) return null;
      const okAt = store.site === settings.chat.site ? store.okAt : 0;
      return { site: settings.chat.site, rooms: settings.chat.rooms, skip: settings.skipPrLabels.map((l) => l.toLowerCase()), okAt: okAt || null, error, ok: !!okAt && !!at && !error };
    },
    /** Task settings › Test: the saved address, the rooms being typed. */
    async test(site, rooms) {
      const token = loadToken();
      if (!token) return { ok: false, error: 'No chat token found on this computer.' };
      const out = [];
      for (const room of rooms) {
        try {
          const posts = await readRoom({ site, token }, room, []);
          out.push({ room, ok: true, n: posts.length, since: posts.length ? Math.min(...posts.map((p) => p.at)) : null });
        } catch (err) {
          out.push({ room, ok: false, error: err.code === 404 ? 'no such room (or you are not in it)' : err.message });
        }
      }
      return { ok: out.every((r) => r.ok), rooms: out };
    },
    hasToken: () => !!loadToken(),
    /** Settings changed: read again on the next request. */
    reset() { gen += 1; at = 0; error = null; running = null; },
  };
}
