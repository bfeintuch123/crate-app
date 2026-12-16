'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { AfterEffectsParser, getParserInfo } = require('../parsers');
const { isParserAdmissionError } = require('../parsers/admission-budgets');

function project(t, data, extension = '.aep') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-rifx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'project' + extension);
  fs.writeFileSync(file, data);
  return file;
}

function chunk(id, data) {
  const header = Buffer.alloc(8);
  header.write(id);
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data, Buffer.alloc(data.length & 1)]);
}

function list(type, ...children) {
  return chunk('LIST', Buffer.concat([Buffer.from(type), ...children]));
}

function egg(...children) {
  return chunk('RIFX', Buffer.concat([Buffer.from('Egg!'), ...children]));
}

function alas(fullpath) {
  return chunk('alas', Buffer.from(JSON.stringify({ fullpath }) + '\0\0'));
}

function alias(target, mount, version = 2) {
  function field(tag, value) {
    const data = Buffer.from(value);
    const header = Buffer.alloc(4);
    header.writeUInt16BE(tag);
    header.writeUInt16BE(data.length, 2);
    return Buffer.concat([header, data, Buffer.alloc(data.length & 1)]);
  }
  const data = Buffer.concat([
    Buffer.alloc(version === 2 ? 150 : 54),
    field(18, target), field(19, mount), field(0xffff, ''),
  ]);
  data.writeUInt16BE(data.length, 4);
  data.writeUInt16BE(version, 6);
  return chunk('alis', data);
}

test('After Effects registry enables projects and templates, leaving Figma unchanged', () => {
  for (const ext of ['.aep', '.aet']) assert.equal(getParserInfo(ext).implemented, true);
  assert.equal(getParserInfo('.fig').implemented, false);
});

test('Egg! descends through footage lists, decodes JSON and checks each path once', async t => {
  const paths = ['c4d', 'r3d', 'mogrt', 'cube', 'json', 'aep', 'aet', 'aepx']
    .map(ext => "/Volumes/Studio/Jo's café." + ext);
  const escaped = chunk('alas', Buffer.from('{"fullpath":"/Users/Test/\\u0041.mov"}\0'));
  const data = list('Fold', list('Item',
    list('Pin ', list('Als2', ...paths.map(alas))),
    list('Prxy', list('Sfdr', escaped, alas(paths[0])))));
  const file = project(t, egg(data), '.aet');
  const parser = new AfterEffectsParser();
  const checks = t.mock.method(parser, 'fileExists', p => p === paths[0]);
  assert.deepEqual(await parser.extractAssets(file), [
    ...paths.map((p, i) => ({ path: p, source: i < 5 ? 'aep-alas' : 'aep-project-ref', exists: i === 0 })),
    { path: '/Users/Test/A.mov', source: 'aep-alas', exists: false },
  ]);
  assert.equal(checks.mock.callCount(), paths.length + 1);
});

test('Egg! seeks past layer, queue and unknown lists without reading their contents', async t => {
  const skipped = ['Layr', 'RQue', 'Othr'].map(type =>
    list(type, alas('/Users/Test/output.mov'), chunk('Data', Buffer.alloc(4096))));
  const file = project(t, egg(...skipped, alas('/Users/Test/input.mov')));
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  const reads = t.mock.method(fs, 'readSync');
  assert.deepEqual((await parser.extractAssets(file)).map(a => a.path), ['/Users/Test/input.mov']);
  let offset = 12;
  for (const item of skipped) {
    for (const call of reads.mock.calls) {
      const [, , , size, start] = call.arguments;
      assert.ok(start + size <= offset + 12 || start >= offset + item.length);
    }
    offset += item.length;
  }
});

test('Als2 prefers JSON in either order and resolves padded v2 and v3 POSIX aliases', async t => {
  const old = alias('old.mov', '/Volumes/Work');
  const current = alas('/Users/Test/new.mov');
  const file = project(t, egg(
    list('Als2', old, current), list('Als2', current, old),
    list('Als2', alias('/shot.mov', '/Volumes/Work')),
    list('Als2', alias('Users/Test/plate.exr', '/', 3)),
    list('Als2', alias('/Volumes/Work/nested.aep', '/Volumes/Work')),
  ));
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  assert.deepEqual(await parser.extractAssets(file), [
    { path: '/Users/Test/new.mov', source: 'aep-alas', exists: false },
    { path: '/Volumes/Work/shot.mov', source: 'aep-alis', exists: false },
    { path: '/Users/Test/plate.exr', source: 'aep-alis', exists: false },
    { path: '/Volumes/Work/nested.aep', source: 'aep-project-ref', exists: false },
  ]);
});

