'use strict';

// PR 4B Phase 1: OOXML link accuracy, archive-handle inspection and streaming
// rewrite (parsers/ooxml-links.js), single Quick Package extraction
// (parsers/index.js), and the bounded legacy .ppt link scanner
// (parsers/powerpoint.js). All fixtures are synthetic.

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Writable } = require('node:stream');
const {
  inspectLinks, rewriteLinks, inspectLinksFromArchive, rewriteLinksToStream,
  resolveLocalTarget, relationshipParts, readArchive,
} = require('../parsers/ooxml-links');
const { openZipArchive, openZipArchiveAsync } = require('../parsers/zip-reader');
const { PowerPointParser, inspectLegacyPowerPointLinks } = require('../parsers/powerpoint');

const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DRAWING = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P14_MEDIA = 'http://schemas.microsoft.com/office/2007/relationships/media';
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(900, 5)]);

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-pr4b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rel(id, type, target, external = true) {
  return `<Relationship Id="${id}" Type="${type}" Target="${target}"${external ? ' TargetMode="External"' : ''}/>`;
}
function rels(...items) { return `<?xml version="1.0"?><Relationships xmlns="${RELS}">${items.join('')}</Relationships>`; }

// Minimal ZIP writer. Per entry: method, descriptor (sizes after the data),
// extra. `zip64` writes every size and offset through ZIP64 fields;
// `reverseDirectory` lists the entries last to first in the directory.
function buildZip(entries, { zip64 = false, reverseDirectory = false } = {}) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data = '', method = 8, descriptor = false, extra = Buffer.alloc(0) } of entries) {
    const bytes = Buffer.from(data), packed = method === 8 ? zlib.deflateRawSync(bytes) : bytes, nameBytes = Buffer.from(name);
    const crc = zlib.crc32(bytes) >>> 0, flags = descriptor ? 8 : 0;
    const field = values => {
      const out = Buffer.alloc(4 + values.length * 8);
      out.writeUInt16LE(1, 0); out.writeUInt16LE(values.length * 8, 2);
      values.forEach((value, i) => out.writeBigUInt64LE(BigInt(value), 4 + i * 8));
      return out;
    };
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    const localExtra = zip64 ? Buffer.concat([field([bytes.length, packed.length]), extra]) : extra;
    const centralExtra = zip64 ? Buffer.concat([field([bytes.length, packed.length, offset]), extra]) : extra;
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0x5a214a3b, 10);
    if (!descriptor) {
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(zip64 ? 0xffffffff : packed.length, 18); local.writeUInt32LE(zip64 ? 0xffffffff : bytes.length, 22);
    }
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(localExtra.length, 28);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x0314, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8); central.writeUInt16LE(method, 10); central.writeUInt32LE(0x5a214a3b, 12); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(zip64 ? 0xffffffff : packed.length, 20); central.writeUInt32LE(zip64 ? 0xffffffff : bytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28); central.writeUInt16LE(centralExtra.length, 30);
    central.writeUInt32LE(0o100644 * 0x10000, 38); central.writeUInt32LE(zip64 ? 0xffffffff : offset, 42);
    const trailer = descriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (descriptor) {
      trailer.writeUInt32LE(0x08074b50, 0); trailer.writeUInt32LE(crc, 4);
      trailer.writeUInt32LE(packed.length, 8); trailer.writeUInt32LE(bytes.length, 12);
    }
    locals.push(local, nameBytes, localExtra, packed, trailer); centrals.push(Buffer.concat([central, nameBytes, centralExtra]));
    offset += 30 + nameBytes.length + localExtra.length + packed.length + trailer.length;
  }
  const directory = Buffer.concat(reverseDirectory ? centrals.reverse() : centrals), end = Buffer.alloc(22), zip64End = Buffer.alloc(zip64 ? 76 : 0);
  if (zip64) {
    zip64End.writeUInt32LE(0x06064b50, 0); zip64End.writeBigUInt64LE(44n, 4);
    zip64End.writeBigUInt64LE(BigInt(entries.length), 24); zip64End.writeBigUInt64LE(BigInt(entries.length), 32);
    zip64End.writeBigUInt64LE(BigInt(directory.length), 40); zip64End.writeBigUInt64LE(BigInt(offset), 48);
    zip64End.writeUInt32LE(0x07064b50, 56); zip64End.writeBigUInt64LE(BigInt(offset + directory.length), 64); zip64End.writeUInt32LE(1, 72);
  }
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(zip64 ? 0xffff : entries.length, 8); end.writeUInt16LE(zip64 ? 0xffff : entries.length, 10);
  end.writeUInt32LE(zip64 ? 0xffffffff : directory.length, 12); end.writeUInt32LE(zip64 ? 0xffffffff : offset, 16);
  return Buffer.concat([...locals, directory, zip64End, end]);
}

