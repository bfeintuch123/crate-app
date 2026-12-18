'use strict';

const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const assert = require('./bounded-assert');

const profiler = require('../scripts/profile-crate-cpu');

const PROFILE_SCRIPT = path.resolve(__dirname, '../scripts/profile-crate-cpu.js');
const SAMPLER_SCRIPT = path.resolve(__dirname, '../scripts/crate-cpu-sampler.py');

function makeProc({
  pid,
  ppid,
  execName,
  comm,
  bundleHint = 'crate-app',
  startAbstime = '1000',
  userTicks = 0,
  sysTicks = 0,
  childUserTicks = 0,
  childSysTicks = 0,
  pkgIdle = 0,
  interrupt = 0,
  childPkgIdle = 0,
  childInterrupt = 0,
  footprintBytes = 50 * 1024 * 1024,
  diskReadBytes = 0,
  diskWriteBytes = 0,
  usageErrno = 0,
}) {
  return {
    pid,
    ppid,
    uid: 501,
    status: 2,
    comm: comm || execName.slice(0, 15),
    execName,
    bundleHint,
    usageErrno,
    startAbstime: String(startAbstime),
    exiting: false,
    userTimeTicks: String(userTicks),
    systemTimeTicks: String(sysTicks),
    childUserTimeTicks: String(childUserTicks),
    childSystemTimeTicks: String(childSysTicks),
    pkgIdleWkups: pkgIdle,
    interruptWkups: interrupt,
    childPkgIdleWkups: childPkgIdle,
    childInterruptWkups: childInterrupt,
    physFootprintBytes: footprintBytes,
    residentBytes: footprintBytes,
    diskReadBytes,
    diskWriteBytes,
  };
}

test('machTicksToNs converts Apple Silicon (125/3) and Intel (1/1) counters with BigInt precision', () => {
  // Apple Silicon: 24,000,000 ticks * 125 / 3 = 1,000,000,000 ns (1 second)
  const armNs = profiler.machTicksToNs('24000000', { numer: 125, denom: 3 });
  assert.equal(armNs, 1000000000n);
  assert.equal(profiler.nsToMs(armNs), 1000);

  // Intel x86_64: 1/1 timebase (1 tick = 1 ns), test beyond Number.MAX_SAFE_INTEGER
  const largeTicks = '90071992547409930';
  const intelNs = profiler.machTicksToNs(largeTicks, { numer: 1, denom: 1 });
  assert.equal(intelNs, 90071992547409930n);

  // Invalid / negative / zero values clamp cleanly to 0n
  assert.equal(profiler.machTicksToNs('-5', { numer: 125, denom: 3 }), 0n);
  assert.equal(profiler.machTicksToNs('100', { numer: 125, denom: 0 }), 0n);
});

test('parsePsCpuTimeMs and parsePsOutput handle macOS ps formats and strip full user paths', () => {
  assert.equal(profiler.parsePsCpuTimeMs('0:12.34'), 12340);
  assert.equal(profiler.parsePsCpuTimeMs('14:05.90'), 845900);
  assert.equal(profiler.parsePsCpuTimeMs('03:45'), 225000);
  assert.equal(profiler.parsePsCpuTimeMs('01:02:03'), 3723000);
  assert.equal(profiler.parsePsCpuTimeMs('2-03:04:05.50'), ((2 * 24 + 3) * 3600 + 4 * 60 + 5.5) * 1000);
  assert.equal(profiler.parsePsCpuTimeMs('not-a-time'), null);

  const sampleStdout = [
    '  145     1  18.4  12:34.50  98304 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer',
    '    0     0   4.2 1-02:00:00.00      0 kernel_task',
    '  312     1   3.1   4:10.25  45000 /System/Library/Frameworks/CoreServices.framework/Frameworks/Metadata.framework/Versions/A/Support/mds_stores',
    '  901     1   1.2   0:05.00  20000 /Users/jenna/PrivateClient/Applications/Adobe Photoshop 2025/Adobe Photoshop 2025',
  ].join('\n');

  const rows = profiler.parsePsOutput(sampleStdout);
  assert.equal(rows.length, 4);
  assert.equal(rows[0].execName, 'WindowServer');
  assert.equal(rows[0].cpuTimeMs, 754500);
  assert.equal(rows[2].execName, 'mds_stores');
  assert.equal(rows[3].execName, 'Adobe Photoshop 2025');
  // Raw directory/username path must never survive parsing
  assert.equal(JSON.stringify(rows).includes('jenna'), false);
  assert.equal(JSON.stringify(rows).includes('PrivateClient'), false);
});

