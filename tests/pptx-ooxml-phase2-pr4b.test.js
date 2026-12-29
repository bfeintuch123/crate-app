'use strict';

// PR 4B Phase 2: production wiring of the strict OPC reader, the streaming
// OOXML rewrite and the legacy .ppt link scanner. main.js functions are the
// unmodified bodies evaluated in a VM context, as tests/link-extraction-parity
// does. All fixtures are synthetic.

const test = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { createRequire } = require('node:module');
const { inspectLinks, inspectLinksFromArchive, readArchive, resolveLocalTarget, rewriteLinks, rewriteLinksToStream } = require('../parsers/ooxml-links');
const { openZipArchiveAsync } = require('../parsers/zip-reader');
const { PowerPointParser, inspectLegacyPowerPointLinks } = require('../parsers/powerpoint');
const packageSafety = require('../parsers/package-safety');

const mainFile = path.resolve(__dirname, '..', 'main.js');
const mainSource = fs.readFileSync(mainFile, 'utf8');
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(900, 5)]);
const VBA = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(3000, 0x42)]);
const S = '/Users/crate-synthetic-pr4b';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-pr4b2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const rel = (id, type, target) => `<Relationship Id="${id}" Type="${OFFICE}/${type}" Target="${target}" TargetMode="External"/>`;
const rels = (...items) => `<?xml version="1.0"?><Relationships xmlns="${RELS}">${items.join('')}</Relationships>`;

