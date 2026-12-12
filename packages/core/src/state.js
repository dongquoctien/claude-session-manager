import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

/**
 * Persistent UI state (favorites, task links, ...) stored next to the Claude
 * config so it survives across runs. Honors CLAUDE_CONFIG_DIR like paths.js does.
 * @returns {string} absolute path to csm-state.json
 */
export function statePath() {
  const configDir = process.env.CLAUDE_CONFIG_DIR
    ? process.env.CLAUDE_CONFIG_DIR
    : path.join(os.homedir(), '.claude');
  return path.join(configDir, 'csm-state.json');
}

/**
 * @typedef {Object} TaskHistoryEntry
 * @property {string} title
 * @property {string|null} cwd
 * @property {number} firstAt   first time a scan saw it (ms epoch)
 * @property {number} lastAt    last activity seen (ms epoch)
 */

/**
 * @typedef {Object} CsmState
 * @property {string[]} favorites  session ids pinned by the user
 * @property {Record<string, string|null>} links
 *           session id -> task key the user linked (null = "no task", set by Unlink)
 * @property {Record<string, string[]>} dismissed
 *           session id -> guessed keys the user rejected (x on a guess)
 * @property {Record<string, Record<string, TaskHistoryEntry>>} taskHistory
 *           task key -> session id -> short record, so a conversation Claude
 *           Code later deletes still shows under its task
 * @property {string[]} [planNever]
 *           session ids Today's plan never suggests (e.g. a daily report
 *           conversation), newest last
 * Other keys a newer csm wrote are kept as they are.
 */

/** @returns {CsmState} */
function emptyState() {
  return { favorites: [], links: {}, dismissed: {}, taskHistory: {} };
}

/** @param {*} v @returns {boolean} */
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Read persisted state. Never throws — a missing or corrupt file yields the
 * empty default so the app always works. Keys this version does not know are
 * returned untouched, so writing the state back never drops them.
 * @returns {CsmState}
 */
export function readState() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
  } catch {
    return emptyState();
  }
  if (!isPlainObject(data)) return emptyState();
  return {
    ...data,
    favorites: Array.isArray(data.favorites) ? data.favorites.filter((x) => typeof x === 'string') : [],
    links: isPlainObject(data.links) ? data.links : {},
    dismissed: isPlainObject(data.dismissed) ? data.dismissed : {},
    taskHistory: isPlainObject(data.taskHistory) ? data.taskHistory : {},
  };
}

/**
 * Persist state atomically (write temp then rename) so a crash mid-write can't
 * corrupt the file. Every key of `state` is written.
 * @param {Partial<CsmState>} state
 * @returns {Promise<void>}
 */
export async function writeState(state) {
  const file = statePath();
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  const payload = JSON.stringify({ ...state, favorites: state.favorites || [] }, null, 2);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(tmp, payload, 'utf8');
  await fsp.rename(tmp, file);
}

/** Serializes read-modify-write cycles so two changes can't overwrite each other. */
let chain = Promise.resolve();

/**
 * Read the state, let `fn` change it, write it back — one change at a time.
 * `fn` may return a value; it is what the returned promise resolves to.
 * @template T
 * @param {(state: CsmState) => T} fn
 * @returns {Promise<T>}
 */
export function updateState(fn) {
  const run = chain.then(async () => {
    const state = readState();
    const out = fn(state);
    await writeState(state);
    return out;
  });
  chain = run.catch(() => {});
  return run;
}

/**
 * Toggle a session id in favorites and persist. Returns the new favorited
 * boolean for that id.
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export function toggleFavorite(id) {
  return updateState((state) => {
    const set = new Set(state.favorites);
    const favorited = !set.has(id);
    if (favorited) set.add(id); else set.delete(id);
    state.favorites = [...set];
    return favorited;
  });
}

/** @returns {Set<string>} current favorite ids */
export function favoriteSet() {
  return new Set(readState().favorites);
}
