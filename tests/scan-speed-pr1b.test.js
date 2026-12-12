'use strict';

const assert = require('./bounded-assert');
const test = require('node:test');
require('./native-helper-test-binary').ensureNativeHelperTestBinary();
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { CrateSqliteStore } = require('../parsers/sqlite-store');
const { startAddFilesRegexWorker } = require('../parsers/add-files-regex-worker');
const { sendPsdRecords } = require('../parsers/add-files-psd-worker');
const { NativeHelperClient, nativeHelper } = require('../parsers/native-helper');
const { ProjectLifecycleController, PROJECT_LIFECYCLE_EVENTS: events } = require('../parsers/project-state-machine');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function section(start, end) {
  const a = main.indexOf(start);
  const b = main.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, start);
  return main.slice(a, b);
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-pr1b-')));
  const store = new CrateSqliteStore({ userDataRealPath: root, statCacheNamespaceLimits: { 'scan-parse': 64 } });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, store };
}

const row = (namespace, index) => ({
  namespace, cacheKey: '/synthetic/' + index, payload: index,
  stat: { dev: 1n, ino: BigInt(index), size: 1n, mtimeNs: 2n, ctimeNs: 3n },
});

test('cache-only rollback preserves project revisions and leaves no partial batch inside an outer write', t => {
  const { store } = fixture(t);
  store.upsertProject({ id: 'synthetic', status: 'watching' });
  const revision = store.getProjectRevisionById('synthetic');
  const first = row('font-inspect', 1);
  const second = row('font-inspect', 2);
  const write = store._writeStatCacheRow;
  store._writeStatCacheRow = function (namespace, key, ...args) {
    if (key === second.cacheKey) throw new Error('injected second write failure');
    return write.call(this, namespace, key, ...args);
  };
  const fail = () => {
    assert.equal(store.setStatCacheBatch([first, second]), 0);
    assert.equal(store.getStatCache(first.namespace, first.cacheKey, first.stat), null);
    assert.equal(store.getProjectRevisionById('synthetic'), revision);
  };
  fail();
  store.transaction(() => {
    store.set('before', 1);
    fail();
    store.set('after', 2);
  });
  assert.equal(store.get('before'), 1);
  assert.equal(store.get('after'), 2);
  assert.equal(store.inTransaction, false);
});

test('bare scan-parse and its versions share eviction and clearing, without matching unrelated names', t => {
  const { store } = fixture(t);
  const rows = Array.from({ length: 128 }, (_, i) => row(i % 2 ? 'scan-parse' : 'scan-parse:v1', i));
  assert.equal(store.setStatCacheBatch(rows), rows.length);
  const count = () => store.db.prepare('SELECT COUNT(*) AS n FROM file_stat_cache').get().n;
  assert.ok(count() > 0 && count() <= 64);
  const other = row('scan-parse-other', 1);
  store.setStatCacheBatch([other, row('scan-parse:v2', 2), row('scan-parse', 3)]);
  store.clearStatCache('scan-parse');
  assert.equal(count(), 1);
  assert.equal(store.getStatCache(other.namespace, other.cacheKey, other.stat), 1);
});

const normalizeSource = section('function normalizeTrackedFilePath(', 'function getFigmaAssetDedupKey(');
test('tracked keys keep legacy spelling while Pass 1 matches Unicode and Data aliases in memory', () => {
  const context = { path, fs: { realpathSync: { native: file => {
    if (file === '/alias') return '/System/Volumes/Data/Users/Cafe\u0301/Photo.PNG';
    throw new Error('missing');
  } } } };
  vm.runInNewContext(normalizeSource, context);
  const key = context.normalizeTrackedFilePath;
  const legacy = '/system/volumes/data/users/cafe\u0301/photo.png';
  assert.equal(key('/alias'), legacy);
  assert.equal(key('/Users/Café/Photo.png'), '/users/café/photo.png');
  assert.equal(key('/System/Volumes/Data/Users/Cafe\u0301/Photo.png/'), legacy);
  assert.equal(key('/System/Volumes/Database/X'), '/system/volumes/database/x');
  assert.equal(key('/Other/System/Volumes/Data/X'), '/other/system/volumes/data/x');

  vm.runInNewContext(section('function deduplicateFiles(', 'const LIVE_CAPTURE_DECISIONS'), context);
  const paths = [
    '/Users/Cafe\u0301/Photo.png', '/Users/Café/Photo.png', '/alias',
    '/System/Volumes/Data/Users/Other.ai', '/Users/Other.ai',
    '/System/Volumes/Data', '', '/System/Volumes/Database/X', '/Other/System/Volumes/Data/X', '/X',
  ];
  const rows = paths.map(path => Object.freeze({ path }));
  const kept = context.deduplicateFiles(rows, file => key(file.path));
  assert.deepEqual([...kept], [rows[0], rows[3], ...rows.slice(5)]);
  assert.equal(kept[0], rows[0]);
  assert.equal(kept[1], rows[3]);
});

