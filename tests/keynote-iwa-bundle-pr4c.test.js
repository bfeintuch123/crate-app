'use strict';

const test = require('node:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('./bounded-assert');
const keynote = require('../parsers/keynote-iwa');
const safety = require('../parsers/package-safety');

// --- Synthetic .iwa writer: protobuf fields, archives, Snappy, chunk framing ---

function varint(value) {
  const bytes = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) { bytes.push(rest); return Buffer.from(bytes); }
    bytes.push((rest % 128) + 128);
  }
}
const num = (field, value) => Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field, value) => {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
};
const ids = (field, values) => bytes(field, Buffer.concat(values.map(varint)));

function object(id, type, payload, dataReferences = []) {
  const info = Buffer.concat([num(1, id), bytes(2, Buffer.concat([
    num(1, type), ids(2, [1, 0, 5]), num(3, payload.length),
    ...(dataReferences.length ? [ids(6, dataReferences)] : []),
  ]))]);
  return Buffer.concat([varint(info.length), info, payload]);
}

// Literals plus a back-reference copy wherever the previous 8 bytes repeat.
function snappy(data) {
  const parts = [varint(data.length)];
  const literal = (from, to) => {
    for (let at = from; at < to; at += 60) {
      const end = Math.min(to, at + 60);
      parts.push(Buffer.from([(end - at - 1) << 2]), data.subarray(at, end));
    }
  };
  let start = 0;
  let at = 8;
  while (at < data.length) {
    let length = 0;
    while (length < 64 && at + length < data.length && data[at + length] === data[at + length - 8]) length += 1;
    if (length < 4) { at += 1; continue; }
    literal(start, at);
    parts.push(Buffer.from([((length - 1) << 2) | 2, 8, 0]));
    at += length;
    start = at;
  }
  literal(start, data.length);
  return Buffer.concat(parts);
}
const chunk = block => Buffer.concat([
  Buffer.from([0, block.length & 255, (block.length >> 8) & 255, block.length >> 16]), block,
]);
// Small chunks, so that objects cross chunk boundaries as they do in real files.
function iwa(...objects) {
  const data = Buffer.concat(objects);
  const chunks = [];
  for (let at = 0; at < data.length; at += 200) chunks.push(chunk(snappy(data.subarray(at, at + 200))));
  return Buffer.concat(chunks);
}

const dataInfo = (id, preferred, fileName) => bytes(4, Buffer.concat([
  num(1, id), bytes(2, Buffer.alloc(20, id)), bytes(3, preferred), ...(fileName ? [bytes(4, fileName)] : []),
]));
const component = (id, name, dataIds) => bytes(3, Buffer.concat([
  num(1, id), bytes(2, name), ...dataIds.map(dataId => bytes(7, num(1, dataId))),
]));

const METADATA = iwa(object(1, 11006, Buffer.concat([
  num(1, 99),
  component(2, 'Slide', [10]),
  dataInfo(10, 'photo.jpg', 'photo-10.jpg'),
  dataInfo(11, 'clip.mp4'),
  dataInfo(12, 'removed.png', 'removed-12.png'),
  dataInfo(13, 'Würfel.png'),
])));
const DOCUMENT = iwa(object(3, 1, bytes(3, 'AAAAAAAA'.repeat(40))));
const MOVIE_URL = 'https://video.example/watch?v=1';
const SLIDE = iwa(
  object(4, 3007, Buffer.concat([bytes(1, ''), bytes(14, num(1, 11)), bytes(17, MOVIE_URL)]), [11, 13]),
  object(5, 0, Buffer.alloc(0)),
);
const deck = (overrides = {}) => Object.entries({
  'Index/Document.iwa': DOCUMENT, 'Index/Slide-4.iwa': SLIDE, 'Index/Metadata.iwa': METADATA, ...overrides,
}).filter(([, data]) => data).map(([entryPath, data]) => ({ path: entryPath, data }));

const LISTED = ['Data/photo-10.jpg', 'Data/clip.mp4', 'Data/removed-12.png', 'Data/unlisted.png', 'Data/Würfel.png'];