// Minimal ZIP writer. `localCrc` writes a CRC-32 into the local header that
// disagrees with the directory.
function buildZip(entries, prefix = Buffer.alloc(0)) {
  const locals = [prefix], centrals = [];
  let offset = prefix.length;
  for (const { name, data = '', method = 8, localCrc } of entries) {
    const bytes = Buffer.from(data), packed = method === 8 ? zlib.deflateRawSync(bytes) : bytes, nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30), central = Buffer.alloc(46), crc = zlib.crc32(bytes) >>> 0;
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8); local.writeUInt32LE(localCrc ?? crc, 14);
    local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed); centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const TYPES = { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>' };
function deck(...links) {
  return [
    TYPES,
    { name: 'ppt/slides/slide1.xml', data: `<p:sld xmlns:p="urn:p" xmlns:a="${DRAWING}" xmlns:r="${OFFICE}"><a:blip r:link="rId1"/></p:sld>` },
    { name: 'ppt/slides/_rels/slide1.xml.rels', data: rels(...links) },
    { name: 'ppt/vbaProject.bin', data: VBA },
  ];
}

function record(type, body, version = 0) {
  const header = Buffer.alloc(8); header.writeUInt16LE(version, 0); header.writeUInt16LE(type, 2); header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
const container = (type, ...children) => record(type, Buffer.concat(children), 0x0f);
const cstring = text => record(0x0fba, Buffer.from(text, 'utf16le'));

// Version 3 compound file whose "PowerPoint Document" stream is in regular
// sectors: 0 FAT, 1 directory, 2.. data.
function buildPpt(document) {
  const END = 0xfffffffe, stream = Buffer.concat([document, record(0x0fa8, Buffer.alloc(4096))]);
  const sectors = Math.ceil(stream.length / 512), file = Buffer.alloc(512 * (3 + sectors));
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(file);
  file.writeUInt16LE(0x3e, 24); file.writeUInt16LE(3, 26); file.writeUInt16LE(0xfffe, 28); file.writeUInt16LE(9, 30); file.writeUInt16LE(6, 32);
  file.writeUInt32LE(1, 44); file.writeUInt32LE(1, 48); file.writeUInt32LE(4096, 56);
  file.writeUInt32LE(END, 60); file.writeUInt32LE(0, 64); file.writeUInt32LE(END, 68);
  file.fill(0xff, 76, 1024); file.writeUInt32LE(0, 76);
  file.writeUInt32LE(0xfffffffd, 512); file.writeUInt32LE(END, 516);
  for (let i = 0; i < sectors; i += 1) file.writeUInt32LE(i + 1 < sectors ? 3 + i : END, 512 + (2 + i) * 4);
  const entry = (id, name, type, child, start, size) => {
    const at = 1024 + id * 128; file.write(name, at, 'utf16le'); file.writeUInt16LE((name.length + 1) * 2, at + 64);
    file[at + 66] = type; file.fill(0xff, at + 68, at + 80); file.writeUInt32LE(child, at + 76); file.writeUInt32LE(start, at + 116); file.writeUInt32LE(size, at + 120);
  };
  entry(0, 'Root Entry', 5, 1, END, 0);
  entry(1, 'PowerPoint Document', 2, 0xffffffff, 2, stream.length);
  stream.copy(file, 1536);
  return file;
}

// ---- main.js

function topLevel(pattern, end) {
  const found = pattern.exec(mainSource);
  assert.ok(found, `main.js has no ${pattern}`);
  return mainSource.slice(found.index, mainSource.indexOf(end, found.index) + end.length);
}
const mainFunction = name => topLevel(new RegExp(`^(?:async )?function\\*? ${name}\\(`, 'm'), '\n}\n');
const mainConst = name => topLevel(new RegExp(`^const ${name} = `, 'm'), ';\n');

// `parserOverrides` replaces exports of parsers/ooxml-links, as the main.js harness does.
function loadMain(parserOverrides = null) {
  const realRequire = createRequire(mainFile);
  const context = vm.createContext({
    fs, path, os, crypto, Buffer, setImmediate, console: { log() {}, warn() {}, error() {} },
    require: request => (parserOverrides && request === './parsers/ooxml-links' ? { ...realRequire(request), ...parserOverrides } : realRequire(request)),
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024, EMBEDDED_MEDIA_EXTENSIONS: new Set(),
    runAddFilesRegexWorker: () => { throw new Error('unexpected-worker-call'); },
    fontHandoff: realRequire('./parsers/font-handoff'), planFontOutputs: () => null, extractEmbeddedMedia: async () => [],
    ...packageSafety,
  });
  vm.runInContext([
    ...mainSource.split('\n').filter(line => /^const \{[^}]*\} = require\('\.\/parsers\/(?:linked-asset-matcher|ooxml-links|zip-reader)'\);$/.test(line)),
    ...['DESIGN_FILE_EXTENSIONS', 'PRIMARY_DESIGN_EXTENSIONS', 'SCAN_ON_OPEN_EXTENSIONS', 'STRICT_ZIP_ASSET_BASELINE_EXTENSIONS',
      'POWERPOINT_DOCUMENT_EXTENSIONS', 'POWERPOINT_LINKED_MEDIA_EXTENSIONS', 'ZIP_INSPECTION_MESSAGE', 'OWNER_ONLY_FILE_MODE', 'OWNER_ONLY_DIR_MODE',
      'PACKAGE_RELINKED_PRESENTATION_EXTENSIONS', 'PACKAGE_PRESENTATION_EXTENSIONS',
      'MAX_PACKAGE_PLAN_PATH_ALLOCATION_ATTEMPTS'].map(mainConst),
    ...['PackageReviewChangedError', 'PackageTransactionInvariantError', 'PresentationFontLinkError'].map(name => topLevel(new RegExp(`^class ${name} `, 'm'), '\n}\n')),
    ...['extractLinkedAssets', 'extractLinkedAssetsRegex', 'extractLinkedAssetsLegacyPowerPoint', 'extractLinkedAssetsZipMedia',
      'isAdmissibleLinkedAssetExtension', 'packageReviewStatValue', 'serializePackageReviewStat', 'serializePackageReviewIdentityStat',
      'normalizeTrackedFilePath', 'getPackageFileDisplayName', 'isScanOnSaveEmbeddedPsdFile', 'getPackageReviewManifestEntry',
      'getFontRelevantNames', 'isGatedFontFile', 'isGatedFontPath',
      'getPackageReviewParentFingerprint', 'getPackageReviewSourceFingerprint', 'readStablePackageReviewBuffer', 'withReviewedPresentationArchive',
      'packageReviewFingerprintsMatch', 'assertReviewedPackageSource', 'assertReviewedPackageSourceHandle', 'withStableReviewedPackageSource',
      'openPrivatePackageSpool', 'readPackageSpool', 'materializeRelinkedPresentation', 'isPackageContentFingerprint',
      'normalizePresentationMediaOccurrences', 'packagePlanRelativePathCollisionKey', 'createAuthoritativePackageOutputAllocator',
      'buildAuthoritativePackagePlan'].map(mainFunction),
  ].join('\n'), context, { filename: mainFile });
  return { ...context, set: name => [...vm.runInContext(name, context)] };
}
const main = loadMain();
const isChanged = error => error?.code === 'package_review_changed';

async function scan(file, options = {}) {
  const notes = [];
  let failures = 0;
  const paths = Array.from(await main.extractLinkedAssets(file, {
    ...options, onUnresolvedDependency: note => notes.push(note), onOrdinaryScanFailure: () => { failures += 1; },
  }));
  return { paths, notes, failures };
}

// Exercise the production admission loops and working-source publication with
// synthetic project state. The parser reads a real file, while linked assets
// are only observed at the staging boundary and never accessed on disk.
function discovery(file) {
  const staged = [], project = { id: 'p', status: 'watching', files: [{ path: file, ext: path.extname(file) }],
    workingSourceVerification: { deck: {} } };
  const current = () => true, noop = () => {};
  const stage = (_, row) => { staged.push(row.path); return { changed: false }; };
  const receipt = () => project.workingSourceVerification.deck;
  const context = vm.createContext({
    ...main, project, projectId: project.id, SCAN_ON_OPEN_EXTENSIONS: new Set(main.set('SCAN_ON_OPEN_EXTENSIONS')),
    fs: { constants: fs.constants, promises: { access: noop }, existsSync: current },
    normalizeTrackedFilePath: value => path.resolve(value).normalize('NFC').toLowerCase(),
    getProjects: () => [project], getProjectByIdFast: () => project, mutateProject: (_, change) => change(project),
    isBoundWatchingActivationCurrent: current, isAcceptedProjectFilePath: current,
    isScanOnSaveEmbeddedPsdFile: () => false, hasWorkingSourceSelectionState: () => false,
    getWorkingSourceMembership: () => null, isUnretainedExcludedScanSource: () => false,
    beginWorkingSourceScan: () => ({ projectId: project.id, key: 'deck', current }),
    workingSourceScanOperations: new Set(), workingSourceScanLeases: new Map(),
    getWorkingSourceVerification: receipt, getAssetBaselineSourceRecoveryRouteKey: () => 'deck',
    isWorkingSourceReceiptWriteBlocked: () => false, getDormantWorkingSourceReviewFacts: noop,
    getWorkingSourceDiskIdentity: () => ({}), getAddFilesCurrentSourceDigest: () => 'stable',
    retainReferencedPsdOutputs: noop, finishBaselinePsdOutputs: noop, completeProjectAssetBaselineScan: noop,
    retireInterruptedWorkingSourceScan: noop, sendToRenderer: noop,
    admitIllustratorRelationshipPathsForProject: noop, getPrimaryDesignAppFamilyForExt: noop,
    buildAutoCaptureFileEntry: path => ({ path }), stageLiveObservedFile: stage, stagePrePackageFile: stage,
    operationCurrent: current, getNormalizedPathSet: () => new Set(), pendingPaths: new Set(),
    scanSkipper: () => () => false, IN_SCAN_BUFFER_EXTENSIONS: new Set(), isAutoCaptureExcludedPath: () => false,
    noteDependencyOwner: noop, getExplicitCaptureAppFamily: noop, ownerNotes: [],
  });
  vm.runInContext(['runScanOnOpen', 'collectWorkingSourceScanEvidence', 'publishWorkingSourceScan'].map(mainFunction).join('\n'), context);
  const doubleCheck = topLevel(/^  const doubleCheckStartedAt = /m, '  // Atomic merge:');
  return {
    receipt, staged,
    watch: () => context.runScanOnOpen(project.id, file, null, { current }, { workingSourceLease: {}, establishBaseline: false }),
    prePackage: () => vm.runInContext(`(async () => {\n${doubleCheck}\n})()`, context),
  };
}

async function reviewPlan(files, portablePictures = false, context = main) {
  const rows = files.map(file => ({ path: file, name: path.basename(file), ext: path.extname(file) }));
  const entries = rows.map(context.getPackageReviewManifestEntry);
  const plan = await context.buildAuthoritativePackagePlan(rows, entries, { outputLayoutMode: 'flat', portablePictures }, 'Out');
  return { fingerprint: entries[0].sourceFingerprint, references: plan.reviewedSourceInputs[0].portableReferences };
}

async function packageDeck(file, { fingerprint, references }, pictureData, descriptorBound) {
  const handle = await fs.promises.open(file, 'r'), written = [];
  try {
    await main.materializeRelinkedPresentation({ sourcePath: file, expectedFingerprint: fingerprint, handle }, file, references, pictureData, 'unused', {
      isDescriptorBound: () => descriptorBound,
      async materializeSource(_, fd, size, mode) {
        const data = Buffer.alloc(size), stat = fs.fstatSync(fd);
        fs.readSync(fd, data, 0, size, 0);
        // The spool is already unlinked and owner-only.
        assert.deepEqual([stat.size, stat.nlink, stat.mode & 0o777, mode], [size, 0, 0o600, 0o600]);
        written.push(data);
      },
      async materializeDirectBuffer(_, data) { for await (const chunk of data) written.push(Buffer.from(chunk)); },
    });
  } finally { await handle.close(); }
  return Buffer.concat(written);
}

test('watching .pptx and .pptm scans: local links survive remote ones, and strict violations are refused', async t => {
  const dir = tempDir(t), local = [rel('rId1', 'image', `file://${S}/a.png`), rel('rId2', 'video', `${S}/b.mp4`), rel('rId3', 'video', `${S}/b.mp4`)];
  const paths = [`${S}/a.png`, `${S}/b.mp4`];
  for (const ext of ['.pptx', '.pptm']) {
    const file = path.join(dir, `Deck${ext}`);
    const write = bytes => fs.writeFileSync(file, bytes);
    write(buildZip(deck(...local)));
    assert.deepEqual(await scan(file, { strict: true }), { paths, notes: [], failures: 0 });
    write(buildZip(deck(rel('r1', 'video', 'https://example.invalid/v'), rel('r2', 'image', 'HTTP://example.invalid/i.png'), ...local)));
    assert.deepEqual(await scan(file, { strict: true }), { paths, notes: ['unsupported-declared-link-uri'], failures: 0 });
    const refused = {
      'case-equivalent names': buildZip([...deck(...local), { name: 'PPT/vbaproject.bin', data: 'x' }]),
      'unsafe name': buildZip([...deck(...local), { name: '../x', data: 'x' }]),
      'local header mismatch': buildZip([...deck(...local), { name: 'x', data: 'x', localCrc: 1 }]),
      'trailing byte': Buffer.concat([buildZip(deck(...local)), Buffer.from('x')]),
      'Windows target': buildZip(deck(rel('w', 'image', 'C:\\a.png'), ...local)),
      'not a ZIP': Buffer.from('synthetic'),
    };
    for (const [label, bytes] of Object.entries(refused)) {
      write(bytes);
      assert.deepEqual(await scan(file), { paths: [], notes: ['presentation-links-unverified'], failures: 1 }, label);
      await assert.rejects(scan(file, { strict: true }), undefined, label);
    }
  }
  // Discovery is the only tolerant path.
  for (const target of ['https://example.invalid/a.png', 'a\\b.png']) assert.throws(() => resolveLocalTarget('/tmp/d.pptx', target));
  const remote = path.join(dir, 'Remote.pptx');
  fs.writeFileSync(remote, buildZip(deck(rel('r1', 'video', 'https://example.invalid/v'))));
  await assert.rejects(reviewPlan([remote]), error => error.code === 'package_relationship_invalid');
});

test('watching streams ordinary and prefixed .pptx archives, preserving local links beside remote ones', async t => {
  const file = path.join(tempDir(t), 'Deck.pptx');
  const entries = deck(rel('r1', 'video', 'https://example.invalid/v'), rel('r2', 'image', S + '/a.png'));
  const movie = { name: 'ppt/media/movie.mp4', data: Buffer.alloc(8 * 1024 * 1024), method: 0 };
  for (const prefix of [Buffer.alloc(0), Buffer.from('prefix')]) {
    fs.writeFileSync(file, buildZip([...entries, movie], prefix));
    const realAllocate = Buffer.allocUnsafe;
    let largest = 0;
    Buffer.allocUnsafe = size => { largest = Math.max(largest, size); return realAllocate.call(Buffer, size); };
    try {
      assert.deepEqual(await scan(file, { strict: true }), {
        paths: [S + '/a.png'], notes: ['unsupported-declared-link-uri'], failures: 0,
      });
    } finally { Buffer.allocUnsafe = realAllocate; }
    assert.ok(largest < 1024 * 1024, `allocated ${largest} bytes at once`);
    fs.writeFileSync(file, buildZip([...entries, { name: 'PPT/VBAPROJECT.BIN' }], prefix));
    await assert.rejects(scan(file, { strict: true }), error => error.code === 'CRATE_ZIP_STRICT_VALIDATION');
  }
});

test('linked video, audio and workbooks are admitted for PowerPoint documents only, and polling sets are unchanged', () => {
  const admitted = main.isAdmissibleLinkedAssetExtension;
  const media = ['.mp4', '.mov', '.m4v', '.avi', '.wmv', '.mp3', '.m4a', '.wav', '.aac', '.xlsx', '.xlsm', '.xlsb', '.xls'];
  for (const document of ['.pptx', '.pptm', '.ppt']) {
    for (const ext of [...media, '.png', '.psd']) assert.equal(admitted(document, ext), true, `${document} ${ext}`);
    for (const ext of ['.exe', '.docx', '.txt', '']) assert.equal(admitted(document, ext), false, `${document} ${ext}`);
  }
  for (const document of ['.key', '.idml', '.ai', '.psd', '.pdf']) {
    for (const ext of media) assert.equal(admitted(document, ext), false, `${document} ${ext}`);
    assert.equal(admitted(document, '.png'), true);
  }
  assert.deepEqual(main.set('DESIGN_FILE_EXTENSIONS').sort(), [
    '.afdesign', '.afphoto', '.afpub', '.ai', '.eps', '.fig', '.gif', '.heic', '.idml', '.indd', '.jpeg', '.jpg', '.key', '.otf', '.pdf', '.png',
    '.ppt', '.pptx', '.psd', '.sketch', '.svg', '.tif', '.tiff', '.ttf', '.webp', '.woff', '.woff2', '.xd']);
  assert.equal(main.set('PRIMARY_DESIGN_EXTENSIONS').includes('.pptm'), false);
  for (const name of ['SCAN_ON_OPEN_EXTENSIONS', 'STRICT_ZIP_ASSET_BASELINE_EXTENSIONS']) assert.equal(main.set(name).includes('.pptm'), true, name);
  // Both places that turn declared links into project files use the check.
  assert.equal(mainSource.split('if (!isAdmissibleLinkedAssetExtension(ext, pExt)) continue;').length, 2);
  assert.equal(mainSource.split('if (!isAdmissibleLinkedAssetExtension(file.ext, lpExt)) continue;').length, 2);
});

test('both admission paths keep raw .ppt matches design-only and admit structured media', async t => {
  const file = path.join(tempDir(t), 'mixed.ppt');
  const raw = ['raw.png', 'raw.mp4', 'raw.mov', 'raw.xlsx', 'both.mov'].map(name => S + '/' + name);
  const declared = ['both.mov', 'clip.mp4', 'sheet.xlsx'].map(name => S + '/' + name);
  fs.writeFileSync(file, buildPpt(container(0x03e8, record(0x0fa8, Buffer.from(raw.join('\0') + '\0')),
    ...declared.map(target => container(0x1005, cstring(target))))));
  const expected = [raw[0], ...declared];
  // Include a workbook even if the raw matcher does not currently recognize it.
  assert.deepEqual((await scan(file, { validatedRegexResult: { paths: raw } })).paths, expected);
  const f = discovery(file);
  assert.equal((await f.watch()).success, true);
  assert.deepEqual(f.staged, expected);
  assert.deepEqual(Array.from(f.receipt().requiredReferences, ref => ref.path), expected);
  f.staged.length = 0;
  await f.prePackage();
  assert.deepEqual(f.staged, expected);
});

test('OLE2 read failure keeps raw capture and the last structured working-source reference', async t => {
  const file = path.join(tempDir(t), 'old.ppt'), linked = S + '/clip.mov', raw = S + '/raw.png';
  fs.writeFileSync(file, buildPpt(container(0x1005, cstring(linked), record(0x0fa8, Buffer.from(raw + '\0')))));
  const f = discovery(file);
  assert.equal((await f.watch()).success, true);
  assert.equal(f.receipt().status, 'scanned');
  assert.deepEqual(f.staged, [raw, linked]);
  f.staged.length = 0;
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (name, ...args) => {
    if (name === file) throw new Error('OLE2 read refusal');
    return open(name, ...args);
  });
  assert.equal((await f.watch()).success, true);
  assert.deepEqual(f.staged, [raw]);
  assert.equal(f.receipt().status, 'failed');
  assert.equal(f.receipt().reason, 'source-verification-unavailable');
  assert.deepEqual(Array.from(f.receipt().requiredReferences, ref => ref.path), [raw, linked]);
  await assert.rejects(scan(file, { strict: true }), /OLE2 read refusal/);
});