test('a stored NFD Data-volume working file keeps its pre-upgrade exclusion and verification receipt', t => {
  const { store } = fixture(t);
  const file = { path: '/System/Volumes/Data/Users/Cafe\u0301/Design.ai', projectRole: 'source' };
  // Build the persisted route independently of the current normalization and lookup functions.
  const oldKey = crypto.createHash('sha256')
    .update('asset-baseline-source-route\0legacy\0/system/volumes/data/users/cafe\u0301/design.ai').digest('hex');
  const selection = { state: 'excluded', reason: 'user-excluded', revision: 3 };
  const receipt = {
    status: 'scanned', attempt: 'legacy-scan', selectionRevision: 3, sourceFingerprint: 'a'.repeat(64),
    sourceIdentity: { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 }, requiredReferences: [], unresolved: [],
  };
  store.upsertProject({
    id: 'legacy', files: [file], workingSourceSelections: { [oldKey]: selection },
    workingSourceVerification: { [oldKey]: receipt },
  });
  const project = store.getProjectById('legacy');
  const source = project.files[0];
  const context = { path, crypto, fs: { realpathSync: { native: p => p } }, isLogicalFigmaAssetFile: () => false };
  vm.runInNewContext(normalizeSource + section('function getTrackedFileDedupKey(', '// --- lsof Polling') +
    section('function getAssetBaselineSourceRecoveryRouteKey(', 'function isWorkingSourceFile(') +
    section('function isStructurallyValidWorkingSourceRecord(', 'function hasWorkingSourceRecoveryHold('), context);
  assert.equal(context.getAssetBaselineSourceRecoveryRouteKey(project, source), oldKey);
  assert.deepEqual({ ...context.getWorkingSourceSelection(project, source) }, selection);
  assert.deepEqual(context.getWorkingSourceVerification(project, source), receipt);
});

test('embedded media compare stable bytes on collision and retain unreadable or racing rows', t => {
  const { root, store } = fixture(t);
  const rows = ['same', 'diff', 'same'].map((bytes, i) => {
    const dir = path.join(root, String(i));
    fs.mkdirSync(dir);
    const file = path.join(dir, 'photo.png');
    fs.writeFileSync(file, bytes);
    return { path: file, source: 'embedded-media', id: i };
  });
  let opens = 0;
  const context = { path, crypto, store, fs: { ...fs, openSync(...args) {
    opens++;
    return fs.openSync(...args);
  } } };
  vm.runInNewContext(normalizeSource + section('function deduplicateFiles(', 'const LIVE_CAPTURE_DECISIONS'), context);
  const select = files => Array.from(context.deduplicateFiles(files, f => context.normalizeTrackedFilePath(f.path)), f => f.id);
  assert.deepEqual(select([rows[0]]), [0]);
  assert.equal(opens, 0);
  assert.deepEqual(select(rows), [0, 1]);
  context.fs.openSync = () => { throw new Error('unreadable'); };
  assert.deepEqual(select(rows), [0, 1, 2]);
  context.fs.openSync = (file, flags) => {
    if (file === rows[2].path) fs.writeFileSync(rows[0].path, 'changed');
    return fs.openSync(file, flags);
  };
  assert.deepEqual(select(rows), [0, 1, 2]);
});

