'use strict';

// PR 4A: non-blocking ZIP reader (openZipArchiveAsync, readEntryAsync,
// streamEntryToHashAndWriter, strictOpc, raw-name and Info-ZIP 0x7075 lookups,
// ZIP64 / disk-start hardening) and the per-folder package writer.

const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const test = require('node:test');
const zlib = require('node:zlib');

const {
  computeCrc32,
  updateCrc32,
  openZipArchive,
  openZipArchiveAsync,
  readEntryAsync,
  streamEntryToHashAndWriter,
  isZipStrictValidationError,
} = require('../parsers/zip-reader');
const { isParserAdmissionError } = require('../parsers/admission-budgets');
const {
  createPackageDirectoryWriter,
  writeFileIntoPackage,
  copyFileIntoPackage,
  resolveUniquePackagePath,
} = require('../parsers/package-safety');

function tempDir(t, prefix = 'crate-pr4a-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function zip64Extra(values) {
  const body = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => body.writeBigUInt64LE(BigInt(value), index * 8));
  const header = Buffer.alloc(4);
  header.writeUInt16LE(0x0001, 0);
  header.writeUInt16LE(body.length, 2);
  return Buffer.concat([header, body]);
}

function unicodePathExtra(nameBytes, unicodeName, { crc = computeCrc32(nameBytes) } = {}) {
  const utf8 = Buffer.from(unicodeName, 'utf8');
  const body = Buffer.alloc(5 + utf8.length);
  body.writeUInt8(1, 0);
  body.writeUInt32LE(crc >>> 0, 1);
  utf8.copy(body, 5);
  const header = Buffer.alloc(4);
  header.writeUInt16LE(0x7075, 0);
  header.writeUInt16LE(body.length, 2);
  return Buffer.concat([header, body]);
}

