/**
 * Geometry of the desktop widget — pure functions, no Electron (tested in
 * test/widgetLayout.test.js). Everything is in Electron DIPs, relative to a
 * display's work area `{ x, y, width, height }`.
 *
 *  - the round button lives in a small transparent window: BUTTON px circle +
 *    PAD px of room around it for its shadow;
 *  - the list ("panel") is a transparent window holding a rounded card, also
 *    with PAD px of room for the shadow, next to the button;
 *  - terminals opened from the widget fill the work area, minus the button's
 *    column when the button sits at a left/right edge.
 */

export const BUTTON = 56;
export const PAD = 12;
/** The button window's size (default size). */
export const BUTTON_WINDOW = BUTTON + 2 * PAD;

/** Button sizes (menu: Button size). The window is the circle + PAD around it. */
export const SIZES = { s: 44, m: 56, l: 68 };
/** @param {string} [name] @returns {number} the circle's diameter */
export const sizeOf = (name) => SIZES[name] || BUTTON;
/** @param {number} [size] @returns {number} the button window's width/height */
export const buttonWindow = (size = BUTTON) => size + 2 * PAD;

/** Released this close to a left/right edge (with Dock on) → docks there. */
export const DOCK_SNAP = 24;

const EDGE_GAP = 8;        // screen edge → button window
const CARD_WIDTH = 440;
const CARD_GAP = 8;        // button ↔ card
const CARD_MARGIN = 8;     // screen edge → card
const MIN_CARD_HEIGHT = 260;
const NEAR_EDGE = 160;     // button this close to a side edge → keep its column free
const MIN_TERMINAL_WIDTH = 320;

/** @typedef {{ x: number, y: number, width: number, height: number }} Rect */

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * Where the button window starts: the bottom-right corner (the circle 20px
 * from both edges).
 * @param {Rect} work
 */
export function defaultButtonPosition(work, size = BUTTON) {
  const win = buttonWindow(size);
  return {
    x: work.x + work.width - win - EDGE_GAP,
    y: work.y + work.height - win - EDGE_GAP,
  };
}

/**
 * Keep the button window inside the work area (e.g. after a drag, or a saved
 * position on a display that got smaller).
 * @param {{ x: number, y: number }} pos
 * @param {Rect} work
 */
export function clampButton(pos, work, size = BUTTON) {
  const win = buttonWindow(size);
  return {
    x: Math.round(clamp(pos.x, work.x, work.x + work.width - win)),
    y: Math.round(clamp(pos.y, work.y, work.y + work.height - win)),
  };
}

/**
 * The edge a released button docks to: 'left' / 'right' when its window is
 * within DOCK_SNAP of that side of the work area, else null.
 * @param {{ x: number, y: number }} pos
 * @param {Rect} work
 * @param {number} [size]
 * @returns {'left'|'right'|null}
 */
export function dockSide(pos, work, size = BUTTON) {
  const win = buttonWindow(size);
  if (pos.x - work.x <= DOCK_SNAP) return 'left';
  if (work.x + work.width - (pos.x + win) <= DOCK_SNAP) return 'right';
  return null;
}

/**
 * Docked: the window flush with that edge, still entirely on this work area
 * (never reaching onto the next monitor). The page then slides the circle
 * half out of the window, so a half tab shows at the screen edge.
 * @param {'left'|'right'} side
 * @param {{ x: number, y: number }} pos
 * @param {Rect} work
 * @param {number} [size]
 */
export function dockedPosition(side, pos, work, size = BUTTON) {
  const p = clampButton(pos, work, size);
  return { x: side === 'left' ? work.x : work.x + work.width - buttonWindow(size), y: p.y };
}

/** The circle inside the button window. @param {{ x: number, y: number }} btn @param {number} [size] */
function circleOf(btn, size = BUTTON) {
  return { x: btn.x + PAD, y: btn.y + PAD, width: size, height: size };
}

/**
 * The panel window next to the button: on the side of the screen the button
 * is on (aligned with its outer edge), above it when the button is in the
 * lower half — as tall as the work area allows — otherwise below it.
 * `origin` is the CSS transform-origin for the open/close animation (the
 * corner nearest the button).
 *
 * @param {{ x: number, y: number }} btn  the button window's position
 * @param {Rect} work
 * @returns {{ bounds: Rect, origin: string }}
 */
