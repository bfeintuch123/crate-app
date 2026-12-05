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
//
// #385 Stage 3 additions (probe only):
//   - Isolation: the target test files are not in tests/ in this probe commit
//     (so the suite glob does not run them unmutated beside this harness).
//     They are kept byte-identical in probe-mutations/targets/ and restored
//     into the private copy's tests/ only, after a SHA-256 check.
//   - Evidence: each failing test's TAP failure fields (failureType, code,
//     error message, assertion site) are printed as MUTATION_EVIDENCE lines.
//   - Intended catch: probe-mutations/expected.json gives, per manifest row,
//     the assertion message fragments and/or assertion sites that count as
//     the intended catch. A row passes only if every failing test failed on
//     an assertion (ERR_ASSERTION, testCodeFailure) matching its row's spec.
//   - Repair after #432: the lookup compares patterns trimmed on both sides,
//     and the file stops before any row unless rows and expectations pair
//     one to one (MUTATION_EXPECTATIONS line).

const { test, after } = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'probe-mutations');
const TARGETS = path.join(DIR, 'targets');
const RUN_TIMEOUT_MS = 8 * 60 * 1000;
const TOTAL_BUDGET_MS = 40 * 60 * 1000;
const started = Date.now();

const rows = fs.readFileSync(path.join(DIR, 'manifest.tsv'), 'utf8')
  .split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  .map(line => {
    const [patch, file, pattern] = line.split('\t');
    return { id: patch.replace(/\.patch$/, ''), patch: path.join(DIR, patch), file, pattern };
  });

const expected = JSON.parse(fs.readFileSync(path.join(DIR, 'expected.json'), 'utf8'));
// Lookup key. The manifest's pattern column ends in a space; `line.trim()`
// above drops it, while expected.json kept it. Compare both sides trimmed.
// This changes only the lookup: the --test-name-pattern each run uses is
// still `row.pattern`, exactly as before.
function expectationKey(id, file, pattern) {
  return `${id}\t${file}\t${String(pattern).trim()}`;
}
function expectationFor(row) {
  return expected.find(entry => expectationKey(entry.id, entry.file, entry.pattern) === expectationKey(row.id, row.file, row.pattern)) || null;
}

// Fail before any row runs unless rows and expectations pair one to one:
// every row resolves to exactly one expectation, no two rows share a key,
// and no expectation is unused or duplicated.
function checkExpectations(rowList, expectedList) {
  const problems = [];
  const rowKeys = new Map();
  for (const row of rowList) {
    const key = expectationKey(row.id, row.file, row.pattern);
    if (rowKeys.has(key)) problems.push(`duplicate row key ${JSON.stringify(key)}`);
    rowKeys.set(key, row);
  }
  const used = new Map();
  for (const entry of expectedList) {
    const key = expectationKey(entry.id, entry.file, entry.pattern);
    if (used.has(key)) problems.push(`duplicate expectation key ${JSON.stringify(key)}`);
    used.set(key, 0);
  }
  for (const row of rowList) {
    const key = expectationKey(row.id, row.file, row.pattern);
    const matches = expectedList.filter(entry => expectationKey(entry.id, entry.file, entry.pattern) === key);
    if (matches.length !== 1) problems.push(`row ${JSON.stringify(key)} resolves to ${matches.length} expectations`);
    if (used.has(key)) used.set(key, used.get(key) + 1);
  }
  for (const [key, count] of used) if (count !== 1) problems.push(`expectation ${JSON.stringify(key)} used by ${count} rows`);
  return { rows: rowList.length, expectations: expectedList.length, resolved: rowList.filter(row => expectationFor(row)).length, problems };
}
const expectationCheck = checkExpectations(rows, expected);
console.log(`MUTATION_EXPECTATIONS rows=${expectationCheck.rows} expectations=${expectationCheck.expectations} resolved=${expectationCheck.resolved} problems=${JSON.stringify(expectationCheck.problems)}`);
if (expectationCheck.problems.length || expectationCheck.resolved !== rows.length || expectationCheck.expectations !== rows.length) {
  throw new Error(`MUTATION_EXPECTATIONS mismatch: ${JSON.stringify(expectationCheck)}`);
}

