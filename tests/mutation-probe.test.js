'use strict';
// PROBE ONLY. Never merge. Runs on a temporary draft PR on GitHub-hosted macOS.
//
// Each mutation in probe-mutations/manifest.tsv is checked in a private
// copy of this checkout:
//   - baseline: the named test file, filtered by the pattern, must pass and
//     run at least one test;
//   - mutant: the same run with the patch applied must fail.
// The copy is restored with `git apply -R` after each mutant and checked clean.
// Results are printed as MUTATION_RESULT lines.

const { test, after } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'probe-mutations');
const RUN_TIMEOUT_MS = 8 * 60 * 1000;
const TOTAL_BUDGET_MS = 40 * 60 * 1000;
const started = Date.now();

const rows = fs.readFileSync(path.join(DIR, 'manifest.tsv'), 'utf8')
  .split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  .map(line => {
    const [patch, file, pattern] = line.split('\t');
    return { id: patch.replace(/\.patch$/, ''), patch: path.join(DIR, patch), file, pattern };
  });

let copy = null;
let cleanStatus = null;
function ensureCopy() {
  if (copy) return copy;
  copy = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-mutprobe-'));
  const result = spawnSync('/bin/cp', ['-cR', `${ROOT}/.`, copy], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`copy failed: ${result.stderr}`);
  cleanStatus = spawnSync('git', ['-C', copy, 'status', '--porcelain'], { encoding: 'utf8' }).stdout;
  return copy;
}

function git(args) {
  return spawnSync('git', ['-C', ensureCopy(), ...args], { encoding: 'utf8' });
}

const CHILD_ENV = { ...process.env };
delete CHILD_ENV.NODE_TEST_CONTEXT;

function runTests(file, pattern) {
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-concurrency=1', `--test-name-pattern=${pattern}`, file,
  ], { cwd: ensureCopy(), env: CHILD_ENV, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 512 * 1024 * 1024 });
  const out = `${result.stdout || ''}\n${result.stderr || ''}`;
  const num = name => Number((out.match(new RegExp(`^# ${name} (\\d+)`, 'm')) || [])[1] || 0);
  const failing = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map(match => match[1].slice(0, 120));
  return {
    status: result.status, signal: result.signal, timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
    tests: num('tests'), pass: num('pass'), fail: num('fail'), failing,
  };
}

const baselines = new Map();
function baseline(file, pattern) {
  const key = `${file}\t${pattern}`;
  if (!baselines.has(key)) {
    const result = runTests(file, pattern);
    console.log(`MUTATION_BASELINE file=${file} pattern=${JSON.stringify(pattern)} status=${result.status} tests=${result.tests} pass=${result.pass} fail=${result.fail}${result.failing.length ? ` failing=${JSON.stringify(result.failing)}` : ''}`);
    baselines.set(key, result);
  }
  return baselines.get(key);
}

for (const row of rows) {
  test(`mutation ${row.id} is caught by ${row.file}`, { timeout: 2 * RUN_TIMEOUT_MS + 60000 }, t => {
    if (Date.now() - started > TOTAL_BUDGET_MS) {
      console.log(`MUTATION_RESULT id=${row.id} result=NOT-RUN reason=budget`);
      t.skip('time budget used');
      return;
    }
    const base = baseline(row.file, row.pattern);
    assert.ok(base.status === 0 && base.tests > 0 && base.fail === 0,
      `baseline for ${row.file} /${row.pattern}/ must pass with tests > 0 (status ${base.status}, tests ${base.tests}, fail ${base.fail})`);
    const check = git(['apply', '--check', row.patch]);
    if (check.status !== 0) {
      console.log(`MUTATION_RESULT id=${row.id} result=DOES-NOT-APPLY detail=${JSON.stringify(check.stderr.slice(0, 300))}`);
      assert.fail(`${row.id} does not apply: ${check.stderr.slice(0, 300)}`);
    }
    assert.equal(git(['apply', row.patch]).status, 0, `${row.id} applies`);
    let mutant;
    try {
      mutant = runTests(row.file, row.pattern);
    } finally {
      const revert = git(['apply', '-R', row.patch]);
      const status = git(['status', '--porcelain']);
      assert.equal(revert.status, 0, `${row.id} reverts`);
      assert.equal(status.stdout, cleanStatus, `the copy is back to its starting state after ${row.id}`);
    }
    const caught = mutant.status !== 0 && mutant.fail > 0;
    console.log(`MUTATION_RESULT id=${row.id} result=${caught ? 'CAUGHT' : 'SURVIVED'} status=${mutant.status} signal=${mutant.signal} timedOut=${mutant.timedOut} tests=${mutant.tests} fail=${mutant.fail} failing=${JSON.stringify(mutant.failing)}`);
    assert.ok(caught, `${row.id} survived: the filtered tests still passed`);
  });
}

after(() => {
  if (copy) fs.rmSync(copy, { recursive: true, force: true });
});
