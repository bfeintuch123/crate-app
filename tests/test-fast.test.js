'use strict';

// The Linux fast lane (scripts/test-fast.js): what it selects, what it refuses,
// and, on a Linux host that can set the limits, that the limits hold.
const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const fast = require('../scripts/test-fast');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'test-fast.js');

function scratch(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-test-fast-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function usageError(argv, pattern, env = {}) {
  assert.throws(() => fast.parseArguments(argv, env), error => error instanceof fast.UsageError && pattern.test(error.message));
}

test('files, --changed and --all are three separate ways to choose what runs', () => {
  const files = fast.parseArguments(['tests/a.test.js', 'tests/b.test.js'], {});
  assert.equal(files.mode, 'files');
  assert.deepEqual(files.files, ['tests/a.test.js', 'tests/b.test.js']);
  assert.equal(files.memoryLimitMb, fast.DEFAULTS.memoryLimitMb);
  assert.equal(files.deadlineSeconds, fast.DEFAULTS.deadlineSeconds);
  assert.equal(files.concurrency, fast.DEFAULTS.concurrency);

  const changed = fast.parseArguments(['--changed', '--base=origin/other'], {});
  assert.equal(changed.mode, 'changed');
  assert.equal(changed.base, 'origin/other');
  assert.equal(fast.parseArguments(['--changed'], {}).base, 'origin/v2.4.x');

  const all = fast.parseArguments(['--all'], {});
  assert.equal(all.mode, 'all');
  assert.equal(all.useBaseline, true);
  assert.equal(fast.parseArguments(['--all', '--no-baseline'], {}).useBaseline, false);

  usageError([], /Nothing to run/);
  usageError(['--all', '--changed'], /Choose one/);
  usageError(['--all', 'tests/a.test.js'], /either files or --all/);
});

test('the limits come from the options, then the environment, then the defaults', () => {
  const env = { CRATE_TEST_FAST_MEMORY_LIMIT_MB: '900', CRATE_TEST_FAST_DEADLINE_SECONDS: '70' };
  const fromEnvironment = fast.parseArguments(['--all'], env);
  assert.equal(fromEnvironment.memoryLimitMb, 900);
  assert.equal(fromEnvironment.deadlineSeconds, 70);

  const fromOptions = fast.parseArguments(
    ['--all', '--memory-limit-mb=512', '--deadline-seconds=30', '--file-timeout-seconds=9', '--concurrency=4'], env);
  assert.equal(fromOptions.memoryLimitMb, 512);
  assert.equal(fromOptions.deadlineSeconds, 30);
  assert.equal(fromOptions.fileTimeoutSeconds, 9);
  assert.equal(fromOptions.concurrency, 4);

  for (const bad of ['--memory-limit-mb=0', '--deadline-seconds=-3', '--concurrency=two', '--file-timeout-seconds=1.5', '--concurrency']) {
    usageError(['--all', bad], /needs a/);
  }
  usageError(['--all'], /CRATE_TEST_FAST_MEMORY_LIMIT_MB/, { CRATE_TEST_FAST_MEMORY_LIMIT_MB: 'lots' });
});

test('other options go to node --test unchanged, except a reporter, which the lane has to read', () => {
  const options = fast.parseArguments(['--test-name-pattern=focus wake', '--test-only', 'tests/a.test.js'], {});
  assert.deepEqual(options.nodeOptions, ['--test-name-pattern=focus wake', '--test-only']);
  assert.deepEqual(options.files, ['tests/a.test.js']);
  usageError(['--test-reporter=tap', 'tests/a.test.js'], /reporter/);
  usageError(['--test-reporter-destination=out.txt', 'tests/a.test.js'], /reporter/);
});

test('--all and --changed leave out the files the baseline lists; a named file always runs', () => {
  const baseline = {
    notOnLinux: new Map([['tests/mac.test.js', 'needs libproc']]),
    notOnLinuxTests: new Map([['tests/a.test.js', new Map([['reads the plist', 'needs plutil'], ['signs', 'needs codesign']])]]),
  };
  const candidates = ['tests/a.test.js', 'tests/b.test.js', 'tests/mac.test.js'];
  const skipTests = { 'tests/a.test.js': ['reads the plist', 'signs'] };

  for (const mode of ['all', 'changed']) {
    assert.deepEqual(fast.planRun({ mode, candidates, baseline }),
      { run: ['tests/a.test.js', 'tests/b.test.js'], notOnLinux: ['tests/mac.test.js'], skipTests });
  }
  // Named files all run; the single tests that cannot pass here are still left out.
  assert.deepEqual(fast.planRun({ mode: 'files', candidates, baseline }), { run: candidates, notOnLinux: [], skipTests });
});

test('a single test is left out by its exact name, whatever characters the name has', () => {
  const pattern = name => {
    const option = fast.skipPattern(name);
    const match = /^--test-skip-pattern=\/(.*)\/$/s.exec(option);
    assert.ok(match, option);
    return new RegExp(match[1]);
  };
  const name = 'a+b (macOS only): /usr/bin/plutil [x] costs $1.50? yes|no ^ {2} \\ *';
  assert.equal(pattern(name).test(name), true);
  assert.equal(pattern(name).test(`${name} again`), false);
  assert.equal(pattern(name).test(`first ${name}`), false);
  assert.equal(pattern('a.b').test('axb'), false);
});

test('every entry in the baseline names a real test file and gives a reason', () => {
  const baseline = fast.loadBaseline();
  const tracked = new Set(fast.listTestFiles(REPO_ROOT));
  const reasoned = (reason, where) => assert.ok(reason.trim().length >= 10, `${where} needs a real reason`);
  for (const [file, reason] of baseline.notOnLinux) {
    assert.ok(tracked.has(file), `notOnLinux: ${file} is not a test file in tests/`);
    reasoned(reason, `notOnLinux: ${file}`);
  }
  for (const [file, tests] of baseline.notOnLinuxTests) {
    assert.ok(tracked.has(file), `notOnLinuxTests: ${file} is not a test file in tests/`);
    for (const [name, reason] of tests) reasoned(reason, `notOnLinuxTests: ${file}: ${name}`);
  }
  // The lane is only useful while most of the suite runs on it.
  assert.ok(baseline.notOnLinux.size < tracked.size / 4, `${baseline.notOnLinux.size} of ${tracked.size} files are left out`);
});

test('a malformed baseline is refused rather than read as "nothing left out"', t => {
  const directory = scratch(t);
  const load = value => {
    const file = path.join(directory, 'baseline.json');
    fs.writeFileSync(file, JSON.stringify(value));
    return fast.loadBaseline(file);
  };
  const empty = { notOnLinux: {}, notOnLinuxTests: {} };
  assert.throws(() => load({ notOnLinuxTests: {} }), /"notOnLinux" must be an object/);
  assert.throws(() => load({ ...empty, notOnLinux: [] }), /"notOnLinux" must be an object/);
  assert.throws(() => load({ notOnLinux: {} }), /"notOnLinuxTests" must be an object/);
  assert.throws(() => load({ ...empty, notOnLinux: { 'main.js': 'not a test' } }), /needs a tests/);
  assert.throws(() => load({ ...empty, notOnLinux: { 'tests/a.test.js': ' ' } }), /and a reason/);
  assert.throws(() => load({ ...empty, notOnLinuxTests: { 'main.js': { 'reads the plist': 'needs plutil' } } }), /needs a tests/);
  assert.throws(() => load({ ...empty, notOnLinuxTests: { 'tests/a.test.js': 'whole file' } }), /must be an object of test name: reason/);
  assert.throws(() => load({ ...empty, notOnLinuxTests: { 'tests/a.test.js': {} } }), /lists no tests/);
  assert.throws(() => load({ ...empty, notOnLinuxTests: { 'tests/a.test.js': { 'reads the plist': '' } } }), /a test name and a reason/);
  assert.throws(() => load({ notOnLinux: { 'tests/a.test.js': 'reason' }, notOnLinuxTests: { 'tests/a.test.js': { 'reads the plist': 'reason' } } }), /both notOnLinux and notOnLinuxTests/);

  const good = load({
    notOnLinux: { 'tests/a.test.js': 'reason', 'tests/b.test.cjs': 'reason' },
    notOnLinuxTests: { 'tests/c.test.js': { 'reads the plist': 'needs plutil' } },
  });
  assert.deepEqual([...good.notOnLinux.keys()], ['tests/a.test.js', 'tests/b.test.cjs']);
  assert.deepEqual([...good.notOnLinuxTests.get('tests/c.test.js')], [['reads the plist', 'needs plutil']]);
});

test('the dependency check passes only when every locked package is installed at its locked version', t => {
  const repo = scratch(t);
  const install = (location, version) => {
    fs.mkdirSync(path.join(repo, location), { recursive: true });
    fs.writeFileSync(path.join(repo, location, 'package.json'), JSON.stringify({ version }));
  };
  const lock = packages => fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ packages: { '': { name: 'x' }, ...packages } }));

  assert.match(fast.checkDependencies(repo), /cannot read package-lock\.json/);

  lock({ 'node_modules/a': { version: '1.0.0' }, 'node_modules/a/node_modules/b': { version: '2.0.0' }, 'node_modules/mac-only': { version: '3.0.0', optional: true } });
  assert.match(fast.checkDependencies(repo), /2 locked package\(s\) are missing or differ/);

  install('node_modules/a', '1.0.0');
  install('node_modules/a/node_modules/b', '2.0.1');
  assert.match(fast.checkDependencies(repo), /node_modules\/a\/node_modules\/b is 2\.0\.1, the lockfile says 2\.0\.0/);

  install('node_modules/a/node_modules/b', '2.0.0');
  assert.equal(fast.checkDependencies(repo), null);
});

