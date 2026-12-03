'use strict';
// PROBE ONLY. Never merge. Runs on a temporary draft PR on GitHub-hosted macOS
// inside the existing suite (no workflow change). See README.md next to the
// source copy of this file.
//
// PR #385 (PR-4) 10,000-file comparison: the candidate and the base, on the
// SAME runner, interleaved.  Both trees are exact `git archive` copies of
// their commits (so the PR merge ref does not matter), with node_modules
// cloned from this checkout (APFS clone, `cp -c`).  The same fragment is
// appended to each tree's OWN tests/figma-link-per-project.test.js, so each
// tree is driven by its own harness, and the instrumentation sits outside
// the product code:
//   - the harness's in-memory store: every 'projects' write is timed and
//     counted (and its deep-copied write history is off in both trees);
//   - fs.realpathSync.native is counted (one call per row per normalization);
//   - an event-loop sampler (2 ms) gives the longest main-thread block;
//   - the renderer stub's file-state sends ('files:updated'/'files:pending')
//     time the end-of-import refresh (the "tail");
//   - the candidate's own `import write (…)` log lines give its row/floor
//     split (the base has no such lines and no split).
//
// Arms, per repeat (counterbalanced order: base first on odd repeats,
// candidate first on even ones):
//   L250   fresh project, 250 assets imported through Scan Now, both trees
//   L1000  fresh project, 1,000 assets, both trees
//   S10k   a 10,000-row project (seeded identically, see SEED below), then
//          Scan Now imports 25 new assets on top: the per-save cost AT 10k
//          rows, both trees
//   F10k   fresh project, 10,000 assets: candidate only (the base cannot
//          finish this in one CI job; see BASE_F10K_CAP_MS)
// One optional capped base F10k attempt at the end measures a lower bound on
// the base's single main-thread block at 10k.
//
// Output: one COMPARE_10K line per child run, one COMPARE_10K_PARITY line
// per (repeat, arm) with both trees, and COMPARE_10K_SUMMARY lines at the end.
// The probe never judges the ~100 ms gate.  It fails only when the harness
// itself cannot run (setup, a child that wrote no result).

const { test, after } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

// ---- Settings (edit here on the probe branch; CI passes no env) ----
const BASE_SHA = '2177a58fd3441ae629643791a6d51c55172ae3ce'; // origin/v2.4.x (#381 merged)
// PR-4's candidate head.  The coordinator named 56eacf8; the PR-4 worktree
// had moved to 5dd9f67 (round 4b) when this file was written.  Set the head
// the comparison is for before pushing the probe branch.
const CANDIDATE_SHA = process.env.COMPARE_10K_CANDIDATE_SHA || '4ac539f6c0e1a205c3c50f97a57400fafeedc289';
const REPEATS = Number(process.env.COMPARE_10K_REPEATS || 3);
const TOTAL_BUDGET_MS = Number(process.env.COMPARE_10K_BUDGET_MS || 34 * 60 * 1000);
const BASE_F10K_CAP_MS = Number(process.env.COMPARE_10K_BASE_F10K_CAP_MS || 240 * 1000); // 0 = skip
const ARMS = [
  { name: 'L250', mode: 'full', count: 250, extra: 0, trees: ['base', 'cand'], capMs: 5 * 60 * 1000, guessMs: 30 * 1000 },
  { name: 'L1000', mode: 'full', count: 1000, extra: 0, trees: ['base', 'cand'], capMs: 8 * 60 * 1000, guessMs: 150 * 1000 },
  { name: 'S10k', mode: 'steady', count: 10000, extra: 25, trees: ['base', 'cand'], capMs: 8 * 60 * 1000, guessMs: 150 * 1000 },
  { name: 'F10k', mode: 'full', count: 10000, extra: 0, trees: ['cand'], capMs: 10 * 60 * 1000, guessMs: 180 * 1000 },
];

const ROOT = path.resolve(__dirname, '..');
const HARNESS = path.join('tests', 'figma-link-per-project.test.js');
const started = Date.now();
let workRoot = null;

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
  return { status: result.status, signal: result.signal, stdout: result.stdout || '', stderr: result.stderr || '', error: result.error || null };
}

function git(args) {
  return run('git', ['-C', ROOT, ...args]);
}

function short(sha) { return String(sha).slice(0, 7); }