// Isolation self-check: only this harness and the named release test are
// suite test files in this probe commit.
const suiteFiles = fs.readdirSync(path.join(ROOT, 'tests')).filter(name => name.endsWith('.test.js')).sort();
console.log(`MUTATION_ISOLATION suiteTestFiles=${JSON.stringify(suiteFiles)}`);

let copy = null;
let cleanStatus = null;
function ensureCopy() {
  if (copy) return copy;
  copy = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-mutprobe-'));
  const result = spawnSync('/bin/cp', ['-cR', `${ROOT}/.`, copy], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`copy failed: ${result.stderr}`);
  // Restore the byte-identical target test files into the private copy only.
  const sums = fs.readFileSync(path.join(TARGETS, 'SHA256SUMS'), 'utf8').split('\n').filter(Boolean)
    .map(line => line.trim().split(/\s+/));
  const restored = [];
  for (const [sum, name] of sums) {
    const source = path.join(TARGETS, path.basename(name));
    const bytes = fs.readFileSync(source);
    const actual = crypto.createHash('sha256').update(bytes).digest('hex');
    if (actual !== sum) throw new Error(`target ${name} sha256 ${actual} != ${sum}`);
    const destination = path.join(copy, 'tests', path.basename(name));
    if (fs.existsSync(destination)) throw new Error(`target ${name} already exists in the copy`);
    fs.writeFileSync(destination, bytes);
    restored.push(`${path.basename(name)}:${sum.slice(0, 12)}`);
  }
  console.log(`MUTATION_TARGETS restored=${JSON.stringify(restored)}`);
  cleanStatus = spawnSync('git', ['-C', copy, 'status', '--porcelain'], { encoding: 'utf8' }).stdout;
  return copy;
}

function git(args) {
  return spawnSync('git', ['-C', ensureCopy(), ...args], { encoding: 'utf8' });
}

const CHILD_ENV = { ...process.env };
delete CHILD_ENV.NODE_TEST_CONTEXT;

// Parse one failing test's TAP YAML block (node:test's tap reporter).
function parseFailure(lines, index) {
  const head = lines[index];
  const indent = head.match(/^(\s*)/)[1].length;
  const name = head.replace(/^\s*not ok \d+ - /, '');
  const block = [];
  for (let i = index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') { block.push(line); continue; }
    const lineIndent = line.match(/^(\s*)/)[1].length;
    if (lineIndent <= indent) break;
    if (line.trim() === '...' && lineIndent === indent + 2) break;
    block.push(line);
  }
  const field = key => {
    for (let i = 0; i < block.length; i++) {
      const match = block[i].match(new RegExp(`^(\\s*)${key}: (.*)$`));
      if (!match) continue;
      const fieldIndent = match[1].length;
      const value = match[2];
      if (value === '|-' || value === '|' || value === '>-') {
        const out = [];
        for (let j = i + 1; j < block.length; j++) {
          const next = block[j];
          if (next.trim() !== '' && next.match(/^(\s*)/)[1].length <= fieldIndent) break;
          out.push(next.slice(fieldIndent + 2));
        }
        return out.join('\n').replace(/\s+$/, '');
      }
      if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
      return value;
    }
    return null;
  };
  return {
    name: name.slice(0, 160),
    failureType: field('failureType'),
    code: field('code'),
    errorName: field('name'),
    operator: field('operator'),
    error: field('error') || '',
    stack: field('stack') || '',
  };
}