test('the lane refuses any host where it cannot prove the memory limit holds', () => {
  const limited = stdout => () => ({ status: 0, stdout, stderr: '' });
  const linux = { platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1000' } };

  assert.match(fast.checkPlatform({ platform: 'darwin', env: {} }), /Linux only.*scripts\/run-tests\.js/);
  assert.match(fast.checkPlatform({ platform: 'linux', env: {} }), /XDG_RUNTIME_DIR/);
  assert.match(fast.checkPlatform({ ...linux, run: () => ({ status: 1, stdout: '', stderr: 'Failed to connect to bus' }) }), /cannot start a limited scope \(Failed to connect to bus\)/);
  assert.match(fast.checkPlatform({ ...linux, run: () => ({ error: new Error('spawn systemd-run ENOENT') }) }), /ENOENT/);
  assert.match(fast.checkPlatform({ ...linux, run: limited('max\n') }), /did not get the memory limit/);
  assert.equal(fast.checkPlatform({ ...linux, run: limited(`${64 * 1024 * 1024}\n`) }), null);
});

test('tests see an empty home and none of the host\'s credentials', () => {
  const env = fast.testEnvironment({
    PATH: '/usr/bin', LANG: 'C.UTF-8', LC_ALL: 'C', TZ: 'UTC', CRATE_SFI_BACKEND: 'sqlite', CRATE_TEST_SLICE: 'all',
    HOME: '/home/someone', TMPDIR: '/tmp/host', GH_TOKEN: 'secret', GITHUB_TOKEN: 'secret', ANTHROPIC_API_KEY: 'secret',
    SSH_AUTH_SOCK: '/run/agent', NODE_OPTIONS: '--require ./x.js', npm_config_token: 'secret',
  }, '/sandbox');
  assert.deepEqual(env, {
    PATH: '/usr/bin', LANG: 'C.UTF-8', LC_ALL: 'C', TZ: 'UTC', CRATE_SFI_BACKEND: 'sqlite', CRATE_TEST_SLICE: 'all',
    HOME: '/sandbox/home', TMPDIR: '/sandbox/tmp',
    XDG_CONFIG_HOME: '/sandbox/home/.config', XDG_DATA_HOME: '/sandbox/home/.local/share',
    XDG_STATE_HOME: '/sandbox/home/.local/state', XDG_CACHE_HOME: '/sandbox/home/.cache',
  });
});

test('a file\'s totals and its failing tests are read from the reporter\'s output', () => {
  const log = [
    '✔ first (1.2ms)',
    '✖ second (3.4ms)',
    'ℹ tests 5',
    'ℹ suites 0',
    'ℹ pass 2',
    'ℹ fail 1',
    'ℹ cancelled 1',
    'ℹ skipped 1',
    'ℹ todo 0',
    'ℹ duration_ms 71.5',
    '',
    '✖ failing tests:',
    '',
    'test at tests/x.test.js:9:1',
    '✖ second (3.4ms)',
    '  AssertionError [ERR_ASSERTION]: 1 !== 2',
    '',
  ].join('\n');
  assert.deepEqual(fast.readCounts(log), { tests: 5, pass: 2, fail: 1, cancelled: 1, skipped: 1, todo: 0 });
  assert.deepEqual(fast.readCounts('node: bad option'), { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 });

  // A file in which no test ran is reported by node as one passing test named
  // after the file; that is not a test, and a real test of that count still is.
  const totals = ['ℹ tests 1', 'ℹ suites 0', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0'].join('\n');
  const nothing = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  assert.deepEqual(fast.testCounts(`✔ tests/x.test.js (118.4ms)\n${totals}\n`, 'tests/x.test.js'), nothing);
  assert.deepEqual(fast.testCounts(`✔ adds (1.6ms)\n${totals}\n`, 'tests/x.test.js'), { ...nothing, tests: 1, pass: 1 });
  assert.deepEqual(fast.testCounts(`✔ tests/x.test.js (118.4ms)\n${totals}\n`, 'tests/y.test.js'), { ...nothing, tests: 1, pass: 1 });
  assert.deepEqual(fast.failureExcerpt(log), ['test at tests/x.test.js:9:1', '✖ second (3.4ms)', '  AssertionError [ERR_ASSERTION]: 1 !== 2']);

  // No list of failing tests (the process died): the end of the log, bounded.
  const crashed = Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n');
  const excerpt = fast.failureExcerpt(crashed, 5);
  assert.deepEqual(excerpt, ['line 195', 'line 196', 'line 197', 'line 198', 'line 199']);
  const long = `✖ failing tests:\n${Array.from({ length: 30 }, (_, index) => `detail ${index}`).join('\n')}`;
  assert.deepEqual(fast.failureExcerpt(long, 3), ['detail 0', 'detail 1', 'detail 2', '... 27 more lines in the log']);
});

test('the baseline check reports what no longer fails, what fails unlisted, and what could not be compared', () => {
  const log = [
    'ℹ fail 3',
    '',
    '✖ failing tests:',
    '',
    'test at tests/x.test.js:9:1',
    '✖ reads the plist (3.4ms)',
    '  Error: spawnSync /usr/bin/plutil ENOENT',
    '',
    'test at tests/x.test.js:20:3',
    '✖ a name (with brackets) and a ✖ mark (12ms)',
    "  'test failed'",
    '',
    'test at tests/x.test.js:31:1',
    '✖ a name over',
    'two lines (0.5ms)',
    '  AssertionError [ERR_ASSERTION]: 1 !== 2',
  ].join('\n');
  assert.deepEqual(fast.failingTests(log), ['reads the plist', 'a name (with brackets) and a ✖ mark', 'a name over\ntwo lines']);
  assert.deepEqual(fast.failingTests('✔ fine (1ms)\nℹ fail 0\n'), []);

  const baseline = {
    notOnLinux: new Map([['tests/mac.test.js', 'reason'], ['tests/mac-fixed.test.js', 'reason'], ['tests/mac-hangs.test.js', 'reason']]),
    notOnLinuxTests: new Map([['tests/a.test.js', new Map([['reads the plist', 'reason'], ['signs', 'reason']])], ['tests/b.test.js', new Map([['signs', 'reason']])]]),
  };
  const result = (file, status, failed = []) => ({ file, status, failed });
  assert.deepEqual(fast.compareBaseline(baseline, [
    result('tests/mac.test.js', 'fail', ['anything']),
    result('tests/mac-hangs.test.js', 'timeout'),
    result('tests/a.test.js', 'fail', ['reads the plist', 'signs']),
    result('tests/b.test.js', 'fail', ['signs']),
  ]), []);
  assert.deepEqual(fast.compareBaseline(baseline, [
    result('tests/mac-fixed.test.js', 'pass'),
    result('tests/a.test.js', 'fail', ['reads the plist', 'notarizes']),
    result('tests/b.test.js', 'timeout'),
  ]), [
    'tests/mac-fixed.test.js: listed in notOnLinux, but every test passed; remove the entry',
    'tests/a.test.js: "signs" is listed but did not fail (it passes now, or was renamed or removed)',
    'tests/a.test.js: "notarizes" fails but is not listed',
    'tests/b.test.js: did not finish (timeout), so its tests cannot be compared',
  ]);
  assert.deepEqual(fast.compareBaseline(baseline, [result('tests/b.test.js', 'pass')]),
    ['tests/b.test.js: "signs" is listed but did not fail (it passes now, or was renamed or removed)']);
  // A file that ran no test still does not pass here; one with listed tests cannot be compared.
  assert.deepEqual(fast.compareBaseline(baseline, [result('tests/mac.test.js', 'empty'), result('tests/b.test.js', 'empty')]),
    ['tests/b.test.js: ran no tests, so its tests cannot be compared']);
});

test('a file in which no test ran is reported as EMPTY, and what the baseline left out is named', () => {
  const result = (status, counts, more = {}) => ({
    file: 'tests/a.test.js', status, seconds: 1.23, exitCode: 0, signal: null,
    counts: { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, ...counts }, ...more,
  });
  assert.equal(fast.describeResult(result('pass', { tests: 5, pass: 4, skipped: 1 }), 300), 'ok      tests/a.test.js  5 tests, 1 skipped  1.2s');
  assert.equal(fast.describeResult(result('pass', { tests: 3, pass: 3 }, { leftOut: 2 }), 300),
    'ok      tests/a.test.js  3 tests, 2 left out by the baseline  1.2s');
  assert.equal(fast.describeResult(result('empty', { tests: 4, skipped: 4 }), 300), 'EMPTY   tests/a.test.js  no test ran: all 4 were skipped  1.2s');
  assert.equal(fast.describeResult(result('empty', {}, { leftOut: 1 }), 300), 'EMPTY   tests/a.test.js  no test ran, 1 left out by the baseline  1.2s');

  assert.deepEqual(fast.leftOutLines({
    run: ['tests/a.test.js'], notOnLinux: ['tests/mac.test.js'],
    skipTests: { 'tests/a.test.js': ['reads the plist', 'a "quoted" name\nover two lines'] },
  }), [
    'tests/mac.test.js (whole file)',
    'tests/a.test.js: "reads the plist"',
    'tests/a.test.js: "a \\"quoted\\" name\\nover two lines"',
  ]);
  assert.deepEqual(fast.leftOutLines({ run: ['tests/a.test.js'], notOnLinux: [], skipTests: {} }), []);
});

test('the scope counts as ended only when it is seen empty; anything else is a cleanup that was not confirmed', () => {
  const unit = 'crate-test-fast-1-x.scope';
  const read = text => () => text;
  const failing = code => () => { throw Object.assign(new Error(code), { code }); };
  const active = { ActiveState: 'active', ControlGroup: '/user.slice/x.scope' };
  assert.deepEqual(fast.scopeProcesses(unit, { show: () => active, read: read('41\n42\n') }), ['41', '42']);
  assert.deepEqual(fast.scopeProcesses(unit, { show: () => active, read: read('') }), []);
  assert.deepEqual(fast.scopeProcesses(unit, { show: () => active, read: failing('ENOENT') }), []);
  assert.equal(fast.scopeProcesses(unit, { show: () => active, read: failing('EACCES') }), null);
  assert.deepEqual(fast.scopeProcesses(unit, { show: () => ({ ActiveState: 'failed', ControlGroup: '' }) }), []);
  assert.deepEqual(fast.scopeProcesses(unit, { show: () => ({ ActiveState: 'inactive' }) }), []);
  // A scope that is still stopping, or a systemd that does not answer, is not "ended".
  assert.equal(fast.scopeProcesses(unit, { show: () => ({ ActiveState: 'deactivating', ControlGroup: '' }) }), null);
  assert.equal(fast.scopeProcesses(unit, { show: () => ({}) }), null);

  const scope = answers => {
    const commands = [];
    let pauses = 0;
    const result = fast.endScope(unit, {
      processes: () => (answers.length > 1 ? answers.shift() : answers[0]),
      run: (command, args) => { commands.push(args.filter(argument => argument !== '--user' && argument !== unit).join(' ')); },
      pause: () => { pauses += 1; }, waitMs: 500,
    });
    return { ...result, commands, pauses };
  };

  // Already empty: nothing to stop.
  const clean = scope([[]]);
  assert.deepEqual([clean.left, clean.remaining, clean.commands], [[], [], ['reset-failed']]);
  assert.equal(fast.cleanupProblem(unit, clean.remaining), null);

  // Something was left: it is stopped, and the scope is looked at again until it is empty.
  const stopped = scope([['999999991'], ['999999991'], []]);
  assert.deepEqual(stopped.left, ['999999991']);
  assert.deepEqual(stopped.remaining, []);
  assert.deepEqual(stopped.commands, ['kill --signal=SIGKILL', 'stop', 'reset-failed']);
  assert.equal(stopped.pauses, 1);

  // It never empties: the wait is bounded and the answer is "not confirmed".
  const stuck = scope([['999999991']]);
  assert.deepEqual(stuck.remaining, ['999999991']);
  assert.equal(stuck.pauses, 5);
  assert.match(fast.cleanupProblem(unit, stuck.remaining), /could not confirm .*crate-test-fast-1-x\.scope: still running: 999999991/);

  // It cannot be read at all: stopping is still attempted, and it is not confirmed.
  const unreadable = scope([null]);
  assert.deepEqual([unreadable.left, unreadable.remaining], [[], null]);
  assert.deepEqual(unreadable.commands, ['kill --signal=SIGKILL', 'stop', 'reset-failed']);
  assert.match(fast.cleanupProblem(unit, unreadable.remaining), /could not confirm .*its state cannot be read/);
});

test('with nothing to run, the lane says so and exits 2 on every platform', () => {
  const run = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(run.status, fast.EXIT_USAGE, run.stderr);
  assert.match(run.stderr, /Nothing to run/);
});

test('away from Linux the lane refuses with exit 125 and names the guarded runner', { skip: process.platform === 'linux' && 'only where the lane does not work' }, () => {
  const run = spawnSync(process.execPath, [SCRIPT, 'tests/figma-network-limits.test.js'], { encoding: 'utf8' });
  assert.equal(run.status, fast.EXIT_GUARD_FAILURE, run.stderr);
  assert.match(run.stderr, /Linux only.*scripts\/run-tests\.js.*Refusing to run the tests without the limits/);
});

// From here on: real runs, on a host where the lane works. Each starts its own
// systemd scope, so these also hold when the lane itself is running this file.
const CANNOT_RUN = process.platform !== 'linux'
  ? 'the lane runs on Linux only'
  : fast.checkPlatform() || fast.checkDependencies(REPO_ROOT) || false;

function lane(t, sources, argv = [], env = {}) {
  const directory = scratch(t);
  const files = Object.entries(sources).map(([name, source]) => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, `'use strict';\nconst test = require('node:test');\nconst assert = require(${JSON.stringify(path.join(__dirname, 'bounded-assert.js'))});\n${source}\n`);
    return file;
  });
  const started = Date.now();
  const run = spawnSync(process.execPath, [SCRIPT, ...argv, ...files], {
    cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 120000,
  });
  return { ...run, directory, seconds: (Date.now() - started) / 1000, text: `${run.stdout}\n${run.stderr}` };
}