// Flexible synthetic ZIP builder. Each entry may override Central Directory
// fields (cd), Local File Header fields (local), extra fields and offsets.
function buildZip(entries, { trailing = null } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const offsets = [];
  for (const item of entries) {
    const nameBytes = Buffer.isBuffer(item.name) ? item.name : Buffer.from(item.name, 'utf8');
    const data = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || '', 'utf8');
    const method = item.method === 8 ? 8 : 0;
    const compressed = method === 8 ? zlib.deflateRawSync(data) : data;
    const crc = item.crc ?? computeCrc32(data);
    const flags = item.flags ?? 0;
    const local = item.local || {};
    const localName = Buffer.isBuffer(local.name) ? local.name : nameBytes;
    const localHeaderOffset = item.reuseOffsetOf !== undefined ? offsets[item.reuseOffsetOf] : offset;
    offsets.push(localHeaderOffset);

    if (item.reuseOffsetOf === undefined) {
      const header = Buffer.alloc(30 + localName.length);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(local.flags ?? flags, 6);
      header.writeUInt16LE(local.method ?? method, 8);
      header.writeUInt32LE(local.crc ?? crc, 14);
      header.writeUInt32LE(local.compressedSize ?? compressed.length, 18);
      header.writeUInt32LE(local.size ?? data.length, 22);
      header.writeUInt16LE(localName.length, 26);
      localName.copy(header, 30);
      localParts.push(header, compressed);
      offset += header.length + compressed.length;
    }

    const cd = item.cd || {};
    const extra = item.extra || Buffer.alloc(0);
    const central = Buffer.alloc(46 + nameBytes.length + extra.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(cd.compressedSize ?? compressed.length, 20);
    central.writeUInt32LE(cd.size ?? data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt16LE(cd.diskNumberStart ?? 0, 34);
    central.writeUInt32LE(cd.localHeaderOffset ?? localHeaderOffset, 42);
    nameBytes.copy(central, 46);
    extra.copy(central, 46 + nameBytes.length);
    centralParts.push(central);
  }
  const cdBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const parts = [...localParts, cdBuffer, eocd];
  if (trailing) parts.push(trailing);
  return Buffer.concat(parts);
}

function writeZip(dir, name, entries, options) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, buildZip(entries, options));
  return file;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function pseudoRandomBytes(length, seed) {
  const out = Buffer.alloc(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i += 1) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

test('updateCrc32 is incremental and equals computeCrc32 of the whole buffer', () => {
  const data = pseudoRandomBytes(70000, 7);
  let crc = 0;
  for (let i = 0; i < data.length; i += 4097) crc = updateCrc32(crc, data.subarray(i, i + 4097));
  assert.equal(crc, computeCrc32(data));
  assert.equal(crc, zlib.crc32(data) >>> 0);
});

test('openZipArchiveAsync lists and reads the same entries as openZipArchive (stored, deflated, mid-project additions)', async t => {
  const dir = tempDir(t);
  const media = pseudoRandomBytes(300000, 3);
  const entries = [
    { name: 'designmap.xml', data: '<Document/>', method: 8 },
    { name: 'Spreads/Spread_u1.xml', data: '<Link LinkResourceURI="file:/Users/me/a.png"/>', method: 8 },
    { name: 'ppt/media/image1.png', data: media, method: 0 },
  ];
  const before = writeZip(dir, 'before.idml', entries);
  // Mid-project: an updated entry and a newly added entry.
  const after = writeZip(dir, 'after.idml', [
    ...entries.slice(0, 1),
    { name: 'Spreads/Spread_u1.xml', data: '<Link LinkResourceURI="file:/Users/me/b.png"/>', method: 8 },
    entries[2],
    { name: 'Spreads/Spread_u2.xml', data: '<Link LinkResourceURI="file:/Users/me/c.png"/>', method: 8 },
  ]);

  for (const file of [before, after]) {
    const sync = openZipArchive(file);
    const async = await openZipArchiveAsync(file);
    t.after(() => { sync.close(); return async.close(); });
    assert.deepEqual(async.entries.map(e => e.path), sync.entries.map(e => e.path));
    for (const entry of sync.entries) {
      const expected = sync.readEntry(entry);
      const actual = await async.readEntryAsync(entry.path);
      assert.equal(Buffer.compare(actual, expected), 0, entry.path);
      assert.equal(Buffer.compare(await readEntryAsync(async, entry.path), expected), 0);
    }
  }
  const updated = await openZipArchiveAsync(after);
  t.after(() => updated.close());
  assert.match((await updated.readEntryAsync('Spreads/Spread_u1.xml')).toString(), /b\.png/);
  assert.match((await updated.readEntryAsync('Spreads/Spread_u2.xml')).toString(), /c\.png/);
});

test('openZipArchiveAsync keeps the null contract for non-ZIP and trailing-byte files and refuses symlinks', async t => {
  const dir = tempDir(t);
  const plain = path.join(dir, 'plain.xd');
  fs.writeFileSync(plain, 'synthetic source bytes');
  assert.equal(await openZipArchiveAsync(plain), null);
  const trailing = writeZip(dir, 'trailing.key', [{ name: 'Data/a.jpg', data: 'x'.repeat(600) }], { trailing: Buffer.from([0]) });
  assert.equal(openZipArchive(trailing), null);
  assert.equal(await openZipArchiveAsync(trailing), null);
  const link = path.join(dir, 'link.pptx');
  fs.symlinkSync(writeZip(dir, 'real.pptx', [{ name: 'a.xml', data: '<a/>' }]), link);
  await assert.rejects(openZipArchiveAsync(link, { message: 'No symlink.' }), err => isParserAdmissionError(err));
});

test('streamEntryToHashAndWriter computes CRC-32 and SHA-256 in one pass and streams every byte', async t => {
  const dir = tempDir(t);
  const big = pseudoRandomBytes(1024 * 1024 + 123, 11);
  const text = Buffer.from('{"link":"/Users/me/Pictures/Big [1]*?.png"}'.repeat(5000));
  const file = writeZip(dir, 'stream.sketch', [
    { name: 'images/big.bin', data: big, method: 0 },
    { name: 'pages/page.json', data: text, method: 8 },
  ]);
  const archive = await openZipArchiveAsync(file);
  t.after(() => archive.close());

  const chunks = [];
  const stored = await archive.streamEntryToHashAndWriter('images/big.bin', { chunkBytes: 65536, writer: chunk => { chunks.push(Buffer.from(chunk)); } });
  assert.equal(stored.size, big.length);
  assert.equal(stored.sha256, sha256(big));
  assert.equal(stored.contentFingerprint, `${big.length}:${sha256(big)}`);
  assert.equal(stored.crc32, computeCrc32(big));
  assert.ok(chunks.length > 1, 'stored data arrives in bounded chunks');
  assert.equal(Buffer.compare(Buffer.concat(chunks), big), 0);

  const received = [];
  const sink = new Writable({
    highWaterMark: 1024,
    write(chunk, _encoding, callback) { received.push(Buffer.from(chunk)); setImmediate(callback); },
  });
  const deflated = await streamEntryToHashAndWriter(archive, 'pages/page.json', { chunkBytes: 4096, writer: sink });
  assert.equal(deflated.sha256, sha256(text));
  assert.equal(Buffer.compare(Buffer.concat(received), text), 0);

  const hashOnly = await archive.streamEntryToHashAndWriter('pages/page.json');
  assert.equal(hashOnly.contentFingerprint, `${text.length}:${sha256(text)}`);
});

// A failing writer must settle the call. Racing a timer turns a hang into an
// ordinary failure that names itself.
async function settlesWithin(promise, label, ms = 5000) {
  let timer = null;
  const hang = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`hung: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, hang]);
  } finally {
    clearTimeout(timer);
  }
}

async function openWriterFixture(t) {
  const dir = tempDir(t, 'crate-pr4a-sink-');
  const big = pseudoRandomBytes(200000, 21);
  const small = Buffer.from('small entry below highWaterMark');
  const archive = await openZipArchiveAsync(writeZip(dir, 'sink.sketch', [
    { name: 'big-stored', data: big, method: 0 },
    { name: 'big-deflated', data: big, method: 8 },
    { name: 'small-stored', data: small, method: 0 },
    { name: 'small-deflated', data: small, method: 8 },
  ]));
  t.after(() => archive.close());
  return { dir, archive, big, small };
}

function writerListenerCounts(writer) {
  return ['error', 'close', 'drain'].map(name => writer.listenerCount(name));
}

function recordWriteResults(writer) {
  const returned = [];
  const originalWrite = writer.write;
  writer.write = function recordedWrite(...args) {
    const result = originalWrite.apply(this, args);
    returned.push(result);
    return result;
  };
  return returned;
}

// None of the writers below has an 'error' listener of its own, so an error
// that escaped the call would also fail the test as an uncaught exception.
for (const method of ['stored', 'deflated']) {
  test(`streamEntryToHashAndWriter rejects when a backpressured single-chunk Writable errors (${method})`, async t => {
    const { archive, big } = await openWriterFixture(t);
    const failure = Object.assign(new Error('synthetic ENOSPC'), { code: 'ENOSPC' });
    let writes = 0;
    const writer = new Writable({
      highWaterMark: 1024,
      write(_chunk, _encoding, callback) { writes += 1; setImmediate(callback, failure); },
    });
    await assert.rejects(
      settlesWithin(archive.streamEntryToHashAndWriter(`big-${method}`, { writer, chunkBytes: big.length * 2 }), 'single chunk'),
      error => error === failure
    );
    assert.equal(writes, 1);
  });

  test(`streamEntryToHashAndWriter rejects promptly when a multi-chunk Writable fails mid-stream (${method})`, async t => {
    const { archive, big } = await openWriterFixture(t);
    const failure = Object.assign(new Error('synthetic EIO'), { code: 'EIO' });
    for (const autoDestroy of [true, false]) {
      let writes = 0;
      const writer = new Writable({
        highWaterMark: 1024,
        autoDestroy,
        write(_chunk, _encoding, callback) { writes += 1; setImmediate(callback, writes === 2 ? failure : null); },
      });
      await assert.rejects(
        settlesWithin(archive.streamEntryToHashAndWriter(`big-${method}`, { writer, chunkBytes: 4096 }), `error, autoDestroy ${autoDestroy}`),
        error => error === failure
      );
      assert.equal(writes, 2, 'nothing is written after the failure');
    }

    // Destroyed from outside while a write is in flight that never completes.
    const destroyed = new Writable({
      highWaterMark: 1024,
      write() { setImmediate(() => destroyed.destroy(failure)); },
    });
    await assert.rejects(
      settlesWithin(archive.streamEntryToHashAndWriter(`big-${method}`, { writer: destroyed, chunkBytes: 4096 }), 'destroy(error)'),
      error => error === failure
    );

    // The archive stays usable after every failed writer.
    assert.equal((await archive.streamEntryToHashAndWriter(`big-${method}`)).sha256, sha256(big));
  });

  test(`streamEntryToHashAndWriter rejects when a Writable closes before the entry finishes (${method})`, async t => {
    const { archive } = await openWriterFixture(t);
    const isClosed = error => Boolean(error) && error.code === 'CRATE_ZIP_WRITER_CLOSED';
    const stream = (writer, label, entry = `big-${method}`) => settlesWithin(
      archive.streamEntryToHashAndWriter(entry, { writer, chunkBytes: 4096 }), label
    );
    const never = () => { throw new Error('unexpected write'); };

    const destroyedBefore = new Writable({ write: never });
    destroyedBefore.destroy();
    await assert.rejects(stream(destroyedBefore, 'destroyed before'), isClosed);

    const failure = new Error('failed earlier');
    const erroredBefore = new Writable({ write: never });
    erroredBefore.destroy(failure);
    await assert.rejects(stream(erroredBefore, 'errored before'), error => error === failure);

    const endedBefore = new Writable({ write: never });
    endedBefore.end();
    await assert.rejects(stream(endedBefore, 'ended before'), isClosed);

    const destroyedMid = new Writable({
      highWaterMark: 1024,
      write() { setImmediate(() => destroyedMid.destroy()); },
    });
    await assert.rejects(stream(destroyedMid, 'destroyed mid-stream'), isClosed);

    // Below highWaterMark: write() returns true, then the sink goes away.
    const destroyedSmall = new Writable({ write() { setImmediate(() => destroyedSmall.destroy()); } });
    await assert.rejects(stream(destroyedSmall, 'destroyed on a small entry', `small-${method}`), isClosed);
  });

  test(`streamEntryToHashAndWriter rejects when a small entry's write fails after write() returned true (${method})`, async t => {
    const { dir, archive } = await openWriterFixture(t);
    const failure = Object.assign(new Error('synthetic late EIO'), { code: 'EIO' });
    const writer = new Writable({ write(_chunk, _encoding, callback) { setTimeout(callback, 10, failure); } });
    const returned = recordWriteResults(writer);
    await assert.rejects(
      settlesWithin(archive.streamEntryToHashAndWriter(`small-${method}`, { writer }), 'small entry'),
      error => error === failure
    );
    assert.deepEqual(returned, [true], 'the write was accepted without backpressure');

    // A real file stream whose descriptor cannot be written.
    const readOnlyPath = path.join(dir, 'read-only.bin');
    fs.writeFileSync(readOnlyPath, '');
    const fileWriter = fs.createWriteStream(null, { fd: fs.openSync(readOnlyPath, 'r') });
    await assert.rejects(
      settlesWithin(archive.streamEntryToHashAndWriter(`small-${method}`, { writer: fileWriter }), 'file stream'),
      error => Boolean(error) && error.code === 'EBADF'
    );
  });

  test(`streamEntryToHashAndWriter delivers every byte to a healthy backpressured Writable (${method})`, async t => {
    const { archive, big, small } = await openWriterFixture(t);
    const received = [];
    const writer = new Writable({
      highWaterMark: 1024,
      write(chunk, _encoding, callback) { received.push(Buffer.from(chunk)); setImmediate(callback); },
    });
    const returned = recordWriteResults(writer);
    const before = writerListenerCounts(writer);
    const first = await settlesWithin(archive.streamEntryToHashAndWriter(`big-${method}`, { writer, chunkBytes: 4096 }), 'healthy');
    assert.equal(first.contentFingerprint, `${big.length}:${sha256(big)}`);
    assert.equal(Buffer.compare(Buffer.concat(received), big), 0, 'every byte reached the sink before the call resolved');
    assert.ok(returned.length > 1 && returned.includes(false), 'the writer was backpressured across several chunks');
    assert.deepEqual(writerListenerCounts(writer), before, 'no listener is left behind');

    // The caller still owns the writer: it is open and takes another entry.
    assert.equal(writer.writableEnded, false);
    const second = await settlesWithin(archive.streamEntryToHashAndWriter(`small-${method}`, { writer }), 'second entry');
    assert.equal(second.sha256, sha256(small));
    assert.equal(Buffer.compare(Buffer.concat(received), Buffer.concat([big, small])), 0);
  });
}