test('Als2 reads a final odd alas without child padding and preserves the next sibling', async t => {
  const clip = alas('/Users/Test/clip.mov');
  assert.equal(clip.readUInt32BE(4) & 1, 1);
  const file = project(t, egg(list('Als2', clip.subarray(0, -1)), alas('/Users/Test/next.mov')));
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  assert.deepEqual((await parser.extractAssets(file)).map(a => a.path),
    ['/Users/Test/clip.mov', '/Users/Test/next.mov']);
});

test('Als2 falls back to alis in either order when alas has no usable path', async t => {
  const invalid = [
    chunk('alas', Buffer.alloc(0)), chunk('alas', Buffer.from('{"fullpath":')),
    chunk('alas', Buffer.alloc(1024 * 1024 + 1)), alas(undefined), alas('relative.mov'),
    alas('/System/clip.mov'),
  ];
  const lists = invalid.map((record, i) => {
    const binary = alias(`clip${i}.mov`, '/Volumes/Work');
    return i % 2 ? list('Als2', binary, record) : list('Als2', record, binary);
  });
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  assert.deepEqual(await parser.extractAssets(project(t, egg(...lists))), invalid.map((_, i) => ({
    path: `/Volumes/Work/clip${i}.mov`, source: 'aep-alis', exists: false,
  })));
});

test('Egg! checks fullpath and skips self references before checking existence', async t => {
  const file = project(t, '');
  fs.writeFileSync(file, egg(...[file, null, 12, 'relative.mov', '/System/file.mov',
    '/Users/Test/x\0.mov', '/Users/Test/y\n.mov'].map(alas)));
  const parser = new AfterEffectsParser();
  const checks = t.mock.method(parser, 'fileExists', () => false);
  assert.deepEqual(await parser.extractAssets(file), []);
  assert.equal(checks.mock.callCount(), 0);
});

test('Egg! rejects ambiguous roots, parent segments and self links before checking existence', async t => {
  const file = project(t, '');
  const rejected = [
    '//System/Synthetic/a.png', '//Library/Synthetic/b.png', '/',
    '/Users/designer/../System/Synthetic/a.png', '/Users/designer/footage/..',
    '/./System/Synthetic/c.png', path.dirname(file) + '/./project.aep',
  ];
  fs.writeFileSync(file, egg(
    ...rejected.flatMap(p => [alas(p), alias(p, '/'), alias(p, '')]),
    alias('../Library/Synthetic/b.png', '/Users/designer'),
    alias('clip.mov', '//Volumes/Synthetic'),
    alias('clip.mov', '/Volumes/Edit/../Synthetic'),
  ));
  const parser = new AfterEffectsParser();
  const checks = t.mock.method(parser, 'fileExists', () => false);
  assert.deepEqual(await parser.extractAssets(file), []);
  assert.equal(checks.mock.callCount(), 0);
});

test('Als2 keeps a valid binary fallback when JSON path validation fails', async t => {
  const file = project(t, egg(
    list('Als2', alas('//System/Synthetic/a.png'), alias('clips/shot.mov', '/Volumes/Edit')),
    list('Als2', alias('nested.aep', '/Volumes/Edit'), alas('/Users/designer/../clip.mov')),
  ));
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  assert.deepEqual(await parser.extractAssets(file), [
    { path: '/Volumes/Edit/clips/shot.mov', source: 'aep-alis', exists: false },
    { path: '/Volumes/Edit/nested.aep', source: 'aep-project-ref', exists: false },
  ]);
});

test('root aliases accept both relative and absolute user paths', async t => {
  const clip = '/Users/designer/footage/clip.mov';
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  for (const target of [clip.slice(1), clip]) {
    const file = project(t, egg(alias(target, '/')));
    assert.deepEqual(await parser.extractAssets(file), [
      { path: clip, source: 'aep-alis', exists: false },
    ]);
  }
});

