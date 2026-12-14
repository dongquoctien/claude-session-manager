import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseReviewLog, readReviewLog, appendReviewLog, reviewLogPath, reviewLogStats, prRef, prRefOfUrl } from '../src/reviewLog.js';

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'csm-rlog-')); process.env.CLAUDE_CONFIG_DIR = dir; });
after(() => { delete process.env.CLAUDE_CONFIG_DIR; fs.rmSync(dir, { recursive: true, force: true }); });

const URL1 = 'https://github.com/O/Repo/pull/12';

test('PR refs: from a GitHub PR URL only', () => {
  assert.equal(prRefOfUrl(URL1), 'o/repo#12');
  assert.equal(prRefOfUrl(`${URL1}/files`), 'o/repo#12');
  assert.equal(prRef('O/Repo', 12), 'o/repo#12');
  for (const bad of ['http://github.com/o/r/pull/1', 'https://github.com.evil/o/r/pull/1', 'https://github.com/o/r/issues/1', 'o/r#1', null]) assert.equal(prRefOfUrl(bad), null, String(bad));
});

test('parse: good lines kept oldest first, bad ones skipped, cancel removes one request', () => {
  const lines = [
    JSON.stringify({ pr: URL1, at: '2026-12-10T10:57:00+07:00', to: 'team room\u0007 thread' }),
    'not json',
    JSON.stringify({ pr: 'https://example.com/x', at: '2026-12-10T10:00:00Z' }),
    JSON.stringify({ pr: URL1, at: 'yesterday' }),
    JSON.stringify({ pr: URL1, at: '2026-12-09T09:00:00+07:00' }),
    JSON.stringify({ pr: URL1, at: '2026-12-11T09:00:00+07:00', to: 'x' }),
    JSON.stringify({ pr: URL1, cancel: '2026-12-11T02:00:00.000Z' }),
  ].join('\r\n');
  const log = parseReviewLog(lines);
  assert.deepEqual([...log.keys()], ['o/repo#12']);
  assert.deepEqual(log.get('o/repo#12').map((a) => [new Date(a.at).toISOString(), a.to]), [
    ['2026-12-09T02:00:00.000Z', ''],
    ['2026-12-10T03:57:00.000Z', 'team room thread'],
  ]);
});

test('append + read back (re-read only when the file changed); stats', async () => {
  assert.equal(readReviewLog().size, 0, 'no file yet');
  const at = await appendReviewLog({ url: URL1, to: 'marked in csm', at: Date.parse('2026-12-14T02:00:00Z') });
  assert.equal(readReviewLog().get('o/repo#12').length, 1);
  await appendReviewLog({ url: URL1, cancel: at });
  assert.equal(readReviewLog().size, 0);
  await appendReviewLog({ url: 'https://github.com/o/other/pull/3', to: 'room' });
  const st = reviewLogStats();
  assert.equal(st.count, 1);
  assert.equal(st.path, reviewLogPath());
  assert.ok(reviewLogPath().startsWith(dir));
  await assert.rejects(appendReviewLog({ url: 'https://evil.example/o/r/pull/1' }));
  const text = fs.readFileSync(reviewLogPath(), 'utf8');
  assert.equal(text.split('\n').filter(Boolean).length, 3, 'appended only, never rewritten');
});
