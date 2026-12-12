'use strict';

// PR 4A-2: zip-reader carry-forwards from PR #459, and main.js reading ZIP
// design files in process. The main.js functions are the unmodified bodies
// evaluated in a VM context. Every fixture is synthetic.

const assert = require('./bounded-assert');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { computeCrc32, openZipArchive, openZipArchiveAsync, isZipStrictValidationError } = require('../parsers/zip-reader');
const { isParserAdmissionError } = require('../parsers/admission-budgets');

const mainFile = path.join(__dirname, '..', 'main.js');
const mainSource = fs.readFileSync(mainFile, 'utf8');
const S = '/Users/crate-synthetic-4a2';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-pr4a2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function zip64Block(...values) {
  const block = Buffer.alloc(4 + values.length * 8);
  block.writeUInt16LE(1, 0);
  block.writeUInt16LE(values.length * 8, 2);
  values.forEach((value, i) => block.writeBigUInt64LE(BigInt(value), 4 + i * 8));
  return block;
}

// `local` and `cd` override header fields; `raw` replaces the stored bytes.
function buildZip(items) {
  const body = [], central = [];
  let offset = 0;
  for (const { name, data = '', method = 8, flags = 0, local = {}, cd = {}, raw } of items) {
    const nameBytes = Buffer.from(name), content = Buffer.from(data);
    const stored = raw || (method === 8 ? zlib.deflateRawSync(content) : content);
    const extra = local.extra || Buffer.alloc(0);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(local.flags ?? flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(local.crc ?? computeCrc32(content), 14);
    header.writeUInt32LE(local.compressedSize ?? stored.length, 18);
    header.writeUInt32LE(local.size ?? content.length, 22);
    header.writeUInt16LE(local.nameLength ?? nameBytes.length, 26);
    header.writeUInt16LE(local.extraLength ?? extra.length, 28);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(flags, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt32LE(cd.crc ?? computeCrc32(content), 16);
    record.writeUInt32LE(stored.length, 20);
    record.writeUInt32LE(cd.size ?? content.length, 24);
    record.writeUInt16LE(nameBytes.length, 28);
    record.writeUInt32LE(cd.offset ?? offset, 42);
    body.push(header, nameBytes, extra, stored);
    central.push(record, nameBytes);
    offset += 30 + nameBytes.length + extra.length + stored.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...body, directory, end]);
}

function writeZip(dir, name, items) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, buildZip(items));
  return file;
}

test('a buffered read without a limit stops at the size the entry declares', async t => {
  const file = writeZip(tempDir(t), 'bomb.key', [
    { name: 'bomb', data: Buffer.alloc(8 * 1024 * 1024), cd: { size: 1000 } },
    { name: 'huge', data: 'x', cd: { size: 600 * 1024 * 1024 } },
    { name: 'empty', data: '' },
  ]);
  const limits = [];
  const originalSync = zlib.inflateRawSync;
  zlib.inflateRawSync = (input, options) => { limits.push(options?.maxOutputLength); return originalSync(input, options); };
  t.after(() => { zlib.inflateRawSync = originalSync; });
  const sync = openZipArchive(file), archive = await openZipArchiveAsync(file);
  t.after(() => { sync.close(); return archive.close(); });
  assert.throws(() => sync.readEntry('bomb'), /zip_corrupt_entry/);
  assert.deepEqual(limits, [1000]);
  await assert.rejects(archive.readEntryAsync('bomb'), /zip_corrupt_entry/);
  assert.throws(() => sync.readEntry('huge'), isParserAdmissionError);
  await assert.rejects(archive.readEntryAsync('huge'), isParserAdmissionError);
  assert.equal(sync.readEntry('empty').length, 0);
  assert.equal((await archive.readEntryAsync('empty')).length, 0);
});