function deckEntries(targets = { image: 'file:///assets/a.png', movie: 'file:///assets/clip.mov' }) {
  return [
    { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>' },
    { name: 'ppt/media/movie1.mp4', data: Buffer.alloc(700_000, 9), method: 0 },
    { name: 'ppt/slides/slide1.xml', descriptor: true, data: `<p:sld xmlns:p="urn:p" xmlns:a="${DRAWING}" xmlns:r="${OFFICE}"><a:blip r:link="rId1"/></p:sld>` },
    { name: 'ppt/slides/_rels/Slide1.xml.RELS', extra: Buffer.from([0x99, 0x99, 2, 0, 7, 7]), data: rels(
      rel('rId1', `${OFFICE}/image`, targets.image), rel('rId2', `${OFFICE}/video`, targets.movie), rel('rId3', P14_MEDIA, targets.movie),
      rel('rId4', `${OFFICE}/hyperlink`, 'https://example.invalid/page'), rel('rId5', P14_MEDIA, '../media/movie1.mp4', false)) },
    { name: 'docProps/app.xml', data: '<Properties/>' },
  ];
}
const REPLACEMENTS = { '/assets/a.png': 'a%20new.png', '/assets/clip.mov': 'clip.mov' };

test('OOXML links: p14:media and externalLinkPath are tracked, hyperlinks are not, local resolution stays strict', () => {
  const buffer = buildZip(deckEntries());
  const links = inspectLinks(buffer, '/deck/d.pptx');
  assert.deepEqual(links.map(link => [link.id, link.resolvedPath]), [['rId1', '/assets/a.png'], ['rId2', '/assets/clip.mov'], ['rId3', '/assets/clip.mov']]);
  assert.equal(links[0].part, 'ppt/slides/_rels/Slide1.xml.RELS');
  assert.deepEqual(relationshipParts(rels(rel('a', `${OFFICE}/externalLinkPath`, 'book.xlsx'), rel('b', `${OFFICE}/hyperlink`, 'x.png'), rel('c', 'urn:other/media', 'y.mov'))).map(item => item.id), ['a']);
  for (const target of ['https://example.com/a.png', 'a\\b.png']) assert.throws(() => resolveLocalTarget('/tmp/deck.pptx', target));
  const rewritten = rewriteLinks(buffer, '/deck/d.pptx', REPLACEMENTS);
  assert.deepEqual(inspectLinks(rewritten, '/out/d.pptx').map(link => link.resolvedPath), ['/out/a new.png', '/out/clip.mov', '/out/clip.mov']);
});

test('portable pictures accept SVG, WebP and HEIC bytes and refuse look-alikes', () => {
  const ftyp = (major, ...compatible) => {
    const box = Buffer.alloc(16 + compatible.length * 4 + 8); box.writeUInt32BE(16 + compatible.length * 4, 0);
    box.write(`ftyp${major}`, 4, 'latin1'); compatible.forEach((brand, i) => box.write(brand, 16 + i * 4, 'latin1')); return box;
  };
  const rewrite = bytes => rewriteLinks(buildZip(deckEntries()), '/deck/d.pptx', REPLACEMENTS, { portablePictures: true, pictureData: { '/assets/a.png': bytes } });
  const added = bytes => readArchive(rewrite(bytes)).find(entry => entry.name.includes('crate-portable-'))?.name.split('.').pop();
  assert.equal(added(Buffer.from('<?xml version="1.0"?>\n<!-- c --><!DOCTYPE svg PUBLIC "x" "y" [ <!ENTITY a "b>"> ]>\n<svg xmlns="http://www.w3.org/2000/svg"/>')), 'svg');
  assert.equal(added(Buffer.from('\ufeff<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>')), 'svg');
  assert.equal(added(Buffer.from('RIFF\x10\0\0\0WEBPVP8 ', 'latin1')), 'webp');
  assert.equal(added(ftyp('heic', 'mif1')), 'heic');
  assert.equal(added(ftyp('mif1', 'miaf', 'heic')), 'heic');
  for (const bytes of [ftyp('avif', 'mif1'), ftyp('mif1', 'avif'), Buffer.from('<html><svg/></html>'), Buffer.from('<!-- <svg/>'), Buffer.from('RIFF\x10\0\0\0WAVEfmt ', 'latin1')]) {
    assert.throws(() => rewrite(bytes), /unsupported_portable_picture_format/);
  }
});

test('inspectLinksFromArchive reads only relationship parts and matches inspectLinks; remote targets are skipped only on request', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx');
  fs.writeFileSync(file, buildZip(deckEntries()));
  const expected = inspectLinks(fs.readFileSync(file), file);
  for (const open of [openZipArchive, openZipArchiveAsync]) {
    const archive = await open(file), reads = [];
    for (const name of ['readEntry', 'readEntryAsync']) {
      const real = archive[name];
      if (real) archive[name] = (entry, options) => { reads.push(entry.path); return real(entry, options); };
    }
    assert.deepEqual(await inspectLinksFromArchive(archive, file), expected);
    assert.deepEqual(reads, ['ppt/slides/_rels/Slide1.xml.RELS']);
    await archive.close();
  }

  fs.writeFileSync(file, buildZip(deckEntries({ image: 'HTTPS://example.invalid/a.png', movie: 'clip.mov' })));
  const remote = await openZipArchiveAsync(file, { strictOpc: true });
  t.after(() => remote.close());
  await assert.rejects(inspectLinksFromArchive(remote, file), error => error.code === 'package_relationship_invalid');
  assert.deepEqual((await inspectLinksFromArchive(remote, file, { skipRemoteHttp: true })).map(link => link.id), ['rId2', 'rId3']);
  await assert.rejects(rewriteLinksToStream(remote, file, { [path.join(dir, 'clip.mov')]: 'clip.mov' }, null, { skipRemoteHttp: true }), /unsupported_external_protocol/);

  fs.writeFileSync(file, buildZip([...deckEntries(), deckEntries()[3]]));
  const duplicate = await openZipArchiveAsync(file);
  t.after(() => duplicate.close());
  await assert.rejects(inspectLinksFromArchive(duplicate, file), error => error.code === 'package_relationship_invalid');
});