function tempDir(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-keynote-iwa-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function makeBundle(directory, name = 'Deck.key') {
  const bundle = path.join(directory, name);
  for (const folder of ['Data', 'Index/Tables', 'Metadata']) fs.mkdirSync(path.join(bundle, folder), { recursive: true });
  for (const entry of deck({ 'Index/Tables/DataList.iwa': DOCUMENT })) fs.writeFileSync(path.join(bundle, entry.path), entry.data);
  fs.writeFileSync(path.join(bundle, 'Data/photo-10.jpg'), Buffer.alloc(3000, 7));
  fs.writeFileSync(path.join(bundle, 'Data/removed-12.png'), 'removed');
  fs.writeFileSync(path.join(bundle, 'Metadata/Properties.plist'), '<plist/>');
  return bundle;
}

const tree = root => fs.readdirSync(root, { recursive: true }).sort();

test('a valid scan separates active Data media from orphans and reports web movies', () => {
  const scan = keynote.scanKeynoteIwa(deck());
  assert.deepEqual(scan, {
    valid: true,
    activeDataPaths: ['Data/photo-10.jpg', 'Data/clip.mp4', 'Data/Würfel.png'],
    orphanedDataPaths: ['Data/removed-12.png'],
    externalMovies: [MOVIE_URL],
  });
  assert.deepEqual(keynote.filterActiveKeynoteDataPaths(LISTED, scan),
    ['Data/photo-10.jpg', 'Data/clip.mp4', 'Data/Würfel.png']);
  // Keynote omits the ZIP UTF-8 flag, so a reader may garble a real asset's name.
  const garbled = 'Data/wu╠êrfel-8913.png';
  assert.deepEqual(keynote.filterActiveKeynoteDataPaths([garbled], scan), [garbled]);
});

test('undecodable, oversized or inconsistent archives return valid: false and filter nothing', () => {
  const group = iwa(Buffer.concat([varint(200), Buffer.alloc(200, 0x0b)]));
  const bomb = chunk(Buffer.concat([varint(60 * 1024 * 1024), Buffer.alloc(16)]));
  const orphanTable = iwa(object(1, 11006, dataInfo(10, 'photo.jpg')));
  const unknownReference = iwa(object(4, 1, Buffer.alloc(0), [77]));
  const cases = [
    ['plain text metadata', { 'Index/Metadata.iwa': Buffer.from('synthetic keynote metadata /Users/a/linked.png end') }, {}, 'unknown_chunk_type'],
    ['empty metadata', { 'Index/Metadata.iwa': Buffer.alloc(0) }, {}, 'empty'],
    ['no metadata', { 'Index/Metadata.iwa': null }, {}, 'metadata_missing'],
    ['metadata without its object', { 'Index/Metadata.iwa': DOCUMENT }, {}, 'metadata_missing'],
    ['truncated chunk', { 'Index/Metadata.iwa': METADATA.subarray(0, METADATA.length - 3) }, {}, 'truncated'],
    ['corrupt slide', { 'Index/Slide-4.iwa': Buffer.from([0, 3, 0, 0, 4, 1, 0]) }, {}, 'snappy_bad_offset'],
    ['lying size header', { 'Index/Slide-4.iwa': bomb }, {}, 'expansion_limit'],
    ['protobuf groups', { 'Index/Slide-4.iwa': group }, {}, 'malformed_wire_type'],
    ['nothing referenced', { 'Index/Metadata.iwa': orphanTable, 'Index/Slide-4.iwa': null }, {}, 'no_data_references'],
    ['reference outside the data table', { 'Index/Slide-4.iwa': unknownReference }, {}, 'unresolved_data_reference'],
    ['compressed cap', {}, { maxCompressedBytes: 32 }, 'compressed_limit'],
    ['uncompressed cap', {}, { maxUncompressedBytes: 64 }, 'uncompressed_limit'],
    ['total cap', {}, { maxTotalUncompressedBytes: 400 }, 'total_uncompressed_limit'],
    ['ratio cap', {}, { maxExpansionRatio: 1 }, 'expansion_limit'],
    ['chunk cap', {}, { maxChunks: 1 }, 'chunk_limit'],
    ['archive cap', {}, { maxArchives: 2 }, 'archive_limit'],
    ['depth cap', {}, { maxDepth: 1 }, 'depth_limit'],
    ['message cap', {}, { maxMessages: 1 }, 'message_limit'],
    ['reference cap', {}, { maxReferences: 1 }, 'reference_limit'],
  ];
  for (const [name, overrides, limits, reason] of cases) {
    const scan = keynote.scanKeynoteIwa(deck(overrides), limits);
    assert.equal(scan.valid, false, name);
    assert.equal(scan.reason, reason, name);
    assert.deepEqual(keynote.filterActiveKeynoteDataPaths(LISTED, scan), LISTED, name);
  }
  // No truncation point or single corrupt byte makes the decoder throw.
  for (let at = 0; at < METADATA.length; at += 1) {
    assert.equal(typeof keynote.decodeIwa(METADATA.subarray(0, at)).valid, 'boolean');
    const corrupt = Buffer.from(METADATA);
    corrupt[at] ^= 0xff;
    assert.equal(typeof keynote.decodeIwa(corrupt).valid, 'boolean');
  }
});

test('one unreadable component data reference invalidates the scan instead of orphaning its asset', () => {
  const metadata = (...references) => iwa(object(1, 11006, Buffer.concat([
    bytes(3, Buffer.concat([num(1, 2), bytes(2, 'Slide'), bytes(7, num(1, 10)), ...references.map(body => bytes(7, body))])),
    dataInfo(10, 'photo-10.jpg'), dataInfo(11, 'clip.mp4'),
  ])));
  const listed = ['Data/photo-10.jpg', 'Data/clip.mp4'];
  const scanOf = data => keynote.scanKeynoteIwa([{ path: 'Index/Metadata.iwa', data }]);
  assert.deepEqual(scanOf(metadata(num(1, 11))).activeDataPaths, listed);
  for (const [name, reference] of Object.entries({
    'empty message': Buffer.alloc(0),
    'identifier missing': num(2, 11),
    'identifier with the wrong wire type': bytes(1, varint(11)),
    'valid then wrong wire type': Buffer.concat([num(1, 11), bytes(1, varint(11))]),
  })) {
    const scan = scanOf(metadata(reference));
    assert.deepEqual(scan, { valid: false, reason: 'malformed_metadata', entry: 'Index/Metadata.iwa' }, name);
    assert.deepEqual(keynote.filterActiveKeynoteDataPaths(listed, scan), listed, name);
  }
});

test('repeated metadata payloads accumulate without recopying earlier rows', () => {
  const count = 3000;
  const data = iwa(...Array.from({ length: count }, (_, index) => object(index + 1, 11006, dataInfo(index + 1, `${index + 1}.png`))));
  const concat = Array.prototype.concat;
  let recopied = 0;
  Array.prototype.concat = function countedConcat(...args) { recopied += this.length; return concat.apply(this, args); };
  let decoded;
  try {
    decoded = keynote.decodeIwa(data);
  } finally {
    Array.prototype.concat = concat;
  }
  assert.equal(recopied, 0);
  assert.equal(decoded.datas.length, count);
  assert.deepEqual([decoded.datas[0], decoded.datas[count - 1]], [{ id: 1, fileName: '1.png' }, { id: count, fileName: `${count}.png` }]);
  assert.equal(keynote.decodeIwa(data, { maxMessages: count }).reason, 'message_limit');
});

test('Keynote filename rules cover numeric extensions and PNG/PDF theme assets, not user files', () => {
  const uuid = '8B4A13BB-29F7-48A4-9D9C-F0C7B6E9264B';
  const internal = [
    'st-1234abcd-5678.jpeg', 'mt-1234.jpeg', 'bg-abcdef.jpeg', 'tx-abcdef.jpg', `st-${uuid}-210.jpg`,
    ...['st', 'mt', 'bg', 'tx'].flatMap(prefix => [`${prefix}-${uuid}.png`, `${prefix}-${uuid}-9073.pdf`]),
    'photo-small.jpeg', 'photo-small-9073.png', 'clip-small.mp4', 'clip-small-9073.m4v',
  ];
  const user = [
    'photo-1234.jpeg', 'clip-9073.mp4', 'clip.m4v', 'bg-1.png', 'st-2024.pdf', 'bg-face.png', 'bg-blue sky.png',
    'mt-everest.jpg', 'small.png', 'smallest-9073.mp4', `${uuid}.png`, `best-${uuid}.png`,
  ];
  assert.deepEqual(internal.filter(name => !keynote.isKeynoteInternalMediaName(`Data/${name}`)), []);
  assert.deepEqual(user.filter(name => keynote.isKeynoteInternalMediaName(`Data/${name}`)), []);
  assert.deepEqual(['clip-9073.mp4', 'clip-9073.m4v', 'shopping (5)-9073.jpeg', 'take-12.mp4', 'logo.png']
    .map(keynote.stripKeynoteNumericSuffix), ['clip.mp4', 'clip.m4v', 'shopping (5).jpeg', 'take-12.mp4', 'logo.png']);
  assert.deepEqual(['clip-small-9073.mp4', 'photo-small.jpeg'].map(keynote.stripKeynoteVariantSuffix), ['clip.mp4', 'photo.jpeg']);
});

test('a .key directory bundle is detected, listed, read and mapped from its subfiles', t => {
  const directory = tempDir(t);
  const bundlePath = makeBundle(directory);
  const bundle = keynote.listKeynoteDirectoryBundle(`${bundlePath}/`);
  assert.deepEqual(bundle.iwaEntries.map(entry => entry.relPath),
    ['Index/Document.iwa', 'Index/Metadata.iwa', 'Index/Slide-4.iwa', 'Index/Tables/DataList.iwa']);
  const scan = keynote.scanKeynoteIwa(bundle.iwaEntries.map(entry => (
    { path: entry.relPath, data: keynote.readKeynoteBundleEntry(bundle, entry) })));
  assert.deepEqual(keynote.filterActiveKeynoteDataPaths(bundle.dataEntries.map(entry => entry.relPath), scan), ['Data/photo-10.jpg']);
  assert.throws(() => keynote.readKeynoteBundleEntry(bundle, { kind: 'file', relPath: '../x', size: 1 }), /not listed/);
  assert.throws(() => keynote.readKeynoteBundleEntry(bundle, bundle.dataEntries[0], 10), /too large/);

  for (const inside of ['', 'Data/photo-10.jpg', 'Index/Tables/new.iwa']) {
    assert.equal(keynote.findKeynoteBundleRoot(path.join(bundlePath, inside)), bundlePath);
  }
  assert.equal(keynote.findKeynoteBundleRoot(path.join(directory, 'photo.jpg')), null);
  assert.equal(keynote.findKeynoteBundleRoot('/gone/Deck.key/Data/a.png', { isBundle: () => true }), path.resolve('/gone/Deck.key'));

  const reason = target => keynote.detectKeynoteDirectoryBundle(target).reason;
  const flat = path.join(directory, 'flat.key');
  fs.writeFileSync(flat, 'zip');
  fs.symlinkSync(bundlePath, path.join(directory, 'alias.key'));
  fs.mkdirSync(path.join(directory, 'package.key/Data'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.key/Index.zip'), 'zip');
  fs.mkdirSync(path.join(directory, 'linked.key/Data'), { recursive: true });
  fs.symlinkSync(path.join(bundlePath, 'Index'), path.join(directory, 'linked.key/Index'));
  assert.equal(reason(bundlePath), null);
  assert.equal(reason(flat), 'not_directory');
  assert.equal(reason(`${path.join(directory, 'alias.key')}/`), 'not_directory');
  assert.equal(reason(path.join(directory, 'package.key')), 'index_zip_layout');
  assert.equal(reason(path.join(directory, 'linked.key')), 'missing_index');

  // A listed file swapped for a symlink is not followed.
  const photo = path.join(bundlePath, 'Data/photo-10.jpg');
  fs.renameSync(photo, path.join(directory, 'outside.jpg'));
  fs.symlinkSync(path.join(directory, 'outside.jpg'), photo);
  assert.throws(() => keynote.readKeynoteBundleEntry(bundle, bundle.dataEntries[0]), /folder changed while it was read/);
  assert.throws(() => keynote.listKeynoteDirectoryBundle(bundlePath), /contains a symlink/);
});

test('a directory bundle copies exactly, under a unique name, within its limits', t => {
  const directory = tempDir(t);
  const source = makeBundle(directory);
  const out = path.join(directory, 'out');
  const { finalPath, identity } = safety.copyDirectoryBundleIntoPackage(source, out, 'Deck.key');
  assert.equal(finalPath, path.join(out, 'Deck.key'));
  assert.deepEqual(tree(finalPath), tree(source));
  for (const entry of identity.entries.filter(item => item.kind === 'file')) {
    assert.ok(fs.readFileSync(path.join(finalPath, entry.relPath)).equals(fs.readFileSync(path.join(source, entry.relPath))), entry.relPath);
  }
  assert.ok(safety.isSameDirectoryBundleIdentity(identity, safety.captureDirectoryBundleIdentity(source)));
  assert.equal(path.basename(safety.copyDirectoryBundleIntoPackage(source, out, 'Deck.key', { expectedIdentity: identity }).finalPath), 'Deck_1.key');

  const before = tree(out);
  for (const [limits, message] of [[{ maxDepth: 0 }, /nested too deeply/], [{ maxEntries: 4 }, /too many entries/], [{ maxTotalBytes: 100 }, /too large/]]) {
    assert.throws(() => safety.copyDirectoryBundleIntoPackage(source, out, 'Deck.key', { limits }), message);
  }
  assert.throws(() => safety.copyDirectoryBundleIntoPackage(source, path.join(source, 'Data/out'), 'Deck.key'), /inside the source bundle/);
  assert.throws(() => safety.copyDirectoryBundleIntoPackage(path.join(source, 'Index.zip'), out, 'x.key'), { code: 'ENOENT' });
  fs.symlinkSync('/etc', path.join(source, 'Data/escape'));
  assert.throws(() => safety.copyDirectoryBundleIntoPackage(source, out, 'Deck.key'), /contains a symlink/);
  assert.deepEqual(tree(out), before);
});

test('any change inside a bundle alters its identity, and a change during the copy removes the partial copy', t => {
  const directory = tempDir(t);
  const photoIn = bundle => path.join(bundle, 'Data/photo-10.jpg');
  const mutations = {
    'same-size rewrite with restored mtime': bundle => {
      const { atime, mtime } = fs.statSync(photoIn(bundle));
      fs.writeFileSync(photoIn(bundle), Buffer.alloc(3000, 8));
      fs.utimesSync(photoIn(bundle), atime, mtime);
    },
    'file added': bundle => fs.writeFileSync(path.join(bundle, 'Data/new.png'), 'new'),
    'file removed': bundle => fs.unlinkSync(path.join(bundle, 'Metadata/Properties.plist')),
    'file replaced': bundle => {
      fs.writeFileSync(`${photoIn(bundle)}.tmp`, Buffer.alloc(3000, 7));
      fs.renameSync(`${photoIn(bundle)}.tmp`, photoIn(bundle));
    },
    'folder swapped for a symlink': bundle => {
      fs.renameSync(path.join(bundle, 'Data'), `${bundle}-data`);
      fs.symlinkSync(`${bundle}-data`, path.join(bundle, 'Data'));
    },
  };
  let count = 0;
  for (const [name, mutate] of Object.entries(mutations)) {
    const earlier = makeBundle(directory, `Earlier-${count += 1}.key`);
    const expectedIdentity = safety.captureDirectoryBundleIdentity(earlier);
    mutate(earlier);
    const out = path.join(directory, `out-${count}`);
    assert.throws(() => safety.copyDirectoryBundleIntoPackage(earlier, out, 'Deck.key', { expectedIdentity }),
      /changed before it was copied|contains a symlink/, name);

    // Mutate after the first source bytes are read, then let the copy continue.
    const during = makeBundle(directory, `During-${count}.key`);
    const readSync = fs.readSync;
    fs.readSync = (...args) => {
      fs.readSync = readSync;
      const read = readSync(...args);
      mutate(during);
      return read;
    };
    try {
      assert.throws(() => safety.copyDirectoryBundleIntoPackage(during, out, 'Deck.key'),
        /changed while it was|contains a symlink|ENOENT/, name);
    } finally {
      fs.readSync = readSync;
    }
    assert.deepEqual(tree(out), [], name);
  }
});

test('a bundle file opens only by a safe captured path under unchanged folders', t => {
  const source = makeBundle(tempDir(t));
  const identity = safety.captureDirectoryBundleIdentity(source);
  const entry = identity.entries.find(item => item.relPath === 'Data/photo-10.jpg');
  fs.closeSync(safety.openVerifiedBundleFile(identity, { ...entry }));
  for (const relPath of [undefined, '', '.', '..', '../Deck.key/Data/photo-10.jpg', 'Data/../Data/photo-10.jpg', './Data/photo-10.jpg',
    'Data//photo-10.jpg', path.join(source, 'Data/photo-10.jpg'), 'C:/photo-10.jpg', 'Data\\photo-10.jpg', 'Data/photo-10.jpg\0']) {
    assert.throws(() => safety.openVerifiedBundleFile(identity, { ...entry, relPath }), /unsafe path/, String(relPath));
  }
  for (const other of [{ ...entry, relPath: 'Data/other.jpg' }, { ...entry, ino: '1' }, identity.entries.find(item => item.relPath === 'Data')]) {
    assert.throws(() => safety.openVerifiedBundleFile(identity, other), /was not captured/);
  }
  const otherParent = { ...identity, entries: identity.entries.map(item => (item.relPath === 'Data' ? { ...item, ino: '1' } : item)) };
  assert.throws(() => safety.openVerifiedBundleFile(otherParent, entry), /folder changed/);
  // The same file reached through a replaced folder is still refused.
  fs.renameSync(path.join(source, 'Data'), `${source}-data`);
  fs.symlinkSync(`${source}-data`, path.join(source, 'Data'));
  const { mtimeNs, ctimeNs, size } = fs.lstatSync(source, { bigint: true });
  const sameRoot = { ...identity, entries: identity.entries.map(item => (item.relPath === ''
    ? { ...item, mtimeNs: String(mtimeNs), ctimeNs: String(ctimeNs), size: Number(size) } : item)) };
  assert.throws(() => safety.openVerifiedBundleFile(sameRoot, entry), /contains a symlink/);
});

test('a copy that changes before it is finished fails, and only its own files are removed', t => {
  const directory = tempDir(t);
  const source = makeBundle(directory);
  const sourceTree = tree(source);
  const changes = {
    'file grew': [photo => fs.appendFileSync(photo, 'x'), []],
    'file removed': [photo => fs.unlinkSync(photo), []],
    'file replaced at the same size': [photo => {
      fs.writeFileSync(`${photo}.tmp`, Buffer.alloc(3000, 7));
      fs.renameSync(`${photo}.tmp`, photo);
    }, ['Deck.key', 'Deck.key/Data', 'Deck.key/Data/photo-10.jpg']],
    'file added': [photo => fs.writeFileSync(`${photo}.extra`, 'x'), ['Deck.key', 'Deck.key/Data', 'Deck.key/Data/photo-10.jpg.extra']],
    'symlink added': [photo => fs.symlinkSync('photo-10.jpg', `${photo}.link`), ['Deck.key', 'Deck.key/Data', 'Deck.key/Data/photo-10.jpg.link']],
  };
  for (const [index, [name, [change, left]]] of Object.entries(changes).entries()) {
    const out = path.join(directory, `out-${index}`);
    const readSync = fs.readSync;
    let reads = 0;
    // The first file is complete once the second one is being read.
    fs.readSync = (...args) => {
      if ((reads += 1) === 2) change(path.join(out, 'Deck.key/Data/photo-10.jpg'));
      return readSync(...args);
    };
    try {
      assert.throws(() => safety.copyDirectoryBundleIntoPackage(source, out, 'Deck.key'),
        /Package copy changed|contains a symlink/, name);
    } finally {
      fs.readSync = readSync;
    }
    assert.deepEqual(tree(out), left, name);
  }
  assert.deepEqual(tree(source), sourceTree);
  // Unchanged, the same bundle still copies, including a non-ASCII name.
  fs.writeFileSync(path.join(source, 'Data/W\u00fcrfel.png'), 'x');
  assert.equal(tree(safety.copyDirectoryBundleIntoPackage(source, directory, 'Copy.key').finalPath).length, sourceTree.length + 1);
});

test('a finished copy is accepted only if its bytes match the source', t => {
  const directory = tempDir(t);
  const source = makeBundle(directory);
  // Larger than the copy buffer, so content is checked across chunks.
  fs.writeFileSync(path.join(source, 'Data/movie.mov'), Buffer.alloc(2.5 * 1024 * 1024, 5));
  const readSync = fs.readSync;
  const writeSync = fs.writeSync;
  let largestRead = 0;
  fs.readSync = (fd, buffer, offset, length, position) => {
    largestRead = Math.max(largestRead, length);
    return readSync(fd, buffer, offset, length, position);
  };
  try {
    const { finalPath } = safety.copyDirectoryBundleIntoPackage(source, path.join(directory, 'same'), 'Deck.key');
    assert.equal(largestRead, 1024 * 1024);
    assert.ok(fs.readFileSync(path.join(finalPath, 'Data/movie.mov')).equals(fs.readFileSync(path.join(source, 'Data/movie.mov'))));

    // One stored byte differs. Size and times are recorded afterwards, so only the content shows it.
    for (const chunkSize of [3000, 512 * 1024]) {
      const out = path.join(directory, `different-${chunkSize}`);
      let altered = 0;
      fs.writeSync = (fd, buffer, offset, length) => {
        if (length !== chunkSize || altered) return writeSync(fd, buffer, offset, length);
        altered += 1;
        const stored = Buffer.from(buffer.subarray(offset, offset + length));
        stored[length - 1] ^= 1;
        return writeSync(fd, stored, 0, length);
      };
      assert.throws(() => safety.copyDirectoryBundleIntoPackage(source, out, 'Deck.key'), /does not match the source bundle/);
      assert.equal(altered, 1);
      assert.deepEqual(tree(out), []);
    }
  } finally {
    fs.readSync = readSync;
    fs.writeSync = writeSync;
  }
});
