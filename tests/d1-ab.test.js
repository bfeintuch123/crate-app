// DIAGNOSTIC PROBE ONLY (never merge).  PR #384 D1: matched 100 ms gate A/B.
//
// A = 9678ad20 (v2.4.x base), B = 9218442 (#384 draft head).  Each arm runs
// the two unchanged Staged First Import gate files from a private
// `git archive` copy of that arm, exactly as the suite step starts them
// (node --test, concurrency 2), filtered to `SP-02|UN-07`.  Within one job
// every pair runs its two arms back to back on this one runner; the order
// alternates A,B / B,A.  Nothing is retried; a gate miss, timeout or
// failure is printed and fails this test.  The 100 ms gate and every test
// timeout are the arms' own, unchanged.  Synthetic fixtures only.
'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const A_SHA = '9678ad20369bcc880df6b62dda8c0fec30637bd5';
const B_SHA = '921844260cd5e522f96950c97d0913bc3429774d';
// Blob ids at A and B (identical).  The gate constant lives in the first.
const PINNED_BLOBS = {
  'tests/figma-staged-first-import.test.js': '99c3eb04a874096d3a1c37ad2c66e004e9afa480',
  'tests/figma-staged-first-import-sqlite.test.js': '867c4b1a1271fdecda33be80e8abece31f3d6372',
  'tests/figma-sfi-harness.js': '718dc1c6ccb3f57469a65bbd5ed21166042f9e1a',
  'tests/bounded-assert.js': 'd404d7cba7f2bc1fbb2edd352543a396ba0317da',
  'package-lock.json': 'ebc5113da31a46f0ac6b7d321d9889cb452f2afb',
  'package.json': 'cfa4b8fcc785f260162a86b5707557e00d14749c',
};
const FILES = ['tests/figma-staged-first-import-sqlite.test.js', 'tests/figma-staged-first-import.test.js'];
const NAME_PATTERN = 'SP-02|UN-07';
const GATE_MS = 100;

// Pre-registered split (fixed before any result): ten pairs, two jobs of
// five, run one after the other on this lane.  Odd pairs A then B, even
// pairs B then A: five of each order overall.
const JOBS = { 1: [1, 2, 3, 4, 5], 2: [6, 7, 8, 9, 10] };
const ROOT = path.resolve(__dirname, '..');
function readJob() {
  try {
    const text = fs.readFileSync(path.join(__dirname, 'd1-ab-job.txt'), 'utf8');
    const match = /job=(\d+)/.exec(text);
    return match ? Number(match[1]) : null;
  } catch (_) {
    return null;
  }
}
const JOB = readJob();

// A pair starts only while both its arms are expected to finish inside the
// budget; a pair not started is NOT-RUN, never half run.
const BUDGET_MS = 52 * 60 * 1000;
const ARM_CAP_MS = 16 * 60 * 1000; // above the arms' own 900 s test timeout
const INITIAL_ARM_ESTIMATE_MS = 5 * 60 * 1000;
const WARMUP_MS = 15 * 1000;

function git(...args) {
  const result = spawnSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: String(result.stdout || '').trim(), err: String(result.stderr || '').trim() };
}

function loadavg() {
  return os.loadavg().map(value => value.toFixed(2)).join('/');
}

function makeTree(arm, pair) {
  const sha = arm === 'A' ? A_SHA : B_SHA;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `d1ab-tree-p${pair}${arm}-`));
  const archive = spawnSync('/bin/sh', ['-c', `git -C "${ROOT}" archive ${sha} | tar -x -C "${dir}"`], { encoding: 'utf8' });
  if (archive.status !== 0) throw new Error(`git archive ${sha} failed: ${archive.stderr}`);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  return dir;
}