test('CryptoKit returns exact live identity and SHA-256 across a 4 MiB boundary', {
  skip: !nativeHelper.isAvailable(),
}, async t => {
  const { root } = fixture(t);
  const client = new NativeHelperClient();
  t.after(() => client.shutdown());
  const file = path.join(root, 'digest.ai');
  for (const length of [0, 4 * 1024 * 1024 + 17]) {
    const bytes = Buffer.alloc(length, 0x81);
    fs.writeFileSync(file, bytes);
    const stat = fs.statSync(file, { bigint: true });
    const result = await client.sha256File(file);
    assert.equal(result.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(result.size, bytes.length);
    for (const key of ['dev', 'ino', 'mtimeNs', 'ctimeNs']) assert.equal(result[key], String(stat[key]));
  }
  const alias = path.join(root, 'alias.ai');
  fs.symlinkSync(file, alias);
  await assert.rejects(client.sha256File(alias), error => error.code === 'source_symlink');
});

function nativeDigestFixture(t) {
  const { root } = fixture(t);
  const file = path.join(root, 'digest.ai');
  const bytes = Buffer.from('synthetic');
  fs.writeFileSync(file, bytes);
  const stat = fs.statSync(file, { bigint: true });
  const valid = {
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'), size: bytes.length,
    dev: String(stat.dev), ino: String(stat.ino), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs),
  };
  const helper = { sha256File: async () => valid };
  const io = { opens: 0, reads: 0 };
  const promises = { ...fs.promises, async open(...args) {
    const handle = await fs.promises.open(...args);
    io.opens++;
    return {
      stat: options => handle.stat(options), close: () => handle.close(),
      read(...params) { io.reads++; return handle.read(...params); },
    };
  } };
  const context = { fs: { ...fs, promises }, Buffer, crypto, MAX_PARSE_FILE_SIZE: 1024, availableScanDigestHelper: () => helper };
  vm.runInNewContext(section('const ADD_FILES_SCAN_TIMEOUT_MS =', 'const ADD_FILES_OPERATION_ID_PATTERN') +
    section('function getAddFilesSourceIdentity(', '// A slot includes retiring IO.') +
    section('async function getAddFilesCurrentSourceDigest(', '\n/**'), context);
  const digest = lease => context.getAddFilesCurrentSourceDigest(file, lease);
  return { file, bytes, stat, valid, helper, io, digest };
}

test('a native digest is bound to the live descriptor and path, including nanoseconds', async t => {
  const { file, bytes, stat, valid, helper, io, digest } = nativeDigestFixture(t);
  assert.equal(await digest(), valid.sha256);
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'sha256']) {
    const result = { ...valid, [key]: key === 'sha256' ? 'malformed' : key === 'size' ? bytes.length + 1 : String(stat[key] + 1n) };
    helper.sha256File = async () => result;
    await assert.rejects(digest(), /asset_baseline_source_changed/, key);
  }
  helper.sha256File = async () => undefined;
  await assert.rejects(digest(), /asset_baseline_source_changed/);
  helper.sha256File = async () => {
    fs.writeFileSync(file + '.new', bytes);
    fs.renameSync(file + '.new', file);
    return valid;
  };
  await assert.rejects(digest(), /asset_baseline_source_changed/);
  assert.equal(io.reads, 0);
});

test('native transport failures use the scan budget and stream from the already-open descriptor', async t => {
  const { file, valid, helper, io, digest } = nativeDigestFixture(t);
  for (const reason of ['native_helper_exited', 'native_helper_timeout', 'native_helper_unavailable',
    'native_helper_error', 'native_helper_stdin_error', 'native_helper_response_too_large']) {
    const lease = reason === 'native_helper_timeout' ? { timeoutMs: 1200, current: () => true } : undefined;
    const calls = [];
    helper.sha256File = (filePath, timeoutMs) => {
      calls.push([filePath, timeoutMs]);
      if (reason === 'native_helper_unavailable') throw new Error(reason);
      return Promise.reject(new Error(reason));
    };
    const { opens, reads } = io;
    assert.equal(await digest(lease), valid.sha256, reason);
    assert.deepEqual(calls, [[file, lease?.timeoutMs ?? 30_000]], reason);
    assert.equal(io.opens, opens + 1, reason);
    assert.ok(io.reads > reads, reason);
  }
});

