'use strict';
// DIAG PROBE ONLY (fix11, never merge).  Paired arms on the same runner:
//   reread   = the code as it is
//   noreread = only the first import's per-batch check in
//              downloadFigmaAssetsForIngest uses the run guard
//              (CRATE_DIAG_NO_REREAD=1, read only by this probe build)
// Workloads F10K, PENDING-DECISION, LATE-CONFLICT on the JSON fallback and
// on SQLite, 3 repeats, the two arms back to back with their order flipped
// each repeat; then, while time remains, LATE-CONFLICT on SQLite with a
// second stored 10k-row project (the multi-project condition).  Each run is
// an isolated child (tests/diag-10k-child.js).
// Prints DIAG_RUN, DIAG_CHUNK, PARITY and DIAG_SUMMARY lines (JSON after the
// tag).  Fails only if a run wrote no result or the arms' results differ.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHILD = path.join(__dirname, 'diag-10k-child.js');
const REPEATS = Number(process.env.DIAG_REPEATS || 3);
const COUNT = Number(process.env.DIAG_COUNT || 10000);
const BIG_ROWS = Number(process.env.DIAG_BIG_ROWS || 10000);
const BIG_PAIRS = Number(process.env.DIAG_BIG_PAIRS || 2);
const BUDGET_MS = Number(process.env.DIAG_BUDGET_MS || 44 * 60 * 1000);
const CHILD_CAP_MS = Number(process.env.DIAG_CHILD_CAP_MS || 8 * 60 * 1000);
const WORKLOADS = ['F10K', 'PENDING-DECISION', 'LATE-CONFLICT'];
const BACKENDS = ['fallback', 'sqlite'];
const started = Date.now();

const runs = [];
const parityResults = [];

function runChild({ rep, workload, backend, arm, bigRows, order }) {
  const tag = { rep, workload, backend, store: bigRows > 0 ? `${backend}+${bigRows}stored` : backend, arm, order };
  if (Date.now() - started > BUDGET_MS) {
    console.log(`DIAG_RUN ${JSON.stringify({ ...tag, status: 'NOT-RUN', reason: 'budget' })}`);
    return null;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diag10k-run-'));
  const out = path.join(tmp, 'result.json');
  const startedAt = Date.now();
  const child = spawnSync(process.execPath, [CHILD], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: CHILD_CAP_MS,
    env: {
      ...process.env, NODE_TEST_CONTEXT: '', TMPDIR: tmp, CRATE_SFI_BACKEND: backend,
      DIAG_WORKLOAD: workload, DIAG_COUNT: String(COUNT), DIAG_BIG_STORE_ROWS: String(bigRows || 0), DIAG_OUT: out,
      CRATE_DIAG_NO_REREAD: arm === 'noreread' ? '1' : '',
    },
  });
  const childMs = Date.now() - startedAt;
  let record = null;
  try { record = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (_) { record = null; }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  const entry = { ...tag, childMs, exit: child.status, signal: child.signal, record };
  runs.push(entry);
  if (!record) {
    console.log(`DIAG_RUN ${JSON.stringify({ ...tag, status: child.signal ? 'killed-at-cap' : 'no-result', exit: child.status, childMs, stderr: String(child.stderr || '').slice(-1500) })}`);
    return entry;
  }
  const { rows, packaged, manifest, slowChunks, ...rest } = record;
  console.log(`DIAG_RUN ${JSON.stringify({ ...tag, status: record.error ? 'error' : 'ok', childMs, exit: child.status, rowsCount: rows ? rows.length : null, packagedCount: packaged ? packaged.length : null, slowChunkCount: (slowChunks || []).length, ...rest })}`);
  for (const chunk of slowChunks || []) console.log(`DIAG_CHUNK ${JSON.stringify({ ...tag, ...chunk })}`);
  return entry;
}

function compare(rep, workload, store, reread, noreread) {
  const tag = { rep, workload, store };
  if (!reread || !noreread || !reread.record || !noreread.record || reread.record.error || noreread.record.error) {
    console.log(`PARITY ${JSON.stringify({ ...tag, result: 'NOT-COMPARED' })}`);
    parityResults.push({ ...tag, result: 'NOT-COMPARED' });
    return;
  }
  const a = reread.record;
  const b = noreread.record;
  const diffs = [];
  const rowsA = a.rows || [];
  const rowsB = b.rows || [];
  if (rowsA.length !== rowsB.length) diffs.push(`rows ${rowsA.length} vs ${rowsB.length}`);
  for (let i = 0; i < Math.min(rowsA.length, rowsB.length) && diffs.length < 20; i++) {
    for (const field of ['identity', 'origin', 'name', 'page', 'scope']) {
      if (rowsA[i][field] !== rowsB[i][field]) { diffs.push(`row ${i} ${field}`); break; }
    }
  }
  for (const field of ['established', 'pending', 'status']) {
    if ((a.baseline || {})[field] !== (b.baseline || {})[field]) diffs.push(`baseline.${field}`);
  }
  if (a.scanSuccess !== b.scanSuccess) diffs.push('scanSuccess');
  if (a.packageSuccess !== b.packageSuccess) diffs.push('packageSuccess');
  if (JSON.stringify(a.packaged || null) !== JSON.stringify(b.packaged || null)) diffs.push('packaged SHA-256 list');
  if (JSON.stringify(a.manifest || null) !== JSON.stringify(b.manifest || null)) diffs.push('manifest (normalized)');
  const result = diffs.length ? 'DIFF' : 'SAME';
  parityResults.push({ ...tag, result, diffs });
  console.log(`PARITY ${JSON.stringify({ ...tag, result, rows: rowsA.length, packaged: (a.packaged || []).length, diffs })}`);
}

function pair(rep, workload, backend, bigRows) {
  const arms = rep % 2 === 1 ? ['reread', 'noreread'] : ['noreread', 'reread'];
  const byArm = {};
  arms.forEach((arm, index) => { byArm[arm] = runChild({ rep, workload, backend, arm, bigRows, order: index + 1 }); });
  compare(rep, workload, bigRows > 0 ? `${backend}+${bigRows}stored` : backend, byArm.reread, byArm.noreread);
}

const mean = values => (values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length * 10) / 10 : null);