// A test body that starts a long-lived process of its own and records its pid.
const STARTS_A_PROCESS = "const child = require('node:child_process').spawn('sleep', ['300'], { detached: true, stdio: 'ignore' }); child.unref(); require('node:fs').writeFileSync(process.env.CRATE_TEST_FAST_PID_FILE, String(child.pid));";

// The same, for a process that ignores SIGTERM: only SIGKILL ends it.
const STARTS_A_STUBBORN_PROCESS = "const child = require('node:child_process').spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); child.unref(); require('node:fs').writeFileSync(process.env.CRATE_TEST_FAST_PID_FILE, String(child.pid));";

// Whether a process is running right now. One that has been killed and only
// waits to be reaped is not.
function running(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

// Whether a process has ended, allowing a moment for it to be reaped.
function ended(pid) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (!fs.existsSync(`/proc/${pid}`)) return true;
    spawnSync('sleep', ['0.05']);
  }
  return false;
}

test('a passing file exits 0 and a failing one exits 1 with the failed assertion shown', { skip: CANNOT_RUN }, t => {
  const passed = lane(t, { 'good.test.js': "test('adds', () => assert.equal(1 + 1, 2));" });
  assert.equal(passed.status, 0, passed.text);
  assert.match(passed.stdout, /^ok {6}.*good\.test\.js {2}1 tests/m);
  assert.match(passed.stdout, /files: 1 passed, 0 failed, 0 timed out/);
  assert.match(passed.stdout, /Advisory only: the hosted macOS run remains the required gate\./);

  const failed = lane(t, {
    'good.test.js': "test('adds', () => assert.equal(1 + 1, 2));",
    'bad.test.js': "test('subtracts', () => assert.equal(3 - 1, 1, 'three minus one'));",
  });
  assert.equal(failed.status, fast.EXIT_FAILED, failed.text);
  assert.match(failed.stdout, /^FAIL {4}.*bad\.test\.js {2}1 of 1 failed/m);
  assert.match(failed.stdout, /-- failures --[\s\S]*three minus one[\s\S]*full log: /);
  assert.match(failed.stdout, /files: 1 passed, 1 failed, 0 timed out/);
  assert.match(failed.stdout, /tests: 1 passed, 1 failed, 0 skipped/);
});