test('strict validation binds data-descriptor flags, local ZIP64 sizes, directory names and header bounds', async t => {
  const dir = tempDir(t);
  const data = 'payload-bytes', stored = { name: 'a.xml', data, method: 0 };
  const z64 = (size, compressedSize = size) => ({ compressedSize: 0xffffffff, size: 0xffffffff, extra: zip64Block(size, compressedSize) });
  const zeroed = { crc: 0, compressedSize: 0, size: 0 };
  const accepted = {
    descriptorZero: [{ ...stored, flags: 8, local: zeroed }],
    descriptorReal: [{ ...stored, flags: 8 }],
    descriptorZip64Zero: [{ ...stored, flags: 8, local: { crc: 0, ...z64(0) } }],
    zip64: [{ ...stored, local: z64(data.length) }],
    directory: [{ name: 'a/' }, { name: 'a/b.xml', data }],
  };
  const mismatch = 'zip_strict_local_header_mismatch', range = 'zip_strict_local_header_out_of_range';
  const refused = {
    descriptorOnlyLocal: [[{ ...stored, local: { flags: 8, ...zeroed } }], mismatch],
    descriptorOnlyCentral: [[{ ...stored, flags: 8, local: { flags: 0 } }], mismatch],
    descriptorWrongSize: [[{ ...stored, flags: 8, local: { size: 5 } }], mismatch],
    zip64Missing: [[{ ...stored, local: { compressedSize: 0xffffffff, size: 0xffffffff } }], mismatch],
    zip64Wrong: [[{ ...stored, local: z64(data.length, 99) }], mismatch],
    directoryFile: [[{ name: 'ppt/a/' }, { name: 'ppt/A', data }], 'zip_strict_duplicate_name'],
    fileDirectory: [[{ name: 'a', data }, { name: 'a/' }], 'zip_strict_duplicate_name'],
    nameLength: [[{ ...stored, local: { nameLength: 60000 } }], 'zip_strict_local_name_mismatch'],
    extraPastBody: [[{ ...stored, local: { extraLength: 60000 } }], range],
    // The header signature fits in the body, but the name would run past it.
    nameOutOfBounds: [[{ name: 'x'.repeat(40), raw: (() => {
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(40, 26);
      return header;
    })(), method: 0, cd: { offset: 70, crc: 0 }, local: { crc: 0 } }], range],
  };
  for (const [label, items] of Object.entries(accepted)) {
    const archive = await openZipArchiveAsync(writeZip(dir, `${label}.pptx`, items), { strictOpc: true });
    assert.equal(archive.entries.length, items.length, label);
    await archive.close();
  }
  for (const [label, [items, code]] of Object.entries(refused)) {
    await assert.rejects(openZipArchiveAsync(writeZip(dir, `${label}.pptx`, items), { strictOpc: true }),
      error => isZipStrictValidationError(error) && error.message === code, label);
  }
  // strictLayout keeps the header checks without the OPC name rules.
  const legacyName = Buffer.from([0x61, 0x80, 0x2e, 0x6a]);
  const legacy = writeZip(dir, 'legacy.key', [{ name: legacyName, data }]);
  await (await openZipArchiveAsync(legacy, { strictLayout: true })).close();
  await assert.rejects(openZipArchiveAsync(legacy, { strictOpc: true }), isZipStrictValidationError);
  await assert.rejects(openZipArchiveAsync(writeZip(dir, 'bad.key', [{ name: legacyName, data, local: { crc: 1 } }]),
    { strictLayout: true }), isZipStrictValidationError);
});

test('sourceBuffer archives read like path archives', async t => {
  const bytes = buildZip([{ name: 'a.json', data: '{"a":1}' }, { name: 'b', data: 'stored', method: 0 }]);
  const archive = await openZipArchiveAsync('/nonexistent/never-opened.xd', { sourceBuffer: bytes, strictOpc: true });
  t.after(() => archive.close());
  assert.equal(archive.sourceIdentity, null);
  assert.equal((await archive.readEntryAsync('a.json')).toString(), '{"a":1}');
  assert.equal((await archive.streamEntryToHashAndWriter('b')).size, 6);
  assert.equal(await openZipArchiveAsync('x', { sourceBuffer: Buffer.from('not a zip') }), null);
  await assert.rejects(openZipArchiveAsync('x', { sourceBuffer: bytes, maxFileBytes: 10 }), isParserAdmissionError);
});

async function within(promise, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`hung: ${label}`)), 5000); })]);
  } finally { clearTimeout(timer); }
}