test('watching .ppt scans add the UTF-16LE OLE2 links; Quick Package still reports none', async t => {
  const dir = tempDir(t), file = path.join(dir, 'old.ppt');
  fs.writeFileSync(file, buildPpt(container(0x03e8, container(0x0409,
    container(0x1006, container(0x1005, cstring(`${S}/Üñí.mov`))),
    container(0x100d, cstring('tune.mid')),
    container(0x1005, cstring('C:\\clips\\a.avi')),
    container(0x0fd7, cstring('friendly'), cstring(`${S}/hyperlink.png`))))));
  const links = [`${S}/Üñí.mov`, path.join(dir, 'tune.mid')];
  assert.deepEqual(await inspectLegacyPowerPointLinks(file), links);
  assert.deepEqual(await scan(file, { strict: true }), { paths: links, notes: ['unsupported-declared-link-uri'], failures: 0 });
  assert.deepEqual(await new PowerPointParser().extractAssets(file), []);

  // Text-only content is supported. Lenient capture salvages raw paths after a refusal.
  fs.writeFileSync(file, `synthetic ${S}/raw.png\n`);
  assert.deepEqual(await scan(file, { strict: true }), { paths: [`${S}/raw.png`], notes: [], failures: 0 });
  fs.symlinkSync(file, path.join(dir, 'link.ppt'));
  assert.deepEqual(await scan(path.join(dir, 'link.ppt')), { paths: [`${S}/raw.png`], notes: ['presentation-links-unverified'], failures: 1 });
  await assert.rejects(scan(path.join(dir, 'link.ppt'), { strict: true }), error => error.code === 'CRATE_PARSER_ADMISSION_LIMIT');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(600), Buffer.from(`${S}/raw.png\0`)]));
  assert.deepEqual(await scan(file), { paths: [`${S}/raw.png`], notes: ['presentation-links-unverified'], failures: 1 });
  await assert.rejects(scan(file, { strict: true }), error => error.code === 'legacy_presentation_invalid');
});

