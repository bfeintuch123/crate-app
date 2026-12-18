#!/usr/bin/env node
'use strict';

/**
 * Phase 0 — Non-invasive macOS Whole-App CPU & Wakeup Profiling Harness.
 *
 * Measures steady-state active-watching CPU time, package-idle/interrupt wakeups,
 * child-process spawns (osascript/lsof/mdfind/ps), memory footprint, and macOS
 * system spillover (WindowServer, kernel_task, mds, mds_stores, mdworker*) across
 * both Apple Silicon (arm64) and Intel (x86_64) Macs without requiring sudo.
 *
 * Privacy invariant:
 * - Never collects or writes file paths, project names, CLI arguments, env vars,
 *   usernames, or tokens. Reports only sanitized process roles/basenames and
 *   numeric hardware/usage telemetry.
 *
 * Usage:
 *   Live capture (macOS only):
 *     node scripts/profile-crate-cpu.js \
 *       --label baseline-v2.4.x \
 *       --scenario active-watch-visible \
 *       --duration-sec 60 \
 *       --interval-ms 1000 \
 *       --out /tmp/crate-cpu-baseline.json
 *
 *   Before/after comparison (cross-platform):
 *     node scripts/profile-crate-cpu.js \
 *       --compare baseline.json candidate.json \
 *       --target-reduction 100 \
 *       --markdown-out report.md
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');

const SCHEMA_VERSION = 1;
const DEFAULT_DURATION_SEC = 60;
const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_TARGET_REDUCTION = 100;
const SAMPLER_SCRIPT_PATH = path.join(__dirname, 'crate-cpu-sampler.py');

const SPILLOVER_PROCESS_MAP = new Map([
  ['windowserver', 'WindowServer'],
  ['kernel_task', 'kernel_task'],
  ['mds', 'mds'],
  ['mds_stores', 'mds_stores'],
  ['mdworker', 'mdworker'],
  ['mdworker_shared', 'mdworker'],
]);

const CREATIVE_APP_PATTERNS = [
  { role: 'figma', match: name => name === 'figma' || name.startsWith('figma ') || name.startsWith('figma_') },
  { role: 'photoshop', match: name => name.includes('adobe photoshop') || name === 'photoshop' },
  { role: 'illustrator', match: name => name.includes('adobe illustrator') || name === 'illustrator' },
  { role: 'indesign', match: name => name.includes('adobe indesign') || name === 'indesign' },
  { role: 'vscode', match: name => name === 'code' || name === 'code helper' || name.startsWith('code helper (') },
  { role: 'keynote', match: name => name === 'keynote' },
  { role: 'powerpoint', match: name => name.includes('microsoft powerpoint') || name === 'powerpoint' },
];

const CHILD_TOOL_BASENAMES = new Set([
  'osascript',
  'lsof',
  'mdfind',
  'ps',
  'mdls',
  'unzip',
  'zip',
  'sh',
  'bash',
  'zsh',
  'python3',
  'swift',
  'sips',
]);

function toBigIntSafe(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return 0n;
}

/**
 * Convert Mach absolute time ticks to nanoseconds using BigInt so large 64-bit
 * Apple Silicon (125/3) and Intel (1/1) counters never lose precision.
 */
function machTicksToNs(ticks, timebase = { numer: 1, denom: 1 }) {
  const t = toBigIntSafe(ticks);
  const numer = toBigIntSafe(timebase && timebase.numer !== undefined ? timebase.numer : 1);
  const denom = toBigIntSafe(timebase && timebase.denom !== undefined ? timebase.denom : 1);
  if (t <= 0n || numer <= 0n || denom <= 0n) return 0n;
  return (t * numer) / denom;
}

function nsToMs(ns) {
  return Number(toBigIntSafe(ns)) / 1e6;
}

function roundMetric(value, decimals = 3) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function sanitizeBasename(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\\/g, '/');
  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  return base.replace(/[\r\n\t]+/g, ' ').trim();
}

/**
 * Parse macOS/POSIX `ps -o time=` / `cputime=` strings into milliseconds.
 * Supports:
 *   - MM:SS.cc      (e.g. "0:12.34", "14:05.90")
 *   - MM:SS         (e.g. "03:45")
 *   - HH:MM:SS      (e.g. "01:02:03", "12:34:56.78")
 *   - D-HH:MM:SS    (e.g. "2-03:04:05", "1-00:00:00.50")
 */
function parsePsCpuTimeMs(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;

  let days = 0;
  let rest = text;
  const dashIdx = rest.indexOf('-');
  if (dashIdx >= 0) {
    const dayStr = rest.slice(0, dashIdx);
    if (!/^\d+$/.test(dayStr)) return null;
    days = Number(dayStr);
    rest = rest.slice(dashIdx + 1);
  }

  const parts = rest.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;

  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (parts.length === 2) {
    if (!/^\d+$/.test(parts[0]) || !/^\d+(?:\.\d+)?$/.test(parts[1])) return null;
    minutes = Number(parts[0]);
    seconds = Number(parts[1]);
  } else {
    if (!/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1]) || !/^\d+(?:\.\d+)?$/.test(parts[2])) return null;
    hours = Number(parts[0]);
    minutes = Number(parts[1]);
    seconds = Number(parts[2]);
  }

  const totalSec = (((days * 24) + hours) * 60 + minutes) * 60 + seconds;
  if (!Number.isFinite(totalSec) || totalSec < 0) return null;
  return Math.round(totalSec * 1000);
}