function summaries() {
  const groups = new Map();
  for (const entry of runs) {
    if (!entry.record) continue;
    const key = `${entry.workload}|${entry.store}|${entry.arm}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const [key, entries] of groups) {
    const [workload, store, arm] = key.split('|');
    const phase = (entry, name, field) => (entry.record.phases && entry.record.phases[name] ? entry.record.phases[name][field] : 0);
    const gatedMax = kind => Math.max(0, ...entries.map(entry => (entry.record.gated && entry.record.gated[kind] ? entry.record.gated[kind].max : 0)));
    const summary = {
      workload, store, arm, runs: entries.length,
      gateFails: entries.filter(entry => entry.record.gate === 'FAIL').length,
      max: { stage: gatedMax('stage'), stageIndex: gatedMax('stage-index'), delta: gatedMax('delta'), release: gatedMax('release'), discard: gatedMax('discard') },
      stageMaxPerRun: entries.map(entry => (entry.record.gated && entry.record.gated.stage ? entry.record.gated.stage.max : null)),
      chunksOver60: entries.reduce((sum, entry) => sum + ((entry.record.slowChunks || []).length), 0),
      chunkCountMean: mean(entries.map(entry => entry.record.chunkCount || 0)),
      D: { wallMs: mean(entries.map(e => phase(e, 'D', 'wallMs'))), cpuMs: mean(entries.map(e => phase(e, 'D', 'cpuMs'))), gcMs: mean(entries.map(e => phase(e, 'D', 'gcMs'))), majorGc: mean(entries.map(e => phase(e, 'D', 'majorGc'))) },
      S: { wallMs: mean(entries.map(e => phase(e, 'S', 'wallMs'))), cpuMs: mean(entries.map(e => phase(e, 'S', 'cpuMs'))), gcMs: mean(entries.map(e => phase(e, 'S', 'gcMs'))), majorGc: mean(entries.map(e => phase(e, 'S', 'majorGc'))), heapStartMB: mean(entries.map(e => phase(e, 'S', 'heapStartMB'))) },
      storeGetsD: mean(entries.map(entry => (entry.record.storeGets && entry.record.storeGets.D) || 0)),
      storeGetsAll: mean(entries.map(entry => Object.values(entry.record.storeGets || {}).reduce((a, b) => a + b, 0))),
      gcTotalMs: mean(entries.map(entry => (entry.record.gcTotal ? entry.record.gcTotal.ms : 0))),
      wholeMs: mean(entries.map(entry => entry.record.wholeMs || 0)),
      childMs: mean(entries.map(entry => entry.childMs)),
    };
    console.log(`DIAG_SUMMARY ${JSON.stringify(summary)}`);
  }
}

test('DIAG fix11: reread vs noreread, paired, isolated 10k children (probe only)', { timeout: 56 * 60 * 1000 }, () => {
  for (let rep = 1; rep <= REPEATS; rep++) {
    for (const workload of WORKLOADS) {
      for (const backend of BACKENDS) pair(rep, workload, backend, 0);
    }
  }
  for (let index = 0; index < BIG_PAIRS; index++) pair(index + 1, 'LATE-CONFLICT', 'sqlite', BIG_ROWS);
  summaries();
  const missing = runs.filter(entry => !entry.record || entry.record.error);
  const differing = parityResults.filter(entry => entry.result === 'DIFF');
  console.log(`DIAG_DONE ${JSON.stringify({ runs: runs.length, missing: missing.length, parityDiff: differing.length, elapsedMs: Date.now() - started })}`);
  assert.equal(missing.length, 0, `every run that started wrote a result: ${JSON.stringify(missing.map(entry => [entry.rep, entry.workload, entry.store, entry.arm, entry.exit, entry.signal]))}`);
  assert.equal(differing.length, 0, `the arms produce identical results: ${JSON.stringify(differing)}`);
});
