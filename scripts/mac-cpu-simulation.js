#!/usr/bin/env node
'use strict';

// Run from a Crate checkout with both commits locally available. This is a
// synthetic workload comparison, never a benchmark of another physical Mac.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createFixture, openWatcher, verifyPower } = require('./mac-cpu/watch');
const { findElectron, runRenderer } = require('./mac-cpu/renderer');
const { runSwift } = require('./mac-cpu/swift');
const { findBrowser } = require('../tests/asset-controls-cdp-helper');

const revisions = {
  before: '10e04de3357da64d6b6364b565b27cb919d7bc9e',
  after: '3143797e9d5d4911faeb07ada793ddb522c5b893',
};
// The reviewed #497 head and the merge have exactly this tree. A Mac that
// already tested the head can read the identical blobs without a fetch.
const afterTree = 'af972a410aeea7448841dcabea3f1b0e01c0fd75';

// Geekbench 7 single-core Mac chart, 2026-12-19. These are scheduling
// weights, not predictions of Crate times. See docs/mac-cpu-simulation.md.
const scores = {
  m4: 3208, 'm4-pro': 3344, 'm4-max': 3355,
  m3: 2772, 'm3-pro': 2804, 'm3-max': 2816,
  m2: 2350, 'm2-pro': 2421, 'm2-max': 2489,
  m1: 2165, 'm1-pro': 2204, 'm1-max': 2214,
  'intel-i9': 1377, 'intel-i7': 1186, 'intel-i5': 1132,
};
const reference = { 'Apple M5': 3651, 'Apple M5 Pro': 3680, 'Apple M5 Max': 3694 };
const defaultProfiles = ['m4', 'm3', 'm2', 'm1-max', 'm1', 'intel-i9', 'intel-i5'];
const lanes = ['watcher', 'renderer', 'swift'];
let interrupted = false;
async function checkForInterrupt() {
  // A watcher trace can otherwise run entirely in the microtask queue.
  await new Promise(resolve => setImmediate(resolve));
  if (interrupted) throw new Error('Interrupted');
}
const help = `Run from the Crate repository root with Node 22.19+ and local Git history.
  node scripts/mac-cpu-simulation.js [--profiles=all|m1,intel-i5] [--files=2000] [--runs=5]
    [--only=watcher,renderer,swift] [--json] [--watcher-sha256=HEX [--compare-changes]]
The host control always runs. Available profiles include host and ${Object.keys(scores).join(', ')}.
Default profiles include host and ${defaultProfiles.join(', ')}.
Choose 128–10000 files and 3, 5, 7 or 9 paired runs. No installation or Crate launch.
Renderer uses Chrome or the Mac checkout's Electron. Swift needs macOS and Swift tools.
With --watcher-sha256, use the verified main.js beside scripts/ for the candidate watcher.
Add --compare-changes for repeated new-file pairs against the last optimized watcher.
The profiles add CPU delays. No Intel or M-series hardware is emulated.`;

function parseOptions(args) {
  const options = { files: 2000, runs: 5, profiles: defaultProfiles, only: null, json: false };
  const seen = new Set();
  for (const arg of args) {
    const [key, value, ...extra] = arg.split('=');
    if (seen.has(key) || extra.length) throw new Error('Duplicate or malformed argument');
    seen.add(key);
    if (arg === '--json') options.json = true;
    else if (arg === '--compare-changes') options.compareChanges = true;
    else if (key === '--watcher-sha256' && /^[0-9a-f]{64}$/.test(value)) options.watcherSha256 = value;
    else if (key === '--runs' && /^[3579]$/.test(value)) options.runs = Number(value);
    else if (key === '--files' && /^[1-9]\d*$/.test(value) && Number(value) >= 128 && Number(value) <= 10000) {
      options.files = Number(value);
    } else if (key === '--profiles' || key === '--only') {
      const choices = key === '--profiles' ? ['host', ...Object.keys(scores)] : lanes;
      const list = value === 'all' ? choices : (value || '').split(',');
      if (new Set(list).size !== list.length || !list.every(v => choices.includes(v))) {
        throw new Error('Unknown or repeated selection in ' + key);
      }
      options[key.slice(2)] = list;
    } else throw new Error('Invalid argument. Run with --help for usage.');
  }
  if (options.compareChanges) {
    if (!options.watcherSha256 || options.only?.some(lane => lane !== 'watcher')) {
      throw new Error('Use --compare-changes with --watcher-sha256 and only the watcher');
    }
    options.only = ['watcher'];
  }
  if (options.watcherSha256 && options.only && !options.only.includes('watcher')) {
    throw new Error('The watcher is required with --watcher-sha256');
  }
  options.profiles = ['host', ...options.profiles.filter(p => p !== 'host')];
  return options;
}

