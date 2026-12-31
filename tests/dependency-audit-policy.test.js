'use strict';

const assert = require('./bounded-assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  AUDIT_ARGS,
  evaluateDependencyAudit,
  formatResult,
  parseAuditOutput,
} = require('../scripts/verify-dependency-audit');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'verify-dependency-audit.js');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'security-gate.yml');
const REAL_REPORT_TEXT = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'dependency-audit', 'audit-report-2026-12-22.json'),
  'utf8'
);
const REAL_REPORT = JSON.parse(REAL_REPORT_TEXT);
const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];
const RETIRED_PLIST_CHAIN = ['plist', '@electron/osx-sign', '@electron/universal', 'app-builder-lib'];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function recount(report) {
  const counts = report.metadata.vulnerabilities;
  for (const severity of SEVERITIES) {
    counts[severity] = Object.values(report.vulnerabilities).filter(entry => entry.severity === severity).length;
  }
  counts.total = SEVERITIES.reduce((sum, severity) => sum + counts[severity], 0);
  return report;
}

function removeEntries(report, names) {
  const removed = new Set(names);
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of removed) delete report.vulnerabilities[name];
    for (const entry of Object.values(report.vulnerabilities)) {
      entry.via = entry.via.filter(item => typeof item !== 'string' || !removed.has(item));
      entry.effects = entry.effects.filter(name => !removed.has(name));
      if (entry.via.length === 0 && !removed.has(entry.name)) {
        removed.add(entry.name);
        changed = true;
      }
    }
  }
  return recount(report);
}

function zeroHighReport() {
  return removeEntries(clone(REAL_REPORT), RETIRED_PLIST_CHAIN);
}

function evaluate(report = zeroHighReport()) {
  return evaluateDependencyAudit({ report });
}

function withReport(mutate, base = zeroHighReport()) {
  const report = clone(base);
  mutate(report);
  return evaluate(report);
}

function assertRejected(result, rule, label = rule) {
  assert.equal(result.ok, false, label);
  assert.equal(result.usedException, false, label);
  const rules = result.failures.map(item => item.rule);
  assert.equal(rules.includes(rule), true, `${label}: expected rule ${rule}, got ${rules.join(', ')}`);
  const formatted = formatResult(result);
  assert.deepEqual(formatted.output, []);
  assert.match(formatted.errors[0], /^Dependency audit gate failed: \[[a-z-]+\] /u);
  assert.equal(formatted.errors[1], 'All violations:');
  assert.equal(formatted.errors.length, result.failures.length + 2);
}

function assertPassed(result, label = 'pass') {
  assert.deepEqual(result.failures, [], label);
  assert.equal(result.ok, true, label);
  assert.equal(result.usedException, false, label);
}

function advisoryEntry(name, severity = 'high', source = 1) {
  return {
    name,
    severity,
    isDirect: false,
    via: [{
      source,
      name,
      dependency: name,
      title: 'Synthetic advisory',
      url: `https://github.com/advisories/GHSA-0000-0000-${String(source).padStart(4, '0')}`,
      severity,
      cwe: [],
      cvss: { score: 0, vectorString: null },
      range: '<2.0.0',
    }],
    effects: [],
    range: '<2.0.0',
    nodes: [`node_modules/${name}`],
    fixAvailable: true,
  };
}

// ---- Pass cases -----------------------------------------------------------

test('a consistent report with no high and no critical findings passes with zero exceptions', () => {
  const report = zeroHighReport();
  assert.equal(report.metadata.vulnerabilities.high, 0);
  assert.deepEqual(Object.keys(report.vulnerabilities).sort(), ['minimatch', 'semver']);
  const result = evaluate(report);
  assertPassed(result);
  const text = formatResult(result).output.join('\n');
  assert.match(text, /^Dependency audit gate passed: no high or critical findings\.$/mu);
  assert.doesNotMatch(text, /GHSA-rwwr-mcmf-whxp|TEMPORARY|expires/u);

  assertPassed(evaluate({
    auditReportVersion: 2,
    vulnerabilities: {},
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 },
      dependencies: { prod: 1, dev: 0, optional: 0, peer: 0, peerOptional: 0, total: 1 },
    },
  }), 'empty report');
});