/**
 * Parse `ps -A -o pid=,ppid=,pcpu=,time=,rss=,comm=` output into sanitized rows.
 * Note: `comm=` (not `args=`) avoids capturing user file paths or CLI arguments,
 * and we further strip `comm` to basename only.
 */
function parsePsOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const rows = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\d+)\s+([0-9]+(?:\.[0-9]+)?)\s+(\S+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pcpu = Number(match[3]);
    const cpuTimeMs = parsePsCpuTimeMs(match[4]);
    const rssKb = Number(match[5]);
    const rawComm = match[6];
    const execName = sanitizeBasename(rawComm);
    if (!Number.isInteger(pid) || pid < 0 || cpuTimeMs === null) continue;
    rows.push({
      pid,
      ppid,
      pcpu: Number.isFinite(pcpu) ? pcpu : 0,
      cpuTimeMs,
      rssBytes: Number.isFinite(rssKb) && rssKb >= 0 ? rssKb * 1024 : 0,
      execName,
    });
  }
  return rows;
}

function classifyCrateRole(proc, { isRoot = false } = {}) {
  const name = sanitizeBasename(proc && (proc.execName || proc.comm) || '');
  const lower = name.toLowerCase();

  if (lower === 'crate-helper') return 'crate-helper-native';
  if (lower.includes('helper (renderer)') || lower.endsWith('renderer')) return 'crate-renderer';
  if (lower.includes('helper (gpu)') || lower.endsWith('gpu')) return 'crate-gpu';
  if (lower.includes('helper (plugin)') || lower.includes('helper (network)') || lower.includes('helper (alerts)') || lower === 'crate helper' || lower === 'electron helper') {
    return 'crate-helper-other';
  }
  if (isRoot || lower === 'crate' || (lower === 'electron' && proc && proc.bundleHint === 'electron-app')) {
    return 'crate-main';
  }
  if (CHILD_TOOL_BASENAMES.has(lower)) return 'crate-child-tool';
  return 'crate-child-other';
}

function classifySpilloverRole(execName) {
  const lower = sanitizeBasename(execName).toLowerCase();
  if (SPILLOVER_PROCESS_MAP.has(lower)) return SPILLOVER_PROCESS_MAP.get(lower);
  if (lower.startsWith('mdworker')) return 'mdworker';
  return null;
}

function classifyCreativeAppRole(execName) {
  const lower = sanitizeBasename(execName).toLowerCase();
  for (const entry of CREATIVE_APP_PATTERNS) {
    if (entry.match(lower)) return entry.role;
  }
  return null;
}

function isCrateRootCandidate(proc) {
  if (!proc) return false;
  const name = sanitizeBasename(proc.execName || proc.comm || '');
  const lower = name.toLowerCase();
  if (lower === 'crate') return true;
  if (proc.bundleHint === 'crate-app' && !lower.includes('helper')) return true;
  return false;
}

/**
 * Given a snapshot's process list, identify the Crate root PID(s) and every
 * descendant in the Crate process tree (including detached crate-helper if any).
 */
function selectCrateProcessTree(processes, { rootPid = null } = {}) {
  const byPid = new Map();
  const childrenByPpid = new Map();
  for (const proc of processes || []) {
    if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0) continue;
    byPid.set(proc.pid, proc);
    const list = childrenByPpid.get(proc.ppid);
    if (list) list.push(proc.pid);
    else childrenByPpid.set(proc.ppid, [proc.pid]);
  }

  const roots = new Set();
  if (Number.isInteger(rootPid) && rootPid > 0) {
    if (byPid.has(rootPid)) roots.add(rootPid);
  } else {
    for (const proc of byPid.values()) {
      if (isCrateRootCandidate(proc)) roots.add(proc.pid);
    }
    // If a root candidate's parent is also a root candidate, keep the topmost root.
    for (const pid of [...roots]) {
      const proc = byPid.get(pid);
      if (proc && roots.has(proc.ppid)) roots.delete(pid);
    }
  }

  const selectedPids = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const current = queue.shift();
    if (selectedPids.has(current)) continue;
    selectedPids.add(current);
    const kids = childrenByPpid.get(current);
    if (kids) {
      for (const kid of kids) {
        if (!selectedPids.has(kid)) queue.push(kid);
      }
    }
  }

  // Also include any standalone crate-helper owned by the same user if not
  // attached under a root pid (e.g., during helper handoff or targeted benchmark).
  if (!rootPid) {
    for (const proc of byPid.values()) {
      const lower = sanitizeBasename(proc.execName || proc.comm || '').toLowerCase();
      if (lower === 'crate-helper' && !selectedPids.has(proc.pid)) {
        selectedPids.add(proc.pid);
      }
    }
  }

  const entries = [];
  for (const pid of selectedPids) {
    const proc = byPid.get(pid);
    if (!proc) continue;
    entries.push({
      ...proc,
      role: classifyCrateRole(proc, { isRoot: roots.has(pid) }),
      execName: sanitizeBasename(proc.execName || proc.comm || ''),
    });
  }
  return { rootPids: [...roots].sort((a, b) => a - b), entries };
}

function instanceKey(proc) {
  return `${proc.pid}:${proc.startAbstime || '0'}`;
}

