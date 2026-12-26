import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readXlsxBuffer, xlsxSheets, stagingTable, unzip } from '../src/xlsx.js';

/** A zip of these parts, as Office writes one (deflated, or stored). CRCs are not checked by the reader. */
function zip(parts, deflate = true) {
  const locals = [];
  const central = [];
  let off = 0;
  for (const [name, text] of Object.entries(parts)) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const n = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, n, data);
    central.push(ch, n);
    off += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, end]);
}

const S = (s) => `<c t="inlineStr"><is><t>${s}</t></is></c>`;
const sheetXml = (rows) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:J9"/><sheetData>${rows}</sheetData></worksheet>`;

/** A workbook like the team's: a hidden sheet first, a one-column notes sheet, then the queue with its header in row 2. */
function book({ deflate = true, queue } = {}) {
  const queueRows = queue || [
    '<row r="1"><c r="A1" t="s"><v>5</v></c></row>',
    `<row r="2"><c r="A2" t="inlineStr"><is><t>No.</t></is></c><c r="B2" t="inlineStr"><is><t> Ticket   ID </t></is></c>${['Repo', 'Branch', 'Assignee', 'Status', 'Due Date', 'Dev/QA Note'].map((t, i) => `<c r="${'CDEFGH'[i]}2" t="inlineStr"><is><t>${t}</t></is></c>`).join('')}</row>`,
    '<row r="3"><c r="A3"><f>ROW()-2</f><v>1</v></c><c r="B3" t="s"><v>0</v></c><c r="C3" t="inlineStr"><is><t>api</t></is></c><c r="D3" t="str"><f>"ABC-1-"&amp;"fix"</f><v>ABC-1-fix</v></c><c r="E3" t="s"><v>3</v></c><c r="F3" t="inlineStr"><is><t>Waiting</t></is></c><c r="G3" s="2"><v>46000</v></c><c r="H3" t="e"><v>#REF!</v></c></row>',
    '<row r="4"><c r="A4"><f>ROW()-2</f><v>2</v></c><c r="G4"><v>46001</v></c></row>',
    '<row r="5"><c r="B5" s="1"/><c r="C5" s="1"/></row>',
    '<row r="6"><c r="A6"><v>4</v></c><c r="B6" t="s"><v>1</v></c><c r="C6" t="s"><v>2</v></c><c r="D6" t="inlineStr"><is><t>ABC-2-x</t></is></c><c r="E6" t="s"><v>3</v></c><c r="F6" t="b"><v>1</v></c><c r="G6" t="s"><v>6</v></c><c r="H6" t="s"><v>4</v></c></row>',
  ].join('');
  return zip({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>
      <sheet name="Old" sheetId="1" state="hidden" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/><sheet name="Q &amp; A" sheetId="3" r:id="rId3"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
      <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet3.xml"/>
      <Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    'xl/sharedStrings.xml': `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="7" uniqueCount="7">
      <si><t xml:space="preserve">  ABC-1 </t></si>
      <si><r><t>ABC-</t></r><r><rPr><b/></rPr><t>2</t></r><rPh sb="0" eb="1"><t>ignored</t></rPh></si>
      <si><t>web</t></si>
      <si><t>Sam</t></si>
      <si><t>Salt &amp; Pepper_x000D_</t></si>
      <si><t>Staging queue</t></si>
      <si/></sst>`,
    'xl/worksheets/sheet1.xml': sheetXml(`<row r="1">${S('Ticket')}${S('Repo')}${S('Branch')}${S('Assignee')}${S('Status')}</row><row r="2">${S('OLD-1')}${S('api')}${S('b')}${S('Sam')}${S('Waiting')}</row>`),
    'xl/worksheets/sheet2.xml': sheetXml(`<row r="1">${S('Ticket')}</row>`),
    'xl/worksheets/sheet3.xml': sheetXml(queueRows),
  }, deflate);
}

const empty = { no: '', ticket: '', repo: '', branch: '', assignee: '', tester: '', due: '', priority: '', status: '', note: '' };
const EXPECT = [
  { ...empty, row: 3, no: 1, ticket: 'ABC-1', repo: 'api', branch: 'ABC-1-fix', assignee: 'Sam', status: 'Waiting', due: 46000, note: '' },
  { ...empty, row: 6, no: 4, ticket: 'ABC-2', repo: 'web', branch: 'ABC-2-x', assignee: 'Sam', status: 'True', note: 'Salt & Pepper' },
];