test('a run that passes the memory limit is stopped by the kernel: exit 137', { skip: CANNOT_RUN }, t => {
  const run = lane(t, {
    'hungry.test.js': "test('holds 600 MB', () => { const held = []; for (let i = 0; i < 60; i += 1) held.push(Buffer.alloc(10 * 1024 * 1024, 1)); assert.equal(held.length, 60); });",
  }, ['--memory-limit-mb=200']);
  assert.equal(run.status, fast.EXIT_MEMORY, run.text);
  assert.match(run.stderr, /STOPPED: the run passed the 200 MB memory limit/);
});

test('a run that passes the deadline is stopped, and what it started has ended before the lane returns: exit 124', { skip: CANNOT_RUN }, t => {
  const pidFile = path.join(scratch(t), 'pid');
  const run = lane(t, {
    'endless.test.js': `test('never ends', async () => { ${STARTS_A_STUBBORN_PROCESS} await new Promise(resolve => setTimeout(resolve, 300000)); });`,
  }, ['--deadline-seconds=3', '--file-timeout-seconds=200'], { CRATE_TEST_FAST_PID_FILE: pidFile });
  // Read at once: the lane may not return while the process it could only
  // stop with SIGKILL is still running.
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const stillRunning = running(pid);
  assert.equal(run.status, fast.EXIT_DEADLINE, run.text);
  assert.match(run.stderr, /STOPPED: the run passed the 3s deadline/);
  assert.ok(run.seconds < 40, `took ${run.seconds}s`);
  assert.ok(pid > 1, 'the test started its process');
  assert.equal(stillRunning, false, 'the process the test started was still running when the lane returned');
});