function profilesFor(names, model) {
  const base = Object.hasOwn(reference, model) ? reference[model] : reference['Apple M5 Pro'];
  return names.map(name => ({
    name, score: name === 'host' ? null : scores[name],
    rate: name === 'host' ? 1 : base / scores[name],
  }));
}

function readSource(revision) {
  const cache = new Map();
  return file => {
    if (!cache.has(file)) {
      const result = spawnSync('git', ['--no-replace-objects', 'cat-file', 'blob', revision + ':' + file], {
        encoding: 'utf8', timeout: 10000, maxBuffer: 8 * 1024 * 1024,
        env: { PATH: process.env.PATH, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
      });
      if (result.status !== 0 || !result.stdout) {
        throw new Error('Missing local source ' + revision + '/' + file + '. Run in a full Crate checkout.');
      }
      cache.set(file, result.stdout);
    }
    return cache.get(file);
  };
}

// Opt-in for testing a trusted, uncommitted watcher change. Only this single
// file can override the pinned tree. Hash the same bytes we compile, once.
function candidateSource(base, expected) {
  const fd = fs.openSync(path.join(__dirname, '..', 'main.js'),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || stat.size > 8 * 1024 * 1024) throw new Error('Invalid candidate main.js');
    bytes = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  if (createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw new Error('Candidate main.js SHA-256 mismatch');
  }
  const main = bytes.toString('utf8');
  return file => file === 'main.js' ? main : base(file);
}

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

function summarize(samples, expected) {
  if (!Number.isInteger(expected) || expected <= 0 || samples.length !== expected || !samples.every(pair =>
    ['before', 'after'].every(key => ['cpuMs', 'wallMs'].every(metric =>
      Number.isFinite(pair?.[key]?.[metric]) && pair[key][metric] > 0)))) {
    throw new Error('Incomplete or invalid timing sample');
  }
  const comparison = {};
  for (const metric of ['cpuMs', 'wallMs']) {
    const before = median(samples.map(p => p.before[metric]));
    const after = median(samples.map(p => p.after[metric]));
    const wins = samples.filter(p => p.after[metric] < p.before[metric]).length;
    comparison[metric] = { before, after, wins };
  }
  return { ...comparison, samples };
}

async function compare(open, profiles, runs, compareChanges = false) {
  const pair = {};
  try {
    pair.before = await open('before');
    pair.after = await open('after');
    const rows = [];
    for (const profile of profiles) {
      const samples = [];
      // Exclude cache fills and initial page layout. Reverse order on every pair.
      for (let i = 0; i <= runs; i++) {
        const sample = {};
        for (const key of i % 2 ? ['before', 'after'] : ['after', 'before']) {
          await checkForInterrupt();
          if (compareChanges) {
            // Each change probe restores the original project, invalidating
            // SQLite's revision index. Warm it again outside the timed work.
            await pair[key].sample(1);
            sample[key] = await pair[key].verifyChanges(profile.rate);
          } else {
            sample[key] = await pair[key].sample(profile.rate);
          }
        }
        if (i > 0) samples.push(sample);
      }
      if (compareChanges) {
        const row = {};
        for (const kind of ['inventory', 'spotlight']) {
          row[kind] = summarize(samples.map(p => ({ before: p.before[kind], after: p.after[kind] })), runs);
        }
        rows.push(row);
        continue;
      }
      const row = summarize(samples, runs);
      if (pair.before.verifyChanges) {
        await checkForInterrupt();
        row.changes = {
          before: await pair.before.verifyChanges(profile.rate),
          after: await pair.after.verifyChanges(profile.rate),
        };
        if (samples.some(p => p.before.reads === 0 || p.after.reads !== 0 ||
            p.after.realpaths >= p.before.realpaths)) throw new Error('Watcher cache regression');
        row.changesVerified = true;
      }
      rows.push(row);
    }
    const result = { rows };
    if (pair.before.idle) result.idle = { before: pair.before.idle, after: pair.after.idle };
    return result;
  } finally {
    try { await pair.after?.close(); } finally { await pair.before?.close(); }
  }
}

async function run(options) {
  if (typeof process.threadCpuUsage !== 'function') throw new Error('Use Node 22.19+ with process.threadCpuUsage');
  const model = os.cpus()[0]?.model;
  const m5 = process.platform === 'darwin' && process.arch === 'arm64' && Object.hasOwn(reference, model);
  const profiles = profilesFor(options.profiles, m5 ? model : null);
  const report = {
    revisions, afterTree, files: options.files, runs: options.runs,
    host: { platform: process.platform, arch: process.arch, node: process.version, model: m5 ? model : null },
    scope: m5 ? 'Approximate M5 single-core slowdowns only' : 'Relative stress only. No M5 detected',
    profiles, results: {}, skipped: {},
  };
  const base = readSource(afterTree);
  const sources = { before: options.compareChanges ? base : readSource(revisions.before), after: base };
  if (options.watcherSha256) {
    sources.after = candidateSource(base, options.watcherSha256);
    report.watcherSha256 = options.watcherSha256;
    report.revisions = {
      before: options.compareChanges ? revisions.after : revisions.before,
      after: revisions.after + '+main-' + options.watcherSha256,
    };
  }
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cpu-')));
  try {
    for (const lane of lanes) {
      await checkForInterrupt();
      if (options.only && !options.only.includes(lane)) {
        report.skipped[lane] = 'not requested';
        continue;
      }
      const browser = lane === 'renderer' && findBrowser();
      const electron = lane === 'renderer' && !browser && findElectron();
      if (lane === 'renderer' && !browser && !electron) report.skipped[lane] = 'Chrome and development Electron unavailable';
      if (lane === 'swift' && (process.platform !== 'darwin' ||
          spawnSync('/usr/bin/xcode-select', ['-p'], { stdio: 'ignore', timeout: 5000 }).status !== 0)) {
        report.skipped[lane] = 'requires macOS with Swift tools';
      }
      if (report.skipped[lane]) {
        if (options.only) throw new Error(lane + ' requested but unavailable. ' + report.skipped[lane]);
        continue;
      }
      if (lane === 'swift') {
        const rows = runSwift(sources, profiles.map(p => p.rate), options.runs, root);
        report.results.swift = { rows: rows.map(group => summarize(group, options.runs)) };
      } else if (lane === 'renderer') {
        report.results.renderer = await runRenderer({
          sources, root, browser, electron, size: options.files, profiles, runs: options.runs, compare,
        });
      } else {
        const fixture = createFixture(root, options.files);
        report.results.watcher = await compare(key =>
          openWatcher(sources[key], fixture, path.join(root, 'watcher-' + key)), profiles, options.runs, options.compareChanges);
        if (options.compareChanges) report.results.watcher.compareChanges = true;
        else report.results.watcher.power = await verifyPower(sources, path.join(root, 'power'));
      }
    }
    await checkForInterrupt();
    if (!Object.keys(report.results).length) throw new Error('No workload ran');
    return report;
  } finally {
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 3 });
  }
}