test('moderate and lower findings with matching advisories do not fail the gate', () => {
  const report = zeroHighReport();
  report.vulnerabilities.extra = advisoryEntry('extra', 'low');
  const result = evaluate(recount(report));
  assertPassed(result);
  assert.match(formatResult(result).output.join('\n'), /moderate 1, low 2, info 0\./u);
});

// ---- Retired plist exception ----------------------------------------------

test('the retired GHSA-rwwr-mcmf-whxp plist exception is no longer accepted', () => {
  const result = evaluate(clone(REAL_REPORT));
  assertRejected(result, 'advisory-severity', 'plist high advisory rejected');
  assertRejected(result, 'high-set', 'plist high chain rejected');
  assertRejected(result, 'high-count', 'high count rejected');
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, /GHSA-rwwr-mcmf-whxp|EXCEPTED_FINDINGS|EXCEPTION_ADVISORY|EXCEPTION_EXPIRES_AT/u);
});

// ---- Report shape and severity consistency --------------------------------

test('invalid, empty or truncated audit output is rejected', () => {
  for (const text of ['', '   \n', 'not json', '{"auditReportVersion":', REAL_REPORT_TEXT.slice(0, 2000), undefined, null]) {
    const parsed = parseAuditOutput(text);
    assert.equal(parsed.report, null);
    assert.equal(parsed.failure.rule, 'report-json');
  }
  assert.deepEqual(parseAuditOutput(REAL_REPORT_TEXT).report, REAL_REPORT);
});

test('a wrong audit report version or error payload is rejected', () => {
  for (const version of [1, 3, '2', null]) {
    assertRejected(withReport(report => { report.auditReportVersion = version; }), 'report-version', String(version));
  }
  assertRejected(withReport(report => { delete report.auditReportVersion; }), 'report-shape');
  assertRejected(evaluate({ error: { code: 'ENOTFOUND', summary: 'request failed' } }), 'report-error');
});

test('missing or malformed vulnerabilities, metadata and entries are rejected', () => {
  const cases = {
    'no vulnerabilities': report => { delete report.vulnerabilities; },
    'vulnerabilities array': report => { report.vulnerabilities = []; },
    'no metadata': report => { delete report.metadata; },
    'metadata extra field': report => { report.metadata.extra = {}; },
    'string count': report => { report.metadata.vulnerabilities.high = '0'; },
    'negative count': report => { report.metadata.vulnerabilities.low = -1; report.metadata.vulnerabilities.total -= 1; },
    'total mismatch': report => { report.metadata.vulnerabilities.total = 99; },
    'unexpected top-level field': report => { report.message = 'x'; },
    'entry name mismatch': report => { report.vulnerabilities.semver.name = 'other'; },
    'entry unknown severity': report => { report.vulnerabilities.semver.severity = 'severe'; },
    'entry empty nodes': report => { report.vulnerabilities.semver.nodes = []; },
    'entry empty via': report => { report.vulnerabilities.semver.via = []; },
    'missing string via': report => { report.vulnerabilities.semver.via.push('missing-pkg'); },
    'self via': report => { report.vulnerabilities.semver.via.push('semver'); },
    'missing effect': report => { report.vulnerabilities.semver.effects.push('missing-pkg'); },
    'malformed advisory url': report => { report.vulnerabilities.semver.via[0].url = 'http://example.com'; },
    'advisory extra field': report => { report.vulnerabilities.semver.via[0].extra = true; },
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const result = withReport(mutate);
    assert.equal(result.ok, false, label);
    assert.match(result.failures[0].rule, /^report-(?:shape|via|advisory)$/u, label);
  }
});

test('severity mismatches, unrooted via cycles and metadata count drift are rejected', () => {
  // Lowering entry severity below its own advisory fails severity consistency.
  assertRejected(withReport(report => {
    report.vulnerabilities.semver.severity = 'low';
    recount(report);
  }), 'report-severity', 'entry lower than own advisory');

  // Pure via cycle with no advisory object is rejected.
  assertRejected(withReport(report => {
    report.vulnerabilities.a = {
      name: 'a', severity: 'low', isDirect: false, via: ['b'], effects: ['b'],
      range: '*', nodes: ['node_modules/a'], fixAvailable: false,
    };
    report.vulnerabilities.b = {
      name: 'b', severity: 'low', isDirect: false, via: ['a'], effects: ['a'],
      range: '*', nodes: ['node_modules/b'], fixAvailable: false,
    };
    recount(report);
  }), 'report-via', 'cycle with no advisory');

  // Metadata count mismatch is rejected.
  assertRejected(withReport(report => {
    report.metadata.vulnerabilities.low += 1;
    report.metadata.vulnerabilities.total += 1;
  }), 'report-counts', 'low count mismatch');
  assertRejected(withReport(report => {
    report.metadata.vulnerabilities.high = 1;
    report.metadata.vulnerabilities.total += 1;
  }), 'high-count', 'high count mismatch');
});