test('rewriteLinksToStream writes the bytes rewriteLinks returns, leaves unlinked decks untouched, and rejects failures', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx'), source = buildZip(deckEntries());
  const open = async bytes => { fs.writeFileSync(file, bytes); const archive = await openZipArchiveAsync(file, { strictOpc: true }); t.after(() => archive.close()); return archive; };
  const collect = async (archive, replacements, options) => {
    const chunks = [], result = await rewriteLinksToStream(archive, file, replacements, async chunk => { chunks.push(chunk); }, options);
    return { result, bytes: Buffer.concat(chunks) };
  };
  let archive = await open(source);
  const picture = { portablePictures: true, pictureData: { '/assets/a.png': PNG } };
  for (const options of [{}, picture]) {
    const expected = rewriteLinks(source, file, REPLACEMENTS, options), { result, bytes } = await collect(archive, REPLACEMENTS, options);
    assert.equal(Buffer.compare(bytes, expected), 0);
    const sha256 = require('node:crypto').createHash('sha256').update(expected).digest('hex');
    assert.deepEqual(result, { changed: true, size: expected.length, sha256, contentFingerprint: `${expected.length}:${sha256}` });
    assert.deepEqual(await rewriteLinksToStream(archive, file, REPLACEMENTS, null, options), result);
  }
  await assert.rejects(collect(archive, {}), /external_dependency_not_packaged/);

  const broken = new Writable({ write(chunk, encoding, done) { done(Object.assign(new Error('disk full'), { code: 'ENOSPC' })); } });
  await assert.rejects(rewriteLinksToStream(archive, file, REPLACEMENTS, broken), { code: 'ENOSPC' });
  const closing = new Writable({ write() { this.destroy(); } });
  await assert.rejects(rewriteLinksToStream(archive, file, REPLACEMENTS, closing), /rewrite_writer_closed/);

  fs.writeFileSync(file, Buffer.concat([source]));
  fs.utimesSync(file, 1, 1);
  await assert.rejects(collect(archive, REPLACEMENTS), /source_changed/);

  const unlinked = buildZip([{ name: '_rels/.rels', data: rels() }, { name: '_xmlsignatures/s.xml', data: '<s/>' }]);
  archive = await open(unlinked);
  const copy = await collect(archive, {});
  assert.equal(copy.result.changed, false);
  assert.equal(Buffer.compare(copy.bytes, unlinked), 0);
  archive = await open(buildZip([...deckEntries(), { name: '_XMLSignatures/s.xml', data: '<s/>' }]));
  await assert.rejects(collect(archive, REPLACEMENTS), /signed_document_requires_native_relink/);
});