export function panelBounds(btn, work, size = BUTTON) {
  const c = circleOf(btn, size);
  const right = c.x + c.width / 2 >= work.x + work.width / 2;
  const below = c.y + c.height / 2 < work.y + work.height / 2;
  const cardW = Math.min(CARD_WIDTH, work.width - 2 * CARD_MARGIN);
  let x = right ? c.x + c.width - cardW : c.x;
  x = clamp(x, work.x + CARD_MARGIN, work.x + work.width - CARD_MARGIN - cardW);
  let top;
  let bottom;
  if (below) {
    top = c.y + c.height + CARD_GAP;
    bottom = work.y + work.height - CARD_MARGIN;
  } else {
    top = work.y + CARD_MARGIN;
    bottom = c.y - CARD_GAP;
  }
  if (bottom - top < MIN_CARD_HEIGHT) {
    // Not enough room on that side: use the full height, overlapping is fine.
    top = work.y + CARD_MARGIN;
    bottom = work.y + work.height - CARD_MARGIN;
  }
  return {
    bounds: {
      x: Math.round(x - PAD),
      y: Math.round(top - PAD),
      width: Math.round(cardW + 2 * PAD),
      height: Math.round(bottom - top + 2 * PAD),
    },
    origin: `${right ? 'right' : 'left'} ${below ? 'top' : 'bottom'}`,
  };
}

/**
 * Where a terminal opened from the widget goes: beside the Sessions list, on
 * the side with more room, full height — so opening the list again never
 * covers part of the terminal. (It used to keep only the button's column
 * free, and the 440px card then hid the terminal's left or right side.)
 * The list's column is the panel WINDOW (card + its transparent margin,
 * which takes the mouse too), from the same `panelBounds` the panel uses.
 * Too little room on both sides (a small screen) → the whole work area.
 *
 * @param {{ x: number, y: number }} btn
 * @param {Rect} work
 * @param {number} [size]
 * @returns {Rect}
 */
export function terminalArea(btn, work, size = BUTTON) {
  const list = panelBounds(btn, work, size).bounds;
  const right = work.x + work.width;
  const freeLeft = list.x - work.x;
  const freeRight = right - (list.x + list.width);
  if (Math.max(freeLeft, freeRight) < MIN_TERMINAL_WIDTH) {
    return { x: work.x, y: work.y, width: work.width, height: work.height };
  }
  return freeRight >= freeLeft
    ? { x: list.x + list.width, y: work.y, width: freeRight, height: work.height }
    : { x: work.x, y: work.y, width: freeLeft, height: work.height };
}

/**
 * Where a terminal goes when the list folds back after opening a session
 * (menu: After opening a session → Close the list): the work area minus only
 * the button's column when the button sits near the left or right edge, so
 * it never covers claude's input line. The whole work area otherwise.
 *
 * @param {{ x: number, y: number }} btn
 * @param {Rect} work
 * @param {number} [size]
 * @returns {Rect}
 */
export function terminalAreaBesideButton(btn, work, size = BUTTON) {
  const c = circleOf(btn, size);
  const right = work.x + work.width;
  let x0 = work.x;
  let x1 = right;
  if (right - (c.x + c.width) <= NEAR_EDGE) x1 = c.x - EDGE_GAP;
  else if (c.x - work.x <= NEAR_EDGE) x0 = c.x + c.width + EDGE_GAP;
  if (x1 - x0 < MIN_TERMINAL_WIDTH) { x0 = work.x; x1 = right; }
  return { x: x0, y: work.y, width: x1 - x0, height: work.height };
}

/**
 * The hover preview (peek.html) next to the button: on the button's side,
 * above it in the lower half of the screen, else below; as tall as its
 * content asks for, within the room there is. Both sizes include PAD.
 *
 * @param {{ x: number, y: number }} btn
 * @param {Rect} work
 * @param {{ width: number, height: number }} want  the window size the page asks for
 * @param {number} [size]
 * @returns {Rect}
 */
export function peekBounds(btn, work, want, size = BUTTON) {
  const c = circleOf(btn, size);
  const right = c.x + c.width / 2 >= work.x + work.width / 2;
  const below = c.y + c.height / 2 < work.y + work.height / 2;
  const width = Math.min(want.width, work.width);
  let x = right ? c.x + c.width + PAD - width : c.x - PAD;
  x = clamp(x, work.x, work.x + work.width - width);
  const room = below
    ? work.y + work.height - (c.y + c.height + CARD_GAP - PAD)
    : c.y - CARD_GAP + PAD - work.y;
  const height = Math.max(80, Math.min(want.height, room));
  const y = below ? c.y + c.height + CARD_GAP - PAD : c.y - CARD_GAP + PAD - height;
  return { x: Math.round(x), y: Math.round(clamp(y, work.y, work.y + work.height - height)), width: Math.round(width), height: Math.round(height) };
}