// TAP from node --test: "ok N - name" / "not ok N - name", "# ..." lines
// from t.diagnostic, a YAML block with duration_ms and, on failure, error.
function parseTap(stdout) {
  const tests = [];
  let current = null;
  let inError = false;
  for (const raw of String(stdout).split('\n')) {
    const line = raw.replace(/\r$/, '');
    const head = /^\s*(not ok|ok) \d+ - (.*?)(\s+#\s+SKIP.*)?$/.exec(line);
    if (head && /\b(SP-02[abc]|UN-07[abcd]) \((sqlite|fallback)\)/.test(head[2])) {
      const id = /\b(SP-02[abc]|UN-07[abcd]) \((sqlite|fallback)\)/.exec(head[2]);
      current = { id: id[1], store: id[2], status: head[1] === 'ok' ? 'ok' : 'not ok', skipped: Boolean(head[3]),
        durationMs: null, diagnostics: [], error: null };
      tests.push(current);
      inError = false;
      continue;
    }
    if (head) {
      // Any other test (or a skipped, unmatched one): its YAML and
      // diagnostics are not ours.
      current = null;
      inError = false;
      continue;
    }
    const diag = /^\s*# (.*)$/.exec(line);
    if (diag) {
      // node prints a test's t.diagnostic lines after its YAML block, so they
      // belong to the last result line; gatedOf picks the test's own line.
      inError = false;
      if (current) current.diagnostics.push(diag[1]);
      continue;
    }
    if (!current) continue;
    const duration = /^\s*duration_ms: ([\d.]+)/.exec(line);
    if (duration) { if (current.durationMs === null) current.durationMs = Number(duration[1]); inError = false; continue; }
    const error = /^\s*error: (.*)$/.exec(line);
    if (error) {
      current.error = error[1].replace(/^\|-?$/, '').replace(/^'|'$/g, '');
      inError = !current.error;
      continue;
    }
    if (inError) {
      const text = line.trim();
      if (!text || /^[a-zA-Z_]+:/.test(text)) { inError = false; continue; }
      current.error = current.error ? `${current.error} ${text}` : text;
    }
  }
  return tests;
}

const numberAfter = (text, re) => {
  const match = re.exec(text);
  return match ? Number(match[1]) : null;
};

// The gated value a test judges against 100 ms, read from its own printed
// readings (printed before its assertions).  SP-02: the largest rowsMs over
// stage, stage-index, delta, release and discard.  UN-07: the largest of the
// discard rowsMs and the cleanup step ms (store read included).
function gatedOf(entry) {
  const own = entry.diagnostics.filter(text => /: (stage max|discard max)/.test(text) && text.includes(entry.store));
  if (own.length === 0) return { gatedMs: null, readings: entry.diagnostics.slice(-4) };
  const text = own[0];
  const values = [];
  if (entry.id.startsWith('SP-02')) {
    for (const re of [/stage max (\d+) ms/, /stage-index max (\d+) ms/, /delta max (\d+) ms/]) {
      const value = numberAfter(text, re);
      if (value !== null) values.push(value);
    }
    const release = /release ([^;]*);/.exec(text);
    if (release) for (const m of release[1].matchAll(/(\d+)\/(?:\d+|null) ms/g)) values.push(Number(m[1]));
    const discard = /discard (.*)$/.exec(text);
    if (discard) for (const m of discard[1].matchAll(/(\d+) ms \+ owners/g)) values.push(Number(m[1]));
  } else {
    for (const re of [/discard max (\d+) ms/, /cleanup chunks \d+, max (\d+) ms/]) {
      const value = numberAfter(text, re);
      if (value !== null) values.push(value);
    }
  }
  return { gatedMs: values.length ? Math.max(...values) : null, readings: own };
}

// The arm runs under /usr/bin/time (CPU and peak memory).  At the cap, the
// test runner under it gets SIGTERM (it stops its own file processes), then
// SIGKILL 15 s later if it is still there; the arm is KILLED-AT-CAP.
function runCapped(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let capped = false;
    let spawnError = null;
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    const signalRunner = (signal) => {
      const found = spawnSync('/usr/bin/pgrep', ['-P', String(child.pid)], { encoding: 'utf8' });
      for (const pid of String(found.stdout || '').split(/\s+/).filter(Boolean)) {
        try { process.kill(Number(pid), signal); } catch (_) {}
      }
    };
    let forceTimer = null;
    const capTimer = setTimeout(() => {
      capped = true;
      signalRunner('SIGTERM');
      forceTimer = setTimeout(() => { signalRunner('SIGKILL'); try { child.kill('SIGKILL'); } catch (_) {} }, 15000);
    }, ARM_CAP_MS);
    child.on('error', (error) => { spawnError = error; });
    child.on('close', (status, signal) => {
      clearTimeout(capTimer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({ status, signal, capped, error: spawnError, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

async function runArm(arm, pair, seq) {
  const record = { job: JOB, pair, seq, arm, sha: arm === 'A' ? A_SHA : B_SHA, status: null, exit: null, signal: null,
    wallMs: null, cpuUserS: null, cpuSysS: null, maxRssMB: null, loadBefore: loadavg(), loadAfter: null, tests: [] };
  let dir = null;
  let tmp = null;
  try {
    dir = makeTree(arm, pair);
    const gateLine = fs.readFileSync(path.join(dir, FILES[1]), 'utf8').split('\n').find(line => line.startsWith('const SP_ROW_WORK_LIMIT_MS'));
    record.gateLine = gateLine;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), `d1ab-run-p${pair}${arm}-`));
    const env = { ...process.env, TMPDIR: tmp };
    delete env.NODE_TEST_CONTEXT;
    delete env.CRATE_SFI_BACKEND;
    const timeFile = path.join(os.tmpdir(), `d1ab-time-p${pair}${arm}-${process.pid}.txt`);
    const startedAt = Date.now();
    const child = await runCapped('/usr/bin/time', ['-l', '-o', timeFile, process.execPath, '--test', '--test-concurrency=2',
      `--test-name-pattern=${NAME_PATTERN}`, ...FILES], { cwd: dir, env });
    record.wallMs = Date.now() - startedAt;
    record.loadAfter = loadavg();
    record.exit = child.status;
    record.signal = child.signal;
    try {
      const timing = fs.readFileSync(timeFile, 'utf8');
      record.cpuUserS = numberAfter(timing, /([\d.]+) user/);
      record.cpuSysS = numberAfter(timing, /([\d.]+) sys/);
      const rss = numberAfter(timing, /(\d+)\s+maximum resident set size/);
      record.maxRssMB = rss === null ? null : Math.round(rss / (1024 * 1024));
      fs.rmSync(timeFile, { force: true });
    } catch (_) { /* reported as null */ }
    const stdout = String(child.stdout || '');
    for (const line of stdout.split('\n')) console.log(`D1_TAP p${pair} ${arm} ${line}`);
    const stderr = String(child.stderr || '');
    if (stderr.trim()) for (const line of stderr.split('\n').slice(-80)) console.log(`D1_STDERR p${pair} ${arm} ${line}`);
    record.tests = parseTap(stdout).map(entry => ({ ...entry, ...gatedOf(entry) }));
    if (child.capped) record.status = 'KILLED-AT-CAP';
    else if (child.status === 0) record.status = 'OK';
    else record.status = 'FAIL';
  } catch (error) {
    record.status = 'ARM-ERROR';
    record.error = String(error && error.message || error).slice(0, 600);
  } finally {
    // Isolated state: the arm's temporary root and tree are removed before
    // the next arm starts.
    for (const target of [tmp, dir]) {
      if (target) try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
    }
  }
  return record;
}

function printArm(record) {
  const ran = record.tests.filter(entry => !entry.skipped);
  const misses = ran.filter(entry => entry.status !== 'ok' || entry.gatedMs === null || entry.gatedMs > GATE_MS);
  console.log(`D1_ARM job=${record.job} pair=${record.pair} seq=${record.seq} arm=${record.arm} sha=${record.sha} status=${record.status} ` +
    `exit=${record.exit} signal=${record.signal} wallMs=${record.wallMs} cpuUserS=${record.cpuUserS} cpuSysS=${record.cpuSysS} ` +
    `maxRssMB=${record.maxRssMB} load=${record.loadBefore}->${record.loadAfter} tests=${ran.length} notOk=${ran.filter(e => e.status !== 'ok').length} ` +
    `gateMisses=${misses.length} gate="${record.gateLine || ''}"${record.error ? ` error=${JSON.stringify(record.error)}` : ''}`);
  for (const entry of record.tests) {
    console.log(`D1_TEST job=${record.job} pair=${record.pair} arm=${record.arm} test=${entry.id} store=${entry.store} status=${entry.status}` +
      `${entry.skipped ? ' skipped=1' : ''} durationMs=${entry.durationMs === null ? '' : Math.round(entry.durationMs)} ` +
      `gatedMs=${entry.gatedMs === null ? 'missing' : entry.gatedMs} over=${entry.gatedMs !== null && entry.gatedMs > GATE_MS ? 1 : 0}` +
      `${entry.error ? ` error=${JSON.stringify(entry.error.slice(0, 300))}` : ''}`);
    for (const reading of entry.readings) console.log(`D1_READING pair=${record.pair} arm=${record.arm} ${entry.id} ${entry.store}: ${reading}`);
  }
  console.log(`D1_RECORD ${JSON.stringify({ ...record, tests: record.tests.map(({ diagnostics, ...rest }) => rest) })}`);
}

function worst(record) {
  const values = record.tests.filter(entry => !entry.skipped).map(entry => entry.gatedMs);
  if (values.length !== 14 || values.some(value => value === null)) return null;
  return Math.max(...values);
}

test('D1: #384 matched 100 ms gate A/B, SP-02|UN-07, concurrency 2 (probe only)', { timeout: 57 * 60 * 1000 }, async () => {
  const started = Date.now();
  const pairs = JOBS[JOB];
  assert.ok(pairs, `a job is selected in tests/d1-ab-job.txt: got ${JOB}`);
  // Source checks before any run.
  assert.ok(git('cat-file', '-e', `${A_SHA}^{commit}`).ok, 'arm A is in the clone');
  assert.ok(git('cat-file', '-e', `${B_SHA}^{commit}`).ok, 'arm B is in the clone');
  assert.ok(git('merge-base', '--is-ancestor', B_SHA, 'HEAD').ok, 'the probe branch is built on B');
  assert.ok(git('diff', '--quiet', B_SHA, 'HEAD', '--', '.', ':(exclude)tests').ok, 'the probe changes nothing outside tests/');
  assert.ok(git('merge-base', '--is-ancestor', A_SHA, B_SHA).ok, 'A is an ancestor of B');
  for (const [file, blob] of Object.entries(PINNED_BLOBS)) {
    assert.equal(git('rev-parse', `${A_SHA}:${file}`).out, blob, `A ${file} is the pinned blob`);
    assert.equal(git('rev-parse', `${B_SHA}:${file}`).out, blob, `B ${file} is the pinned blob`);
  }
  console.log(`D1_JOB job=${JOB} pairs=${pairs.join(',')} A=${A_SHA} B=${B_SHA} head=${git('rev-parse', 'HEAD').out} ` +
    `runner=${os.cpus().length}cpu/${Math.round(os.totalmem() / 1e9)}GB model=${JSON.stringify((os.cpus()[0] || {}).model || '')} ` +
    `node=${process.version} os=${os.release()} pattern=${NAME_PATTERN} files=${FILES.join(',')} load=${loadavg()}`);
  // Let the suite's other file (release-toolchain-integration, ~1.5 s) finish first.
  await new Promise(resolve => setTimeout(resolve, WARMUP_MS));

  const records = [];
  let armEstimate = INITIAL_ARM_ESTIMATE_MS;
  let seq = 0;
  for (const pair of pairs) {
    const order = pair % 2 === 1 ? ['A', 'B'] : ['B', 'A'];
    const elapsed = Date.now() - started;
    if (elapsed + 2 * armEstimate * 1.15 > BUDGET_MS) {
      for (const arm of order) {
        const record = { job: JOB, pair, seq: ++seq, arm, sha: arm === 'A' ? A_SHA : B_SHA, status: 'NOT-RUN', tests: [], error: `budget: elapsed ${elapsed} ms` };
        records.push(record);
        printArm(record);
      }
      continue;
    }
    for (const arm of order) {
      const record = await runArm(arm, pair, ++seq);
      records.push(record);
      printArm(record);
      if (Number.isFinite(record.wallMs)) armEstimate = Math.max(armEstimate === INITIAL_ARM_ESTIMATE_MS ? 0 : armEstimate, record.wallMs);
    }
  }

  // Paired differences (B - A), per test and store, and of each arm's worst.
  let invalid = 0;
  for (const pair of pairs) {
    const a = records.find(record => record.pair === pair && record.arm === 'A');
    const b = records.find(record => record.pair === pair && record.arm === 'B');
    const valid = a && b && a.tests.length === 14 && b.tests.length === 14 && !['NOT-RUN', 'ARM-ERROR'].includes(a.status) && !['NOT-RUN', 'ARM-ERROR'].includes(b.status);
    if (!valid) invalid += 1;
    const wa = a ? worst(a) : null;
    const wb = b ? worst(b) : null;
    console.log(`D1_PAIR job=${JOB} pair=${pair} order=${pair % 2 === 1 ? 'AB' : 'BA'} valid=${valid ? 1 : 0} worstA=${wa ?? 'missing'} worstB=${wb ?? 'missing'} ` +
      `diff=${wa !== null && wb !== null ? wb - wa : 'n/a'} statusA=${a ? a.status : ''} statusB=${b ? b.status : ''} ` +
      `wallA=${a ? a.wallMs : ''} wallB=${b ? b.wallMs : ''}`);
    if (!a || !b) continue;
    for (const entry of a.tests) {
      const other = b.tests.find(candidate => candidate.id === entry.id && candidate.store === entry.store);
      if (!other) continue;
      console.log(`D1_PAIRTEST pair=${pair} test=${entry.id} store=${entry.store} A=${entry.gatedMs ?? 'missing'}/${entry.status} ` +
        `B=${other.gatedMs ?? 'missing'}/${other.status} diff=${entry.gatedMs !== null && other.gatedMs !== null ? other.gatedMs - entry.gatedMs : 'n/a'}`);
    }
  }
  // A miss: an arm that ran and had a failing test, a missing reading, a
  // reading over 100 ms or a cap kill.  Arms that never ran are listed apart.
  const ran = record => !['NOT-RUN', 'ARM-ERROR'].includes(record.status);
  const missesBy = arm => records.filter(record => record.arm === arm && ran(record))
    .filter(record => record.status !== 'OK' || record.tests.some(entry => !entry.skipped && (entry.status !== 'ok' || entry.gatedMs === null || entry.gatedMs > GATE_MS)))
    .map(record => record.pair);
  const notRun = records.filter(record => !ran(record)).map(record => `p${record.pair}${record.arm}:${record.status}`);
  console.log(`D1_SUMMARY job=${JOB} pairs=${pairs.length} invalid=${invalid} armsWithMissA=${missesBy('A').join(',') || 'none'} ` +
    `armsWithMissB=${missesBy('B').join(',') || 'none'} notRun=${notRun.join(',') || 'none'} elapsedMs=${Date.now() - started}`);

  // Failures stay visible: any arm that did not run clean fails this test.
  const bad = records.filter(record => record.status !== 'OK').map(record => `p${record.pair}${record.arm}:${record.status}`);
  assert.deepEqual(bad, [], `every arm ran clean (no gate miss, failure, timeout or skipped run): ${bad.join(', ')}`);
});
