'use strict';
// DIAG PROBE ONLY (fix11, never merge).  One isolated run of one workload on
// one store and one arm, started by tests/diag-10k.test.js.  Synthetic
// fixtures only.  Writes one JSON result to DIAG_OUT.
//   DIAG_WORKLOAD        F10K | PENDING-DECISION | LATE-CONFLICT
//   CRATE_SFI_BACKEND    fallback | sqlite
//   CRATE_DIAG_NO_REREAD '1' = the 'noreread' arm (main.js reads it)
//   DIAG_BIG_STORE_ROWS  >0: a second, non-importing stored project with that
//                        many synthetic rows (the multi-project condition)
process.env.CRATE_SFI_ALLOW_BASE = '1';
const { PerformanceObserver, performance } = require('perf_hooks');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const WORKLOAD = process.env.DIAG_WORKLOAD || 'F10K';
const COUNT = Number(process.env.DIAG_COUNT || 10000);
const BIG_ROWS = Number(process.env.DIAG_BIG_STORE_ROWS || 0);
const OUT = process.env.DIAG_OUT || null;
const ARM = process.env.CRATE_DIAG_NO_REREAD === '1' ? 'noreread' : 'reread';
const GATE_MS = 100;
const CHUNK_REPORT_MS = 60;

// GC events for the whole child (attributed to phases afterwards).
const gc = [];
const takeGc = list => {
  for (const entry of list.getEntries()) gc.push({ start: entry.startTime, ms: entry.duration, kind: entry.detail ? entry.detail.kind : entry.kind });
};
const observer = new PerformanceObserver(takeGc);
observer.observe({ entryTypes: ['gc'] });

// Phase marks and staging telemetry (main.js reads these globals).
globalThis.__crateDiag = { marks: [], phase: 'setup' };
globalThis.__crateStageProbe = { chunks: [], current: null };

const h = require('./figma-sfi-harness');

// SQLite store: every get('projects') parses every stored project.
const storeGets = {};
try {
  const { CrateSqliteStore } = require('../parsers/sqlite-store');
  const originalGet = CrateSqliteStore.prototype.get;
  CrateSqliteStore.prototype.get = function diagCountedGet(key, ...rest) {
    if (key === 'projects') {
      const phase = (globalThis.__crateDiag && globalThis.__crateDiag.phase) || 'other';
      storeGets[phase] = (storeGets[phase] || 0) + 1;
    }
    return originalGet.call(this, key, ...rest);
  };
} catch (_) { /* fallback store only */ }

const result = {
  workload: WORKLOAD, backend: h.SFI_BACKEND, store: BIG_ROWS > 0 ? `${h.SFI_BACKEND}+${BIG_ROWS}stored` : h.SFI_BACKEND,
  arm: ARM, count: COUNT, bigRows: BIG_ROWS,
};
const lines = [];
const original = console.log;
console.log = (...args) => {
  const line = args.map(String).join(' ');
  if (line.includes('(first-import)')) lines.push(line);
  else if (!line.includes('[crate]')) original(...args);
};

function manualMark(label) {
  const cpu = process.cpuUsage();
  const memory = process.memoryUsage();
  globalThis.__crateDiag.marks.push({ runId: null, label, at: performance.now(), cpuUs: cpu.user + cpu.system, heapUsed: memory.heapUsed, rss: memory.rss });
  globalThis.__crateDiag.phase = label;
}

function installFetch() {
  h.setFetchHandler(async (rawUrl) => {
    const key = String(rawUrl).split('?')[0];
    return { ok: true, status: 200, buffer: async () => Buffer.from(`synthetic ${key}`), json: async () => ({}) };
  });
}

const assets = (fileKey, count) => Array.from({ length: count }, (_, index) => h.sfiAsset(fileKey, index));

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

const VOLATILE = /(At|Time|time|Date|date|Ms|ms|Id|id|uuid|Uuid|path|Path|token|Token|sessionId)$/;
function normalizeManifest(value) {
  if (Array.isArray(value)) return value.map(normalizeManifest);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (VOLATILE.test(key)) continue;
    out[key] = normalizeManifest(value[key]);
  }
  return out;
}

async function decide(projectId) {
  const workspace = await h.callIpcRaw('projects:get-asset-workspace', projectId);
  const key = workspace && workspace.existingAssetsDecision ? workspace.existingAssetsDecision.key : undefined;
  return key === undefined
    ? h.callIpcRaw('projects:set-existing-assets-decision', projectId, 'include')
    : h.callIpcRaw('projects:set-existing-assets-decision', projectId, 'include', key);
}