test('streamEntryToHashAndWriter keeps callback, plain-object and custom emitter writers working', async t => {
  const { archive, big } = await openWriterFixture(t);
  const failure = new Error('synthetic writer refusal');
  const collect = async makeWriter => {
    const received = [];
    const result = await settlesWithin(
      archive.streamEntryToHashAndWriter('big-deflated', { writer: makeWriter(received), chunkBytes: 4096 }), 'custom writer'
    );
    assert.equal(result.sha256, sha256(big));
    assert.equal(Buffer.compare(Buffer.concat(received), big), 0);
  };
  await collect(received => async chunk => { received.push(Buffer.from(chunk)); });
  await collect(received => ({ write(chunk) { received.push(Buffer.from(chunk)); } }));
  await collect(received => Object.assign(new EventEmitter(), {
    write(chunk) {
      received.push(Buffer.from(chunk));
      setImmediate(() => this.emit('drain'));
      return false;
    },
  }));

  const failing = [
    async () => { throw failure; },
    { write: async () => { throw failure; } },
    Object.assign(new EventEmitter(), { write() { setImmediate(() => this.emit('error', failure)); return false; } }),
  ];
  for (const writer of failing) {
    await assert.rejects(
      settlesWithin(archive.streamEntryToHashAndWriter('big-deflated', { writer, chunkBytes: 4096 }), 'failing custom writer'),
      error => error === failure
    );
  }
});

