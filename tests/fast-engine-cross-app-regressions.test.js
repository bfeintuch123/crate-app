'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
// Must run before parsers/native-helper loads: provides the Swift helper binary on macOS CI.
require('./native-helper-test-binary').ensureNativeHelperTestBinary();
const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { EventEmitter } = require('node:events');

const agPsd = require('ag-psd');
const { createAddFilesScanLease } = require('../parsers/add-files-operation');
const { startAddFilesPsdWorker } = require('../parsers/add-files-psd-worker');
const { startAddFilesRegexWorker } = require('../parsers/add-files-regex-worker');
const { normalizePsdExternalPath } = require('../parsers/xml-path');
const { CrateSqliteStore } = require('../parsers/sqlite-store');
const { AIParser } = require('../parsers/ai');
const { InDesignParser } = require('../parsers/indesign');
const { PowerPointParser } = require('../parsers/powerpoint');
const { packageMasterFile } = require('../parsers/index');
const { DEFAULT_BINARY_PATH, nativeHelper } = require('../parsers/native-helper');

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const psdWorkerPath = path.join(__dirname, '..', 'parsers', 'add-files-psd-worker.js');
const regexWorkerPath = path.join(__dirname, '..', 'parsers', 'add-files-regex-worker.js');
const hasNativeBinary = nativeHelper.isAvailable();

function sliceMain(start, end) {
  const a = mainSource.indexOf(start);
  const b = mainSource.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing main.js section ${start} -> ${end}`);
  return mainSource.slice(a, b);
}

// Build a minimal ZIP archive buffer in memory (stored or deflate) for synthetic
// .idml, .pptx, and .key fixtures without spawning external tools.
function buildSyntheticZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const method = Number.isInteger(entry.method) ? entry.method : (entry.deflate ? 8 : 0);
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const crc = zlib.crc32(rawData) >>> 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compData.length, 18);
    local.writeUInt32LE(rawData.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.unix ? ((3 << 8) | 20) : 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compData.length, 20);
    central.writeUInt32LE(rawData.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, compData);
    centralParts.push(central);
    offset += local.length + compData.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function createPsdTransactionHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fe-psd-tx-'));
  const children = new Set();
  const finishes = [];
  const productionCode = [
    'function normalizeTrackedFilePath(p) { return typeof p === "string" ? path.normalize(p) : ""; }',
    sliceMain('function collectWorkingSourceScanEvidence(', 'function publishWorkingSourceScan('),
    sliceMain('function sanitizeEmbeddedPsdAssetName(', 'function getEmbeddedPsdDedupKey('),
    sliceMain('function cacheSafetyError(', 'function ensureSafeCacheSegment('),
    sliceMain('function safeCacheTempPath(', 'function openVerifiedCacheFileSync('),
    sliceMain('function getAddFilesSourceIdentity(', 'async function assertDependableAssetBaselineSource('),
    sliceMain('async function getAddFilesCurrentSourceDigest(', '\n/**'),
  ].join('\n');

  const context = {
    fs,
    path,
    os: { tmpdir: () => root },
    crypto,
    process,
    Buffer,
    Uint8Array,
    ArrayBuffer,
    setImmediate,
    setTimeout,
    clearTimeout,
    console,
    fontHandoff: require('../parsers/font-handoff'),
    normalizePsdExternalPath,
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024,
    OWNER_ONLY_FILE_MODE: 0o600,
    ADD_FILES_PSD_WORKER_PATH: psdWorkerPath,
    ADD_FILES_REGEX_WORKER_PATH: regexWorkerPath,
    utilityProcess: {
      fork(modulePath) {
        const child = fork(modulePath, [], {
          serialization: 'advanced',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        child.postMessage = message => child.send(message);
        child.on('message', message => {
          if (message && message.bytes) message.bytes = new Uint8Array(message.bytes);
        });
        children.add(child);
        child.once('exit', () => children.delete(child));
        return child;
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(productionCode, context);

  t.after(async () => {
    await context.disposeAddFilesWorkerPool?.();
    for (const child of children) {
      try { child.kill(); } catch (_) {}
    }
    await Promise.allSettled(finishes.map(fn => fn()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  let counter = 0;
  async function runPsdWorkerAndTransaction(psdPath, projectId = `proj-${counter++}`) {
    const lease = createAddFilesScanLease({ timeoutMs: 10_000 });
    const releaseSlot = await context.acquireAddFilesPsdTransferSlot(lease);
    const tx = context.createAddFilesPsdTransaction(projectId, lease, () => true, releaseSlot);
    finishes.push(() => tx.finish());
    const result = await context.runAddFilesPsdWorker(psdPath, lease, tx);
    return { result, tx, projectId, context };
  }

  return { root, context, runPsdWorkerAndTransaction };
}

function createCcPsdBuffer({ externalFullPath, embeddedBytes = null }) {
  const linkedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const embeddedId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const children = [
    {
      name: 'Linked Photo',
      placedLayer: {
        id: linkedId,
        type: 'raster',
        transform: [0, 0, 1, 0, 1, 1, 0, 1],
        width: 1,
        height: 1,
      },
    },
  ];
  const linkedFiles = [
    {
      id: linkedId,
      name: 'external-photo.jpg',
      childDocumentID: '',
      linkedFile: {
        fileSize: 1234,
        name: 'external-photo.jpg',
        fullPath: externalFullPath,
        originalPath: externalFullPath,
        relativePath: 'external-photo.jpg',
      },
    },
  ];
  if (embeddedBytes) {
    children.push({
      name: 'Embedded Photo',
      placedLayer: {
        id: embeddedId,
        type: 'raster',
        transform: [0, 0, 1, 0, 1, 1, 0, 1],
        width: 1,
        height: 1,
      },
    });
    linkedFiles.push({
      id: embeddedId,
      name: 'embedded-photo.jpg',
      data: Buffer.from(embeddedBytes),
    });
  }
  return agPsd.writePsdBuffer({
    width: 4,
    height: 4,
    channels: 3,
    bitsPerChannel: 8,
    colorMode: 3,
    children,
    linkedFiles,
  });
}

test('Photoshop CC Project Package: file://// linked-only, mixed lnkE+lnk2, missing-external, and pooled worker reuse pass createAddFilesPsdTransaction', async t => {
  const { root, context, runPsdWorkerAndTransaction } = createPsdTransactionHarness(t);

  const assetDir = path.join(root, 'QA Assets');
  fs.mkdirSync(assetDir, { recursive: true });
  const existingJpg = path.join(assetDir, 'qa-external.jpg');
  fs.writeFileSync(existingJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  const missingJpg = path.join(assetDir, 'qa-missing.jpg');

  // 1. Linked-only CC PSD (four-slash file://// URI with literal space + trailing NUL)
  const linkedOnlyPsd = path.join(root, 'Linked_Only_CC.psd');
  fs.writeFileSync(linkedOnlyPsd, createCcPsdBuffer({ externalFullPath: `file:///${existingJpg}\0` }));
  const r1 = await runPsdWorkerAndTransaction(linkedOnlyPsd, 'proj-linked');
  assert.equal(r1.result.linkedInventory.framing.parsedAgreement, true);
  assert.equal(r1.result.linkedInventory.unresolved.length, 0);
  assert.deepEqual(Array.from(r1.result.entries, e => normalizePsdExternalPath(e.filePath)), [existingJpg]);
  const ev1 = JSON.parse(JSON.stringify(context.collectWorkingSourceScanEvidence([], r1.result.linkedInventory)));
  assert.deepEqual(ev1.requiredReferences, [{ path: existingJpg }]);
  assert.deepEqual(ev1.unresolved, []);
  await r1.tx.finish();

  // 2. Mixed CC PSD (lnkE external + lnk2 embedded) reusing the pooled PSD worker
  const embeddedPayload = Buffer.from('synthetic-embedded-smart-object-jpeg-payload-20495');
  const mixedPsd = path.join(root, 'Mixed_CC.psd');
  fs.writeFileSync(mixedPsd, createCcPsdBuffer({
    externalFullPath: `file:///${existingJpg}\0`,
    embeddedBytes: embeddedPayload,
  }));
  const r2 = await runPsdWorkerAndTransaction(mixedPsd, 'proj-mixed');
  assert.equal(r2.result.linkedInventory.framing.parsedAgreement, true);
  assert.equal(r2.result.linkedInventory.unresolved.length, 0);
  const promoted = r2.tx.promote();
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].source, 'psd-embedded');
  assert.equal(promoted[0].outputDigest, crypto.createHash('sha256').update(embeddedPayload).digest('hex'));
  assert.deepEqual(fs.readFileSync(promoted[0].filePath), embeddedPayload);
  const ev2 = JSON.parse(JSON.stringify(context.collectWorkingSourceScanEvidence([], r2.result.linkedInventory)));
  assert.deepEqual(ev2.requiredReferences, [{ path: existingJpg }]);
  r2.tx.accept({ files: [{ path: promoted[0].filePath }], pendingFiles: [] });
  await r2.tx.finish();

  // 3. Missing-external CC PSD: transaction succeeds and records normalized missing link in requiredReferences
  const missingPsd = path.join(root, 'Missing_Link_CC.psd');
  fs.writeFileSync(missingPsd, createCcPsdBuffer({ externalFullPath: `file:///${missingJpg}\0` }));
  const r3 = await runPsdWorkerAndTransaction(missingPsd, 'proj-missing');
  assert.equal(r3.result.linkedInventory.framing.parsedAgreement, true);
  assert.equal(r3.result.linkedInventory.unresolved.length, 0);
  const ev3 = JSON.parse(JSON.stringify(context.collectWorkingSourceScanEvidence([], r3.result.linkedInventory)));
  assert.deepEqual(ev3.requiredReferences, [{ path: missingJpg }]);
  assert.equal(fs.existsSync(ev3.requiredReferences[0].path), false);
  await r3.tx.finish();
});