// ---------------------------------------------------------------------------
// The fragment appended to each tree's own harness.  It is never called in
// this file: its source text is written into the private copies.  It uses
// only identifiers that both harness versions define (checked when the
// trees are made).
// ---------------------------------------------------------------------------
function compare10kFragment() {
  test('COMPARE_10K arm', { only: true, timeout: 25 * 60 * 1000 }, async () => {
    const { performance } = require('perf_hooks');
    const MODE = process.env.COMPARE_10K_MODE; // 'full' | 'steady'
    const COUNT = Number(process.env.COMPARE_10K_COUNT);
    const EXTRA = Number(process.env.COMPARE_10K_EXTRA || 0);
    const CAP_MS = Number(process.env.COMPARE_10K_CAP_MS || 20 * 60 * 1000);
    const OUT = process.env.COMPARE_10K_OUT;
    const HB = `${OUT}.hb`;
    assert.ok(MODE === 'full' || MODE === 'steady', 'COMPARE_10K_MODE');
    assert.ok(Number.isSafeInteger(COUNT) && COUNT > 0, 'COMPARE_10K_COUNT');
    assert.ok(typeof OUT === 'string' && OUT.length > 0, 'COMPARE_10K_OUT');

    // ---- Fixture (deterministic names and bytes) ----
    const pad = i => String(i).padStart(5, '0');
    const fixtureAsset = (prefix, label, i) => ({
      url: `https://cdn.figma.example/${prefix}-${pad(i)}.png?sig=SYNTHETIC`,
      nodeId: `${prefix}-node-${pad(i)}`,
      imageRef: `${prefix}-ref-${pad(i)}`,
      name: `${label} ${pad(i)}`,
      format: 'png',
      figmaFileKey: 'FIG22',
      figmaFileName: 'Brand Cloud',
      figmaPageId: '1:1',
      figmaPageName: 'Page One',
    });
    let fetches = 0;
    const serveBytes = async (rawUrl) => {
      fetches += 1;
      const key = String(rawUrl).split('?')[0];
      // A real response arrives in a later turn (as in the 10k test).
      await new Promise(resolve => originalSetTimeout(resolve, 0));
      return { ok: true, status: 200, buffer: async () => Buffer.from(`crate-compare-10k ${key}`), json: async () => ({}) };
    };

    // ---- Instrumentation (identical in both trees) ----
    const probe = {
      measuring: false, phase: 'setup', t0: 0, lastTick: 0, lastHb: 0,
      saves: [], getsSinceSave: 0, realpath: 0, realpathSinceSave: 0, lastSaveAbs: null,
      gaps: [], maxGap: 0, maxGapStartAbs: 0, sends: [], chunkLogs: [], addedTotal: 0, addedAbs: null,
      lineCount: 0, lastLine: 'start', notable: [],
    };
    let samplerOn = false;
    const heartbeat = (force) => {
      const now = Date.now();
      if (!force && now - probe.lastHb < 1000) return;
      probe.lastHb = now;
      try { fs.writeFileSync(HB, JSON.stringify({ wall: now, phase: probe.phase, saves: probe.saves.length, fetches })); } catch (_) {}
    };
    const tick = () => {
      if (!samplerOn) return;
      const now = performance.now();
      const gap = now - probe.lastTick;
      if (probe.measuring) {
        if (gap > probe.maxGap) { probe.maxGap = gap; probe.maxGapStartAbs = probe.lastTick; }
        if (gap > 50 && probe.gaps.length < 5000) probe.gaps.push({ startAbs: probe.lastTick, ms: gap, after: probe.lastLine });
      }
      probe.lastTick = now;
      heartbeat(false);
      originalSetTimeout(tick, 2);
    };
    const startSampler = () => { samplerOn = true; probe.lastTick = performance.now(); originalSetTimeout(tick, 2); };

    const storeObj = fakeStoreInstance;
    const protoGet = Object.getPrototypeOf(storeObj).get;
    storeObj.get = function compareGet(key, fallback) {
      if (key === 'projects' && probe.measuring) probe.getsSinceSave += 1;
      return protoGet.call(this, key, fallback);
    };
    // The harness's set without its deep-copied history (the candidate's
    // harness turns that history off for its 10k test; the base's cannot).
    storeObj.set = function compareSet(key, value) {
      if (typeof key === 'object' && key !== null) { Object.assign(this.data, key); return; }
      const parts = String(key).split('.');
      let cur = this.data;
      for (let i = 0; i < parts.length - 1; i++) {
        if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = value;
      if (key === 'projects' && probe.measuring) {
        const now = performance.now();
        const since = Math.max(probe.lastSaveAbs === null ? -Infinity : probe.lastSaveAbs, probe.lastTick);
        probe.saves.push({ abs: now, ms: now - since, reads: probe.getsSinceSave, realpaths: probe.realpathSinceSave, realpathCum: probe.realpath });
        probe.lastSaveAbs = now;
        probe.getsSinceSave = 0;
        probe.realpathSinceSave = 0;
      }
    };
    const realNative = fs.realpathSync.native;
    fs.realpathSync.native = function countedRealpathNative(...args) {
      if (probe.measuring) { probe.realpath += 1; probe.realpathSinceSave += 1; }
      return realNative.apply(this, args);
    };
    let projectId = null;
    const wc = existingRendererWindow.webContents;
    const originalSend = wc.send;
    wc.send = function compareSend(channel, data) {
      if (probe.measuring && (channel === 'files:updated' || channel === 'files:pending') && data && data.projectId === projectId) {
        probe.sends.push({ channel, abs: performance.now(), turnStartAbs: probe.lastTick, realpathCum: probe.realpath });
      }
      return originalSend.call(this, channel, data);
    };
    const originalConsole = { log: console.log, warn: console.warn, error: console.error };
    const onLine = (...args) => {
      const line = args.map(arg => String(arg)).join(' ');
      probe.lineCount += 1;
      probe.lastLine = line.slice(0, 90);
      let match = /import write \(([^)]*)\): added=(\d+) items=(\d+) ms=(\d+) rowsMs=(\d+)/.exec(line);
      if (match && probe.measuring) {
        probe.chunkLogs.push({ added: Number(match[2]), items: Number(match[3]), ms: Number(match[4]), rowsMs: Number(match[5]) });
      }
      match = /Added (\d+) Figma assets/.exec(line);
      if (match) { probe.addedTotal += Number(match[1]); probe.addedAbs = performance.now(); }
      if (/error|fail|warn/i.test(line) && probe.notable.length < 20) probe.notable.push(line.slice(0, 160));
    };
    console.log = onLine;
    console.warn = onLine;
    console.error = onLine;

    const percentile = (values, p) => {
      if (values.length === 0) return null;
      const sorted = [...values].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5))];
    };
    const round = value => (value === null || value === undefined ? null : Math.round(value));

    // One Scan Now; waits for its tail ("Added N" and the file-state send
    // after it) without reading the projects meanwhile.
    async function runImport(expectedAdded, capMs, measure) {
      probe.addedTotal = 0;
      probe.addedAbs = null;
      if (measure) {
        Object.assign(probe, { saves: [], getsSinceSave: 0, realpath: 0, realpathSinceSave: 0, lastSaveAbs: null, gaps: [], maxGap: 0, sends: [], chunkLogs: [] });
        probe.t0 = performance.now();
        probe.measuring = true;
        probe.phase = 'measuring';
      }
      fetches = 0;
      const cpuStart = process.cpuUsage();
      const startAbs = performance.now();
      let settled = false;
      let scanResult = null;
      const scanPromise = callIpc('figma:scan-project', projectId)
        .then(result => { scanResult = result; }, error => { scanResult = { success: false, error: String((error && error.message) || error).slice(0, 200) }; })
        .finally(() => { settled = true; });
      const deadline = startAbs + capMs;
      let timedOut = true;
      while (performance.now() < deadline) {
        const now = performance.now();
        if (settled && scanResult && scanResult.success === false) { timedOut = false; break; }
        // In the harness the file-state send is synchronous (the delta
        // bridge coalesces only under Electron), and both trees make it just
        // before logging "Added N", so "Added N" marks the end of the tail.
        if (settled && probe.addedTotal >= expectedAdded) { timedOut = false; break; }
        const lastActivity = Math.max(probe.lastSaveAbs || 0, probe.addedAbs || 0, startAbs);
        if (settled && now - lastActivity > 20000) { timedOut = false; break; }
        await new Promise(resolve => originalSetTimeout(resolve, 50));
      }
      await new Promise(resolve => originalSetTimeout(resolve, 1000));
      const endAbs = performance.now();
      const cpu = process.cpuUsage(cpuStart);
      probe.measuring = false;
      probe.phase = 'after';
      if (settled) await scanPromise;
      return { timedOut, settled, scanResult, startAbs, endAbs, cpuMs: (cpu.user + cpu.system) / 1000 };
    }

    function metrics(runInfo, expectedAdded) {
      const saves = probe.saves;
      const saveMs = saves.map(save => save.ms);
      const lastSave = saves.length ? saves[saves.length - 1] : null;
      // The tail: the last file-state send at or before "Added N" (the
      // end-of-import refresh).  tailMs is the work from the later of its
      // turn start and the last store write to the send; tailRealpaths counts
      // the realpath calls in it; tailTurnMs is the whole event-loop turn that
      // holds it (which on the base also holds every row write).
      let tailSend = null;
      if (probe.addedAbs !== null) {
        const before = probe.sends.filter(send => send.abs <= probe.addedAbs);
        tailSend = before.length ? before[before.length - 1] : (probe.sends.find(send => send.abs > probe.addedAbs) || null);
      }
      let tailMs = null;
      let tailRealpaths = null;
      let tailTurnMs = null;
      if (tailSend) {
        const savesBefore = saves.filter(save => save.abs <= tailSend.abs);
        const lastBefore = savesBefore.length ? savesBefore[savesBefore.length - 1] : null;
        tailMs = tailSend.abs - Math.max(lastBefore ? lastBefore.abs : -Infinity, tailSend.turnStartAbs);
        tailRealpaths = tailSend.realpathCum - (lastBefore ? lastBefore.realpathCum : 0);
        const holding = probe.gaps.find(gap => gap.startAbs <= tailSend.abs && tailSend.abs <= gap.startAbs + gap.ms);
        tailTurnMs = holding ? holding.ms : '<=50';
      }
      const longestGap = probe.gaps.reduce((best, gap) => (!best || gap.ms > best.ms ? gap : best), null);
      const savesIn = gap => (gap ? saves.filter(save => save.abs >= gap.startAbs && save.abs <= gap.startAbs + gap.ms).length : 0);
      const chunks = probe.chunkLogs;
      const floors = chunks.map(chunk => chunk.ms - chunk.rowsMs);
      return {
        status: runInfo.timedOut ? 'timed-out' : (runInfo.scanResult && runInfo.scanResult.success === false ? 'scan-failed' : 'ok'),
        scanError: runInfo.scanResult && runInfo.scanResult.success === false ? String(runInfo.scanResult.error || '').slice(0, 160) : null,
        expectedAdded,
        added: probe.addedTotal,
        fetches,
        saves: saves.length,
        saveMaxMs: round(saveMs.length ? Math.max(...saveMs) : null),
        saveP50Ms: round(percentile(saveMs, 0.5)),
        saveP95Ms: round(percentile(saveMs, 0.95)),
        saveSumMs: round(saveMs.reduce((sum, ms) => sum + ms, 0)),
        readsPerSaveMax: saves.length ? Math.max(...saves.map(save => save.reads)) : null,
        realpathPerSaveP50: percentile(saves.map(save => save.realpaths), 0.5),
        realpathPerSaveMax: saves.length ? Math.max(...saves.map(save => save.realpaths)) : null,
        realpathTotal: probe.realpath,
        chunks: chunks.length,
        maxChunkMs: chunks.length ? Math.max(...chunks.map(chunk => chunk.ms)) : null,
        maxRowsMs: chunks.length ? Math.max(...chunks.map(chunk => chunk.rowsMs)) : null,
        floorMs: chunks.length ? { min: percentile(floors, 0), median: percentile(floors, 0.5), max: percentile(floors, 1) } : null,
        longestTurnMs: round(probe.maxGap),
        longestTurnSaves: savesIn(longestGap),
        longestTurnAfter: longestGap ? longestGap.after : null,
        tailMs: round(tailMs),
        tailRealpaths,
        tailTurnMs: typeof tailTurnMs === 'number' ? round(tailTurnMs) : tailTurnMs,
        importWallMs: round((probe.addedAbs !== null ? probe.addedAbs : (lastSave ? lastSave.abs : runInfo.endAbs)) - runInfo.startAbs),
        totalWallMs: round((tailSend ? tailSend.abs : (lastSave ? lastSave.abs : runInfo.endAbs)) - runInfo.startAbs),
        cpuMs: round(runInfo.cpuMs),
        gapsOver100: probe.gaps.filter(gap => gap.ms > 100).length,
        gapsOver1000: probe.gaps.filter(gap => gap.ms > 1000).length,
        notable: probe.notable.slice(0, 10),
      };
    }

    function parityDigest() {
      const project = (fakeStoreInstance.data.projects || []).find(item => item && item.id === projectId) || {};
      const cacheDir = projectCacheDir('figma-assets', projectId);
      const rows = (project.files || []).filter(file => file && file.source === 'figma-auto').map(file => ({
        id: file.figmaAssetDedupKey || null,
        origin: file.assetOrigin === undefined ? null : file.assetOrigin,
        name: file.name || null,
        local: typeof file.path === 'string' ? path.relative(cacheDir, file.path) : null,
        ext: file.ext || null,
        page: file.figmaPageId || null,
        scope: file.figmaScopeMode || null,
        baselineSourcePath: Object.prototype.hasOwnProperty.call(file, 'assetBaselineSourcePath'),
        keys: Object.keys(file).sort().join(','),
      })).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const countBy = (values, keyOf) => values.reduce((acc, value) => { const key = keyOf(value) || 'none'; acc[key] = (acc[key] || 0) + 1; return acc; }, {});
      const provenance = project.provenance || {};
      return {
        project: {
          files: (project.files || []).length,
          pendingFiles: (project.pendingFiles || []).length,
          figmaAuto: rows.length,
          figmaAssetBaselineEstablishedAt: Number.isSafeInteger(project.figmaAssetBaselineEstablishedAt),
          figmaAssetBaselinePendingAt: Number.isSafeInteger(project.figmaAssetBaselinePendingAt),
          assetBaselineStatus: (project.assetBaseline && project.assetBaseline.status) || null,
          assetBaselineDecision: (project.assetBaseline && project.assetBaseline.decision) || null,
          excludedAssetKeys: (project.excludedAssetKeys || []).length,
          provenanceNodes: countBy(Object.values(provenance.nodes || {}), node => node && node.type),
          provenanceEdges: countBy(Object.values(provenance.edges || {}), edge => edge && edge.relationType),
        },
        rows,
      };
    }

    // Over a few seconds means other tests ran first (the filter did not apply).
    const result = { mode: MODE, count: COUNT, extra: EXTRA, node: process.version, fragmentStartUptimeS: Math.round(process.uptime()) };
    try {
      startSampler();
      heartbeat(true);
      const project = await createLinkedFigmaProject('Compare 10k');
      projectId = project.id;
      await callIpc('projects:set-existing-assets-decision', projectId, 'include');
      await new Promise(resolve => originalSetTimeout(resolve, 200));
      fetchHandler = serveBytes;
      let expected;
      if (MODE === 'steady') {
        // SEED: one real import (the cache folder, its modes and the
        // baseline), then COUNT rows in this tree's own row shape (a copy of
        // the real row with its identity fields replaced) and their cache
        // files, then a second real import so every seeded row goes through
        // this tree's own normalization before anything is measured.
        probe.phase = 'warm-1';
        nextFigmaScanResult = figmaScanResult([fixtureAsset('warm', 'Warm', 0)], [LANE_SCOPE_ENTRY]);
        const warm1 = await runImport(1, 120000, false);
        assert.ok(!warm1.timedOut && probe.addedTotal === 1, `warm-1 import (added ${probe.addedTotal})`);
        const stored = fakeStoreInstance.data.projects.find(item => item && item.id === projectId);
        const template = stored.files.find(file => file && file.source === 'figma-auto' && /warm-ref-00000/.test(String(file.figmaAssetDedupKey)));
        assert.ok(template, 'the warm row is stored');
        const cacheDir = path.dirname(template.path);
        const mode = fs.statSync(template.path).mode & 0o777;
        probe.phase = 'seeding';
        for (let i = 0; i < COUNT; i++) {
          const fileName = `Brand_Cloud_Seed_${pad(i)}.png`;
          const filePath = path.join(cacheDir, fileName);
          fs.writeFileSync(filePath, `crate-compare-10k-seed ${pad(i)}`, { mode });
          fs.chmodSync(filePath, mode);
          const row = { ...template, path: filePath, name: fileName, figmaAssetIdentity: `seed-ref-${pad(i)}`,
            figmaAssetKey: `seed-ref-${pad(i)}`, figmaAssetDedupKey: `FIG22:seed-ref-${pad(i)}` };
          if (Object.prototype.hasOwnProperty.call(template, 'id')) row.id = `compare-seed-${pad(i)}`;
          stored.files.push(row);
        }
        probe.phase = 'warm-2';
        nextFigmaScanResult = figmaScanResult([fixtureAsset('warm', 'Warm', 0), fixtureAsset('warm', 'Warm', 1)], [LANE_SCOPE_ENTRY]);
        const warm2 = await runImport(1, 600000, false);
        assert.ok(!warm2.timedOut && probe.addedTotal === 1, `warm-2 import (added ${probe.addedTotal})`);
        const afterWarm = fakeStoreInstance.data.projects.find(item => item && item.id === projectId);
        result.seededRowsAfterWarm = afterWarm.files.filter(file => /seed-ref-/.test(String(file && file.figmaAssetDedupKey))).length;
        nextFigmaScanResult = figmaScanResult([
          fixtureAsset('warm', 'Warm', 0), fixtureAsset('warm', 'Warm', 1),
          ...Array.from({ length: EXTRA }, (_, i) => fixtureAsset('cmp', 'Cmp', i)),
        ], [LANE_SCOPE_ENTRY]);
        expected = EXTRA;
      } else {
        nextFigmaScanResult = figmaScanResult(Array.from({ length: COUNT }, (_, i) => fixtureAsset('cmp', 'Cmp', i)), [LANE_SCOPE_ENTRY]);
        expected = COUNT;
      }
      const runInfo = await runImport(expected, CAP_MS, true);
      result.metrics = metrics(runInfo, expected);
      result.parity = parityDigest();
      result.viewFigmaAuto = figmaAutoCount(await projectById(projectId));
    } finally {
      samplerOn = false;
      probe.measuring = false;
      console.log = originalConsole.log;
      console.warn = originalConsole.warn;
      console.error = originalConsole.error;
      fs.realpathSync.native = realNative;
      wc.send = originalSend;
      delete storeObj.get;
      delete storeObj.set;
      fs.writeFileSync(OUT, JSON.stringify(result));
    }
  });
}