test('review and package match the buffered rewrite, with persisted portable pictures only for .pptx', async t => {
  const dir = tempDir(t), png = path.join(dir, 'a b.png'), clip = path.join(dir, 'clip.mp4');
  fs.writeFileSync(png, PNG);
  fs.writeFileSync(clip, Buffer.alloc(3000, 3));
  for (const ext of ['.pptx', '.pptm']) {
    for (const packagePortablePictures of [false, true]) {
      const settings = vm.runInNewContext(`(${mainFunction('getRelevantPackageReviewSettings')})()`, {
        store: { get: () => ({ packagePortablePictures }) }, sanitizeNamingTemplate: () => '', getPackageOutputLayoutModeFromSettings: () => 'organized',
      });
      const portablePictures = packagePortablePictures && ext === '.pptx';
      const file = path.join(dir, `Deck${ext}`), source = buildZip(deck(rel('rId1', 'image', 'a%20b.png'), rel('rId2', 'video', clip)));
      fs.writeFileSync(file, source);
      const reviewed = await reviewPlan([file, png, clip], settings.portablePictures);
      assert.equal(reviewed.references.portablePictures, portablePictures);
      assert.deepEqual(Array.from(reviewed.references.pictureInputs, input => input.path), portablePictures ? [png] : []);
      const pictureData = portablePictures ? { [png]: PNG } : {};
      const expected = rewriteLinks(source, file, reviewed.references.replacements, { portablePictures, pictureData });
      assert.equal(reviewed.references.outputFingerprint, `${expected.length}:${crypto.createHash('sha256').update(expected).digest('hex')}`);
      for (const descriptorBound of [true, false]) {
        const output = await packageDeck(file, reviewed, pictureData, descriptorBound);
        assert.equal(Buffer.compare(output, expected), 0);
        assert.equal(readArchive(output).some(entry => entry.name.startsWith('ppt/media/crate-portable-')), portablePictures);
        assert.deepEqual(inspectLinks(output, file).map(link => link.target), [reviewed.references.replacements[png], reviewed.references.replacements[clip]]);
        const part = bytes => readArchive(bytes).find(entry => entry.name === 'ppt/vbaProject.bin').data;
        assert.equal(Buffer.compare(part(output), part(source)), 0);
      }
      assert.equal(Buffer.compare(fs.readFileSync(file), source), 0, 'the source is unchanged');
    }
  }
});