test('native file errors and cancelled scans never fall back to streaming', async t => {
  const { helper, io, digest } = nativeDigestFixture(t);
  for (const code of ['source_changed', 'source_symlink', 'source_not_file', 'source_open_failed',
    'source_stat_failed', 'sha256_read_failed']) {
    const error = Object.assign(new Error(code), { code });
    helper.sha256File = async () => { throw error; };
    if (code === 'source_changed' || code === 'source_symlink') {
      await assert.rejects(digest(), /asset_baseline_source_changed/);
    } else {
      await assert.rejects(digest(), err => err === error);
    }
  }
  let current = true;
  helper.sha256File = async () => { current = false; throw new Error('native_helper_timeout'); };
  await assert.rejects(digest({ current: () => current }), /add_files_parser_cancelled/);
  assert.equal(io.reads, 0);
});

test('non-worker PSD extraction parses the preflight bytes again and propagates a second-parse failure', async t => {
  const { root } = fixture(t);
  const file = path.join(root, 'pending.psd');
  const bytes = Buffer.from('synthetic PSD bytes');
  fs.writeFileSync(file, bytes);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  for (const failExtraction of [false, true]) {
    let reads = 0, hashes = 0, receipt;
    const parsedBuffers = [];
    const context = {
      path, Buffer, MAX_PARSE_FILE_SIZE: 1024,
      fs: { ...fs, promises: { ...fs.promises, readFile(...args) { reads++; return fs.promises.readFile(...args); } } },
      crypto: { createHash(algorithm) { hashes++; return crypto.createHash(algorithm); } },
      readPsd(buffer) {
        parsedBuffers.push(buffer);
        if (failExtraction && parsedBuffers.length === 2) throw new Error('post-preflight parse failed');
        return { children: [], linkedFiles: [] };
      },
    };
    vm.runInNewContext(section('function getAddFilesSourceIdentity(', '// A slot includes retiring IO.') +
      section('async function assertDependableAssetBaselineSource(', 'async function getAddFilesCurrentSourceDigest(') +
      section('async function extractPsdAssets(', 'async function extractLinkedAssetsInDesign('), context);
    const snapshot = await context.assertDependableAssetBaselineSource(file);
    assert.equal(snapshot.kind, 'psd-buffer-result');
    assert.equal(snapshot.sourceDigest, digest);
    assert.equal(parsedBuffers.length, 1);
    const extract = context.extractPsdAssets(file, 'synthetic', () => true, {
      strict: true, validatedPsdSnapshot: snapshot, onParsedPsd: info => { receipt = info; },
    });
    if (failExtraction) {
      await assert.rejects(extract, /post-preflight parse failed/);
      assert.equal(receipt, undefined);
    } else {
      await extract;
      assert.equal(receipt.sourceDigest, digest);
      assert.equal(receipt.byteLength, bytes.length);
    }
    assert.equal(parsedBuffers.length, 2);
    assert.equal(parsedBuffers[0], snapshot.buffer);
    assert.equal(parsedBuffers[1], snapshot.buffer);
    assert.equal(reads, 1);
    assert.equal(hashes, 1);
  }
});

test('direct Quick Package PSD consumers receive every linked path as individual records', async () => {
  const paths = Array.from({ length: 12 }, (_, i) => '/Users/synthetic/夜-' + i + '.png');
  const psd = { linkedFiles: paths.map(fullPath => ({ linkedFile: { fullPath } })) };
  const received = [];
  let currentPath = null;
  await sendPsdRecords({ psd }, async message => {
    assert.notEqual(message.type, 'record-batch');
    if (message.type === 'record') currentPath = message.kind === 'linked-path' ? '' : null;
    if (message.type === 'text' && currentPath !== null) currentPath += message.text;
    if (message.type === 'record-end' && currentPath !== null) {
      received.push(currentPath);
      currentPath = null;
    }
  });
  assert.deepEqual(received, paths);
});

