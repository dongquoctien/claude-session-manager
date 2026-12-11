import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {
  schemeFor, terminalFragment, installTerminalSchemes, fragmentPath, stripJsonc, listTerminalSchemes, CSM_PALETTE,
  editTabBarTheme, setTabBarFollows, tabBarState, CSM_TABBAR_THEME,
} from '../src/terminalTheme.js';
import { CSM_SCHEMES } from '../src/settings.js';

test('schemeFor: follow uses the page theme; fixed modes; off / unknown → none', () => {
  const s = (terminalColors, terminalSchemes = CSM_SCHEMES) => ({ terminalColors, terminalSchemes });
  // claude's theme is "auto" whenever csm picks the colours: it asks the
  // terminal, so it matches the tab even when the tab is not the scheme asked for
  assert.deepEqual(schemeFor(s('follow'), 'light'), { scheme: 'CSM Light', claudeTheme: 'auto' });
  assert.deepEqual(schemeFor(s('follow'), 'dark'), { scheme: 'CSM Dark', claudeTheme: 'auto' });
  assert.deepEqual(schemeFor(s('follow'), null), { scheme: null, claudeTheme: null }, 'theme not known yet → leave it');
  assert.deepEqual(schemeFor(s('dark'), 'light'), { scheme: 'CSM Dark', claudeTheme: 'auto' });
  assert.deepEqual(schemeFor(s('light'), 'dark'), { scheme: 'CSM Light', claudeTheme: 'auto' });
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

// ------------------------------------------------------------ tab bar

const WT_STYLE = `{
    "$help": "https://aka.ms/terminal-documentation",
    "actions": [],
    "profiles":
    {
        "list": []
    },
    "theme": "dark",
    "themes":
    [
        {
            "name": "Mine",
            "window":
            {
                "applicationTheme": "light"
            }
        }
    ]
}`;

test('editTabBarTheme: on = theme "CSM Follow" + its entry; the rest of the file is kept byte for byte', () => {
  const r = editTabBarTheme(WT_STYLE, { follow: true });
  assert.equal(r.changed, true);
  assert.equal(r.previous, 'dark');
  const s = JSON.parse(r.text);
  assert.equal(s.theme, CSM_TABBAR_THEME);
  assert.deepEqual(s.themes.map((t) => t.name), [CSM_TABBAR_THEME, 'Mine']);
  const mine = s.themes[0];
  assert.equal(mine.tabRow.background, 'terminalBackground', 'the tab row follows the terminal in front');
  assert.equal(mine.tab.background, 'terminalBackground');
  assert.equal(mine.window.applicationTheme, 'dark', 'menus stay as the previous theme had them');
  // Only the theme value changed and one entry came in at the top of the list.
  const back = r.text.replace(/"theme": "CSM Follow"/, '"theme": "dark"')
    .replace(/\[\n {8}\{\n {12}"name": "CSM Follow"[\s\S]*?\n {8}\},/, '[');
  assert.equal(back, WT_STYLE);
  assert.match(r.text, /\n {8}\{\n {12}"name": "CSM Follow",\n {12}"tab": \{\n {16}"background"/, 'indented like the file');
});

test('editTabBarTheme: on twice changes nothing; a stale entry of ours is rewritten in place', () => {
  const once = editTabBarTheme(WT_STYLE, { follow: true });
  const twice = editTabBarTheme(once.text, { follow: true });
  assert.deepEqual([twice.changed, twice.previous], [false, CSM_TABBAR_THEME]);
  const stale = once.text.replace('"showCloseButton": "always"', '"showCloseButton": "hover"');
  const fixed = editTabBarTheme(stale, { follow: true });
  assert.equal(fixed.text, once.text);
  assert.equal(JSON.parse(fixed.text).themes.filter((t) => t.name === CSM_TABBAR_THEME).length, 1, 'never a second copy');
});

test('editTabBarTheme: off puts the previous theme back; a theme chosen since is left alone', () => {
  const on = editTabBarTheme(WT_STYLE, { follow: true });
  const off = editTabBarTheme(on.text, { follow: false, restore: 'dark' });
  assert.equal(JSON.parse(off.text).theme, 'dark');
  const custom = editTabBarTheme(editTabBarTheme(WT_STYLE.replace('"theme": "dark"', '"theme": "Mine"'), { follow: true }).text, { follow: false, restore: 'Mine' });
  assert.equal(JSON.parse(custom.text).theme, 'Mine');
  // Not known what it was: the menus' colour of our theme (the old one's).
  assert.equal(JSON.parse(editTabBarTheme(on.text, { follow: false }).text).theme, 'dark');
  const os = editTabBarTheme(on.text.replace('"theme": "CSM Follow"', '"theme": { "dark": "dark", "light": "light" }'), { follow: false, restore: 'light' });
  assert.equal(os.changed, false, 'the user picked another theme meanwhile → untouched');
  const obj = editTabBarTheme(on.text, { follow: false, restore: { dark: 'dark', light: 'Mine' } });
  assert.deepEqual(JSON.parse(obj.text).theme, { dark: 'dark', light: 'Mine' });
});

test('editTabBarTheme: menus follow the old theme (light, own theme, follow Windows)', () => {
  const app = (text) => JSON.parse(editTabBarTheme(text, { follow: true }).text).themes.find((t) => t.name === CSM_TABBAR_THEME).window.applicationTheme;
  assert.equal(app(WT_STYLE.replace('"theme": "dark"', '"theme": "light"')), 'light');
  assert.equal(app(WT_STYLE.replace('"theme": "dark"', '"theme": "Mine"')), 'light', 'Mine has light menus');
  assert.equal(app(WT_STYLE.replace('"theme": "dark"', '"theme": { "dark": "dark", "light": "light" }')), 'system');
  assert.equal(app(WT_STYLE.replace('"theme": "dark"', '"theme": "legacySystem"')), 'system');
});

test('editTabBarTheme: JSONC with comments, trailing commas and a BOM; no theme / themes yet', () => {
  const text = '﻿{\n  // my settings\n  "a": "x//y", /* keep */\n  "list": [1, 2,],\n}\n';
  const r = editTabBarTheme(text, { follow: true });
  assert.ok(r.text.startsWith('﻿{'), 'BOM kept');
  assert.match(r.text, /\/\/ my settings/);
  assert.match(r.text, /\/\* keep \*\//);
  const s = JSON.parse(stripJsonc(r.text));
  assert.equal(s.theme, CSM_TABBAR_THEME);
  assert.equal(s.themes.length, 1);
  assert.equal(s.a, 'x//y');
  assert.deepEqual(s.list, [1, 2]);
  assert.equal(r.previous, undefined);
  // empty object, empty themes list
  assert.equal(JSON.parse(editTabBarTheme('{}', { follow: true }).text).theme, CSM_TABBAR_THEME);
  const empty = editTabBarTheme('{\n    "themes": [],\n    "theme": "system"\n}', { follow: true });
  assert.deepEqual(JSON.parse(empty.text).themes.map((t) => t.name), [CSM_TABBAR_THEME]);
  assert.equal(JSON.parse(empty.text).themes[0].window.applicationTheme, 'system');
});

test('editTabBarTheme: refuses what it cannot read', () => {
  assert.throws(() => editTabBarTheme('{ "theme": ', { follow: true }));
  assert.throws(() => editTabBarTheme('[1]', { follow: true }));
  assert.throws(() => editTabBarTheme('{ "themes": "nope" }', { follow: true }), /not a list/);
});

test('setTabBarFollows writes in place with a backup; tabBarState reads it back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-wtt-'));
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(file, WT_STYLE);
  assert.deepEqual(tabBarState({ files: [file] }).follows, false);
  const [on] = await setTabBarFollows(true, { files: [file] });
  assert.deepEqual([on.ok, on.changed, on.previous], [true, true, 'dark']);
  assert.equal(fs.readFileSync(`${file}.csm-backup`, 'utf8'), WT_STYLE);
  assert.equal(tabBarState({ files: [file] }).follows, true);
  const [off] = await setTabBarFollows(false, { files: [file], previous: { [file]: 'dark' } });
  assert.deepEqual([off.ok, off.changed], [true, true]);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).theme, 'dark');
  assert.equal(tabBarState({ files: [file] }).follows, false);
  fs.writeFileSync(file, '{ "theme": ');
  const [bad] = await setTabBarFollows(true, { files: [file] });
  assert.equal(bad.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "theme": ', 'unreadable → not written');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['settings.json', 'settings.json.csm-backup']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('editTabBarTheme keeps CRLF line ends', () => {
  const crlf = WT_STYLE.replace(/\n/g, '\r\n');
  const r = editTabBarTheme(crlf, { follow: true });
  assert.equal(/[^\r]\n/.test(r.text), false, 'no bare LF');
  assert.equal(JSON.parse(r.text).theme, CSM_TABBAR_THEME);
});
