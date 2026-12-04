'use strict';
// PROBE ONLY. Never merge. The 10k later-import budget test ("10,000 assets
// import in batches ...", test 713/719) run ALONE 3 times on each of c5d9eab
// (PR #385 remote head) and 45d9bd4 (local SFI head), alternating, unpatched.
// Prints pass/fail and the per-write row-work distribution from the existing
// "import write (...)" log lines, to tell an SFI regression from the known
// pre-existing overruns (101/123 ms at c5d9eab).
const { test } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TREES = [
  ['c5d9eab', 'c5d9eab3dc777e934ff5607d2c14dce794d8cfc2'],
  ['sfi', '45d9bd44ce90c3c55263050fcb7e372ab5316f65'],
];
const REPEATS = 3;

test('probe-713-compare', { timeout: 55 * 60 * 1000 }, () => {
  const dirs = new Map();
  for (const [label, sha] of TREES) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p713-${label}-`));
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
        '--test', '--test-reporter=tap', '--test-concurrency=1',
        '--test-name-pattern=10,000 assets import in batches', path.join(dir, 'tests', 'figma-link-per-project.test.js'),
      ], { cwd: dir, env, encoding: 'utf8', timeout: 12 * 60 * 1000, maxBuffer: 1024 * 1024 * 1024 });
      const out = `${result.stdout || ''}\n${result.stderr || ''}`;
      const rows = [...out.matchAll(/import write \([^)]*\): [^\n]*?rowsMs=(\d+)/g)].map(m => Number(m[1])).sort((a, b) => a - b);
      const pct = p => rows.length ? rows[Math.min(rows.length - 1, Math.floor(p * rows.length))] : null;
      const failed = /^\s*not ok \d+ - 10,000 assets import/m.test(out);
      const passed = /^\s*ok \d+ - 10,000 assets import/m.test(out);
      const err = (out.match(/^\s*error: '([^']*)'/m) || [])[1] || '';
      console.log(`P713 rep=${rep} tree=${label} result=${failed ? 'FAIL' : passed ? 'PASS' : 'NONE'} status=${result.status} wallMs=${Date.now() - started} writes=${rows.length} p50=${pct(0.5)} p95=${pct(0.95)} p99=${pct(0.99)} max=${rows.length ? rows[rows.length - 1] : null} over80=${rows.filter(v => v > 80).length} over100=${rows.filter(v => v > 100).length} err=${JSON.stringify(err.slice(0, 160))}`);
    }
  }
  assert.ok(true);
});
