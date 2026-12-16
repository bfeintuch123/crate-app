'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { PremiereParser } = require('../parsers/premiere');
const budgets = require('../parsers/admission-budgets');

function project(t, content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-prproj-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'edit.prproj');
  fs.writeFileSync(file, content);
  return file;
}

const chunk = 256 * 1024;
for (const gzip of [false, true]) {
  test(`Premiere ${gzip ? 'gzip' : 'plain'} carries split tags, roots, UTF-8 and entities`, async t => {
    const pieces = [];
    for (const [left, right] of [
      ['<ActualMediaFi', 'lePath>/Users/Test/a.mov</ActualMediaFilePath>'],
      ['<FilePath>/Users/Test/b.otf</Fil', 'ePath>'],
      ['<Link>/Vol', 'umes/Drive/c.r3d</Link>'],
      ['<RelativePath>media\\A&am', 'p;#38;B.exr</RelativePath>'],
      ['<Link>/Users/Test/d', 'é.webp</Link>'],
    ]) {
      const value = Buffer.from(left + right);
      const split = left.endsWith('/d') ? left.length + 1 : left.length;
      pieces.push(Buffer.alloc(chunk - split, 32), value, Buffer.alloc(chunk - value.length + split, 32));
    }
    const xml = Buffer.concat(pieces);
    const file = project(t, gzip ? zlib.gzipSync(xml) : xml);
    const parser = new PremiereParser();
    const relative = path.join(path.dirname(file), 'media', 'A&#38;B.exr');
    parser.isUserPath = p => p === relative || /^\/(Users|Volumes)\//.test(p);
    parser.fileExists = p => p === relative;
    assert.deepEqual(await parser.extractAssets(file), [
      { path: '/Users/Test/a.mov', source: 'prproj-mediapath', exists: false },
      { path: '/Users/Test/b.otf', source: 'prproj-filepath', exists: false },
      { path: relative, source: 'prproj-relativepath', exists: true },
      { path: '/Volumes/Drive/c.r3d', source: 'prproj-generic', exists: false },
      { path: '/Users/Test/dé.webp', source: 'prproj-generic', exists: false },
    ]);
  });
}

test('specific Premiere tags own their values, highest priority wins and existence is per call', async t => {
  const tags = ['Link', 'FilePath', 'ActualMediaFilePath'];
  const file = project(t, tags.map(tag => `<${tag}>/Users/Test/A&amp;B.mov</${tag}>`).join(''));
  const parser = new PremiereParser();
  const checks = t.mock.method(parser, 'fileExists', () => false);
  const append = t.mock.method(parser, 'appendAsset');
  for (let i = 1; i <= 2; i++) {
    assert.deepEqual(await parser.extractAssets(file), [
      { path: '/Users/Test/A&B.mov', source: 'prproj-mediapath', exists: false },
    ]);
    assert.equal(checks.mock.callCount(), i);
    assert.equal(append.mock.callCount(), 3 * i);
  }
});

test('Premiere keeps linked fonts and pro media, omits cache, previews and invalid relative paths', async t => {
  const fonts = ['otf', 'ttf', 'ttc', 'otc'];
  const media = 'r3d braw ari exr dpx aep aet mogrt sesx cube look 3dl srt vtt c4d heic webp psb'.split(' ');
  const xml = [...fonts, 'cfa', 'PEK', 'ims', 'McDb', 'prv'].map(ext =>
    `<FilePath>/Users/Test/item.${ext}</FilePath>`).join('') +
    media.map(ext => `<Other>/Volumes/Test/item.${ext}</Other>`).join('') +
    ['', '.', 'media/..', 'bad&#10;path', '/System/Test.mov'].map(p =>
      `<RelativePath>${p}</RelativePath>`).join('');
  const parser = new PremiereParser();
  parser.fileExists = () => false;
  assert.deepEqual((await parser.extractAssets(project(t, xml))).map(a => a.path), [
    ...fonts.map(ext => '/Users/Test/item.' + ext),
    ...media.map(ext => '/Volumes/Test/item.' + ext),
  ]);
});

test('malformed gzip retries from byte zero on the same Premiere descriptor', async t => {
  const file = project(t, Buffer.concat([
    Buffer.from([0x1f, 0x8b]), Buffer.from('<FilePath>/Users/Test/legacy.mov</FilePath>'),
  ]));
  const streams = t.mock.method(fs, 'createReadStream');
  const opens = t.mock.method(fs, 'openSync');
  const parser = new PremiereParser();
  parser.fileExists = () => true;
  assert.deepEqual(await parser.extractAssets(file), [
    { path: '/Users/Test/legacy.mov', source: 'prproj-filepath', exists: true },
  ]);
  assert.equal(opens.mock.callCount(), 1);
  assert.equal(streams.mock.callCount(), 2);
  assert.throws(() => fs.fstatSync(opens.mock.calls[0].result), { code: 'EBADF' });
  for (const call of streams.mock.calls) {
    assert.equal(call.arguments[1].fd, opens.mock.calls[0].result);
    assert.equal(call.arguments[1].start, 0);
  }
});

// Load a private parser with small byte limits to exercise real stream counters
// using ordinary XML. Restore both modules before doing asynchronous work.
function parserWithLimits(limits) {
  const id = require.resolve('../parsers/premiere');
  const original = require.cache[id];
  const saved = budgets.ADMISSION_LIMITS;
  try {
    budgets.ADMISSION_LIMITS = { ...saved, ...limits };
    delete require.cache[id];
    return new (require(id).PremiereParser)();
  } finally {
    budgets.ADMISSION_LIMITS = saved;
    require.cache[id] = original;
  }
}

test('Premiere enforces cumulative inflated bytes without retrying an admission error', async t => {
  const file = project(t, zlib.gzipSync('<Project>' + ' '.repeat(chunk) + '</Project>'));
  const parser = parserWithLimits({ premiereDecompressedBytes: chunk });
  const streams = t.mock.method(fs, 'createReadStream');
  await assert.rejects(parser.extractAssets(file), budgets.isParserAdmissionError);
  assert.equal(streams.mock.callCount(), 1);
  assert.ok(streams.mock.calls[0].result.destroyed);
  assert.throws(() => fs.fstatSync(streams.mock.calls[0].arguments[1].fd), { code: 'EBADF' });
});

test('Premiere counts raw bytes when a plain project grows after fstat', async t => {
  const file = project(t, ' '.repeat(chunk));
  const parser = parserWithLimits({ localParserFileBytes: chunk });
  const openStream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args) => {
    fs.appendFileSync(file, '<Project/>');
    return openStream(...args);
  });
  await assert.rejects(parser.extractAssets(file), budgets.isParserAdmissionError);
});

test('Premiere bounds an unfinished path across reads', async t => {
  const file = project(t, ' '.repeat(chunk - 20) + '<FilePath>' +
    'a'.repeat(budgets.ADMISSION_LIMITS.parserReferencePathBytes + 1));
  await assert.rejects(new PremiereParser().extractAssets(file), budgets.isParserAdmissionError);
});

test('Premiere counts compressed growth before gunzip and never retries it as plain XML', async t => {
  const compressed = zlib.gzipSync('<Project/>');
  const file = project(t, compressed);
  const parser = parserWithLimits({ premiereCompressedBytes: compressed.length });
  const openStream = fs.createReadStream;
  const streams = t.mock.method(fs, 'createReadStream', (...args) => {
    fs.appendFileSync(file, zlib.gzipSync('<More/>'));
    return openStream(...args);
  });
  await assert.rejects(parser.extractAssets(file), budgets.isParserAdmissionError);
  assert.equal(streams.mock.callCount(), 1);
});