test('a lane that is told to stop ends what the tests started before it exits', { skip: CANNOT_RUN }, async t => {
  const directory = scratch(t);
  const pidFile = path.join(directory, 'pid');
  const file = path.join(directory, 'endless.test.js');
  fs.writeFileSync(file, `'use strict';\nconst test = require('node:test');\ntest('never ends', async () => { ${STARTS_A_STUBBORN_PROCESS} await new Promise(resolve => setTimeout(resolve, 300000)); });\n`);
  const child = spawn(process.execPath, [SCRIPT, '--file-timeout-seconds=200', file], {
    cwd: REPO_ROOT, stdio: 'ignore', env: { ...process.env, CRATE_TEST_FAST_PID_FILE: pidFile, TMPDIR: directory },
  });
  const closed = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal })));
  t.after(() => child.kill('SIGKILL'));
  for (let attempt = 0; attempt < 400 && !fs.existsSync(pidFile); attempt += 1) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(fs.existsSync(pidFile), 'the test never started its process');
  await new Promise(resolve => setTimeout(resolve, 300));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.equal(running(pid), true);

  child.kill('SIGTERM');
  const exit = await closed;
  const stillRunning = running(pid);
  assert.deepEqual(exit, { code: 128 + os.constants.signals.SIGTERM, signal: null });
  assert.equal(stillRunning, false, 'the process the test started was still running when the lane exited');
});

