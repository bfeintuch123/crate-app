'use strict';
// PROBE ONLY. Never merge. Matched comparison of the WHOLE
// tests/figma-link-per-project.test.js file (unchanged) on the published
// #385 head c5d9eab and the SFI candidate, alternating, same runner, same
// flags, one file at a time. Reports every run's per-test failures and, for
// the later-import 10k budget test, its result and error text.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TREES = [
  ['published-c5d9eab', 'c5d9eab3dc777e934ff5607d2c14dce794d8cfc2'],
  ['candidate', 'f804daa48a64992089fd7fe9344efe1906322a30'],
];
const REPEATS = Number(process.env.FLPP_REPEATS || 6);

test('probe-flpp-compare: whole figma-link-per-project file, published head vs candidate', { timeout: 56 * 60 * 1000 }, () => {
  const dirs = new Map();
  for (const [label, sha] of TREES) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `flpp-${label}-`));
    const archive = spawnSync('/bin/sh', ['-c', `git -C "${ROOT}" archive ${sha} | tar -x -C "${dir}"`], { encoding: 'utf8' });
    assert.equal(archive.status, 0, archive.stderr);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    dirs.set(label, dir);
  }
  for (let rep = 1; rep <= REPEATS; rep += 1) {
    const order = rep % 2 ? TREES : [...TREES].reverse();
    for (const [label] of order) {
      const dir = dirs.get(label);
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const started = Date.now();
      const result = spawnSync(process.execPath, [
        '--test', '--test-reporter=tap', '--test-concurrency=1', path.join(dir, 'tests', 'figma-link-per-project.test.js'),
      ], { cwd: dir, env, encoding: 'utf8', timeout: 25 * 60 * 1000, maxBuffer: 2 * 1024 * 1024 * 1024 });
      const out = `${result.stdout || ''}\n${result.stderr || ''}`;
      const num = name => Number((out.match(new RegExp(`^# ${name} (\\d+)`, 'm')) || [])[1] || 0);
      const failing = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map(m => m[1].slice(0, 140));
      const tenK = out.match(/^\s*(not ok|ok) \d+ - 10,000 assets import in batches[^\n]*\n(?:[^\n]*\n){0,12}/m);
      const tenKErr = tenK ? ((tenK[0].match(/error: '([^']*)'/) || [])[1] || '') : '';
      const tenKDur = tenK ? ((tenK[0].match(/duration_ms: ([\d.]+)/) || [])[1] || '') : '';
      console.log(`FLPP rep=${rep} tree=${label} status=${result.status} signal=${result.signal} wallMs=${Date.now() - started} tests=${num('tests')} pass=${num('pass')} fail=${num('fail')} tenK=${tenK ? tenK[1].replace(' ', '') : 'missing'} tenKMs=${tenKDur} tenKErr=${JSON.stringify(tenKErr)} failing=${JSON.stringify(failing)}`);
    }
  }
  assert.ok(true);
});