test('SQLite stat-cache: main.js uses unified raster-thumbnail namespace and project delete clears persisted thumbnails', () => {
  assert.match(mainSource, /const RASTER_THUMBNAIL_STAT_CACHE_NAMESPACE = 'raster-thumbnail';/);
  assert.doesNotMatch(mainSource, /clearStatCache\?\.\('raster-thumb'\)/);
  assert.match(mainSource, /clearStatCache\?\.\(RASTER_THUMBNAIL_STAT_CACHE_NAMESPACE\)/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fe-statcache-'));
  try {
    const realDir = fs.realpathSync.native(dir);
    const sample = path.join(realDir, 'thumb.png');
    fs.writeFileSync(sample, Buffer.from([137, 80, 78, 71]));
    const st = fs.statSync(sample);
    const store = new CrateSqliteStore({ userDataRealPath: realDir });
    try {
      store.setStatCache('raster-thumbnail', sample, st, { dataUrl: 'data:image/png;base64,AA==' });
      store.setStatCache('font-inspect', sample, st, { sha256: 'abc' });
      assert.deepEqual(store.getStatCache('raster-thumbnail', sample, st), { dataUrl: 'data:image/png;base64,AA==' });
      store.clearStatCache('raster-thumbnail');
      assert.equal(store.getStatCache('raster-thumbnail', sample, st), null);
      assert.deepEqual(store.getStatCache('font-inspect', sample, st), { sha256: 'abc' });
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Illustrator (.ai): pooled regex worker reuse and native Swift PdfAiParser compressed/XMP entity parity', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fe-ai-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ai1 = path.join(dir, 'one.ai');
  const ai2 = path.join(dir, 'two.ai');
  const badAi = path.join(dir, 'corrupt.ai');
  fs.writeFileSync(ai1, '%PDF-1.6\n(/Users/synthetic/Studio/brand-logo.jpg)\n%%EOF\n');
  fs.writeFileSync(ai2, '%PDF-1.6\n(/Volumes/Shared/Hero Banner.png)\n%%EOF\n');
  fs.writeFileSync(badAi, 'NOT A PDF HEADER\n');

  // 1. Pooled regex worker across two valid .ai files (reusing one worker instance)
  const port = new EventEmitter();
  const outbound = [];
  let exits = 0;
  port.postMessage = msg => outbound.push(msg);
  startAddFilesRegexWorker(port, { exit: () => { exits += 1; }, idleTimeoutMs: 60_000 });

  port.emit('message', { data: { type: 'parse', filePath: ai1, pooled: true, requestId: 1 } });
  port.emit('message', { data: { type: 'parse', filePath: ai2, pooled: true, requestId: 2 } });
  assert.equal(outbound.length, 2);
  assert.equal(outbound[0].type, 'result');
  assert.equal(outbound[0].keepAlive, true);
  assert.deepEqual(outbound[0].result.paths, ['/Users/synthetic/Studio/brand-logo.jpg']);
  assert.equal(outbound[1].type, 'result');
  assert.equal(outbound[1].keepAlive, true);
  assert.deepEqual(outbound[1].result.paths, ['/Volumes/Shared/Hero Banner.png']);
  assert.equal(exits, 0);

  // Invalid PDF/AI structure still fails closed
  port.emit('message', { data: { type: 'parse', filePath: badAi, pooled: true, requestId: 3 } });
  assert.equal(outbound[2].type, 'error');
  assert.equal(outbound[2].error, 'asset_baseline_source_invalid_structure');

  // 2. Native AIParser with FlateDecode compressed stream + numeric XMP entities
  if (hasNativeBinary) {
    const compressedPayload = zlib.deflateSync(
      Buffer.from('<stRef:filePath>file:///Users/synthetic/A&#38;B&#x20;Studio/slide&#x27;s.jpg</stRef:filePath>')
    );
    const compressedAi = path.join(dir, 'compressed.ai');
    fs.writeFileSync(
      compressedAi,
      Buffer.concat([
        Buffer.from('%PDF-1.6\n1 0 obj\n<< /Filter /FlateDecode /Length ' + compressedPayload.length + ' >>\nstream\n'),
        compressedPayload,
        Buffer.from('\nendstream\nendobj\n%%EOF\n'),
      ])
    );
    const extracted = await new AIParser().extractAssets(compressedAi);
    assert.ok(extracted.some(a => a.path === "/Users/synthetic/A&B Studio/slide's.jpg"));
  }
});

test('InDesign (.idml & .indd): in-process ZIP reader decodes XML entities and rejects non-local URIs', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fe-indd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const idmlPath = path.join(dir, 'layout.idml');
  const spreadXml = [
    '<Spread>',
    '  <Link LinkResourceURI="file:///Users/synthetic/R&amp;D/hero%20shot.jpg" />',
    '  <Link LinkResourceURI="file:/Users/synthetic/Team&#38;Co/mark.png" />',
    '  <Link LinkResourceURI="file://evil-host/Users/synthetic/blocked.jpg" />',
    '  <Link LinkResourceURI="file:/%2FUsers/synthetic/smuggled.jpg" />',
    '</Spread>',
  ].join('\n');
  fs.writeFileSync(idmlPath, buildSyntheticZip([
    { name: 'mimetype', data: 'application/vnd.adobe.indesign-idml-package', deflate: false },
    { name: 'Spreads/Spread_u1.xml', data: spreadXml, deflate: true },
  ]));

  const idmlAssets = await new InDesignParser().extractAssets(idmlPath);
  const idmlPaths = idmlAssets.map(a => a.path).sort();
  assert.deepEqual(idmlPaths, [
    '/Users/synthetic/R&D/hero shot.jpg',
    '/Users/synthetic/Team&Co/mark.png',
  ]);

  const inddPath = path.join(dir, 'layout.indd');
  fs.writeFileSync(inddPath, Buffer.from('INDD\x00/Users/synthetic/Print/cover.tif\x00'));
  const inddAssets = await new InDesignParser().extractAssets(inddPath);
  assert.deepEqual(inddAssets.map(a => a.path), ['/Users/synthetic/Print/cover.tif']);
});

test('PowerPoint (.pptx) & Keynote (.key): in-process ZIP reader + OOXML external link rewrite + embedded extraction', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fe-pres-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const externalImg = path.join(dir, 'linked-chart.png');
  const pngPayload = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(600, 0x42)]);
  fs.writeFileSync(externalImg, pngPayload);

  const pptxPath = path.join(dir, 'deck.pptx');
  const slideRels = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="file://${encodeURI(externalImg)}" TargetMode="External"/>`,
    '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/embedded1.png"/>',
    '</Relationships>',
  ].join('\n');
  fs.writeFileSync(pptxPath, buildSyntheticZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', deflate: true },
    { name: 'ppt/slides/_rels/slide1.xml.rels', data: slideRels, deflate: true },
    { name: 'ppt/media/embedded1.png', data: pngPayload, deflate: true },
  ]));

  const pptxAssets = await new PowerPointParser().extractAssets(pptxPath);
  assert.ok(pptxAssets.some(a => a.source === 'pptx-linked' && a.path === externalImg && a.exists === true));
  assert.ok(pptxAssets.some(a => a.source === 'pptx-embedded' && a.zipPath === 'ppt/media/embedded1.png'));

  // Quick Package rewrites OOXML external link and extracts embedded media cleanly
  const outDir = path.join(dir, 'pptx-pkg');
  const pkg = await packageMasterFile(pptxPath, outDir);
  assert.equal(pkg.assetsMissing.length, 0);
  assert.ok(pkg.files.some(f => f.source === 'pptx-linked' && fs.existsSync(f.copied)));
  assert.ok(pkg.files.some(f => f.source === 'embedded' && fs.existsSync(f.copied)));

  // Keynote (.key) embedded media via in-process ZIP reader
  const keyPath = path.join(dir, 'pitch.key');
  const jpgPayload = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x11), Buffer.from([0xff, 0xd9])]);
  fs.writeFileSync(keyPath, buildSyntheticZip([
    { name: 'Index/Document.iwa', data: Buffer.from([1, 2, 3, 4]), deflate: true },
    { name: 'Data/slide-hero-1234.jpg', data: jpgPayload, deflate: false },
  ]));
  const keyAssets = await new PowerPointParser().extractAssets(keyPath);
  assert.equal(keyAssets.length, 1);
  assert.equal(keyAssets[0].source, 'keynote-embedded');
  assert.equal(keyAssets[0].zipPath, 'Data/slide-hero-1234.jpg');
});

test('main.js structural guards: denied second instance skips store & ready init, thumbnail write checks cache generation, in-scan cache is byte-bounded with transient tooLarge read', () => {
  // 1. Denied second instance (!gotLock) must not open/migrate SQLite/electron-store or run whenReady startup
  const lockBlock = sliceMain('const gotLock = app.requestSingleInstanceLock();', '// One-time migration:');
  assert.ok(lockBlock.includes('if (gotLock) {'), 'store initialization must be guarded by if (gotLock)');
  const readyBlock = sliceMain('app.whenReady().then(async () => {', 'if (localStoreStartupError)');
  assert.ok(readyBlock.includes('if (!gotLock) return;'), 'whenReady handler must bail early when !gotLock');

  // 2. Thumbnail write-back must check cache generation and account guard right before cache publication
  const thumbBlock = sliceMain('function getBoundedRasterThumbnail(', 'function getProjectOwnedFileVisualRequestError(');
  assert.ok(thumbBlock.includes('rasterThumbnailCacheGeneration !== capturedCacheGeneration'));
  assert.ok(thumbBlock.includes('if (encoded && canPublishThumbnail())'));

  // 3. Pre-package in-scan file cache enforces total byte budget while preserving transient uncached tooLarge scan
  const cacheBlock = sliceMain('const IN_SCAN_FILE_CACHE_MAX_BYTES =', 'const ordinaryPsdOutputBatches =');
  assert.ok(cacheBlock.includes('IN_SCAN_FILE_CACHE_MAX_BYTES'));
  assert.ok(cacheBlock.includes("return { tooLarge: true }"));
  const regexBlock = sliceMain('const regexScanStartedAt = Date.now();', 'const regexScanElapsedMs =');
  assert.ok(regexBlock.includes('if (cachedFile && cachedFile.tooLarge)'));
  assert.ok(regexBlock.includes('const transientBuf = await fs.promises.readFile(designFile.path);'));
});

test('main.js behavioral inScanFileCache: enforces LRU byte budget and propagates tooLarge without caching (A-P1-4 / Opus B3)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-inscan-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f1 = path.join(dir, 'a.ai');
  const f2 = path.join(dir, 'b.ai');
  const f3 = path.join(dir, 'big.psd');
  fs.writeFileSync(f1, Buffer.alloc(60, 0x41));
  fs.writeFileSync(f2, Buffer.alloc(60, 0x42));
  fs.writeFileSync(f3, Buffer.alloc(120, 0x43));

  const helperSlice = sliceMain('const rememberInScanFileEntry = (key, entry) => {', 'const ordinaryPsdOutputBatches =');
  const cacheCode = [
    'const IN_SCAN_FILE_CACHE_MAX_BYTES = 100;',
    'const MAX_PARSE_FILE_SIZE = 100;',
    'const inScanFileCache = new Map();',
    'let inScanFileCacheBytes = 0;',
    helperSlice,
    'function runGetInScanFileEntry(p) { return getInScanFileEntry(p); }',
    'function getCacheSummary() { return { keys: [...inScanFileCache.keys()], bytes: inScanFileCacheBytes }; }',
  ].join('\n');

  const ctx = {
    fs,
    Map,
    BigInt,
    normalizeTrackedFilePath: p => p,
  };
  vm.runInNewContext(cacheCode, ctx);

  const e1 = await ctx.runGetInScanFileEntry(f1);
  assert.equal(e1.buf.length, 60);
  assert.equal(ctx.getCacheSummary().bytes, 60);

  // Adding 60B f2 evicts 60B f1 so total stays <= 100B
  const e2 = await ctx.runGetInScanFileEntry(f2);
  assert.equal(e2.buf.length, 60);
  assert.deepEqual([...ctx.getCacheSummary().keys], [f2]);
  assert.equal(ctx.getCacheSummary().bytes, 60);

  // Oversized 120B f3 returns { tooLarge: true } and does not evict or enter cache
  const e3 = await ctx.runGetInScanFileEntry(f3);
  assert.equal(e3.tooLarge, true);
  assert.deepEqual([...ctx.getCacheSummary().keys], [f2]);
  assert.equal(ctx.getCacheSummary().bytes, 60);
});

test('main.js behavioral fence: in-flight getBoundedRasterThumbnail independently fences authGuard, global generation, and per-project epoch (A-P2-3)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-thumb-fence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const imgPath = path.join(dir, 'hero.png');
  fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  async function runScenario(invalidateFn, { expectPublished = false } = {}) {
    let resolveThumb;
    let notifyInFlight;
    const inFlightPromise = new Promise(resolve => { notifyInFlight = resolve; });
    const statCacheWrites = [];
    let authed = true;
    const thumbCode = [
      'const RASTER_THUMBNAIL_STAT_CACHE_NAMESPACE = "raster-thumbnail";',
      'const FILE_VISUAL_PIXEL_SIZE = 64;',
      'const FILE_VISUAL_MAX_RASTER_QUEUE = 8;',
      'const fileVisualProjectCache = new Map();',
      'const fileVisualProjectCacheEpochs = new Map();',
      'let fileVisualProjectCacheGeneration = 0;',
      'let fileVisualRasterWorkTail = Promise.resolve();',
      'let fileVisualRasterWorkPending = 0;',
      'const embeddedPsdReviewCache = new Map();',
      sliceMain('function getFileVisualProjectCacheEpoch(', 'function getCurrentFileVisualProjectCache('),
      sliceMain('function runSerializedFileVisualRasterWork(', 'function getProjectOwnedFileVisualRequestError('),
      'function getRasterThumbnailMemoryCacheSize() { return rasterThumbnailMemoryCache.size; }',
    ].join('\n');

    const ctx = {
      fs,
      path,
      accountSession: { canUseWorkspace: () => authed },
      store: {
        getStatCache: () => null,
        setStatCache: (...args) => { statCacheWrites.push(args); },
      },
      openPreflightedRasterSource: async p => {
        const handle = await fs.promises.open(p, 'r');
        const sourceStat = await handle.stat({ bigint: true });
        return { handle, sourceStat };
      },
      createProjectFileVisualRevisionFromStat: () => 'rev-1',
      sameOpenFileStat: () => true,
      createPrivateFileVisualSnapshot: async () => {
        const snapPath = path.join(dir, `snap-${Math.random().toString(16).slice(2)}.png`);
        fs.writeFileSync(snapPath, Buffer.from([137, 80, 78, 71]));
        const handle = await fs.promises.open(snapPath, 'r');
        const stat = await handle.stat({ bigint: true });
        return { path: snapPath, directory: dir, handle, stat };
      },
      assertPrivateFileVisualDirectory: async () => {},
      cleanupPrivateFileVisualSnapshot: async snap => {
        if (snap?.handle) try { await snap.handle.close(); } catch (_) {}
      },
      nativeImage: {
        createThumbnailFromPath: () => new Promise(resolve => {
          resolveThumb = resolve;
          notifyInFlight();
        }),
      },
      encodeBoundedFileVisual: () => 'data:image/png;base64,AAAA',
      Map,
      Promise,
      Math,
    };
    vm.runInNewContext(thumbCode, ctx);

    const authGuard = () => { if (!authed) throw new Error('logged_out'); };
    const pendingThumb = ctx.getBoundedRasterThumbnail('proj-1', { path: imgPath, ext: '.png' }, 'rev-1', authGuard);
    await inFlightPromise;
    invalidateFn({ ctx, setAuthed: v => { authed = v; } });
    resolveThumb({ fake: true });
    const result = await pendingThumb;
    if (expectPublished) {
      assert.equal(result, 'data:image/png;base64,AAAA');
      assert.equal(ctx.getRasterThumbnailMemoryCacheSize(), 1);
      assert.equal(statCacheWrites.length, 1);
    } else {
      assert.equal(result, null);
      assert.equal(ctx.getRasterThumbnailMemoryCacheSize(), 0);
      assert.equal(statCacheWrites.length, 0);
    }
  }

  // 0. Positive control: uninterrupted thumbnail publishes to memory + SQLite stat cache
  await runScenario(() => {}, { expectPublished: true });
  // 1. Auth guard alone (without clearing cache)
  await runScenario(({ setAuthed }) => setAuthed(false));
  // 2. Global cache generation alone (while still authorized)
  await runScenario(({ ctx }) => ctx.clearFileVisualProjectCache());
  // 3. Per-project cache epoch alone (while still authorized)
  await runScenario(({ ctx }) => ctx.clearFileVisualProjectCache('proj-1'));
});

test('main.js behavioral IPC coalescing: preserves valid caller over later stale token, emits unchanged-row refresh, drops on logout, omits full rows in Electron (G-P1 / A-P1-1 / N2)', async () => {
  const { ProjectIpcDeltaBridge } = require('../parsers/ipc-delta-bridge');
  const sendFnSource = sliceMain('function sendProjectFileStateToRenderer(', 'function projectWatchActivityTime(');

  const emitted = [];
  let authed = true;
  let accountEpoch = 1;
  let activeToken = 'tok-valid';
  const project = {
    id: 'proj-ipc',
    files: [{ path: '/Users/synthetic/a.jpg', name: 'a.jpg' }],
    pendingFiles: [{ path: '/Users/synthetic/p.png', name: 'p.png' }],
  };

  const bridge = new ProjectIpcDeltaBridge({ coalesceMs: 16 });
  const ctx = {
    projectIpcDeltaBridge: bridge,
    accountSession: { canUseWorkspace: () => authed },
    captureAccountAuthorization: () => {
      const capturedEpoch = accountEpoch;
      return () => {
        if (!authed || accountEpoch !== capturedEpoch) throw new Error('stale_account');
      };
    },
    isBoundWatchingActivationCurrent: (_projectId, token) => token === activeToken,
    getProjectByIdFast: id => (id === project.id ? project : null),
    syncAcceptedSourceWatchSubscriptions: () => {},
    getIllustratorScopedProjectView: p => ({ files: p.files, pendingFiles: p.pendingFiles }),
    sendToRenderer: (channel, payload) => { emitted.push({ channel, payload }); },
    process: { versions: { electron: '42.11.16' } },
  };
  vm.runInNewContext(sendFnSource, ctx);

  // 1. Valid caller followed immediately by a stale caller within the 16ms coalesce window
  ctx.sendProjectFileStateToRenderer('proj-ipc', 'tok-valid');
  ctx.sendProjectFileStateToRenderer('proj-ipc', 'tok-stale');
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(emitted.length, 2, 'must emit both files:updated and files:pending despite trailing stale caller');
  assert.equal(emitted[0].channel, 'files:updated');
  assert.equal(emitted[1].channel, 'files:pending');
  assert.equal(emitted[0].payload.files, undefined, 'Electron IPC payload must omit unused full files array');
  assert.equal(emitted[1].payload.pendingFiles, undefined, 'Electron IPC payload must omit unused full pendingFiles array');
  assert.deepEqual({ ...emitted[0].payload.counts }, { files: 1, pending: 1 });

  // 2. Unchanged rows still emit refresh notifications (N2)
  emitted.length = 0;
  ctx.sendProjectFileStateToRenderer('proj-ipc', 'tok-valid');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(emitted.length, 2, 'unchanged rows must not suppress renderer refresh');
  assert.equal(emitted[0].payload.revision, 2);

  // 3. Account logout / clearAll cancels pending coalesced notification before timer fires
  emitted.length = 0;
  ctx.sendProjectFileStateToRenderer('proj-ipc', 'tok-valid');
  authed = false;
  accountEpoch += 1;
  bridge.clearAll();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(emitted.length, 0, 'logout + clearAll must drop queued notifications');

  // 3b. Paired caller fence: Caller A (valid token, stale account) + Caller B (stale token, valid account)
  // must NOT cross-pair into an authorized emission (Fable paired-caller check).
  authed = true;
  emitted.length = 0;
  ctx.sendProjectFileStateToRenderer('proj-ipc', 'tok-valid'); // captured under epoch 2
  accountEpoch += 1; // invalidates Caller A's account
  ctx.sendProjectFileStateToRenderer('proj-ipc', 'tok-stale'); // captured under epoch 3, but stale token
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(emitted.length, 0, 'valid token from stale account must not pair with valid account from stale token');

  // 4. Non-Electron path: if activation becomes stale during files:updated send, pendingSnap must not advance
  authed = true;
  const nonElectronBridge = new ProjectIpcDeltaBridge({ coalesceMs: 0 });
  const nonElectronEmitted = [];
  let dropAfterFirstSend = true;
  const ctx2 = {
    projectIpcDeltaBridge: nonElectronBridge,
    accountSession: { canUseWorkspace: () => authed },
    captureAccountAuthorization: () => () => {},
    isBoundWatchingActivationCurrent: (_projectId, token) => token === activeToken,
    getProjectByIdFast: id => (id === project.id ? project : null),
    syncAcceptedSourceWatchSubscriptions: () => {},
    getIllustratorScopedProjectView: p => ({ files: p.files, pendingFiles: p.pendingFiles }),
    sendToRenderer: (channel, payload) => {
      nonElectronEmitted.push({ channel, payload });
      if (dropAfterFirstSend && channel === 'files:updated') {
        activeToken = 'tok-new';
      }
    },
    process: { versions: {} },
  };
  vm.runInNewContext(sendFnSource, ctx2);
  ctx2.sendProjectFileStateToRenderer('proj-ipc', 'tok-valid');
  assert.equal(nonElectronEmitted.length, 1, 'files:pending must be skipped once token becomes stale');
  assert.equal(nonElectronEmitted[0].channel, 'files:updated');
  assert.equal(nonElectronBridge.projectState.get('proj-ipc').pendingSnap, null, 'pendingSnap must not advance for unsent files:pending');

  // Next call with new valid token still sees pendingDelta.changed === true
  dropAfterFirstSend = false;
  nonElectronEmitted.length = 0;
  ctx2.sendProjectFileStateToRenderer('proj-ipc', 'tok-new');
  assert.equal(nonElectronEmitted.length, 2);
  assert.equal(nonElectronEmitted[1].channel, 'files:pending');
  assert.equal(nonElectronEmitted[1].payload.delta.changed, true);
});

test('main.js behavioral project write: mutateProject through the per-project SQLite store resolves each project row once and stores the same rows (write cost)', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fe-write-cost-'));
  let store = null;
  t.after(() => {
    if (store) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const realDir = fs.realpathSync.native(dir);
  const assets = path.join(realDir, 'Assets');
  fs.mkdirSync(assets);
  store = new CrateSqliteStore({ userDataRealPath: realDir, defaults: { projects: [] } });

  // The real write path and the real row-key functions, over the real per-project store. Only fs.realpathSync.native
  // is wrapped, to count path lookups. Every other step of a write is a no-op here, so the counts below are exact.
  let lookups = 0;
  const realpathSync = Object.assign((...args) => fs.realpathSync(...args), {
    native: (...args) => { lookups += 1; return fs.realpathSync.native(...args); },
  });
  const ctx = {
    fs: { ...fs, realpathSync },
    path,
    crypto,
    URL,
    store,
    getProjects: () => { throw new Error('a per-project write must not read the whole project list'); },
    migrateProjectFigmaLinkPrivacy: () => false,
    clearPersistedCurrentSessionFilesystemEvidence: () => false,
    normalizeProjectAssetReviewState: () => false,
    clearFileVisualProjectCache: () => {},
    capturePsdReceiptHeldMembers: () => null,
    createLiveObservedFileStageContext: () => null,
    safelyEnsureProjectProvenance: () => {},
    retireRemovedPsdReceiptHolds: () => {},
    scheduleNeedsSaveNotificationSync: () => {},
    pruneExcludedAutoCapturedFiles: () => false,
    cleanupBroadObserverProjectState: () => false,
    pruneShadowedExcludedPendingRecords: () => false,
    shouldKeepPendingFileForSession: () => true,
    isWeakBroadObserverFile: () => false,
    getFileCaptureSource: file => file.source,
    pruneLiveEvidenceLedger: () => {},
    sanitizeEmbeddedPsdAssetName: name => `${name || ''}`,
  };
  vm.runInNewContext([
    sliceMain('function normalizeTrackedFilePath(', '// L1: Cache stat results'),
    sliceMain('function deduplicateFiles(', 'const LIVE_CAPTURE_DECISIONS'),
    sliceMain('function getTrackedFileKeySet(', '// Request-local indexes'),
    sliceMain('function normalizeAutoCaptureProjectState(', 'function buildAutoCaptureFileEntry('),
    sliceMain('const FIGMA_LOGICAL_FILE_ID_PREFIX =', 'const FIGMA_BULK_DEFER_THRESHOLD ='),
    sliceMain('function isLogicalFigmaAssetFile(', 'function isDeferredFigmaAssetFile('),
    sliceMain('function getEmbeddedPsdDedupKey(', '// --- lsof Polling'),
    sliceMain('function mutateProject(', '// FIX 2 (C2): Track in-flight pre-package scans'),
  ].join('\n'), ctx);

  const at = name => path.join(assets, name);
  const rowsOf = {
    linked: index => ({ path: at(`Linked_${index}.png`), name: `Linked_${index}.png`, ext: '.png', addedAt: 1, source: 'indd-linked', projectRole: 'asset' }),
    figma: index => ({ path: at(`Figma_${index}.png`), name: `Figma_${index}.png`, ext: '.png', addedAt: 1, source: 'figma-auto',
      figmaFileKey: 'SYNTHETICKEY', figmaAssetDedupKey: `SYNTHETICKEY:ref-${index}` }),
    embedded: index => ({ path: at(`Art_${index % 4}.psd`), name: `Layer_${index}.png`, ext: '.png', addedAt: 1, source: 'scan-on-save-embedded',
      embedded: true, parentPsd: at(`Art_${index % 4}.psd`), embeddedOriginalName: `Layer_${index}.png`, embeddedIndex: index }),
  };
  const write = (files, pendingFiles = []) => {
    store.upsertProject({ id: 'proj-write-cost', name: 'Write cost', status: 'paused', files, pendingFiles });
    lookups = 0;
    ctx.mutateProject('proj-write-cost', () => ({}));
    return { lookups, stored: store.getProjectById('proj-write-cost') };
  };

  // 1. One lookup per project row, at two sizes, for linked, Figma and logical embedded Photoshop rows. Every row is
  //    read back from SQLite as a new object, as in the app, and every row is stored again unchanged.
  for (const [kind, rowOf] of Object.entries(rowsOf)) {
    for (const count of [60, 240]) {
      const files = Array.from({ length: count }, (_, index) => rowOf(index));
      for (const file of files) fs.writeFileSync(file.path, 'x');
      const result = write(files);
      assert.equal(result.lookups, count, `${kind}: ${count} project rows must cost ${count} path lookups in one write`);
      assert.deepEqual(result.stored.files, files, `${kind}: the stored rows are unchanged`);
      assert.deepEqual(result.stored.pendingFiles, []);
    }
  }

  // 2. The keys carried from the dedup pass are the keys the rest of the write needs: a second spelling of a project
  //    file is still dropped, a waiting row that is already a project file is still dropped, and each waiting row
  //    still costs its own single lookup.
  fs.symlinkSync(at('Linked_0.png'), at('Alias_0.png'));
  fs.symlinkSync(at('Linked_2.png'), at('Alias_2.png'));
  const files = [
    rowsOf.linked(0),
    { ...rowsOf.linked(0), path: at('Alias_0.png'), name: 'Alias_0.png' },
    rowsOf.linked(1),
    rowsOf.embedded(0),
    rowsOf.embedded(0),
  ];
  const pendingFiles = [
    { ...rowsOf.linked(1), path: path.join(assets, '..', 'Assets', 'Linked_1.png') },
    rowsOf.linked(2),
    { ...rowsOf.linked(2), path: at('Alias_2.png'), name: 'Alias_2.png' },
  ];
  const mixed = write(files, pendingFiles);
  assert.equal(mixed.lookups, files.length + pendingFiles.length, 'one lookup per project row and one per waiting row');
  assert.deepEqual(mixed.stored.files, [rowsOf.linked(0), rowsOf.linked(1), rowsOf.embedded(0)]);
  assert.deepEqual(mixed.stored.pendingFiles, [rowsOf.linked(2)]);
});

// The real project-write path from main.js (mutateProject, normalizeAutoCaptureProjectState, deduplicateFiles, the
// row-key functions and the excluded-record prune) over a real per-project SQLite store and real files. Only fs is
// wrapped: every path lookup, file size read and file content read made by that code is logged in order, and a
// test can run code just before one of them. Every other step of a write is a no-op.
function createProjectWriteHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fe-write-path-'));
  let store = null;
  t.after(() => {
    if (store) store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const realDir = fs.realpathSync.native(dir);
  const assets = path.join(realDir, 'Assets');
  fs.mkdirSync(assets);
  store = new CrateSqliteStore({ userDataRealPath: realDir, defaults: { projects: [] } });

  const log = [];
  let before = null;
  const logged = (kind, call) => (target, ...rest) => {
    if (before) before(kind, target);
    log.push(kind);
    return call(target, ...rest);
  };
  const ctx = {
    Map,
    fs: {
      ...fs,
      realpathSync: Object.assign((...args) => fs.realpathSync(...args), { native: logged('lookup', (...args) => fs.realpathSync.native(...args)) }),
      statSync: logged('size', (...args) => fs.statSync(...args)),
      readFileSync: logged('content', (...args) => fs.readFileSync(...args)),
    },
    path,
    crypto,
    URL,
    store,
    getProjects: () => { throw new Error('a per-project write must not read the whole project list'); },
    migrateProjectFigmaLinkPrivacy: () => false,
    clearPersistedCurrentSessionFilesystemEvidence: () => false,
    normalizeProjectAssetReviewState: () => false,
    clearFileVisualProjectCache: () => {},
    capturePsdReceiptHeldMembers: () => null,
    createLiveObservedFileStageContext: (project, _outputs, watcherPaths) => ({ project, watcherPaths }),
    safelyEnsureProjectProvenance: () => {},
    retireRemovedPsdReceiptHolds: () => {},
    scheduleNeedsSaveNotificationSync: () => {},
    pruneExcludedAutoCapturedFiles: () => false,
    cleanupBroadObserverProjectState: () => false,
    shouldKeepPendingFileForSession: () => true,
    isWeakBroadObserverFile: () => false,
    getFileCaptureSource: file => file.source,
    pruneLiveEvidenceLedger: () => {},
    sanitizeEmbeddedPsdAssetName: name => `${name || ''}`,
    getExactAppFamilyMarker: value => value || null,
  };
  vm.runInNewContext([
    sliceMain('function normalizeTrackedFilePath(', '// L1: Cache stat results'),
    sliceMain('function deduplicateFiles(', 'const LIVE_CAPTURE_DECISIONS'),
    sliceMain('function getTrackedFileKeySet(', '// Request-local indexes'),
    sliceMain('function normalizeAutoCaptureProjectState(', 'function buildAutoCaptureFileEntry('),
    sliceMain('const EXCLUDED_PENDING_RECORD_VERSION = 1;', 'function createExcludedPendingRecord('),
    sliceMain('function pruneShadowedExcludedPendingRecords(', '// The Excluded tab shows valid'),
    sliceMain('const FIGMA_LOGICAL_FILE_ID_PREFIX =', 'const FIGMA_BULK_DEFER_THRESHOLD ='),
    sliceMain('function isLogicalFigmaAssetFile(', 'function isDeferredFigmaAssetFile('),
    sliceMain('function getEmbeddedPsdDedupKey(', '// --- lsof Polling'),
    sliceMain('function mutateProject(', '// FIX 2 (C2): Track in-flight pre-package scans'),
  ].join('\n'), ctx);

  const at = name => path.join(assets, name);
  const put = (name, bytes) => { fs.writeFileSync(at(name), bytes); return at(name); };
  const row = (name, source, extra = {}) => ({ path: at(name), name, ext: path.extname(name).toLowerCase(), addedAt: 1, source, ...extra });
  return {
    assets, at, put, row,
    excluded: name => ({ path: at(name), name, ext: path.extname(name).toLowerCase(), source: 'indd-linked', excludedRecordVersion: 1, excludedAt: 1 }),
    onNext: fn => { before = fn; },
    // deduplicateFiles alone, as plain arrays of this realm.
    select: rows => { log.length = 0; return [...ctx.deduplicateFiles(rows)]; },
    count: kind => log.filter(entry => entry === kind).length,
    // True when no file was sized or read after the first path lookup.
    diskWorkBeforeLookups: () => log.indexOf('lookup') === -1 || !log.slice(log.indexOf('lookup')).some(entry => entry !== 'lookup'),
    write(project, observedAlias = null) {
      store.upsertProject({ id: 'proj-write-path', name: 'Write path', status: 'paused', pendingFiles: [], ...project });
      const watcherPaths = observedAlias ? new Map() : null;
      if (observedAlias) {
        ctx.normalizeTrackedFilePath(observedAlias, watcherPaths);
        assert.ok(watcherPaths.has(observedAlias));
      }
      log.length = 0;
      ctx.mutateProject('proj-write-path', () => ({}), { watcherPaths });
      before = null;
      return store.getProjectById('proj-write-path');
    },
  };
}

test('main.js behavioral project write: a path retargeted while a presentation or embedded-media file is read is seen by the whole write (stale path)', async t => {
  // An accepted row is a symlink. While the write reads another row's file (its content for presentation media,
  // its size for embedded media) another program points the symlink at a file that is waiting in Needs Review
  // and is also remembered as excluded. The write must treat that file as accepted everywhere: the waiting row
  // and the excluded record both go, in this same write.
  const cases = [
    { name: 'presentation media', slow: 'content', source: 'scan-on-save-presentation', slowName: 'Deck — image1.png' },
    { name: 'embedded media', slow: 'size', source: 'embedded-media', slowName: 'Embedded_1.png' },
    { name: 'failed embedded-media stat', slow: 'size', source: 'embedded-media', slowName: 'Missing.png', missing: true },
  ];
  for (const { name, slow, source, slowName, missing } of cases) {
    for (const watcher of [false, true]) await t.test(name + (watcher ? ' after a watcher lookup' : ''), st => {
      const h = createProjectWriteHarness(st);
      h.put('First.png', 'first target');
      h.put('Second.png', 'second target');
      if (!missing) h.put(slowName, 'slow row');
      fs.symlinkSync(h.at('First.png'), h.at('Alias.png'));
      const files = [h.row('Alias.png', 'indd-linked'), h.row(slowName, source)];
      if (slow === 'content') {
        h.put('Deck — image1_1.png', 'different picture');
        files.push(h.row('Deck — image1_1.png', source));
      }
      let retargets = 0;
      h.onNext((kind, target) => {
        if (kind !== slow) return;
        if (kind === 'content') {
          if (fs.fstatSync(target).ino !== fs.statSync(h.at(slowName)).ino) return;
        } else if (target !== h.at(slowName)) return;
        retargets += 1;
        fs.unlinkSync(h.at('Alias.png'));
        fs.symlinkSync(h.at('Second.png'), h.at('Alias.png'));
      });
      const stored = h.write({ files, pendingFiles: [h.row('Second.png', 'indd-linked')], excludedPendingFiles: [h.excluded('Second.png')] },
        watcher ? h.at('Alias.png') : null);
      assert.equal(retargets, 1, 'the symlink was retargeted once, while that one file was being read');
      assert.deepEqual(stored.files, files, 'all project rows are kept');
      assert.equal(h.diskWorkBeforeLookups(), true);
      assert.deepEqual(stored.pendingFiles, [], 'the waiting row for the file the symlink now points to is dropped in this write');
      assert.deepEqual(stored.excludedPendingFiles, [], 'the excluded record for that file is retired in this write');
    });
  }
});

test('a noncolliding presentation name does not force a second watcher path pass', t => {
  const h = createProjectWriteHarness(t);
  const anchor = h.put('Anchor.png', 'anchor');
  h.put('Deck — image1.png', 'image');
  const files = [h.row('Anchor.png', 'manual-browse'), h.row('Deck — image1.png', 'scan-on-save-presentation')];
  assert.deepEqual(h.write({ files }, anchor).files, files);
  assert.equal(h.count('content'), 0);
  assert.equal(h.count('lookup'), 1, 'only the presentation image still needs a lookup');
});

test('main.js behavioral project write: one path lookup per row with presentation and embedded-media rows and with waiting and excluded rows, and no file is read after the first lookup (write cost)', t => {
  const h = createProjectWriteHarness(t);
  const presentation = index => h.row(`Deck — image${index}.png`, 'scan-on-save-presentation');
  const embeddedMedia = index => h.row(`Embedded_${index}.png`, 'embedded-media');
  const linked = index => h.row(`Linked_${index}.png`, 'indd-linked', { projectRole: 'asset' });
  const figma = index => h.row(`Figma_${index}.png`, 'figma-auto', { figmaFileKey: 'SYNTHETICKEY', figmaAssetDedupKey: `SYNTHETICKEY:ref-${index}` });
  const embeddedPsd = index => ({ path: h.at('Art.psd'), name: `Layer_${index}.png`, ext: '.png', addedAt: 1, source: 'scan-on-save-embedded',
    embedded: true, parentPsd: h.at('Art.psd'), embeddedOriginalName: `Layer_${index}.png`, embeddedIndex: index });
  const make = (rowOf, count) => Array.from({ length: count }, (_, index) => {
    const made = rowOf(index);
    // Different bytes and a different length for every file, so neither content nor size merges two rows.
    fs.writeFileSync(made.path, `${made.name} ${'x'.repeat(index)}`);
    return made;
  });

  // 1. Only colliding generated presentation names need content reads.
  const collision = index => h.row(`Deck — photo_${index}.png`, 'scan-on-save-presentation');
  for (const [kind, rowOf, read] of [
    ['singleton', presentation, 'content'], ['collision', collision, 'content'], ['embedded media', embeddedMedia, 'size'],
  ]) {
    for (const count of [40, 160]) {
      const files = make(rowOf, count);
      const stored = h.write({ files });
      assert.deepEqual(stored.files, files, `${kind}: the stored rows are unchanged`);
      assert.equal(h.count('lookup'), count, `${kind}: ${count} project rows must cost ${count} path lookups in one write`);
      assert.equal(h.count(read), kind === 'singleton' ? 0 : count, `${kind}: expected disk work per file`);
      assert.equal(h.diskWorkBeforeLookups(), true, `${kind}: no file is sized or read after the first path lookup`);
    }
  }

  // 2. A mixed project with rows waiting in Needs Review and remembered exclusions: one lookup for each project
  //    row, each waiting row and each excluded record, and still nothing read after the first lookup.
  const files = [...make(linked, 30), ...make(presentation, 20), ...make(embeddedMedia, 20), ...make(figma, 10), ...make(embeddedPsd, 10)];
  const pendingFiles = make(index => h.row(`Waiting_${index}.png`, 'indd-linked'), 6);
  const excludedPendingFiles = Array.from({ length: 4 }, (_, index) => h.excluded(`Excluded_${index}.png`));
  const mixed = h.write({ files, pendingFiles, excludedPendingFiles });
  assert.deepEqual(mixed.files, files);
  assert.deepEqual(mixed.pendingFiles, pendingFiles);
  assert.deepEqual(mixed.excludedPendingFiles, excludedPendingFiles);
  assert.equal(h.count('lookup'), files.length + pendingFiles.length + excludedPendingFiles.length, 'one lookup per project row, waiting row and excluded record');
  assert.equal(h.count('content'), 0, 'unique presentation names need no content reads');
  assert.equal(h.count('size'), 20, 'embedded-media files are sized once each');
  assert.equal(h.diskWorkBeforeLookups(), true, 'no file is sized or read after the first path lookup');
});

test('main.js behavioral deduplicateFiles: which rows are kept does not depend on when files are read (selection order, duplicate paths, odd rows)', t => {
  const h = createProjectWriteHarness(t);
  fs.mkdirSync(h.at('Other'));
  const names = rows => rows.map(entry => entry.id);

  // 1. Path dedup runs first, and the later passes only see its survivors. In each case the second row is the
  //    same file as the first, and the third row would be merged into the second by a later pass. Because the
  //    second row is already gone, the third is kept. Deciding by size, content or Figma identity before the
  //    path would drop it.
  h.put('Shared.png', 'same bytes');
  h.put(path.join('Other', 'Shared.png'), 'same bytes');
  assert.deepEqual(names(h.select([
    { id: 'linked', ...h.row('Shared.png', 'indd-linked') },
    { id: 'media-same-file', ...h.row('Shared.png', 'embedded-media') },
    { id: 'media-same-name-and-size', ...h.row(path.join('Other', 'Shared.png'), 'embedded-media') },
  ])), ['linked', 'media-same-name-and-size'], 'embedded media');
  h.put('Deck — image1.jpg', 'slide picture');
  h.put('Deck — image1_1.jpg', 'slide picture');
  assert.deepEqual(names(h.select([
    { id: 'linked', ...h.row('Deck — image1.jpg', 'indd-linked') },
    { id: 'presentation-same-file', ...h.row('Deck — image1.jpg', 'scan-on-save-presentation') },
    { id: 'presentation-same-name-and-content', ...h.row('Deck — image1_1.jpg', 'scan-on-save-presentation') },
  ])), ['linked', 'presentation-same-name-and-content'], 'presentation media');
  h.put('Figma_A.png', 'figma a');
  h.put('Figma_B.png', 'figma b');
  assert.deepEqual(names(h.select([
    { id: 'linked', ...h.row('Figma_A.png', 'indd-linked') },
    { id: 'figma-same-file', ...h.row('Figma_A.png', 'figma-auto', { figmaAssetDedupKey: 'SYNTHETICKEY:ref' }) },
    { id: 'figma-same-identity', ...h.row('Figma_B.png', 'figma-auto', { figmaAssetDedupKey: 'SYNTHETICKEY:ref' }) },
  ])), ['linked', 'figma-same-identity'], 'Figma');

  // 2. The merges themselves: the same generated name and content, or the same name and size, keeps the first.
  assert.deepEqual(names(h.select([
    { id: 'first', ...h.row('Deck — image1.jpg', 'scan-on-save-presentation') },
    { id: 'second', ...h.row('Deck — image1_1.jpg', 'scan-on-save-presentation') },
  ])), ['first'], 'two saves of one presentation picture');
  assert.deepEqual(names(h.select([
    { id: 'first', ...h.row('Shared.png', 'embedded-media') },
    { id: 'second', ...h.row(path.join('Other', 'Shared.png'), 'embedded-media') },
  ])), ['first'], 'two copies of one embedded picture');

  // 3. One raw path listed twice is read once.
  assert.deepEqual(names(h.select([
    { id: 'first', ...h.row('Deck — image1.jpg', 'scan-on-save-presentation') },
    { id: 'again', ...h.row('Deck — image1.jpg', 'scan-on-save-presentation') },
  ])), ['first']);
  assert.equal(h.count('content'), 1, 'the file behind a repeated raw path is read once');
  assert.deepEqual(names(h.select([
    { id: 'first', ...h.row('Shared.png', 'embedded-media') },
    { id: 'again', ...h.row('Shared.png', 'embedded-media') },
  ])), ['first']);
  assert.equal(h.count('size'), 1, 'the file behind a repeated raw path is sized once');

  // 4. Rows that cannot be read are kept, and odd rows fail exactly where they always did.
  assert.deepEqual(names(h.select([
    { id: 'missing-presentation', ...h.row('Deck — gone.jpg', 'scan-on-save-presentation') },
    { id: 'missing-media', ...h.row('Gone.png', 'embedded-media') },
    { id: 'presentation-without-extension', ...h.row('Deck', 'scan-on-save-presentation') },
    { id: 'presentation-path-not-a-string', name: 'Deck — image9.jpg', source: 'scan-on-save-presentation', path: { not: 'a path' } },
  ])), ['missing-presentation', 'missing-media', 'presentation-without-extension', 'presentation-path-not-a-string']);
  // An embedded-media row whose path is not a string has the same empty path key as the row before it.
  assert.deepEqual(names(h.select([
    { id: 'presentation-path-not-a-string', name: 'Deck — image9.jpg', source: 'scan-on-save-presentation', path: { not: 'a path' } },
    { id: 'media-path-not-a-string', name: 'Media.png', source: 'embedded-media', path: { not: 'a path' } },
  ])), ['presentation-path-not-a-string']);
  const isTypeError = error => !!error && error.name === 'TypeError';
  h.put('Deck — image2.jpg', 'another slide picture');
  assert.throws(() => h.select([{ id: 'name-not-a-string', ...h.row('Deck — image2.jpg', 'scan-on-save-presentation'), name: 7 }]), isTypeError,
    'a presentation row whose name is not a string still fails in the content pass');
  assert.equal(h.count('content'), 0, 'and its file is not read first');
  assert.throws(() => h.select([h.row('Shared.png', 'embedded-media'), null]), isTypeError, 'a null row still fails in the path pass');
  assert.throws(() => h.select('not an array'), isTypeError, 'an input that is not an array still fails');
});

test('Keynote (.key) & PPTX: safely reject colliding non-UTF-8 ZIP media entry names while preserving unambiguous legacy entries (A8)', async t => {
  const { openZipArchive } = require('../parsers/zip-reader');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-keynote-a8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const imgA = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x41)]);
  const imgB = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x42)]);
  const imgValid = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x43)]);

  // 1. Two distinct non-UTF-8 member names that both lossily decode to Data/photo-\uFFFD.jpg
  const collidingKeyPath = path.join(dir, 'colliding-legacy.key');
  const nameA = Buffer.concat([Buffer.from('Data/photo-'), Buffer.from([0x80]), Buffer.from('.jpg')]);
  const nameB = Buffer.concat([Buffer.from('Data/photo-'), Buffer.from([0x81]), Buffer.from('.jpg')]);
  fs.writeFileSync(collidingKeyPath, buildSyntheticZip([
    { name: 'Data/valid-1001.jpg', data: imgValid },
    { name: nameA, data: imgA },
    { name: nameB, data: imgB },
  ]));

  const archive = openZipArchive(collidingKeyPath);
  t.after(() => archive && archive.close());
  assert.ok(archive);
  assert.equal(archive.hasAmbiguousPath('Data/photo-\uFFFD.jpg'), true);
  assert.equal(archive.findEntries('Data/photo-\uFFFD.jpg').every(e => e.nameValidUtf8 === false), true);

  const inspectionErrors = [];
  const parser = new PowerPointParser();
  const discovered = await parser.extractAssets(collidingKeyPath, {
    onInspectionError: err => inspectionErrors.push(err),
  });
  assert.equal(inspectionErrors.length, 1, 'ambiguous legacy Keynote entry names must report an inspection error');
  assert.deepEqual(discovered, [], 'must not return a silently truncated asset list');

  // Direct extractToDirectory with the collided decoded path must also refuse instead of extracting member A
  const extractOutDir = path.join(dir, 'out-colliding');
  fs.mkdirSync(extractOutDir, { recursive: true });
  const extractionErrors = [];
  const extracted = await parser.extractToDirectory(
    collidingKeyPath,
    extractOutDir,
    [{ path: 'photo-\uFFFD.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/photo-\uFFFD.jpg', size: imgA.length }],
    { onExtractionError: err => extractionErrors.push(err) }
  );
  assert.equal(extractionErrors.length, 1, 'ambiguous direct extraction must report an extraction error');
  assert.deepEqual(extracted, []);
  assert.deepEqual(fs.readdirSync(extractOutDir), []);

  // Direct PPTX extraction with colliding non-UTF-8 media names must also refuse via hasAmbiguousPath
  const collidingPptxPath = path.join(dir, 'colliding-legacy.pptx');
  const pptNameA = Buffer.concat([Buffer.from('ppt/media/img-'), Buffer.from([0x80]), Buffer.from('.jpg')]);
  const pptNameB = Buffer.concat([Buffer.from('ppt/media/img-'), Buffer.from([0x81]), Buffer.from('.jpg')]);
  fs.writeFileSync(collidingPptxPath, buildSyntheticZip([
    { name: pptNameA, data: imgA },
    { name: pptNameB, data: imgB },
  ]));
  const pptOutDir = path.join(dir, 'out-colliding-pptx');
  fs.mkdirSync(pptOutDir, { recursive: true });
  const pptExtErrors = [];
  const pptExtracted = await parser.extractToDirectory(
    collidingPptxPath,
    pptOutDir,
    [{ path: 'img-\uFFFD.jpg', source: 'pptx-embedded', exists: true, zipPath: 'ppt/media/img-\uFFFD.jpg', size: imgA.length }],
    { onExtractionError: err => pptExtErrors.push(err) }
  );
  assert.equal(pptExtErrors.length, 1, 'ambiguous PPTX direct extraction must report an extraction error');
  assert.deepEqual(pptExtracted, []);
  assert.deepEqual(fs.readdirSync(pptOutDir), []);

  // 2. Unambiguous single non-UTF-8 legacy media name in Keynote is preserved and extracted cleanly
  const singleLegacyKeyPath = path.join(dir, 'single-legacy.key');
  const legacyName = Buffer.concat([Buffer.from('Data/caf'), Buffer.from([0x8e]), Buffer.from('-2001.jpg')]);
  fs.writeFileSync(singleLegacyKeyPath, buildSyntheticZip([{ name: legacyName, data: imgA }]));
  const singleErrors = [];
  const singleDiscovered = await parser.extractAssets(singleLegacyKeyPath, {
    onInspectionError: err => singleErrors.push(err),
  });
  assert.equal(singleErrors.length, 0);
  assert.equal(singleDiscovered.length, 1);
  const singleOutDir = path.join(dir, 'out-single-legacy');
  fs.mkdirSync(singleOutDir, { recursive: true });
  const singleExtErrors = [];
  const singleExtracted = await parser.extractToDirectory(singleLegacyKeyPath, singleOutDir, singleDiscovered, {
    onExtractionError: err => singleExtErrors.push(err),
  });
  assert.equal(singleExtErrors.length, 0);
  assert.equal(singleExtracted.length, 1);
  assert.deepEqual(fs.readFileSync(singleExtracted[0].extractedPath), imgA);

  // 3. Positive control: valid UTF-8 Keynote media (including non-ASCII UTF-8) extracts cleanly
  const validUtf8KeyPath = path.join(dir, 'valid-utf8.key');
  fs.writeFileSync(validUtf8KeyPath, buildSyntheticZip([
    { name: 'Data/caf\u00e9-3001.jpg', data: imgValid },
  ]));
  const validInspErrors = [];
  const validExtErrors = [];
  const validAssets = await parser.extractAssets(validUtf8KeyPath, {
    onInspectionError: err => validInspErrors.push(err),
  });
  assert.equal(validInspErrors.length, 0);
  assert.equal(validAssets.length, 1);
  const validOutDir = path.join(dir, 'out-valid');
  fs.mkdirSync(validOutDir, { recursive: true });
  const validExtracted = await parser.extractToDirectory(validUtf8KeyPath, validOutDir, validAssets, {
    onExtractionError: err => validExtErrors.push(err),
  });
  assert.equal(validExtErrors.length, 0);
  assert.equal(validExtracted.length, 1);
  assert.deepEqual(fs.readFileSync(validExtracted[0].extractedPath), imgValid);
});

test('Keynote (.key) & PPTX: reject duplicate identical-raw-name ZIP entries during inspection and extraction (A-B1)', async t => {
  const { openZipArchive } = require('../parsers/zip-reader');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-zip-dup-name-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const placeholder = Buffer.alloc(120, 0x30); // < 500B (skipped during inspection loop)
  const fullImage = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 0x44)]);
  const parser = new PowerPointParser();

  // 1. Keynote archive with two identical-raw-name Data/photo-1001.jpg entries (<500B then >=500B)
  const dupKeyPath = path.join(dir, 'duplicate-entry.key');
  fs.writeFileSync(dupKeyPath, buildSyntheticZip([
    { name: 'Data/photo-1001.jpg', data: placeholder },
    { name: 'Data/photo-1001.jpg', data: fullImage },
  ]));

  const keyArchive = openZipArchive(dupKeyPath);
  t.after(() => keyArchive && keyArchive.close());
  assert.ok(keyArchive);
  assert.equal(keyArchive.hasAmbiguousPath('Data/photo-1001.jpg'), true);

  const keyInspErrors = [];
  const keyDiscovered = await parser.extractAssets(dupKeyPath, {
    onInspectionError: err => keyInspErrors.push(err),
  });
  assert.equal(keyInspErrors.length, 1, 'duplicate Keynote entry name must fail inspection');
  assert.deepEqual(keyDiscovered, []);

  const keyOutDir = path.join(dir, 'out-dup-key');
  fs.mkdirSync(keyOutDir, { recursive: true });
  const keyExtErrors = [];
  const keyExtracted = await parser.extractToDirectory(
    dupKeyPath,
    keyOutDir,
    [{ path: 'photo-1001.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/photo-1001.jpg', size: fullImage.length }],
    { onExtractionError: err => keyExtErrors.push(err) }
  );
  assert.equal(keyExtErrors.length, 1, 'duplicate Keynote entry name must fail direct extraction');
  assert.deepEqual(keyExtracted, []);
  assert.deepEqual(fs.readdirSync(keyOutDir), []);

  // 2. PPTX archive with two identical-raw-name ppt/media/image1.jpg entries (<500B then >=500B)
  const dupPptxPath = path.join(dir, 'duplicate-entry.pptx');
  fs.writeFileSync(dupPptxPath, buildSyntheticZip([
    { name: 'ppt/media/image1.jpg', data: placeholder },
    { name: 'ppt/media/image1.jpg', data: fullImage },
  ]));

  const pptArchive = openZipArchive(dupPptxPath);
  t.after(() => pptArchive && pptArchive.close());
  assert.ok(pptArchive);
  assert.equal(pptArchive.hasAmbiguousPath('ppt/media/image1.jpg'), true);

  await assert.rejects(
    () => parser.extractAssets(dupPptxPath),
    err => err && err.code === 'package_relationship_invalid',
    'duplicate PPTX entry name must be rejected during inspection'
  );

  const pptOutDir = path.join(dir, 'out-dup-pptx');
  fs.mkdirSync(pptOutDir, { recursive: true });
  const pptExtErrors = [];
  const pptExtracted = await parser.extractToDirectory(
    dupPptxPath,
    pptOutDir,
    [{ path: 'image1.jpg', source: 'pptx-embedded', exists: true, zipPath: 'ppt/media/image1.jpg', size: fullImage.length }],
    { onExtractionError: err => pptExtErrors.push(err) }
  );
  assert.equal(pptExtErrors.length, 1, 'duplicate PPTX entry name must fail direct extraction');
  assert.deepEqual(pptExtracted, []);
  assert.deepEqual(fs.readdirSync(pptOutDir), []);

  // 3. Trailing-byte ZIPs that fall back from openZipArchive (null) to /usr/bin/unzip must ALSO refuse duplicates
  const fullImage2 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(700, 0x45)]);
  const trailingDupKeyPath = path.join(dir, 'duplicate-trailing.key');
  fs.writeFileSync(trailingDupKeyPath, Buffer.concat([
    buildSyntheticZip([
      { name: 'Data/photo-1001.jpg', data: fullImage },
      { name: 'Data/photo-1001.jpg', data: fullImage2 },
    ]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(trailingDupKeyPath), null, 'trailing byte must exercise unzip fallback');

  const trailingKeyInspErrors = [];
  const trailingKeyDiscovered = await parser.extractAssets(trailingDupKeyPath, {
    onInspectionError: err => trailingKeyInspErrors.push(err),
  });
  assert.equal(trailingKeyInspErrors.length, 1, 'duplicate Keynote entry via unzip fallback must fail inspection');
  assert.deepEqual(trailingKeyDiscovered, []);

  const trailingKeyOutDir = path.join(dir, 'out-trailing-dup-key');
  fs.mkdirSync(trailingKeyOutDir, { recursive: true });
  const trailingKeyExtErrors = [];
  const trailingKeyExtracted = await parser.extractToDirectory(
    trailingDupKeyPath,
    trailingKeyOutDir,
    [{ path: 'photo-1001.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/photo-1001.jpg', size: fullImage.length }],
    { onExtractionError: err => trailingKeyExtErrors.push(err) }
  );
  assert.equal(trailingKeyExtErrors.length, 1, 'duplicate Keynote entry via unzip fallback must fail direct extraction');
  assert.deepEqual(trailingKeyExtracted, []);
  assert.deepEqual(fs.readdirSync(trailingKeyOutDir), []);

  const trailingDupPptxPath = path.join(dir, 'duplicate-trailing.pptx');
  fs.writeFileSync(trailingDupPptxPath, Buffer.concat([
    buildSyntheticZip([
      { name: 'ppt/media/image1.jpg', data: fullImage },
      { name: 'ppt/media/image1.jpg', data: fullImage2 },
    ]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(trailingDupPptxPath), null, 'trailing byte PPTX must exercise unzip fallback');

  const trailingPptOutDir = path.join(dir, 'out-trailing-dup-pptx');
  fs.mkdirSync(trailingPptOutDir, { recursive: true });
  const trailingPptExtErrors = [];
  const trailingPptExtracted = await parser.extractToDirectory(
    trailingDupPptxPath,
    trailingPptOutDir,
    [{ path: 'image1.jpg', source: 'pptx-embedded', exists: true, zipPath: 'ppt/media/image1.jpg', size: fullImage.length }],
    { onExtractionError: err => trailingPptExtErrors.push(err) }
  );
  assert.equal(trailingPptExtErrors.length, 1, 'duplicate PPTX entry via unzip fallback must fail direct extraction');
  assert.deepEqual(trailingPptExtracted, []);
  assert.deepEqual(fs.readdirSync(trailingPptOutDir), []);

  // 4. Positive control: valid single-entry trailing-byte Keynote archive still inspects & extracts via unzip fallback
  const trailingValidKeyPath = path.join(dir, 'valid-trailing.key');
  fs.writeFileSync(trailingValidKeyPath, Buffer.concat([
    buildSyntheticZip([{ name: 'Data/photo-2002.jpg', data: fullImage }]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(trailingValidKeyPath), null);
  const validTrailingInspErrors = [];
  const validTrailingAssets = await parser.extractAssets(trailingValidKeyPath, {
    onInspectionError: err => validTrailingInspErrors.push(err),
  });
  assert.equal(validTrailingInspErrors.length, 0);
  assert.equal(validTrailingAssets.length, 1);
  const validTrailingOutDir = path.join(dir, 'out-trailing-valid-key');
  fs.mkdirSync(validTrailingOutDir, { recursive: true });
  const validTrailingExtErrors = [];
  const validTrailingExtracted = await parser.extractToDirectory(
    trailingValidKeyPath,
    validTrailingOutDir,
    validTrailingAssets,
    { onExtractionError: err => validTrailingExtErrors.push(err) }
  );
  assert.equal(validTrailingExtErrors.length, 0);
  assert.equal(validTrailingExtracted.length, 1);
  assert.deepEqual(fs.readFileSync(validTrailingExtracted[0].extractedPath), fullImage);

  // 5. Trailing-byte unzip fallback must also refuse wildcard-ambiguous names (e.g. non-UTF-8 '?' matching sibling, or literal '*')
  const globSiblingKeyPath = path.join(dir, 'glob-sibling-trailing.key');
  fs.writeFileSync(globSiblingKeyPath, Buffer.concat([
    buildSyntheticZip([
      { name: Buffer.concat([Buffer.from('Data/caf'), Buffer.from([0x8e]), Buffer.from('-2001.jpg')]), data: fullImage, unix: true },
      { name: 'Data/cafe-2001.jpg', data: fullImage2, unix: true },
    ]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(globSiblingKeyPath), null);

  const globSibInspErrors = [];
  const globSibDiscovered = await parser.extractAssets(globSiblingKeyPath, {
    onInspectionError: err => globSibInspErrors.push(err),
  });
  assert.equal(globSibInspErrors.length, 1, 'non-UTF-8 ? name colliding with sibling under unzip glob must fail inspection');
  assert.deepEqual(globSibDiscovered, []);

  const globSibOutDir = path.join(dir, 'out-glob-sibling');
  fs.mkdirSync(globSibOutDir, { recursive: true });
  const globSibExtErrors = [];
  const globSibExtracted = await parser.extractToDirectory(
    globSiblingKeyPath,
    globSibOutDir,
    [{ path: 'caf?-2001.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/caf?-2001.jpg', size: fullImage.length }],
    { onExtractionError: err => globSibExtErrors.push(err) }
  );
  assert.equal(globSibExtErrors.length, 1, 'non-UTF-8 ? name colliding with sibling under unzip glob must fail extraction');
  assert.deepEqual(globSibExtracted, []);
  assert.deepEqual(fs.readdirSync(globSibOutDir), []);

  const starNameKeyPath = path.join(dir, 'star-name-trailing.key');
  fs.writeFileSync(starNameKeyPath, Buffer.concat([
    buildSyntheticZip([
      { name: 'Data/*.jpg', data: fullImage },
      { name: 'Data/photo-3003.jpg', data: fullImage2 },
    ]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(starNameKeyPath), null);

  const starInspErrors = [];
  const starDiscovered = await parser.extractAssets(starNameKeyPath, {
    onInspectionError: err => starInspErrors.push(err),
  });
  assert.equal(starInspErrors.length, 1, 'literal wildcard entry name matching multiple files via unzip must fail inspection');
  assert.deepEqual(starDiscovered, []);

  const starOutDir = path.join(dir, 'out-star-name');
  fs.mkdirSync(starOutDir, { recursive: true });
  const starExtErrors = [];
  const starExtracted = await parser.extractToDirectory(
    starNameKeyPath,
    starOutDir,
    [{ path: '*.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/*.jpg', size: fullImage.length }],
    { onExtractionError: err => starExtErrors.push(err) }
  );
  assert.equal(starExtErrors.length, 1, 'literal wildcard entry name matching multiple files via unzip must fail extraction');
  assert.deepEqual(starExtracted, []);
  assert.deepEqual(fs.readdirSync(starOutDir), []);

  // 6. Byte-level '?' vs multi-byte UTF-8 ('caf??' vs 'café') and escaped brackets ('x[a\]b]' vs 'xa')
  const utf8QKeyPath = path.join(dir, 'utf8-q-trailing.key');
  fs.writeFileSync(utf8QKeyPath, Buffer.concat([
    buildSyntheticZip([
      { name: 'Data/caf??-1001.jpg', data: fullImage, unix: true },
      { name: 'Data/caf\u00e9-1001.jpg', data: fullImage2, unix: true },
    ]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(utf8QKeyPath), null);
  const utf8QInspErrors = [];
  assert.deepEqual(await parser.extractAssets(utf8QKeyPath, { onInspectionError: err => utf8QInspErrors.push(err) }), []);
  assert.equal(utf8QInspErrors.length, 1, 'byte-level ? matching multi-byte UTF-8 sibling must fail inspection');
  const utf8QOutDir = path.join(dir, 'out-utf8-q');
  fs.mkdirSync(utf8QOutDir, { recursive: true });
  const utf8QExtErrors = [];
  assert.deepEqual(
    await parser.extractToDirectory(
      utf8QKeyPath,
      utf8QOutDir,
      [{ path: 'caf??-1001.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/caf??-1001.jpg', size: fullImage.length }],
      { onExtractionError: err => utf8QExtErrors.push(err) }
    ),
    []
  );
  assert.equal(utf8QExtErrors.length, 1, 'byte-level ? matching multi-byte UTF-8 sibling must fail extraction');
  assert.deepEqual(fs.readdirSync(utf8QOutDir), []);

  const bracketKeyPath = path.join(dir, 'escaped-bracket-trailing.key');
  fs.writeFileSync(bracketKeyPath, Buffer.concat([
    buildSyntheticZip([
      { name: 'Data/x[a\\]b]-1001.jpg', data: fullImage, unix: true },
      { name: 'Data/xa-1001.jpg', data: fullImage2, unix: true },
    ]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(bracketKeyPath), null);
  const bracketInspErrors = [];
  assert.deepEqual(await parser.extractAssets(bracketKeyPath, { onInspectionError: err => bracketInspErrors.push(err) }), []);
  assert.equal(bracketInspErrors.length, 1, 'escaped-bracket name matching sibling under Info-ZIP must fail inspection');
  const bracketOutDir = path.join(dir, 'out-escaped-bracket');
  fs.mkdirSync(bracketOutDir, { recursive: true });
  const bracketExtErrors = [];
  assert.deepEqual(
    await parser.extractToDirectory(
      bracketKeyPath,
      bracketOutDir,
      [{ path: 'x[a\\]b]-1001.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/x[a\\]b]-1001.jpg', size: fullImage.length }],
      { onExtractionError: err => bracketExtErrors.push(err) }
    ),
    []
  );
  assert.equal(bracketExtErrors.length, 1, 'escaped-bracket name matching sibling under Info-ZIP must fail extraction');
  assert.deepEqual(fs.readdirSync(bracketOutDir), []);

  // 7. Unsupported-compression fall-through (method 9) on an open in-process archive must also refuse escaped-bracket ambiguity
  const method9KeyPath = path.join(dir, 'method9-bracket.key');
  fs.writeFileSync(method9KeyPath, buildSyntheticZip([
    { name: 'Data/x[a\\]b]-1001.jpg', data: fullImage, method: 9, unix: true },
    { name: 'Data/xa-1001.jpg', data: fullImage2, method: 0, unix: true },
  ]));
  const method9OutDir = path.join(dir, 'out-method9-bracket');
  fs.mkdirSync(method9OutDir, { recursive: true });
  const method9ExtErrors = [];
  assert.deepEqual(
    await parser.extractToDirectory(
      method9KeyPath,
      method9OutDir,
      [{ path: 'x[a\\]b]-1001.jpg', source: 'keynote-embedded', exists: true, zipPath: 'Data/x[a\\]b]-1001.jpg', size: fullImage.length }],
      { onExtractionError: err => method9ExtErrors.push(err) }
    ),
    []
  );
  assert.equal(method9ExtErrors.length, 1, 'unsupported-compression fall-through must refuse wildcard-ambiguous names');
  assert.deepEqual(fs.readdirSync(method9OutDir), []);

  // 8. Bounded wildcard-check budget prevents quadratic slowdown on many long '?' entries in unzip fallback
  const { isParserAdmissionError } = require('../parsers/admission-budgets');
  const manyWildcards = [];
  const longPad = 'a'.repeat(580);
  for (let i = 0; i < 200; i += 1) {
    manyWildcards.push({ name: `Data/q?${String(i).padStart(4, '0')}-${longPad}.jpg`, data: fullImage, unix: true });
  }
  const manyWildcardPath = path.join(dir, 'many-wildcards-trailing.key');
  fs.writeFileSync(manyWildcardPath, Buffer.concat([buildSyntheticZip(manyWildcards), Buffer.from([0x00])]));
  assert.equal(openZipArchive(manyWildcardPath), null);
  const startedAt = Date.now();
  await assert.rejects(
    () => parser.extractAssets(manyWildcardPath),
    err => isParserAdmissionError(err),
    'excessive wildcard-bearing entries on unzip fallback must fail closed with an admission error'
  );
  assert.ok(Date.now() - startedAt < 2000, 'bounded wildcard check must complete quickly without freezing');

  // 9. Benign legacy Keynote compatibility: trailing-byte .key with bracketed media name
  //    falls through from failed exact unzip read into the guarded unique-tail wildcard fallback
  //    via both PowerPointParser and the user-facing packageMasterFile entry point.
  const { packageMasterFile } = require('../parsers');
  const benignBracketKeyPath = path.join(dir, 'Legacy Deck.key');
  fs.writeFileSync(benignBracketKeyPath, Buffer.concat([
    buildSyntheticZip([
      { name: 'Data/shot [1] final-1001.png', data: fullImage, unix: true },
      { name: 'Data/other-2002.jpg', data: fullImage2, unix: true },
    ]),
    Buffer.from([0x00]),
  ]));
  assert.equal(openZipArchive(benignBracketKeyPath), null);

  const pkgOutDir = path.join(dir, 'out-benign-bracket-pkg');
  const pkgResult = await packageMasterFile(benignBracketKeyPath, pkgOutDir);
  assert.equal(pkgResult.assetsFound, 2);
  assert.equal(pkgResult.assetsCopied, 2);
  assert.deepEqual(pkgResult.assetsMissing, []);
  const copiedFinal = path.join(pkgOutDir, 'Legacy Deck — final.png');
  const copiedOther = path.join(pkgOutDir, 'Legacy Deck — other.jpg');
  assert.equal(fs.existsSync(copiedFinal), true);
  assert.equal(fs.existsSync(copiedOther), true);
  assert.deepEqual(fs.readFileSync(copiedFinal), fullImage);
  assert.deepEqual(fs.readFileSync(copiedOther), fullImage2);
});
