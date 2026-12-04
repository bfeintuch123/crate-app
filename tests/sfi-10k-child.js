'use strict';
// PROBE ONLY (never merge).  One arm of the SFI 10k probe, run by
// sfi-10k.test.js inside a private copy of one tree (base or candidate).
// Loads that tree's main.js through the SFI harness, runs the arm, and
// prints one SFI_10K_RESULT line (JSON).  Synthetic fixtures only.
process.env.CRATE_SFI_ALLOW_BASE = '1';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const h = require('./figma-sfi-harness');

const ARM = process.env.SFI_10K_ARM || 'F10K';
const COUNT = Number(process.env.SFI_10K_COUNT || 10000);
const API_MS = Number(process.env.SFI_10K_API_MS || 0);
const CDN_MS = Number(process.env.SFI_10K_CDN_MS || 0);
const OUT = process.env.SFI_10K_OUT || null;
const isCandidate = !!h.sfi();

const result = { arm: ARM, count: COUNT, backend: h.SFI_BACKEND, candidate: isCandidate, apiMs: API_MS, cdnMs: CDN_MS };
const lines = [];
const original = console.log;
console.log = (...args) => {
  const line = args.map(String).join(' ');
  if (line.includes('(first-import)') || line.includes('import write (') || line.includes('[crate][package-timing]')) {
    lines.push({ at: Date.now(), line });
  } else original(...args);
};

// Network accounting: the union of time any CDN download is in flight, plus
// the injected API latency per read (genuine Figma/network delay).
let inFlight = 0;
let inFlightSince = 0;
let cdnUnionMs = 0;
let downloads = 0;
function installFetch() {
  h.setFetchHandler(async (rawUrl) => {
    downloads += 1;
    if (inFlight === 0) inFlightSince = Date.now();
    inFlight += 1;
    try {
      if (CDN_MS > 0) await h.sleep(CDN_MS);
      const key = String(rawUrl).split('?')[0];
      return { ok: true, status: 200, buffer: async () => Buffer.from(`synthetic ${key}`), json: async () => ({}) };
    } finally {
      inFlight -= 1;
      if (inFlight === 0) cdnUnionMs += Date.now() - inFlightSince;
    }
  });
}

function assets(fileKey, count, offset = 0) {
  return Array.from({ length: count }, (_, index) => h.sfiAsset(fileKey, offset + index));
}

function occurrences() {
  const kinds = ['stage', 'stage-index', 'delta', 'release', 'discard', 'summary'];
  const out = {};
  for (const kind of kinds) out[kind] = h.parseFirstImportLines(lines.map(entry => entry.line), kind);
  out.legacyWrites = lines.filter(entry => entry.line.includes('import write (')).map(entry => {
    const m = /ms=(\d+) rowsMs=(\d+)/.exec(entry.line);
    return m ? { ms: Number(m[1]), rowsMs: Number(m[2]) } : null;
  }).filter(Boolean);
  const release = lines.find(entry => entry.line.includes('import release (first-import):') && entry.line.includes('outcome=committed'));
  out.releaseAt = release ? release.at : null;
  return out;
}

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