test('PowerPoint review resolves each non-font link once even when two links use the same alias', async t => {
  const dir = tempDir(t), file = path.join(dir, 'Deck.pptx'), png = path.join(dir, 'a b.png'), alias = path.join(dir, 'alias.png');
  fs.writeFileSync(png, PNG);
  fs.symlinkSync(png, alias);
  const context = loadMain();
  const counter = { count: 0 };
  context.normalizeTrackedFilePath.realpathCounter = counter;
  const review = (...links) => {
    fs.writeFileSync(file, buildZip(deck(...links)));
    counter.count = 0;
    return reviewPlan([file, png], false, context);
  };
  // The same reviewed files without links account for the independent fingerprint checks.
  await review();
  const control = counter.count;
  const linked = await review(rel('rId1', 'image', 'alias.png'), rel('rId2', 'image', 'alias.png'));
  assert.equal(linked.references.replacements[alias], 'a%20b.png');
  assert.equal(counter.count - control, 2);
  await assert.rejects(review(rel('rId1', 'oleObject', 'font.otf')), { code: 'presentation_font_link' });
  assert.equal(counter.count - control, 0);
});

test('PowerPoint review matches only a unique ordinary input and keeps its portable picture index', async t => {
  const dir = tempDir(t), file = path.join(dir, 'Deck.pptx'), png = path.join(dir, 'photo.png');
  const alias = path.join(dir, 'alias.png'), font = path.join(dir, 'font.otf'), other = path.join(dir, 'other.png');
  fs.writeFileSync(png, PNG);
  fs.writeFileSync(other, PNG);
  fs.symlinkSync(png, alias);
  fs.symlinkSync(png, font);
  fs.writeFileSync(file, buildZip(deck(rel('rId1', 'image', 'alias.png'))));

  // The font-named alias is gated. Duplicates of an unrelated file do not block this link.
  for (const files of [[file, png, other], [file, font, other, other, png]]) {
    const { references } = await reviewPlan(files, true);
    assert.equal(references.replacements[alias], 'photo.png');
    assert.deepEqual(Array.from(references.pictureInputs, input => [input.path, input.entryIndex]), [[alias, files.indexOf(png)]]);
  }
  for (const files of [[file, other], [file, font], [file, png, alias], [file, png, png, png]]) {
    await assert.rejects(reviewPlan(files, true), isChanged);
  }
});