test('any high or critical entry or advisory is rejected', () => {
  assertRejected(withReport(report => {
    report.vulnerabilities.lodash = advisoryEntry('lodash', 'high', 42);
    recount(report);
  }), 'high-set', 'high entry');

  assertRejected(withReport(report => {
    report.vulnerabilities.lodash = advisoryEntry('lodash', 'critical', 43);
    recount(report);
  }), 'critical', 'critical entry');

  // A high advisory smuggled under a moderate entry is still rejected.
  assertRejected(withReport(report => {
    const entry = advisoryEntry('sneaky', 'high', 44);
    entry.severity = 'moderate';
    report.vulnerabilities.sneaky = entry;
    recount(report);
  }), 'advisory-severity', 'high advisory under moderate entry');
});

// ---- Command line & workflow pin ------------------------------------------

function withStubNpm(body, callback) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-audit-stub-'));
  try {
    const marker = path.join(directory, 'invoked');
    const stub = path.join(directory, 'npm');
    fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > '${marker}'\n${body}\n`, { mode: 0o700 });
    return callback({ directory, marker });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function runCli({ directory, args = [], env = {} }) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    env: { PATH: directory, HOME: os.tmpdir(), ...env },
    timeout: 60000,
  });
}

function writeReportFile(directory, name, value) {
  const file = path.join(directory, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

test('the command runs npm audit itself with the fixed arguments from the repository root', () => {
  assert.deepEqual([...AUDIT_ARGS], ['audit', '--json', '--registry=https://registry.npmjs.org/']);
  withStubNpm('', ({ directory, marker }) => {
    const file = writeReportFile(directory, 'zero.json', zeroHighReport());
    fs.appendFileSync(path.join(directory, 'npm'), `/bin/cat '${file}'\nexit 0\n`);
    const result = runCli({ directory });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Dependency audit gate passed: no high or critical findings\.$/mu);
    assert.doesNotMatch(result.stdout, /TEMPORARY/u);
    const [cwd, ...args] = fs.readFileSync(marker, 'utf8').trimEnd().split('\n');
    assert.equal(fs.realpathSync(cwd), fs.realpathSync(ROOT));
    assert.deepEqual(args, [...AUDIT_ARGS]);
  });
});

test('the command fails on garbage, empty, oversized, signalled, failed or high-finding npm output', () => {
  const withHigh = zeroHighReport();
  withHigh.vulnerabilities.lodash = advisoryEntry('lodash');
  recount(withHigh);
  const cases = [
    { label: 'garbage', body: "printf 'npm WARN something\\nnot json\\n'\nexit 1", pattern: /\[report-json\] npm audit output is not valid JSON/u },
    { label: 'nothing', body: 'exit 1', pattern: /\[report-json\] npm audit printed no report/u },
    { label: 'signal', body: 'kill -TERM $$', pattern: /\[report-json\] npm audit ended unexpectedly \(signal SIGTERM\)/u },
    { label: 'over the output limit', body: '/usr/bin/head -c 70000000 /dev/zero\nexit 1', pattern: /\[report-json\] npm audit failed: its output exceeded 67108864 bytes/u },
    { label: 'other status with a valid report', report: zeroHighReport(), status: 2, pattern: /\[report-json\] npm audit ended unexpectedly \(status 2\)/u },
    { label: 'error object', report: { error: { code: 'ENOTFOUND', summary: 'request failed' } }, status: 1, pattern: /\[report-error\]/u },
    { label: 'high finding', report: withHigh, status: 1, pattern: /\[high-set\] High findings are not allowed: lodash/u },
    { label: 'retired plist report', report: REAL_REPORT, status: 1, pattern: /\[advisory-severity\]/u },
  ];
  for (const item of cases) {
    withStubNpm('', ({ directory }) => {
      const body = item.report
        ? `/bin/cat '${writeReportFile(directory, 'report.json', item.report)}'\nexit ${item.status}`
        : item.body;
      fs.appendFileSync(path.join(directory, 'npm'), `${body}\n`);
      const result = runCli({ directory });
      assert.equal(result.status, 1, item.label);
      assert.match(result.stderr, /^Dependency audit gate failed: /u, item.label);
      assert.match(result.stderr, item.pattern, item.label);
      assert.equal(result.stdout, '', item.label);
    });
  }
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-audit-nonpm-'));
  try {
    const result = runCli({ directory: empty });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[report-json\] npm audit failed: it could not be run \(ENOENT\)/u);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('no argument or environment variable substitutes the report or skips a check', () => {
  const badReport = zeroHighReport();
  badReport.vulnerabilities.lodash = advisoryEntry('lodash');
  recount(badReport);
  withStubNpm('', ({ directory, marker }) => {
    const bad = writeReportFile(directory, 'bad.json', badReport);
    const good = writeReportFile(directory, 'zero.json', zeroHighReport());
    fs.appendFileSync(path.join(directory, 'npm'), `/bin/cat '${bad}'\nexit 1\n`);
    for (const args of [[good], ['--report', good], [`--report=${good}`], ['--skip-checks'], ['--']]) {
      const result = runCli({ directory, args });
      assert.equal(result.status, 2, args.join(' '));
      assert.equal(result.stderr.trim(), 'Usage: node scripts/verify-dependency-audit.js');
      assert.equal(fs.existsSync(marker), false, `npm must not run for ${args.join(' ')}`);
    }
    const hostileEnv = {
      CRATE_AUDIT_REPORT: good,
      CRATE_DEPENDENCY_AUDIT_REPORT: good,
      AUDIT_REPORT: good,
      CRATE_DEPENDENCY_AUDIT_SKIP: '1',
      SKIP_DEPENDENCY_AUDIT: '1',
    };
    const result = runCli({ directory, env: hostileEnv });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[high-set\]/u);
  });

  // Statically: the script reads no environment variable and no files, uses
  // argv only to reject arguments, and spawns npm audit directly.
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.doesNotMatch(source, /process\.env/u);
  assert.doesNotMatch(source, /readFileSync/u);
  assert.equal(source.match(/process\.argv/gu).length, 1);
  assert.match(source, /function run\(argv = process\.argv\.slice\(2\), dependencies = \{\}\) \{/u);
  assert.match(source, /if \(argv\.length !== 0\) \{\n\s+writeError\('Usage: node scripts\/verify-dependency-audit\.js'\);/u);
  assert.equal(source.match(/spawnSync\(/gu).length, 1);
  assert.match(source, /childProcess\.spawnSync\('npm', AUDIT_ARGS, \{/u);
  assert.match(source, /\nif \(require\.main === module\) run\(\);\n/u);
});

test('the workflow audit step runs exactly the verifier and nothing else', () => {
  const workflow = fs.readFileSync(WORKFLOW, 'utf8');
  const lines = workflow.split('\n');
  const start = lines.indexOf('      - name: Reject high-severity dependency findings');
  assert.notEqual(start, -1);
  let end = start + 1;
  while (end < lines.length && !/^ {6}- name: /u.test(lines[end])) end += 1;
  assert.deepEqual(lines.slice(start, end), [
    '      - name: Reject high-severity dependency findings',
    '        env:',
    '          npm_config_cache: ${{ runner.temp }}/crate-npm-cache',
    '          npm_config_globalconfig: ${{ runner.temp }}/crate-global-npmrc',
    '          npm_config_userconfig: ${{ runner.temp }}/crate-user-npmrc',
    '        run: node scripts/verify-dependency-audit.js',
    '',
  ]);
  const block = lines.slice(start, end).join('\n');
  assert.doesNotMatch(block, /continue-on-error|\|\||\btrue\b|\bif:|shell:/u);
  assert.equal(lines[end], '      - name: Verify dependency lifecycle policy');
  assert.doesNotMatch(workflow, /continue-on-error/u);
  assert.doesNotMatch(workflow, /npm audit/u);
  assert.equal(workflow.match(/verify-dependency-audit\.js/gu).length, 2);
  assert.match(workflow, /^ {10}node --check scripts\/verify-dependency-audit\.js$/mu);
});
