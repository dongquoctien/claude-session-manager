import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  schemeFor, terminalFragment, installTerminalSchemes, fragmentPath, stripJsonc, listTerminalSchemes, CSM_PALETTE,
} from '../src/terminalTheme.js';
import { CSM_SCHEMES } from '../src/settings.js';

test('schemeFor: follow uses the page theme; fixed modes; off / unknown → none', () => {
  const s = (terminalColors, terminalSchemes = CSM_SCHEMES) => ({ terminalColors, terminalSchemes });
  assert.deepEqual(schemeFor(s('follow'), 'light'), { scheme: 'CSM Light', claudeTheme: 'light' });
  assert.deepEqual(schemeFor(s('follow'), 'dark'), { scheme: 'CSM Dark', claudeTheme: null });
  assert.deepEqual(schemeFor(s('follow'), null), { scheme: null, claudeTheme: null }, 'theme not known yet → leave it');
  assert.deepEqual(schemeFor(s('dark'), 'light'), { scheme: 'CSM Dark', claudeTheme: null });
  assert.deepEqual(schemeFor(s('light'), 'dark'), { scheme: 'CSM Light', claudeTheme: 'light' });
  assert.deepEqual(schemeFor(s('off'), 'light'), { scheme: null, claudeTheme: null });
  assert.equal(schemeFor(s('follow', { dark: 'One Half Dark', light: 'One Half Light' }), 'dark').scheme, 'One Half Dark');
  assert.deepEqual(schemeFor(null, 'dark'), { scheme: null, claudeTheme: null });
});

test('the fragment holds both schemes with all 16 colours', () => {
  const f = terminalFragment();
  assert.deepEqual(f.schemes.map((x) => x.name), [CSM_SCHEMES.dark, CSM_SCHEMES.light]);
  const keys = ['background', 'foreground', 'cursorColor', 'selectionBackground', 'black', 'red', 'green', 'yellow', 'blue', 'purple', 'cyan', 'white',
    'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightPurple', 'brightCyan', 'brightWhite'];
  for (const s of f.schemes) for (const k of keys) assert.match(s[k], /^#[0-9a-f]{6}$/i, `${s.name}.${k}`);
  assert.equal(f.schemes[0].background, CSM_PALETTE.dark.background);
});

test('installTerminalSchemes writes the fragment once (Windows only)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-wt-'));
  const file = fragmentPath(dir);
  assert.ok(file.endsWith(path.join('Fragments', 'Claude Session Manager', 'csm.json')));
  const r1 = await installTerminalSchemes({ file, platform: 'win32' });
  assert.deepEqual([r1.ok, r1.written], [true, true]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).schemes.length, 2);
  const r2 = await installTerminalSchemes({ file, platform: 'win32' });
  assert.deepEqual([r2.ok, r2.written], [true, false], 'same content → not rewritten');
  const r3 = await installTerminalSchemes({ file: path.join(dir, 'other.json'), platform: 'linux' });
  assert.equal(r3.ok, false);
  assert.equal(fs.existsSync(path.join(dir, 'other.json')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('stripJsonc keeps strings and drops comments / trailing commas', () => {
  const text = '{\n  // a comment\n  "url": "https://x.y/z", /* block */\n  "a": [1, 2,],\n  "s": "say \\"//hi\\"",\n}';
  assert.deepEqual(JSON.parse(stripJsonc(text)), { url: 'https://x.y/z', a: [1, 2], s: 'say "//hi"' });
});

test('listTerminalSchemes reads the scheme names of settings.json and the fragments (read only)', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-wtl-'));
  const st = path.join(base, 'Packages', 'Microsoft.WindowsTerminal_8wekyb3d8bbwe', 'LocalState');
  fs.mkdirSync(st, { recursive: true });
  const settings = '{ // user settings\n "schemes": [ { "name": "Solar Night", }, { "name": "Paper" } ],\n}';
  fs.writeFileSync(path.join(st, 'settings.json'), settings);
  const fr = path.join(base, 'Microsoft', 'Windows Terminal', 'Fragments', 'Other App');
  fs.mkdirSync(fr, { recursive: true });
  fs.writeFileSync(path.join(fr, 'x.json'), JSON.stringify({ schemes: [{ name: 'Their Scheme' }] }));
  const names = listTerminalSchemes({ localAppData: base });
  assert.deepEqual(names, ['CSM Dark', 'CSM Light', 'Paper', 'Solar Night', 'Their Scheme']);
  assert.equal(fs.readFileSync(path.join(st, 'settings.json'), 'utf8'), settings, 'never written');
  assert.deepEqual(listTerminalSchemes({ localAppData: path.join(base, 'missing') }), ['CSM Dark', 'CSM Light']);
  fs.rmSync(base, { recursive: true, force: true });
});