test('writers that are destroyed silently or are not Node streams reject without stray errors or listeners', async t => {
  const archive = await openZipArchiveAsync('x', { sourceBuffer: buildZip([{ name: 'a', data: 'abc', method: 0 }]) });
  const uncaught = [];
  const onUncaught = error => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const count = writer => ['error', 'close', 'drain'].reduce((sum, name) => sum + writer.listenerCount(name), 0);

  const silent = new Writable({ emitClose: false, write() { setImmediate(() => silent.destroy()); } });
  await assert.rejects(within(archive.streamEntryToHashAndWriter('a', { writer: silent }), 'silent destroy'),
    error => error.code === 'CRATE_ZIP_WRITER_CLOSED');
  const failure = new Error('synthetic');
  const failedBefore = new Writable({ emitClose: false, autoDestroy: false, write() {} });
  failedBefore.on('error', () => {});
  failedBefore.destroy(failure);
  await settle();
  const listeners = count(failedBefore);
  await assert.rejects(archive.streamEntryToHashAndWriter('a', { writer: failedBefore }), error => error === failure);
  await settle();
  assert.equal(count(silent), 0);
  assert.equal(count(failedBefore), listeners);

  // Rejects first, then emits the same failure.
  const late = Object.assign(new EventEmitter(), { write() {
    setImmediate(() => {});
    process.nextTick(() => process.nextTick(() => late.emit('error', failure)));
    return Promise.reject(failure);
  } });
  await assert.rejects(archive.streamEntryToHashAndWriter('a', { writer: late }), error => error === failure);
  await settle();
  assert.equal(count(late), 0);

  // No once(), no off(), and removal only by the exact function passed to on().
  const held = new Map();
  const foreign = {
    on(name, fn) { held.set(name, [...(held.get(name) || []), fn]); },
    removeListener(name, fn) { held.set(name, (held.get(name) || []).filter(item => item !== fn)); },
    write() { setImmediate(() => (held.get('drain') || []).forEach(fn => fn())); return false; },
  };
  assert.equal((await within(archive.streamEntryToHashAndWriter('a', { writer: foreign }), 'foreign')).size, 3);
  assert.deepEqual([...held.values()].flat(), []);
  assert.deepEqual(uncaught, []);
});

// ---- main.js

function section(start, end) {
  const from = mainSource.indexOf(start), to = mainSource.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return mainSource.slice(from, to);
}

class PackageReviewChangedError extends Error {}

// `unzip` stands in for execFileAsync. `real` decides whether main.js holds the
// real child_process builtins, which is what selects the in-process reader.
function loadMain({ real = true, unzip, extra = {} } = {}) {
  const calls = [];
  const stub = () => { throw new Error('unexpected child process'); };
  const context = vm.createContext({
    fs, path, crypto, Buffer, setImmediate, console: { log() {}, warn() {}, error() {} },
    ...require('../parsers/package-safety'),
    inspectOoxmlLinks: () => [],
    require: createRequire(mainFile),
    nativeWatcherBridge: { usesBuiltinChildProcess: require('../parsers/native-watcher-bridge').usesBuiltinChildProcess },
    exec: childProcess.exec, execFile: real ? childProcess.execFile : stub, execFileSync: childProcess.execFileSync,
    execFileAsync: async (command, args, options) => {
      calls.push([command, ...args].join(' '));
      if (!unzip) throw new Error('unexpected unzip');
      return { stdout: await unzip(args, options) };
    },
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024, OWNER_ONLY_FILE_MODE: 0o600,
    REGEX_SOURCE_EXTENSIONS: new Set(['.xd']),
    runAddFilesRegexWorker: () => { throw new Error('unexpected worker'); },
    PackageReviewChangedError, PackageTransactionInvariantError: class extends Error {},
    getPresentationMediaResourceIdentity: () => null,
    ...extra,
  });
  vm.runInContext([
    ...mainSource.split('\n').filter(line => /^const \{[^}]*\} = require\('\.\/parsers\/(?:linked-asset-matcher|xml-path|admission-budgets|zip-reader)'\);$/.test(line)),
    section('const canUseHardenedProcessFallback', '// Every extension any live'),
    section('const STRICT_ZIP_ASSET_BASELINE_EXTENSIONS', '// A slot includes retiring IO.'),
    section('const ZIP_INSPECTION_MESSAGE', 'async function getAddFilesCurrentSourceDigest('),
    section('async function extractLinkedAssets(', '/**\n * v2.2.7: Photoshop AppleScript extractor.'),
    section('async function extractLinkedAssetsIdml(', 'function markExistingBaselineAssetMetadata('),
    section('async function runScanOnSavePresentation(', 'function clearMainWindowShowFallback('),
    section('const EMBEDDED_MEDIA_EXTENSIONS', 'function getPackageFileDisplayName('),
    'function extractLinkedAssetsInDesign(file, options) { return extractLinkedAssetsIdml(file, options); }',
  ].join('\n'), context, { filename: mainFile });
  return { context, calls };
}

