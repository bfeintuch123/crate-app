'use strict';
// DIAG PROBE ONLY (fix12, never merge).  One isolated run of the one-click
// pathway for 10k synthetic Figma assets, on unchanged product code:
//   Package click (pre-package scan, asking again while the import runs)
//   -> Package Review (with the click's proof token)
//   -> the Existing Assets decision (Include, with the workspace's key) when
//      the review asks for it, then Package Review again
//   -> projects:package with the review's token (a refreshed review is
//      confirmed again, at most twice, as the renderer does)
//   -> verification of the written package.
// Writes one JSON result to PKG_OUT.  Synthetic fixtures only.
process.env.CRATE_SFI_ALLOW_BASE = '1';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const COUNT = Number(process.env.PKG_COUNT || 10000);
const OUT = process.env.PKG_OUT || null;
const ROOT = path.resolve(__dirname, '..');
const REAL_HOME = os.homedir();
const REAL_TMP = os.tmpdir();
const GATE_MS = 100;

// The last relevant log lines (the product's own [crate] lines).
const logRing = [];
const lines = [];
const remember = (level, args) => {
  const line = args.map(value => (value instanceof Error ? value.stack || value.message : String(value))).join(' ');
  if (line.includes('(first-import)')) lines.push(line);
  if (line.includes('[crate]') || level !== 'log') {
    logRing.push(`${level}: ${line.slice(0, 400)}`);
    if (logRing.length > 40) logRing.shift();
  }
};
const original = { log: console.log, warn: console.warn, error: console.error };
console.log = (...args) => remember('log', args);
console.warn = (...args) => remember('warn', args);
console.error = (...args) => remember('error', args);

const h = require('./figma-sfi-harness');