test('PSD text batches preserve logical checks, ordering and the single-record protocol for small inputs', async () => {
  const context = { fs, path, os, crypto, Buffer, setImmediate, MAX_PARSE_FILE_SIZE: 1024 };
  vm.runInNewContext(section('function createAddFilesPsdTransaction(', 'function runAddFilesWorker('), context);
  for (const count of [1, 12, 100, 500]) {
    const paths = Array.from({ length: count }, (_, i) => '/Users/synthetic/夜-' + i + '.png');
    const psd = { linkedFiles: paths.map(fullPath => ({ name: path.basename(fullPath), linkedFile: { fullPath } })) };
    const input = { psd, sourceIdentity: { dev: 1, ino: 2, size: 3, mtimeMs: 4 }, sourceDigest: 'a'.repeat(64) };
    let checks = 0, frames = 0, batches = 0, result;
    const lease = { current: () => true };
    const tx = context.createAddFilesPsdTransaction('synthetic', lease, () => { checks++; return true; }, () => {});
    try {
      await sendPsdRecords(input, async message => {
        frames++;
        if (message.type === 'record-batch') {
          batches++;
          assert.ok(Math.max(message.records.length * 2, Buffer.byteLength(message.records)) <= 65536 - 256);
        }
        result = await tx.consume(message);
        tx.check();
      }, { batchRecords: true });
      assert.deepEqual(Array.from(result.entries, item => item.filePath), paths);
      assert.equal(checks, 18 * count + 14);
      if (count === 1) {
        assert.equal(batches, 0);
        assert.equal(frames, 11);
      } else {
        assert.ok(batches > 0 && frames < count);
      }
    } finally { await tx.finish(); }
  }
});

test('PSD batches reject malformed, oversized and non-text records without staging files', async () => {
  const context = { fs, path, os, crypto, Buffer, setImmediate, MAX_PARSE_FILE_SIZE: 1024 };
  vm.runInNewContext(section('function createAddFilesPsdTransaction(', 'function runAddFilesWorker('), context);
  for (const records of ['{', ' '.repeat(65537), JSON.stringify(Array(8).fill(['embedded', 0, 'file']))]) {
    const tx = context.createAddFilesPsdTransaction('synthetic', { current: () => true }, () => true, () => {});
    try {
      await tx.consume({ type: 'begin', protocolVersion: 3,
        sourceIdentity: { dev: 1, ino: 2, size: 3, mtimeMs: 4 }, sourceDigest: 'b'.repeat(64) });
      await assert.rejects(tx.consume({ type: 'record-batch', records }), /asset_baseline_psd_worker_invalid_result/);
      assert.equal(tx.finalReceived, false);
    } finally { await tx.finish(); }
  }
});

test('package failure preserves the live watching project and token until durable completion', t => {
  const { store, root } = fixture(t);
  const controller = new ProjectLifecycleController();
  const project = { id: 'synthetic', status: 'paused' };
  const { activationToken } = controller.transition(project, events.START_WATCHING);
  store.set({ projects: [project], usage: { packagesThisMonth: 0, resetDate: '2026-01-01' } });
  const noop = () => {};
  const context = {
    store, path, Buffer, recordPresentationMediaExtractionProvenanceForProject: noop, recordPackageProvenance: noop,
    normalizeAutoCaptureProjectState: noop, normalizeProjectAssetReviewState: noop, safelyEnsureProjectProvenance: noop,
    getResetAwareUsageSnapshot: usage => ({ ...usage }),
  };
  vm.runInNewContext(section('function clonePackageCompletionValue(', 'function getCrateVersion('), context);
  const commit = stage => context.persistPackageCompletion(project.id, {
    completedStatus: stage.completedStatus, destFolder: root, packagedAt: 1,
  });
  const failed = controller.beginPackage(project);
  const set = store.set;
  store.set = () => { throw new Error('injected commit failure'); };
  try {
    assert.throws(() => commit(failed), /injected commit failure/);
  } finally { store.set = set; failed.settle(false); }
  assert.equal(project.status, 'watching');
  assert.equal(store.get('projects')[0].status, 'watching');
  assert.equal(store.get('usage').packagesThisMonth, 0);
  assert.ok(controller.isTokenCurrent(project.id, activationToken));
  const retry = controller.beginPackage(project);
  commit(retry);
  retry.settle(true);
  assert.equal(store.get('projects')[0].status, 'packaged');
  assert.equal(store.get('usage').packagesThisMonth, 1);
  assert.equal(controller.getActiveToken(project.id), null);
  assert.deepEqual(controller.getRecentHistory().map(row => row.event), [
    events.START_WATCHING, events.BEGIN_PACKAGE, events.FAIL_PACKAGE, events.BEGIN_PACKAGE, events.FINISH_PACKAGE,
  ]);
  const stale = controller.beginPackage(project);
  const newer = controller.transition(project, events.START_WATCHING);
  stale.settle(true);
  assert.ok(controller.isTokenCurrent(project.id, newer.activationToken));
  controller.transition(project, events.DELETE);
  assert.equal(controller.getActiveToken(project.id), null);
});

