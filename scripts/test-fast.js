#!/usr/bin/env node
'use strict';
// Linux fast lane: runs node:test files on a Linux development host, inside a
// kernel-enforced memory and time limit, for quick feedback before a push.
//
//   node scripts/test-fast.js tests/figma-scope.test.js     chosen files
//   node scripts/test-fast.js --changed                      tests the diff against origin/v2.4.x selects
//   node scripts/test-fast.js --all                          every file that runs on Linux
//   node scripts/test-fast.js --setup                        install the locked dependencies first
//
// It is advisory. A green run here does not replace the hosted macOS run, which
// stays the required gate: some files and some single tests do not pass on Linux
// (scripts/test-fast-baseline.json lists them, each with its reason, and they
// are left out here), and the macOS guard in scripts/run-tests.js is untouched.
//
// The guard. The whole run is placed in its own systemd scope (a cgroup):
//   MemoryMax, MemorySwapMax=0   the kernel stops the run when all its
//                                processes together pass the limit   exit 137
//   RuntimeMaxSec                the run is stopped at the deadline  exit 124
// Both are hard limits, enforced by the kernel and by systemd from outside the
// test processes, so they hold while a test is stuck in a synchronous loop.
// When the limits cannot be set up, nothing runs                     exit 125
// One file that runs past --file-timeout-seconds is stopped and named; the
// other files carry on. Processes a test leaves behind are stopped with the
// scope, and the lane does not return until the kernel shows the scope empty;
// when that cannot be confirmed                                      exit 125
// A file in which no test ran (all skipped, or none matched) is not a pass: it
// is reported as EMPTY and the run fails, as it does when the baseline leaves
// out every file that was selected.
//
// Isolation. Tests get a fresh, empty HOME and TMPDIR, removed afterwards, and
// only a short list of environment variables (PATH, locale, CRATE_*), so the
// session's tokens are not in their environment and what they write under
// HOME does not land in the real home directory. It is not a sandbox: the
// tests still run as the same user.
//
//   --changed [--base=<ref>]        select from committed and uncommitted changes
//   --all                           every file the baseline does not leave out
//   --no-baseline                   leave nothing out
//   --check-baseline                run everything the baseline lists, with nothing left
//                                   out, and report the entries that no longer match
//   --memory-limit-mb=N             default 3072            (CRATE_TEST_FAST_MEMORY_LIMIT_MB)
//   --deadline-seconds=N            default 1800            (CRATE_TEST_FAST_DEADLINE_SECONDS)
//   --file-timeout-seconds=N        default 300
//   --concurrency=N                 files run at once, default 2
//   --json=<path>                   write the results as JSON
//   --keep-logs                     keep every file's log, not only the failed ones
// Any other option (for example --test-name-pattern=...) goes to `node --test`.
// A file named on the command line always runs, even when the baseline lists
// the whole file; single tests the baseline lists are still left out of it.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { temporaryDirectoryProblem } = require('./run-tests');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASELINE_PATH = path.join(__dirname, 'test-fast-baseline.json');
const BASELINE_NAME = 'scripts/test-fast-baseline.json';
const INSTALL_ARGS = ['ci', '--ignore-scripts', '--prefer-offline', '--registry=https://registry.npmjs.org/', '--no-audit', '--no-fund'];

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_DEADLINE = 124;
const EXIT_GUARD_FAILURE = 125;
const EXIT_MEMORY = 137;

const DEFAULTS = Object.freeze({
  memoryLimitMb: 3072,
  deadlineSeconds: 1800,
  fileTimeoutSeconds: 300,
  concurrency: 2,
  base: 'origin/v2.4.x',
});

// What the tests may see of this host's environment. Everything else is
// dropped: agent sessions carry tokens in theirs.
const PASSED_ENVIRONMENT = /^(PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TERM|USER|LOGNAME|SHELL|CI|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|CRATE_[A-Z0-9_]+)$/;

class UsageError extends Error {}

function positiveInteger(text, name) {
  if (!/^[1-9][0-9]*$/.test(String(text))) throw new UsageError(`${name} needs a whole number above zero, not "${text}".`);
  return Number(text);
}