// Identifiers the fragment needs from the harness, checked in each tree.
const HARNESS_ANCHORS = [
  'let fakeStoreInstance', 'const existingRendererWindow', 'const originalSetTimeout', 'function projectCacheDir(',
  'async function createLinkedFigmaProject(', 'function figmaScanResult(', 'const LANE_SCOPE_ENTRY', 'let fetchHandler',
  'let nextFigmaScanResult', 'const callIpc', 'function figmaAutoCount(', 'async function projectById(',
  "'projects:set-existing-assets-decision'", "require('./bounded-assert')",
];

function makeTree(label, sha) {
  const dir = path.join(workRoot, label);
  fs.mkdirSync(dir);
  const tar = path.join(workRoot, `${label}.tar`);
  const archived = git(['archive', '--format=tar', '-o', tar, sha]);
  assert.equal(archived.status, 0, `git archive ${short(sha)}: ${archived.stderr.slice(0, 300)}`);
  const extracted = run('/usr/bin/tar', ['-xf', tar, '-C', dir]);
  assert.equal(extracted.status, 0, `extract ${label}: ${extracted.stderr.slice(0, 300)}`);
  fs.rmSync(tar, { force: true });
  const cloned = run('/bin/cp', ['-cR', path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules')]);
  assert.equal(cloned.status, 0, `clone node_modules into ${label}: ${cloned.stderr.slice(0, 300)}`);
  const harnessPath = path.join(dir, HARNESS);
  const source = fs.readFileSync(harnessPath, 'utf8');
  const missing = HARNESS_ANCHORS.filter(anchor => !source.includes(anchor));
  assert.deepEqual(missing, [], `${label} harness anchors`);
  assert.equal(source.includes('COMPARE_10K arm'), false, `${label} harness has no fragment yet`);
  fs.appendFileSync(harnessPath, `\n\n// ---- COMPARE_10K probe fragment (private copy only) ----\n;(${compare10kFragment.toString()})();\n`);
  return dir;
}

const results = [];
const durations = new Map();

function runChild(treeLabel, arm, rep, capMs = arm.capMs, spawnTimeoutMs = capMs + 3 * 60 * 1000) {
  const dir = treeLabel === 'base' ? path.join(workRoot, 'base') : path.join(workRoot, 'cand');
  const runId = `${rep}-${arm.name}-${treeLabel}`;
  const out = path.join(workRoot, `out-${runId}.json`);
  const tmp = path.join(workRoot, `tmp-${runId}`);
  fs.mkdirSync(tmp, { mode: 0o700 });
  const env = { ...process.env, TMPDIR: tmp, COMPARE_10K_MODE: arm.mode, COMPARE_10K_COUNT: String(arm.count),
    COMPARE_10K_EXTRA: String(arm.extra), COMPARE_10K_CAP_MS: String(capMs), COMPARE_10K_OUT: out };
  delete env.NODE_TEST_CONTEXT;
  const load1 = os.loadavg()[0].toFixed(2);
  const childStarted = Date.now();
  // One process (the harness file run directly), so a cap kills it whole.
  const child = run(process.execPath, ['--test-only', '--test-name-pattern=^COMPARE_10K arm$', HARNESS], {
    cwd: dir, env, timeout: spawnTimeoutMs, killSignal: 'SIGTERM', maxBuffer: 256 * 1024 * 1024,
  });
  const childMs = Date.now() - childStarted;
  durations.set(`${arm.name}-${treeLabel}`, childMs);
  let record = null;
  try { record = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (_) { record = null; }
  let heartbeat = null;
  try { heartbeat = JSON.parse(fs.readFileSync(`${out}.hb`, 'utf8')); } catch (_) { heartbeat = null; }
  fs.rmSync(tmp, { recursive: true, force: true });
  const entry = { rep, arm: arm.name, tree: treeLabel, sha: treeLabel === 'base' ? BASE_SHA : CANDIDATE_SHA, load1, childMs,
    exit: child.status, signal: child.signal, killed: Boolean(child.error && child.error.code === 'ETIMEDOUT') || child.signal === 'SIGTERM',
    record, heartbeat, killWall: Date.now() };
  results.push(entry);
  const m = record && record.metrics;
  const f = value => (value === null || value === undefined ? 'n/a' : value);
  if (m) {
    console.log(`COMPARE_10K rep=${rep} arm=${arm.name} tree=${treeLabel} sha=${short(entry.sha)} status=${m.status} exit=${child.status} ` +
      `count=${arm.count}${arm.extra ? `+${arm.extra}` : ''} added=${m.added}/${m.expectedAdded} fetches=${m.fetches} ` +
      `saves=${m.saves} saveMaxMs=${f(m.saveMaxMs)} saveP50Ms=${f(m.saveP50Ms)} saveP95Ms=${f(m.saveP95Ms)} saveSumMs=${f(m.saveSumMs)} ` +
      `readsPerSaveMax=${f(m.readsPerSaveMax)} realpathPerSave(p50/max)=${f(m.realpathPerSaveP50)}/${f(m.realpathPerSaveMax)} realpathTotal=${m.realpathTotal} ` +
      `chunks=${m.chunks || 'n/a'} maxChunkMs=${f(m.maxChunkMs)} maxRowsMs=${f(m.maxRowsMs)} ` +
      `floorMs(min/median/max)=${m.floorMs ? `${m.floorMs.min}/${m.floorMs.median}/${m.floorMs.max}` : 'n/a'} ` +
      `longestTurnMs=${f(m.longestTurnMs)} longestTurnSaves=${m.longestTurnSaves} tailMs=${f(m.tailMs)} tailRealpaths=${f(m.tailRealpaths)} tailTurnMs=${f(m.tailTurnMs)} ` +
      `importWallMs=${f(m.importWallMs)} totalWallMs=${f(m.totalWallMs)} cpuMs=${f(m.cpuMs)} gapsOver100=${m.gapsOver100} gapsOver1000=${m.gapsOver1000} ` +
      `seededRowsAfterWarm=${f(record.seededRowsAfterWarm)} viewFigmaAuto=${f(record.viewFigmaAuto)} fragmentStartUptimeS=${f(record.fragmentStartUptimeS)} load1=${load1} childMs=${childMs}`);
    if (m.notable.length) console.log(`COMPARE_10K_NOTES rep=${rep} arm=${arm.name} tree=${treeLabel} ${JSON.stringify(m.notable)}`);
  } else {
    const blockAtLeastMs = heartbeat && entry.killed ? entry.killWall - heartbeat.wall : null;
    console.log(`COMPARE_10K rep=${rep} arm=${arm.name} tree=${treeLabel} sha=${short(entry.sha)} status=${entry.killed ? 'killed-at-cap' : 'no-result'} ` +
      `exit=${child.status} signal=${child.signal} capMs=${capMs} lastHeartbeatPhase=${heartbeat ? heartbeat.phase : 'n/a'} ` +
      `savesAtLastHeartbeat=${heartbeat ? heartbeat.saves : 'n/a'} fetchesAtLastHeartbeat=${heartbeat ? heartbeat.fetches : 'n/a'} mainThreadBlockAtKillMs>=${f(blockAtLeastMs)} load1=${load1} childMs=${childMs} ` +
      `stderr=${JSON.stringify(child.stderr.slice(-400))}`);
  }
  return entry;
}

function compareParity(rep, arm, base, cand) {
  if (!base || !cand || !base.record || !cand.record || !base.record.parity || !cand.record.parity) {
    console.log(`COMPARE_10K_PARITY rep=${rep} arm=${arm.name} result=NOT-COMPARED`);
    return 'not-compared';
  }
  const a = base.record.parity;
  const b = cand.record.parity;
  const byId = rows => new Map(rows.map(row => [row.id, row]));
  const mapA = byId(a.rows);
  const mapB = byId(b.rows);
  const onlyBase = [...mapA.keys()].filter(id => !mapB.has(id));
  const onlyCand = [...mapB.keys()].filter(id => !mapA.has(id));
  const fieldDiffs = { origin: [], name: [], local: [], ext: [], page: [], scope: [], baselineSourcePath: [], keys: [] };
  for (const [id, rowA] of mapA) {
    const rowB = mapB.get(id);
    if (!rowB) continue;
    for (const field of Object.keys(fieldDiffs)) {
      if (rowA[field] !== rowB[field]) fieldDiffs[field].push({ id, base: rowA[field], cand: rowB[field] });
    }
  }
  const projectDiffs = Object.keys({ ...a.project, ...b.project })
    .filter(key => JSON.stringify(a.project[key]) !== JSON.stringify(b.project[key]))
    .map(key => ({ key, base: a.project[key], cand: b.project[key] }));
  const duplicateIds = (a.rows.length - mapA.size) + (b.rows.length - mapB.size);
  const same = onlyBase.length === 0 && onlyCand.length === 0 && duplicateIds === 0 && a.rows.length === b.rows.length &&
    Object.values(fieldDiffs).every(list => list.length === 0) && projectDiffs.length === 0;
  console.log(`COMPARE_10K_PARITY rep=${rep} arm=${arm.name} result=${same ? 'SAME' : 'DIFF'} rowsBase=${a.rows.length} rowsCand=${b.rows.length} ` +
    `onlyBase=${onlyBase.length} onlyCand=${onlyCand.length} duplicateIds=${duplicateIds} ` +
    Object.entries(fieldDiffs).map(([field, list]) => `${field}Diff=${list.length}`).join(' ') +
    ` projectDiffs=${JSON.stringify(projectDiffs)} ` +
    `examples=${JSON.stringify({ onlyBase: onlyBase.slice(0, 3), onlyCand: onlyCand.slice(0, 3),
      fields: Object.fromEntries(Object.entries(fieldDiffs).filter(([, list]) => list.length).map(([field, list]) => [field, list.slice(0, 2)])) })}`);
  return same ? 'same' : 'diff';
}

function summarize() {
  const stat = values => {
    const list = values.filter(value => Number.isFinite(value)).sort((x, y) => x - y);
    if (!list.length) return 'n/a';
    return `${list[0]}/${list[Math.floor((list.length - 1) / 2)]}/${list[list.length - 1]}`;
  };
  for (const arm of ARMS) {
    for (const tree of ['base', 'cand']) {
      const runs = results.filter(entry => entry.arm === arm.name && entry.tree === tree && entry.rep > 0 && entry.record && entry.record.metrics);
      if (!runs.length) continue;
      const pick = key => runs.map(entry => entry.record.metrics[key]);
      console.log(`COMPARE_10K_SUMMARY arm=${arm.name} tree=${tree} sha=${short(tree === 'base' ? BASE_SHA : CANDIDATE_SHA)} runs=${runs.length} ` +
        `(min/median/max) saveMaxMs=${stat(pick('saveMaxMs'))} saveP50Ms=${stat(pick('saveP50Ms'))} saves=${stat(pick('saves'))} ` +
        `maxChunkMs=${stat(pick('maxChunkMs'))} maxRowsMs=${stat(pick('maxRowsMs'))} floorMaxMs=${stat(runs.map(entry => entry.record.metrics.floorMs && entry.record.metrics.floorMs.max))} ` +
        `longestTurnMs=${stat(pick('longestTurnMs'))} tailMs=${stat(pick('tailMs'))} totalWallMs=${stat(pick('totalWallMs'))} cpuMs=${stat(pick('cpuMs'))} ` +
        `realpathTotal=${stat(pick('realpathTotal'))}`);
    }
  }
}

test('COMPARE_10K: PR-4 candidate against its base on the same runner, interleaved (probe only)', { timeout: 56 * 60 * 1000 }, (t) => {
  // ---- Preflight ----
  for (const sha of [BASE_SHA, CANDIDATE_SHA]) {
    assert.equal(git(['cat-file', '-e', `${sha}^{commit}`]).status, 0, `commit ${short(sha)} is in this checkout (fetch-depth 0)`);
  }
  assert.equal(git(['merge-base', '--is-ancestor', BASE_SHA, CANDIDATE_SHA]).status, 0, 'the base is an ancestor of the candidate');
  const lock = sha => git(['rev-parse', `${sha}:package-lock.json`]).stdout.trim();
  assert.equal(lock(BASE_SHA), lock('HEAD'), 'the base lockfile equals this checkout\'s (node_modules is shared)');
  assert.equal(lock(CANDIDATE_SHA), lock('HEAD'), 'the candidate lockfile equals this checkout\'s');
  workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-cmp10k-'));
  makeTree('base', BASE_SHA);
  makeTree('cand', CANDIDATE_SHA);
  console.log(`COMPARE_10K_SETUP head=${short(git(['rev-parse', 'HEAD']).stdout.trim())} base=${BASE_SHA} candidate=${CANDIDATE_SHA} ` +
    `node=${process.version} platform=${process.platform}/${process.arch} cpus=${os.cpus().length} memGB=${(os.totalmem() / 2 ** 30).toFixed(1)} ` +
    `load=${os.loadavg().map(value => value.toFixed(2)).join(',')} repeats=${REPEATS} budgetMs=${TOTAL_BUDGET_MS} setupMs=${Date.now() - started}`);

  // ---- Interleaved repeats ----
  const parity = [];
  for (let rep = 1; rep <= REPEATS; rep++) {
    for (const arm of ARMS) {
      const order = arm.trees.length === 2 ? (rep % 2 === 1 ? ['base', 'cand'] : ['cand', 'base']) : arm.trees;
      const predicted = order.reduce((sum, tree) => sum + (durations.get(`${arm.name}-${tree}`) || arm.guessMs), 0);
      if (Date.now() - started + predicted > TOTAL_BUDGET_MS) {
        console.log(`COMPARE_10K rep=${rep} arm=${arm.name} status=NOT-RUN reason=budget elapsedMs=${Date.now() - started} predictedMs=${predicted}`);
        continue;
      }
      const ran = {};
      for (const tree of order) ran[tree] = runChild(tree, arm, rep);
      if (arm.trees.length === 2) parity.push(compareParity(rep, arm, ran.base, ran.cand));
    }
  }

  // ---- One capped base attempt at the full 10k (lower bound only) ----
  if (BASE_F10K_CAP_MS > 0) {
    const arm = ARMS.find(item => item.name === 'F10k');
    // The kill comes at the cap itself (the base's commit is one synchronous
    // turn, so the fragment's own wait cannot end it).
    if (Date.now() - started + BASE_F10K_CAP_MS + 60 * 1000 <= 40 * 60 * 1000) {
      runChild('base', arm, 0, 2 * BASE_F10K_CAP_MS, BASE_F10K_CAP_MS);
    } else {
      console.log('COMPARE_10K rep=0 arm=F10k tree=base status=NOT-RUN reason=budget');
    }
  }

  summarize();
  console.log(`COMPARE_10K_SUMMARY_PARITY compared=${parity.length} same=${parity.filter(value => value === 'same').length} ` +
    `diff=${parity.filter(value => value === 'diff').length} notCompared=${parity.filter(value => value === 'not-compared').length} ` +
    `elapsedMs=${Date.now() - started}`);
  // Harness integrity only: every run that was started either wrote a result
  // or was the capped base attempt.  Measured values are never judged here.
  const broken = results.filter(entry => entry.rep > 0 && !(entry.record && entry.record.metrics));
  assert.deepEqual(broken.map(entry => `${entry.rep}-${entry.arm}-${entry.tree} exit=${entry.exit} signal=${entry.signal}`), [],
    'every interleaved run wrote a result');
});

after(() => {
  if (workRoot) fs.rmSync(workRoot, { recursive: true, force: true });
});