test('selectCrateProcessTree classifies Crate main, renderer, GPU, native helper, and child tools', () => {
  const processes = [
    makeProc({ pid: 100, ppid: 1, execName: 'Crate' }),
    makeProc({ pid: 101, ppid: 100, execName: 'Crate Helper (Renderer)' }),
    makeProc({ pid: 102, ppid: 100, execName: 'Crate Helper (GPU)' }),
    makeProc({ pid: 103, ppid: 100, execName: 'Crate Helper (Plugin)' }),
    makeProc({ pid: 104, ppid: 100, execName: 'crate-helper' }),
    makeProc({ pid: 105, ppid: 100, execName: 'osascript', bundleHint: 'system' }),
    makeProc({ pid: 106, ppid: 104, execName: 'lsof', bundleHint: 'system' }),
    makeProc({ pid: 999, ppid: 1, execName: 'Figma', bundleHint: 'other' }),
  ];

  const tree = profiler.selectCrateProcessTree(processes);
  assert.deepEqual(tree.rootPids, [100]);
  const roleByPid = new Map(tree.entries.map(e => [e.pid, e.role]));
  assert.equal(roleByPid.get(100), 'crate-main');
  assert.equal(roleByPid.get(101), 'crate-renderer');
  assert.equal(roleByPid.get(102), 'crate-gpu');
  assert.equal(roleByPid.get(103), 'crate-helper-other');
  assert.equal(roleByPid.get(104), 'crate-helper-native');
  assert.equal(roleByPid.get(105), 'crate-child-tool');
  assert.equal(roleByPid.get(106), 'crate-child-tool');
  assert.equal(roleByPid.has(999), false);
});