test('streamed and buffered async reads fail closed on corrupt, truncated, oversized and unsupported entries', async t => {
  const dir = tempDir(t);
  const data = pseudoRandomBytes(20000, 5);
  const badCrc = writeZip(dir, 'bad-crc.pptx', [{ name: 'ppt/media/a.png', data, method: 8, crc: (computeCrc32(data) ^ 1) >>> 0 }]);
  const archive = await openZipArchiveAsync(badCrc);
  t.after(() => archive.close());
  await assert.rejects(archive.readEntryAsync('ppt/media/a.png'), /zip_corrupt_entry/);
  await assert.rejects(archive.streamEntryToHashAndWriter('ppt/media/a.png'), /zip_corrupt_entry/);

  // Compressed bytes cut short: the Central Directory claims the full size.
  const full = buildZip([{ name: 'a.json', data: Buffer.alloc(50000, 0x61), method: 8 }]);
  const truncatedPath = path.join(dir, 'truncated.sketch');
  const deflatedLength = zlib.deflateRawSync(Buffer.alloc(50000, 0x61)).length;
  const corrupted = Buffer.from(full);
  corrupted.fill(0xff, 30 + 'a.json'.length, 30 + 'a.json'.length + deflatedLength);
  fs.writeFileSync(truncatedPath, corrupted);
  const truncated = await openZipArchiveAsync(truncatedPath);
  t.after(() => truncated.close());
  await assert.rejects(truncated.streamEntryToHashAndWriter('a.json'), /zip_corrupt_entry/);
  await assert.rejects(truncated.readEntryAsync('a.json'));

  // Declared small but inflates large (bomb): stopped at the declared size.
  const bomb = Buffer.alloc(4 * 1024 * 1024, 0);
  const bombPath = writeZip(dir, 'bomb.key', [{ name: 'Data/bomb.jpg', data: bomb, method: 8, cd: { size: 1000 } }]);
  const bombArchive = await openZipArchiveAsync(bombPath);
  t.after(() => bombArchive.close());
  await assert.rejects(bombArchive.streamEntryToHashAndWriter('Data/bomb.jpg'), /zip_corrupt_entry/);
  await assert.rejects(bombArchive.streamEntryToHashAndWriter('Data/bomb.jpg', { maxOutputBytes: 500 }), err => isParserAdmissionError(err));
  await assert.rejects(bombArchive.readEntryAsync('Data/bomb.jpg', { maxOutputBytes: 500 }), err => isParserAdmissionError(err));

  const encrypted = writeZip(dir, 'enc.pptx', [{ name: 'x.png', data: 'abc', flags: 1 }]);
  const encArchive = await openZipArchiveAsync(encrypted);
  t.after(() => encArchive.close());
  await assert.rejects(encArchive.streamEntryToHashAndWriter('x.png'), err => err && err.code === 'CRATE_ZIP_UNSUPPORTED_ENTRY');

  await encArchive.close();
  await assert.rejects(encArchive.readEntryAsync('x.png'), /zip_archive_closed/);
});

test('raw name bytes disambiguate lossy non-UTF-8 collisions while string lookups stay ambiguous', async t => {
  const dir = tempDir(t);
  const nameA = Buffer.concat([Buffer.from('Data/photo-'), Buffer.from([0x80]), Buffer.from('.jpg')]);
  const nameB = Buffer.concat([Buffer.from('Data/photo-'), Buffer.from([0x81]), Buffer.from('.jpg')]);
  const file = writeZip(dir, 'legacy.key', [
    { name: nameA, data: 'A'.repeat(600) },
    { name: nameB, data: 'B'.repeat(600) },
  ]);
  for (const archive of [openZipArchive(file), await openZipArchiveAsync(file)]) {
    t.after(() => archive.close());
    assert.equal(archive.hasAmbiguousPath('Data/photo-\uFFFD.jpg'), true, 'string lookup still fails closed');
    assert.equal(archive.hasAmbiguousNameBytes(nameA), false);
    assert.equal(archive.findEntriesByNameBytes(nameA).length, 1);
    assert.equal(archive.findEntryByNameBytes(nameB).nameBytes.equals(nameB), true);
  }
  const archive = await openZipArchiveAsync(file);
  t.after(() => archive.close());
  assert.equal((await archive.readEntryAsync(archive.findEntryByNameBytes(nameA))).toString(), 'A'.repeat(600));
  assert.equal((await archive.readEntryAsync(archive.findEntryByNameBytes(nameB))).toString(), 'B'.repeat(600));
});

test('Info-ZIP Unicode Path Extra Field (0x7075) names legacy entries only when its CRC binds the raw name', async t => {
  const dir = tempDir(t);
  const cp437 = Buffer.concat([Buffer.from('Data/caf'), Buffer.from([0x82]), Buffer.from('-1001.jpg')]);
  const other = Buffer.concat([Buffer.from('Data/na'), Buffer.from([0xa4]), Buffer.from('ve-1002.jpg')]);
  const file = writeZip(dir, 'unicode.key', [
    { name: cp437, data: 'C'.repeat(600), extra: unicodePathExtra(cp437, 'Data/caf\u00e9-1001.jpg') },
    { name: other, data: 'N'.repeat(600), extra: unicodePathExtra(other, 'Data/na\u00efve-1002.jpg', { crc: 1234 }) },
  ]);
  const archive = await openZipArchiveAsync(file);
  t.after(() => archive.close());
  assert.deepEqual(archive.entries.map(e => e.path), ['Data/caf\u00e9-1001.jpg', other.toString('utf8')]);
  assert.equal(archive.entries[0].unicodePath, 'Data/caf\u00e9-1001.jpg');
  assert.equal(archive.entries[1].unicodePath, null, 'a CRC mismatch is ignored');
  assert.equal((await archive.readEntryAsync('Data/caf\u00e9-1001.jpg')).toString(), 'C'.repeat(600));

  const sync = openZipArchive(file);
  t.after(() => sync.close());
  assert.equal(sync.entries[0].path, cp437.toString('utf8'), 'the sync reader keeps its existing naming by default');
  const syncOptIn = openZipArchive(file, { unicodePathExtra: true });
  t.after(() => syncOptIn.close());
  assert.equal(syncOptIn.entries[0].path, 'Data/caf\u00e9-1001.jpg');
});