function formatReport(report) {
  const { host, profiles, results, runs, revisions: source = revisions } = report;
  const overlay = report.watcherSha256 ? '+main-' + report.watcherSha256.slice(0, 12) : '';
  const out = [
    `Crate CPU replay   ${source.before.slice(0, 7)} -> ${source.after.slice(0, 7)}${overlay}   ${host.model || host.platform} ${host.arch} ${host.node}`,
    `${report.scope}. Synthetic inputs. No hardware, battery, GPU or whole-app verdict.`,
    `${runs} alternating pairs per profile. ${report.files} files per watcher/renderer project.`,
    'Host CPU is measured unpaced. Profile times include artificial waits. Lower is better.',
  ];
  for (const lane of lanes) {
    if (!results[lane]) { out.push(lane + ' skipped (' + report.skipped[lane] + ')'); continue; }
    const { rows, idle, driver, power } = results[lane];
    if (results[lane].compareChanges) {
      out.push('', 'New files detected once each. Median wall ms before -> after, paired wins, interval misses and backoffs.');
      for (const [i, profile] of profiles.entries()) {
        for (const kind of ['inventory', 'spotlight']) {
          const { wallMs, cpuMs, samples } = rows[i][kind];
          const count = (key, flag) => samples.filter(pair => pair[key][flag]).length;
          const delta = flag => count('before', flag) + ' -> ' + count('after', flag);
          const paths = key => median(samples.map(p => p[key].realpaths + p[key].repeatRealpaths));
          const cpu = profile.rate === 1 ? `   CPU ms ${cpuMs.before.toFixed(2)} -> ${cpuMs.after.toFixed(2)}` : '';
          const warning = wallMs.after >= wallMs.before || wallMs.wins <= runs / 2 ? '   improvement unconfirmed' : '';
          out.push(`  ${profile.name.padEnd(10)} ${kind}  ${wallMs.before.toFixed(1)} -> ${wallMs.after.toFixed(1)} (${wallMs.wins}/${runs})` +
            `   misses ${delta('exceededInterval')}   backoffs ${delta('overdue')}   paths incl. repeat ${paths('before')} -> ${paths('after')}${cpu}${warning}`);
        }
      }
      continue;
    }
    out.push('', lane + '   median ms before -> after   (paired wins)');
    const example = rows[0].samples[0];
    if (lane === 'watcher') {
      const { inventories, liveApp, spotlight } = example.after;
      out.push(`  ${inventories} inventories + ${liveApp} app checks + ${spotlight} Spotlight polls. Full reads ${example.before.reads} -> ${example.after.reads}, path resolutions ${example.before.realpaths} -> ${example.after.realpaths}. Both new files detected once.`);
      if (power) out.push(`  Synthetic lock and sleep checks. ${power.before.cycles[0].paused} -> ${power.after.cycles[0].paused} armed intervals while paused, one catch-up per observer on wake. New files still detected.`);
    }
    if (idle) out.push(`  ${driver} (${idle.after.version})   hidden reads ${example.before.hiddenReads} -> ${example.after.hiddenReads}, one read on reveal, current data. Watching animation and blur removed.`);
    if (lane === 'swift') out.push('  10 extension-filter passes on 1024 synthetic paths, 67 matching paths each.');
    for (let i = 0; i < profiles.length; i++) {
      const { name, rate } = profiles[i];
      const metric = rate === 1 ? 'cpuMs' : 'wallMs';
      const { before, after, wins } = rows[i][metric];
      const slower = after >= before || wins <= runs / 2;
      const late = lane === 'watcher' && rows[i].samples.some(p => p.after.missed);
      out.push(`  ${name.padEnd(10)} ${rate.toFixed(2)}x ${metric.padEnd(6)} ${before.toFixed(2).padStart(9)} -> ${after.toFixed(2).padStart(8)}   (${wins}/${runs})${slower ? '  improvement unconfirmed' : ''}${late ? '  poll exceeded interval' : ''}`);
    }
    if (lane === 'watcher') {
      out.push('  Single new-file checks, wall ms on the newer revision (includes pacing)');
      for (let i = 0; i < profiles.length; i++) {
        const { inventory, spotlight } = rows[i].changes.after;
        const flags = [
          inventory.exceededInterval && 'inventory exceeded 3s',
          spotlight.exceededInterval && 'Spotlight exceeded 10s',
          spotlight.overdue && 'Spotlight triggered backoff',
        ].filter(Boolean);
        out.push(`  ${profiles[i].name.padEnd(10)}  open ${inventory.wallMs.toFixed(1)}   Spotlight ${spotlight.wallMs.toFixed(1)}   ${flags.join(', ')}`.trimEnd());
      }
    }
  }
  return out.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') return console.log(help);
  const options = parseOptions(args);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { interrupted = true; });
  const report = await run(options);
  console.log(options.json ? JSON.stringify(report) : formatReport(report));
}

if (require.main === module) main().catch(error => {
  // Never print a browser stack, process arguments, private path or input.
  const message = error.message.split('\n')[0];
  const safe = /^Missing local source [a-f0-9]{40}\//.test(message) || /^[a-zA-Z0-9 .(),+_-]{1,160}$/.test(message);
  console.error('CPU replay incomplete. ' + (safe ? message : 'Check local Git history, tools and temporary storage.'));
  process.exitCode = 1;
});

module.exports = { revisions, parseOptions, profilesFor, summarize, compare, readSource, candidateSource, run, formatReport };