const media = (seed, size = 900) => Buffer.alloc(size, seed);
// Over the 1 MiB that a spawned `unzip -p` could return.
const padding = `"${'p'.repeat(1200 * 1024)}"`;

test('linked paths come from deflated entries of every ZIP format without spawning unzip', async t => {
  const dir = tempDir(t);
  const { context, calls } = loadMain();
  const json = name => `{"pad":${padding},"path":"${S}/${name}"}`;
  const cases = {
    '.idml': ['Spreads/[glob]*?.xml', `<Link LinkResourceURI="file:${S}/a.png"/>${padding}`],
    '.sketch': ['pages/[glob]*?.json', json('a.png')],
    '.afdesign': ['metadata', json('a.png')],
    '.pxd': ['metadata.info', json('a.png')],
    '.xd': ['artwork/artboard-1/graphics/graphicContent.agc', json('a.png')],
  };
  for (const [ext, [name, data]] of Object.entries(cases)) {
    const file = writeZip(dir, `Doc${ext}`, [
      { name, data },
      { name: 'resources/ignored.bin', data: `${S}/not-scanned.png` },
    ]);
    for (const strict of [false, true]) {
      if (strict) await context.assertDependableAssetBaselineSource(file);
      assert.deepEqual(Array.from(await context.extractLinkedAssets(file, { strict })), [`${S}/a.png`], `${ext} strict=${strict}`);
    }
  }
  assert.deepEqual(calls, []);
});

test('XD keeps raw results, reads manifest, .agc and .json, accepts a buffer, and fails closed on a damaged entry', async t => {
  const dir = tempDir(t);
  const { context, calls } = loadMain();
  const items = [
    { name: 'manifest', data: `{"p":"${S}/manifest.png"}` },
    { name: 'interactions/interactions.json', data: `{"p":"${S}/inter.psd"}` },
    { name: 'artwork/a.agc', data: `{"p":"${S}/art.svg"}` },
    { name: 'resources/bitmap', data: `${S}/bitmap.png` },
    { name: 'mimetype', data: `${S}/stored.png`, method: 0 },
  ];
  const file = writeZip(dir, 'Doc.xd', items);
  const expected = ['art.svg', 'inter.psd', 'manifest.png', 'stored.png'].map(name => `${S}/${name}`);
  const run = async (target, options) => Array.from(await context.extractLinkedAssets(target, options)).sort();
  assert.deepEqual(await run(file, { strict: true }), expected);
  assert.deepEqual(await run('/nonexistent/Doc.xd', { strict: true, sourceBuffer: fs.readFileSync(file) }), expected);
  // Add Files: the worker's raw result is kept and the archive still read.
  assert.deepEqual(await run(file, { strict: true, addFilesAttempt: {}, validatedRegexResult: { paths: [`${S}/stored.png`] } }), expected);

  const damaged = writeZip(dir, 'Damaged.xd', [...items.slice(1), { ...items[0], cd: { crc: 1 } }]);
  await assert.rejects(context.extractLinkedAssets(damaged, { strict: true }), /zip_corrupt_entry/);
  let failures = 0;
  assert.deepEqual(await run(damaged, { onOrdinaryScanFailure: () => { failures += 1; } }), expected.filter(p => !p.includes('manifest')));
  assert.equal(failures, 1);
  const plain = path.join(dir, 'Plain.xd');
  fs.writeFileSync(plain, `SYNTH\n${S}/raw.png\n`);
  assert.deepEqual(await run(plain, { strict: true }), [`${S}/raw.png`]);
  assert.deepEqual(calls, []);
});

test('the strict baseline refuses damaged, unsafe, encrypted, empty, swapped and symlinked archives', async t => {
  const dir = tempDir(t);
  const { context, calls } = loadMain();
  const good = { name: 'ppt/media/a.png', data: media(1, 3 * 1024 * 1024) };
  const refuse = (name, items) => assert.rejects(context.assertDependableAssetBaselineSource(writeZip(dir, name, items)), undefined, name);
  await context.assertDependableAssetBaselineSource(writeZip(dir, 'ok.pptx', [good]));
  await context.assertDependableAssetBaselineSource(writeZip(dir, 'legacy.key', [{ name: Buffer.from([0x44, 0x80]), data: 'x' }]));
  await refuse('crc.pptx', [{ ...good, cd: { crc: 1 }, local: { crc: 1 } }]);
  await refuse('traversal.sketch', [{ name: '../a.json', data: '{}' }]);
  await refuse('overlap.key', [{ name: 'a', data: 'x' }, { name: 'a', data: 'x', cd: { offset: 0 } }]);
  await refuse('encrypted.idml', [{ name: 'a.xml', data: 'x', flags: 1 }]);
  await refuse('empty.sketch', []);
  fs.symlinkSync(path.join(dir, 'ok.pptx'), path.join(dir, 'link.pptx'));
  await assert.rejects(context.assertDependableAssetBaselineSource(path.join(dir, 'link.pptx')), error => isParserAdmissionError(error));
  const file = path.join(dir, 'ok.pptx');
  await assert.rejects(context.verifyZipBaselineSourceInProcess(file, Object.assign(fs.statSync(file), { ino: 1 })), /source_changed/);
  assert.deepEqual(calls, []);
});

