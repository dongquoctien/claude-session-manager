import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  compareVersions, parseVersion, parseAuth, findClaude, probeClaude, claudeStatus, resetClaudeStatus, registryPath, AUTO_MIN_VERSION,
} from '../src/claudeCli.js';

test('compareVersions / parseVersion', () => {
  assert.ok(compareVersions('2.1.358', '2.1.233') > 0);
  assert.ok(compareVersions('2.1.200', AUTO_MIN_VERSION) < 0);
  assert.equal(compareVersions('2.1.233', '2.1.233'), 0);
  assert.ok(compareVersions('3.0.0', '2.9.999') > 0);
  assert.equal(parseVersion('2.1.358 (Claude Code)\n'), '2.1.358');
  assert.equal(parseVersion('garbage'), null);
});

test('parseAuth keeps only loggedIn and the plan — never the email or org', () => {
  const out = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.com', orgId: 'x', orgName: 'Org', subscriptionType: 'max' });
  const a = parseAuth(out);
  assert.deepEqual(a, { loggedIn: true, plan: 'max' });
  assert.ok(!JSON.stringify(a).includes('example.com'));
  assert.deepEqual(parseAuth('{"loggedIn":false}'), { loggedIn: false, plan: null });
  assert.equal(parseAuth('not json'), null);
  assert.equal(parseAuth('{"email":"a@b.c"}'), null);
  assert.equal(parseAuth('{"loggedIn":true,"subscriptionType":"<script>"}').plan, null);
});

test('findClaude: PATH first, an .exe before an npm .cmd shim', () => {
  const r = findClaude({ which: () => ['C:\\npm\\claude.cmd', 'C:\\bin\\claude.exe'], exists: () => true, regPath: () => [] });
  assert.deepEqual(r, { bin: 'C:\\bin\\claude.exe', onPath: true });
});

test('findClaude: not on PATH → the known install folder, then the registry Path', () => {
  const home = path.join('X:', 'home');
  const want = path.join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  const r = findClaude({ which: () => [], exists: (p) => p === want, regPath: () => [], env: { USERPROFILE: home, HOME: home } });
  assert.deepEqual(r, { bin: want, onPath: false });
  const viaReg = path.join('Y:', 'tools', process.platform === 'win32' ? 'claude.exe' : 'claude');
  const r2 = findClaude({ which: () => [], exists: (p) => p === viaReg, regPath: () => [path.join('Y:', 'tools')], env: { USERPROFILE: home, HOME: home } });
  assert.deepEqual(r2, { bin: viaReg, onPath: false });
  assert.deepEqual(findClaude({ which: () => [], exists: () => false, regPath: () => [], env: { USERPROFILE: home, HOME: home } }), { bin: null, onPath: false });
});

test('registryPath reads both hives and expands %VARS%', { skip: process.platform !== 'win32' }, () => {
  process.env.CSM_TEST_DIR = 'Z:\\t';
  const run = (cmd, args) => (args[1].startsWith('HKCU')
    ? '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %CSM_TEST_DIR%\\bin;C:\\a\r\n'
    : '\r\n    Path    REG_SZ    C:\\Windows\\system32;%NOPE_UNSET_VAR%\r\n');
  assert.deepEqual(registryPath(run), ['Z:\\t\\bin', 'C:\\a', 'C:\\Windows\\system32']);
});

test('probeClaude: states none / signedout / ok, Auto needs the version and a real .exe', async () => {
  const run = (out) => async (bin, args) => (args[0] === '--version' ? out.v : out.a);
  const none = await probeClaude({ find: () => ({ bin: null, onPath: false }) });
  assert.equal(none.state, 'none');
  assert.equal(none.features.auto, false);
  const out = await probeClaude({ find: () => ({ bin: 'C:\\c.exe', onPath: false }), run: run({ v: '2.1.300 (Claude Code)', a: '{"loggedIn":false}' }) });
  assert.equal(out.state, 'signedout');
  assert.equal(out.onPath, false);
  const old = await probeClaude({ find: () => ({ bin: 'C:\\c.exe', onPath: true }), run: run({ v: '2.1.200', a: '{"loggedIn":true}' }) });
  assert.equal(old.state, 'ok');
  assert.equal(old.features.auto, false);
  const ok = await probeClaude({ find: () => ({ bin: 'C:\\c.exe', onPath: true }), run: run({ v: '2.1.358', a: '{"loggedIn":true,"subscriptionType":"pro"}' }) });
  assert.equal(ok.features.auto, true);
  assert.equal(ok.plan, 'pro');
  const shim = await probeClaude({ find: () => ({ bin: 'C:\\npm\\claude.cmd', onPath: true }), run: run({ v: '2.1.358', a: '{"loggedIn":true}' }) });
  assert.equal(shim.shim, true);
  assert.equal(shim.features.auto, false);
  // auth status unreadable (old CLI): not "signed out", just not known
  const unk = await probeClaude({ find: () => ({ bin: 'C:\\c.exe', onPath: true }), run: run({ v: '2.1.358', a: null }) });
  assert.equal(unk.state, 'ok');
  assert.equal(unk.loggedIn, null);
});

test('claudeStatus caches, shares a running probe, and asks again with fresh', async () => {
  resetClaudeStatus();
  let n = 0;
  const probe = async () => { n++; return { state: 'none', bin: null, onPath: false, shim: false, version: null, loggedIn: null, plan: null, features: { auto: false }, at: Date.now() }; };
  const [a, b] = await Promise.all([claudeStatus({ probe }), claudeStatus({ probe })]);
  assert.equal(n, 1);
  assert.equal(a, b);
  await claudeStatus({ probe });
  assert.equal(n, 1, 'cached');
  await claudeStatus({ probe, fresh: true });
  assert.equal(n, 2, 'fresh probes again');
  resetClaudeStatus();
});
