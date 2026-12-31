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

  const damaged = writeZip(dir, 'Damaged.xd', [...items.slice(1), { ...items[0], cd: { crc: 1 }, local: { crc: 1 } }]);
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

test('presentation media planning verifies duplicates without buffering whole clips unless attribution needs the bytes', async t => {
  const dir = tempDir(t);
  const clip = media(7, 1024 * 1024 + 17);
  const first = { name: 'Data/clip-1234.mp4', data: clip, method: 0 };
  const second = { name: 'Data/copy-5678.mp4', data: clip, method: 8 };
  const deck = writeZip(dir, 'Talk.key', [first, second]);
  // Observe only main.js allocations in this VM. The real archive reader still reads every chunk.
  const wholeClips = [];
  const observedBuffer = new Proxy(Buffer, {
    get(target, key) {
      if (!['alloc', 'allocUnsafe', 'allocUnsafeSlow', 'concat', 'from'].includes(key)) return target[key];
      return (...args) => {
        const bytes = target[key](...args);
        if (bytes.length >= clip.length) wholeClips.push(bytes.length);
        return bytes;
      };
    },
  });
  const { context, calls } = loadMain({ extra: { Buffer: observedBuffer } });
  const options = { planOnly: true, failClosed: true, reserveOutputName: name => name };
  const candidates = [], planned = [];
  await context.extractEmbeddedMedia(deck, null, [], {
    ...options, onCandidate: item => candidates.push(item.contentFingerprint), onPlanned: item => planned.push(item),
  });
  const digest = crypto.createHash('sha256').update(clip).digest('hex');
  assert.deepEqual(candidates, [`${clip.length}:${digest}`, `${clip.length}:${digest}`]);
  assert.deepEqual(planned.map(item => [item.internalPath, item.size, item.sha256]), [[first.name, clip.length, digest]]);
  assert.deepEqual(wholeClips, []);

  const attributed = [];
  await context.extractEmbeddedMedia(deck, null, [], {
    ...options, expectedOutputs: planned, displayAttribution: { used: bytes => attributed.push(clip.equals(bytes)) },
  });
  assert.deepEqual(attributed, [true, true]);
  const broken = writeZip(dir, 'Broken.key', [first, { ...second, cd: { crc: 1 }, local: { crc: 1 } }]);
  await assert.rejects(context.extractEmbeddedMedia(broken, null, [], options), PackageReviewChangedError);
  assert.deepEqual(calls, []);
});