test('RSS controls warm retention even above 32 MiB and an idle shutdown exits once', async () => {
  for (const budget of [1, Number.MAX_SAFE_INTEGER]) {
    const port = new EventEmitter();
    const messages = [];
    const exits = [];
    port.postMessage = message => messages.push(message);
    startAddFilesRegexWorker(port, {
      maxPooledRssBytes: budget,
      parse: () => ({ sourceIdentity: { size: 48 * 1024 * 1024 }, paths: [] }),
      exit: code => exits.push(code),
    });
    port.emit('message', { type: 'parse', filePath: '/synthetic.ai', pooled: true, requestId: 1 });
    assert.equal(messages[0].keepAlive === true, budget > 1);
    port.emit('message', { type: 'shutdown' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(exits, [0]);
  }
});

test('disposal cancels a starting worker and drains its eventual exit before resolving', async () => {
  const child = new EventEmitter();
  let alive = false;
  child.kill = () => {
    if (!alive) return false;
    alive = false;
    setImmediate(() => child.emit('exit', 0));
    return true;
  };
  const context = { path, setImmediate, setTimeout, clearTimeout, utilityProcess: { fork: () => child },
    ADD_FILES_REGEX_WORKER_PATH: 'regex-worker' };
  vm.runInNewContext(section('function runAddFilesWorker(', 'async function assertDependableAssetBaselineSource('), context);
  const pending = context.runAddFilesRegexWorker('/synthetic.ai');
  let done = false;
  const disposal = context.disposeAddFilesWorkerPool().then(() => { done = true; });
  await assert.rejects(pending, /add_files_parser_cancelled/);
  assert.equal(done, false);
  alive = true;
  child.emit('spawn');
  await disposal;
  assert.equal(alive, false);
  assert.equal(context.getAddFilesWorkerPool().active.size, 0);
  assert.equal(context.getAddFilesWorkerPool().byPath.size, 0);
});

test('pool caps each kind independently and awaits overflow, expired and idle workers on disposal', async () => {
  const timers = new Map();
  const context = {
    setTimeout(callback, ms) { timers.set(callback, ms); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
  };
  vm.runInNewContext(section('function runAddFilesWorker(', 'async function assertDependableAssetBaselineSource('), context);
  const pool = context.getAddFilesWorkerPool();
  const children = [];
  const shutdowns = [];
  for (const kind of ['psd', 'regex']) {
    for (let i = 0; i < 3; i++) {
      const child = new EventEmitter();
      children.push(child);
      child.postMessage = message => {
        assert.equal(message.type, 'shutdown');
        shutdowns.push(child);
      };
      context.releasePooledAddFilesWorker(kind, child);
    }
    assert.equal(pool.byPath.get(kind).length, 2);
  }
  assert.equal(shutdowns.length, 2);
  const expire = pool.byPath.get('psd')[0].idleTimer;
  assert.equal(timers.get(expire), 30000);
  expire();
  assert.equal(shutdowns.length, 3);
  let disposed = false;
  const disposal = context.disposeAddFilesWorkerPool().then(() => { disposed = true; });
  assert.equal(new Set(shutdowns).size, children.length);
  for (const child of children.slice(0, -1)) child.emit('exit', 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(disposed, false, 'still waiting on the last overflow worker');
  children.at(-1).emit('exit', 0);
  await disposal;
  assert.equal(timers.size, 0);
  assert.equal(pool.closing.size, 0);
  assert.equal(pool.byPath.size, 0);
});