test('PowerPoint review checks the same link and portable picture again after opening a second deck', async t => {
  const dir = tempDir(t), first = path.join(dir, 'One.pptx'), second = path.join(dir, 'Two.pptx');
  const png = path.join(dir, 'photo.png'), alias = path.join(dir, 'alias.png');
  fs.writeFileSync(png, PNG);
  fs.symlinkSync(png, alias);
  fs.writeFileSync(first, buildZip(deck(rel('rId1', 'image', 'alias.png'))));
  fs.copyFileSync(first, second);
  const files = [first, png, second];
  const duringSecond = change => loadMain({
    async inspectLinksFromArchive(archive, file) {
      const links = await inspectLinksFromArchive(archive, file);
      if (file === second) change();
      return links;
    },
  });
  await reviewPlan(files, true);
  await assert.rejects(reviewPlan(files, true, duringSecond(() => fs.appendFileSync(png, 'changed'))), isChanged);
  await assert.rejects(reviewPlan(files, false, duringSecond(() => fs.unlinkSync(alias))), isChanged);
});

test('review planning and packaging refuse changed sources and strict violations before writing', async t => {
  const dir = tempDir(t), png = path.join(dir, 'a.png'), file = path.join(dir, 'Deck.pptx');
  fs.writeFileSync(png, PNG);
  const entries = deck(rel('rId1', 'image', 'a.png'));
  fs.writeFileSync(file, buildZip(entries));
  const reviewed = await reviewPlan([file, png]);
  const tampered = { ...reviewed, references: { ...reviewed.references, outputFingerprint: '1:0' } };
  await assert.rejects(packageDeck(file, tampered, {}, true), isChanged);
  const fingerprint = () => main.getPackageReviewSourceFingerprint(file);
  // Changed while the archive is open, with and without a read error.
  await assert.rejects(main.withReviewedPresentationArchive(file, fingerprint(), async () => fs.appendFileSync(file, 'x')), isChanged);
  await assert.rejects(main.withReviewedPresentationArchive(file, fingerprint(), async () => { fs.rmSync(file); throw new Error('synthetic'); }), isChanged);
  fs.writeFileSync(file, buildZip([...entries, { name: 'added', data: 'x' }]));
  await assert.rejects(packageDeck(file, reviewed, {}, true), isChanged);
  fs.writeFileSync(file, buildZip([...entries, { name: 'PPT/vbaproject.bin', data: 'x' }]));
  await assert.rejects(reviewPlan([file, png]), error => error.code === 'package_relationship_invalid');
  fs.writeFileSync(file, 'not a ZIP');
  await assert.rejects(reviewPlan([file, png]), error => error.code === 'package_relationship_invalid');
  // A link to a file outside the package stays a changed review.
  fs.writeFileSync(file, buildZip(deck(rel('rId1', 'image', 'missing.png'))));
  await assert.rejects(reviewPlan([file, png]), isChanged);
});

test('packaging a relinked deck recreates a temporary folder that was removed', async t => {
  const dir = tempDir(t), png = path.join(dir, 'a.png'), file = path.join(dir, 'Deck.pptx'), gone = path.join(dir, 'removed', 'tmp');
  fs.writeFileSync(png, PNG);
  const source = buildZip(deck(rel('rId1', 'image', 'a.png')));
  fs.writeFileSync(file, source);
  const reviewed = await reviewPlan([file, png]), expected = rewriteLinks(source, file, reviewed.references.replacements);
  const realTmpdir = os.tmpdir;
  t.after(() => { os.tmpdir = realTmpdir; });
  os.tmpdir = () => gone;
  try {
    for (const descriptorBound of [true, false]) {
      fs.rmSync(path.dirname(gone), { recursive: true, force: true });
      assert.equal(Buffer.compare(await packageDeck(file, reviewed, {}, descriptorBound), expected), 0);
      assert.deepEqual(fs.readdirSync(gone), [], 'no spool is left behind');
    }
  } finally { os.tmpdir = realTmpdir; }
});

