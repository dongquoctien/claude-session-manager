import fs from 'node:fs';

/**
 * Which conversation sent a chat post: the chat doesn't know, but the
 * transcript has the command (`tc send …`), when it started and when its
 * result came, and the post's time falls in between. Checked on 24 real posts
 * of ten days: every one found its conversation, two of them only because the
 * nearest send was taken (two conversations posting within seconds).
 *
 * Transcripts can be 600MB+: only bytes are searched, a line is parsed only
 * when it holds such a command, and later passes read what was appended.
 */

const SEND_RE = /(?:^|[\s;&|(/\\"'])tc(?:\.py|\.cmd|\.exe)?["']?\s+(?:--?[\w-]+(?:[= ]"?[^\s"]+"?)?\s+)*send\s/m;
const KEY_G = /\b[A-Z][A-Z0-9]{1,9}-\d{1,7}\b/g;
const NEEDLE = Buffer.from(' send ');
/** The chat server's clock and this computer's are not the same. */
const SLACK_MS = 5000;
const MAX_SENDS = 500;

/** Does this shell command send a chat message? @param {string} cmd */
export const isChatSend = (cmd) => typeof cmd === 'string' && SEND_RE.test(cmd);

/**
 * @typedef {{ offset: number, sends: { from: number, to: number, keys: string[] }[], open: Record<string, { from: number, keys: string[] }> }} Sends
 *   open: commands whose result was not written yet
 */

/** The whole line around a position, and where it ends. */
function lineAt(buf, i) {
  const a = buf.lastIndexOf(0x0a, i) + 1;
  const z = buf.indexOf(0x0a, i);
  return { a, z: z < 0 ? buf.length : z };
}

/**
 * Sends of one transcript, from where the last pass stopped.
 * @param {string} file @param {Sends} [prev]
 * @returns {Promise<Sends>}
 */
export async function readChatSends(file, prev) {
  const size = fs.statSync(file).size;
  /** @type {Sends} */
  const e = prev && prev.offset <= size ? { offset: prev.offset, sends: [...prev.sends], open: { ...prev.open } } : { offset: 0, sends: [], open: {} };
  if (e.offset >= size) return e;
  await new Promise((resolve, reject) => {
    let rest = Buffer.alloc(0);
    const stream = fs.createReadStream(file, { start: e.offset, end: size - 1, highWaterMark: 1 << 20 });
    stream.on('data', (chunk) => {
      const whole = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const nl = whole.lastIndexOf(0x0a);
      if (nl === -1) { rest = whole; return; }
      const buf = whole.subarray(0, nl + 1);
      rest = whole.subarray(nl + 1);
      e.offset += nl + 1;
      const seen = new Map(Object.keys(e.open).map((id) => [id, 0]));
      for (let i = buf.indexOf(NEEDLE); i !== -1;) {
        const { a, z } = lineAt(buf, i);
        const line = buf.toString('utf8', a, z);
        if (line.includes('"tool_use"')) {
          let o = null;
          try { o = JSON.parse(line); } catch { /* cut line */ }
          const at = o && Date.parse(o.timestamp);
          const parts = o && o.type === 'assistant' && o.message && Array.isArray(o.message.content) ? o.message.content : [];
          for (const p of parts) {
            if (!p || p.type !== 'tool_use' || typeof p.id !== 'string' || !p.input || !isChatSend(p.input.command) || !Number.isFinite(at)) continue;
            e.open[p.id] = { from: at, keys: [...new Set(p.input.command.match(KEY_G) || [])].slice(0, 20) };
            seen.set(p.id, z);
          }
        }
        i = buf.indexOf(NEEDLE, z);
      }
      for (const [id, from] of seen) {
        for (let i = buf.indexOf(id, from); i !== -1;) {
          const { a, z } = lineAt(buf, i);
          let o = null;
          try { o = JSON.parse(buf.toString('utf8', a, z)); } catch { /* cut line */ }
          const parts = o && o.type === 'user' && o.message && Array.isArray(o.message.content) ? o.message.content : [];
          const at = o && Date.parse(o.timestamp);
          if (Number.isFinite(at) && parts.some((p) => p && p.type === 'tool_result' && p.tool_use_id === id)) {
            e.sends.push({ from: e.open[id].from, to: at, keys: e.open[id].keys });
            delete e.open[id];
            break;
          }
          i = buf.indexOf(id, z);
        }
      }
    });
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  e.sends = e.sends.slice(-MAX_SENDS);
  return e;
}

/**
 * The conversation that sent a post: one whose send was running then. More
 * than one → the one whose command names the post's ticket, then the nearest.
 * @param {{ at: number, keys: string[] }} post
 * @param {{ id: string, sends: Sends['sends'] }[]} sessions
 * @returns {string|null}
 */
export function senderOf(post, sessions) {
  let best = null;
  for (const s of sessions) {
    for (const x of s.sends) {
      if (post.at < x.from - SLACK_MS || post.at > x.to + SLACK_MS) continue;
      const off = Math.max(0, x.from - post.at, post.at - x.to);
      const named = x.keys.some((k) => post.keys.includes(k)) ? 0 : 1;
      const far = [named, off, x.to - x.from];
      if (!best || far[0] < best.far[0] || (far[0] === best.far[0] && (far[1] < best.far[1] || (far[1] === best.far[1] && far[2] < best.far[2])))) best = { id: s.id, far };
    }
  }
  return best ? best.id : null;
}