test('glob metacharacters and Sketch-style entry names are read exactly, with no sibling confusion', async t => {
  const dir = tempDir(t);
  const file = writeZip(dir, 'glob.sketch', [
    { name: 'pages/[foo]*?.json', data: '{"p":"/Users/me/Desktop/[foo]*?.png"}', method: 8 },
    { name: 'pages/foo.json', data: '{"p":"/Users/me/Desktop/sibling.png"}', method: 8 },
    { name: 'document.json', data: '{"images":["/Users/me/Desktop/doc.png"]}', method: 8 },
  ]);
  const archive = await openZipArchiveAsync(file);
  t.after(() => archive.close());
  assert.equal((await archive.readEntryAsync('pages/[foo]*?.json')).toString(), '{"p":"/Users/me/Desktop/[foo]*?.png"}');
  assert.equal(archive.entries.filter(e => e.path.endsWith('.json')).length, 3, 'every JSON entry is listed without parsing a text listing');
});

test('strictOpc rejects traversal, absolute, backslash, duplicate, mismatched and overlapping entries', async t => {
  const dir = tempDir(t);
  const ok = writeZip(dir, 'ok.pptx', [
    { name: '[Content_Types].xml', data: '<Types/>' },
    { name: 'ppt/slides/slide1.xml', data: '<p:sld/>', method: 8 },
    { name: 'ppt/media/', data: '' },
  ]);
  const okArchive = await openZipArchiveAsync(ok, { strictOpc: true });
  t.after(() => okArchive.close());
  assert.equal(okArchive.entries.length, 3);
  assert.ok(Number.isSafeInteger(okArchive.entries[1].dataOffset));

  const cases = {
    traversal: [{ name: 'ppt/../../evil.xml', data: 'x' }],
    dotSegment: [{ name: 'ppt/./a.xml', data: 'x' }],
    absolute: [{ name: '/etc/passwd', data: 'x' }],
    drive: [{ name: 'C:/evil.xml', data: 'x' }],
    backslash: [{ name: 'ppt\\slides\\a.xml', data: 'x' }],
    emptySegment: [{ name: 'ppt//a.xml', data: 'x' }],
    nonUtf8: [{ name: Buffer.from([0x61, 0x80, 0x2e, 0x78]), data: 'x' }],
    duplicate: [{ name: 'ppt/A.xml', data: 'x' }, { name: 'ppt/a.xml', data: 'y' }],
    localName: [{ name: 'ppt/a.xml', data: 'x', local: { name: Buffer.from('ppt/b.xml') } }],
    localCrc: [{ name: 'ppt/a.xml', data: 'x', local: { crc: 1 } }],
    localMethod: [{ name: 'ppt/a.xml', data: 'x', local: { method: 8 } }],
    sharedHeader: [{ name: 'ppt/a.xml', data: 'xxxxxxxx' }, { name: 'ppt/b.xml', data: 'xxxxxxxx', reuseOffsetOf: 0 }],
    // Data-descriptor entry whose Central Directory size runs into the next header.
    overlap: [{ name: 'ppt/a.xml', data: 'xxxxxxxx', flags: 8, cd: { compressedSize: 28 } }, { name: 'ppt/b.xml', data: 'yyyyyyyy' }],
  };
  const expectedCodes = { overlap: 'zip_strict_overlapping_entries', traversal: 'zip_strict_name_traversal', localName: 'zip_strict_local_name_mismatch' };
  for (const [label, entries] of Object.entries(cases)) {
    const file = writeZip(dir, `${label}.pptx`, entries);
    await assert.rejects(openZipArchiveAsync(file, { strictOpc: true }), err => isZipStrictValidationError(err)
      && (!expectedCodes[label] || err.message === expectedCodes[label]), label);
    const lenient = await openZipArchiveAsync(file);
    assert.ok(lenient, `${label} still opens without strictOpc`);
    await lenient.close();
  }
});

test('ZIP64 extra field and disk-start hardening', async t => {
  const dir = tempDir(t);
  const data = Buffer.from('zip64 payload bytes');
  // Only the offset is marked 0xFFFFFFFF, but the writer emitted the full
  // 24-byte block positionally (uncompressed, compressed, offset).
  const positional = writeZip(dir, 'positional.idml', [{
    name: 'a.xml', data,
    cd: { localHeaderOffset: 0xffffffff },
    extra: zip64Extra([data.length, data.length, 0]),
  }]);
  for (const archive of [openZipArchive(positional), await openZipArchiveAsync(positional)]) {
    t.after(() => archive.close());
    assert.equal(archive.entries[0].localHeaderOffset, 0);
  }
  const positionalArchive = await openZipArchiveAsync(positional);
  t.after(() => positionalArchive.close());
  assert.equal((await positionalArchive.readEntryAsync('a.xml')).toString(), data.toString());

  // Spec order (only the needed value) still works.
  const specOrder = writeZip(dir, 'spec.idml', [{
    name: 'a.xml', data, cd: { localHeaderOffset: 0xffffffff }, extra: zip64Extra([0]),
  }]);
  const specArchive = await openZipArchiveAsync(specOrder);
  t.after(() => specArchive.close());
  assert.equal((await specArchive.readEntryAsync('a.xml')).toString(), data.toString());

  // A full block whose unmarked values disagree with the header is ambiguous.
  const inconsistent = writeZip(dir, 'inconsistent.idml', [{
    name: 'a.xml', data, cd: { localHeaderOffset: 0xffffffff }, extra: zip64Extra([999, 999, 0]),
  }]);
  assert.equal(openZipArchive(inconsistent), null);
  assert.equal(await openZipArchiveAsync(inconsistent), null);

  // Two ZIP64 blocks in one record are ambiguous.
  const twice = writeZip(dir, 'twice.idml', [{
    name: 'a.xml', data, cd: { localHeaderOffset: 0xffffffff }, extra: Buffer.concat([zip64Extra([0]), zip64Extra([0])]),
  }]);
  assert.equal(await openZipArchiveAsync(twice), null);

  // Entries that start on another disk are not resolved against this file.
  const otherDisk = writeZip(dir, 'disk.idml', [{ name: 'a.xml', data, cd: { diskNumberStart: 1 } }]);
  assert.equal(openZipArchive(otherDisk), null);
  assert.equal(await openZipArchiveAsync(otherDisk), null);
  const zip64Disk = writeZip(dir, 'disk64.idml', [{ name: 'a.xml', data, cd: { diskNumberStart: 0xffff }, extra: (() => {
    const block = Buffer.alloc(8);
    block.writeUInt16LE(0x0001, 0); block.writeUInt16LE(4, 2); block.writeUInt32LE(0, 4);
    return block;
  })() }]);
  const diskArchive = await openZipArchiveAsync(zip64Disk);
  t.after(() => diskArchive && diskArchive.close());
  assert.ok(diskArchive, 'a ZIP64 disk start of 0 is accepted');
});