test('when the cleanup cannot be confirmed the lane says so and exits 125, whatever the tests reported', { skip: CANNOT_RUN }, t => {
  // A systemctl that answers nothing: the lane can neither see the scope nor stop it.
  const directory = scratch(t);
  fs.writeFileSync(path.join(directory, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const run = lane(t, { 'good.test.js': "test('adds', () => assert.equal(1 + 1, 2));" }, [],
    { PATH: `${directory}${path.delimiter}${process.env.PATH}`, TMPDIR: directory });
  assert.equal(run.status, fast.EXIT_GUARD_FAILURE, run.text);
  assert.match(run.stdout, /^ok {6}.*good\.test\.js/m);
  assert.match(run.stderr, /STOPPED: could not confirm that everything the run started has ended \(crate-test-fast-[^ ]+\.scope: its state cannot be read\)/);
  assert.equal(/-- summary --/.test(run.stdout), false, 'a run whose cleanup is not confirmed has no summary');
});

test('a file in which no test ran fails the run: every test skipped, or none matching', { skip: CANNOT_RUN }, t => {
  const skipped = lane(t, { 'skips.test.js': "test('later', { skip: 'not on this host' }, () => {});" });
  assert.equal(skipped.status, fast.EXIT_FAILED, skipped.text);
  assert.match(skipped.stdout, /^EMPTY {3}.*skips\.test\.js {2}no test ran: all 1 were skipped/m);
  assert.match(skipped.stdout, /files: 0 passed, 0 failed, 0 timed out, 1 ran no tests/);

  const unmatched = lane(t, {
    'good.test.js': "test('adds', () => assert.equal(1 + 1, 2));",
    'other.test.js': "test('subtracts', () => assert.equal(3 - 1, 2));",
  }, ['--test-name-pattern=^adds$']);
  assert.equal(unmatched.status, fast.EXIT_FAILED, unmatched.text);
  assert.match(unmatched.stdout, /^ok {6}.*good\.test\.js {2}1 tests/m);
  assert.match(unmatched.stdout, /^EMPTY {3}.*other\.test\.js {2}no test ran/m);
  assert.match(unmatched.stdout, /files: 1 passed, 0 failed, 0 timed out, 1 ran no tests/);
  assert.match(unmatched.stdout, /tests: 1 passed, 0 failed, 0 skipped/);
});

test('when the baseline leaves out every selected file, the lane names them and does not pass', { skip: CANNOT_RUN }, t => {
  const repo = scratch(t);
  const [listed] = [...fast.loadBaseline().notOnLinux.keys()];
  fs.mkdirSync(path.join(repo, 'tests'));
  fs.writeFileSync(path.join(repo, listed), '');
  fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ packages: {} }));
  const call = `require(${JSON.stringify(SCRIPT)}).main(['--all'], { repoRoot: ${JSON.stringify(repo)} }).then(code => process.exit(code));`;
  const run = spawnSync(process.execPath, ['-e', call], { encoding: 'utf8' });
  assert.equal(run.status, fast.EXIT_FAILED, run.stderr);
  assert.match(run.stderr, /nothing ran: the baseline leaves out every selected file/);
  assert.ok(run.stderr.includes(`  ${listed} (whole file)\n`), run.stderr);
});