test('aggregateProfileWindow telescoping math handles persistent, mid-window spawned, reaped, and reused PIDs with zero double-counting', () => {
  // Use 1/1 timebase (1 tick = 1 ns => 1_000_000 ticks = 1 ms) for exact arithmetic.
  const tb = { numer: 1, denom: 1 };
  const MS = 1_000_000;

  // Scenario over 10s window (monotonicNs 0 -> 10s):
  // - pid 100 (Crate main): self 100ms -> 250ms (+150ms).
  //   Also reaps TWO children before t2:
  //   (a) pre-existing child pid 200 (alive at t0 with self=40ms, does +20ms more before exiting at 60ms -> adds 60ms to main.childUser)
  //   (b) short-lived osascript pid 301 spawned after t0 and reaped before t2 (total 35ms -> adds 35ms to main.childUser; never seen alive at t0 or t2, seen at t1 with 15ms)
  //   So main.childUser goes 500ms -> 595ms (+95ms total reaped).
  //   Exact net CPU of those two children DURING [t0, t2] is: 20ms (pid 200 in-window) + 35ms (pid 301 full) = 55ms!
  // - pid 101 (Renderer): self 200ms -> 300ms (+100ms).
  // - pid 302 (mdfind): spawned after t0 (at t1) and STILL alive at t2 with self=30ms (reuses pid 200's slot? No, let's actually reuse pid 200 with new startAbstime='9999' to test PID reuse!).
  // Total exact in-window Crate tree CPU = 150 (main) + 100 (renderer) + 20 (old pid 200) + 35 (short-lived pid 301) + 30 (new reused pid 200) = 335 ms!
  const sample0 = {
    capturedAtMs: 1700000000000,
    monotonicNs: '1000000000',
    timebase: tb,
    processes: [
      makeProc({ pid: 100, ppid: 1, execName: 'Crate', startAbstime: '100', userTicks: 100 * MS, childUserTicks: 500 * MS, pkgIdle: 10, childPkgIdle: 50 }),
      makeProc({ pid: 101, ppid: 100, execName: 'Crate Helper (Renderer)', startAbstime: '101', userTicks: 200 * MS, pkgIdle: 20 }),
      makeProc({ pid: 200, ppid: 100, execName: 'lsof', bundleHint: 'system', startAbstime: '200', userTicks: 40 * MS, pkgIdle: 5 }),
    ],
  };

  const sample1 = {
    capturedAtMs: 1700000005000,
    monotonicNs: '6000000000',
    timebase: tb,
    processes: [
      makeProc({ pid: 100, ppid: 1, execName: 'Crate', startAbstime: '100', userTicks: 170 * MS, childUserTicks: 560 * MS, pkgIdle: 15, childPkgIdle: 58 }),
      makeProc({ pid: 101, ppid: 100, execName: 'Crate Helper (Renderer)', startAbstime: '101', userTicks: 250 * MS, pkgIdle: 30 }),
      // Old pid 200 was reaped (added 60ms & 8 wkups to main); pid 301 osascript is observed alive mid-window
      makeProc({ pid: 301, ppid: 100, execName: 'osascript', bundleHint: 'system', startAbstime: '301', userTicks: 15 * MS, pkgIdle: 4 }),
    ],
  };

  const sample2 = {
    capturedAtMs: 1700000010000,
    monotonicNs: '11000000000',
    timebase: tb,
    processes: [
      makeProc({ pid: 100, ppid: 1, execName: 'Crate', startAbstime: '100', userTicks: 250 * MS, childUserTicks: 595 * MS, pkgIdle: 20, childPkgIdle: 65 }),
      makeProc({ pid: 101, ppid: 100, execName: 'Crate Helper (Renderer)', startAbstime: '101', userTicks: 300 * MS, pkgIdle: 40 }),
      // PID 200 is REUSED by a brand-new mdfind with startAbstime '9999'
      makeProc({ pid: 200, ppid: 100, execName: 'mdfind', bundleHint: 'system', startAbstime: '9999', userTicks: 30 * MS, pkgIdle: 6 }),
    ],
  };

  const ps0 = [
    { pid: 145, ppid: 1, pcpu: 10, cpuTimeMs: 10000, rssBytes: 100 * 1024 * 1024, execName: 'WindowServer' },
    { pid: 312, ppid: 1, pcpu: 2, cpuTimeMs: 5000, rssBytes: 50 * 1024 * 1024, execName: 'mds_stores' },
    { pid: 800, ppid: 1, pcpu: 1, cpuTimeMs: 200, rssBytes: 10 * 1024 * 1024, execName: 'mdworker_shared' },
    { pid: 901, ppid: 1, pcpu: 5, cpuTimeMs: 12000, rssBytes: 400 * 1024 * 1024, execName: 'Adobe Photoshop 2025' },
  ];
  const ps1 = [
    { pid: 145, ppid: 1, pcpu: 12, cpuTimeMs: 10600, rssBytes: 102 * 1024 * 1024, execName: 'WindowServer' },
    { pid: 312, ppid: 1, pcpu: 4, cpuTimeMs: 5250, rssBytes: 51 * 1024 * 1024, execName: 'mds_stores' },
    { pid: 800, ppid: 1, pcpu: 1, cpuTimeMs: 260, rssBytes: 10 * 1024 * 1024, execName: 'mdworker_shared' },
    { pid: 901, ppid: 1, pcpu: 5, cpuTimeMs: 12100, rssBytes: 400 * 1024 * 1024, execName: 'Adobe Photoshop 2025' },
  ];
  const ps2 = [
    { pid: 145, ppid: 1, pcpu: 11, cpuTimeMs: 11200, rssBytes: 104 * 1024 * 1024, execName: 'WindowServer' },
    { pid: 312, ppid: 1, pcpu: 3, cpuTimeMs: 5500, rssBytes: 52 * 1024 * 1024, execName: 'mds_stores' },
    // Simulate mdworker_shared PID 800 reset/reuse (new process with 40ms)
    { pid: 800, ppid: 1, pcpu: 1, cpuTimeMs: 40, rssBytes: 10 * 1024 * 1024, execName: 'mdworker_shared' },
    { pid: 901, ppid: 1, pcpu: 4, cpuTimeMs: 12200, rssBytes: 400 * 1024 * 1024, execName: 'Adobe Photoshop 2025' },
  ];

  const report = profiler.aggregateProfileWindow({
    samples: [sample0, sample1, sample2],
    psSamples: [ps0, ps1, ps2],
    metadata: { label: 'baseline-test', scenario: 'active-watch-visible', arch: 'arm64' },
  });

  assert.equal(report.window.elapsedMs, 10000);
  assert.equal(report.window.crateTreeDetected, true);
  assert.equal(report.crateTree.totalCpuMs, 335);
  assert.equal(report.crateTree.cpuMsPerSecond, 33.5);
  assert.equal(report.crateTree.cpuPercent, 3.35);

  // Wakeups telescoping: end=(20+65 + 40 + 6)=131, start=(10+50 + 20 + 5)=85 => delta=46
  assert.equal(report.crateTree.pkgIdleWakeups, 46);
  assert.equal(report.crateTree.pkgIdleWakeupsPerSec, 4.6);

  // Per-role sum equals authoritative totalCpuMs (no double-counting!)
  const roleSum = Object.values(report.crateTree.byRole).reduce((acc, r) => acc + r.cpuMs, 0);
  assert.equal(Math.round(roleSum * 1000) / 1000, report.crateTree.totalCpuMs);

  // Observed mid-window child spawns: osascript (pid 301) and new mdfind (reused pid 200:9999)
  assert.equal(report.crateTree.observedChildSpawnsTotal, 2);
  assert.deepEqual(report.crateTree.observedChildSpawnsByTool, { mdfind: 1, osascript: 1 });

  // System spillover deltas
  assert.equal(report.systemSpillover.WindowServer.cpuMs, 1200);
  assert.equal(report.systemSpillover.mds_stores.cpuMs, 500);
  // mdworker_shared: (260 - 200) + 40 = 100 ms across PID reuse
  assert.equal(report.systemSpillover.mdworker.cpuMs, 100);
  assert.equal(report.activeCreativeApps.photoshop.cpuMs, 200);
});