function parseArguments(argv, env = {}) {
  const options = {
    mode: null,
    files: [],
    nodeOptions: [],
    base: DEFAULTS.base,
    useBaseline: true,
    keepLogs: false,
    jsonPath: null,
    memoryLimitMb: env.CRATE_TEST_FAST_MEMORY_LIMIT_MB
      ? positiveInteger(env.CRATE_TEST_FAST_MEMORY_LIMIT_MB, 'CRATE_TEST_FAST_MEMORY_LIMIT_MB') : DEFAULTS.memoryLimitMb,
    deadlineSeconds: env.CRATE_TEST_FAST_DEADLINE_SECONDS
      ? positiveInteger(env.CRATE_TEST_FAST_DEADLINE_SECONDS, 'CRATE_TEST_FAST_DEADLINE_SECONDS') : DEFAULTS.deadlineSeconds,
    fileTimeoutSeconds: DEFAULTS.fileTimeoutSeconds,
    concurrency: DEFAULTS.concurrency,
  };
  const setMode = mode => {
    if (options.mode && options.mode !== mode) throw new UsageError(`Choose one of --${options.mode}, --${mode}, or a list of files.`);
    options.mode = mode;
  };
  const numeric = {
    '--memory-limit-mb': 'memoryLimitMb',
    '--deadline-seconds': 'deadlineSeconds',
    '--file-timeout-seconds': 'fileTimeoutSeconds',
    '--concurrency': 'concurrency',
  };
  for (const argument of argv) {
    const [name, ...rest] = argument.split('=');
    const value = rest.join('=');
    if (argument === '--all') setMode('all');
    else if (argument === '--changed') setMode('changed');
    else if (argument === '--setup') setMode('setup');
    else if (argument === '--check-baseline') setMode('check-baseline');
    else if (argument === '--no-baseline') options.useBaseline = false;
    else if (argument === '--keep-logs') options.keepLogs = true;
    else if (name in numeric) {
      if (!rest.length) throw new UsageError(`${name} needs a value: ${name}=N.`);
      options[numeric[name]] = positiveInteger(value, name);
    } else if (name === '--base' || name === '--json') {
      if (!value) throw new UsageError(`${name} needs a value: ${name}=<value>.`);
      if (name === '--base') options.base = value; else options.jsonPath = value;
    } else if (argument.startsWith('--test-reporter')) {
      throw new UsageError('The fast lane reads the spec reporter\'s output; do not set a reporter.');
    } else if (argument.startsWith('-')) options.nodeOptions.push(argument);
    else options.files.push(argument);
  }
  if (options.files.length) {
    if (options.mode) throw new UsageError(`Give either files or --${options.mode}, not both.`);
    options.mode = 'files';
  }
  if (!options.mode) throw new UsageError('Nothing to run. Name test files, or use --changed or --all. See the top of scripts/test-fast.js.');
  return options;
}

const EMPTY_BASELINE = Object.freeze({ notOnLinux: new Map(), notOnLinuxTests: new Map() });

