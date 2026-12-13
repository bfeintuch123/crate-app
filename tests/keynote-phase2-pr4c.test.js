'use strict';

// Keynote Phase 2: every way Crate reads or copies a .key, for the three document
// forms (ZIP, Index/ + Data/ folder, Index.zip + Data/ folder). main.js is evaluated
// in sections, with the real parsers and file system. The package tests run the real
// worker in a Node child process standing in for Electron's utilityProcess, and the
// watcher tests call the production handlers directly: no Electron, Keynote or
// chokidar is used, and all documents are synthetic.
const test = require('node:test');
const assert = require('./bounded-assert');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const keynote = require('../parsers/keynote-iwa');
const safety = require('../parsers/package-safety');
const { PowerPointParser } = require('../parsers/powerpoint');
const { computeCrc32 } = require('../parsers/zip-reader');

const mainFile = path.join(__dirname, '..', 'main.js');
const mainSource = fs.readFileSync(mainFile, 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

// --- Synthetic Keynote documents ---

function varint(value) {
  const out = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) { out.push(rest); return Buffer.from(out); }
    out.push((rest % 128) + 128);
  }
}
const num = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field, value) => Buffer.concat([varint(field * 8 + 2), varint(Buffer.byteLength(value)), Buffer.from(value)]);
const object = (id, type, payload) => {
  const info = Buffer.concat([num(1, id), bytes(2, Buffer.concat([num(1, type), num(3, payload.length)]))]);
  return Buffer.concat([varint(info.length), info, payload]);
};
// .iwa chunks of Snappy literals, which is all these tests need.
function iwa(...objects) {
  const data = Buffer.concat(objects), out = [];
  for (let at = 0; at < data.length; at += 60) {
    const part = data.subarray(at, at + 60);
    const block = Buffer.concat([varint(part.length), Buffer.from([(part.length - 1) << 2]), part]);
    out.push(Buffer.from([0, block.length, 0, 0]), block);
  }
  return Buffer.concat(out);
}
const dataInfo = (id, preferred, name) => bytes(4, Buffer.concat([num(1, id), bytes(3, preferred), bytes(4, name)]));
const metadata = (used, infos) => iwa(object(1, 11006, Buffer.concat([
  bytes(3, Buffer.concat([num(1, 2), bytes(2, 'Slide'), ...used.map(id => bytes(7, num(1, id)))])), ...infos,
])));

const LINK = '/Users/synthetic/Linked Art.png';
const STALE_LINK = '/Users/synthetic/stale.psd';
const THEME = 'bg-0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0.png';
const photo = Buffer.alloc(3000, 7), clip = Buffer.alloc(2500, 5), scan = Buffer.alloc(1500, 9), song = Buffer.alloc(2000, 8);
const stale = Buffer.concat([Buffer.alloc(1200, 6), Buffer.from(`\0${STALE_LINK}\0`)]);

// Slide media: a photo, its thumbnail, a movie, a song, a BMP, a theme image, and
// a picture that was deleted from the slides but is still stored in the document.
function contents(overrides = {}) {
  return Object.entries({
    'Index/Metadata.iwa': metadata([10, 11, 12, 13, 14, 15], [
      dataInfo(10, 'photo.jpg', 'photo-1010.jpg'), dataInfo(11, 'photo-small.jpg', 'photo-small-1011.jpg'),
      dataInfo(12, 'clip.mp4', 'clip-1012.mp4'), dataInfo(13, 'song.mp3', 'song-1013.mp3'),
      dataInfo(14, 'scan.bmp', 'scan-1014.bmp'), dataInfo(15, THEME, THEME), dataInfo(16, 'stale.png', 'stale-1016.png'),
    ]),
    'Index/Document.iwa': iwa(object(3, 1, bytes(3, `${LINK}\0`))),
    'Data/photo-1010.jpg': photo, 'Data/photo-small-1011.jpg': Buffer.alloc(900, 1), 'Data/clip-1012.mp4': clip,
    'Data/song-1013.mp3': song, 'Data/scan-1014.bmp': scan, [`Data/${THEME}`]: Buffer.alloc(800, 2),
    'Data/stale-1016.png': stale, 'Metadata/Properties.plist': '<plist/>', ...overrides,
  }).filter(([, data]) => data !== null);
}