test('scan on save captures new presentation media in process and reports a damaged entry as incomplete', async t => {
  const dir = tempDir(t), cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  const states = [], project = { id: 'p', files: [], pendingFiles: [] };
  const { context, calls } = loadMain({ extra: {
    captureProjectOperation: () => ({ current: () => true, close() {} }), isBoundWatchingActivationCurrent: () => true,
    getProjects: () => [project], getProjectByIdFast: () => project, isAcceptedProjectFilePath: () => true, isExclusionRuleActive: () => false,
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

// ---- Follow-up round 1

test('B1: linked-path matching in large ZIP entries is linear and keeps each format\'s matches', async t => {
  const dir = tempDir(t);
  const { context } = loadMain();
  const names = { '.idml': 'Stories/a.xml', '.sketch': 'a.json', '.afdesign': 'a.dat', '.pxd': 'a.plist' };
  const repeated = '/Users/'.repeat(180 * 1024); // Over 1 MiB with no extension.
  const text = [
    repeated, `${S}/x.pngx`, '/Users/no-extension', `${S}/Users/in/Volumes/y.woff2`, `/volumes/Z/One.ai files/z.PNG`, repeated, `${S}/last.mov`,
  ].join('"');
  const common = [`${S}/x.png`, `${S}/Users/in/Volumes/y.woff2`, '/volumes/Z/One.ai', `${S}/last.mov`];
  for (const [ext, name] of Object.entries(names)) {
    const file = writeZip(dir, `Linear${ext}`, [{ name, data: text }]);
    const startedAt = Date.now();
    const found = Array.from(await context.extractLinkedAssets(file, { strict: true }));
    const elapsedMs = Date.now() - startedAt;
    assert.deepEqual(found, common, ext);
    assert.ok(elapsedMs < 2000, `${ext}: expected a linear scan, got ${elapsedMs}ms`);
  }
  // IDML: < and > end a run, and declared links still hide their own raw copy.
  const idml = writeZip(dir, 'Spans.idml', [{ name: 'Spreads/a.xml', data: [
    `<Link LinkResourceURI="file:${S}/My%20Folder/a.png"/>`, '<Content>/Users/none</Content>', `<Content>${S}/R&amp;D/raw.png</Content>`,
  ].join('') }]);
  assert.deepEqual(Array.from(await context.extractLinkedAssets(idml, { strict: true })), [`${S}/My Folder/a.png`, `${S}/R&D/raw.png`]);
});

test('B2: an unsupported Keynote entry that unzip cannot match by name is recovered by its unique tail', async t => {
  const dir = tempDir(t);
  const legacyName = Buffer.concat([Buffer.from('Data/Slide '), Buffer.from([0x80, 0xff]), Buffer.from(' hero-9089.png')]);
  const run = async (label, items, unzip) => {
    const { context, calls } = loadMain({ unzip });
    const out = path.join(dir, `${label}-out`);
    fs.mkdirSync(out);
    const file = writeZip(dir, `${label}.key`, items);
    const result = await context.extractEmbeddedMedia(file, out, [], { failClosed: true }).then(
      paths => Array.from(paths, written => [path.basename(written), fs.readFileSync(written).equals(media(4))]),
      error => error.constructor.name);
    return { result, patterns: calls.map(call => call.slice(`/usr/bin/unzip -p ${file} `.length)) };
  };
  const noMatch = () => { throw Object.assign(new Error('caution: filename not matched'), { code: 11 }); };
  const onlyTail = ([, , pattern]) => (pattern === 'Data/*hero-9089.png' ? media(4) : noMatch());
  for (const [label, name] of [['legacy', legacyName], ['bracket', 'Data/[a] hero-9089.png']]) {
    const { result, patterns } = await run(label, [{ name, data: media(4), method: 14 }, { name: 'Data/other.png', data: 'tiny' }], onlyTail);
    assert.deepEqual(result, [[`${label} — hero.png`, true]], label);
    assert.equal(patterns.length, 2);
    assert.equal(patterns[1], 'Data/*hero-9089.png');
  }
  const unsupported = { name: 'Data/[a] hero-9089.png', data: media(4), method: 14 };
  // A second member with the same tail: no retry.
  const twoTails = await run('two', [unsupported, { name: 'Data/big hero-9089.png', data: media(5) }], onlyTail);
  assert.deepEqual([twoTails.result, twoTails.patterns.length], ['PackageReviewChangedError', 1]);
  // Bytes of another member are refused, from the name (no retry) and from the tail.
  const wrongName = await run('wrong', [unsupported], () => media(5));
  assert.deepEqual([wrongName.result, wrongName.patterns.length], ['PackageReviewChangedError', 1]);
  const wrongTail = await run('tail', [unsupported], args => (args[2].includes('*') ? media(5) : noMatch()));
  assert.deepEqual([wrongTail.result, wrongTail.patterns.length], ['PackageReviewChangedError', 2]);
});

test('B3: an XD entry with more matches than a call can take arguments keeps every distinct link', async t => {
  const { context } = loadMain();
  const data = `${`"${S}/repeated.png",`.repeat(200000)}"${S}/last.svg"`;
  const file = writeZip(tempDir(t), 'Many.xd', [{ name: 'a.agc', data }, { name: 'raw', data: `${S}/raw.png`, method: 0 }]);
  for (const strict of [false, true]) {
    let failures = 0;
    const found = await context.extractLinkedAssets(file, { strict, onOrdinaryScanFailure: () => { failures += 1; } });
    assert.deepEqual(Array.from(found), [`${S}/raw.png`, `${S}/repeated.png`, `${S}/last.svg`]);
    assert.equal(failures, 0);
  }
});

test('B4: strict Add Files refuses an XD with an unsafe archive layout and never reads resources', async t => {
  const dir = tempDir(t);
  const worker = { paths: [`${S}/raw.png`], sourceDigest: 'synthetic' };
  const { context, calls } = loadMain({ extra: { runAddFilesRegexWorker: async () => worker } });
  const addFiles = async file => {
    const addFilesAttempt = {};
    const validated = await context.assertDependableAssetBaselineSource(file, { addFilesAttempt });
    assert.equal(validated.kind, 'regex-worker-result');
    return Array.from(await context.extractLinkedAssets(file, { strict: true, addFilesAttempt, validatedRegexResult: validated.result }));
  };
  const entry = { name: 'manifest', data: `"${S}/a.png"` };
  // The bitmap does not match its own checksum, so reading it would fail.
  const bitmap = { name: 'resources/bitmap', data: media(1), cd: { crc: 1 }, local: { crc: 1 } };
  const valid = writeZip(dir, 'Valid.xd', [entry, bitmap]);
  assert.deepEqual(await addFiles(valid), [`${S}/raw.png`, `${S}/a.png`]);

  const renamed = fs.readFileSync(valid);
  renamed.write('X', 30);
  const refused = {
    'zip_strict_local_name_mismatch': renamed,
    'zip_strict_duplicate_name': buildZip([entry, { ...entry, name: 'MANIFEST' }]),
    'zip_strict_overlapping_entries': buildZip([
      { name: 'a', data: buildZip([entry]).subarray(0, -22), method: 0 }, { ...entry, cd: { offset: 31 } }]),
  };
  for (const [code, bytes] of Object.entries(refused)) {
    const file = path.join(dir, `${code}.xd`);
    fs.writeFileSync(file, bytes);
    await assert.rejects(addFiles(file), error => isZipStrictValidationError(error) && error.message === code, code);
    // An ordinary scan keeps its lenient open.
    assert.ok((await context.extractLinkedAssets(file, { validatedRegexResult: worker })).includes(`${S}/a.png`), code);
  }
  const plain = path.join(dir, 'Plain.xd');
  fs.writeFileSync(plain, 'not a zip');
  assert.deepEqual(await addFiles(plain), worker.paths);
  assert.deepEqual(calls, []);
});

test('B5: the baseline deadline covers header validation and the final payload', async t => {
  // Each entry is larger than one grouped header read, so each needs its own.
  const spaced = buildZip(Array.from({ length: 40 }, (_, i) => ({ name: `${i}.bin`, data: Buffer.alloc(300 * 1024), method: 0 })));
  const reads = [];
  spaced.copy = function countedCopy(...args) { reads.push(args[2]); return Buffer.prototype.copy.apply(this, args); };
  const open = assertActive => openZipArchiveAsync('x', { sourceBuffer: spaced, strictOpc: true, assertActive });
  await (await open()).close();
  const fullReads = reads.splice(0).length;
  const expired = new Error('expired');
  let checks = 0;
  await assert.rejects(open(() => { checks += 1; if (checks > 5) throw expired; }), error => error === expired);
  assert.ok(reads.length < fullReads / 4, `${reads.length} of ${fullReads} reads after expiry`);

  const file = writeZip(tempDir(t), 'Doc.sketch', [{ name: 'a.json', data: '{}' }]);
  const verify = expireAt => {
    let calls = 0;
    const { context } = loadMain({ extra: { Date: { now: () => (++calls >= expireAt ? 10001 : 0) } } });
    return context.assertDependableAssetBaselineSource(file).then(() => calls, error => error.message);
  };
  const clockReads = await verify(Infinity);
  assert.ok(clockReads > 4);
  // Expiry seen at any check, the one after the last payload included, refuses.
  for (let expireAt = 2; expireAt <= clockReads; expireAt += 1) {
    assert.equal(await verify(expireAt), 'asset_baseline_zip_check_timeout', `check ${expireAt} of ${clockReads}`);
  }
  // The strict XD open has the same limit.
  const xd = writeZip(tempDir(t), 'Doc.xd', [{ name: 'manifest', data: '{}' }]);
  let now = 0;
  const { context } = loadMain({ extra: { Date: { now: () => { const value = now; now += 10001; return value; } } } });
  await assert.rejects(context.extractLinkedAssets(xd, { strict: true }), /asset_baseline_zip_check_timeout/);
});

test('B5: strict validation of many small entries groups its header reads and still checks each entry', async () => {
  const items = Array.from({ length: 50000 }, (_, i) => ({ name: `pages/${i}.json`, data: '{}', method: 0 }));
  const bytes = buildZip(items);
  let reads = 0;
  bytes.copy = function countedCopy(...args) { reads += 1; return Buffer.prototype.copy.apply(this, args); };
  const archive = await openZipArchiveAsync('x', { sourceBuffer: bytes, strictOpc: true });
  assert.equal(archive.entries.length, items.length);
  assert.ok(archive.entries.every(entry => Number.isSafeInteger(entry.dataOffset)));
  assert.ok(reads < 100, `${reads} reads for ${items.length} entries`);
  const late = archive.entries[49000];
  bytes[late.localHeaderOffset + 30] ^= 1;
  await assert.rejects(openZipArchiveAsync('x', { sourceBuffer: bytes, strictOpc: true }),
    error => isZipStrictValidationError(error) && error.message === 'zip_strict_local_name_mismatch');
});