test('a temporary directory in a hidden folder is refused before anything runs', { skip: CANNOT_RUN }, t => {
  const hidden = path.join(scratch(t), '.hidden');
  fs.mkdirSync(hidden);
  const run = lane(t, { 'passes.test.js': "test('passes', () => {});" }, [], { TMPDIR: hidden });
  assert.equal(run.status, fast.EXIT_USAGE, run.text);
  assert.match(run.stderr, /is in a hidden folder.*Set TMPDIR/);
  assert.equal(run.stdout, '');
  assert.deepEqual(fs.readdirSync(hidden), []);
});

test('one file that hangs is stopped and named, and the other files still report', { skip: CANNOT_RUN }, t => {
  const run = lane(t, {
    'hangs.test.js': "test('never ends', async () => { await new Promise(resolve => setTimeout(resolve, 300000)); });",
    'good.test.js': "test('adds', () => assert.equal(1 + 1, 2));",
  }, ['--file-timeout-seconds=3']);
  assert.equal(run.status, fast.EXIT_FAILED, run.text);
  assert.match(run.stdout, /^TIMEOUT .*hangs\.test\.js {2}stopped after 3s/m);
  assert.match(run.stdout, /^ok {6}.*good\.test\.js/m);
  assert.match(run.stdout, /files: 1 passed, 0 failed, 1 timed out/);
});