function zip(items) {
  const parts = [], directory = [];
  let offset = 0;
  for (const [name, value] of items) {
    const data = Buffer.from(value), nameBytes = Buffer.from(name), packed = zlib.deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(0x21, 8);
    common.writeUInt32LE(computeCrc32(data) >>> 0, 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('504b01021400', 'hex'), common, tail, nameBytes);
    parts.push(Buffer.from('504b0304', 'hex'), common, nameBytes, packed);
    offset += 30 + nameBytes.length + packed.length;
  }
  const central = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

const FORMS = ['zip', 'folder', 'index-zip'];
function makeKey(dir, form, { name = 'Deck.key', overrides = {} } = {}) {
  const target = path.join(dir, name);
  let items = contents(overrides);
  if (form === 'zip') { fs.writeFileSync(target, zip(items)); return target; }
  const isIndex = ([entry]) => entry.startsWith('Index/');
  if (form === 'index-zip') items = [['Index.zip', zip(items.filter(isIndex))], ...items.filter(item => !isIndex(item))];
  for (const [entry, data] of items) {
    fs.mkdirSync(path.dirname(path.join(target, entry)), { recursive: true });
    fs.writeFileSync(path.join(target, entry), data);
  }
  return target;
}

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-keynote-phase2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listTree(root) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath || entry.path, entry.name))
    .map(file => [path.relative(root, file).split(path.sep).join('/'), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')])
    .sort(([left], [right]) => (left < right ? -1 : 1));
}

// --- Production code from main.js ---

function section(start, end) {
  const from = mainSource.indexOf(start), to = mainSource.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return mainSource.slice(from, to);
}

const PACKAGE_CODE = () => [
  section('function packageReviewStatValue(', 'function getPackageReviewManifestEntry('),
  section('class PackageReviewChangedError extends Error', "registerTrustedIpcHandler('projects:package',"),
];

// Every Keynote gate of main.js. A spawned unzip, or a whole-file read of a .key by
// main.js itself, fails the test that caused it.
function loadMain({ extra = {}, code = [] } = {}) {
  const guardedFs = { ...fs, promises: { ...fs.promises, readFile: (file, ...rest) => {
    assert.ok(!/\.key$/i.test(String(file)), 'main.js never reads a .key whole');
    return fs.promises.readFile(file, ...rest);
  } } };
  const context = vm.createContext({
    ...safety, Buffer, URL, crypto, path, fs: guardedFs, setImmediate, setTimeout, clearTimeout, structuredClone, process,
    realpathSync: fs.realpathSync.native, console: { log() {}, warn() {}, error() {} },
    require: createRequire(mainFile), inspectOoxmlLinks: () => [],
    nativeWatcherBridge: { usesBuiltinChildProcess: require('../parsers/native-watcher-bridge').usesBuiltinChildProcess },
    exec: childProcess.exec, execFile: childProcess.execFile, execFileSync: childProcess.execFileSync,
    execFileAsync: async () => { throw new Error('unexpected child process'); },
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024, ADD_FILES_SCAN_TIMEOUT_MS: 30000,
    OWNER_ONLY_FILE_MODE: 0o600, OWNER_ONLY_DIR_MODE: 0o700, MAX_PACKAGE_FOLDER_NAME_LENGTH: 80,
    PACKAGE_TRANSACTION_CHUNK_BYTES: 1024 * 1024, PACKAGE_TRANSACTION_IDLE_TIMEOUT_MS: 30000,
    sanitizePackageFolderName: name => name, canUseNativePackageClone: () => false,
    normalizeTrackedFilePath: file => path.resolve(file).toLowerCase(),
    isScanOnSaveEmbeddedPsdFile: () => false, isGatedFontFile: () => false,
    REGEX_SOURCE_EXTENSIONS: new Set(['.xd']), getPresentationMediaResourceIdentity: () => null,
    ...extra,
  });
  const packageCode = code.length ? '' : 'class PackageReviewChangedError extends Error {}\nclass PackageTransactionInvariantError extends Error {}';
  vm.runInContext([
    ...mainSource.split('\n').filter(line => /^const \{[^}]*\} = require\('\.\/parsers\/(?:linked-asset-matcher|xml-path|admission-budgets|zip-reader)'\);$/.test(line)),
    section('const canUseHardenedProcessFallback', '// Every extension any live'),
    section('function getWorkingSourceDiskIdentity(', '// The structural checks of a stored'),
    section('const STRICT_ZIP_ASSET_BASELINE_EXTENSIONS', '// A slot includes retiring IO.'),
    section('const ZIP_INSPECTION_MESSAGE', '/**\n * Extract linked/embedded asset paths'),
    section('async function extractLinkedAssets(', '/**\n * v2.2.7: Photoshop AppleScript extractor.'),
    section('async function extractLinkedAssetsIdml(', 'function markExistingBaselineAssetMetadata('),
    section('async function runScanOnSavePresentation(', 'function clearMainWindowShowFallback('),
    section('const EMBEDDED_MEDIA_EXTENSIONS', 'function getPackageFileDisplayName('),
    packageCode, ...code,
  ].join('\n'), context, { filename: mainFile });
  return context;
}

function loadSaveScan(dir, project) {
  const tempFolder = path.join(dir, 'cache');
  fs.mkdirSync(tempFolder, { recursive: true });
  return loadMain({ extra: {
    isBoundWatchingActivationCurrent: () => true, captureProjectOperation: () => ({ current: () => true, close() {} }),
    getProjects: () => [project], isAcceptedProjectFilePath: () => true, isExclusionRuleActive: () => false,
    ensurePresentationAssetsDir: () => tempFolder, tryHardenPresentationCacheFile: () => true, hardenPresentationCacheFileIfPresent() {},
    createWorkingMediaAttribution: () => ({ candidate() {}, used() {}, next: () => false, publish: () => false }),
    readOwnerOnlyCacheFileSync: file => fs.readFileSync(file), PRESENTATION_ASSET_FILE_MODE: 0o600,
    writeOwnerOnlyCacheFileSync: (file, data) => fs.writeFileSync(file, data, { flag: 'wx' }),
    captureOwnedDirectCacheFile: filePath => ({ filePath }), applyPresentationMediaOwnership: () => false,
    noteDependencyOwner() {}, getPrimaryDesignAppFamilyForExt: () => 'keynote', LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct' },
    stageLiveObservedFile: (target, entry) => { target.files.push(entry); return { changed: true, decision: 'direct' }; },
    recordPowerPointMediaExtractionProvenanceForProject() {}, deduplicateFiles: files => files, mutateProject: (_id, change) => change(project),
    removeOwnedDirectCacheFiles() {}, redactFigmaLogText: text => text, lastFileActivity: new Map(), inactivityNotified: new Set(),
    sendProjectFileStateToRenderer() {}, scheduleDeletedProjectCacheCleanup() {},
  } });
}

// --- Gates 1 to 5 ---