test('rewriteLinksToStream turns a ZIP64 deck into a valid archive with matching links and contents', async t => {
  const dir = tempDir(t), file = path.join(dir, 'big.pptx'), output = path.join(dir, 'out.pptx');
  fs.writeFileSync(file, buildZip(deckEntries(), { zip64: true }));
  assert.throws(() => inspectLinks(fs.readFileSync(file), file));
  const archive = await openZipArchiveAsync(file, { strictOpc: true });
  const writer = fs.createWriteStream(output);
  await rewriteLinksToStream(archive, file, REPLACEMENTS, writer);
  await new Promise((resolve, reject) => writer.end(error => error ? reject(error) : resolve()));
  const rewritten = await openZipArchiveAsync(output, { strictOpc: true });
  t.after(() => Promise.all([archive.close(), rewritten.close()]));
  assert.deepEqual((await inspectLinksFromArchive(rewritten, output)).map(link => link.target), ['a%20new.png', 'clip.mov', 'clip.mov']);
  for (const entry of archive.entries) {
    if (entry.path.endsWith('.RELS')) continue;
    assert.equal(Buffer.compare(await rewritten.readEntryAsync(entry.path), await archive.readEntryAsync(entry)), 0, entry.path);
  }
});

test('rewriteLinksToStream needs a complete source identity and refuses a file replaced by another of the same size', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx');
  const unlinked = fill => buildZip([{ name: '_rels/.rels', data: rels() }, { name: 'ppt/media/a.png', data: Buffer.alloc(900, fill), method: 0 }]);
  fs.writeFileSync(file, unlinked(1));
  fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
  let writes = 0;
  const writer = () => { writes += 1; };

  const sync = openZipArchive(file), archive = await openZipArchiveAsync(file);
  t.after(() => { sync.close(); return archive.close(); });
  assert.deepEqual(await inspectLinksFromArchive(sync, file), []);
  await assert.rejects(rewriteLinksToStream(sync, file, {}, writer), /source_identity_required/);
  for (const key of ['dev', 'ino', 'size', 'mtimeMs']) {
    const partial = { ...archive, sourceIdentity: { ...archive.sourceIdentity, [key]: undefined } };
    await assert.rejects(rewriteLinksToStream(partial, file, {}, writer), /source_identity_required/, key);
  }

  // Same path, size and modification time, other contents.
  const other = path.join(dir, 'other.pptx');
  fs.writeFileSync(other, unlinked(2));
  fs.utimesSync(other, 1_700_000_000, 1_700_000_000);
  fs.renameSync(other, file);
  const { size, mtimeMs } = fs.statSync(file);
  assert.deepEqual([size, mtimeMs], [archive.fileSize, archive.sourceIdentity.mtimeMs]);
  await assert.rejects(rewriteLinksToStream(archive, file, {}, writer), /source_changed/);
  assert.equal(writes, 0);
});

