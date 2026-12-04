'use strict';
// PROBE ONLY. Never merge. Runs test 632 alone 12 times (name filter) in
// child processes and prints its PROBE-632 lines and results; the full
// figma-link-per-project file also runs in this job (once, with the probe
// lines), giving the "full file" run.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const path = require('path');
const { spawnSync } = require('child_process');

test('probe-632: candidate fallback test alone, 8 runs', { timeout: 30 * 60 * 1000 }, () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  for (let run = 1; run <= 8; run += 1) {
    const result = spawnSync(process.execPath, [
      '--test', '--test-reporter=tap', '--test-concurrency=1',
      '--test-name-pattern=candidate fallback can lock', path.join(__dirname, 'figma-link-per-project.test.js'),
    ], { cwd: path.resolve(__dirname, '..'), env, encoding: 'utf8', timeout: 5 * 60 * 1000, maxBuffer: 512 * 1024 * 1024 });
    const out = `${result.stdout || ''}\n${result.stderr || ''}`;
    for (const line of out.split('\n')) {
      if (/PROBE-632|PROBE-632B|^\s*(not )?ok \d+ - |^# (pass|fail) /.test(line)) console.log(`ALONE run=${run} ${line.slice(0, 30000)}`);
    }
    console.log(`ALONE run=${run} status=${result.status} signal=${result.signal}`);
  }
  assert.ok(true);
});
