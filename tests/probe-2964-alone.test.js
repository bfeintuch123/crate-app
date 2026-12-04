'use strict';
// PROBE ONLY. Never merge. Runs the four pre-package Figma await tests of
// provenance-dual-write ALONE (name filter) in a child process, so their
// PROBE-2964 lines can be compared with the same tests inside the full file.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const path = require('path');
const { spawnSync } = require('child_process');

test('probe-2964: the four pre-package Figma await tests, alone', { timeout: 15 * 60 * 1000 }, () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-concurrency=1',
    '--test-name-pattern=pre-package figma await', path.join(__dirname, 'provenance-dual-write.test.js'),
  ], { cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8', timeout: 14 * 60 * 1000, maxBuffer: 512 * 1024 * 1024 });
  const out = `${result.stdout || ''}\n${result.stderr || ''}`;
  for (const line of out.split('\n')) {
    if (/PROBE-2964|^\s*(not )?ok \d+ - |^# (tests|pass|fail) /.test(line)) console.log(`ALONE ${line}`);
  }
  console.log(`ALONE status=${result.status} signal=${result.signal}`);
  assert.ok(true);
});