test('Add Files accepts every .key form, and refuses a damaged, linked or oversized bundle', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` });
    assert.equal(await context.assertDependableAssetBaselineSource(file), null, form);
    const identity = context.getWorkingSourceDiskIdentity({ path: file });
    assert.deepEqual(Object.keys(identity), ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'], form);
    const digest = await context.getAddFilesCurrentSourceDigest(file, null, identity);
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.equal(await context.getAddFilesCurrentSourceDigest(file, null, identity), digest, form);
    if (form === 'zip') continue;
    const inner = path.join(file, 'Data', 'photo-1010.jpg');
    fs.writeFileSync(inner, Buffer.alloc(3000, 4));
    await assert.rejects(context.getAddFilesCurrentSourceDigest(file, null, identity), /asset_baseline_source_changed/);
    assert.notEqual(await context.getAddFilesCurrentSourceDigest(file), digest, 'a change of one inner file changes the digest');
    await assert.rejects(context.getAddFilesCurrentSourceDigest(file, { current: () => false }), /add_files_parser_cancelled/);
  }

  const damaged = makeKey(dir, 'index-zip', { name: 'damaged.key' });
  fs.writeFileSync(path.join(damaged, 'Index.zip'), 'not a zip');
  await assert.rejects(context.assertDependableAssetBaselineSource(damaged));
  const linked = makeKey(dir, 'folder', { name: 'linked.key' });
  fs.symlinkSync('/etc/hosts', path.join(linked, 'Data', 'link.png'));
  await assert.rejects(context.assertDependableAssetBaselineSource(linked), /symlink/);
  assert.equal(context.getWorkingSourceDiskIdentity({ path: linked }), null);
  fs.mkdirSync(path.join(dir, 'empty.key'));
  await assert.rejects(context.assertDependableAssetBaselineSource(path.join(dir, 'empty.key')), /asset_baseline_source_not_file/);
  fs.mkdirSync(path.join(dir, 'folder.psd'));
  await assert.rejects(context.assertDependableAssetBaselineSource(path.join(dir, 'folder.psd')), /asset_baseline_source_not_file/);

  const small = loadMain({ extra: { MAX_PARSE_FILE_SIZE: 4096 } }), large = path.join(dir, 'folder.key');
  await assert.rejects(small.assertDependableAssetBaselineSource(large), /asset_baseline_source_too_large/);
  await assert.rejects(small.getAddFilesCurrentSourceDigest(large), /asset_baseline_source_too_large/);
});

test('linked paths come from decoded .iwa files in every form, never from unused media, within the size limit', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` });
    assert.deepEqual(Array.from(await context.extractLinkedAssets(file, { strict: true })), [LINK], form);
  }
  const small = loadMain({ extra: { MAX_PARSE_FILE_SIZE: 100 } });
  for (const form of FORMS) {
    const file = path.join(dir, `${form}.key`), seen = [];
    const report = { onOrdinaryScanLimit: reason => seen.push(reason), onOrdinaryScanFailure: () => seen.push('failed') };
    assert.deepEqual(Array.from(await small.extractLinkedAssets(file, report)), []);
    assert.deepEqual(seen, ['source-too-large'], form);
    await assert.rejects(small.extractLinkedAssets(file, { strict: true }), /asset_baseline_source_too_large/);
  }
  let failures = 0;
  assert.deepEqual(Array.from(await context.extractLinkedAssets(path.join(dir, 'none.key'), { onOrdinaryScanFailure: () => { failures += 1; } })), []);
  assert.equal(failures, 1);
  await assert.rejects(context.extractLinkedAssets(path.join(dir, 'none.key'), { strict: true }), { code: 'ENOENT' });
});

test('without valid metadata every form keeps the raw scan and the full Data/ listing', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const [reason, data] of [['missing', null], ['damaged', Buffer.from('not an iwa file')]]) {
    for (const form of FORMS) {
      const file = makeKey(dir, form, { name: `${reason}-${form}.key`, overrides: { 'Index/Metadata.iwa': data } });
      if (form !== 'zip') { // these fixtures compress ZIP entries, which a raw scan cannot see into
        assert.ok(Array.from(await context.extractLinkedAssets(file, { strict: true })).includes(STALE_LINK), `${reason} ${form}`);
      }
      const out = path.join(dir, `out-${reason}-${form}`);
      fs.mkdirSync(out);
      const written = Array.from(await context.extractEmbeddedMedia(file, out, [], { failClosed: true }));
      assert.deepEqual(written.map(item => path.basename(item).split(' — ')[1]).sort(), ['clip.mp4', 'photo.jpg', 'stale.png'], `${reason} ${form}`);
    }
  }
  const raw = path.join(dir, 'raw.key');
  fs.writeFileSync(raw, `SYNTH\0${LINK}\0${'x'.repeat(3 * 1024 * 1024)}\0${STALE_LINK}\0${raw}`);
  assert.deepEqual(Array.from(await context.extractLinkedAssets(raw)), [LINK, STALE_LINK], 'a file that is no ZIP is searched in chunks');
});