test('compareProfileReports normalizes different durations, evaluates 100x target, and CLI --compare writes clean Markdown', () => {
  const baseline = {
    schemaVersion: 1,
    metadata: { label: 'v2.4.x-baseline', arch: 'arm64' },
    crateTree: {
      cpuMsPerSecond: 250,
      cpuPercent: 25,
      pkgIdleWakeupsPerSec: 120,
      interruptWakeupsPerSec: 200,
      byRole: {
        'crate-main': { cpuMsPerSecond: 100, cpuPercent: 10, pkgIdleWakeupsPerSec: 50 },
        'crate-renderer': { cpuMsPerSecond: 100, cpuPercent: 10, pkgIdleWakeupsPerSec: 40 },
        'crate-helper-native': { cpuMsPerSecond: 50, cpuPercent: 5, pkgIdleWakeupsPerSec: 30 },
      },
    },
    systemSpillover: {
      WindowServer: { cpuMsPerSecond: 180, cpuPercent: 18 },
      mds_stores: { cpuMsPerSecond: 60, cpuPercent: 6 },
    },
  };

  const candidatePass = {
    schemaVersion: 1,
    metadata: { label: 'pr3-candidate', arch: 'arm64' },
    crateTree: {
      cpuMsPerSecond: 2.0,
      cpuPercent: 0.2,
      pkgIdleWakeupsPerSec: 1.0,
      interruptWakeupsPerSec: 2.0,
      byRole: {
        'crate-main': { cpuMsPerSecond: 0.8, cpuPercent: 0.08, pkgIdleWakeupsPerSec: 0.4 },
        'crate-renderer': { cpuMsPerSecond: 0.5, cpuPercent: 0.05, pkgIdleWakeupsPerSec: 0.3 },
        'crate-helper-native': { cpuMsPerSecond: 0.7, cpuPercent: 0.07, pkgIdleWakeupsPerSec: 0.3 },
      },
    },
    systemSpillover: {
      WindowServer: { cpuMsPerSecond: 20, cpuPercent: 2 },
      mds_stores: { cpuMsPerSecond: 1, cpuPercent: 0.1 },
    },
  };

  const comp = profiler.compareProfileReports(baseline, candidatePass, { targetReduction: 100 });
  assert.equal(comp.crateTree.cpuReductionFactor, 125);
  assert.equal(comp.crateTree.pkgIdleWakeupReductionFactor, 120);
  assert.equal(comp.crateTree.meetsCpuTarget, true);
  assert.equal(comp.systemSpillover.WindowServer.deltaCpuMsPerSec, -160);

  const belowTarget = profiler.compareProfileReports(baseline, {
    ...candidatePass,
    crateTree: { ...candidatePass.crateTree, cpuMsPerSecond: 10, cpuPercent: 1.0 },
  }, { targetReduction: 100 });
  assert.equal(belowTarget.crateTree.cpuReductionFactor, 25);
  assert.equal(belowTarget.crateTree.meetsCpuTarget, false);

  // End-to-end CLI --compare test in temp directory
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cpu-prof-'));
  try {
    const baseFile = path.join(tmpDir, 'base.json');
    const candFile = path.join(tmpDir, 'cand.json');
    const mdFile = path.join(tmpDir, 'report.md');
    const jsonFile = path.join(tmpDir, 'diff.json');
    fs.writeFileSync(baseFile, JSON.stringify(baseline));
    fs.writeFileSync(candFile, JSON.stringify(candidatePass));

    const res = spawnSync(
      process.execPath,
      [PROFILE_SCRIPT, '--compare', baseFile, candFile, '--target-reduction', '100', '--markdown-out', mdFile, '--json-out', jsonFile],
      { encoding: 'utf8' }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.includes('**PASS** (125× CPU reduction'), true);
    assert.equal(res.stdout.includes('WindowServer'), true);
    const savedDiff = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
    assert.equal(savedDiff.crateTree.meetsCpuTarget, true);
    assert.equal(fs.readFileSync(mdFile, 'utf8'), res.stdout);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('non-macOS live capture refuses cleanly and python sampler sanitizes paths and checks platform', () => {
  if (process.platform !== 'darwin') {
    const cli = spawnSync(process.execPath, [PROFILE_SCRIPT, '--duration-sec', '1'], { encoding: 'utf8' });
    assert.equal(cli.status, 1);
    assert.equal(cli.stderr.includes('requires macOS'), true);

    const py = spawnSync('python3', [SAMPLER_SCRIPT, '--once'], { encoding: 'utf8' });
    assert.equal(py.status, 2);
    const errPayload = JSON.parse(py.stderr.trim());
    assert.equal(errPayload.error, 'unsupported_platform');
  }

  // Verify Python sanitize_executable_hint directly strips private user paths
  const pyCheck = spawnSync('python3', [
    '-B',
    '-c',
    [
      'import importlib.util, json, sys',
      `spec = importlib.util.spec_from_file_location("sampler", ${JSON.stringify(SAMPLER_SCRIPT)})`,
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'cases = [',
      '  mod.sanitize_executable_hint("/Users/jenna/SecretClient/Crate.app/Contents/MacOS/Crate"),',
      '  mod.sanitize_executable_hint("/Users/jenna/Work/Crate.app/Contents/Frameworks/Crate Helper (Renderer).app/Contents/MacOS/Crate Helper (Renderer)"),',
      '  mod.sanitize_executable_hint("/usr/bin/osascript"),',
      '  mod.sanitize_executable_hint("/Users/jenna/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),',
      ']',
      'print(json.dumps(cases))',
    ].join('\n'),
  ], { encoding: 'utf8' });

  assert.equal(pyCheck.status, 0, pyCheck.stderr);
  const parsed = JSON.parse(pyCheck.stdout.trim());
  assert.deepEqual(parsed, [
    ['Crate', 'crate-app'],
    ['Crate Helper (Renderer)', 'crate-app'],
    ['osascript', 'system'],
    ['Electron', 'electron-app'],
  ]);
  assert.equal(pyCheck.stdout.includes('jenna'), false);
  assert.equal(pyCheck.stdout.includes('SecretClient'), false);
});