function listNames(dir) {
  return fs.readdirSync(dir).sort();
}

test('createPackageDirectoryWriter allocates exactly the names the per-file helpers allocate', t => {
  const base = tempDir(t, 'crate-pr4a-writer-');
  const names = [
    'Deck — image1.png', 'Deck — image1.png', 'deck — IMAGE1.png', 'Deck — image1_1.png',
    'a/b.png', '../escape.png', '', '.hidden', 'x'.repeat(400) + '.jpeg', 'caf\u00e9.png', 'cafe\u0301.png',
    'CON', 'shot [1] final*?.png', 'shot [1] final*?.png',
  ];
  const legacyDir = path.join(base, 'legacy');
  const writerDir = path.join(base, 'writer');
  fs.mkdirSync(legacyDir); fs.mkdirSync(writerDir);
  for (const dir of [legacyDir, writerDir]) fs.writeFileSync(path.join(dir, 'Deck — image1.png'), 'pre-existing');

  const legacy = names.map(name => path.basename(writeFileIntoPackage(legacyDir, name, 'data')));
  const writer = createPackageDirectoryWriter(writerDir);
  const batched = names.map(name => path.basename(writer.writeFile(name, 'data')));
  assert.deepEqual(batched, legacy);
  assert.deepEqual(listNames(writerDir), listNames(legacyDir));

  const source = path.join(base, 'source.bin');
  fs.writeFileSync(source, 'copied');
  const legacyCopy = path.basename(copyFileIntoPackage(source, legacyDir, 'copy.bin'));
  const writerCopy = path.basename(writer.copyFile(source, 'copy.bin'));
  assert.equal(writerCopy, legacyCopy);
  assert.equal(fs.readFileSync(path.join(writerDir, writerCopy), 'utf8'), 'copied');

  const legacyResolved = path.basename(resolveUniquePackagePath(legacyDir, 'resolved.png', { fallbackName: 'file' }));
  const writerResolved = path.basename(writer.resolveUniquePath('resolved.png', { fallbackName: 'file' }));
  assert.equal(writerResolved, legacyResolved);
});

test('createPackageDirectoryWriter keeps symlink, escape and O_EXCL protections on every write', t => {
  const base = tempDir(t, 'crate-pr4a-writer-safety-');
  const outside = path.join(base, 'outside');
  const pkg = path.join(base, 'pkg');
  fs.mkdirSync(outside); fs.mkdirSync(pkg);

  const writer = createPackageDirectoryWriter(pkg);
  assert.equal(path.basename(writer.writeFile('a.png', 'one')), 'a.png');

  // A symlink planted at the next allocated name after the listing was cached
  // is neither followed nor overwritten; a fresh name is allocated instead.
  const victim = path.join(outside, 'victim.png');
  fs.writeFileSync(victim, 'victim');
  fs.symlinkSync(victim, path.join(pkg, 'b.png'));
  const written = writer.writeFile('b.png', 'two');
  assert.equal(path.basename(written), 'b_1.png');
  assert.equal(fs.readFileSync(victim, 'utf8'), 'victim');
  assert.equal(fs.lstatSync(path.join(pkg, 'b.png')).isSymbolicLink(), true);

  // A regular file created by another writer after the listing was cached.
  fs.writeFileSync(path.join(pkg, 'c.png'), 'other writer');
  assert.equal(path.basename(writer.writeFile('c.png', 'three')), 'c_1.png');
  assert.equal(fs.readFileSync(path.join(pkg, 'c.png'), 'utf8'), 'other writer');

  // Subdirectory swapped for a symlink after first use is refused.
  assert.equal(path.relative(pkg, writer.writeFile('sub/d.png', 'four', { preserveRelativePath: true })), path.join('sub', 'd.png'));
  fs.rmSync(path.join(pkg, 'sub'), { recursive: true });
  fs.symlinkSync(outside, path.join(pkg, 'sub'));
  assert.throws(() => writer.writeFile('sub/e.png', 'five', { preserveRelativePath: true }), /symlink|escapes/);
  assert.equal(fs.existsSync(path.join(outside, 'e.png')), false);

  // Package roots that are symlinks are refused up front, as before.
  const linkedRoot = path.join(base, 'linked-root');
  fs.symlinkSync(outside, linkedRoot);
  assert.throws(() => createPackageDirectoryWriter(linkedRoot), /symlink/);

  // Symlink copy sources are refused, as before.
  const linkSource = path.join(base, 'link-source');
  fs.symlinkSync(victim, linkSource);
  assert.throws(() => writer.copyFile(linkSource, 'f.png'), /Symlink source/);
});