// The parity record (the harness's sfi-10k fields).
async function parity(projectId, { packageIt }) {
  const project = await h.projectById(projectId);
  result.rows = h.figmaRows(project).map(file => ({
    identity: file.figmaAssetDedupKey, origin: file.assetOrigin, name: file.name,
    page: file.figmaPageId || null, scope: file.figmaScopeMode || null,
  })).sort((a, b) => String(a.identity).localeCompare(String(b.identity)));
  result.baseline = {
    established: Number.isSafeInteger(project.figmaAssetBaselineEstablishedAt),
    pending: Number.isSafeInteger(project.figmaAssetBaselinePendingAt),
    status: project.assetBaseline ? project.assetBaseline.status : null,
  };
  if (!packageIt) return;
  if (project.assetBaseline && project.assetBaseline.status === 'decision-required') await decide(projectId);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag10k-out-'));
  try {
    const packaged = await h.callIpc('projects:package', projectId, outDir);
    result.packageSuccess = !!(packaged && packaged.success);
    const folder = fs.readdirSync(outDir).map(entry => path.join(outDir, entry)).find(entry => fs.statSync(entry).isDirectory());
    if (folder) {
      result.packaged = walk(folder).filter(file => !file.startsWith('Crate Diagnostics'))
        .map(file => ({ file: file.replace(/_\d{4}-\d{2}-\d{2}(_\d+)?/g, ''), sha256: sha256File(path.join(folder, file)) }));
      const manifestFile = path.join(folder, 'Crate Diagnostics', 'crate-provenance.json');
      result.manifest = fs.existsSync(manifestFile) ? normalizeManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8'))) : null;
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function holdBeforeDelta(projectId) {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let reached;
  const reachedPromise = new Promise(resolve => { reached = resolve; });
  let heldRun = null;
  globalThis.__crateSfiBeforeDelta = (id, run) => {
    if (id !== projectId) return null;
    globalThis.__crateSfiBeforeDelta = null;
    heldRun = run;
    reached();
    return gate;
  };
  return { reached: reachedPromise, release: () => release(), run: () => heldRun };
}

async function bigStoredProject() {
  if (!(BIG_ROWS > 0)) return;
  // A second project, never imported here, holding many rows: every full
  // store read parses it too.  Created first, so the import's project is the
  // watching one (this one is paused when that one starts watching).
  const big = await h.createSfiProject('DIAG stored project', 'FB');
  h.sfi().mutate(big.id, (current) => {
    for (let index = 0; index < BIG_ROWS; index++) {
      current.files.push({
        id: `diag-big-${index}`, path: path.join(h.TEST_HOME, 'diag-big', `row-${String(index).padStart(5, '0')}.png`),
        name: `row-${index}.png`, ext: '.png', addedAt: 1, source: 'manual', projectRole: 'asset', assetOrigin: 'existing',
      });
    }
    return current;
  });
}

async function main() {
  await bigStoredProject();
  const project = await h.createSfiProject(`DIAG ${WORKLOAD}`, 'FA');
  h.setToken('synthetic-token');
  installFetch();
  if (WORKLOAD === 'PENDING-DECISION') {
    const local = path.join(h.TEST_HOME, 'diag-local.png');
    fs.writeFileSync(local, 'diag local');
    h.sfi().mutate(project.id, (current) => {
      current.files.push({ id: 'diag-local', path: local, name: 'diag-local.png', ext: '.png', addedAt: 1, source: 'manual', projectRole: 'asset', assetOrigin: 'existing' });
      current.assetBaseline = { ...(current.assetBaseline || {}), status: 'decision-required', decision: null, establishedAt: Date.now() - 1000 };
      return current;
    });
  }
  h.setScanResult(h.sfiScanResult('FA', assets('FA', COUNT)));
  globalThis.__crateStageProbe.chunks.length = 0;
  manualMark('start');
  const startedAt = Date.now();
  if (WORKLOAD === 'LATE-CONFLICT') {
    const hold = holdBeforeDelta(project.id);
    const scan = h.callIpc('figma:scan-project', project.id);
    await hold.reached;
    const run = hold.run();
    const collide = run.stage.files[run.baseFileCount + Math.floor(COUNT / 2)].path;
    h.sfi().mutate(project.id, (current) => { current.files.push({ id: 'diag-conflict', path: collide, name: 'c.png', ext: '.png', addedAt: Date.now(), source: 'manual' }); return current; });
    hold.release();
    result.scanSuccess = !!((await scan) || {}).success;
  } else {
    result.scanSuccess = !!((await h.callIpc('figma:scan-project', project.id)) || {}).success;
  }
  result.wholeMs = Date.now() - startedAt;
  manualMark('done');
  await parity(project.id, { packageIt: WORKLOAD === 'F10K' });
}

function summarize() {
  try { if (typeof observer.takeRecords === 'function') takeGc({ getEntries: () => observer.takeRecords() }); } catch (_) {}
  observer.disconnect();
  const round = value => Math.round(value * 10) / 10;
  const mb = value => Math.round(value / 1048576);
  // Phases: from each mark to the next.  R/D/S/delta/W from main.js; 'wait'
  // is the snapshot/slot wait and the time after a release attempt; 'end' is
  // the run's end (the discard, or the release's end); 'end-done' until the
  // scan call returned (the release's after-commit effects) is 'tail'.
  const names = { start: 'start', R: 'R', D: 'D', S: 'S', delta: 'delta', wait: 'wait', W: 'W', end: 'end', 'end-done': 'tail' };
  const marks = globalThis.__crateDiag.marks.slice().sort((a, b) => a.at - b.at);
  const phases = {};
  for (let index = 0; index < marks.length - 1; index++) {
    const from = marks[index];
    const to = marks[index + 1];
    const name = names[from.label] || from.label;
    if (name === 'done') continue;
    const phase = phases[name] || (phases[name] = {
      wallMs: 0, cpuMs: 0, gcCount: 0, gcMs: 0, majorGc: 0, heapStartMB: mb(from.heapUsed), rssStartMB: mb(from.rss), heapEndMB: 0, rssEndMB: 0,
    });
    phase.wallMs += to.at - from.at;
    phase.cpuMs += (to.cpuUs - from.cpuUs) / 1000;
    phase.heapEndMB = mb(to.heapUsed);
    phase.rssEndMB = mb(to.rss);
    for (const event of gc) {
      if (event.start >= from.at && event.start < to.at) {
        phase.gcCount += 1;
        phase.gcMs += event.ms;
        if (event.kind === 4) phase.majorGc += 1;
      }
    }
  }
  for (const phase of Object.values(phases)) {
    phase.wallMs = round(phase.wallMs);
    phase.cpuMs = round(phase.cpuMs);
    phase.gcMs = round(phase.gcMs);
  }
  result.phases = phases;
  result.gcTotal = { count: gc.length, ms: round(gc.reduce((sum, event) => sum + event.ms, 0)), major: gc.filter(event => event.kind === 4).length };
  result.storeGets = storeGets;
  // The gated occurrences (test 713's row-work definition) and the verdict.
  const gated = {};
  let over = 0;
  for (const kind of ['stage', 'stage-index', 'delta', 'release', 'discard']) {
    const entries = h.parseFirstImportLines(lines, kind);
    const max = entries.reduce((value, entry) => Math.max(value, Number.isFinite(entry.rowsMs) ? entry.rowsMs : 0), 0);
    gated[kind] = { n: entries.length, max };
    over += entries.filter(entry => !(entry.rowsMs <= GATE_MS)).length;
  }
  result.gated = gated;
  result.gate = over === 0 ? 'PASS' : 'FAIL';
  result.gateOver = over;
  // Staging chunks over the report threshold.
  const chunks = globalThis.__crateStageProbe.chunks;
  result.chunkCount = chunks.length;
  result.slowChunks = chunks.map((chunk, number) => ({ number, chunk })).filter(({ chunk }) => chunk.rowsMs > CHUNK_REPORT_MS).map(({ number, chunk }) => {
    const overlapping = gc.filter(event => event.start < chunk.end && event.start + event.ms > chunk.start);
    const max = chunk.max ? Object.fromEntries(Object.entries(chunk.max).map(([key, value]) => [key, typeof value === 'number' ? round(value) : value])) : null;
    return {
      number, rowsMs: chunk.rowsMs, items: chunk.items, firstIndex: chunk.firstIndex, cpuMs: chunk.cpuMs,
      elapsedBeforeMaxItemMs: max ? max.elapsedBeforeMs : null,
      elapsedBeforeLastItemMs: chunk.elapsedBeforeLastItemMs === null ? null : round(chunk.elapsedBeforeLastItemMs),
      maxItem: max,
      gc: overlapping.map(event => ({ kind: event.kind, ms: round(event.ms), offsetMs: round(event.start - chunk.start) })),
      gcMs: round(overlapping.reduce((sum, event) => sum + event.ms, 0)),
      heapBeforeMB: mb(chunk.heapBefore), heapAfterMB: mb(chunk.heapAfter),
    };
  });
}

main().then(() => {}, (error) => {
  result.error = String(error && error.stack || error).slice(0, 4000);
  process.exitCode = 1;
}).finally(() => {
  try { summarize(); } catch (error) { result.summarizeError = String(error && error.stack || error).slice(0, 2000); }
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result));
  h.cleanupHarness();
  setTimeout(() => process.exit(process.exitCode || 0), 100).unref();
});
