/**
 * The status ring around the desktop widget's round button (fab.html) — pure
 * geometry, no DOM (tested in packages/desktop/test/fabRing.test.js).
 *
 * One segment per open session that is working (green) or waiting for you
 * (amber), waiting ones first; idle sessions are not drawn, so a day with ten
 * open terminals of which two are busy shows two segments, not ten. More
 * than RING_MAX_SEGMENTS → one arc per colour, sized by its share.
 */

export const RING_MAX_SEGMENTS = 8;
/** Space between segments, in px along the ring. */
export const RING_GAP = 5;
/** Ring radius beyond the circle's edge, and its stroke width. */
export const RING_OFFSET = 4.5;
export const RING_STROKE = 3;

/**
 * @param {{ waiting?: number, busy?: number }} counts
 * @param {number} size  the circle's diameter (px)
 * @returns {{ r: number, c: number, arcs: { kind: 'waiting'|'busy', len: number, offset: number }[] }}
 *   r: radius, c: circumference; each arc is a stroke-dasharray length and a
 *   stroke-dashoffset along a circle starting at 12 o'clock (rotate -90deg).
 */
export function ringArcs(counts, size) {
  const waiting = Math.max(0, Math.floor(counts.waiting || 0));
  const busy = Math.max(0, Math.floor(counts.busy || 0));
  const r = size / 2 + RING_OFFSET;
  const c = 2 * Math.PI * r;
  const total = waiting + busy;
  if (!total) return { r, c, arcs: [] };
  /** @type {[('waiting'|'busy'), number][]} kind, share */
  const parts = total > RING_MAX_SEGMENTS
    ? /** @type {[('waiting'|'busy'), number][]} */ ([['waiting', waiting], ['busy', busy]])
      .filter(([, n]) => n > 0)
      .map(([k, n]) => [k, n / total])
    : [...Array(waiting).fill('waiting'), ...Array(busy).fill('busy')].map((k) => [k, 1 / total]);
  const gap = parts.length > 1 ? RING_GAP : 0;
  let at = 0;
  const arcs = parts.map(([kind, share]) => {
    const arc = { kind, len: Math.max(c * share - gap, 1), offset: -at };
    at += c * share;
    return arc;
  });
  return { r, c, arcs };
}

/**
 * What the badge says: the number waiting for you (amber) when any, else how
 * many are open (white); nothing when none is open.
 * @param {{ waiting: number, open: number }} n
 * @returns {{ text: string, wait: boolean }}
 */
export function badgeOf(n) {
  if (n.waiting > 0) return { text: String(n.waiting), wait: true };
  return { text: n.open > 0 ? String(n.open) : '', wait: false };
}

/**
 * The badge's parts, inner side first (the sessions number sits at the
 * button's corner): a task with a next step (icon only — the count is in the
 * tooltip), unread GitHub activity (bell + count, 9+ above 9), then the
 * sessions number of `badgeOf`. They used to be two loose dots on the
 * button, which said nothing about what they meant.
 * @param {{ waiting: number, open: number, gh?: number, next?: number }} n
 * @returns {{ kind: 'next'|'gh'|'wait'|'open', text: string }[]}
 */
export function badgeParts(n) {
  const out = [];
  if (n.next > 0) out.push({ kind: 'next', text: '' });
  if (n.gh > 0) out.push({ kind: 'gh', text: n.gh > 9 ? '9+' : String(n.gh) });
  const b = badgeOf(n);
  if (b.text) out.push({ kind: b.wait ? 'wait' : 'open', text: b.text });
  return out;
}

/**
 * The ring while an update downloads: one arc from 12 o'clock that fills up
 * clockwise (same circle as the status ring, which it replaces meanwhile).
 * @param {number|null} pct  0..1, null = size unknown (no arc, just the track)
 * @param {number} size  the circle's diameter (px)
 * @returns {{ r: number, c: number, len: number }}
 */
export function progressRing(pct, size) {
  const r = size / 2 + RING_OFFSET;
  const c = 2 * Math.PI * r;
  const p = typeof pct === 'number' && Number.isFinite(pct) ? Math.max(0, Math.min(1, pct)) : 0;
  return { r, c, len: c * p };
}