// ---- Callers: parsers/index.js packageMasterFile and PowerPointParser.extractToDirectory.

function countOutputListings(t, outputDir) {
  const original = fs.readdirSync;
  const resolvedOutput = path.resolve(outputDir);
  const counter = { count: 0 };
  fs.readdirSync = function countedReaddirSync(target, ...args) {
    const resolved = path.resolve(String(target));
    if (resolved === resolvedOutput || resolved.startsWith(resolvedOutput + path.sep)) counter.count += 1;
    return original.call(fs, target, ...args);
  };
  t.after(() => { fs.readdirSync = original; });
  return { counter, restore: () => { fs.readdirSync = original; } };
}

function keynoteMediaEntries(count) {
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    // Many names collapse to one display name after Keynote's -NNNN suffix is stripped.
    const name = i % 3 === 0 ? `Data/shot-${1000 + i}.jpg` : `Data/photo ${i} [x]*?-${2000 + i}.jpg`;
    entries.push({ name, data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), pseudoRandomBytes(700, i + 1)]), method: i % 2 ? 8 : 0 });
  }
  return entries;
}

// Loads parsers/index.js and parsers/powerpoint.js afresh with
// createPackageDirectoryWriter replaced by an adapter that performs every write
// through the per-file helpers (the pre-PR 4A behaviour), for an A/B run.
function loadParsersWithLegacyPerFileWrites() {
  const packageSafety = require('../parsers/package-safety');
  const ids = ['../parsers/index.js', '../parsers/powerpoint.js'].map(id => require.resolve(id));
  const saved = ids.map(id => require.cache[id]);
  const realWriter = packageSafety.createPackageDirectoryWriter;
  packageSafety.createPackageDirectoryWriter = destFolder => ({
    resolveUniquePath: (rawName, options = {}) => resolveUniquePackagePath(destFolder, rawName, options),
    writeFile: (rawName, data, options = {}) => writeFileIntoPackage(destFolder, rawName, data, options),
    copyFile: (sourcePath, rawName, options = {}) => copyFileIntoPackage(sourcePath, destFolder, rawName, options),
  });
  try {
    for (const id of ids) delete require.cache[id];
    return require('../parsers/index.js');
  } finally {
    packageSafety.createPackageDirectoryWriter = realWriter;
    ids.forEach((id, i) => { if (saved[i]) require.cache[id] = saved[i]; else delete require.cache[id]; });
  }
}

test('packageMasterFile + PowerPointParser.extractToDirectory: same names and bytes as per-file writes, O(1) listings, symlinks not followed', async t => {
  const current = require('../parsers');
  const legacy = loadParsersWithLegacyPerFileWrites();
  assert.notEqual(legacy.packageMasterFile, current.packageMasterFile);
  const dir = tempDir(t, 'crate-pr4a-key-');
  const N = 240;
  const entries = keynoteMediaEntries(N);
  const deckPath = writeZip(dir, 'Deck.key', entries);
  const victim = path.join(dir, 'victim.jpg');
  fs.writeFileSync(victim, 'victim');

  const run = async (impl, label) => {
    const outputDir = path.join(dir, `out-${label}`);
    fs.mkdirSync(outputDir);
    // A symlink already sitting at the first media name must not be followed.
    fs.symlinkSync(victim, path.join(outputDir, 'Deck — shot.jpg'));
    const { counter, restore } = countOutputListings(t, outputDir);
    const result = await impl.packageMasterFile(deckPath, outputDir);
    restore();
    return { outputDir, result, listings: counter.count };
  };
  const before = await run(legacy, 'legacy');
  const after = await run(current, 'writer');

  assert.equal(after.result.assetsMissing.length, 0);
  assert.equal(after.result.assetsCopied, N);
  const rel = r => r.result.files.map(file => ({ original: path.relative(dir, file.original), copied: path.relative(r.outputDir, file.copied), source: file.source }));
  assert.deepEqual(rel(after), rel(before));
  assert.deepEqual(listNames(after.outputDir), listNames(before.outputDir));
  for (const file of after.result.files) {
    const twin = path.join(before.outputDir, path.relative(after.outputDir, file.copied));
    assert.equal(Buffer.compare(fs.readFileSync(file.copied), fs.readFileSync(twin)), 0, file.copied);
  }
  assert.ok(before.listings > N, `per-file writes list the folder once per file (${before.listings})`);
  assert.ok(after.listings <= 3, `writer listed the output folder ${after.listings} times for ${N + 1} files`);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'victim', 'the planted symlink target is untouched');
  assert.equal(fs.lstatSync(path.join(after.outputDir, 'Deck — shot.jpg')).isSymbolicLink(), true);
  for (const file of after.result.files.slice(1)) {
    const zipPath = file.original.slice(file.original.indexOf('!') + 1);
    const source = entries.find(entry => entry.name === zipPath).data;
    assert.equal(Buffer.compare(fs.readFileSync(file.copied), source), 0, zipPath);
  }
});

test('PowerPointParser.extractToDirectory adds mid-project media to an existing package without overwriting earlier files', async t => {
  const { PowerPointParser } = require('../parsers');
  const dir = tempDir(t, 'crate-pr4a-key-mid-');
  const first = keynoteMediaEntries(30);
  const outputDir = path.join(dir, 'out');
  const parser = new PowerPointParser();
  const deckV1 = writeZip(dir, 'Deck.key', first);
  const assetsV1 = await parser.extractAssets(deckV1);
  const extractedV1 = await parser.extractToDirectory(deckV1, outputDir, assetsV1);
  const before = new Map(extractedV1.map(item => [item.extractedPath, fs.readFileSync(item.extractedPath)]));

  // The deck gains new media mid-project; the second extraction allocates
  // fresh names next to the first run's files and never replaces them.
  const second = [...first, ...keynoteMediaEntries(45).slice(30).map((entry, i) => ({ ...entry, data: pseudoRandomBytes(900, 500 + i) }))];
  fs.writeFileSync(deckV1, buildZip(second));
  const assetsV2 = await parser.extractAssets(deckV1);
  const extractedV2 = await parser.extractToDirectory(deckV1, outputDir, assetsV2);
  assert.equal(extractedV2.length, second.length);
  for (const [file, bytes] of before) assert.equal(Buffer.compare(fs.readFileSync(file), bytes), 0, file);
  assert.equal(new Set([...extractedV1, ...extractedV2].map(item => item.extractedPath)).size, extractedV1.length + extractedV2.length);
});

