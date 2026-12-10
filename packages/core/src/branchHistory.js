import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './paths.js';

/**
 * Every git branch a conversation was on — not just the latest one the list
 * shows. Used for one rule: a conversation that sat on 3+ branches of
 * different tasks (VOC, cherry-picks) is not filed under any of them.
 *
 * Reading a whole transcript is slow for big ones (600MB+), so the result is
 * cached per file in `~/.claude/csm-branch-cache.json` with the byte offset
 * read so far; later passes read only what was appended since. The first pass
 * runs in the background after the list is already on screen.
 */

const MAX_BRANCHES = 200;
const BRANCH_RE = /"gitBranch":"([^"\\]{1,200})"/g;

/** @typedef {{ size: number, offset: number, branches: string[] }} Entry */

/** @type {Map<string, Entry>|null} */
let cache = null;
let dirty = false;

/** @returns {string} */
export function branchCachePath() {
  return path.join(configDir(), 'csm-branch-cache.json');
}

function load() {
  if (cache) return cache;
  cache = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(branchCachePath(), 'utf8'));
    for (const [file, e] of Object.entries(data && data.files ? data.files : {})) {
      if (e && Number.isFinite(e.offset) && Array.isArray(e.branches)) {
        cache.set(file, { size: e.size || 0, offset: e.offset, branches: e.branches.filter((b) => typeof b === 'string') });
      }
    }
  } catch { /* none yet */ }
  return cache;
}

/** Forget the in-memory copy (tests point CLAUDE_CONFIG_DIR elsewhere). */
export function resetBranchCache() {
  cache = null;
  dirty = false;
}

/**
 * Branches known so far for a transcript (may lag behind its end until the
 * next {@link updateBranchHistory}); null when it was never read.
 * @param {string} file
 * @returns {string[]|null}
 */
export function cachedBranches(file) {
  const e = load().get(file);
  return e ? e.branches : null;
}

/**
 * Read the bytes appended since last time and collect branch names.
 * @param {string} file
 * @param {number} size  current size
 * @returns {Promise<boolean>} whether the entry changed
 */
async function readNew(file, size) {
  const c = load();
  let e = c.get(file);
  if (e && e.offset > size) e = undefined; // file was rewritten: start over
  const start = e ? e.offset : 0;
  if (e && start >= size) return false;
  const set = new Set(e ? e.branches : []);
  let consumed = start;
  await new Promise((resolve) => {
    let rest = Buffer.alloc(0);
    const stream = fs.createReadStream(file, { start, end: size - 1, highWaterMark: 1 << 20 });
    stream.on('data', (chunk) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      const nl = buf.lastIndexOf(0x0a);
      if (nl === -1) { rest = buf; return; }
      const text = buf.toString('utf8', 0, nl + 1);
      consumed += nl + 1;
      rest = buf.subarray(nl + 1);
      if (text.indexOf('gitBranch') === -1) return;
      BRANCH_RE.lastIndex = 0;
      let m;
      while ((m = BRANCH_RE.exec(text)) && set.size < MAX_BRANCHES) set.add(m[1]);
    });
    stream.on('error', resolve);
    stream.on('end', resolve);
  });
  const branches = [...set];
  const changed = !e || branches.length !== e.branches.length;
  c.set(file, { size, offset: consumed, branches });
  dirty = true;
  return changed;
}

/**
 * Bring the cache up to date for these transcripts (only bytes appended since
 * the last pass are read), then save it. Never throws.
 * @param {{ file: string, size: number }[]} files
 * @param {{ concurrency?: number }} [opts]
 * @returns {Promise<number>} how many entries gained a branch (or are new)
 */
export async function updateBranchHistory(files, opts = {}) {
  const c = load();
  const todo = files.filter((f) => {
    const e = c.get(f.file);
    return !e || e.offset < f.size || e.offset > f.size;
  });
  let changed = 0;
  let next = 0;
  const workers = new Array(Math.min(opts.concurrency || 2, todo.length)).fill(0).map(async () => {
    while (next < todo.length) {
      const f = todo[next++];
      try {
        if (await readNew(f.file, f.size)) changed += 1;
      } catch { /* unreadable: try again next pass */ }
    }
  });
  await Promise.all(workers);
  await saveBranchCache(new Set(files.map((f) => f.file)));
  return changed;
}

/**
 * Write the cache if it changed. Entries for transcripts that no longer exist
 * are dropped when `keep` (the files of the current scan) is given.
 * @param {Set<string>} [keep]
 */
export async function saveBranchCache(keep) {
  const c = load();
  if (keep) {
    for (const file of [...c.keys()]) {
      if (!keep.has(file) && !fs.existsSync(file)) { c.delete(file); dirty = true; }
    }
  }
  if (!dirty) return;
  dirty = false;
  const out = path.join(branchCachePath());
  const tmp = `${out}.${process.pid}.tmp`;
  try {
    await fsp.mkdir(path.dirname(out), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify({ v: 1, files: Object.fromEntries(c) }), 'utf8');
    await fsp.rename(tmp, out);
  } catch { /* next pass retries */ }
}