test('a presentation over 1 MiB that is not a ZIP is checked for links, not refused by a size limit', async t => {
  const dir = tempDir(t), file = path.join(dir, 'Deck.pptx'), bytes = fill => Buffer.alloc(2 * 1024 * 1024, fill);
  fs.writeFileSync(file, bytes(0x31));
  await assert.rejects(reviewPlan([file]), error => error.code === 'package_relationship_invalid');
  // With the link-free containers of the main.js harness the review succeeds,
  // and a change during the copy is what stops the package.
  const inspected = [];
  const harness = loadMain({ inspectLinks: buffer => { inspected.push(buffer.length); return []; } });
  const { fingerprint, references } = await reviewPlan([file], false, harness);
  assert.deepEqual([references, inspected], [undefined, [2 * 1024 * 1024]]);
  const handle = await fs.promises.open(file, 'r');
  try {
    await assert.rejects(harness.withStableReviewedPackageSource({ sourcePath: file, expectedFingerprint: fingerprint, handle },
      async () => fs.writeFileSync(file, bytes(0x32))), isChanged);
  } finally { await handle.close(); }
});

test('watching propagates ZIP read refusals without using the bounded whole-file reader', async t => {
  const file = path.join(tempDir(t), 'Deck.pptx');
  fs.writeFileSync(file, buildZip(deck(rel('rId1', 'image', `${S}/a.png`))));
  const fallback = t.mock.method(require('../parsers/admission-budgets'), 'readFileWithinBudget');
  assert.deepEqual(await scan(file, { strict: true }), { paths: [`${S}/a.png`], notes: [], failures: 0 });
  const open = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (name, ...args) => {
    const handle = await open(name, ...args);
    if (name === file) handle.read = async () => { throw new Error('synthetic read refusal'); };
    return handle;
  });
  assert.deepEqual(await scan(file), { paths: [], notes: ['presentation-links-unverified'], failures: 1 });
  await assert.rejects(scan(file, { strict: true }), /synthetic read refusal/);
  assert.equal(fallback.mock.callCount(), 0);
});

test('many picture edits in one slide keep their order and offsets', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx');
  const blips = Array.from({ length: 400 }, (_, i) => `<a:t>é${i}</a:t><a:blip r:link="rId${i % 2 + 1}"${i % 3 ? '/>' : '></a:blip>'}`).join('');
  const [types, slide, , vba] = deck();
  const source = buildZip([types, { ...slide, data: slide.data.replace('<a:blip r:link="rId1"/>', blips) },
    { name: 'ppt/slides/_rels/slide1.xml.rels', data: rels(rel('rId1', 'image', '/s/a.png'), rel('rId2', 'image', '/s/b.png')) }, vba]);
  const options = { portablePictures: true, pictureData: { '/s/a.png': PNG, '/s/b.png': Buffer.concat([PNG, Buffer.from('b')]) } };
  const output = rewriteLinks(source, file, { '/s/a.png': 'a.png', '/s/b.png': 'b.png' }, options);
  const xml = zlib.inflateRawSync(readArchive(output).find(entry => entry.name === slide.name).data).toString();
  const expected = blips.replace(/r:link="rId([12])"/g, (match, id) => `${match} r:embed="rIdCratePortable${id}"`);
  assert.equal(xml === slide.data.replace('<a:blip r:link="rId1"/>', expected), true);
  fs.writeFileSync(file, source);
  const archive = await openZipArchiveAsync(file, { strictOpc: true }), chunks = [];
  t.after(() => archive.close());
  await rewriteLinksToStream(archive, file, { '/s/a.png': 'a.png', '/s/b.png': 'b.png' }, chunk => { chunks.push(chunk); }, options);
  assert.equal(Buffer.compare(Buffer.concat(chunks), output), 0);
});

test('the bookkeeping of one added picture counts exactly towards the 64 MiB plan limit', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx'), LIMIT = 64 * 1024 * 1024, PARTS = 17;
  const movies = Array.from({ length: PARTS }, (_, i) => `/s/${i}.mov`);
  const entries = [...deck(rel('rId1', 'image', '/s/a.png')),
    ...movies.map((movie, i) => ({ name: `ppt/slides/_rels/movie${i}.xml.rels`, data: rels(rel('rId1', 'video', movie)) }))];
  fs.writeFileSync(file, buildZip(entries));
  const media = `ppt/media/crate-portable-${crypto.createHash('sha256').update(PNG).digest('hex')}.png`;
  const added = media.length * 3 + 1024 +
    `<Relationship Id="rIdCratePortable1" Type="${OFFICE}/image" Target="../media/${path.basename(media)}"/>`.length +
    'r'.length + 'rIdCratePortable1'.length + 64 +
    TYPES.data.length + `<Override PartName="/${media}" ContentType="image/png"/>`.length;
  const fixed = rels(rel('rId1', 'image', 'a.png')).length + PARTS * rels(rel('rId1', 'video', '')).length;
  const archive = await openZipArchiveAsync(file, { strictOpc: true });
  t.after(() => archive.close());
  const rewrite = async (total, portablePictures) => {
    const spare = total - fixed - (portablePictures ? added : 0), each = Math.floor(spare / PARTS);
    const replacements = { '/s/a.png': 'a.png' };
    movies.forEach((movie, i) => { replacements[movie] = 'm'.repeat(i ? each : spare - each * (PARTS - 1)); });
    let writes = 0;
    const run = rewriteLinksToStream(archive, file, replacements, () => { writes += 1; }, { portablePictures, pictureData: { '/s/a.png': PNG } });
    return run.then(() => writes > 0, error => `${error.message}:${writes}`);
  };
  for (const portablePictures of [false, true]) {
    assert.equal(await rewrite(LIMIT, portablePictures), true);
    assert.equal(await rewrite(LIMIT + 1, portablePictures), 'rewrite_plan_too_large:0');
  }
});