test('rewriteLinksToStream does not hold the rewritten slides of a deck in memory', async t => {
  const MIB = 1024 * 1024, SLIDES = 24, dir = tempDir(t), file = path.join(dir, 'd.pptx');
  // A prefix this long is where V8 shares, rather than copies, parsed text.
  const prefix = 'officeRelationships', text = 'a'.repeat(MIB);
  const entries = [deckEntries()[0]];
  for (let i = 0; i < SLIDES; i += 1) {
    entries.push({ name: `ppt/slides/slide${i}.xml`, data: `<p:sld xmlns:p="urn:p" xmlns:a="${DRAWING}" xmlns:${prefix}="${OFFICE}"><a:blip ${prefix}:link="rId1"/><a:t>${text}</a:t></p:sld>` },
      { name: `ppt/slides/_rels/slide${i}.xml.rels`, data: rels(rel('rId1', `${OFFICE}/image`, 'file:///assets/a.png')) });
  }
  const source = buildZip(entries), options = { portablePictures: true, pictureData: { '/assets/a.png': PNG } };
  fs.writeFileSync(file, source);
  const expected = rewriteLinks(source, file, REPLACEMENTS, options);
  const archive = await openZipArchiveAsync(file, { strictOpc: true });
  t.after(() => archive.close());

  require('node:v8').setFlagsFromString('--expose-gc');
  const gc = require('node:vm').runInNewContext('gc');
  const held = () => { gc(); gc(); const usage = process.memoryUsage(); return usage.heapUsed + usage.arrayBuffers; };
  const chunks = [];
  let before = null, atFirstWrite = null;
  before = held();
  await rewriteLinksToStream(archive, file, REPLACEMENTS, chunk => { atFirstWrite ??= held(); chunks.push(Buffer.from(chunk)); }, options);
  assert.ok(atFirstWrite - before < 6 * MIB, `the plan for ${SLIDES} MiB of slides held ${((atFirstWrite - before) / MIB).toFixed(1)} MiB`);
  assert.equal(Buffer.compare(Buffer.concat(chunks), expected), 0);
});

test('rewriteLinksToStream refuses a plan over its memory limit before writing', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx'), target = 'a'.repeat(4_000_000);
  fs.writeFileSync(file, buildZip(Array.from({ length: 17 }, (_, i) => ({ name: `ppt/slides/_rels/slide${i}.xml.rels`, data: rels(rel('rId1', `${OFFICE}/image`, 'file:///assets/a.png')) }))));
  const archive = await openZipArchiveAsync(file);
  t.after(() => archive.close());
  let writes = 0;
  await assert.rejects(rewriteLinksToStream(archive, file, { '/assets/a.png': target }, () => { writes += 1; }), /rewrite_plan_too_large/);
  assert.equal(writes, 0);
});

test('added pictures and the content types part count towards the plan limit before they are built', async t => {
  const MIB = 1024 * 1024, dir = tempDir(t), file = path.join(dir, 'd.pptx');
  const entries = typesSize => {
    const [types, ...rest] = deckEntries(), [head, tail] = types.data.split('<Default');
    const data = `${head}<!--${'a'.repeat(typesSize - types.data.length - 7)}--><Default${tail}`;
    for (let i = 0; i < 16; i += 1) rest.push({ name: `ppt/slides/_rels/movie${i}.xml.rels`, data: rels(rel('rId1', `${OFFICE}/video`, 'file:///assets/long.mov')) });
    return [{ ...types, data }, ...rest];
  };
  const options = { portablePictures: true, pictureData: { '/assets/a.png': PNG } };
  const realFrom = Buffer.from;
  t.after(() => { Buffer.from = realFrom; });
  // The relationship parts alone stay 2 MiB under the 64 MiB plan limit in the
  // first row; the second leaves no room for one more override in the part.
  for (const [typesSize, targetSize, refusal] of [
    [3 * MIB, 62 * MIB / 16, /rewrite_plan_too_large/],
    [4 * MIB - 50, 8, /relationship_part_too_large/],
    [3 * MIB, 8, null],
  ]) {
    const source = buildZip(entries(typesSize)), replacements = { ...REPLACEMENTS, '/assets/long.mov': 'm'.repeat(targetSize) };
    fs.writeFileSync(file, source);
    const archive = await openZipArchiveAsync(file, { strictOpc: true }), chunks = [];
    let typesBuilt = 0;
    Buffer.from = function from(value, ...rest) {
      if (typeof value === 'string' && value.includes('<Types ')) typesBuilt += 1;
      return Reflect.apply(realFrom, Buffer, [value, ...rest]);
    };
    const rewrite = rewriteLinksToStream(archive, file, replacements, chunk => { chunks.push(chunk); }, options);
    try {
      if (refusal) await assert.rejects(rewrite, refusal);
      else await rewrite;
    } finally {
      Buffer.from = realFrom;
      await archive.close();
    }
    assert.equal(typesBuilt, refusal ? 0 : 1);
    if (refusal) assert.equal(chunks.length, 0);
    else assert.equal(Buffer.compare(Buffer.concat(chunks), rewriteLinks(source, file, replacements, options)), 0);
  }
});

