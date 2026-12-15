'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { InDesignParser } = require('../parsers/indesign');
const { decodeXMLPath, fileUriToPath } = require('../parsers/xml-path');
const { ADMISSION_LIMITS, isParserAdmissionError } = require('../parsers/admission-budgets');
const zipReader = require('../parsers/zip-reader');

function fixture(t, name, bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-indesign-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

function parserForFixture() {
  const parser = new InDesignParser();
  parser.fileExists = () => false;
  return parser;
}

test('XML paths preserve ordinary text and decode entities once', () => {
  assert.equal(decodeXMLPath('/Users/studio/A%20B.png'), '/Users/studio/A%20B.png');
  assert.equal(decodeXMLPath('R&amp;D&#x20;&amp;amp;'), 'R&D &amp;');
});

test('local file URI checks apply after decoding, including the literal IDML exception', () => {
  const parser = new InDesignParser();
  for (const prefix of ['file:/', 'file:///', 'file://localhost/']) {
    const uri = prefix + 'Users/studio/A%20B.png';
    assert.equal(fileUriToPath(uri), '/Users/studio/A B.png');
    assert.equal(parser.decodeFileURI(uri), '/Users/studio/A B.png');
    for (const suffix of ['%2FUsers/x.png', '%2fUsers/100%.png', 'Users/100%%00.png', 'Users/a%00.png', 'Users/a%1f.png',
      'Users/a%7F.png', 'Users/a\t.png', 'Users/a\x7f.png']) {
      assert.equal(fileUriToPath(prefix + suffix), null);
      assert.equal(parser.decodeFileURI(prefix + suffix), null);
    }
  }
  assert.equal(parser.decodeFileURI('file://%2FUsers/x.png'), null);
  assert.equal(parser.decodeFileURI('file://server/Users/x.png'), null);
  assert.equal(parser.decodeFileURI('file:////Users/x%0A.png'), null);
  assert.equal(parser.decodeFileURI('file:////%2fUsers/x.png'), null);
  assert.equal(parser.decodeFileURI('file:////Users/x.png'), '//Users/x.png');
  assert.equal(fileUriToPath('file:////Users/x.png'), null);
});

test('IDML skips known resources before reading and checks the marker before UTF-8 decoding', async t => {
  const file = fixture(t, 'sample.idml', 'fixture');
  const plain = Buffer.from('<Document/>');
  const decode = t.mock.method(plain, 'toString');
  const xml = Buffer.from([
    '<Link StoredState="Embedded" LinkResourceURI="file:/Users/studio/embedded.png"/>',
    '<Link LinkResourceURI="file:/Users/studio/embedded2.png" StoredState="Embedded"/>',
    '<Link LinkResourceURI="file:/Users/studio/plain.png"/>',
    '<Link StoredState="Normal" LinkResourceURI="file:///Users/studio/R&amp;D.png"/>',
    '<Link LinkResourceURI="file://localhost/Users/studio/missing.png" StoredState="LinkMissing"/>',
    '<Link StoredState="LinkOutOfDate" LinkResourceURI="file:/Users/studio/old.png"/>',
    '<Link LinkResourceURI="file:///Users/studio/invalid&#10;.png"/>',
  ].join(''));
  const entries = ['./RESOURCES/Styles.xml', 'Resources\\Fonts.XML', 'Resources/Graphic.xml',
    'Resources/Preferences.xml', 'XML/Tags.xml', 'XML/Mapping.xml', 'designmap.xml',
    'Spreads/Spread_1.xml'].map(name => ({ path: name, size: xml.length }));
  const reads = [];
  const archive = {
    entries,
    readEntry(entry) {
      reads.push(entry.path);
      return entry.path === 'designmap.xml' ? plain : xml;
    },
    close: t.mock.fn(),
  };
  const open = t.mock.method(zipReader, 'openZipArchive', () => archive);
  const result = await parserForFixture().extractAssets(file);
  const options = open.mock.calls[0].arguments[1];
  assert.equal(options.maxFileBytes, ADMISSION_LIMITS.archiveFileBytes);
  assert.equal(options.maxEntries, ADMISSION_LIMITS.archiveEntries);
  assert.equal(options.maxTotalBytes, ADMISSION_LIMITS.archiveUncompressedBytes);
  assert.deepEqual(reads, ['designmap.xml', 'Spreads/Spread_1.xml']);
  assert.equal(decode.mock.callCount(), 0);
  assert.equal(archive.close.mock.callCount(), 1);
  assert.deepEqual(result, ['plain', 'R&D', 'missing', 'old'].map(name => ({
    path: '/Users/studio/' + name + '.png', source: 'idml-link', exists: false
  })));
});

test('IDML counts skipped entries against entry, count and total XML budgets before reading', async t => {
  const file = fixture(t, 'sample.idml', 'fixture');
  const archive = { readEntry: t.mock.fn(), close: t.mock.fn() };
  t.mock.method(zipReader, 'openZipArchive', () => archive);
  const { idmlXmlEntries, idmlXmlEntryBytes, idmlXmlBytes } = ADMISSION_LIMITS;
  for (const [count, size] of [[1, idmlXmlEntryBytes + 1], [idmlXmlEntries + 1, 0],
    [Math.floor(idmlXmlBytes / idmlXmlEntryBytes) + 1, idmlXmlEntryBytes]]) {
    archive.entries = Array(count).fill({ path: 'Resources/Styles.xml', size });
    await assert.rejects(parserForFixture().extractAssets(file), isParserAdmissionError);
  }
  assert.equal(archive.readEntry.mock.callCount(), 0);
  assert.equal(archive.close.mock.callCount(), 3);
});

function master(sequence, pages, endian) {
  const bytes = Buffer.alloc(4096);
  bytes.write('0606edf5d81d46e5bd31efe7fe74b71d', 0, 'hex');
  bytes[24] = endian;
  bytes.writeBigUInt64LE(sequence, 264);
  bytes.writeUInt32LE(pages, 280);
  return bytes;
}

function object(payload, endian) {
  const header = Buffer.alloc(32);
  const trailer = Buffer.alloc(32);
  header.write('de39397951884b6c8e63eef8aee0dd38', 0, 'hex');
  trailer.write('fdcedb70f7864b4fa4d3c728b3417106', 0, 'hex');
  for (const marker of [header, trailer]) marker.writeUInt32LE(payload.length + 4, 24);
  const size = Buffer.alloc(4);
  if (endian === 2) size.writeUInt32BE(payload.length);
  else size.writeUInt32LE(payload.length);
  return Buffer.concat([header, size, payload, trailer]);
}

function packet(body) {
  return '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
    '<x:xmpmeta><rdf:RDF><rdf:Description>' + body +
    '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>';
}

function document(active, body) {
  const generation = 1n << 54n;
  const database = Buffer.alloc(3 * 4096);
  master(generation + BigInt(active === 0), 3, 1).copy(database);
  master(generation + BigInt(active === 1), 2, 2).copy(database, 4096);
  const old = packet('<xmpMM:Ingredients><stRef:filePath>/Users/studio/deleted.png</stRef:filePath></xmpMM:Ingredients>');
  const current = packet(body);
  object(Buffer.from(active === 1 ? current : old), 2).copy(database, 8192);
  return Buffer.concat([database, object(Buffer.from('/Users/studio/ghost.png'), 1),
    object(Buffer.from(active === 0 ? current : old), 1)]);
}

for (const active of [0, 1]) {
  test('INDD selects master ' + active + ' and only its Ingredients and Manifest links', async t => {
    const bytes = document(active, [
      '<stRef:filePath>/Users/studio/history.png</stRef:filePath>',
      '<xmpMM:Ingredients><rdf:Bag>',
      '<rdf:li stRef:filePath="file:///Users/studio/R&amp;D%20A.png"/>',
      '<rdf:li><stRef:filePath>Macintosh HD:Users:studio:b.psd</stRef:filePath></rdf:li>',
      '</rdf:Bag></xmpMM:Ingredients>',
      '<xmpMM:Manifest><rdf:Bag>',
      '<rdf:li rdf:resource="file://localhost/Volumes/Art/c.pdf"/>',
      '<rdf:li><stRef:filePath>Media:studio:d.ai</stRef:filePath></rdf:li>',
      '<rdf:li stRef:filePath="file:///%2FUsers/invalid.png"/>',
      '</rdf:Bag></xmpMM:Manifest>',
    ].join(''));
    const result = await parserForFixture().extractAssets(fixture(t, 'project.indd', bytes));
    assert.deepEqual(result, ['/Users/studio/R&D A.png', '/Users/studio/b.psd',
      '/Volumes/Art/c.pdf', '/Volumes/Media/studio/d.ai'].map(path => ({ path, source: 'indd-regex', exists: false })));
  });
}

test('INDD compares big-endian master generations across a byte carry and reads the active page count', async t => {
  const bytes = document(1, '<xmpMM:Ingredients><stRef:filePath>/Users/studio/active.png</stRef:filePath></xmpMM:Ingredients>');
  for (const offset of [0, 4096]) {
    bytes[offset + 24] = 2;
    bytes.writeBigUInt64BE(offset === 0 ? 255n : 256n, offset + 264);
    bytes.writeUInt32BE(offset === 0 ? 3 : 2, offset + 280);
  }
  const result = await parserForFixture().extractAssets(fixture(t, 'big-endian.indd', bytes));
  assert.deepEqual(result.map(asset => asset.path), ['/Users/studio/active.png']);
});

test('INDD trims indented XMP element text before recognizing paths and file URIs', async t => {
  const bytes = document(0, [
    '<xmpMM:Ingredients><stRef:filePath>\n  /Users/studio/R&amp;D print.ai\r\n  </stRef:filePath></xmpMM:Ingredients>',
    '<xmpMM:Manifest><rdf:li>\n  file:///Users/studio/space%20here.jpg\n</rdf:li></xmpMM:Manifest>',
  ].join('\n'));
  const result = await parserForFixture().extractAssets(fixture(t, 'indented.indd', bytes));
  assert.deepEqual(result.map(asset => asset.path), ['/Users/studio/R&D print.ai', '/Users/studio/space here.jpg']);
});

test('INDD extracts active links after more than 50 MiB of base64 page previews', async t => {
  const file = fixture(t, 'previews.indd', document(0, [
    '<xmp:PageInfo><xmpGImg:image>/9j/',
    'A'.repeat(51 * 1024 * 1024),
    '/9k=</xmpGImg:image></xmp:PageInfo>',
    '<xmpMM:Ingredients><rdf:Bag><rdf:li stRef:filePath="file:///Users/studio/cover%20art.psd"/>',
    '</rdf:Bag></xmpMM:Ingredients>',
  ].join('')));
  assert.deepEqual(await parserForFixture().extractAssets(file), [
    { path: '/Users/studio/cover art.psd', source: 'indd-regex', exists: false }
  ]);
});

test('INDD empty active dependencies suppress stale raw references', async t => {
  const file = fixture(t, 'empty.indd', document(0, '<xmpMM:Ingredients/>'));
  assert.deepEqual(await parserForFixture().extractAssets(file), []);
});

test('INDD fallback reads UTF-16LE and BE paths, HFS and encoded URIs', async t => {
  const bytes = Buffer.concat([
    Buffer.from('/Users/studio/café.png\0', 'utf16le'),
    Buffer.from('Macintosh HD:Users:studio:雪.psd\0', 'utf16le').swap16(),
    Buffer.from('file:///Users/studio/space%20here.jpg\0', 'utf16le'),
  ]);
  const result = await parserForFixture().extractAssets(fixture(t, 'wide.indd', bytes));
  assert.deepEqual(result.map(asset => asset.path), [
    '/Users/studio/café.png', '/Users/studio/雪.psd', '/Users/studio/space here.jpg'
  ]);
});

test('INDD recognizes a classic startup-volume Users path in raw text', async t => {
  const file = fixture(t, 'classic.indd', 'Macintosh HD:Users:studio:print.ai\0');
  assert.deepEqual(await parserForFixture().extractAssets(file), [
    { path: '/Users/studio/print.ai', source: 'indd-regex', exists: false }
  ]);
});

test('non-GUID INDD retains the raw /Users-only greedy scan', async t => {
  const file = fixture(t, 'raw.indd', '\0/Users/studio/a.png /Users/studio/b.png\0/Volumes/Art/c.png\0');
  assert.deepEqual(await parserForFixture().extractAssets(file), [
    { path: '/Users/studio/a.png /Users/studio/b.png', source: 'indd-regex', exists: false }
  ]);
});
