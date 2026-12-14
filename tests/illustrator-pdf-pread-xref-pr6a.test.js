'use strict';

const assert = require('./bounded-assert');
require('./native-helper-test-binary').ensureNativeHelperTestBinary();
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { AIParser } = require('../parsers/ai');
const { nativeHelper, NativeHelperClient, DEFAULT_BINARY_PATH } = require('../parsers/native-helper');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function saves() {
  const pending = new Map(), active = new Map(), starts = [], releases = new Map();
  const c = {
    scanOnSaveIllustratorTimers: pending, illustratorSaveScans: active, runningSaveScans: new Map(),
    scanOnSaveTimers: new Map(), scanOnSavePresentationTimers: new Map(),
    ILLUSTRATOR_SAVE_SCAN_DEBOUNCE_MS: 1500, clearTimeout() {}, setTimeout: fn => fn,
    normalizeTrackedFilePath: path.normalize, isBoundWatchingActivationCurrent: () => true,
    runScanOnOpen(_id, file, _token, op) {
      starts.push([file, op.id]);
      return new Promise(resolve => releases.set(op.id, resolve));
    },
  };
  const source = ['scheduleOwnedSaveScan', 'scheduleScanOnSaveIllustrator', 'cancelPendingSaveScans',
    'flushSaveScansForPackage', 'trackRunningSaveScan'].map(name => {
    const start = main.indexOf('function ' + name + '(');
    assert.ok(start >= 0);
    return main.slice(start, main.indexOf('\n}', start) + 2);
  });
  vm.runInNewContext(source.join('\n'), c);
  function save(id, file = 'a.ai', fire = true) {
    const promise = c.scheduleScanOnSaveIllustrator('p', file, null, { id, current: () => true });
    if (fire) pending.get('p:' + path.normalize(file)).timer();
    return promise;
  }
  return { save, starts, releases, c, sizes: () => [pending.size, active.size, c.runningSaveScans.size] };
}

test('Illustrator saves serialize by normalized file and package drains the replaceable tail', async () => {
  const { save, starts, releases, c, sizes } = saves();
  const first = save(1), replaced = save(2, './a.ai'), tail = save(3, 'a.ai', false), other = save(4, 'b.ai');
  await replaced;
  let done = false;
  const drain = c.flushSaveScansForPackage('p').then(() => { done = true; });
  assert.deepEqual(starts, [['a.ai', 1], ['b.ai', 4]]);
  releases.get(4)();
  await other;
  await tick();
  assert.equal(done, false);
  releases.get(1)();
  await first;
  await tick();
  assert.deepEqual(starts, [['a.ai', 1], ['b.ai', 4], ['a.ai', 3]]);
  assert.equal(done, false);
  releases.get(3)();
  await Promise.all([tail, drain]);
  assert.deepEqual(sizes(), [0, 0, 0]);
});

test('project stop/pause and global reset cancel pending and waiting Illustrator scans', async () => {
  for (const project of ['p', null]) {
    const { save, starts, releases, c, sizes } = saves();
    const first = save(1), waiting = save(2), pending = save(3, 'b.ai', false);
    c.cancelPendingSaveScans(project);
    await Promise.all([waiting, pending]);
    assert.deepEqual(sizes(), [0, 1, 1]);
    releases.get(1)();
    await Promise.all([first, c.flushSaveScansForPackage('p')]);
    assert.deepEqual(starts, [['a.ai', 1]]);
    assert.deepEqual(sizes(), [0, 0, 0]);
  }
});

test('a refresh during publication source preparation fences Illustrator scope and project writes', async () => {
  const start = main.indexOf('    const linkedSourceReceipt = (strictScan');
  const end = main.indexOf('    const result = mutateProject', start);
  assert.ok(start > 0 && end > start);
  let current = true;
  const writes = [];
  await vm.runInNewContext('(async () => {\n' + main.slice(start, end) + 'writes.push("project"); })()', {
    strictScan: true, prepareScanPublicationSource: async () => { current = false; },
    assertScanPublicationSource() {}, isCurrent: () => current, operation: null, projectId: 'p',
    filePath: 'a.ai', validPaths: [], admitIllustratorRelationshipPathsForProject() { writes.push('scope'); }, writes,
  });
  assert.deepEqual(writes, []);
});