// The F4 contract of the scan-on-open tests: a .key that cannot be read is reported
// as a failed scan, never as a document that links to nothing.
test('a .key that cannot be read in full fails its scan and never passes for an empty one', async t => {
  const dir = tempDir(t), context = loadMain();
  const original = { readFile: fs.promises.readFile, open: fs.promises.open };
  t.after(() => Object.assign(fs.promises, original));
  const scan = async file => {
    let failures = 0;
    const links = Array.from(await context.extractLinkedAssets(file, { onOrdinaryScanFailure: () => { failures += 1; } }));
    return { links, failures };
  };
  const refusal = () => Object.assign(new Error('synthetic read refusal'), { code: 'EIO', syscall: 'read' });
  const expectRefused = async (file, label, patch) => {
    Object.assign(fs.promises, patch);
    try {
      assert.deepEqual(await scan(file), { links: [], failures: 1 }, `${label}: one honest failure`);
      await assert.rejects(context.extractLinkedAssets(file, { strict: true }), undefined, `${label}: strict`);
    } finally { Object.assign(fs.promises, original); }
  };
  const readFileOf = (target, result) => ({
    readFile: async (file, ...rest) => (path.resolve(String(file)) === target ? result(file) : original.readFile.call(fs.promises, file, ...rest)),
  });
  const handleReads = read => ({
    open: async (...args) => Object.assign(await original.open.apply(fs.promises, args), { read }),
  });

  const small = path.join(dir, 'small.key'), empty = path.join(dir, 'empty.key'), large = path.join(dir, 'large.key');
  fs.writeFileSync(small, LINK);
  fs.writeFileSync(empty, 'empty source');
  fs.writeFileSync(large, `SYNTH\0${LINK}\0${'x'.repeat(2 * 1024 * 1024)}`);
  const archive = makeKey(dir, 'zip', { name: 'archive.key' });
  assert.deepEqual(await scan(small), { links: [LINK], failures: 0 });
  assert.deepEqual(await scan(empty), { links: [], failures: 0 }, 'a readable file without links is no failure');
  assert.deepEqual(await scan(large), { links: [LINK], failures: 0 });
  assert.equal((await scan(archive)).failures, 0);

  for (const file of [small, empty]) {
    await expectRefused(file, `refused ${path.basename(file)}`, readFileOf(file, () => { throw new Error('F4 ordinary read refusal'); }));
    await expectRefused(file, `short ${path.basename(file)}`, readFileOf(file, () => Buffer.alloc(0)));
  }
  for (const file of [large, archive]) {
    await expectRefused(file, `refused ${path.basename(file)}`, handleReads(async () => { throw refusal(); }));
    await expectRefused(file, `unopened ${path.basename(file)}`, { open: async () => { throw refusal(); } });
  }
  await expectRefused(large, 'short large.key', handleReads(async () => ({ bytesRead: 0 })));
  // A large file is read in chunks only.
  Object.assign(fs.promises, readFileOf(large, () => { throw new Error('a large .key was read whole'); }));
  try { assert.deepEqual(await scan(large), { links: [LINK], failures: 0 }); } finally { Object.assign(fs.promises, original); }

  if (process.getuid?.() === 0) return; // root reads a file whatever its mode
  for (const form of FORMS.filter(name => name !== 'zip')) {
    const bundle = makeKey(dir, form, { name: `${form}-locked.key` });
    const locked = path.join(bundle, form === 'index-zip' ? 'Index.zip' : path.join('Index', 'Document.iwa'));
    fs.chmodSync(locked, 0);
    await expectRefused(bundle, `locked ${form}`, {});
  }
});