test('Egg! uses the normalized path for filtering, existence caching and output', async t => {
  const file = project(t, '');
  const dir = path.dirname(file);
  const media = path.join(dir, 'footage', 'clip.mov');
  fs.mkdirSync(path.dirname(media));
  fs.writeFileSync(media, 'synthetic media');
  fs.writeFileSync(file, egg(alas(dir + '/footage/./clip.mov'), alias('clip.mov', dir + '/./footage')));
  const parser = new AfterEffectsParser();
  // Admit only the synthetic file, including on Macs with a private temp directory.
  const filter = t.mock.method(parser, 'isUserPath', p => p === media);
  const checks = t.mock.method(parser, 'fileExists');
  assert.deepEqual(await parser.extractAssets(file), [
    { path: media, source: 'aep-alas', exists: true },
  ]);
  assert.deepEqual(filter.mock.calls.map(call => call.arguments[0]), [media, media]);
  assert.equal(checks.mock.callCount(), 1);
});

test('Egg! respects parent boundaries, truncated records and odd padding', async t => {
  const clip = alas('/Users/Test/clip.mov');
  const odd = chunk('Data', Buffer.from('abc'));
  const truncated = alias('short.mov', '/Volumes/Test').subarray(8, 162);
  const file = project(t, egg(
    list('Fold', clip.subarray(0, 12)), list('Item', odd.subarray(0, -1)),
    chunk('alis', truncated), chunk('alas', Buffer.from('{"fullpath":')),
    odd, clip, Buffer.alloc(3),
  ));
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  assert.deepEqual((await parser.extractAssets(file)).map(a => a.path), ['/Users/Test/clip.mov']);
  fs.writeFileSync(file, egg(clip).subarray(0, -1));
  assert.deepEqual(await parser.extractAssets(file), []);
});

test('Egg! stops at the nesting budget even after seeing a valid reference', async t => {
  let item = list('Item');
  for (let i = 0; i < 64; i++) item = list('Fold', item);
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  await assert.rejects(parser.extractAssets(project(t, egg(alas('/Users/Test/ok.mov'), item))),
    isParserAdmissionError);
});

test('FaFX and plain text retain legacy media and project sources', async t => {
  const text = Buffer.from('/Users/Test/clip.mov\0/Users/Test/clip.mov\0/Volumes/Drive/comp.aep\0');
  const fafx = chunk('RIFX', Buffer.concat([Buffer.from('FaFX'), chunk('Utf8', text)]));
  for (const data of [text, fafx]) {
    const parser = new AfterEffectsParser();
    const checks = t.mock.method(parser, 'fileExists', () => false);
    assert.deepEqual(await parser.extractAssets(project(t, data)), [
      { path: '/Users/Test/clip.mov', source: 'aep-regex', exists: false },
      { path: '/Volumes/Drive/comp.aep', source: 'aep-project-ref', exists: false },
    ]);
    assert.equal(checks.mock.callCount(), 2);
  }
});

test('After Effects closes the same descriptor on admission failure and skips oversized alias data', async t => {
  const large = chunk('alas', Buffer.alloc(1024 * 1024 + 1, 32));
  const file = project(t, egg(large, alas('/Users/Test/clip.mov')));
  const parser = new AfterEffectsParser();
  parser.fileExists = () => false;
  const reads = t.mock.method(fs, 'readSync');
  const opens = t.mock.method(fs, 'openSync');
  assert.deepEqual((await parser.extractAssets(file)).map(a => a.path), ['/Users/Test/clip.mov']);
  assert.equal(opens.mock.callCount(), 1);
  const fd = opens.mock.calls[0].result;
  for (const call of reads.mock.calls) {
    assert.equal(call.arguments[0], fd);
    assert.ok(call.arguments[3] < 1024);
  }
  assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
  await assert.rejects(parser.extractAssets(path.dirname(file)), isParserAdmissionError);
  assert.throws(() => fs.fstatSync(opens.mock.calls[1].result), { code: 'EBADF' });
});