test('packageMasterFile linked-asset loop: legacy names for colliding and relative assets, symlinked subfolders refused', async t => {
  const parsers = require('../parsers');
  const dir = tempDir(t, 'crate-pr4a-ai-');
  const masterDir = path.join(dir, 'project');
  fs.mkdirSync(path.join(masterDir, 'links', 'sub'), { recursive: true });
  const masterPath = path.join(masterDir, 'Poster.ai');
  fs.writeFileSync(masterPath, '%PDF-1.7\nsynthetic\n%%EOF\n');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(outside);

  const assets = [];
  for (let i = 0; i < 150; i += 1) {
    const folder = path.join(dir, 'sources', `d${i}`);
    fs.mkdirSync(folder, { recursive: true });
    const name = i % 2 ? 'logo.png' : `Logo ${i % 7}.PNG`;
    const file = path.join(folder, name);
    fs.writeFileSync(file, `asset ${i}`);
    assets.push({ path: file, exists: true, source: 'ai-linked' });
  }
  for (const rel of ['links/a.png', 'links/sub/b.png', 'links/sub/b2.png']) {
    const file = path.join(masterDir, rel);
    fs.writeFileSync(file, rel);
    assets.push({ path: file, exists: true, source: 'ai-linked' });
  }

  const originalExtract = parsers.AIParser.prototype.extractAssets;
  parsers.AIParser.prototype.extractAssets = async () => assets.map(asset => ({ ...asset }));
  t.after(() => { parsers.AIParser.prototype.extractAssets = originalExtract; });

  const outputDir = path.join(dir, 'out');
  const { counter, restore } = countOutputListings(t, outputDir);
  const result = await parsers.packageMasterFile(masterPath, outputDir);
  restore();
  assert.equal(result.assetsCopied, assets.length);
  assert.ok(counter.count <= 4, `listed ${counter.count} times for ${assets.length + 1} files in 3 folders`);

  const reference = path.join(dir, 'reference');
  const expected = [path.relative(reference, copyFileIntoPackage(masterPath, reference, 'Poster.ai', { fallbackName: 'Poster.ai' }))];
  for (const asset of assets) {
    const relativePath = path.relative(masterDir, asset.path);
    const preserve = !(relativePath.startsWith('..') || path.isAbsolute(relativePath));
    expected.push(path.relative(reference, copyFileIntoPackage(asset.path, reference, preserve ? relativePath : path.basename(asset.path), {
      preserveRelativePath: preserve,
      fallbackName: path.basename(asset.path) || 'asset',
    })));
  }
  assert.deepEqual(result.files.map(file => path.relative(outputDir, file.copied)), expected);

  // A package subfolder that is a symlink is refused for every asset routed
  // through it (reported missing, as before); nothing lands outside.
  const symlinkedOut = path.join(dir, 'out-symlinked');
  fs.mkdirSync(symlinkedOut);
  fs.symlinkSync(outside, path.join(symlinkedOut, 'links'));
  const refused = await parsers.packageMasterFile(masterPath, symlinkedOut);
  assert.deepEqual(refused.assetsMissing.map(item => path.relative(masterDir, item.path)).sort(),
    ['links/a.png', 'links/sub/b.png', 'links/sub/b2.png']);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(refused.assetsCopied, 150);
});

test('packageMasterFile PPTX linked branch: same names, rewritten links and bytes as per-file writes, O(1) listings', async t => {
  const current = require('../parsers');
  const legacy = loadParsersWithLegacyPerFileWrites();
  const dir = tempDir(t, 'crate-pr4a-pptx-');
  const NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image';
  const N = 60;
  const relationships = [];
  for (let i = 0; i < N; i += 1) {
    const rel = `links/d${i}/${i % 2 ? 'logo.png' : `Logo [${i % 5}].PNG`}`;
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), `linked ${i}`);
    relationships.push(`<Relationship Id="rId${i + 1}" Type="${TYPE}" Target="${rel.split('/').map(encodeURIComponent).join('/')}" TargetMode="External"/>`);
  }
  const deckPath = writeZip(dir, 'Linked Deck.pptx', [
    { name: 'ppt/slides/slide1.xml', data: '<slide>untouched</slide>', method: 8 },
    { name: 'ppt/slides/_rels/slide1.xml.rels', data: `<?xml version="1.0"?><Relationships xmlns="${NS}">${relationships.join('')}</Relationships>`, method: 8 },
  ]);

  const run = async (impl, label) => {
    const outputDir = path.join(dir, `out-${label}`);
    fs.mkdirSync(outputDir);
    const { counter, restore } = countOutputListings(t, outputDir);
    const result = await impl.packageMasterFile(deckPath, outputDir);
    restore();
    return { outputDir, result, listings: counter.count };
  };
  const before = await run(legacy, 'legacy');
  const after = await run(current, 'writer');
  assert.equal(after.result.assetsCopied, N);
  const rel = r => r.result.files.map(file => ({ original: path.relative(dir, file.original), copied: path.relative(r.outputDir, file.copied), source: file.source }));
  assert.deepEqual(rel(after), rel(before));
  assert.deepEqual(listNames(after.outputDir), listNames(before.outputDir));
  for (const name of listNames(after.outputDir)) {
    assert.equal(Buffer.compare(fs.readFileSync(path.join(after.outputDir, name)), fs.readFileSync(path.join(before.outputDir, name))), 0, name);
  }
  assert.ok(before.listings > N, `per-file writes list the folder once per file (${before.listings})`);
  assert.ok(after.listings <= 3, `writer listed the output folder ${after.listings} times for ${N + 1} files`);
});