test('tests run in an empty home, without the host\'s tokens, and a process they leave behind is stopped and reported', { skip: CANNOT_RUN }, t => {
  const pidFile = path.join(scratch(t), 'pid');
  const realHome = os.homedir();
  const run = lane(t, {
    'sandbox.test.js': [
      "const fs = require('node:fs');",
      "const os = require('node:os');",
      "test('home and tmp are private and empty', () => {",
      `  assert.notEqual(process.env.HOME, ${JSON.stringify(realHome)});`,
      "  assert.equal(os.homedir(), process.env.HOME);",
      "  assert.deepEqual(fs.readdirSync(process.env.HOME), []);",
      "  assert.equal(os.tmpdir(), process.env.TMPDIR);",
      "  assert.equal(process.env.GH_TOKEN, undefined);",
      "  assert.equal(process.env.CRATE_TEST_FAST_PROBE, 'kept');",
      "});",
      `test('leaves a process behind', () => { ${STARTS_A_PROCESS} });`,
    ].join('\n'),
  }, [], { GH_TOKEN: 'not-a-real-token', CRATE_TEST_FAST_PROBE: 'kept', CRATE_TEST_FAST_PID_FILE: pidFile });
  assert.equal(run.status, 0, run.text);
  assert.match(run.stdout, /tests: 2 passed, 0 failed/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.match(run.stdout, new RegExp(`stopped 1 process\\(es\\) the tests left running:\\n {2}${pid} sleep 300\\n`));
  assert.ok(ended(pid), 'the process the test left behind is still running');
});

test('a single test the plan leaves out does not run, and the rest of its file does', { skip: CANNOT_RUN }, async t => {
  const directory = scratch(t);
  const file = path.join(directory, 'mixed.test.js');
  fs.writeFileSync(file, [
    "'use strict';",
    "const test = require('node:test');",
    `const assert = require(${JSON.stringify(path.join(__dirname, 'bounded-assert.js'))});`,
    "test('reads the plist (macOS only)', () => assert.equal(process.platform, 'darwin'));",
    "test('adds', () => assert.equal(1 + 1, 2));",
  ].join('\n'));
  const plan = skipTests => {
    const planPath = path.join(directory, 'plan.json');
    fs.writeFileSync(planPath, JSON.stringify({
      repoRoot: REPO_ROOT, files: [file], skipTests, nodeOptions: [], concurrency: 1, fileTimeoutSeconds: 60, keepLogs: false,
      logDirectory: path.join(directory, 'logs'), sandboxDirectory: path.join(directory, 'sandbox'), resultPath: path.join(directory, 'result.json'),
    }));
    return planPath;
  };
  const quiet = { out: { write() {} } };

  assert.equal(await fast.runInner(plan({}), quiet), fast.EXIT_FAILED);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'result.json'), 'utf8')).results[0].failed, ['reads the plist (macOS only)']);

  assert.equal(await fast.runInner(plan({ [file]: ['reads the plist (macOS only)'] }), quiet), 0);
  const { results } = JSON.parse(fs.readFileSync(path.join(directory, 'result.json'), 'utf8'));
  assert.equal(results[0].counts.pass, 1);
  assert.equal(results[0].counts.tests, 1);
  assert.equal(results[0].leftOut, 1);
});

test('--json records each file, the totals and what was not run', { skip: CANNOT_RUN }, t => {
  const directory = scratch(t);
  const report = path.join(directory, 'report.json');
  const run = lane(t, { 'good.test.js': "test('adds', () => assert.equal(1 + 1, 2));\ntest('later', { skip: 'not yet' }, () => {});" }, [`--json=${report}`]);
  assert.equal(run.status, 0, run.text);
  const parsed = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(parsed.mode, 'files');
  assert.equal(parsed.results.length, 1);
  assert.equal(parsed.results[0].status, 'pass');
  assert.deepEqual(parsed.results[0].counts, { tests: 2, pass: 1, fail: 0, cancelled: 0, skipped: 1, todo: 0 });
  assert.deepEqual(parsed.summary.files, { run: 1, passed: 1, failed: 0, timedOut: 0, empty: 0 });
  assert.deepEqual(parsed.summary.tests, { passed: 1, failed: 0, skipped: 1 });
  assert.deepEqual(parsed.notRun, { files: [], tests: {} });
  assert.deepEqual(parsed.limits, { memoryLimitMb: fast.DEFAULTS.memoryLimitMb, deadlineSeconds: fast.DEFAULTS.deadlineSeconds });
});