function extractUsageCounters(proc, timebase) {
  const selfUserNs = machTicksToNs(proc.userTimeTicks, timebase);
  const selfSystemNs = machTicksToNs(proc.systemTimeTicks, timebase);
  const childUserNs = machTicksToNs(proc.childUserTimeTicks, timebase);
  const childSystemNs = machTicksToNs(proc.childSystemTimeTicks, timebase);
  const selfPkgIdle = Math.max(0, Number(proc.pkgIdleWkups) || 0);
  const selfInterrupt = Math.max(0, Number(proc.interruptWkups) || 0);
  const childPkgIdle = Math.max(0, Number(proc.childPkgIdleWkups) || 0);
  const childInterrupt = Math.max(0, Number(proc.childInterruptWkups) || 0);
  return {
    selfUserNs,
    selfSystemNs,
    selfTotalNs: selfUserNs + selfSystemNs,
    childUserNs,
    childSystemNs,
    childTotalNs: childUserNs + childSystemNs,
    selfPkgIdle,
    selfInterrupt,
    childPkgIdle,
    childInterrupt,
    physFootprintBytes: Math.max(0, Number(proc.physFootprintBytes) || 0),
    diskReadBytes: Math.max(0, Number(proc.diskReadBytes) || 0),
    diskWriteBytes: Math.max(0, Number(proc.diskWriteBytes) || 0),
  };
}

function sumTreeTotals(entries, timebase) {
  let cpuNs = 0n;
  let userNs = 0n;
  let systemNs = 0n;
  let pkgIdle = 0;
  let interrupt = 0;
  let diskReadBytes = 0;
  let diskWriteBytes = 0;
  let physFootprintBytes = 0;

  for (const proc of entries) {
    if (proc.usageErrno !== 0) continue;
    const c = extractUsageCounters(proc, timebase);
    userNs += c.selfUserNs + c.childUserNs;
    systemNs += c.selfSystemNs + c.childSystemNs;
    cpuNs += c.selfTotalNs + c.childTotalNs;
    pkgIdle += c.selfPkgIdle + c.childPkgIdle;
    interrupt += c.selfInterrupt + c.childInterrupt;
    diskReadBytes += c.diskReadBytes;
    diskWriteBytes += c.diskWriteBytes;
    physFootprintBytes += c.physFootprintBytes;
  }

  return {
    cpuNs,
    userNs,
    systemNs,
    pkgIdle,
    interrupt,
    diskReadBytes,
    diskWriteBytes,
    physFootprintBytes,
  };
}

function clampBigIntDelta(endVal, startVal) {
  return endVal >= startVal ? endVal - startVal : 0n;
}

function clampNumberDelta(endVal, startVal) {
  return endVal >= startVal ? endVal - startVal : 0;
}

/**
 * Aggregate a sequence of macOS libproc snapshots + ps spillover snapshots
 * into a reproducible, privacy-safe Phase 0 CPU & wakeup measurement report.
 */
