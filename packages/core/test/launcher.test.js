import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLaunch, launchEnv, claudeArgsFor, wtEscape } from '../src/launcher.js';

test('claudeArgsFor: resume vs new session', () => {
  assert.deepEqual(claudeArgsFor({ sessionId: 'id' }), ['--resume', 'id']);
  assert.deepEqual(
    claudeArgsFor({ sessionId: 'id', newSession: true, name: 'My task', skipPermissions: true }),
    ['--session-id', 'id', '--name', 'My task', '--dangerously-skip-permissions'],
  );
  // --fork-session only makes sense when resuming; --name only for a new one.
  assert.deepEqual(claudeArgsFor({ sessionId: 'id', newSession: true, fork: true }), ['--session-id', 'id']);
  assert.deepEqual(claudeArgsFor({ sessionId: 'id', name: 'x' }), ['--resume', 'id']);
});

test('wt build: a ";" (folder or name) is escaped so wt does not split the command', () => {
  // wt treats an unescaped ; as "start another command", even after --.
  const { args } = buildLaunch({
    cwd: 'D:\\a;b', sessionId: 'id', newSession: true, name: 'x; y', terminal: 'wt',
  });
  assert.deepEqual(args, ['-d', 'D:\\a\\;b', '--', 'claude', '--session-id', 'id', '--name', 'x\\; y']);
  assert.equal(wtEscape('no semicolon'), 'no semicolon');
});

test('wt build: position opens the window there (--pos=x,y, one argument)', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', position: { x: -1920, y: 0 } });
  assert.deepEqual(args.slice(0, 3), ['--pos=-1920,0', '-d', 'C:\\x']);
  // Nonsense or no position: no flag.
  assert.ok(!buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', position: { x: '1', y: 2 } }).args.some((a) => a.startsWith('--pos')));
  assert.ok(!buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', position: null }).args.some((a) => a.startsWith('--pos')));
  // Other terminals ignore it.
  assert.ok(!buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'powershell', position: { x: 0, y: 0 } }).args.join(' ').includes('--pos'));
});

test('powershell build: a new session keeps its name as one quoted argument', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', newSession: true, name: "it's $env:X", terminal: 'powershell' });
  assert.ok(args[3].includes(`'--name' 'it''s $env:X'`), args[3]);
});

test('wt build: argv shape with -- separator before claude', () => {
  const { cmd, args, terminal } = buildLaunch({
    cwd: 'D:\\Github\\news-tok',
    sessionId: 'abc-123',
    terminal: 'wt',
  });
  assert.equal(terminal, 'wt');
  assert.match(cmd, /wt(\.exe)?$/i);
  assert.deepEqual(args, ['-d', 'D:\\Github\\news-tok', '--', 'claude', '--resume', 'abc-123']);
});

test('wt build: -- comes immediately before the claude binary', () => {
  // Regression guard: without `--`, wt swallows claude's flags and the
  // session opens WITHOUT --resume.
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt' });
  const sep = args.indexOf('--');
  assert.ok(sep >= 0, 'must contain -- separator');
  assert.equal(args[sep + 1], 'claude');
  assert.equal(args[sep + 2], '--resume');
});

test('wt build: includes --fork-session when fork', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', fork: true });
  assert.ok(args.includes('--fork-session'));
});

test('wt build: includes --dangerously-skip-permissions when skipPermissions', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', skipPermissions: true });
  assert.ok(args.includes('--dangerously-skip-permissions'));
});

test('build: omits --dangerously-skip-permissions by default', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt' });
  assert.ok(!args.includes('--dangerously-skip-permissions'));
});

test('powershell build: passes --dangerously-skip-permissions', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'powershell', skipPermissions: true });
  const command = args[args.length - 1];
  assert.ok(command.includes("'--dangerously-skip-permissions'"));
});

test('powershell build: single-quote escaping for paths with quotes', () => {
  const { cmd, args, terminal } = buildLaunch({
    cwd: "C:\\weird's dir",
    sessionId: 'id-1',
    terminal: 'powershell',
  });
  assert.equal(terminal, 'powershell');
  assert.equal(cmd, 'powershell.exe');
  const command = args[args.length - 1];
  // embedded single quote must be doubled
  assert.ok(command.includes("'C:\\weird''s dir'"));
  assert.ok(command.includes("'--resume'"));
  assert.ok(command.includes("'id-1'"));
});

test('powershell build: -NoExit keeps window open', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'powershell' });
  assert.ok(args.includes('-NoExit'));
});

test('respects custom claudeBin', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', claudeBin: 'claude-canary' });
  assert.ok(args.includes('claude-canary'));
});

test('macos build: osascript with cd + claude in the script', () => {
  const { cmd, args, terminal } = buildLaunch({ cwd: '/Users/me/proj', sessionId: 'id-1', terminal: 'macos' });
  assert.equal(terminal, 'macos');
  assert.equal(cmd, 'osascript');
  const script = args[args.indexOf('-e') + 1];
  assert.ok(script.includes("cd '/Users/me/proj'"));
  assert.ok(script.includes('--resume'));
  assert.ok(script.includes('id-1'));
});

test('linux build: x-terminal-emulator runs bash -lc with cd + claude', () => {
  const { cmd, args, terminal } = buildLaunch({ cwd: '/home/me/proj', sessionId: 'id-2', terminal: 'linux' });
  assert.equal(terminal, 'linux');
  assert.equal(cmd, 'x-terminal-emulator');
  const line = args[args.length - 1];
  assert.ok(line.includes("cd '/home/me/proj'"));
  assert.ok(line.includes('--resume'));
  assert.ok(line.includes('id-2'));
});

