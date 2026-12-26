import path from 'node:path';
import zlib from 'node:zlib';
import { SHEET_FIELDS, SHEET_REQUIRED } from './stagingSheet.js';

/**
 * Read the staging table straight from an .xlsx file — no Excel, no
 * dependency: an .xlsx is a zip of XML parts (node:zlib inflates them).
 * Used on the workbook as downloaded from SharePoint with the user's own
 * sign-in in the desktop app (desktop/src/msSession.js).
 *
 * Gives what excel.js readSheet gives (same sheet, same rows, same values),
 * because both feed the same code: cells as Excel's Value2 has them —
 * numbers (dates are serial numbers, a formula its last computed value)
 * stay numbers, text is trimmed, an error cell (#REF!) is '', TRUE/FALSE
 * read "True"/"False" (what PowerShell makes of a boolean). Measured on a
 * 500-row sheet: 3–8 ms, where a hidden Excel took 2.9–3.9 s. On the real
 * shared workbook (418 rows): 11 ms, every cell equal to Excel's read of the
 * same file.
 *
 * The sheet is picked like excel.js Find-Sheet does: the first visible one
 * whose header row (one of the first 5) has every required column title,
 * else the closest one with what it lacks.
 */

const MAX_COL = 60;

/**
 * The parts of a zip, by name. Only what Office writes: stored or deflated,
 * no zip64 (a workbook of a few thousand rows is far below 4 GB).
 * @param {Buffer} buf @returns {(name: string) => string|null}
 */
export function unzip(buf) {
  let e = buf.length - 22;
  const stop = Math.max(0, buf.length - 22 - 0xffff);
  while (e >= stop && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < stop) throw new Error('not an .xlsx file (no zip directory)');
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  if (p === 0xffffffff) throw new Error('zip64 is not supported');
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('broken zip directory');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    files.set(buf.toString('utf8', p + 46, p + 46 + nlen).toLowerCase(), { method, size, off });
    p += 46 + nlen + xlen + clen;
  }
  return (name) => {
    const f = files.get(name.toLowerCase());
    if (!f) return null;
    if (buf.readUInt32LE(f.off) !== 0x04034b50) throw new Error(`broken zip entry ${name}`);
    const start = f.off + 30 + buf.readUInt16LE(f.off + 26) + buf.readUInt16LE(f.off + 28);
    const raw = buf.subarray(start, start + f.size);
    if (f.method === 0) return raw.toString('utf8');
    if (f.method === 8) return zlib.inflateRawSync(raw).toString('utf8');
    throw new Error(`zip method ${f.method} is not supported`);
  };
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/**
 * XML text → string: line ends as an XML parser leaves them (CRLF / CR →
 * LF: a note with a line break read one character longer than Excel's),
 * entities, and Excel's _xHHHH_ escapes of control characters.
 */
const unxml = (s) => s
  .replace(/\r\n?/g, '\n')
  .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, k) => {
    if (k[0] !== '#') return ENT[k] ?? m;
    const n = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : Number(k.slice(1));
    try { return String.fromCodePoint(n); } catch { return m; }
  })
  .replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
/** The text of a string item / inline string: its runs, phonetic hints (rPh) left out. */
const textOf = (xml) => {
  let s = '';
  for (const m of xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) s += m[1];
  return unxml(s);
};
const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? unxml(m[1]) : null;
};
/** "BC12" → 55 (column number). */
const colOf = (ref) => {
  let n = 0;
  for (const ch of ref.toUpperCase()) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + c - 64;
  }
  return n;
};
/** Namespace prefixes off element names (<x:c> → <c>): some writers use them. */
const bare = (xml) => xml.replace(/<(\/?)[A-Za-z_][\w.-]*:/g, '<$1');
const DAY_MS = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);

/** A target of a .rels file, as a part name. */
function resolve(fromPart, target) {
  if (target.startsWith('/')) return target.slice(1);
  return path.posix.normalize(path.posix.join(path.posix.dirname(fromPart), target));
}
function relsOf(get, part) {
  const xml = get(path.posix.join(path.posix.dirname(part), '_rels', `${path.posix.basename(part)}.rels`));
  const out = new Map();
  if (!xml) return out;
  for (const m of bare(xml).matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], 'Id');
    const target = attr(m[0], 'Target');
    if (id && target && attr(m[0], 'TargetMode') !== 'External') out.set(id, { target: resolve(part, target), type: attr(m[0], 'Type') || '' });
  }
  return out;
}

/**
 * The workbook's sheets with their cells.
 * @param {Buffer} buf
 * @returns {{ name: string, visible: boolean, cells: Map<number, Map<number, string|number|null>>, lastRow: number, lastCol: number }[]}
 */
