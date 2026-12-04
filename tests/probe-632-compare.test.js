'use strict';
// PROBE ONLY. Never merge. Test 632 ("Figma link candidate fallback can lock
// and stage assets without widening scope") run ALONE 12 times on each of
// three trees, unpatched: base v2.4.x 2177a58, PR #385 remote head c5d9eab,
// and the local SFI head 465e492 (this checkout).  Prints pass/fail per run
// and the failing error line, so the failure rate can be compared.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TREES = [
  ['base', '2177a58fd3441ae629643791a6d51c55172ae3ce'],
  ['c5d9eab', 'c5d9eab3dc777e934ff5607d2c14dce794d8cfc2'],
  ['sfi', '465e4929ee30aa8a001f5b98c71b80bcb76896af'],
];
const RUNS = 8;

test('probe-632-compare: 632 alone x12 on base, c5d9eab and the SFI head', { timeout: 50 * 60 * 1000 }, () => {
  for (const [label, sha] of TREES) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p632-${label}-`));
    const archive = spawnSync('/bin/sh', ['-c', `git -C "${ROOT}" archive ${sha} | tar -x -C "${dir}"`], { encoding: 'utf8' });
    assert.equal(archive.status, 0, archive.stderr);
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
    let fails = 0;
    for (let run = 1; run <= RUNS; run += 1) {
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const result = spawnSync(process.execPath, [
        '--test', '--test-reporter=tap', '--test-concurrency=1',
        '--test-name-pattern=candidate fallback can lock', path.join(dir, 'tests', 'figma-link-per-project.test.js'),
      ], { cwd: dir, env, encoding: 'utf8', timeout: 5 * 60 * 1000, maxBuffer: 512 * 1024 * 1024 });
      const out = `${result.stdout || ''}\n${result.stderr || ''}`;
      const failed = /^\s*not ok \d+ - Figma link candidate fallback/m.test(out);
      const passed = /^\s*ok \d+ - Figma link candidate fallback/m.test(out);
      if (failed) fails += 1;
      const err = (out.match(/^\s*error: (.*)$/m) || [])[1] || '';
      const pkg = (out.match(/package result: (\{[^\n]*\})/) || [])[1] || '';
      if ((failed || !passed) && run <= 2) {
        const lines = out.split('\n');
        const at = lines.findIndex(line => /not ok \d+ - Figma link candidate fallback/.test(line));
        const from = at >= 0 ? at : Math.max(0, lines.length - 60);
        for (const line of lines.slice(from, from + 45)) console.log(`P632_DETAIL tree=${label} run=${run} ${line.slice(0, 400)}`);
      }
      console.log(`P632 tree=${label} run=${run} result=${failed ? 'FAIL' : passed ? 'PASS' : 'NONE'} status=${result.status} err=${JSON.stringify(err.slice(0, 200))} pkg=${pkg.slice(0, 200)}`);
    }
    console.log(`P632_SUMMARY tree=${label} fails=${fails}/${RUNS}`);
  }
  assert.ok(true);
});