function aggregateProfileWindow({
  samples = [],
  psSamples = [],
  rootPid = null,
  metadata = {},
} = {}) {
  if (!Array.isArray(samples) || samples.length < 2) {
    throw new Error('aggregateProfileWindow requires at least 2 sampler snapshots.');
  }

  const firstSample = samples[0];
  const lastSample = samples[samples.length - 1];
  const elapsedNs = clampBigIntDelta(
    toBigIntSafe(lastSample.monotonicNs),
    toBigIntSafe(firstSample.monotonicNs)
  );
  const elapsedMs = elapsedNs > 0n
    ? nsToMs(elapsedNs)
    : Math.max(1, (Number(lastSample.capturedAtMs) || 0) - (Number(firstSample.capturedAtMs) || 0));
  const elapsedSec = elapsedMs / 1000;

  const firstTree = selectCrateProcessTree(firstSample.processes, { rootPid });
  const lastTree = selectCrateProcessTree(lastSample.processes, { rootPid });

  // Track every Crate-tree process instance (pid:startAbstime) seen across the window.
  const firstMap = new Map();
  const seenMap = new Map();
  const spawnedToolCounts = new Map();
  let peakTreeFootprintBytes = 0;

  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    const tb = sample.timebase || { numer: 1, denom: 1 };
    const tree = i === 0 ? firstTree : (i === samples.length - 1 ? lastTree : selectCrateProcessTree(sample.processes, { rootPid }));
    let sampleFootprint = 0;

    for (const proc of tree.entries) {
      if (proc.usageErrno !== 0) continue;
      const key = instanceKey(proc);
      const counters = extractUsageCounters(proc, tb);
      sampleFootprint += counters.physFootprintBytes;

      if (i === 0) {
        firstMap.set(key, { proc, counters });
      }
      const existing = seenMap.get(key);
      if (!existing) {
        seenMap.set(key, {
          key,
          role: proc.role,
          execName: proc.execName,
          presentAtStart: i === 0,
          firstSampleIndex: i,
          lastSampleIndex: i,
          firstCounters: counters,
          lastCounters: counters,
          peakFootprintBytes: counters.physFootprintBytes,
        });
        if (i > 0 && (proc.role === 'crate-child-tool' || proc.role === 'crate-child-other')) {
          const toolName = proc.execName || proc.role;
          spawnedToolCounts.set(toolName, (spawnedToolCounts.get(toolName) || 0) + 1);
        }
      } else {
        existing.lastSampleIndex = i;
        existing.lastCounters = counters;
        if (counters.physFootprintBytes > existing.peakFootprintBytes) {
          existing.peakFootprintBytes = counters.physFootprintBytes;
        }
      }
    }
    if (sampleFootprint > peakTreeFootprintBytes) {
      peakTreeFootprintBytes = sampleFootprint;
    }
  }

  // Authoritative Crate-tree total via exact telescoping identity:
  // T(t_end) - T(t_start) where T(t) = sum_{p in tree(t)} (self(p,t) + child(p,t)).
  // This accurately includes short-lived reaped children and avoids double-counting
  // or over-counting pre-existing children that exit mid-window.
  const startTotals = sumTreeTotals(firstTree.entries, firstSample.timebase);
  const endTotals = sumTreeTotals(lastTree.entries, lastSample.timebase);

  const totalCpuNs = clampBigIntDelta(endTotals.cpuNs, startTotals.cpuNs);
  const totalUserNs = clampBigIntDelta(endTotals.userNs, startTotals.userNs);
  const totalSystemNs = clampBigIntDelta(endTotals.systemNs, startTotals.systemNs);
  const totalPkgIdle = clampNumberDelta(endTotals.pkgIdle, startTotals.pkgIdle);
  const totalInterrupt = clampNumberDelta(endTotals.interrupt, startTotals.interrupt);
  const totalDiskReadBytes = clampNumberDelta(endTotals.diskReadBytes, startTotals.diskReadBytes);
  const totalDiskWriteBytes = clampNumberDelta(endTotals.diskWriteBytes, startTotals.diskWriteBytes);

  // Per-role self CPU/wakeup attribution across observed process instances.
  const roleMap = new Map();
  let attributedSelfCpuNs = 0n;
  let attributedSelfPkgIdle = 0;
  let attributedSelfInterrupt = 0;

  function ensureRole(roleName) {
    let bucket = roleMap.get(roleName);
    if (!bucket) {
      bucket = {
        role: roleName,
        instancesObserved: 0,
        cpuNs: 0n,
        userNs: 0n,
        systemNs: 0n,
        pkgIdleWakeups: 0,
        interruptWakeups: 0,
        peakFootprintBytes: 0,
      };
      roleMap.set(roleName, bucket);
    }
    return bucket;
  }

  for (const record of seenMap.values()) {
    const baseSelfTotal = record.presentAtStart ? record.firstCounters.selfTotalNs : 0n;
    const baseSelfUser = record.presentAtStart ? record.firstCounters.selfUserNs : 0n;
    const baseSelfSys = record.presentAtStart ? record.firstCounters.selfSystemNs : 0n;
    const basePkgIdle = record.presentAtStart ? record.firstCounters.selfPkgIdle : 0;
    const baseInterrupt = record.presentAtStart ? record.firstCounters.selfInterrupt : 0;

    const deltaCpuNs = clampBigIntDelta(record.lastCounters.selfTotalNs, baseSelfTotal);
    const deltaUserNs = clampBigIntDelta(record.lastCounters.selfUserNs, baseSelfUser);
    const deltaSysNs = clampBigIntDelta(record.lastCounters.selfSystemNs, baseSelfSys);
    const deltaPkgIdle = clampNumberDelta(record.lastCounters.selfPkgIdle, basePkgIdle);
    const deltaInterrupt = clampNumberDelta(record.lastCounters.selfInterrupt, baseInterrupt);

    attributedSelfCpuNs += deltaCpuNs;
    attributedSelfPkgIdle += deltaPkgIdle;
    attributedSelfInterrupt += deltaInterrupt;

    const bucket = ensureRole(record.role);
    bucket.instancesObserved += 1;
    bucket.cpuNs += deltaCpuNs;
    bucket.userNs += deltaUserNs;
    bucket.systemNs += deltaSysNs;
    bucket.pkgIdleWakeups += deltaPkgIdle;
    bucket.interruptWakeups += deltaInterrupt;
    bucket.peakFootprintBytes += record.peakFootprintBytes;
  }

  // Residual CPU/wakeups from short-lived children reaped between samples (never
  // double-counting self CPU already attributed to live observed child instances).
  const residualChildCpuNs = clampBigIntDelta(totalCpuNs, attributedSelfCpuNs);
  const residualChildPkgIdle = clampNumberDelta(totalPkgIdle, attributedSelfPkgIdle);
  const residualChildInterrupt = clampNumberDelta(totalInterrupt, attributedSelfInterrupt);
  if (residualChildCpuNs > 0n || residualChildPkgIdle > 0 || residualChildInterrupt > 0) {
    const bucket = ensureRole('crate-reaped-children');
    bucket.cpuNs += residualChildCpuNs;
    bucket.pkgIdleWakeups += residualChildPkgIdle;
    bucket.interruptWakeups += residualChildInterrupt;
  }

  const byRole = {};
  for (const [roleName, bucket] of [...roleMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const cpuMs = nsToMs(bucket.cpuNs);
    byRole[roleName] = {
      instancesObserved: bucket.instancesObserved,
      cpuMs: roundMetric(cpuMs),
      userCpuMs: roundMetric(nsToMs(bucket.userNs)),
      systemCpuMs: roundMetric(nsToMs(bucket.systemNs)),
      cpuPercent: roundMetric((cpuMs / elapsedMs) * 100),
      cpuMsPerSecond: roundMetric(cpuMs / elapsedSec),
      pkgIdleWakeups: bucket.pkgIdleWakeups,
      pkgIdleWakeupsPerSec: roundMetric(bucket.pkgIdleWakeups / elapsedSec),
      interruptWakeups: bucket.interruptWakeups,
      interruptWakeupsPerSec: roundMetric(bucket.interruptWakeups / elapsedSec),
      peakFootprintMb: roundMetric(bucket.peakFootprintBytes / (1024 * 1024), 2),
    };
  }

  // System spillover & active creative apps from non-privileged `ps` snapshots.
  const spillover = aggregatePsSpillover(psSamples, elapsedMs);

  const totalCpuMs = nsToMs(totalCpuNs);
  const observedChildSpawnsByTool = {};
  let observedChildSpawnsTotal = 0;
  for (const [tool, count] of [...spawnedToolCounts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    observedChildSpawnsByTool[tool] = count;
    observedChildSpawnsTotal += count;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    metadata: {
      label: metadata.label || 'unlabeled',
      scenario: metadata.scenario || 'active-watch',
      capturedAtIso: metadata.capturedAtIso || new Date(lastSample.capturedAtMs || Date.now()).toISOString(),
      platform: metadata.platform || process.platform,
      arch: metadata.arch || process.arch,
      osRelease: metadata.osRelease || os.release(),
      cpuModel: metadata.cpuModel || ((os.cpus() && os.cpus()[0] && os.cpus()[0].model) || 'unknown'),
      cpuCount: metadata.cpuCount || (os.cpus() ? os.cpus().length : 0),
      gitHead: metadata.gitHead || null,
    },
    window: {
      sampleCount: samples.length,
      psSampleCount: Array.isArray(psSamples) ? psSamples.length : 0,
      elapsedMs: roundMetric(elapsedMs, 2),
      elapsedSec: roundMetric(elapsedSec, 3),
      crateRootPidsStart: firstTree.rootPids,
      crateRootPidsEnd: lastTree.rootPids,
      crateTreeDetected: firstTree.entries.length > 0 || lastTree.entries.length > 0,
    },
    crateTree: {
      totalCpuMs: roundMetric(totalCpuMs),
      totalCpuSeconds: roundMetric(totalCpuMs / 1000, 4),
      userCpuMs: roundMetric(nsToMs(totalUserNs)),
      systemCpuMs: roundMetric(nsToMs(totalSystemNs)),
      cpuPercent: roundMetric((totalCpuMs / elapsedMs) * 100),
      cpuMsPerSecond: roundMetric(totalCpuMs / elapsedSec),
      pkgIdleWakeups: totalPkgIdle,
      pkgIdleWakeupsPerSec: roundMetric(totalPkgIdle / elapsedSec),
      interruptWakeups: totalInterrupt,
      interruptWakeupsPerSec: roundMetric(totalInterrupt / elapsedSec),
      peakFootprintMb: roundMetric(peakTreeFootprintBytes / (1024 * 1024), 2),
      diskReadKb: roundMetric(totalDiskReadBytes / 1024, 2),
      diskWriteKb: roundMetric(totalDiskWriteBytes / 1024, 2),
      observedChildSpawnsTotal,
      observedChildSpawnsByTool,
      byRole,
    },
    systemSpillover: spillover.system,
    activeCreativeApps: spillover.creativeApps,
  };
}

function aggregatePsSpillover(psSamples, elapsedMs) {
  const empty = { system: {}, creativeApps: {} };
  if (!Array.isArray(psSamples) || psSamples.length < 2) return empty;
  const elapsedSec = Math.max(0.001, elapsedMs / 1000);

  const firstByPid = new Map();
  const trackedByPid = new Map();

  for (let i = 0; i < psSamples.length; i += 1) {
    const rows = Array.isArray(psSamples[i]) ? psSamples[i] : [];
    for (const row of rows) {
      const spilloverRole = classifySpilloverRole(row.execName);
      const creativeRole = spilloverRole ? null : classifyCreativeAppRole(row.execName);
      if (!spilloverRole && !creativeRole) continue;
      const category = spilloverRole ? 'system' : 'creative';
      const role = spilloverRole || creativeRole;
      const pidKey = `${category}:${role}:${row.pid}`;

      if (i === 0) firstByPid.set(pidKey, row);
      const existing = trackedByPid.get(pidKey);
      if (!existing) {
        trackedByPid.set(pidKey, {
          category,
          role,
          presentAtStart: i === 0,
          firstCpuTimeMs: row.cpuTimeMs,
          lastCpuTimeMs: row.cpuTimeMs,
          completedGenerationCpuMs: 0,
          maxPcpu: row.pcpu,
          sumPcpu: row.pcpu,
          samples: 1,
          peakRssBytes: row.rssBytes || 0,
        });
      } else {
        // Handle PID reuse (e.g., short-lived mdworker_shared) where cumulative
        // CPU time resets below the previous reading for that PID.
        if (row.cpuTimeMs < existing.lastCpuTimeMs) {
          const prevBase = existing.presentAtStart ? existing.firstCpuTimeMs : 0;
          existing.completedGenerationCpuMs += Math.max(0, existing.lastCpuTimeMs - prevBase);
          existing.presentAtStart = false;
          existing.firstCpuTimeMs = 0;
        }
        existing.lastCpuTimeMs = row.cpuTimeMs;
        existing.sumPcpu += row.pcpu;
        existing.samples += 1;
        if (row.pcpu > existing.maxPcpu) existing.maxPcpu = row.pcpu;
        if ((row.rssBytes || 0) > existing.peakRssBytes) existing.peakRssBytes = row.rssBytes || 0;
      }
    }
  }

  const systemBuckets = new Map();
  const creativeBuckets = new Map();

  for (const entry of trackedByPid.values()) {
    const target = entry.category === 'system' ? systemBuckets : creativeBuckets;
    let bucket = target.get(entry.role);
    if (!bucket) {
      bucket = {
        role: entry.role,
        processCount: 0,
        cpuMs: 0,
        peakRssBytes: 0,
      };
      target.set(entry.role, bucket);
    }
    const baseMs = entry.presentAtStart ? entry.firstCpuTimeMs : 0;
    const deltaMs = entry.completedGenerationCpuMs + Math.max(0, entry.lastCpuTimeMs - baseMs);
    bucket.processCount += 1;
    bucket.cpuMs += deltaMs;
    bucket.peakRssBytes += entry.peakRssBytes;
  }

  function finalizeBuckets(map) {
    const out = {};
    for (const [role, bucket] of [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      out[role] = {
        processCount: bucket.processCount,
        cpuMs: roundMetric(bucket.cpuMs),
        cpuPercent: roundMetric((bucket.cpuMs / elapsedMs) * 100),
        cpuMsPerSecond: roundMetric(bucket.cpuMs / elapsedSec),
        peakRssMb: roundMetric(bucket.peakRssBytes / (1024 * 1024), 2),
      };
    }
    return out;
  }

  return {
    system: finalizeBuckets(systemBuckets),
    creativeApps: finalizeBuckets(creativeBuckets),
  };
}

function computeReductionFactor(baselineRate, candidateRate) {
  const base = Number(baselineRate) || 0;
  const cand = Number(candidateRate) || 0;
  if (base <= 0) return cand <= 0 ? 1 : 0;
  if (cand <= 0) return Infinity;
  return base / cand;
}

/**
 * Compare a baseline Phase 0 report against a candidate report, normalized per
 * second so windows of slightly different durations compare accurately.
 */
function compareProfileReports(baseline, candidate, { targetReduction = DEFAULT_TARGET_REDUCTION } = {}) {
  if (!baseline || !baseline.crateTree || !candidate || !candidate.crateTree) {
    throw new Error('Both baseline and candidate reports must include crateTree metrics.');
  }

  const cpuReduction = computeReductionFactor(
    baseline.crateTree.cpuMsPerSecond,
    candidate.crateTree.cpuMsPerSecond
  );
  const pkgWakeupReduction = computeReductionFactor(
    baseline.crateTree.pkgIdleWakeupsPerSec,
    candidate.crateTree.pkgIdleWakeupsPerSec
  );
  const interruptWakeupReduction = computeReductionFactor(
    baseline.crateTree.interruptWakeupsPerSec,
    candidate.crateTree.interruptWakeupsPerSec
  );

  const allRoles = new Set([
    ...Object.keys(baseline.crateTree.byRole || {}),
    ...Object.keys(candidate.crateTree.byRole || {}),
  ]);
  const roleComparison = {};
  for (const role of [...allRoles].sort()) {
    const b = (baseline.crateTree.byRole && baseline.crateTree.byRole[role]) || { cpuMsPerSecond: 0, cpuPercent: 0, pkgIdleWakeupsPerSec: 0 };
    const c = (candidate.crateTree.byRole && candidate.crateTree.byRole[role]) || { cpuMsPerSecond: 0, cpuPercent: 0, pkgIdleWakeupsPerSec: 0 };
    const factor = computeReductionFactor(b.cpuMsPerSecond, c.cpuMsPerSecond);
    roleComparison[role] = {
      baselineCpuMsPerSec: roundMetric(b.cpuMsPerSecond),
      candidateCpuMsPerSec: roundMetric(c.cpuMsPerSecond),
      baselineCpuPercent: roundMetric(b.cpuPercent),
      candidateCpuPercent: roundMetric(c.cpuPercent),
      reductionFactor: Number.isFinite(factor) ? roundMetric(factor, 2) : null,
      infiniteReduction: factor === Infinity,
    };
  }

  const allSpillover = new Set([
    ...Object.keys(baseline.systemSpillover || {}),
    ...Object.keys(candidate.systemSpillover || {}),
  ]);
  const spilloverComparison = {};
  for (const role of [...allSpillover].sort()) {
    const b = (baseline.systemSpillover && baseline.systemSpillover[role]) || { cpuMsPerSecond: 0, cpuPercent: 0 };
    const c = (candidate.systemSpillover && candidate.systemSpillover[role]) || { cpuMsPerSecond: 0, cpuPercent: 0 };
    spilloverComparison[role] = {
      baselineCpuMsPerSec: roundMetric(b.cpuMsPerSecond),
      candidateCpuMsPerSec: roundMetric(c.cpuMsPerSecond),
      deltaCpuMsPerSec: roundMetric((c.cpuMsPerSecond || 0) - (b.cpuMsPerSecond || 0)),
      baselineCpuPercent: roundMetric(b.cpuPercent),
      candidateCpuPercent: roundMetric(c.cpuPercent),
    };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    targetReduction,
    baselineLabel: baseline.metadata ? baseline.metadata.label : 'baseline',
    candidateLabel: candidate.metadata ? candidate.metadata.label : 'candidate',
    baselineArch: baseline.metadata ? baseline.metadata.arch : 'unknown',
    candidateArch: candidate.metadata ? candidate.metadata.arch : 'unknown',
    crateTree: {
      baselineCpuMsPerSec: roundMetric(baseline.crateTree.cpuMsPerSecond),
      candidateCpuMsPerSec: roundMetric(candidate.crateTree.cpuMsPerSecond),
      baselineCpuPercent: roundMetric(baseline.crateTree.cpuPercent),
      candidateCpuPercent: roundMetric(candidate.crateTree.cpuPercent),
      cpuReductionFactor: Number.isFinite(cpuReduction) ? roundMetric(cpuReduction, 2) : null,
      infiniteCpuReduction: cpuReduction === Infinity,
      baselinePkgIdleWakeupsPerSec: roundMetric(baseline.crateTree.pkgIdleWakeupsPerSec),
      candidatePkgIdleWakeupsPerSec: roundMetric(candidate.crateTree.pkgIdleWakeupsPerSec),
      pkgIdleWakeupReductionFactor: Number.isFinite(pkgWakeupReduction) ? roundMetric(pkgWakeupReduction, 2) : null,
      interruptWakeupReductionFactor: Number.isFinite(interruptWakeupReduction) ? roundMetric(interruptWakeupReduction, 2) : null,
      meetsCpuTarget: cpuReduction >= targetReduction,
    },
    byRole: roleComparison,
    systemSpillover: spilloverComparison,
  };
}

function formatReduction(factor, isInfinite) {
  if (isInfinite) return '∞×';
  if (factor === null || factor === undefined) return 'n/a';
  return `${factor}×`;
}

function formatMarkdownReport(comparison) {
  const ct = comparison.crateTree;
  const lines = [
    `# Crate CPU Profile Comparison (${comparison.baselineLabel} → ${comparison.candidateLabel})`,
    '',
    `- **Target:** ≥ ${comparison.targetReduction}× Crate-tree CPU reduction`,
    `- **Result:** **${ct.meetsCpuTarget ? 'PASS' : 'BELOW TARGET'}** (${formatReduction(ct.cpuReductionFactor, ct.infiniteCpuReduction)} CPU reduction; ${formatReduction(ct.pkgIdleWakeupReductionFactor, false)} pkg-idle wakeup reduction)`,
    `- **Architectures:** baseline \`${comparison.baselineArch}\` vs candidate \`${comparison.candidateArch}\``,
    '',
    '## Crate Process Tree Summary',
    '| Metric | Baseline | Candidate | Reduction |',
    '|---|---:|---:|---:|',
    `| Combined CPU (ms/s) | ${ct.baselineCpuMsPerSec} | ${ct.candidateCpuMsPerSec} | ${formatReduction(ct.cpuReductionFactor, ct.infiniteCpuReduction)} |`,
    `| Combined CPU (%) | ${ct.baselineCpuPercent}% | ${ct.candidateCpuPercent}% | ${formatReduction(ct.cpuReductionFactor, ct.infiniteCpuReduction)} |`,
    `| Pkg-Idle Wakeups (/s) | ${ct.baselinePkgIdleWakeupsPerSec} | ${ct.candidatePkgIdleWakeupsPerSec} | ${formatReduction(ct.pkgIdleWakeupReductionFactor, false)} |`,
    '',
    '## Per-Role Breakdown (Crate Process Tree)',
    '| Role | Baseline (ms/s) | Candidate (ms/s) | Reduction |',
    '|---|---:|---:|---:|',
  ];

  for (const [role, row] of Object.entries(comparison.byRole || {})) {
    lines.push(`| \`${role}\` | ${row.baselineCpuMsPerSec} (${row.baselineCpuPercent}%) | ${row.candidateCpuMsPerSec} (${row.candidateCpuPercent}%) | ${formatReduction(row.reductionFactor, row.infiniteReduction)} |`);
  }

  const spilloverEntries = Object.entries(comparison.systemSpillover || {});
  if (spilloverEntries.length > 0) {
    lines.push(
      '',
      '## macOS System Spillover',
      '| Process | Baseline (ms/s) | Candidate (ms/s) | Delta (ms/s) |',
      '|---|---:|---:|---:|'
    );
    for (const [role, row] of spilloverEntries) {
      const sign = row.deltaCpuMsPerSec > 0 ? '+' : '';
      lines.push(`| \`${role}\` | ${row.baselineCpuMsPerSec} (${row.baselineCpuPercent}%) | ${row.candidateCpuMsPerSec} (${row.candidateCpuPercent}%) | ${sign}${row.deltaCpuMsPerSec} |`);
    }
  }

  return `${lines.join('\n')}\n`;
}

function readGitHeadShort() {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (res.status === 0 && res.stdout) return res.stdout.trim();
  return null;
}

function capturePsSnapshot() {
  const res = spawnSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,pcpu=,time=,rss=,comm='], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) return [];
  return parsePsOutput(res.stdout);
}

function startMacSamplerSession() {
  const child = spawn('/usr/bin/python3', [SAMPLER_SCRIPT_PATH, '--loop'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = [];

  rl.on('line', line => {
    const next = pending.shift();
    if (!next) return;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.error) next.reject(new Error(`Sampler error: ${parsed.error}`));
      else next.resolve(parsed);
    } catch (err) {
      next.reject(err);
    }
  });

  child.on('exit', code => {
    while (pending.length > 0) {
      const next = pending.shift();
      next.reject(new Error(`crate-cpu-sampler.py exited (${code}): ${stderr.trim()}`));
    }
  });

  return {
    scan() {
      return new Promise((resolve, reject) => {
        pending.push({ resolve, reject });
        child.stdin.write('scan\n');
      });
    },
    close() {
      try {
        child.stdin.write('quit\n');
        child.stdin.end();
      } catch (_) {
        // ignore close race
      }
      rl.close();
    },
  };
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function runLiveProfile({
  durationSec = DEFAULT_DURATION_SEC,
  intervalMs = DEFAULT_INTERVAL_MS,
  label = 'live-capture',
  scenario = 'active-watch',
  rootPid = null,
} = {}) {
  if (process.platform !== 'darwin') {
    throw new Error(`Live CPU profiling requires macOS (darwin); current platform is ${process.platform}. Use --compare to analyze saved reports on any OS.`);
  }
  const safeDurationMs = Math.max(1000, Math.round(durationSec * 1000));
  const safeIntervalMs = Math.max(250, Math.round(intervalMs));

  const sampler = startMacSamplerSession();
  const samples = [];
  const psSamples = [];
  const startedAt = Date.now();
  try {
    samples.push(await sampler.scan());
    psSamples.push(capturePsSnapshot());

    while (Date.now() - startedAt < safeDurationMs) {
      const remaining = safeDurationMs - (Date.now() - startedAt);
      await sleep(Math.min(safeIntervalMs, Math.max(100, remaining)));
      samples.push(await sampler.scan());
      psSamples.push(capturePsSnapshot());
    }
  } finally {
    sampler.close();
  }

  return aggregateProfileWindow({
    samples,
    psSamples,
    rootPid,
    metadata: {
      label,
      scenario,
      gitHead: readGitHeadShort(),
    },
  });
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'capture',
    durationSec: DEFAULT_DURATION_SEC,
    intervalMs: DEFAULT_INTERVAL_MS,
    label: 'crate-profile',
    scenario: 'active-watch',
    rootPid: null,
    outPath: null,
    comparePaths: null,
    targetReduction: DEFAULT_TARGET_REDUCTION,
    markdownOutPath: null,
    jsonOutPath: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.mode = 'help';
    } else if (arg === '--compare') {
      opts.mode = 'compare';
      const basePath = argv[i + 1];
      const candPath = argv[i + 2];
      if (!basePath || !candPath) throw new Error('--compare requires <baseline.json> <candidate.json>.');
      opts.comparePaths = [basePath, candPath];
      i += 2;
    } else if (arg === '--duration-sec') {
      opts.durationSec = Number(argv[++i]);
    } else if (arg === '--interval-ms') {
      opts.intervalMs = Number(argv[++i]);
    } else if (arg === '--label') {
      opts.label = String(argv[++i] || '');
    } else if (arg === '--scenario') {
      opts.scenario = String(argv[++i] || '');
    } else if (arg === '--root-pid') {
      opts.rootPid = Number(argv[++i]);
    } else if (arg === '--out') {
      opts.outPath = String(argv[++i] || '');
    } else if (arg === '--target-reduction') {
      opts.targetReduction = Number(argv[++i]);
    } else if (arg === '--markdown-out') {
      opts.markdownOutPath = String(argv[++i] || '');
    } else if (arg === '--json-out') {
      opts.jsonOutPath = String(argv[++i] || '');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isFinite(opts.durationSec) || opts.durationSec <= 0) {
    throw new Error('--duration-sec must be a positive number.');
  }
  if (!Number.isFinite(opts.intervalMs) || opts.intervalMs < 100) {
    throw new Error('--interval-ms must be at least 100.');
  }
  if (opts.rootPid !== null && (!Number.isInteger(opts.rootPid) || opts.rootPid <= 0)) {
    throw new Error('--root-pid must be a positive integer.');
  }
  if (!Number.isFinite(opts.targetReduction) || opts.targetReduction <= 0) {
    throw new Error('--target-reduction must be a positive number.');
  }
  return opts;
}

async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.mode === 'help') {
    process.stdout.write(
      'Usage:\n' +
      '  node scripts/profile-crate-cpu.js [--duration-sec 60] [--interval-ms 1000] [--label name] [--scenario name] [--root-pid PID] [--out file.json]\n' +
      '  node scripts/profile-crate-cpu.js --compare baseline.json candidate.json [--target-reduction 100] [--markdown-out report.md] [--json-out diff.json]\n'
    );
    return 0;
  }

  if (opts.mode === 'compare') {
    const baseline = JSON.parse(fs.readFileSync(opts.comparePaths[0], 'utf8'));
    const candidate = JSON.parse(fs.readFileSync(opts.comparePaths[1], 'utf8'));
    const comparison = compareProfileReports(baseline, candidate, {
      targetReduction: opts.targetReduction,
    });
    const markdown = formatMarkdownReport(comparison);
    if (opts.markdownOutPath) {
      fs.writeFileSync(opts.markdownOutPath, markdown, 'utf8');
    }
    if (opts.jsonOutPath) {
      fs.writeFileSync(opts.jsonOutPath, `${JSON.stringify(comparison, null, 2)}\n`, 'utf8');
    }
    process.stdout.write(markdown);
    return 0;
  }

  const report = await runLiveProfile({
    durationSec: opts.durationSec,
    intervalMs: opts.intervalMs,
    label: opts.label,
    scenario: opts.scenario,
    rootPid: opts.rootPid,
  });
  const payload = `${JSON.stringify(report, null, 2)}\n`;
  if (opts.outPath) {
    fs.writeFileSync(opts.outPath, payload, 'utf8');
  }
  process.stdout.write(payload);
  return 0;
}

if (require.main === module) {
  main().then(
    code => { process.exitCode = code; },
    err => {
      process.stderr.write(`${err && err.message ? err.message : String(err)}\n`);
      process.exitCode = 1;
    }
  );
}

module.exports = {
  SCHEMA_VERSION,
  machTicksToNs,
  nsToMs,
  sanitizeBasename,
  parsePsCpuTimeMs,
  parsePsOutput,
  classifyCrateRole,
  classifySpilloverRole,
  classifyCreativeAppRole,
  selectCrateProcessTree,
  aggregateProfileWindow,
  compareProfileReports,
  formatMarkdownReport,
  parseCliArgs,
  runLiveProfile,
};