test('package extraction of every form writes used media once, under clean names', async t => {
  const dir = tempDir(t), context = loadMain();
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` }), out = path.join(dir, `out-${form}`);
    fs.mkdirSync(out);
    const written = Array.from(await context.extractEmbeddedMedia(file, out, [], { failClosed: true }));
    assert.deepEqual(written.map(item => path.basename(item)).sort(), [`${form} — clip.mp4`, `${form} — photo.jpg`]);
    assert.ok(fs.readFileSync(path.join(out, `${form} — photo.jpg`)).equals(photo));
  }
});

test('a repeated entry name is refused even when the document no longer uses that name', async t => {
  const dir = tempDir(t), context = loadMain(), file = path.join(dir, 'Twice.key');
  fs.writeFileSync(file, zip([...contents(), ['Data/stale-1016.png', Buffer.alloc(900, 3)]]));
  await assert.rejects(context.extractEmbeddedMedia(file, dir, [], { failClosed: true }), error => error.constructor.name === 'PackageReviewChangedError');
});

test('a save scan of every form adds used media only, and a bundle being written is left for the next save', async t => {
  for (const form of FORMS) {
    const dir = tempDir(t), project = { id: 'p', files: [] }, context = loadSaveScan(dir, project);
    const file = makeKey(dir, form);
    await context.runScanOnSavePresentation('p', file);
    assert.deepEqual(project.files.map(item => item.name).sort(), ['Deck — clip.mp4', 'Deck — photo.jpg'], form);
    await context.runScanOnSavePresentation('p', file);
    assert.equal(project.files.length, 2, 'the same media is not added again');
  }
  const dir = tempDir(t), project = { id: 'p', files: [] }, context = loadSaveScan(dir, project), file = makeKey(dir, 'folder');
  fs.renameSync(path.join(file, 'Index'), path.join(file, 'Index.saving'));
  await context.runScanOnSavePresentation('p', file);
  assert.deepEqual(project.files, []);
});

test('PowerPointParser reads every .key form, with Keynote audio and BMP in the inventory', async t => {
  const dir = tempDir(t);
  for (const form of FORMS) {
    const file = makeKey(dir, form, { name: `${form}.key` });
    const parser = new PowerPointParser(), out = path.join(dir, `out-${form}`);
    const assets = await parser.extractAssets(file);
    assert.deepEqual(assets.map(asset => asset.zipPath).sort(),
      ['Data/clip-1012.mp4', 'Data/photo-1010.jpg', 'Data/scan-1014.bmp', 'Data/song-1013.mp3'], form);
    fs.mkdirSync(out);
    await parser.extractToDirectory(file, out, assets);
    assert.deepEqual(listTree(out).map(([name]) => name).sort(), ['clip.mp4', 'photo.jpg', 'scan.bmp', 'song.mp3'].map(name => `${form} — ${name}`), form);
  }
});

// --- Gate 6: the package transaction, with the real worker in its own process ---

// utilityProcess, as far as main.js uses it, over a Node child process.
function forkWorkers(t, dir) {
  const bootstrap = path.join(dir, 'worker-bootstrap.js');
  fs.writeFileSync(bootstrap, `
    const { EventEmitter } = require('node:events');
    const port = new EventEmitter();
    port.postMessage = message => process.send(message);
    process.on('message', message => port.emit('message', { data: message }));
    require(${JSON.stringify(path.join(__dirname, '..', 'parsers', 'package-transaction-worker.js'))})
      .startPackageTransactionWorker(port, { exit: code => process.disconnect?.() || setTimeout(() => process.exit(code), 5) });`);
  const children = [], sent = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); });
  return {
    children, sent, onMessage: null,
    fork(_file, _args, { cwd }) {
      const child = childProcess.fork(bootstrap, [], { cwd, env: {}, stdio: 'ignore', execArgv: [], serialization: 'advanced' });
      children.push(child);
      const handle = {
        on: (event, listener) => child.on(event, event === 'message' ? message => { this.onMessage?.(message, child); listener(message); } : listener),
        once: (event, listener) => child.once(event, listener),
        postMessage: message => { sent.push(message.type); child.send(message, () => {}); },
        kill: () => child.kill('SIGKILL'),
      };
      return handle;
    },
  };
}

function packageFixture(t, form, { layout = 'grouped', large = false } = {}) {
  const dir = tempDir(t), workers = forkWorkers(t, dir);
  const context = loadMain({ code: PACKAGE_CODE(), extra: { utilityProcess: workers, PACKAGE_TRANSACTION_WORKER_PATH: 'worker' } });
  const file = makeKey(dir, form, large ? { overrides: { 'Data/big-1099.mov': 'movie' } } : {});
  // Sparse, and long enough to hash that the worker always reports progress.
  if (large) fs.truncateSync(path.join(file, 'Data', 'big-1099.mov'), 160 * 1024 * 1024);
  const output = path.join(dir, 'Output');
  fs.mkdirSync(output);
  const inspected = context.inspectPrivatePackageDestination(output, 'Project');
  const destination = context.createPrivatePackageDestination(inspected);
  const writes = context.createPackageWriteTransaction(destination.stagingFolder);
  const relative = layout === 'grouped' ? path.join('key', 'Deck.key') : 'Deck.key';
  const entry = { sourceFingerprint: context.getPackageReviewSourceFingerprint(file) };
  return { dir, workers, context, file, output, destination, writes, relative, entry,
    open: () => context.openReviewedPackageSources([{ path: file }], [entry]),
    leftovers: () => fs.readdirSync(dir).filter(name => name.startsWith('.crate-package')) };
}

for (const layout of ['grouped', 'flat']) {
  for (const form of ['folder', 'index-zip']) {
    test(`a reviewed ${form} bundle is copied, verified and published by the worker (${layout})`, async t => {
      const f = packageFixture(t, form, { layout });
      assert.equal(f.entry.sourceFingerprint.state, 'present');
      const sources = await f.open(), final = f.writes.prepare(f.relative);
      await f.context.copyReviewedKeynoteBundle(sources.get(0), final, f.writes);
      assert.deepEqual(listTree(final), listTree(f.file));
      assert.equal(fs.statSync(path.join(final, 'Data')).mode & 0o777, 0o700);
      assert.equal(fs.statSync(path.join(final, 'Data', 'photo-1010.jpg')).mode & 0o777, 0o600);
      assert.equal(f.writes.relativeFor(final), f.relative);

      // Media planned from the source is then taken from the copy, beside it.
      const planned = [], options = { failClosed: true, reserveOutputName: name => name,
        getOutputRelativePath: name => (layout === 'grouped' ? `${path.extname(name).slice(1)}/${name}` : name) };
      await f.context.extractEmbeddedMedia(f.file, null, [], { ...options, planOnly: true, onPlanned: output => planned.push(output) });
      assert.deepEqual(planned.map(output => output.outputName), ['Deck — clip.mp4', 'Deck — photo.jpg']);
      await f.context.extractEmbeddedMedia(final, f.destination.stagingFolder, null, { ...options,
        logicalPresentationPath: f.file, expectedOutputs: planned, resolveOutputPath: relative => f.writes.prepare(relative),
        materializeBuffer: (file, data) => (f.writes.isDescriptorBound(file)
          ? f.writes.materializeBuffer(file, data) : f.writes.materializeDirectBuffer(file, data)) });

      const snapshot = f.writes.captureTree();
      assert.deepEqual(plain(snapshot.filter(item => item.type === 'bundle').map(item => item.relativePath)), [f.relative]);
      await f.writes.verifyBundles();
      sources.assertCurrent();
      f.context.publishPrivatePackageDestination(f.destination, snapshot);
      f.writes.adoptPublishedRoot(f.destination.destFolder);
      f.writes.dispose();
      await sources.close();
      assert.deepEqual(listTree(path.join(f.destination.destFolder, f.relative)), listTree(f.file));
      assert.deepEqual(f.leftovers(), []);
    });
  }
}

test('a large bundle is copied without holding up the main process', async t => {
  const f = packageFixture(t, 'folder', { large: true }), sources = await f.open();
  let progress = 0, turns = 0;
  f.workers.onMessage = message => { if (message.type === 'bundle-progress') progress += 1; };
  const timer = setInterval(() => { turns += 1; }, 1);
  t.after(() => clearInterval(timer));
  await f.context.copyReviewedKeynoteBundle(sources.get(0), f.writes.prepare(f.relative), f.writes);
  assert.ok(turns > 5, `the event loop kept running (${turns} turns)`);
  assert.ok(progress > 0, 'the worker reported progress');
  assert.equal(f.workers.sent.includes('chunk'), false, 'no bundle bytes pass through the main process');
  assert.equal(await f.writes.cleanup(), true);
  assert.deepEqual(f.leftovers(), []);
});

test('a source that changes after review, or while it is copied, leaves nothing behind', async t => {
  const isChanged = error => error.code === 'package_review_changed';
  const before = packageFixture(t, 'folder');
  fs.writeFileSync(path.join(before.file, 'Data', 'added.png'), 'x');
  await assert.rejects(before.open(), isChanged);
  assert.equal(await before.writes.cleanup(), true);

  const opened = packageFixture(t, 'folder'), openedSources = await opened.open();
  fs.writeFileSync(path.join(opened.file, 'Data', 'photo-1010.jpg'), Buffer.alloc(3000, 4));
  await assert.rejects(opened.context.copyReviewedKeynoteBundle(openedSources.get(0), opened.writes.prepare(opened.relative), opened.writes), isChanged);
  assert.throws(() => openedSources.assertCurrent(), isChanged);
  assert.equal(await opened.writes.cleanup(), true);

  const during = packageFixture(t, 'folder', { large: true }), sources = await during.open();
  let changed = false;
  during.workers.onMessage = message => {
    if (message.type !== 'bundle-progress' || changed) return;
    changed = true;
    fs.appendFileSync(path.join(during.file, 'Data', 'big-1099.mov'), 'late');
  };
  await assert.rejects(during.context.copyReviewedKeynoteBundle(sources.get(0), during.writes.prepare(during.relative), during.writes), isChanged);
  assert.equal(changed, true);
  assert.equal(await during.writes.cleanup(), true);
  for (const f of [before, opened, during]) {
    assert.deepEqual(f.leftovers(), []);
    assert.deepEqual(fs.readdirSync(f.output), []);
  }
});

test('a copy that is altered before publication is refused, and cleanup spares files Crate did not write', async t => {
  for (const layout of ['grouped', 'flat']) {
    const f = packageFixture(t, 'folder', { layout }), sources = await f.open(), final = f.writes.prepare(f.relative);
    await f.context.copyReviewedKeynoteBundle(sources.get(0), final, f.writes);
    const snapshot = f.writes.captureTree(), copied = path.join(f.destination.stagingFolder, f.relative);
    fs.writeFileSync(path.join(copied, 'Data', 'photo-1010.jpg'), Buffer.alloc(3000, 4));
    assert.throws(() => f.context.publishPrivatePackageDestination(f.destination, snapshot), error => error.code === 'package_review_changed');
    await assert.rejects(f.writes.verifyBundles(), error => error.code === 'package_output_changed');
    assert.equal(await f.writes.cleanup(), true, layout);
    assert.deepEqual(f.leftovers(), []);
    assert.deepEqual(fs.readdirSync(f.output), []);
  }
  const f = packageFixture(t, 'folder'), sources = await f.open(), final = f.writes.prepare(f.relative);
  await f.context.copyReviewedKeynoteBundle(sources.get(0), final, f.writes);
  fs.writeFileSync(path.join(final, 'Data', 'someone-else.txt'), 'keep');
  assert.throws(() => f.writes.captureTree(), error => error.code === 'package_review_changed');
  assert.equal(await f.writes.cleanup(), false, 'a foreign file is reported, not deleted');
  assert.equal(listTree(f.dir).filter(([name]) => name.endsWith('someone-else.txt')).length, 1);
});

test('a worker that dies while copying is cleaned up from the records it sent', async t => {
  const f = packageFixture(t, 'folder', { large: true }), sources = await f.open();
  let killed = false;
  f.workers.onMessage = (message, child) => {
    if (message.type === 'bundle-progress' && !killed) { killed = true; child.kill('SIGKILL'); }
  };
  await assert.rejects(f.context.copyReviewedKeynoteBundle(sources.get(0), f.writes.prepare(f.relative), f.writes), error => error.code === 'package_output_changed');
  assert.equal(killed, true);
  assert.equal(f.leftovers().length > 0, true);
  assert.equal(await f.writes.cleanup(), true);
  assert.deepEqual(f.leftovers(), []);
});

test('package review takes a .key folder only when it is a readable bundle', async t => {
  const dir = tempDir(t), context = loadMain({ code: PACKAGE_CODE() });
  const state = file => context.getPackageReviewSourceFingerprint(file).state;
  assert.equal(state(makeKey(dir, 'zip', { name: 'zip.key' })), 'present');
  const bundle = makeKey(dir, 'folder', { name: 'folder.key' }), first = plain(context.getPackageReviewSourceFingerprint(bundle));
  assert.equal(first.state, 'present');
  assert.deepEqual(plain(context.getPackageReviewSourceFingerprint(bundle)), first);
  fs.writeFileSync(path.join(bundle, 'Index', 'Document.iwa'), 'saved again');
  assert.notEqual(plain(context.getPackageReviewSourceFingerprint(bundle)).bundle, first.bundle);
  fs.mkdirSync(path.join(dir, 'plain.key'));
  assert.equal(state(path.join(dir, 'plain.key')), 'unavailable');
  fs.symlinkSync(bundle, path.join(dir, 'alias.key'));
  assert.equal(state(path.join(dir, 'alias.key')), 'symlink');
  fs.symlinkSync('/etc/hosts', path.join(bundle, 'Data', 'link.png'));
  assert.equal(state(bundle), 'unavailable');
});

// --- Watcher events inside a bundle ---

// The production handlers with the coordinator reduced to "admit now": the
// coordinator itself is covered by watcher-reliability-pr3a.test.js.
function installWatcher(t, { accepted = [], admitNew = true } = {}) {
  const state = { active: true, accepted: new Set(accepted) }, handlers = {}, scans = [], staged = [], statsSeen = [], waits = [];
  const context = vm.createContext({
    path, fs, Promise, Set, Map, Date, process: { env: {} }, console: { log() {}, warn() {}, error() {} },
    require: createRequire(mainFile), setTimeout: callback => setImmediate(callback), clearTimeout() {},
    chokidar: { watch: () => ({ on: (event, handler) => { handlers[event] = handler; } }) },
    accountSession: { generation: 1 }, acceptedSourceWatchSubscriptions: new Map(), watchers: new Map(),
    lastFileActivity: new Map(), inactivityNotified: new Set(), normalizeTrackedFilePath: file => file,
    isAcceptedSourceWatchSubscriptionCurrent: () => state.active, isWithinDefaultWatchRoots: () => true,
    captureWatchingScanEvent: () => ({ current: () => state.active, close() {} }),
    captureProjectOperation: () => ({ current: () => state.active, currentIgnoringScope: () => state.active, adoptScope: () => true, close() {} }),
    getProjectByIdFast: () => ({}), getFreshActiveWatchingProject: () => (state.active ? { watchStartedAt: 1 } : null),
    isAcceptedProjectFilePath: (_project, file) => state.accepted.has(file),
    isUnacceptedGenericChangeInCurrentWatchSession: async (_project, _file, stats) => { statsSeen.push(stats); return admitNew; },
    getBoundedChokidarAddStats: async () => ({}), mutateProject: (_id, change) => change({ files: [] }),
    stageLiveObservedFile: (_project, entry, options) => {
      if (state.accepted.has(entry.path) || !options.allowDirect) return { changed: false };
      staged.push([entry.path, entry.name, entry.ext]);
      state.accepted.add(entry.path);
      return { changed: true, decision: 'direct' };
    },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct' }, OBSERVER_KINDS: { CHOKIDAR: 'chokidar' },
    recordSessionObservedFile() {}, markCurrentSessionFilesystemEvidence() {}, sendProjectFileStateToRenderer() {},
    getWatcherCoordinator: () => ({ isCurrent: () => true, snapshot: () => ({}) }), holdSaveEvent() {},
    runBackgroundWatcherOperation: async (_id, _kind, admit) => ({ admitted: true, settled: await admit(1) }),
    scheduleScanOnSavePresentation: (_id, file) => { scans.push(['presentation', file]); return Promise.resolve(); },
    scheduleScanOnSave: (_id, file) => { scans.push(['psd', file]); return Promise.resolve(); },
    runScanOnOpen: async (_id, file) => { scans.push(['open', file]); return {}; }, trackRunningSaveScan: (_id, scanRun) => scanRun,
  });
  vm.runInContext([
    section('const PRIMARY_DESIGN_EXTENSIONS', ';\n'), ';', section('const SCAN_ON_OPEN_EXTENSIONS', ';\n'), ';',
    "(projectId => { const activationToken = 1, watchPaths = ['/synthetic'];",
    section('  const watcher = chokidar.watch(watchPaths, {', '  watchers.set(projectId, watcher);\n'), "})('p');",
  ].join('\n'), context);
  return { state, scans, staged, statsSeen, waits, emit: (event, file, stats) => handlers[event](file, stats) };
}

test('an event for a file inside a bundle is an event for the bundle', async t => {
  const dir = tempDir(t);
  for (const form of ['folder', 'index-zip']) {
    const bundle = makeKey(dir, form, { name: `${form}.key` });
    const inner = [form === 'folder' ? 'Index/Document.iwa' : 'Index.zip', 'Data/photo-1010.jpg', 'Data/st-temp~1.tmp'];
    for (const event of ['add', 'change']) {
      for (const name of inner) {
        const known = installWatcher(t, { accepted: [bundle] });
        await known.emit(event, path.join(bundle, name), { mtimeMs: 1, birthtimeMs: 1 });
        assert.deepEqual(known.scans, [['presentation', bundle]], `${event} ${name}`);
        assert.deepEqual(known.staged, []);
      }
    }
    const fresh = installWatcher(t);
    await fresh.emit('change', path.join(bundle, 'Data', 'photo-1010.jpg'), { mtimeMs: 1, birthtimeMs: 1 });
    assert.deepEqual(fresh.staged, [[bundle, `${form}.key`, '.key']], 'the bundle is captured, not the file inside it');
    assert.deepEqual(fresh.statsSeen, [null], 'times of an inner file are not used for the bundle');
  }
});

test('bundle events keep the membership and account checks, and other folders are left alone', async t => {
  const dir = tempDir(t), bundle = makeKey(dir, 'folder'), inner = path.join(bundle, 'Index', 'Document.iwa');
  const refused = installWatcher(t, { admitNew: false });
  await refused.emit('change', inner);
  const stopped = installWatcher(t, { accepted: [bundle] });
  stopped.state.active = false;
  await stopped.emit('change', inner);
  await stopped.emit('add', inner);
  for (const f of [refused, stopped]) assert.deepEqual([f.scans, f.staged], [[], []]);

  // While Keynote replaces an accepted bundle, its folder may be missing for a moment.
  const replacing = installWatcher(t, { accepted: [bundle] });
  fs.renameSync(bundle, `${bundle}.old`);
  await replacing.emit('change', inner);
  assert.deepEqual(replacing.scans, [['presentation', bundle]]);

  const folder = path.join(dir, 'Not a deck.key');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'Art.psd'), 'x');
  const ordinary = installWatcher(t);
  await ordinary.emit('change', path.join(folder, 'Art.psd'), { mtimeMs: 1, birthtimeMs: 1 });
  await ordinary.emit('change', path.join(folder, 'notes.txt'));
  assert.deepEqual(ordinary.scans, [['psd', path.join(folder, 'Art.psd')]]);
  assert.deepEqual(ordinary.statsSeen, [{ mtimeMs: 1, birthtimeMs: 1 }]);
});

test('a bundle is watched by name unless a default root reaches inside it', t => {
  const dir = tempDir(t), home = path.join(dir, 'Desktop'), deepFolder = path.join(home, 'a', 'b', 'c');
  for (const folder of [deepFolder, path.join(dir, 'Other')]) fs.mkdirSync(folder, { recursive: true });
  const near = makeKey(home, 'folder', { name: 'Near.key' }), deep = makeKey(deepFolder, 'folder', { name: 'Deep.key' });
  const deepZip = makeKey(deepFolder, 'zip', { name: 'DeepZip.key' }), outside = makeKey(path.join(dir, 'Other'), 'index-zip', { name: 'Out.key' });
  const plainFolder = path.join(dir, 'Other', 'Folder.key');
  fs.mkdirSync(plainFolder);
  const added = [], subscription = { roots: [home], paths: new Map(), watcher: { add: file => added.push(file), unwatch() {} } };
  const project = { id: 'p', files: [near, deep, deepZip, outside, plainFolder].map(file => ({ path: file })) };
  const context = vm.createContext({
    path, fs, Set, Map, require: createRequire(mainFile), normalizeTrackedFilePath: file => file, accountSession: { generation: 1 },
    MAX_ACCEPTED_SOURCE_WATCH_PATHS: 256, acceptedSourceWatchSubscriptions: new Map([['p', subscription]]),
    isAcceptedSourceWatchSubscriptionCurrent: () => true, getFreshActiveWatchingProject: () => project, isWorkingSourceFile: () => true,
    getIllustratorScopedProjectView: value => value, getTrackedFileDedupKey: file => file.path,
    getWorkingSourceMembership: () => ({ facts: { get: () => ({ included: true }) } }),
  });
  vm.runInContext([
    section('const PRIMARY_DESIGN_EXTENSIONS', ';\n'), ';', section('const SCAN_ON_OPEN_EXTENSIONS', ';\n'), ';',
    section('function isWithinDefaultWatchRoots(', 'function isAcceptedSourceWatchSubscriptionCurrent('),
    section('function qualifyWorkingSourceWatchPath(', 'const watcherCoordinators'),
  ].join('\n'), context);
  context.syncAcceptedSourceWatchSubscriptions('p');
  assert.deepEqual(added.sort(), [deep, outside].sort());
  const coverage = file => plain(context.getWorkingSourceWatchCoverage(project, { path: file }, context.getWorkingSourceMembership()));
  assert.deepEqual([near, deep, deepZip, outside, plainFolder].map(file => coverage(file).reason),
    ['default-root-eligible', 'exact-path-enrolled', 'default-root-eligible', 'exact-path-enrolled', 'source-not-regular']);
});

test('the times of a bundle are the newest times inside it', async t => {
  const dir = tempDir(t), bundle = makeKey(dir, 'folder'), future = new Date(Date.now() + 3600 * 1000);
  const context = vm.createContext({ fs, Promise, setTimeout, clearTimeout, require: createRequire(mainFile), CHOKIDAR_ADD_STAT_TIMEOUT_MS: 5000 });
  vm.runInContext(section('async function getBoundedChokidarAddStats(', 'async function startWatching('), context);
  fs.utimesSync(path.join(bundle, 'Data', 'photo-1010.jpg'), future, future);
  const times = await context.getBoundedChokidarAddStats(bundle, () => true);
  assert.ok(Math.abs(times.mtimeMs - future.getTime()) < 1000);
  assert.equal(times.birthtimeMs, fs.statSync(bundle).birthtimeMs);
  // The same times decide which of two copies of a document is the newer one.
  vm.runInContext(section('function getPackageSourceMasterStat(', '\nfunction '), context);
  assert.equal(context.getPackageSourceMasterStat({ path: bundle }).mtimeMs, times.mtimeMs);
});

// --- Review follow-ups from PR #462 ---

test('NB-1: movie links count toward the reference limit, repeated or not', () => {
  const index = urls => [['Index/Metadata.iwa', metadata([], [])], ['Index/Slide.iwa', iwa(...urls.map((url, id) => (
    object(100 + id, 3007, bytes(17, url)))))]].map(([name, data]) => ({ path: name, data }));
  const links = Array.from({ length: 40 }, (_, id) => `https://video.invalid/${id}`);
  for (const urls of [links, links.map(() => links[0])]) {
    const open = keynote.scanKeynoteIwa(index(urls), { maxReferences: 40 });
    assert.equal(open.valid, true);
    assert.equal(open.externalMovies.length, new Set(urls).size);
    const limited = keynote.scanKeynoteIwa(index(urls), { maxReferences: 39 });
    assert.deepEqual([limited.valid, limited.reason], [false, 'reference_limit']);
  }
});