async function parity(projectId, name) {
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
  if (project.assetBaseline && project.assetBaseline.status === 'decision-required') await decide(projectId);
  const outDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'sfi10k-out-'));
  try {
    const packaged = await h.callIpc('projects:package', projectId, outDir);
    result.packageSuccess = !!(packaged && packaged.success);
    const folder = fs.readdirSync(outDir).map(entry => path.join(outDir, entry)).find(entry => fs.statSync(entry).isDirectory());
    if (folder) {
      result.packaged = walk(folder).filter(file => !file.startsWith('Crate Diagnostics'))
        .map(file => ({ file: file.replace(/_\d{4}-\d{2}-\d{2}(_\d+)?/g, ''), sha256: sha256File(path.join(folder, file)) }));
      const manifestFile = path.join(folder, 'crate-provenance.json');
      result.manifest = fs.existsSync(manifestFile) ? normalizeManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8'))) : null;
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  void name;
}

async function importArm(fileKey, count) {
  const project = await h.createSfiProject(`SFI10K ${ARM}`, fileKey);
  h.setToken('synthetic-token');
  installFetch();
  h.setScanDelayMs(API_MS);
  h.setScanResult(h.sfiScanResult(fileKey, assets(fileKey, count)));
  const startedAt = Date.now();
  const scan = await h.callIpc('figma:scan-project', project.id);
  result.wholeMs = Date.now() - startedAt;
  result.scanSuccess = !!(scan && scan.success);
  const occ = occurrences();
  result.occurrences = occ;
  result.tailMs = occ.releaseAt ? Date.now() - occ.releaseAt : null;
  result.downloads = downloads;
  result.cdnUnionMs = cdnUnionMs;
  return project;
}

async function holdBeforeDelta(projectId) {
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

async function main() {
  if (ARM === 'F10K' || ARM === 'L250' || ARM === 'L1000') {
    const project = await importArm('FA', COUNT);
    await parity(project.id, ARM);
  } else if (ARM === 'F10K-ROLLBACK') {
    if (!isCandidate) { result.notApplicable = 'base has no stage'; return; }
    const project = await h.createSfiProject('SFI10K rollback', 'FA');
    h.setToken('synthetic-token');
    installFetch();
    h.setScanResult(h.sfiScanResult('FA', assets('FA', COUNT)));
    const hold = await holdBeforeDelta(project.id);
    const scan = h.callIpc('figma:scan-project', project.id);
    await hold.reached;
    await h.callIpc('projects:pause', project.id);
    hold.release();
    await scan;
    result.occurrences = occurrences();
    result.rowsAfter = h.figmaRows(await h.projectById(project.id)).length;
  } else if (ARM === 'LATE-CONFLICT' || ARM === 'STANDING-SKIP' || ARM === 'PENDING-DECISION') {
    if (!isCandidate) { result.notApplicable = 'candidate-only fixture'; return; }
    const project = await h.createSfiProject(`SFI10K ${ARM}`, 'FA');
    h.setToken('synthetic-token');
    installFetch();
    if (ARM === 'STANDING-SKIP') {
      // Existing provenance (1,000 earlier rows), a standing Skip, a full ledger.
      const earlier = 1000;
      h.setFetchHandler(async (rawUrl) => (String(rawUrl).includes(`FA-${earlier}.png`)
        ? { ok: false, status: 500, json: async () => ({}) }
        : { ok: true, status: 200, buffer: async () => Buffer.from('x'), json: async () => ({}) }));
      h.setScanResult(h.sfiScanResult('FA', assets('FA', earlier + 1)));
      await h.callIpc('figma:scan-project', project.id);
      h.sfi().mutate(project.id, (current) => {
        current.assetBaseline = { ...(current.assetBaseline || {}), status: 'skipped', decision: 'skip', establishedAt: Date.now() - 1000 };
        current.liveEvidenceLedger = current.liveEvidenceLedger || { schemaVersion: 1, candidates: {} };
        for (let i = 0; i < 500; i++) current.liveEvidenceLedger.candidates[`probe-${i}`] = { evidenceKey: `probe-${i}`, strongestState: 'ignored', observations: [], updatedAt: '2026-11-01T00:00:00.000Z' };
        return current;
      });
      installFetch();
      lines.length = 0;
    } else if (ARM === 'PENDING-DECISION') {
      const local = path.join(h.TEST_HOME, 'probe-local.png');
      fs.writeFileSync(local, 'probe local');
      h.sfi().mutate(project.id, (current) => {
        current.files.push({ id: 'probe-local', path: local, name: 'probe-local.png', ext: '.png', addedAt: 1, source: 'manual', projectRole: 'asset', assetOrigin: 'existing' });
        current.assetBaseline = { ...(current.assetBaseline || {}), status: 'decision-required', decision: null, establishedAt: Date.now() - 1000 };
        return current;
      });
    }
    h.setScanResult(h.sfiScanResult('FA', assets('FA', COUNT)));
    if (ARM === 'LATE-CONFLICT') {
      const hold = await holdBeforeDelta(project.id);
      const scan = h.callIpc('figma:scan-project', project.id);
      await hold.reached;
      const run = hold.run();
      const collide = run.stage.files[run.baseFileCount + Math.floor(COUNT / 2)].path;
      h.sfi().mutate(project.id, (current) => { current.files.push({ id: 'probe-conflict', path: collide, name: 'c.png', ext: '.png', addedAt: Date.now(), source: 'manual' }); return current; });
      hold.release();
      await scan;
    } else {
      await h.callIpc('figma:scan-project', project.id);
    }
    result.occurrences = occurrences();
    result.rowsAfter = h.figmaRows(await h.projectById(project.id)).length;
  } else if (ARM === 'CLICK1K' || ARM === 'CLICK10K') {
    // One Package click on a never-imported project: click -> Package Review.
    const project = await h.createSfiProject(`SFI10K ${ARM}`, 'FA');
    h.setToken('synthetic-token');
    installFetch();
    h.setScanDelayMs(API_MS);
    h.setScanResult(h.sfiScanResult('FA', assets('FA', COUNT)));
    const apiCallsBefore = h.getScanInvocationCount();
    const clickAt = Date.now();
    let preScanCalls = 0;
    let answer;
    do {
      answer = await h.callIpcRaw('projects:pre-package-scan', project.id);
      preScanCalls += 1;
    } while (answer && answer.figmaImport && ['started', 'running'].includes(answer.figmaImport.outcome) && preScanCalls < 500);
    const scanDoneAt = Date.now();
    let review = await h.callIpcRaw('projects:prepare-package-review', project.id, undefined, answer && answer.proofHandoffToken);
    let decisionAt = null;
    if (review && review.error === 'asset_baseline_decision_required') {
      decisionAt = Date.now();
      await decide(project.id);
      review = await h.callIpcRaw('projects:prepare-package-review', project.id);
    }
    const reviewAt = Date.now();
    if (review && review.token) await h.callIpcRaw('projects:package-review-closed', project.id, review.token);
    const apiCalls = h.getScanInvocationCount() - apiCallsBefore;
    result.preScanCalls = preScanCalls;
    result.reviewOpened = !!(review && review.token);
    result.reviewFiles = review && Array.isArray(review.files) ? review.files.length : null;
    result.clickToScanMs = scanDoneAt - clickAt;
    result.clickToReviewMs = reviewAt - clickAt;
    result.decisionStepAtMs = decisionAt ? decisionAt - clickAt : null;
    result.apiCalls = apiCalls;
    result.downloads = downloads;
    result.genuineNetworkMs = apiCalls * API_MS + cdnUnionMs;
    result.crateRemainderMs = result.clickToReviewMs - result.genuineNetworkMs;
    result.occurrences = occurrences();
  } else {
    result.error = `unknown arm ${ARM}`;
  }
}

main().then(() => {
  const json = JSON.stringify(result);
  if (OUT) fs.writeFileSync(OUT, json);
  original(`SFI_10K_RESULT ${json.length > 200000 ? JSON.stringify({ ...result, rows: undefined, packaged: undefined, manifest: undefined, truncated: true }) : json}`);
}, (error) => {
  original(`SFI_10K_RESULT ${JSON.stringify({ ...result, error: String(error && error.stack || error) })}`);
  process.exitCode = 1;
}).finally(() => {
  h.cleanupHarness();
  setTimeout(() => process.exit(process.exitCode || 0), 100).unref();
});