test('rewriteLinksToStream reads a deck once over whatever order its directory lists the entries in', async t => {
  const dir = tempDir(t), file = path.join(dir, 'd.pptx'), entries = deckEntries();
  for (let i = 0; i < 400; i += 1) entries.push({ name: `ppt/media/part${i}.bin`, data: Buffer.alloc(2000, i % 251), method: 0 });
  const realOpen = fs.promises.open;
  t.after(() => { fs.promises.open = realOpen; });
  for (const reverseDirectory of [false, true]) {
    const source = buildZip(entries, { reverseDirectory });
    fs.writeFileSync(file, source);
    const archive = await openZipArchiveAsync(file, { strictOpc: true });
    let bytes = 0;
    fs.promises.open = async (...args) => {
      const handle = await realOpen(...args), read = handle.read;
      handle.read = async (...readArgs) => { const result = await read.apply(handle, readArgs); bytes += result.bytesRead; return result; };
      return handle;
    };
    const chunks = [];
    await rewriteLinksToStream(archive, file, REPLACEMENTS, chunk => { chunks.push(Buffer.from(chunk)); });
    fs.promises.open = realOpen;
    await archive.close();
    assert.equal(Buffer.compare(Buffer.concat(chunks), rewriteLinks(source, file, REPLACEMENTS)), 0);
    assert.ok(bytes < source.length * 1.25, `reverse ${reverseDirectory}: read ${bytes} bytes of ${source.length}`);
  }
});

test('PowerPointParser reads .pptm like .pptx, finds media case-insensitively, and Quick Package inspects a deck once', async t => {
  const { packageMasterFile } = require('../parsers');
  const dir = tempDir(t), media = (name, fill) => ({ name, data: Buffer.alloc(800, fill) });
  const entries = [{ name: 'ppt/_rels/presentation.xml.rels', data: rels() }, media('PPT/Media/Sound1.M4A', 1), media('ppt/media/image1.bmp', 2)];
  for (const ext of ['.pptx', '.pptm']) {
    const file = path.join(dir, `deck${ext}`); fs.writeFileSync(file, buildZip(entries));
    const assets = await new PowerPointParser().extractAssets(file);
    assert.deepEqual(assets.map(asset => [asset.source, asset.zipPath]), [['pptx-embedded', 'PPT/Media/Sound1.M4A'], ['pptx-embedded', 'ppt/media/image1.bmp']]);
  }
  const real = PowerPointParser.prototype.extractAssets;
  let calls = 0;
  PowerPointParser.prototype.extractAssets = function counted(...args) { calls += 1; return real.apply(this, args); };
  t.after(() => { PowerPointParser.prototype.extractAssets = real; });
  const result = await packageMasterFile(path.join(dir, 'deck.pptx'), path.join(dir, 'out'));
  assert.equal(calls, 1);
  assert.equal(result.assetsCopied, 2);
  assert.deepEqual(result.assetsMissing, []);
});

// ---- Legacy .ppt ----