test('NB-2: a path that cannot be checked is not a bundle, and never throws', t => {
  const real = fs.lstatSync;
  t.after(() => { fs.lstatSync = real; });
  for (const code of ['EACCES', 'ELOOP', 'ENAMETOOLONG', 'EIO', 'EPERM']) {
    fs.lstatSync = () => { throw Object.assign(new Error(code), { code }); };
    assert.equal(keynote.findKeynoteBundleRoot('/synthetic/Deck.key/Index/Document.iwa'), null, code);
    assert.deepEqual(keynote.detectKeynoteDirectoryBundle('/synthetic/Deck.key'), { isBundle: false, reason: 'unreadable' }, code);
    assert.equal(keynote.isKeynoteDirectoryBundle('/synthetic/Deck.key'), false, code);
  }
  fs.lstatSync = real;
  assert.equal(keynote.findKeynoteBundleRoot(`/tmp/${'x'.repeat(5000)}.key/Index/Document.iwa`), null);
});

test('NB-6: a bundle with a name that is unsafe elsewhere is refused whole', t => {
  const dir = tempDir(t), bundle = makeKey(dir, 'folder'), out = path.join(dir, 'out');
  fs.writeFileSync(path.join(bundle, 'Data', 'a\\b.png'), 'x');
  fs.mkdirSync(out);
  assert.throws(() => safety.copyDirectoryBundleIntoPackage(bundle, out, 'Deck.key'), /unsafe path/);
  assert.deepEqual(fs.readdirSync(out), []);
});