test('reads the table as Excel\'s Value2 has it: numbers stay numbers, text trimmed, errors empty', () => {
  for (const deflate of [true, false]) {
    const r = stagingTable(xlsxSheets(book({ deflate })));
    assert.equal(r.ok, true);
    assert.equal(r.sheet, 'Q & A', 'the hidden sheet and the one-column sheet are skipped');
    assert.equal(r.last, 6);
    assert.deepEqual(r.rows.map((x) => ({ ...x })), EXPECT, 'a row with numbers only (4) and an empty row (5) are left out, as excel.js does');
  }
});

test('readXlsxBuffer: same answer shape as excel.js readSheet; never throws', () => {
  const r = readXlsxBuffer(book());
  assert.deepEqual(Object.keys(r).sort(), ['close', 'last', 'ok', 'rows', 'sheet']);
  assert.equal(r.close, null);
  assert.deepEqual(r.rows, EXPECT);
  const bad = readXlsxBuffer(Buffer.from('<html>Sign in to your account</html>'));
  assert.deepEqual([bad.ok, bad.code], [false, 'file']);
  assert.match(bad.error, /not an \.xlsx/);
  assert.equal(readXlsxBuffer(book().subarray(0, 300)).ok, false, 'a download cut off');
});

test('a line break in a cell reads as Excel has it (an XML parser turns CRLF into LF)', () => {
  const r = stagingTable(xlsxSheets(book({ queue: `<row r="1">${S('Ticket')}${S('Repo')}${S('Branch')}${S('Assignee')}${S('Status')}${S('Note')}</row><row r="2">${S('ABC-1')}${S('api')}${S('b')}${S('Sam')}${S('Waiting')}<c t="inlineStr"><is><t>line 1\r\nline 2\rline 3&#13;</t></is></c></row>` })));
  assert.equal(r.rows[0].note, 'line 1\nline 2\nline 3', 'a written-out &#13; stays a CR (trimmed here at the end)');
  const mid = stagingTable(xlsxSheets(book({ queue: `<row r="1">${S('Ticket')}${S('Repo')}${S('Branch')}${S('Assignee')}${S('Status')}${S('Note')}</row><row r="2">${S('ABC-1')}${S('api')}${S('b')}${S('Sam')}${S('Waiting')}<c t="inlineStr"><is><t>a&#13;\nb</t></is></c></row>` })));
  assert.equal(mid.rows[0].note, 'a\r\nb');
});

test('a sheet without every column says what it lacks, like Excel\'s read', () => {
  const r = stagingTable(xlsxSheets(book({ queue: `<row r="1">${S('Ticket')}${S('Repo')}${S('Branch')}${S('Assignee')}${S('Note')}</row>` })));
  // The hidden sheet has them all, but hidden sheets never count.
  assert.deepEqual(r, { ok: false, code: 'sheet', sheet: 'Q & A', lacks: ['status'], error: 'no sheet has every column' });
  const none = stagingTable([{ name: 'A', visible: true, cells: new Map(), lastRow: 0, lastCol: 0 }]);
  assert.deepEqual([none.ok, none.code], [false, 'sheet']);
});

test('parts are found whatever their case, element prefixes are dropped, cells without r follow on', () => {
  const buf = zip({
    'XL/Workbook.xml': '<x:workbook xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="r"><x:sheets><x:sheet name="S" sheetId="1" r:id="a"/></x:sheets></x:workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="a" Type="x/worksheet" Target="worksheets/s.xml"/></Relationships>',
    'xl/worksheets/s.xml': `<x:worksheet><x:sheetData><x:row><x:c t="inlineStr"><x:is><x:t>Ticket</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>Repo</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>Branch</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>Assignee</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>Status</x:t></x:is></x:c></x:row>
      <x:row><x:c t="inlineStr"><x:is><x:t>ABC-9</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>api</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>b</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>Sam</x:t></x:is></x:c><x:c t="inlineStr"><x:is><x:t>Selected</x:t></x:is></x:c></x:row></x:sheetData></x:worksheet>`,
  });
  assert.equal(unzip(buf)('xl/workbook.xml').includes('sheet'), true);
  const r = stagingTable(xlsxSheets(buf));
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows, [{ ...empty, row: 2, ticket: 'ABC-9', repo: 'api', branch: 'b', assignee: 'Sam', status: 'Selected' }]);
});