function runTests(file, pattern) {
  const result = spawnSync(process.execPath, [
    '--test', '--test-reporter=tap', '--test-concurrency=1', `--test-name-pattern=${pattern}`, file,
  ], { cwd: ensureCopy(), env: CHILD_ENV, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 512 * 1024 * 1024 });
  const out = `${result.stdout || ''}\n${result.stderr || ''}`;
  const num = name => Number((out.match(new RegExp(`^# ${name} (\\d+)`, 'm')) || [])[1] || 0);
  const failing = [...out.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map(match => match[1].slice(0, 120));
  const lines = out.split('\n');
  const failures = [];
  lines.forEach((line, index) => { if (/^\s*not ok \d+ - /.test(line)) failures.push(parseFailure(lines, index)); });
  return {
    status: result.status, signal: result.signal, timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
    tests: num('tests'), pass: num('pass'), fail: num('fail'), failing, failures,
  };
}

function sourceFileFor(file) {
  // The SQLite twin only requires the fallback file: its assertions are there.
  return path.basename(file) === 'figma-staged-first-import-sqlite.test.js' ? 'figma-staged-first-import.test.js' : path.basename(file);
}

function assertionSite(stack, file) {
  const base = sourceFileFor(file);
  for (const line of stack.split('\n')) {
    const match = line.match(/([^\s(]+):(\d+):(\d+)\)?\s*$/);
    if (match && path.basename(match[1]) === base) return { file: base, line: Number(match[2]) };
  }
  return null;
}

function judge(row, failure, spec) {
  if (failure.failureType === 'subtestsFailed') return { kind: 'container', intended: null };
  const site = assertionSite(failure.stack, row.file);
  const isAssertion = failure.failureType === 'testCodeFailure' && failure.code === 'ERR_ASSERTION';
  const byMessage = !!spec && spec.frags.some(fragment => failure.error.includes(fragment));
  const bySite = !!spec && !!site && (
    spec.lines.some(([file, line]) => path.basename(file) === site.file && line === site.line) ||
    spec.ranges.some(([file, from, to]) => path.basename(file) === site.file && site.line >= from && site.line <= to));
  return { kind: 'leaf', site, isAssertion, byMessage, bySite, intended: isAssertion && (byMessage || bySite) };
}

const baselines = new Map();
function baseline(file, pattern) {
  const key = `${file}\t${pattern}`;
  if (!baselines.has(key)) {
    const result = runTests(file, pattern);
    console.log(`MUTATION_BASELINE file=${file} pattern=${JSON.stringify(pattern)} status=${result.status} tests=${result.tests} pass=${result.pass} fail=${result.fail}${result.failing.length ? ` failing=${JSON.stringify(result.failing)}` : ''}`);
    for (const failure of result.failures) {
      console.log(`MUTATION_BASELINE_EVIDENCE ${JSON.stringify({ file, pattern, test: failure.name, failureType: failure.failureType, code: failure.code, error: failure.error.slice(0, 600) })}`);
    }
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
    const spec = expectationFor(row);
    assert.ok(spec, `${row.id} ${row.file} ${row.pattern} has an expected catch`);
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
    const judged = mutant.failures.map(failure => ({ failure, verdict: judge(row, failure, spec) }));
    const leaves = judged.filter(entry => entry.verdict.kind === 'leaf');
    for (const { failure, verdict } of judged) {
      console.log(`MUTATION_EVIDENCE ${JSON.stringify({
        id: row.id, file: row.file, test: failure.name, failureType: failure.failureType, code: failure.code,
        errorName: failure.errorName, operator: failure.operator, site: verdict.site || null,
        byMessage: verdict.byMessage === undefined ? null : verdict.byMessage, bySite: verdict.bySite === undefined ? null : verdict.bySite,
        intended: verdict.intended, error: failure.error.slice(0, 600),
      })}`);
    }
    const intendedCount = leaves.filter(entry => entry.verdict.intended).length;
    const intended = leaves.length > 0 && intendedCount === leaves.length ? 'ALL' : (intendedCount > 0 ? 'SOME' : 'NONE');
    console.log(`MUTATION_RESULT id=${row.id} result=${caught ? 'CAUGHT' : 'SURVIVED'} intended=${intended} leaves=${leaves.length} status=${mutant.status} signal=${mutant.signal} timedOut=${mutant.timedOut} tests=${mutant.tests} fail=${mutant.fail} failing=${JSON.stringify(mutant.failing)}`);
    assert.ok(caught, `${row.id} survived: the filtered tests still passed`);
    assert.ok(!mutant.timedOut && !mutant.signal, `${row.id}: the mutant run ended on its own (no spawn timeout or signal)`);
    assert.equal(intended, 'ALL', `${row.id}: every failing test failed on its intended assertion`);
  });
}

after(() => {
  if (copy) fs.rmSync(copy, { recursive: true, force: true });
});