test('posix quoting escapes embedded single quotes (macos)', () => {
  const { args } = buildLaunch({ cwd: "/Users/o'brien/p", sessionId: 'x', terminal: 'macos' });
  const script = args[args.indexOf('-e') + 1];
  // The path is shell-quoted (o'\''brien) and then AppleScript-quoted, which
  // doubles the backslash. Just assert the path made it in intact and quoted.
  assert.ok(script.includes("o'") && script.includes("brien"));
  assert.ok(script.includes("cd '/Users/o"));
});

// --- launch environment -----------------------------------------------------

test('launchEnv: strips the parent Claude session markers and color suppressors', () => {
  const env = launchEnv({
    PATH: 'C:\\bin',
    NO_COLOR: '1',
    CLICOLOR: '0',
    CLAUDECODE: '1',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_SESSION_ID: '0b63169b',
    CLAUDE_CODE_SESSION_ATTENDED: '1',
    CLAUDE_CODE_MESSAGING_SOCKET: '\\\\.\\pipe\\LOCAL\\cc-msg',
    CLAUDE_CODE_MESSAGING_TOKEN: 'not-a-real-token',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_EXECPATH: 'C:\\claude.exe',
    CLAUDE_PID: '4960',
  });
  assert.deepEqual(env, { PATH: 'C:\\bin' });
});

test('launchEnv: keeps user configuration (CLAUDE_CODE_* settings, ANTHROPIC_*)', () => {
  const base = {
    CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe',
    CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CONFIG_DIR: 'D:\\cfg',
    ANTHROPIC_MODEL: 'claude-opus-5-5',
  };
  assert.deepEqual(launchEnv(base), base);
});

test('launchEnv: does not mutate the source env', () => {
  const base = { CLAUDECODE: '1', NO_COLOR: '1' };
  launchEnv(base);
  assert.deepEqual(base, { CLAUDECODE: '1', NO_COLOR: '1' });
});

test('a new session can carry a first command: one argv entry, last, `;` escaped for wt', () => {
  const args = claudeArgsFor({ sessionId: 'id', newSession: true, name: 'n', prompt: '/todo-ticket ELS-1' });
  assert.deepEqual(args, ['--session-id', 'id', '--name', 'n', '/todo-ticket ELS-1']);
  // Also on a resume (a task's next step in the conversation that did the
  // work), but never something that could read as a flag.
  assert.deepEqual(claudeArgsFor({ sessionId: 'id', prompt: '/x ELS-1' }), ['--resume', 'id', '/x ELS-1']);
  assert.deepEqual(claudeArgsFor({ sessionId: 'id' }), ['--resume', 'id']);
  assert.deepEqual(claudeArgsFor({ sessionId: 'id', prompt: '-p' }), ['--resume', 'id']);
  assert.deepEqual(claudeArgsFor({ sessionId: 'id', newSession: true, prompt: '--dangerously-skip-permissions' }), ['--session-id', 'id']);
  const ps = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', newSession: true, prompt: "/cmd it's", terminal: 'powershell' });
  assert.match(ps.args[ps.args.length - 1], /'\/cmd it''s'$/);
});

test('wt: a window name opens the session as a tab of that window (-w <name> new-tab)', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', window: 'csm', position: { x: 10, y: 20 }, colorScheme: 'CSM Dark' });
  // -w and --pos are wt's own options, new-tab is the command they apply to,
  // -d / --colorScheme belong to that new tab, then -- and claude.
  assert.deepEqual(args.slice(0, 6), ['-w', 'csm', '--pos=10,20', 'new-tab', '-d', 'C:\\x']);
  assert.ok(args.indexOf('--colorScheme') > args.indexOf('new-tab') && args.indexOf('--colorScheme') < args.indexOf('--'));
  assert.equal(args[args.indexOf('--') + 1], 'claude');
  // no window → a window of its own, argv as before (no -w, no new-tab)
  const own = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt' }).args;
  assert.ok(!own.includes('-w') && !own.includes('new-tab'));
  assert.equal(own[0], '-d');
  // a name can't split the wt command line; other terminals have no tabs
  assert.equal(buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', window: 'a;b' }).args[1], 'a\\;b');
  assert.ok(!JSON.stringify(buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'powershell', window: 'csm' })).includes('new-tab'));
});

test('wt: --colorScheme and --settings only for Windows Terminal', () => {
  const { args } = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', colorScheme: 'CSM Light', settingsFile: 'C:\\c\\t.json' });
  const i = args.indexOf('--colorScheme');
  assert.ok(i > 0 && i < args.indexOf('--'), 'a wt option, before --');
  assert.equal(args[i + 1], 'CSM Light');
  const s = args.indexOf('--settings');
  assert.ok(s > args.indexOf('--'), 'a claude option, after --');
  assert.equal(args[s + 1], 'C:\\c\\t.json');
  const plain = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt' }).args;
  assert.ok(!plain.includes('--colorScheme') && !plain.includes('--settings'));
  const ps = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'powershell', colorScheme: 'CSM Light', settingsFile: 'C:\\t.json' });
  assert.ok(!JSON.stringify(ps).includes('colorScheme') && !JSON.stringify(ps).includes('--settings'), 'other terminals keep their colours');
  // the scheme name can't split the wt command line
  const semi = buildLaunch({ cwd: 'C:\\x', sessionId: 'id', terminal: 'wt', colorScheme: 'a;b' }).args;
  assert.equal(semi[semi.indexOf('--colorScheme') + 1], 'a\\;b');
});