test('only an unrecognized container or an unsupported method reaches unzip, and its bytes must match the entry', async t => {
  const dir = tempDir(t);
  const unsupported = writeZip(dir, 'lzma.sketch', [{ name: 'a.json', data: `"${S}/a.png"`, method: 14 }]);
  let reply = `"${S}/a.png"`;
  const { context, calls } = loadMain({ unzip: () => Buffer.from(reply) });
  assert.deepEqual(Array.from(await context.extractLinkedAssetsSketch(unsupported, { strict: true })), [`${S}/a.png`]);
  reply += 'another member';
  await assert.rejects(context.extractLinkedAssetsSketch(unsupported, { strict: true }), /zip_ambiguous_entry_name/);
  await context.assertDependableAssetBaselineSource(unsupported);
  const plain = path.join(dir, 'plain.sketch');
  fs.writeFileSync(plain, 'not a zip');
  await context.assertDependableAssetBaselineSource(plain);
  assert.deepEqual(calls.map(call => call.split(' ')[1]), ['-p', '-p', '-tqq', '-tqq']);
});

test('stubbed child_process keeps the exact unzip commands', async t => {
  const dir = tempDir(t);
  const row = name => `     1000  01-02-2026 03:04   ${name}\n`;
  const names = { '.idml': 'a.xml', '.sketch': 'a.json', '.afdesign': 'a.dat', '.pxd': 'a.plist', '.pptx': 'ppt/media/a.png' };
  for (const [ext, name] of Object.entries(names)) {
    // A valid archive, so only the gate can be what selects unzip.
    const file = writeZip(dir, `Doc${ext}`, [{ name, data: media(2) }]);
    const { context, calls } = loadMain({ real: false, unzip: args => (args[0] === '-l' ? row(name) : args[0] === '-p' ? (ext === '.pptx' ? media(3) : `"${S}/mock.png"`) : '') });
    await context.assertDependableAssetBaselineSource(file);
    if (ext === '.pptx') {
      const out = path.join(dir, 'mock-out');
      fs.mkdirSync(out);
      const [written] = Array.from(await context.extractEmbeddedMedia(file, out, []));
      assert.equal(fs.readFileSync(written).equals(media(3)), true);
    } else {
      assert.deepEqual(Array.from(await context.extractLinkedAssets(file, { strict: true })), [`${S}/mock.png`]);
    }
    assert.deepEqual(calls, [`/usr/bin/unzip -tqq ${file}`, `/usr/bin/unzip -l ${file}`, `/usr/bin/unzip -p ${file} ${name}`]);
  }
});