function record(type, body, version = 0) {
  const header = Buffer.alloc(8); header.writeUInt16LE(version, 0); header.writeUInt16LE(type, 2); header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
const container = (type, ...children) => record(type, Buffer.concat(children), 0x0f);
const cstring = text => record(0x0fba, Buffer.from(text, 'utf16le'));

// Version 3 compound file. Sectors: 0 FAT, 1 directory, 2 miniFAT, 3.. data.
// The document goes to the mini stream when it is shorter than 4096 bytes.
function buildPpt(document) {
  const END = 0xfffffffe, mini = document.length < 4096;
  const dataSectors = Math.ceil(document.length / 512), file = Buffer.alloc(512 * (4 + dataSectors));
  const fatAt = 512, directoryAt = 1024, miniFatAt = 1536, dataAt = 2048;
  Buffer.from('d0cf11e0a1b11ae1', 'hex').copy(file);
  file.writeUInt16LE(0x3e, 24); file.writeUInt16LE(3, 26); file.writeUInt16LE(0xfffe, 28); file.writeUInt16LE(9, 30); file.writeUInt16LE(6, 32);
  file.writeUInt32LE(1, 44); file.writeUInt32LE(1, 48); file.writeUInt32LE(4096, 56);
  file.writeUInt32LE(mini ? 2 : END, 60); file.writeUInt32LE(mini ? 1 : 0, 64); file.writeUInt32LE(END, 68);
  file.fill(0xff, 76, directoryAt); file.writeUInt32LE(0, 76);
  file.writeUInt32LE(0xfffffffd, fatAt); file.writeUInt32LE(END, fatAt + 4); file.writeUInt32LE(END, fatAt + 8);
  for (let i = 0; i < dataSectors; i += 1) file.writeUInt32LE(i + 1 < dataSectors ? 4 + i : END, fatAt + (3 + i) * 4);
  const entry = (id, name, type, child, start, size) => {
    const at = directoryAt + id * 128; file.write(name, at, 'utf16le'); file.writeUInt16LE((name.length + 1) * 2, at + 64);
    file[at + 66] = type; file.fill(0xff, at + 68, at + 80); file.writeUInt32LE(child, at + 76); file.writeUInt32LE(start, at + 116); file.writeUInt32LE(size, at + 120);
  };
  entry(0, 'Root Entry', 5, 1, mini ? 3 : END, mini ? dataSectors * 512 : 0);
  entry(1, 'PowerPoint Document', 2, 0xffffffff, mini ? 0 : 3, document.length);
  if (mini) {
    file.fill(0xff, miniFatAt, dataAt);
    const count = Math.ceil(document.length / 64);
    for (let i = 0; i < count; i += 1) file.writeUInt32LE(i + 1 < count ? i + 1 : END, miniFatAt + i * 4);
  }
  document.copy(file, dataAt);
  return file;
}
// The same compound file with 110 FAT sectors, one more than the header lists,
// so the last is found through a DIFAT sector. Sectors: 0-109 FAT, 110 DIFAT,
// 111 directory, 112.. data, then free sectors.
const DIFAT_AT = 512 * 111;
function buildDifatPpt(document) {
  const source = buildPpt(document), file = Buffer.alloc(512 * 13_901), dataSectors = source.length / 512 - 4;
  source.copy(file, 0, 0, 512);
  file.writeUInt32LE(110, 44); file.writeUInt32LE(111, 48); file.writeUInt32LE(110, 68); file.writeUInt32LE(1, 72);
  for (let i = 0; i < 109; i += 1) file.writeUInt32LE(i, 76 + i * 4);
  file.fill(0xff, 512, DIFAT_AT + 512);
  const fat = (sector, next) => file.writeUInt32LE(next, 512 + sector * 4);
  for (let i = 0; i < 110; i += 1) fat(i, 0xfffffffd);
  fat(110, 0xfffffffc); fat(111, 0xfffffffe);
  for (let i = 0; i < dataSectors; i += 1) fat(112 + i, i + 1 < dataSectors ? 113 + i : 0xfffffffe);
  file.writeUInt32LE(109, DIFAT_AT); file.writeUInt32LE(0xfffffffe, DIFAT_AT + 508);
  source.copy(file, 512 * 112, 1024, 1536); file.writeUInt32LE(112, 512 * 112 + 128 + 116);
  source.copy(file, 512 * 113, 2048);
  return file;
}
const PPT_DOCUMENT = container(0x03e8,
  container(0x0409,
    container(0x1006, container(0x1005, record(0x1004, Buffer.alloc(8)), cstring('/Users/synthetic/Üñí #1 100%.mov'))),
    container(0x1010, cstring('sound.wav')),
    container(0x1005, cstring('C:\\clips\\a.avi')),
    container(0x0fd7, cstring('friendly'), cstring('/Users/synthetic/hyperlink.png'))),
  cstring('file:///Volumes/synthetic/pic%201.png'),
  cstring('/Users/synthetic/clip-notes and text'),
  cstring('see other.png'));

test('legacy .ppt: CString media links are read from regular and mini streams; hyperlinks and plain text are not links', async t => {
  const dir = tempDir(t), file = path.join(dir, 'old.ppt');
  for (const document of [PPT_DOCUMENT, Buffer.concat([record(0x0fa8, Buffer.alloc(9001, 0x41)), PPT_DOCUMENT])]) {
    fs.writeFileSync(file, buildPpt(document));
    const unresolved = [];
    assert.deepEqual(await inspectLegacyPowerPointLinks(file, { onUnresolvedLink: text => unresolved.push(text) }),
      ['/Users/synthetic/Üñí #1 100%.mov', path.join(dir, 'sound.wav'), '/Volumes/synthetic/pic 1.png']);
    assert.deepEqual(unresolved, ['C:\\clips\\a.avi']);
    // Quick Package keeps returning no links for .ppt.
    assert.deepEqual(await new PowerPointParser().extractAssets(file), []);
  }
  fs.writeFileSync(file, 'not a compound file');
  assert.equal(await inspectLegacyPowerPointLinks(file), null);
});

test('legacy .ppt: cyclic, truncated and corrupt containers are refused without looping', async t => {
  const dir = tempDir(t), file = path.join(dir, 'bad.ppt');
  const large = buildPpt(Buffer.concat([record(0x0fa8, Buffer.alloc(9001, 0x41)), PPT_DOCUMENT])), small = buildPpt(PPT_DOCUMENT);
  const patch = (source, edit) => { const copy = Buffer.from(source); edit(copy); return copy; };
  const single = buildPpt(cstring('/Users/synthetic/a.png')), difat = buildDifatPpt(Buffer.concat([record(0x0fa8, Buffer.alloc(9001, 0x41)), PPT_DOCUMENT]));
  const lastFat = 512 + (large.length / 512 - 2) * 4, lastMini = 1536 + (Math.ceil(PPT_DOCUMENT.length / 64) - 1) * 4;
  const rows = {
    'FAT self-cycle': patch(large, b => b.writeUInt32LE(5, 512 + 5 * 4)),
    'FAT back-cycle': patch(large, b => b.writeUInt32LE(3, 512 + 6 * 4)),
    'directory cycle': patch(large, b => b.writeUInt32LE(1, 512 + 4)),
    'miniFAT cycle': patch(small, b => b.writeUInt32LE(0, 1536 + 4)),
    'last FAT pointer back to the first sector': patch(large, b => b.writeUInt32LE(3, lastFat)),
    'last FAT pointer to a free sector': patch(large, b => b.writeUInt32LE(0xffffffff, lastFat)),
    'last miniFAT pointer back to the first sector': patch(small, b => b.writeUInt32LE(0, lastMini)),
    'one-sector miniFAT self-cycle': patch(single, b => b.writeUInt32LE(0, 1536)),
    'DIFAT self-cycle': patch(difat, b => b.writeUInt32LE(110, DIFAT_AT + 508)),
    'DIFAT pointer to a free sector': patch(difat, b => b.writeUInt32LE(0xffffffff, DIFAT_AT + 508)),
    'sibling cycle': patch(large, b => { b.write('X', 1024 + 128, 'utf16le'); b.writeUInt32LE(1, 1024 + 128 + 68); }),
    'stream size past the file': patch(large, b => b.writeUInt32LE(0x7fffffff, 1024 + 128 + 120)),
    'truncated file': large.subarray(0, 5000),
    'record past its parent': buildPpt(Buffer.from(PPT_DOCUMENT).fill(0xff, 12, 16)),
    'record nesting': buildPpt(Array.from({ length: 80 }).reduce(body => container(0x03e8, body), Buffer.alloc(0))),
  };
  for (const [label, bytes] of Object.entries(rows)) {
    fs.writeFileSync(file, bytes);
    await assert.rejects(inspectLegacyPowerPointLinks(file), error => error.code === 'legacy_presentation_invalid', label);
  }
  // The unpatched files are valid, as is a stream with a spare sector.
  const spare = patch(Buffer.concat([large, Buffer.alloc(512)]), b => { b.writeUInt32LE(large.length / 512 - 1, lastFat); b.writeUInt32LE(0xfffffffe, lastFat + 4); });
  for (const [bytes, count] of [[large, 3], [small, 3], [single, 1], [difat, 3], [spare, 3]]) {
    fs.writeFileSync(file, bytes);
    assert.equal((await inspectLegacyPowerPointLinks(file)).length, count);
  }
});