function fixture(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-pr6a-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

test('AI and AIT bind native responses to the stable source, including failures and incomplete responses', async t => {
  const file = fixture(t, 'art.ait');
  assert.ok(AIParser.extensions.includes('.ait'));
  t.mock.method(nativeHelper, 'isAvailable', () => true);
  const parse = t.mock.method(nativeHelper, 'parsePdfAi');
  const extract = () => new AIParser().extractAssets(file);
  for (const change of ['replace', 'unlink', 'incomplete', 'wrong-receipt']) {
    fs.writeFileSync(file, 'old');
    parse.mock.mockImplementation(async () => {
      const stat = fs.lstatSync(file, { bigint: true });
      const sourceIdentity = { size: 3 };
      for (const key of ['dev', 'ino', 'mtimeNs', 'ctimeNs']) sourceIdentity[key] = String(stat[key]);
      if (change === 'wrong-receipt') sourceIdentity.mtimeNs = String(stat.mtimeNs + 1n);
      else if (change === 'unlink') fs.unlinkSync(file);
      else {
        fs.writeFileSync(file + '.tmp', 'new');
        fs.renameSync(file + '.tmp', file);
      }
      return { sourceIdentity, paths: ['/Users/synthetic/stale.png'], incomplete: change === 'incomplete' };
    });
    await assert.rejects(extract, { code: 'asset_baseline_source_changed' });
  }
});

test('AI preserves admission and helper failures and uses raw and XMP fallback for incomplete coverage', async t => {
  const file = fixture(t, 'art.ai');
  fs.writeFileSync(file, '/Users/synthetic/raw.png\n<stRef:filePath>file:///Volumes/Art/A%20B.svg</stRef:filePath>');
  t.mock.method(nativeHelper, 'isAvailable', () => true);
  const parse = t.mock.method(nativeHelper, 'parsePdfAi');
  const extract = () => new AIParser().extractAssets(file);
  for (const code of ['pdf_ai_too_large', 'pdf_ai_reference_limit', 'CRATE_PARSER_ADMISSION_LIMIT',
    'native_helper_busy', 'native_helper_timeout', 'asset_baseline_source_changed', 'pdf_ai_source_changed']) {
    parse.mock.mockImplementation(async () => {
      const error = new Error(code);
      if (code !== 'native_helper_timeout') error.code = code;
      throw error;
    });
    await assert.rejects(extract, err => (err.code || err.message) ===
      (['pdf_ai_too_large', 'pdf_ai_reference_limit'].includes(code) ? 'CRATE_PARSER_ADMISSION_LIMIT' : code));
  }
  parse.mock.mockImplementation(async () => ({ incomplete: true, sourceIdentity: { size: fs.statSync(file).size } }));
  const links = (await extract()).map(item => item.path);
  assert.ok(links.includes('/Users/synthetic/raw.png'));
  assert.ok(links.includes('/Volumes/Art/A B.svg'));
});

test('Swift PDF scanner uses bounded pread and preserves deterministic helper constraints', () => {
  const swift = fs.readFileSync(path.join(__dirname, '..', 'native/crate-helper/PdfAiParser.swift'), 'utf8');
  assert.match(swift, /Darwin\.pread\(/);
  assert.doesNotMatch(swift, /\.sync\s*(?:\{|\(execute:)|standardizedFileURL|Data\(count:\s*Int\(fileSize\)\)/);
});

function indexedPdf(predictor, hybrid = false) {
  const parts = [];
  const offsets = [0];
  let offset = 0;
  const append = value => {
    const bytes = Buffer.from(value);
    parts.push(bytes);
    offset += bytes.length;
  };
  append('%PDF-1.6\n');
  offsets[1] = offset;
  append('1 0 obj\n<< /Subtype /Image /Length 2 1 R >>\nstream\n');
  const pixels = Buffer.alloc(17 * 1024 * 1024, 40);
  pixels.write('\n/Users/synthetic/pixel-only.png\nendstream\n', 1024 * 1024);
  append(pixels);
  append('\nendstream\nendobj\n');
  offsets[2] = offset;
  append(`2 1 obj\n${pixels.length}\nendobj\n`);
  offsets[3] = offset;
  const hex = Buffer.from('\uFEFF/Volumes/Art/Épreuve.pdf', 'utf16le').swap16().toString('hex');
  const payload = zlib.deflateSync(Buffer.from(
    '4 0 << /Type /Filespec /F (\\057Users/synthetic/a\\(1\\).png) /UF <' + hex + '> ' +
    '/Desc (<stRef:filePath>file:///Volumes/Art/A%20B.svg</stRef:filePath>) >>'));
  append(`3 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${payload.length} >>\nstream\n`);
  append(payload);
  append('\nendstream\nendobj\n');
  if (hybrid) {
    // Only the supplement indexes ObjStm 3 and its compressed FileSpec 4.
    const supplement = offset;
    const rows = Buffer.alloc(14);
    rows[0] = 1;
    rows.writeUInt32BE(offsets[3], 1);
    rows[7] = 2;
    rows.writeUInt32BE(3, 8);
    const data = zlib.deflateSync(rows);
    append(`5 0 obj\n<< /Type /XRef /Size 6 /W [1 4 2] /Index [3 2] /Filter /FlateDecode /Length ${data.length} >>\nstream\n`);
    append(data);
    append('\nendstream\nendobj\n');
    const table = offset;
    append('xref\n0 6\n0000000000 65535 f \n');
    append(String(offsets[1]).padStart(10, '0') + ' 00000 n \n');
    append(String(offsets[2]).padStart(10, '0') + ' 00001 n \n');
    append('0000000000 00000 f \n'.repeat(2));
    append(String(supplement).padStart(10, '0') + ' 00000 n \n');
    append(`trailer\n<< /Size 6 /XRefStm ${supplement} >>\nstartxref\n${table}\n%%EOF\n`);
    return Buffer.concat(parts);
  }
  const classic = offset;
  append('xref\n0 4\n0000000000 65535 f \n');
  for (const id of [1, 2, 3]) append(String(offsets[id]).padStart(10, '0') + (id === 2 ? ' 00001 n \n' : ' 00000 n \n'));
  append(`trailer\n<< /Size 5 >>\nstartxref\n${classic}\n%%EOF\n`);
  if (predictor) {
    const xref = offset;
    // Leave the integer in the preceding classic section to exercise /Prev.
    const records = [[1, offsets[1], 0], [1, offsets[3], 0], [2, 3, 0], [1, xref, 0]];
    let previous = Buffer.alloc(7);
    const rows = records.map(([type, value, gen], index) => {
      const row = Buffer.alloc(7);
      row[0] = type;
      row.writeUInt32BE(value, 1);
      row.writeUInt16BE(gen, 5);
      const filter = predictor === 15 ? (index + 1) % 5 : predictor - 10;
      const encoded = Buffer.from([filter, ...row.map((byte, i) => {
        const a = row[i - 1] || 0, b = previous[i], c = previous[i - 1] || 0;
        const distances = [a, b, c].map(v => Math.abs(a + b - c - v));
        const paeth = [a, b, c][distances.indexOf(Math.min(...distances))];
        return byte - [0, a, b, Math.floor((a + b) / 2), paeth][filter];
      })]);
      previous = row;
      return encoded;
    });
    const data = zlib.deflateSync(Buffer.concat(rows));
    append(`5 0 obj\n<< /Type /XRef /Size 6 /Prev ${classic} /W [1 4 2] /Index [1 1 3 3] ` +
      `/Filter /FlateDecode /DecodeParms << /Columns 7 /Predictor ${predictor} >> /Length ${data.length} >>\nstream\n`);
    append(data);
    append(`\nendstream\nendobj\nstartxref\n${xref}\n%%EOF\n`);
  }
  return Buffer.concat(parts);
}

function flatePdf(streams, indexed) {
  const parts = [Buffer.from('%PDF-1.6\n')];
  let offset = parts[0].length;
  const rows = ['0000000000 65535 f \n'];
  for (const data of streams) {
    const open = Buffer.from(`${rows.length} 0 obj\n<< /Filter /FlateDecode /Length ${data.length} >>\nstream\n`);
    const close = Buffer.from('\nendstream\nendobj\n');
    rows.push(String(offset).padStart(10, '0') + ' 00000 n \n');
    parts.push(open, data, close);
    offset += open.length + data.length + close.length;
  }
  if (indexed) {
    parts.push(Buffer.from(`xref\n0 ${rows.length}\n${rows.join('')}trailer\n<< /Size ${rows.length} >>\nstartxref\n${offset}\n`));
  }
  return Buffer.concat([...parts, Buffer.from('%%EOF\n')]);
}

test('Swift PDF rolling windows and classic and PNG Up XRef streams resolve indirect image length and ObjStm links',
  { skip: process.platform !== 'darwin' || process.arch !== 'arm64' }, async t => {
    const client = new NativeHelperClient(DEFAULT_BINARY_PATH);
    t.after(() => client.shutdown());
    const file = fixture(t, 'synthetic.ai');
    const afterEmpty = '/Users/synthetic/after-empty.png';
    for (const indexed of [false, true]) {
      fs.writeFileSync(file, flatePdf([
        Buffer.alloc(0), Buffer.alloc(1), Buffer.alloc(2), zlib.deflateSync(Buffer.from(afterEmpty)),
      ], indexed));
      const result = await client.parsePdfAi(file, { decompressStreams: true });
      assert.equal(result.incomplete, false);
      assert.deepEqual(result.issues, []);
      assert.equal(result.compressedStreamsScanned, 1);
      assert.ok(result.paths.includes(afterEmpty));
    }

    const chunk = 2 * 1024 * 1024;
    const raw = Buffer.alloc(3 * chunk + 256);
    raw.write('/Users/synthetic/boundary.png', chunk - 4);
    raw.write('<stRef:filePath>file:///Volumes/Art/A%20B.svg</stRef:filePath>', chunk * 2 - 8);
    raw.write('LinkResourceURI="file:///Users/synthetic/C%20D.png"', chunk * 3 - 4);
    fs.writeFileSync(file, raw);
    const parsed = await client.parsePdfAi(file, { decompressStreams: false });
    assert.equal(parsed.sourceIdentity.size, raw.length);
    for (const link of ['/Users/synthetic/boundary.png', '/Volumes/Art/A B.svg', '/Users/synthetic/C D.png']) {
      assert.ok(parsed.paths.includes(link), link);
    }
    const nested = Buffer.alloc(chunk + 256);
    const disk = '/Volumes/External';
    nested.write(disk + '/Users/synthetic/inner.png', chunk - disk.length);
    fs.writeFileSync(file, nested);
    assert.deepEqual((await client.parsePdfAi(file, { decompressStreams: false })).paths,
      [disk + '/Users/synthetic/inner.png']);

    const tailLink = '/Users/synthetic/output-tail.png';
    const expanded = Buffer.from(' '.repeat(160 * 1024) + '\n' + tailLink);
    const compressed = zlib.deflateSync(expanded);
    assert.ok(compressed.length < 65536 && expanded.length > 65536);
    fs.writeFileSync(file, flatePdf([compressed], true));
    const drained = await client.parsePdfAi(file, { decompressStreams: true });
    assert.equal(drained.incomplete, false);
    assert.deepEqual(drained.issues, []);
    assert.ok(drained.paths.includes(tailLink));

    const header = '%PDF-1.6\n';
    const start = header.length;
    for (const [table, issue] of [
      [`xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 1 /Prev ${start} >>`, 'xref-cycle'],
      ['xref\n0 100001\n', 'xref-entry-limit'],
      ['xref\n1 1\n0000000001 00000 n \ntrailer\n<< /Size 2 >>', 'xref-object-mismatch'],
    ]) {
      fs.writeFileSync(file, `${header}${table}\nstartxref\n${start}\n%%EOF\n`);
      const invalid = await client.parsePdfAi(file);
      assert.equal(invalid.incomplete, true);
      assert.ok(invalid.issues.includes(issue));
    }
    fs.writeFileSync(file, indexedPdf(null, true));
    const hybrid = await client.parsePdfAi(file, { decompressStreams: true });
    assert.equal(hybrid.incomplete, false);
    assert.deepEqual(hybrid.issues, []);
    assert.equal(hybrid.compressedStreamsScanned, 1);
    assert.ok(hybrid.paths.includes('/Users/synthetic/a(1).png'));
    assert.equal(hybrid.paths.includes('/Users/synthetic/pixel-only.png'), false);

    for (const predictor of [null, 10, 11, 12, 13, 14, 15]) {
      fs.writeFileSync(file, indexedPdf(predictor));
      const result = await client.parsePdfAi(file, { decompressStreams: true });
      assert.deepEqual(result.issues, []);
      assert.equal(result.incomplete, false);
      assert.equal(result.paths.includes('/Users/synthetic/pixel-only.png'), false);
      for (const link of ['/Users/synthetic/a(1).png', '/Volumes/Art/Épreuve.pdf', '/Volumes/Art/A B.svg']) {
        assert.ok(result.paths.includes(link), link);
      }
    }
  });