test('presentation media: exact bytes, names, fingerprints and refusals at package time', async t => {
  const dir = tempDir(t);
  const { context, calls } = loadMain();
  const big = crypto.randomBytes(51 * 1024 * 1024); // Over the old 50 MiB limit.
  const deck = writeZip(dir, 'Deck.pptx', [
    { name: 'ppt/media/image1.png', data: media(1) },
    { name: 'ppt/media/image[1]*.png', data: media(2), method: 0 },
    { name: 'ppt/media/copy.png', data: media(1) },
    { name: 'ppt/media/tiny.png', data: 'x' },
    { name: 'ppt/media/movie.mp4', data: big, method: 0 },
  ]);
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  const seen = [];
  const written = Array.from(await context.extractEmbeddedMedia(deck, out, [], { failClosed: true, onCandidate: c => seen.push(c.contentFingerprint) }));
  assert.equal(written.length, 3);
  assert.deepEqual(written.map(file => fs.readFileSync(file)).map((bytes, i) => bytes.equals([media(1), media(2), big][i])), [true, true, true]);
  const fingerprint = bytes => `${bytes.length}:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
  assert.deepEqual(seen, [media(1), media(2), media(1), big].map(fingerprint));

  const planned = [];
  await context.extractEmbeddedMedia(deck, null, [], { planOnly: true, failClosed: true, reserveOutputName: name => name, onPlanned: item => planned.push(`${item.size}:${item.sha256}`) });
  assert.deepEqual(planned, [media(1), media(2), big].map(fingerprint));

  const key = writeZip(dir, 'Talk.key', [
    { name: Buffer.concat([Buffer.from('Data/Slide '), Buffer.from([0x80, 0xff]), Buffer.from(' hero-9089.png')]), data: media(4) },
    { name: 'Data/st-1234abcd-5678.jpeg', data: media(5) },
  ]);
  const keyOut = Array.from(await context.extractEmbeddedMedia(key, out, [], { failClosed: true }));
  assert.deepEqual(keyOut.map(file => path.basename(file)), ['Talk — hero.png']);
  assert.equal(fs.readFileSync(keyOut[0]).equals(media(4)), true);

  const twice = writeZip(dir, 'Twice.pptx', [1, 2].map(seed => ({ name: 'ppt/media/a.png', data: media(seed) })));
  const broken = writeZip(dir, 'Broken.pptx', [{ name: 'ppt/media/a.png', data: media(1), cd: { crc: 9 } }]);
  for (const file of [twice, broken]) {
    await assert.rejects(context.extractEmbeddedMedia(file, out, [], { failClosed: true }), error => error instanceof PackageReviewChangedError);
  }
  assert.deepEqual(calls, []);
});

test('scan on save captures new presentation media in process and reports a damaged entry as incomplete', async t => {
  const dir = tempDir(t), cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const states = [], project = { id: 'p', files: [], pendingFiles: [] };
  const { context, calls } = loadMain({ extra: {
    captureProjectOperation: () => ({ current: () => true, close() {} }), isBoundWatchingActivationCurrent: () => true,
    getProjects: () => [project], isAcceptedProjectFilePath: () => true, isExclusionRuleActive: () => false,
    ensurePresentationAssetsDir: () => cache, normalizeTrackedFilePath: file => file, tryHardenPresentationCacheFile: () => true, getWorkingSourceDiskIdentity: () => null,
    createWorkingMediaAttribution: () => ({ candidate() {}, used() {}, next() {}, publish() {} }),
    PRESENTATION_ASSET_FILE_MODE: 0o600, readOwnerOnlyCacheFileSync: file => fs.readFileSync(file), hardenPresentationCacheFileIfPresent() {},
    writeOwnerOnlyCacheFileSync: (file, data) => fs.writeFileSync(file, data), captureOwnedDirectCacheFile: filePath => ({ filePath }),
    applyPresentationMediaOwnership: (_project, state) => { states.push(state); return false; },
    noteDependencyOwner() {}, getPrimaryDesignAppFamilyForExt: () => 'powerpoint', LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct' },
    stageLiveObservedFile: (target, entry) => { target.files.push(entry); return { changed: true, decision: 'direct' }; },
    recordPowerPointMediaExtractionProvenanceForProject() {}, deduplicateFiles: files => files,
    mutateProject: (_id, change) => change(project), removeOwnedDirectCacheFiles() {}, redactFigmaLogText: text => text,
    lastFileActivity: new Map(), inactivityNotified: new Set(), sendProjectFileStateToRenderer() {}, scheduleDeletedProjectCacheCleanup() {},
  } });
  const run = (name, items) => context.runScanOnSavePresentation('p', writeZip(dir, name, items));
  await run('Deck.pptx', [{ name: 'ppt/media/a.png', data: media(1) }, { name: 'ppt/media/b.png', data: media(2) }]);
  assert.deepEqual(project.files.map(file => file.name), ['Deck — a.png', 'Deck — b.png']);
  assert.equal(fs.readFileSync(project.files[1].path).equals(media(2)), true);
  assert.deepEqual([...states[0].deckContentFingerprints], [1, 2].map(seed => `900:${crypto.createHash('sha256').update(media(seed)).digest('hex')}`));
  await run('Hurt.pptx', [{ name: 'ppt/media/c.png', data: media(3), cd: { crc: 1 } }, { name: 'ppt/media/d.png', data: media(4) }]);
  assert.deepEqual(project.files.map(file => file.name), ['Deck — a.png', 'Deck — b.png', 'Hurt — d.png']);
  assert.deepEqual(states.map(state => state.complete), [true, false]);
  assert.deepEqual(calls, []);
});