test('inspectLinksFromArchive reports each skipped remote target', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx'), skipped = [];
  fs.writeFileSync(file, buildZip(deck(rel('r1', 'video', 'https://example.invalid/v'), rel('r2', 'image', '/s/a.png'))));
  const archive = await openZipArchiveAsync(file, { strictOpc: true });
  t.after(() => archive.close());
  const links = await inspectLinksFromArchive(archive, file, { skipRemoteHttp: true, onSkippedRemote: target => skipped.push(target) });
  assert.deepEqual([links.map(link => link.resolvedPath), skipped], [['/s/a.png'], ['https://example.invalid/v']]);
  await assert.rejects(inspectLinksFromArchive(archive, file, { onSkippedRemote: target => skipped.push(target) }), /unsupported_external_protocol/);
  assert.equal(skipped.length, 1);
});

test('PowerPointParser reads .pptx and .pptm alike through the asynchronous reader and refuses strict violations', async t => {
  const dir = tempDir(t), results = [];
  fs.writeFileSync(path.join(dir, 'linked.png'), 'linked');
  const entries = [...deck(rel('rId1', 'image', 'linked.png'), rel('rId2', 'video', 'gone.mp4')),
    { name: 'ppt/media/image1.png', data: PNG }, { name: 'ppt/media/same.png', data: PNG }, { name: 'PPT/Media/clip.mp4', data: Buffer.alloc(9000, 2), method: 0 },
    { name: 'ppt/media/tiny.png', data: 'x' }];
  for (const ext of ['.pptx', '.pptm']) {
    const file = path.join(dir, `Deck${ext}`), out = path.join(dir, `out${ext}`), parser = new PowerPointParser();
    fs.mkdirSync(out);
    fs.writeFileSync(file, buildZip(entries));
    const assets = await parser.extractAssets(file);
    const extracted = await parser.extractToDirectory(file, out, assets);
    results.push({ assets, extracted: extracted.map(item => [item.originalZipPath, path.basename(item.extractedPath), fs.statSync(item.extractedPath).size]) });

    fs.writeFileSync(file, buildZip([...entries, { name: 'PPT/MEDIA/IMAGE1.PNG', data: PNG }]));
    await assert.rejects(parser.extractAssets(file), error => error.code === 'package_relationship_invalid');
    const failures = [], before = fs.readdirSync(out).length;
    assert.deepEqual(await parser.extractToDirectory(file, out, [{ zipPath: 'ppt/media/image1.png', size: PNG.length }], { onExtractionError: failure => failures.push(failure.zipPath) }), []);
    assert.deepEqual([failures, fs.readdirSync(out).length], [['ppt/media/image1.png'], before]);
  }
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(results[0], {
    assets: [
      { path: path.join(dir, 'linked.png'), source: 'pptx-linked', exists: true },
      { path: path.join(dir, 'gone.mp4'), source: 'pptx-linked', exists: false },
      { path: 'image1.png', source: 'pptx-embedded', exists: true, zipPath: 'ppt/media/image1.png', size: PNG.length },
      { path: 'same.png', source: 'pptx-embedded', exists: true, zipPath: 'ppt/media/same.png', size: PNG.length },
      { path: 'clip.mp4', source: 'pptx-embedded', exists: true, zipPath: 'PPT/Media/clip.mp4', size: 9000 },
    ],
    extracted: [['ppt/media/image1.png', 'Deck — image1.png', PNG.length], ['PPT/Media/clip.mp4', 'Deck — clip.mp4', 9000]],
  });
});

test('Quick Package relinks a .pptm and keeps its VBA part byte for byte', async t => {
  const { packageMasterFile } = require('../parsers');
  const dir = tempDir(t), out = path.join(dir, 'out'), file = path.join(dir, 'Macro.pptm');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(dir, 'a.png'), PNG);
  const source = buildZip(deck(rel('rId1', 'image', 'a.png')));
  fs.writeFileSync(file, source);
  const result = await packageMasterFile(file, out);
  const master = result.files.find(item => item.source === 'master').copied, output = fs.readFileSync(master);
  const vba = bytes => readArchive(bytes).find(entry => entry.name === 'ppt/vbaProject.bin');
  assert.equal(Buffer.compare(vba(output).data, vba(source).data), 0);
  assert.equal(Buffer.compare(zlib.inflateRawSync(vba(output).data), VBA), 0);
  assert.deepEqual(inspectLinks(output, master).map(link => fs.readFileSync(link.resolvedPath).length), [PNG.length]);
  assert.equal(Buffer.compare(fs.readFileSync(file), source), 0);
});