// scripts/test-fast-baseline.json: what the lane leaves out, and why.
//   notOnLinux       whole files                  { file: reason }
//   notOnLinuxTests  single tests, by exact name  { file: { test name: reason } }
function loadBaseline(baselinePath = BASELINE_PATH) {
  const raw = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  const name = path.basename(baselinePath);
  const isTestFile = file => /^tests\/[^/]+\.test\.c?js$/.test(file);
  const isReason = reason => typeof reason === 'string' && Boolean(reason.trim());
  const object = (value, what) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name}: ${what}.`);
    return Object.entries(value);
  };
  const notOnLinux = new Map(object(raw.notOnLinux, '"notOnLinux" must be an object of file: reason'));
  for (const [file, reason] of notOnLinux) {
    if (!isTestFile(file) || !isReason(reason)) throw new Error(`${name}: "notOnLinux" entry "${file}" needs a tests/*.test.js path and a reason.`);
  }
  const notOnLinuxTests = new Map();
  for (const [file, tests] of object(raw.notOnLinuxTests, '"notOnLinuxTests" must be an object of file: { test name: reason }')) {
    if (!isTestFile(file)) throw new Error(`${name}: "notOnLinuxTests" entry "${file}" needs a tests/*.test.js path.`);
    const entries = object(tests, `"notOnLinuxTests" entry "${file}" must be an object of test name: reason`);
    if (!entries.length) throw new Error(`${name}: "notOnLinuxTests" entry "${file}" lists no tests.`);
    for (const [testName, reason] of entries) {
      if (!testName.trim() || !isReason(reason)) throw new Error(`${name}: "notOnLinuxTests" entry "${file}" needs a test name and a reason for each test.`);
    }
    notOnLinuxTests.set(file, new Map(entries));
  }
  for (const file of notOnLinux.keys()) {
    if (notOnLinuxTests.has(file)) throw new Error(`${name}: ${file} is listed as both notOnLinux and notOnLinuxTests.`);
  }
  return { notOnLinux, notOnLinuxTests };
}

function listTestFiles(repoRoot = REPO_ROOT) {
  return fs.readdirSync(path.join(repoRoot, 'tests'))
    .filter(name => !name.startsWith('.') && /\.test\.c?js$/.test(name))
    .sort()
    .map(name => `tests/${name}`);
}

// Which files to run, and which single tests to leave out of them.
// `candidates` is what --all or --changed chose, or the files that were named;
// a named file is never left out as a whole.
function planRun({ mode, candidates, baseline }) {
  const plan = { run: [], notOnLinux: [], skipTests: {} };
  for (const file of candidates) {
    if (mode !== 'files' && baseline.notOnLinux.has(file)) plan.notOnLinux.push(file);
    else {
      plan.run.push(file);
      if (baseline.notOnLinuxTests.has(file)) plan.skipTests[file] = [...baseline.notOnLinuxTests.get(file).keys()];
    }
  }
  return plan;
}

// `node --test --test-skip-pattern` for one test, by its exact name.
function skipPattern(testName) {
  return `--test-skip-pattern=/^${testName.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$/`;
}

function git(repoRoot, args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.error?.message || '').trim()}`);
  return result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
}

// Committed, staged, unstaged and untracked changes: the lane is for work in
// progress, so what has not been committed yet counts.
function changedFiles(repoRoot, base) {
  return [...new Set([
    ...git(repoRoot, ['diff', '--name-only', `${base}...HEAD`]),
    ...git(repoRoot, ['diff', '--name-only', 'HEAD']),
    ...git(repoRoot, ['ls-files', '--others', '--exclude-standard']),
  ])].sort();
}

// The locked dependencies, installed and at the locked versions. A package the
// lockfile marks optional may be absent.
function checkDependencies(repoRoot = REPO_ROOT) {
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  } catch (error) {
    return `cannot read package-lock.json (${error.message})`;
  }
  const problems = [];
  for (const [location, entry] of Object.entries(lock.packages || {})) {
    if (!location || entry.link) continue;
    let installed;
    try {
      installed = JSON.parse(fs.readFileSync(path.join(repoRoot, location, 'package.json'), 'utf8')).version;
    } catch {
      if (!entry.optional) problems.push(`${location} is not installed`);
      continue;
    }
    if (installed !== entry.version) problems.push(`${location} is ${installed}, the lockfile says ${entry.version}`);
  }
  if (!problems.length) return null;
  return `${problems.length} locked package(s) are missing or differ (${problems.slice(0, 3).join('; ')}${problems.length > 3 ? '; ...' : ''})`;
}

// Linux, with a user systemd that may set memory limits on its own scopes.
function checkPlatform({ platform = process.platform, env = process.env, run = spawnSync } = {}) {
  if (platform !== 'linux') {
    return 'the fast lane works on Linux only. On macOS use the guarded runner: node scripts/run-tests.js <files>.';
  }
  if (!env.XDG_RUNTIME_DIR) return 'XDG_RUNTIME_DIR is not set, so the user systemd cannot be reached to set the limits.';
  // Proven before any test starts: a scope with a 64 MB limit reads its own
  // limit back. Anything else means the limit would not hold.
  const probe = run('systemd-run', [
    '--user', '--scope', '--quiet', '-p', 'MemoryMax=64M', '-p', 'MemorySwapMax=0',
    '--', '/bin/sh', '-c', 'cat "/sys/fs/cgroup$(cut -d: -f3- /proc/self/cgroup)/memory.max"',
  ], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    return `systemd-run cannot start a limited scope (${(probe.stderr || probe.error?.message || `exit ${probe.status}`).trim()}).`;
  }
  if (probe.stdout.trim() !== String(64 * 1024 * 1024)) {
    return 'a test scope did not get the memory limit it asked for, so the limit would not hold.';
  }
  return null;
}

function testEnvironment(hostEnv, root) {
  const env = {};
  for (const [name, value] of Object.entries(hostEnv)) {
    if (PASSED_ENVIRONMENT.test(name)) env[name] = value;
  }
  const home = path.join(root, 'home');
  env.HOME = home;
  env.TMPDIR = path.join(root, 'tmp');
  env.XDG_CONFIG_HOME = path.join(home, '.config');
  env.XDG_DATA_HOME = path.join(home, '.local', 'share');
  env.XDG_STATE_HOME = path.join(home, '.local', 'state');
  env.XDG_CACHE_HOME = path.join(home, '.cache');
  return env;
}

// The totals the spec reporter prints at the end of a file's run.
function readCounts(log) {
  const counts = {};
  for (const name of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    const match = new RegExp(`^ℹ ${name} (\\d+)$`, 'm').exec(log);
    counts[name] = match ? Number(match[1]) : 0;
  }
  return counts;
}

// A file's totals. When no test in a file runs (every one is left out, or the
// file defines none), node --test reports the file itself as one passing test,
// named by its path as given. That is not a test that ran, so it is not counted.
function testCounts(log, file) {
  const counts = readCounts(log);
  if (counts.tests === 1 && counts.pass === 1 && log.split('\n').some(line => line.startsWith(`✔ ${file} (`))) {
    counts.tests = 0;
    counts.pass = 0;
  }
  return counts;
}

// What to show for a failed file: the reporter's own list of failing tests
// when it got that far, and the end of the log when it did not.
function failureExcerpt(log, maxLines = 60) {
  const lines = log.replace(/\s+$/, '').split('\n');
  const start = lines.findIndex(line => /^✖ failing tests:/.test(line));
  const chosen = start >= 0 ? lines.slice(start + 1) : lines.slice(-maxLines);
  const trimmed = chosen.filter((line, index) => line.trim() || (index > 0 && chosen[index - 1].trim()));
  return trimmed.length > maxLines
    ? [...trimmed.slice(0, maxLines), `... ${trimmed.length - maxLines} more lines in the log`]
    : trimmed;
}

// The tests the reporter lists as failing, by name.
function failingTests(log) {
  const start = log.indexOf('\n✖ failing tests:');
  if (start < 0) return [];
  const names = [];
  for (const block of log.slice(start).split(/\n(?=test at )/).slice(1)) {
    const match = /^test at [^\n]*\n✖ ([\s\S]*?) \(\d+(?:\.\d+)?ms\)(?:\n|$)/.exec(block);
    if (match) names.push(match[1]);
  }
  return names;
}

// Where the baseline and a run with nothing left out disagree.
function compareBaseline(baseline, results) {
  const differences = [];
  for (const result of results) {
    const { file } = result;
    if (result.status === 'empty') {
      if (!baseline.notOnLinux.has(file)) differences.push(`${file}: ran no tests, so its tests cannot be compared`);
    } else if (result.status === 'timeout' || result.status === 'error' || (result.status === 'fail' && !result.failed.length)) {
      if (!baseline.notOnLinux.has(file)) differences.push(`${file}: did not finish (${result.status}), so its tests cannot be compared`);
    } else if (baseline.notOnLinux.has(file)) {
      if (result.status === 'pass') differences.push(`${file}: listed in notOnLinux, but every test passed; remove the entry`);
    } else {
      const listed = baseline.notOnLinuxTests.get(file) || new Map();
      const failed = new Set(result.failed);
      for (const name of listed.keys()) {
        if (!failed.has(name)) differences.push(`${file}: "${name}" is listed but did not fail (it passes now, or was renamed or removed)`);
      }
      for (const name of failed) {
        if (!listed.has(name)) differences.push(`${file}: "${name}" fails but is not listed`);
      }
    }
  }
  return differences;
}

function runFile({ file, repoRoot, env, nodeOptions, logPath, timeoutSeconds }) {
  return new Promise(resolve => {
    const started = Date.now();
    const log = fs.openSync(logPath, 'w');
    // Its own process group, so a file that hangs can be stopped with
    // everything it started.
    const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...nodeOptions, file], {
      cwd: repoRoot, env, stdio: ['ignore', log, log], detached: true,
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutSeconds * 1000);
    const finish = (code, signal, error) => {
      clearTimeout(timer);
      fs.closeSync(log);
      const text = fs.readFileSync(logPath, 'utf8');
      const counts = testCounts(text, file);
      // A clean exit in which no test ran is not a pass.
      const ran = counts.pass + counts.fail + counts.cancelled;
      const status = error ? 'error' : timedOut ? 'timeout' : code !== 0 ? 'fail' : ran ? 'pass' : 'empty';
      resolve({
        file, status, seconds: (Date.now() - started) / 1000, exitCode: code, signal: signal || null,
        counts, failed: failingTests(text), logPath,
        excerpt: status === 'pass' || status === 'empty' ? [] : error ? [error.message] : failureExcerpt(text),
      });
    };
    child.on('error', error => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

function ownCgroup() {
  try {
    return path.join('/sys/fs/cgroup', fs.readFileSync('/proc/self/cgroup', 'utf8').trim().replace(/^0::/, ''));
  } catch {
    return null;
  }
}

function peakMemoryMb() {
  try {
    return Math.round(Number(fs.readFileSync(path.join(ownCgroup(), 'memory.peak'), 'utf8')) / (1024 * 1024));
  } catch {
    return null;
  }
}

const label = { pass: 'ok     ', fail: 'FAIL   ', timeout: 'TIMEOUT', error: 'ERROR  ', empty: 'EMPTY  ' };

// One line for a file. `leftOut` is how many of its tests the baseline left out.
function describeResult(result, fileTimeoutSeconds) {
  const { counts, seconds, status, file, leftOut = 0 } = result;
  let detail;
  if (status === 'timeout') detail = `stopped after ${fileTimeoutSeconds}s (--file-timeout-seconds)`;
  else if (status === 'error') detail = 'could not be started';
  else if (status === 'fail' && !counts.tests) detail = `ended with ${result.signal || `exit ${result.exitCode}`} before reporting`;
  else if (status === 'fail') detail = `${counts.fail + counts.cancelled} of ${counts.tests} failed`;
  else if (status === 'empty') detail = `no test ran${counts.tests ? `: all ${counts.tests} were skipped` : ''}`;
  else detail = `${counts.tests} tests${counts.skipped ? `, ${counts.skipped} skipped` : ''}`;
  if (leftOut) detail += `, ${leftOut} left out by the baseline`;
  return `${label[status]} ${file}  ${detail}  ${seconds.toFixed(1)}s`;
}

// What the baseline left out of a run, by name.
function leftOutLines(plan) {
  const lines = plan.notOnLinux.map(file => `${file} (whole file)`);
  for (const [file, names] of Object.entries(plan.skipTests)) {
    for (const name of names) lines.push(`${file}: ${JSON.stringify(name)}`);
  }
  return lines;
}

// Runs inside the scope: the files, a few at a time, each in its own process.
async function runInner(planPath, { out = process.stdout } = {}) {
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const say = line => out.write(`${line}\n`);
  const root = plan.sandboxDirectory;
  const logs = plan.logDirectory;
  const env = testEnvironment(process.env, root);
  for (const directory of [env.HOME, env.TMPDIR, logs]) fs.mkdirSync(directory, { recursive: true });

  const started = Date.now();
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < plan.files.length) {
      const file = plan.files[next];
      next += 1;
      const result = await runFile({
        file, repoRoot: plan.repoRoot, env,
        nodeOptions: [...plan.nodeOptions, ...(plan.skipTests[file] || []).map(skipPattern)],
        logPath: path.join(logs, `${file.replace(/[\\/]/g, '__')}.log`), timeoutSeconds: plan.fileTimeoutSeconds,
      });
      result.leftOut = (plan.skipTests[file] || []).length;
      results.push(result);
      say(describeResult(result, plan.fileTimeoutSeconds));
    }
  };
  await Promise.all(Array.from({ length: Math.min(plan.concurrency, plan.files.length) }, worker));
  results.sort((a, b) => a.file.localeCompare(b.file));

  const failed = results.filter(result => result.status !== 'pass');
  if (failed.length && !plan.quiet) {
    say('');
    say('-- failures --');
    for (const result of failed) {
      say(result.file);
      if (result.status === 'empty') say('  no test ran, so this file is not a pass');
      for (const line of result.excerpt) say(`  ${line}`);
      say(`  full log: ${result.logPath}`);
    }
  }
  if (!plan.keepLogs) {
    for (const result of results) if (result.status === 'pass') fs.rmSync(result.logPath, { force: true });
  }
  const total = name => results.reduce((sum, result) => sum + result.counts[name], 0);
  const summary = {
    files: {
      run: results.length,
      passed: results.length - failed.length,
      failed: failed.filter(result => result.status === 'fail' || result.status === 'error').length,
      timedOut: failed.filter(result => result.status === 'timeout').length,
      empty: failed.filter(result => result.status === 'empty').length,
    },
    tests: { passed: total('pass'), failed: total('fail') + total('cancelled'), skipped: total('skipped') + total('todo') },
    wallSeconds: Number(((Date.now() - started) / 1000).toFixed(1)),
    peakMemoryMb: peakMemoryMb(),
  };
  fs.writeFileSync(plan.resultPath, JSON.stringify({
    summary,
    results: results.map(({ excerpt, ...rest }) => rest),
  }, null, 2));
  return failed.length ? EXIT_FAILED : 0;
}

function unitState(unit) {
  const shown = spawnSync('systemctl', ['--user', 'show', unit, '-p', 'Result', '-p', 'ActiveState', '-p', 'ControlGroup'], { encoding: 'utf8' });
  const state = {};
  for (const line of (shown.stdout || '').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) state[line.slice(0, at)] = line.slice(at + 1);
  }
  return state;
}

const CLEANUP_WAIT_MS = 10000;

function sleepMs(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

// The process ids in the run's scope: [] when the kernel shows its cgroup
// empty or gone, or systemd reports the scope ended; null when neither can say.
function scopeProcesses(unit, { show = unitState, read = fs.readFileSync } = {}) {
  const state = show(unit);
  if (state.ControlGroup) {
    try {
      return read(path.join('/sys/fs/cgroup', state.ControlGroup, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean);
    } catch (error) {
      return error.code === 'ENOENT' ? [] : null;
    }
  }
  return state.ActiveState === 'inactive' || state.ActiveState === 'failed' ? [] : null;
}

function describeProcess(pid) {
  try {
    return `${pid} ${fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim().slice(0, 120)}`;
  } catch {
    return String(pid);
  }
}

// Stops whatever is still in the run's scope, then waits until it is seen
// empty. What systemctl answers is not trusted; the scope is looked at again.
//   left       what was there to stop, described
//   remaining  [] once the scope is confirmed empty; otherwise what was still
//              there when the wait ran out (null: it could not be read)
function endScope(unit, { processes = scopeProcesses, run = spawnSync, pause = sleepMs, waitMs = CLEANUP_WAIT_MS } = {}) {
  let remaining = processes(unit);
  const left = (remaining || []).map(describeProcess);
  if (!remaining || remaining.length) {
    run('systemctl', ['--user', 'kill', '--signal=SIGKILL', unit]);
    run('systemctl', ['--user', 'stop', unit]);
    for (let waited = 0; ; waited += 100) {
      remaining = processes(unit);
      if ((remaining && !remaining.length) || waited >= waitMs) break;
      pause(100);
    }
  }
  run('systemctl', ['--user', 'reset-failed', unit]);
  return { left, remaining };
}

// Why the cleanup counts as not confirmed, or null when it is.
function cleanupProblem(unit, remaining) {
  if (remaining && !remaining.length) return null;
  const seen = remaining ? `still running: ${remaining.map(describeProcess).join('; ')}` : 'its state cannot be read';
  return `could not confirm that everything the run started has ended (${unit}: ${seen}). Check: systemctl --user status ${unit}`;
}

async function main(argv = process.argv.slice(2), { env = process.env, repoRoot = REPO_ROOT } = {}) {
  const say = message => process.stderr.write(`test-fast: ${message}\n`);
  if (argv[0] === '--inner') return runInner(argv[1]);

  let options;
  try {
    options = parseArguments(argv, env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    say(error.message);
    return EXIT_USAGE;
  }

  const platformProblem = checkPlatform({ env });
  if (platformProblem) {
    say(`${platformProblem} Refusing to run the tests without the limits.`);
    return EXIT_GUARD_FAILURE;
  }

  if (options.mode === 'setup') {
    say(`installing the locked dependencies: npm ${INSTALL_ARGS.join(' ')}`);
    const install = spawnSync('npm', INSTALL_ARGS, { cwd: repoRoot, stdio: 'inherit' });
    return install.status === 0 ? 0 : EXIT_GUARD_FAILURE;
  }
  const dependencyProblem = checkDependencies(repoRoot);
  if (dependencyProblem) {
    say(`${dependencyProblem}. Run: node scripts/test-fast.js --setup`);
    return EXIT_GUARD_FAILURE;
  }

  // The tests' own temporary directory is made inside this one.
  const directoryProblem = temporaryDirectoryProblem();
  if (directoryProblem) {
    say(directoryProblem);
    return EXIT_USAGE;
  }

  const checking = options.mode === 'check-baseline';
  let baseline;
  let candidates;
  let selection = null;
  try {
    baseline = options.useBaseline || checking ? loadBaseline() : EMPTY_BASELINE;
    const all = listTestFiles(repoRoot);
    if (options.mode === 'files') {
      candidates = options.files.map(file => path.relative(repoRoot, path.resolve(file)).split(path.sep).join('/'));
      const unknown = candidates.filter(file => !fs.existsSync(path.join(repoRoot, file)));
      if (unknown.length) {
        say(`no such test file: ${unknown.join(', ')}`);
        return EXIT_USAGE;
      }
    } else if (options.mode === 'all') {
      candidates = all;
    } else if (checking) {
      candidates = [...baseline.notOnLinux.keys(), ...baseline.notOnLinuxTests.keys()].filter(file => all.includes(file)).sort();
    } else {
      const { selectTests } = require('./ci-select-tests');
      const changed = changedFiles(repoRoot, options.base);
      selection = selectTests({ repoRoot, changedFiles: changed });
      // A test file that is new and not committed yet is not in git's list,
      // which the selection reads; it is still the first thing to run.
      candidates = [...new Set([...selection.selectedFiles, ...changed.filter(file => all.includes(file))])].sort();
      say(`${changed.length} changed file(s) against ${options.base}: ${selection.mode === 'full' ? `the whole suite (${selection.reason})` : `${candidates.length} test file(s) reach them`}`);
    }
  } catch (error) {
    say(error.message);
    return EXIT_GUARD_FAILURE;
  }

  // The check compares the list with what really fails, so it leaves nothing out.
  const plan = checking
    ? planRun({ mode: 'files', candidates, baseline: EMPTY_BASELINE })
    : planRun({ mode: options.mode, candidates, baseline });
  const named = options.mode === 'files' ? plan.run.filter(file => baseline.notOnLinux.has(file)) : [];
  if (checking) say('checking the baseline: failures are expected here; what counts is whether they match the list.');
  for (const file of named) say(`note: ${file} is not expected to pass on Linux (${baseline.notOnLinux.get(file)}); a failure here may not be yours.`);
  const skippedTests = Object.values(plan.skipTests).reduce((sum, names) => sum + names.length, 0);
  if (!plan.run.length) {
    if (!plan.notOnLinux.length) {
      say('no test file is selected, so nothing ran.');
      return 0;
    }
    // Tests were selected and none of them ran: that is not a pass.
    say(`nothing ran: the baseline leaves out every selected file (reasons in ${BASELINE_NAME}):`);
    for (const line of leftOutLines(plan)) say(`  ${line}`);
    return EXIT_FAILED;
  }

  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const unit = `crate-test-fast-${stamp}.scope`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-test-fast-run-'));
  const planPath = path.join(work, 'plan.json');
  const resultPath = path.join(work, 'result.json');
  fs.writeFileSync(planPath, JSON.stringify({
    repoRoot, files: plan.run, skipTests: plan.skipTests, nodeOptions: options.nodeOptions, concurrency: options.concurrency,
    fileTimeoutSeconds: options.fileTimeoutSeconds, keepLogs: options.keepLogs, quiet: checking,
    logDirectory: path.join(work, 'logs'), sandboxDirectory: path.join(work, 'sandbox'), resultPath,
  }));
  say(`${plan.run.length} file(s), ${options.concurrency} at a time; limits ${options.memoryLimitMb} MB and ${options.deadlineSeconds}s`);

  const started = Date.now();
  const child = spawn('systemd-run', [
    '--user', '--scope', '--quiet', `--unit=${unit}`, '--description=Crate fast test lane',
    '-p', `MemoryMax=${options.memoryLimitMb}M`, '-p', 'MemorySwapMax=0', '-p', 'OOMPolicy=kill',
    '-p', `RuntimeMaxSec=${options.deadlineSeconds}`, '-p', 'TimeoutStopSec=5',
    '--', process.execPath, __filename, '--inner', planPath,
  ], { stdio: 'inherit' });
  const stopOnSignal = signal => {
    // The child first, so that it cannot go on to start a scope after the look below.
    child.kill('SIGKILL');
    const problem = cleanupProblem(unit, endScope(unit).remaining);
    if (problem) {
      say(`STOPPED on ${signal}, but ${problem}`);
      process.exit(EXIT_GUARD_FAILURE);
    }
    fs.rmSync(work, { recursive: true, force: true });
    process.exit(128 + os.constants.signals[signal]);
  };
  process.on('SIGINT', () => stopOnSignal('SIGINT'));
  process.on('SIGTERM', () => stopOnSignal('SIGTERM'));
  const exit = await new Promise(resolve => {
    child.on('error', error => resolve({ error }));
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  if (exit.error) {
    say(`systemd-run could not be started (${exit.error.message}).`);
    return EXIT_GUARD_FAILURE;
  }

  // The result is read first: clearing the scope afterwards forgets it.
  const state = unitState(unit);
  const { left, remaining } = endScope(unit);
  const cleanup = cleanupProblem(unit, remaining);
  if (cleanup) {
    // Whatever the tests reported, the run is not over, so it is not a result.
    say(`STOPPED: ${cleanup}. Logs: ${path.join(work, 'logs')}`);
    return EXIT_GUARD_FAILURE;
  }
  fs.rmSync(path.join(work, 'sandbox'), { recursive: true, force: true });
  const wall = ((Date.now() - started) / 1000).toFixed(1);
  if (state.Result === 'oom-kill') {
    say(`STOPPED: the run passed the ${options.memoryLimitMb} MB memory limit after ${wall}s. Logs: ${path.join(work, 'logs')}`);
    return EXIT_MEMORY;
  }
  if (state.Result === 'timeout') {
    say(`STOPPED: the run passed the ${options.deadlineSeconds}s deadline. Logs: ${path.join(work, 'logs')}`);
    return EXIT_DEADLINE;
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  } catch {
    say(`the run ended (${exit.signal || `exit ${exit.code}`}) without writing its results. Logs: ${path.join(work, 'logs')}`);
    return EXIT_GUARD_FAILURE;
  }

  const { summary } = report;
  const out = line => process.stdout.write(`${line}\n`);
  out('');
  out('-- summary --');
  out(`files: ${summary.files.passed} passed, ${summary.files.failed} failed, ${summary.files.timedOut} timed out${summary.files.empty ? `, ${summary.files.empty} ran no tests` : ''}`);
  out(`tests: ${summary.tests.passed} passed, ${summary.tests.failed} failed, ${summary.tests.skipped} skipped`);
  out(`time: ${summary.wallSeconds}s${summary.peakMemoryMb === null ? '' : `; peak memory ${summary.peakMemoryMb} MB of ${options.memoryLimitMb} MB`}`);
  if (plan.notOnLinux.length || skippedTests) {
    out(`not run here: ${plan.notOnLinux.length} file(s) and ${skippedTests} single test(s) the baseline leaves out (reasons in ${BASELINE_NAME}):`);
    for (const line of leftOutLines(plan)) out(`  ${line}`);
  }
  if (left.length) {
    out(`stopped ${left.length} process(es) the tests left running:`);
    for (const line of left.slice(0, 10)) out(`  ${line}`);
  }
  out('Advisory only: the hosted macOS run remains the required gate.');
  if (options.jsonPath) {
    fs.writeFileSync(options.jsonPath, JSON.stringify({
      ...report, mode: options.mode, selection: selection && { mode: selection.mode, reason: selection.reason },
      notRun: { files: plan.notOnLinux, tests: plan.skipTests }, leftRunning: left,
      limits: { memoryLimitMb: options.memoryLimitMb, deadlineSeconds: options.deadlineSeconds },
    }, null, 2));
  }
  if (checking) {
    const differences = compareBaseline(baseline, report.results);
    out('');
    out('-- baseline check --');
    for (const line of differences) out(line);
    out(differences.length
      ? `${differences.length} entr${differences.length === 1 ? 'y does' : 'ies do'} not match this host. Logs: ${path.join(work, 'logs')}`
      : `scripts/test-fast-baseline.json matches this host: ${baseline.notOnLinux.size} file(s) and ${[...baseline.notOnLinuxTests.values()].reduce((sum, tests) => sum + tests.size, 0)} single test(s) still fail here.`);
    if (!differences.length) fs.rmSync(work, { recursive: true, force: true });
    return differences.length ? EXIT_FAILED : 0;
  }
  if (!summary.files.failed && !summary.files.timedOut && !summary.files.empty && !options.keepLogs) fs.rmSync(work, { recursive: true, force: true });
  return exit.code === 0 ? 0 : EXIT_FAILED;
}

if (require.main === module) {
  main().then(code => { process.exitCode = code; }, error => {
    process.stderr.write(`test-fast: ${error.stack || error.message}\n`);
    process.exitCode = EXIT_GUARD_FAILURE;
  });
}

module.exports = {
  DEFAULTS,
  EXIT_DEADLINE,
  EXIT_FAILED,
  EXIT_GUARD_FAILURE,
  EXIT_MEMORY,
  EXIT_USAGE,
  PASSED_ENVIRONMENT,
  UsageError,
  changedFiles,
  checkDependencies,
  checkPlatform,
  cleanupProblem,
  compareBaseline,
  describeResult,
  endScope,
  failureExcerpt,
  failingTests,
  leftOutLines,
  listTestFiles,
  loadBaseline,
  main,
  parseArguments,
  planRun,
  readCounts,
  runInner,
  scopeProcesses,
  skipPattern,
  testCounts,
  testEnvironment,
};