export function xlsxSheets(buf) {
  const get = unzip(buf);
  const root = [...relsOf(get, '').values()].find((r) => /\/officeDocument$/.test(r.type));
  const bookPart = root ? root.target : 'xl/workbook.xml';
  const book = get(bookPart);
  if (!book) throw new Error('not an Excel workbook (no workbook part)');
  const rels = relsOf(get, bookPart);
  const ssRel = [...rels.values()].find((r) => /\/sharedStrings$/.test(r.type));
  const ssXml = ssRel ? get(ssRel.target) : null;
  const shared = ssXml ? [...bare(ssXml).matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => textOf(m[1] || '')) : [];
  return [...bare(book).matchAll(/<sheet\b[^>]*>/g)].map((m) => {
    const rel = rels.get(attr(m[0], 'r:id') || (/\s[\w.-]+:id="([^"]*)"/.exec(m[0]) || [])[1] || '');
    const state = attr(m[0], 'state');
    const xml = rel ? get(rel.target) : null;
    const sheet = { name: attr(m[0], 'name') || '', visible: !state || state === 'visible', cells: new Map(), lastRow: 0, lastCol: 0 };
    if (!xml) return sheet;
    let rowNo = 0;
    for (const r of bare(xml).matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      rowNo = Number(attr(r[0], 'r')) || rowNo + 1;
      const cells = new Map();
      let colNo = 0;
      for (const c of (r[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = attr(`<c${c[1]}`, 'r');
        colNo = ref ? colOf(ref) : colNo + 1;
        const t = attr(`<c${c[1]}`, 't') || 'n';
        const inner = c[2] || '';
        const vm = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const v = vm ? vm[1] : null;
        let val = null;
        if (t === 's') val = v == null ? null : shared[Number(v)] ?? null;
        else if (t === 'inlineStr') val = textOf(inner);
        else if (t === 'str') val = v == null ? null : unxml(v);
        else if (t === 'b') val = v == null ? null : v.trim() === '1' ? 'True' : 'False';
        else if (t === 'e') val = null;
        else if (t === 'd') { const ms = v == null ? NaN : Date.parse(unxml(v)); val = Number.isFinite(ms) ? (ms - EPOCH) / DAY_MS : null; }
        else if (v != null && v.trim() !== '') { const n = Number(v); val = Number.isFinite(n) ? n : unxml(v); }
        cells.set(colNo, val);
        if (colNo > sheet.lastCol) sheet.lastCol = colNo;
      }
      if (cells.size) { sheet.cells.set(rowNo, cells); if (rowNo > sheet.lastRow) sheet.lastRow = rowNo; }
    }
    return sheet;
  });
}

/** What PowerShell's Get-Text makes of a cell: numbers as invariant text, the rest trimmed. */
const text = (v) => (v == null ? '' : typeof v === 'number' ? String(v) : String(v).trim());
const FIELDS = Object.entries(SHEET_FIELDS).map(([name, titles]) => ({ name, titles }));

/**
 * The staging table of these sheets, as excel.js readSheet answers.
 * @param {ReturnType<typeof xlsxSheets>} sheets
 */
export function stagingTable(sheets) {
  let best = null;
  for (const s of sheets) {
    if (!s.visible) continue;
    const lastCol = Math.min(MAX_COL, s.lastCol);
    if (lastCol < 2) continue;
    let done = false;
    for (let r = 1; r <= 5 && !done; r++) {
      const titles = new Map();
      const row = s.cells.get(r);
      for (let c = 1; c <= lastCol; c++) {
        const t = text(row && row.get(c)).replace(/\s+/g, ' ').toLowerCase();
        if (t && !titles.has(t)) titles.set(t, c);
      }
      if (!titles.size) continue;
      const cols = {};
      for (const f of FIELDS) { const a = f.titles.find((x) => titles.has(x)); if (a) cols[f.name] = titles.get(a); }
      const lacks = SHEET_REQUIRED.filter((k) => !cols[k]);
      if (!best || lacks.length < best.lacks.length) best = { s, head: r, cols, lacks };
      if (!lacks.length) done = true;
    }
    if (done) break;
  }
  if (!best) return { ok: false, code: 'sheet', error: 'The workbook has no visible sheet with a header row.' };
  if (best.lacks.length) return { ok: false, code: 'sheet', sheet: best.s.name, lacks: best.lacks, error: 'no sheet has every column' };
  const { s, head, cols } = best;
  const rows = [];
  let last = head;
  for (let r = head + 1; r <= s.lastRow; r++) {
    const cells = s.cells.get(r);
    if (!cells) continue;
    const o = { row: r };
    let any = false;
    for (const f of FIELDS) {
      let x = cols[f.name] ? cells.get(cols[f.name]) : '';
      if (typeof x !== 'number') x = text(x);
      o[f.name] = x;
      if (f.name !== 'no' && typeof x === 'string' && x !== '') any = true;
    }
    if (any) { rows.push(o); if (r > last) last = r; }
  }
  return { ok: true, sheet: s.name, last, rows };
}

/**
 * The staging table of a downloaded .xlsx file, as excel.js readSheet
 * answers (`close` is always null: no Excel was opened). Never throws.
 * @param {Buffer} buf
 * @returns {{ ok: true, sheet: string, last: number, rows: import('./excel.js').SheetRow[], close: null }
 *   | { ok: false, code: string, error: string, lacks?: string[], sheet?: string }}
 */
export function readXlsxBuffer(buf) {
  try {
    const r = stagingTable(xlsxSheets(buf));
    return r.ok ? { ...r, close: null } : r;
  } catch (err) {
    return { ok: false, code: 'file', error: String((err && err.message) || err) };
  }
}