function sanitize(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string') return text;
  for (const [needle, token] of [[h.TEST_HOME, '<home>'], [REAL_TMP, '<tmp>'], [REAL_HOME, '<realhome>'], [ROOT, '<repo>']]) {
    if (needle && needle.length > 1) text = text.split(needle).join(token);
  }
  return text.replace(/\/(?:private\/)?(?:var|tmp|Users)\/[^\s"']+/g, '<path>');
}

// Store writes, with the main.js frames that made them (to name a writer
// that lands between two steps).
const writes = [];
let writeWindow = null;
function callerFrames() {
  return String(new Error().stack).split('\n').slice(3)
    .filter(frame => frame.includes('main.js'))
    .slice(0, 5)
    .map(frame => frame.trim().replace(/^at /, '').replace(/\s*\(.*\)$/, ''));
}
function noteWrite(kind, key) {
  if (!writeWindow) return;
  writes.push({ window: writeWindow, kind, key, at: Date.now(), frames: callerFrames() });
}
try {
  const { CrateSqliteStore } = require('../parsers/sqlite-store');
  for (const method of ['set', 'upsertProject']) {
    const originalMethod = CrateSqliteStore.prototype[method];
    CrateSqliteStore.prototype[method] = function countedWrite(first, ...rest) {
      noteWrite(`sqlite.${method}`, method === 'set' ? (typeof first === 'string' ? first : 'object') : 'project');
      return originalMethod.call(this, first, ...rest);
    };
  }
} catch (_) { /* fallback store only */ }
try {
  const FakeStore = require('electron-store');
  const originalSet = FakeStore.prototype.set;
  FakeStore.prototype.set = function countedSet(first, ...rest) {
    noteWrite('fallback.set', typeof first === 'string' ? first : 'object');
    return originalSet.call(this, first, ...rest);
  };
} catch (_) { /* the stub is not reachable here */ }

const result = { backend: h.SFI_BACKEND, count: COUNT, steps: [], status: 'FAIL', label: 'UNKNOWN', failedStep: null };
const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const hashList = list => sha256(Buffer.from(JSON.stringify(list)));

function pickResult(value) {
  if (!value || typeof value !== 'object') return value === undefined ? null : value;
  const out = {};
  for (const key of ['success', 'error', 'reason', 'copiedCount', 'embeddedCount', 'totalFiles', 'skippedCount', 'blockedCount',
    'materializable', 'newCount', 'packageMessage', 'message', 'daysLeft', 'packageLimit']) {
    if (value[key] !== undefined) out[key] = typeof value[key] === 'string' ? sanitize(value[key]).slice(0, 300) : value[key];
  }
  if (typeof value.token === 'string') out.tokenPresent = true;
  if (value.review) out.refreshedReview = { tokenPresent: typeof value.review.token === 'string', files: Array.isArray(value.review.files) ? value.review.files.length : null };
  if (Array.isArray(value.files)) out.files = value.files.length;
  if (Array.isArray(value.errors)) out.errors = value.errors.slice(0, 5).map(item => sanitize(item).slice(0, 200));
  if (value.figmaImport) out.figmaImport = { outcome: value.figmaImport.outcome, phase: value.figmaImport.phase || null };
  if (value.existingAssetsDecision !== undefined) {
    out.existingAssetsDecision = value.existingAssetsDecision
      ? { keyPresent: typeof value.existingAssetsDecision.key === 'string', presentable: value.existingAssetsDecision.presentable === true }
      : null;
  }
  return out;
}

async function step(name, fn) {
  const startedAt = Date.now();
  const readsBefore = h.getScanInvocationCount();
  writeWindow = name;
  try {
    const value = await fn();
    result.steps.push({ step: name, ms: Date.now() - startedAt, figmaReads: h.getScanInvocationCount() - readsBefore, result: pickResult(value) });
    return value;
  } finally {
    writeWindow = null;
  }
}

function fail(stepName, label, evidence) {
  if (!result.failedStep) {
    result.failedStep = stepName;
    result.label = label;
    result.evidence = evidence;
  }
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

async function main() {
  await h.callIpc('settings:update', 'includeDiagnosticReport', true);
  const project = await h.createSfiProject('PKG10K Figma only', 'FA');
  h.setToken('synthetic-token');
  const assetList = Array.from({ length: COUNT }, (_, index) => h.sfiAsset('FA', index));
  // Each asset's bytes name its own URL, so a packaged file's identity is
  // its content.
  h.setFetchHandler(async (rawUrl) => {
    const key = String(rawUrl).split('?')[0];
    return { ok: true, status: 200, buffer: async () => Buffer.from(`synthetic ${key}`), json: async () => ({}) };
  });
  h.setScanResult(h.sfiScanResult('FA', assetList));
  const expectedIdentities = assetList.map(asset => String(asset.url).split('?')[0]).sort();
  result.expected = {
    rows: COUNT, files: COUNT,
    identitiesHash: hashList(expectedIdentities),
    shaHash: hashList(expectedIdentities.map(key => sha256(Buffer.from(`synthetic ${key}`))).sort()),
  };

  // 1. One Package click: the pre-package scan, asked again while the import runs.
  let answer;
  let clicks = 0;
  await step('click', async () => {
    do {
      answer = await h.callIpcRaw('projects:pre-package-scan', project.id);
      clicks += 1;
    } while (answer && answer.figmaImport && ['started', 'running'].includes(answer.figmaImport.outcome) && clicks < 500);
    return answer;
  });
  result.clicks = clicks;
  const imported = await h.projectById(project.id);
  result.actual = { rows: h.figmaRows(imported).length };
  result.baselineAfterImport = {
    established: Number.isSafeInteger(imported.figmaAssetBaselineEstablishedAt),
    status: imported.assetBaseline ? imported.assetBaseline.status : null,
  };
  if (answer && answer.error) {
    fail('click', 'PRODUCT', { error: sanitize(answer.error), rows: result.actual.rows });
    return;
  }
  if (result.actual.rows !== COUNT) fail('click', 'PRODUCT', { expectedRows: COUNT, rows: result.actual.rows });

  // 2. Package Review, with the click's proof token.
  let review = await step('prepare', () => h.callIpcRaw('projects:prepare-package-review', project.id, undefined, answer && answer.proofHandoffToken));

  // 3. The Existing Assets decision, when the review asks for it: the key the
  //    renderer shows (from the asset workspace), then Package Review again.
  if (review && review.error === 'asset_baseline_decision_required') {
    let key;
    for (let attempt = 1; attempt <= 4 && !key; attempt++) {
      const workspace = await step(`workspace-${attempt}`, () => h.callIpcRaw('projects:get-asset-workspace', project.id));
      key = workspace && workspace.existingAssetsDecision ? workspace.existingAssetsDecision.key : undefined;
      if (!key) await h.sleep(250);
    }
    if (!key) {
      fail('decision', 'PRODUCT', {
        reason: 'the asset workspace never returned an Existing Assets key (null or no decision after 4 reads)',
        writesDuringWorkspaceReads: writes.filter(entry => String(entry.window).startsWith('workspace-')).length,
      });
      return;
    }
    const decided = await step('decision', () => h.callIpcRaw('projects:set-existing-assets-decision', project.id, 'include', key));
    if (!decided || decided.success !== true) {
      fail('decision', 'PRODUCT', { error: sanitize(decided && decided.error) });
      return;
    }
    review = await step('prepare-after-decision', () => h.callIpcRaw('projects:prepare-package-review', project.id));
  }
  if (!review || typeof review.token !== 'string') {
    fail('prepare', 'PRODUCT', { error: sanitize(review && review.error), materializable: review && review.materializable });
    return;
  }
  result.reviewFiles = Array.isArray(review.files) ? review.files.length : null;
  if (result.reviewFiles !== COUNT) fail('prepare', 'PRODUCT', { expectedReviewFiles: COUNT, reviewFiles: result.reviewFiles });

  // 4. Package, confirming a refreshed review again (at most twice).
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg10k-out-'));
  try {
    let token = review.token;
    let packaged = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      packaged = await step(`package-${attempt}`, () => h.callIpcRaw('projects:package', project.id, outDir, token));
      if (packaged && packaged.success) break;
      if (packaged && packaged.error === 'package_review_changed' && packaged.review && typeof packaged.review.token === 'string' && attempt < 3) {
        result.refreshes = (result.refreshes || 0) + 1;
        token = packaged.review.token;
        continue;
      }
      break;
    }
    result.packageResult = pickResult(packaged);
    if (!packaged || !packaged.success) {
      const error = packaged && packaged.error;
      const label = error === 'limit_reached' ? 'HARNESS' : 'PRODUCT';
      fail('package', label, { error: sanitize(error), reason: packaged && packaged.reason, refreshes: result.refreshes || 0 });
      return;
    }
    result.actual.copiedCount = packaged.copiedCount;
    const folder = fs.readdirSync(outDir).map(entry => path.join(outDir, entry)).find(entry => fs.statSync(entry).isDirectory());
    if (!folder) {
      fail('verify', 'PRODUCT', { reason: 'success without a package folder' });
      return;
    }
    const files = walk(folder);
    const assetFiles = files.filter(file => !file.startsWith('Crate Diagnostics'));
    const identities = [];
    const shas = [];
    for (const file of assetFiles) {
      const bytes = fs.readFileSync(path.join(folder, file));
      shas.push(sha256(bytes));
      const text = bytes.toString('utf8');
      identities.push(text.startsWith('synthetic ') ? text.slice('synthetic '.length) : `unknown:${sha256(bytes).slice(0, 12)}`);
    }
    identities.sort();
    shas.sort();
    result.actual.filesOnDisk = assetFiles.length;
    result.actual.identitiesHash = hashList(identities);
    result.actual.identityCount = identities.length;
    result.actual.shaHash = hashList(shas);
    const manifestFile = path.join(folder, 'Crate Diagnostics', 'crate-provenance.json');
    result.manifestHash = fs.existsSync(manifestFile) ? hashList(normalizeManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8')))) : null;
    if (packaged.copiedCount !== COUNT || assetFiles.length !== COUNT) {
      fail('verify', 'PRODUCT', { copiedCount: packaged.copiedCount, filesOnDisk: assetFiles.length, expected: COUNT });
    } else if (result.actual.identitiesHash !== result.expected.identitiesHash || result.actual.shaHash !== result.expected.shaHash) {
      fail('verify', 'PRODUCT', { identitiesMatch: result.actual.identitiesHash === result.expected.identitiesHash, shaMatch: result.actual.shaHash === result.expected.shaHash });
    } else if (!result.manifestHash) {
      fail('verify', 'PRODUCT', { reason: 'no manifest with diagnostics on' });
    }
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  if (!result.failedStep) {
    result.status = result.refreshes ? 'OK-AFTER-REFRESH' : 'OK';
    result.label = 'OK';
  }
}

function gate() {
  const gated = {};
  let over = 0;
  for (const kind of ['stage', 'stage-index', 'delta', 'release', 'discard']) {
    const entries = h.parseFirstImportLines(lines, kind);
    gated[kind] = { n: entries.length, max: entries.reduce((value, entry) => Math.max(value, Number.isFinite(entry.rowsMs) ? entry.rowsMs : 0), 0) };
    over += entries.filter(entry => !(entry.rowsMs <= GATE_MS)).length;
  }
  result.gated = gated;
  result.gate = over === 0 ? 'PASS' : 'FAIL';
}

const startedAt = Date.now();
main().then(() => {}, (error) => {
  // An exception from the harness itself (not an IPC answer).
  const stack = sanitize(String(error && error.stack || error)).slice(0, 4000);
  const fromProduct = /main\.js/.test(String(error && error.stack));
  fail(result.steps.length ? result.steps[result.steps.length - 1].step : 'setup', fromProduct ? 'PRODUCT' : 'HARNESS', { exception: stack });
  process.exitCode = 1;
}).finally(() => {
  result.childWorkMs = Date.now() - startedAt;
  try { gate(); } catch (_) {}
  result.writes = writes.map(entry => ({ ...entry, at: entry.at - startedAt }));
  if (result.failedStep) result.lastLog = logRing.map(sanitize);
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result));
  h.cleanupHarness();
  setTimeout(() => process.exit(process.exitCode || 0), 100).unref();
});
