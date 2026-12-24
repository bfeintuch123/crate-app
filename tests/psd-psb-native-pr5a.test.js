'use strict';

const assert = require('./bounded-assert');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
require('./native-helper-test-binary').ensureNativeHelperTestBinary();
const { NativeHelperClient, nativeHelper, watcherNativeHelper, fseventsClient } = require('../parsers/native-helper');
const { inspectPsdLinkFraming, readNativePsd, parseWorkerPsd, sendPsdRecords, extractNativePsdSlice } = require('../parsers/add-files-psd-worker');
const { normalizePsdExternalPath } = require('../parsers/xml-path');
const { getParserInfo, getParser } = require('../parsers');
const { writePsdBuffer } = require('ag-psd');
const mainPath = path.resolve(__dirname, '../main.js');
const main = fs.readFileSync(mainPath, 'utf8');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const buffer = s => Buffer.from(s, 'latin1');
const join = (...parts) => Buffer.concat(parts);
const u16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const u64 = n => join(u32(0), u32(n));
const section = (data, wide = false) => join((wide ? u64 : u32)(data.length), data);
const padded = (data, width = 4) => join(data, Buffer.alloc((width - data.length % width) % width));
const unicode = text => join(u32(text.length), Buffer.from(text, 'utf16le').swap16());
const id = key => section(buffer(key));
const tagged = (key, data, wide, signature = '8BIM') => padded(join(buffer(signature + key), section(data, wide)));
const record = (type, data, open = null, version = 3, tail = Buffer.alloc(0)) => padded(section(join(buffer(type), u32(version), buffer('\x01A'),
  unicode('Inside.psb'), Buffer.alloc(8), u64(type === 'liFD' ? data.length : 0),
  Buffer.from([open ? 1 : 0]), open || Buffer.alloc(0), data,
  version >= 5 ? unicode('child') : Buffer.alloc(0), version >= 6 ? u64(0) : Buffer.alloc(0),
  version >= 7 ? Buffer.from([1]) : Buffer.alloc(0), tail), true));
const embedded = buffer('resource bytes');
function synthetic({ psb = true, extra = Buffer.alloc(0), width = 1, blocks, resources = Buffer.alloc(0) } = {}) {
  const layer = join(u16(1), u32(0), u32(0), u32(1), u32(width), u16(1), u16(0),
    psb ? u64(2) : u32(2), buffer('8BIMnorm'), Buffer.alloc(4), section(extra), u16(0));
  return join(buffer('8BPS'), u16(psb ? 2 : 1), Buffer.alloc(6), u16(3), u32(1), u32(1), u16(8), u16(3),
    u32(0), section(resources), section(join(section(padded(layer, 2), psb), u32(0),
      blocks || tagged('lnk2', record('liFD', embedded), psb)), psb), Buffer.alloc(5));
}

function fixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-psd-pr5a-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function identity(file) {
  const s = fs.lstatSync(file, { bigint: true });
  return { dev: String(s.dev), ino: String(s.ino), size: Number(s.size), mtimeNs: String(s.mtimeNs), ctimeNs: String(s.ctimeNs) };
}
function fn(name) {
  const start = main.search(new RegExp('\\n(?:async )?function ' + name + '\\('));
  assert.ok(start >= 0, name);
  return main.slice(start, main.indexOf('\n}\n', start) + 3);
}

test('Photoshop registry and watch sets admit PSB without expanding AI link admission', () => {
  for (const ext of ['.psd', '.PSB']) {
    assert.equal(getParserInfo(ext).implemented, true);
    assert.equal(getParser('source' + ext).constructor.name, 'PSDParser');
  }
  const sets = ['PRIMARY_DESIGN_EXTENSIONS', 'DESIGN_FILE_EXTENSIONS', 'SCAN_ON_OPEN_EXTENSIONS'].map(name => {
    const at = main.indexOf('const ' + name + ' = ');
    return main.slice(at, main.indexOf(';', at) + 1);
  });
  const flags = vm.runInNewContext([...sets, fn('isAdmissibleLinkedAssetExtension'),
    "[PRIMARY_DESIGN_EXTENSIONS.has('.psb'), SCAN_ON_OPEN_EXTENSIONS.has('.psb'), DESIGN_FILE_EXTENSIONS.has('.psb'), " +
    "isAdmissibleLinkedAssetExtension('.ai', '.psb'), isAdmissibleLinkedAssetExtension('.psb', '.psb')]"].join('\n'),
  { POWERPOINT_DOCUMENT_EXTENSIONS: new Set() });
  assert.deepEqual([...flags], [true, true, false, false, true]);
  assert.doesNotMatch(fn('extractLinkedAssetsPhotoshop'), /extractLinkedAssetsRegex/);
  for (const line of main.split('\n').filter(line => /const LINKABLE_EXT/.test(line))) assert.doesNotMatch(line, /\.ps[db]/);
});

test('PSB framing uses key widths under both signatures and bounds layer padding, channels and truncation', () => {
  const extra = join(u32(0), u32(0), Buffer.alloc(4), tagged('luni', buffer('ab')), tagged('lyid', u32(7)));
  for (const sig of ['8BIM', '8B64']) {
    const blocks = join(...['LMsk', 'Mt16', 'Mt32', 'Mtrn', 'Alph', 'FMsk', 'FEid', 'FXid', 'PxSD']
      .map(key => tagged(key, buffer('ab'), true, sig)), tagged('lnk2', record('liFD', embedded), true, sig));
    const bytes = synthetic({ blocks, extra });
    const facts = inspectPsdLinkFraming(bytes);
    assert.equal(facts.status, 'framed');
    assert.deepEqual(facts.records.map(item => item.type), ['liFD']);
    assert.ok(facts.keys.includes('lyid'));
    assert.equal(inspectPsdLinkFraming(bytes.subarray(0, bytes.length - 10)).status, 'incomplete');
    bytes.writeUInt32BE(1, bytes.indexOf('lnk2') + 4);
    assert.equal(inspectPsdLinkFraming(bytes).status, 'incomplete');
  }
  for (const psb of [true, false]) assert.equal(inspectPsdLinkFraming(synthetic({ psb })).status, 'framed');
});

test('Quick Package follows moved CC links for both formats and ignores paths planted in pixels', async t => {
  const dir = fixture(t);
  const asset = path.join(dir, 'Living room.png');
  fs.writeFileSync(asset, 'asset');
  for (const psb of [false, true]) {
    const file = path.join(dir, psb ? 'layout.psb' : 'layout.psd');
    const bytes = writePsdBuffer({ width: 1, height: 1, linkedFiles: [{
      id: '11111111-1111-4111-8111-111111111111', name: 'Living room.png', childDocumentID: '',
      linkedFile: { fullPath: 'file:////Users/missing/old.png', originalPath: '', relativePath: 'Living room.png' },
    }] }, { psb });
    fs.writeFileSync(file, join(bytes, buffer('/Users/synthetic/hidden.png')));
    const parser = getParser(file);
    parser.isUserPath = () => true;
    assert.deepEqual((await parser.extractAssets(file)).map(row => row.path), [asset]);
  }
});

test('Quick Package rejects a Photoshop source that disappears during a native read', async t => {
  const file = path.join(fixture(t), 'changed.psb');
  fs.writeFileSync(file, synthetic());
  t.mock.method(nativeHelper, 'isAvailable', () => true);
  t.mock.method(nativeHelper, 'parsePsd', async () => {
    const sourceIdentity = identity(file);
    fs.unlinkSync(file);
    return { sourceIdentity, linkedPaths: [], mediaPaths: [] };
  });
  await assert.rejects(getParser(file).extractAssets(file), { code: 'asset_baseline_source_changed' });
});

test('one heavy request runs at a time with a finite FIFO, independent light calls and clean shutdown', async () => {
  const client = new NativeHelperClient();
  const calls = [], releases = [];
  client._dispatch = (op, payload) => {
    calls.push([op, payload.filePath]);
    if (op === 'ping') return Promise.resolve('pong');
    return new Promise(resolve => releases.push(resolve));
  };
  assert.notEqual(nativeHelper, watcherNativeHelper);
  assert.notEqual(nativeHelper, fseventsClient);
  const active = client.parsePsd('a');
  const next = client.extractPsdEmbedded({ filePath: 'b' });
  const waiting = Array.from({ length: 31 }, (_, i) => client.parsePdfAi(String(i)));
  await assert.rejects(client.parsePsd('overflow'), /native_helper_busy/);
  assert.equal(await client.ping(), 'pong');
  assert.deepEqual(calls.map(call => call[0]), ['parse_psd', 'ping']);
  releases.shift()('parsed');
  assert.equal(await active, 'parsed');
  assert.deepEqual(calls.at(-1), ['extract_psd_embedded', 'b']);
  const rejected = Promise.all(waiting.map(p => assert.rejects(p, /native_helper_shutdown/)));
  await client.shutdown();
  releases.shift()('extracted');
  assert.equal(await next, 'extracted');
  await rejected;
  assert.equal(client.heavyQueue.length, 0);
  assert.equal(client.heavyRunning, false);
  assert.equal(calls.length, 3);
});

test('save debounce serializes a file, replaces one trailing save, drains and cancels without leftovers', async () => {
  const starts = [], gates = [];
  const timers = new Map(), psdSaveScans = new Map();
  const c = {
    scanOnSaveTimers: timers, psdSaveScans, scanOnSavePresentationTimers: new Map(), scanOnSaveIllustratorTimers: new Map(),
    SAVE_SCAN_DEBOUNCE_MS: 2000, setTimeout: f => f, clearTimeout() {}, runningSaveScans: new Map(),
    normalizeTrackedFilePath: s => s, isBoundWatchingActivationCurrent: () => true, getProjects: () => [], getProjectByIdFast: () => null,
    runScanOnSave: (_id, file, _token, op) => { starts.push([file, op.n]); return new Promise(resolve => gates.push(resolve)); },
  };
  vm.runInNewContext(['scheduleOwnedSaveScan', 'scheduleScanOnSave', 'trackRunningSaveScan',
    'flushSaveScansForPackage', 'cancelPendingSaveScans'].map(fn).join('\n'), c);
  const schedule = (n, file = 'a.psb') => {
    const promise = c.scheduleScanOnSave('p', file, null, { n, current: () => true });
    timers.get('p:' + file).runNow();
    return promise;
  };
  const first = schedule(1), second = schedule(2), third = schedule(3), other = schedule(4, 'b.psd');
  await second;
  assert.deepEqual(starts, [['a.psb', 1], ['b.psd', 4]]);
  const drain = c.flushSaveScansForPackage('p');
  gates.shift()();
  await first;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(starts.at(-1), ['a.psb', 3]);
  const cancelled = schedule(5);
  c.cancelPendingSaveScans('p');
  await cancelled;
  for (const release of gates) release();
  await Promise.all([third, other, drain]);
  assert.equal(starts.length, 3);
  assert.deepEqual([timers.size, psdSaveScans.size, c.runningSaveScans.size], [0, 0, 0]);
});

test('legacy saves normalize global CC links and fence both membership lists inside the project write', async t => {
  const dir = fixture(t), file = path.join(dir, 'source.psb'), asset = path.join(dir, 'moved.png');
  fs.writeFileSync(asset, 'asset');
  for (const race of ['none', 'disk', 'fingerprint', 'selection', 'engaged', 'removed', 'replaced', 'baseline', 'paused', 'account']) {
    fs.writeFileSync(file, 'first');
    const child = { embedded: true, source: 'scan-on-save-embedded', parentPsd: file, name: 'newer.psb' };
    const project = { id: 'p', files: [{ path: file }, child], pendingFiles: [{ ...child }] };
    let selection = 4, engaged = false, active = true, watching = true, reached = false;
    const c = {
      fs, path, crypto, require: createRequire(mainPath), MAX_PARSE_FILE_SIZE: 200, normalizePsdExternalPath,
      getProjects: () => [project], getProjectByIdFast: () => project, availablePsdEngine: () => null,
      isBoundWatchingActivationCurrent: () => watching, isAcceptedProjectFilePath: () => true,
      hasWorkingSourceSelectionState: () => engaged, normalizeTrackedFilePath: s => s,
      isEligibleLegacyIncludedPsdProofTarget: () => reached && race === 'baseline', getPsdExternalLinkProof: () => null,
      getWorkingSourceSelection: () => ({ revision: selection }),
      getPackageReviewSourceFingerprint: source => ({ state: 'present', ...identity(source), changed: reached && race === 'fingerprint' }),
      packageReviewFingerprintsMatch: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      getRestagedEmbeddedPsdChoices: () => ({ size: 0 }), getEmbeddedPsdDedupKey: item => item.name,
      readPsdMetadataOnly: () => ({ linkedFiles: [
        { linkedFile: { fullPath: 'file:////Users/missing/old.png', relPath: 'moved.png' } },
        { linkedFile: { fullPath: 'file://server/share/not-local.png' } },
        { linkedFile: { fullPath: 'file:///' + asset + '\0' } },
      ] }),
      mutateProject(_id, apply) {
        reached = true;
        if (race === 'disk') fs.writeFileSync(file, 'second revision');
        if (race === 'selection') selection++;
        if (race === 'engaged') engaged = true;
        if (race === 'removed') project.files.shift();
        if (race === 'replaced') project.files[0].fileId = 'replacement';
        if (race === 'paused') watching = false;
        if (race === 'account') active = false;
        return apply(project);
      },
      stageLiveObservedFile(proj, row) { proj.files.push(row); return { changed: false }; },
      deduplicateFiles: files => files, lastFileActivity: new Map(), inactivityNotified: new Set(),
      sendProjectFileStateToRenderer() {}, console: { log(...args) { throw new Error(args.join(' ')); } },
    };
    vm.runInNewContext(['runScanOnSave', 'getWorkingSourceDiskIdentity', 'getAddFilesSourceIdentity',
      'isWorkingSourceDiskIdentityEqual', 'isScanOnSaveEmbeddedPsdFile', 'collectLegacyPsdDeclaredLinkedPaths',
      'reconcilePsdEmbeddedMembership'].map(fn).join('\n'), c);
    await c.runScanOnSave('p', file, null, { current: () => active });
    assert.equal(reached, true, race);
    assert.equal(project.files.includes(child), race !== 'none', race);
    assert.equal(project.pendingFiles.length, race === 'none' ? 0 : 1, race);
    assert.deepEqual([...project.files].filter(row => row.source === 'scan-on-save-linked').map(row => row.path),
      race === 'none' ? [asset] : [], race);
  }
});

test('package drain reconciles both overlapping Photoshop saves against the latest project', async t => {
  const dir = fixture(t), a = path.join(dir, 'a.psd'), b = path.join(dir, 'b.psb');
  const source = file => ({ path: file, fileId: path.basename(file) });
  const deleted = file => ({ embedded: true, source: 'scan-on-save-embedded', path: file,
    parentPsd: file, embeddedIndex: 0, embeddedOriginalName: 'Deleted.psb', name: 'Deleted.psb' });
  for (const file of [a, b]) fs.writeFileSync(file, 'saved');
  let project = { id: 'p', files: [source(a), source(b), deleted(a), deleted(b)], pendingFiles: [deleted(a), deleted(b)] };
  let revision = 1;
  const gates = new Map(), errors = [];
  const c = {
    fs, path, crypto, MAX_PARSE_FILE_SIZE: 200, normalizePsdExternalPath, normalizeTrackedFilePath: s => s,
    scanOnSaveTimers: new Map(), psdSaveScans: new Map(), scanOnSavePresentationTimers: new Map(),
    scanOnSaveIllustratorTimers: new Map(), runningSaveScans: new Map(), SAVE_SCAN_DEBOUNCE_MS: 2000,
    setTimeout: f => f, clearTimeout() {}, store: { getProjectRevisionById: () => revision },
    getProjects: () => [structuredClone(project)], getProjectByIdFast: () => structuredClone(project), isBoundWatchingActivationCurrent: () => true,
    isAcceptedProjectFilePath: (proj, file) => proj.files.some(row => row.path === file && !row.embedded),
    hasWorkingSourceSelectionState: () => false, getWorkingSourceSelection: () => ({ revision: 0 }),
    isEligibleLegacyIncludedPsdProofTarget: () => false, getPsdExternalLinkProof: () => null,
    getPackageReviewSourceFingerprint: file => ({ state: 'present', ...identity(file) }),
    packageReviewFingerprintsMatch: (x, y) => JSON.stringify(x) === JSON.stringify(y),
    availablePsdEngine: () => ({ readNativePsd: file => new Promise(resolve => gates.set(file, resolve)) }),
    cacheNativePsdReview() {}, getRestagedEmbeddedPsdChoices: () => new Map(),
    sanitizeEmbeddedPsdAssetName: name => name, reserveUniqueName: name => name,
    mutateProject(_id, apply) {
      const latest = structuredClone(project);
      const result = apply(latest);
      if (result) { project = latest; revision++; }
      return result;
    },
    stageLiveObservedFile(proj, row) { proj.files.push(row); return { changed: true, decision: 'direct' }; },
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct' }, recordPsdParserRelationship() {},
    deduplicateFiles: files => files, lastFileActivity: new Map(), inactivityNotified: new Set(),
    sendProjectFileStateToRenderer() {}, console: { log: (...args) => errors.push(args) },
  };
  vm.runInNewContext(['scheduleScanOnSave', 'scheduleOwnedSaveScan', 'trackRunningSaveScan', 'flushSaveScansForPackage',
    'runScanOnSave', 'getWorkingSourceDiskIdentity', 'getAddFilesSourceIdentity', 'isWorkingSourceDiskIdentityEqual',
    'isScanOnSaveEmbeddedPsdFile', 'collectLegacyPsdDeclaredLinkedPaths', 'getEmbeddedPsdDedupKey',
    'reconcilePsdEmbeddedMembership'].map(fn).join('\n'), c);
  const [first, second] = [a, b].map(file => c.scheduleScanOnSave('p', file, 1, { current: () => true }));
  const drain = c.flushSaveScansForPackage('p');
  assert.deepEqual([...gates.keys()], [a, b]);
  const finish = file => gates.get(file)({ byteLength: fs.statSync(file).size,
    psd: { linkedFiles: [{ name: 'Kept.psb', nativeSlice: { byteLength: embedded.length, sha256: sha(embedded) } }] } });
  const rows = () => Array.from(project.files.filter(row => row.embedded), row => [row.parentPsd, row.name]);
  finish(a);
  await first;
  assert.equal(revision, 2);
  assert.deepEqual(rows(), [[b, 'Deleted.psb'], [a, 'Kept.psb']]);
  assert.deepEqual(Array.from(project.pendingFiles, row => row.parentPsd), [b]);
  finish(b);
  await Promise.all([second, drain]);
  assert.deepEqual(errors, []);
  assert.equal(revision, 3);
  assert.deepEqual(rows(), [[a, 'Kept.psb'], [b, 'Kept.psb']]);
  assert.equal(project.pendingFiles.length, 0);
  assert.deepEqual([c.scanOnSaveTimers.size, c.psdSaveScans.size, c.runningSaveScans.size], [0, 0, 0]);
});

function mockParser(t, bytes, file) {
  t.mock.method(nativeHelper, 'isAvailable', () => true);
  const result = {
    incomplete: false, issues: [], sourceIdentity: identity(file), sourceDigest: sha(bytes),
    linkedRecords: [], linkedPaths: [], mediaPaths: [],
    embeddedRecords: [{ carrier: 'lnk2', type: 'liFD', id: 'A', version: 3, recordIndex: 0,
      layerIndex: null, name: 'Inside.psb', dataOffset: bytes.indexOf(embedded), byteLength: embedded.length, sha256: sha(embedded) }],
  };
  t.mock.method(nativeHelper, 'parsePsd', async () => result);
  return result;
}

function nativeScanContext() {
  const c = { fs, path, crypto, Buffer, require: createRequire(mainPath), readPsd: require('ag-psd').readPsd,
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024, normalizeTrackedFilePath: value => value, console: { error() {} } };
  vm.runInNewContext(['availablePsdEngine', 'assertDependableAssetBaselineSource', 'getAddFilesSourceIdentity',
    'isAddFilesSourceIdentityCurrent', 'readPsdMetadataOnly'].map(fn).join('\n'), c);
  return c;
}

for (const [version, psb] of [[8, false], [2, true]]) {
  test(`Photoshop liFD v${version} isolates the embedded bytes from the record trailer on both native routes`, async t => {
    const file = path.join(fixture(t), psb ? 'object.psb' : 'object.psd');
    const tail = Buffer.alloc(15, 0x57);
    const bytes = synthetic({ psb, blocks: tagged('lnk2', record('liFD', embedded, null, version, tail), psb) });
    fs.writeFileSync(file, bytes);
    const result = mockParser(t, bytes, file);
    result.embeddedRecords[0].version = version;
    const c = nativeScanContext();
    const snapshot = await c.assertDependableAssetBaselineSource(file);
    assert.equal(snapshot.kind, 'psd-native-result');
    const slice = snapshot.native.psd.linkedFiles[0].nativeSlice;
    assert.deepEqual(bytes.subarray(slice.dataOffset, slice.dataOffset + slice.byteLength), embedded);
    const worker = await parseWorkerPsd(file);
    try {
      assert.equal(worker.framing.status, 'framed');
      assert.equal(worker.framing.records[0].version, version);
      const payload = worker.dataFor(worker.psd.linkedFiles[0]);
      const output = Buffer.alloc(payload.byteLength);
      payload.read(output, 0);
      assert.deepEqual(output, embedded);
    } finally { worker.close(); }
    nativeHelper.parsePsd.mock.mockImplementation(async () => { throw new Error('psd_link_tail'); });
    const fallback = await c.assertDependableAssetBaselineSource(file);
    assert.equal(fallback.kind, 'psd-buffer-result');
    assert.deepEqual(Buffer.from(c.readPsdMetadataOnly(fallback.buffer).linkedFiles[0].data), embedded);
    assert.deepEqual(Buffer.from((await parseWorkerPsd(file)).psd.linkedFiles[0].data), embedded);
  });
}

test('both native routes retry format mismatches through ag-psd and propagate operational failures', async t => {
  const file = path.join(fixture(t), 'fallback.psd'), bytes = synthetic({ psb: false });
  fs.writeFileSync(file, bytes);
  const result = mockParser(t, bytes, file);
  const c = nativeScanContext();
  for (const issue of ['psd_framing_bounds', 'psd_invalid_layer_signature', 'psd_descriptor_type_test',
    'unsupported-additional-signature', 'unsupported-link-form', 'non-8bim-image-resource']) {
    nativeHelper.parsePsd.mock.mockImplementation(async () => {
      if (issue.startsWith('psd_')) throw Object.assign(new Error('native parser'), { code: issue });
      return { ...result, incomplete: true, issues: [issue] };
    });
    const fallback = await c.assertDependableAssetBaselineSource(file);
    assert.equal(fallback.kind, 'psd-buffer-result', issue);
    assert.deepEqual(Buffer.from(c.readPsdMetadataOnly(fallback.buffer).linkedFiles[0].data), embedded);
    const worker = await parseWorkerPsd(file);
    assert.equal(worker.dataFor, undefined);
    assert.deepEqual(Buffer.from(worker.psd.linkedFiles[0].data), embedded);
  }
  for (const code of ['asset_baseline_source_changed', 'asset_baseline_source_too_large', 'psd_too_large',
    'CRATE_PARSER_ADMISSION_LIMIT', 'psd_coverage_limit', 'native_helper_busy', 'native_helper_timeout',
    'native_helper_exited', 'asset_baseline_source_not_file', 'asset_baseline_source_symlink', 'psd_read_error']) {
    nativeHelper.parsePsd.mock.mockImplementation(async () => { throw Object.assign(new Error(code), { code }); });
    await assert.rejects(c.assertDependableAssetBaselineSource(file), { code });
    await assert.rejects(parseWorkerPsd(file), { code });
    await assert.rejects(getParser(file).extractAssets(file), { code: code === 'psd_too_large' ? 'CRATE_PARSER_ADMISSION_LIMIT' : code });
  }
  nativeHelper.parsePsd.mock.mockImplementation(async () => {
    fs.appendFileSync(file, 'changed');
    throw new Error('psd_framing_bounds');
  });
  await assert.rejects(readNativePsd(file), /source_changed/);
  await assert.rejects(parseWorkerPsd(file), /source_changed/);
  await assert.rejects(getParser(file).extractAssets(file), /source_changed/);
});

test('a newer liFD prefix may fall back without granting native or worker coverage', async t => {
  const file = path.join(fixture(t), 'unknown-version.psd');
  const bytes = synthetic({ psb: false, blocks: tagged('lnk2', record('liFD', embedded, null, 9, buffer('opaque'))) });
  fs.writeFileSync(file, bytes);
  const result = mockParser(t, bytes, file);
  result.embeddedRecords[0].version = 9;
  await assert.rejects(readNativePsd(file), /asset_baseline_psd_metadata_invalid/);
  result.incomplete = true;
  result.issues = ['unsupported-link-form'];
  const c = nativeScanContext();
  const fallback = await c.assertDependableAssetBaselineSource(file);
  assert.equal(fallback.kind, 'psd-buffer-result');
  assert.deepEqual(Buffer.from(c.readPsdMetadataOnly(fallback.buffer).linkedFiles[0].data), embedded);
  const worker = await parseWorkerPsd(file);
  assert.deepEqual(Buffer.from(worker.psd.linkedFiles[0].data), embedded);
  assert.equal(worker.framing.status, 'incomplete');
  assert.ok(worker.framing.issues.includes('unsupported-link-form'));
  // A declared payload crossing the record end must never become proof of deletion.
  bytes.writeUInt32BE(bytes.length, bytes.indexOf(embedded) - 5);
  fs.writeFileSync(file, bytes);
  result.sourceIdentity = identity(file);
  result.sourceDigest = sha(bytes);
  await assert.rejects(readNativePsd(file), /asset_baseline_psd_metadata_invalid/);
});

test('bounded ag-psd descriptors allow fallback for v8 external and alias records', async t => {
  const file = path.join(fixture(t), 'descriptors.psb');
  const target = '/Users/synthetic/link.png';
  const bytes = writePsdBuffer({ width: 1, height: 1, linkedFiles: [
    { id: '11111111-1111-4111-8111-111111111111', name: 'link.png', assetLockedState: 1,
      descriptor: { compInfo: { compID: 1, originalCompID: 1 } }, linkedFile: { fullPath: target, fileSize: 17 } },
    { id: '22222222-2222-4222-8222-222222222222', name: 'alias.png', assetLockedState: 0 },
  ] }, { psb: true });
  for (const type of ['liFE', 'liFA']) bytes.writeUInt32BE(8, bytes.indexOf(type) + 4);
  fs.writeFileSync(file, bytes);
  const result = mockParser(t, bytes, file);
  result.incomplete = true;
  result.issues = ['open-descriptor-error', 'link-descriptor-error'];
  const c = nativeScanContext();
  const fallback = await c.assertDependableAssetBaselineSource(file);
  assert.equal(fallback.kind, 'psd-buffer-result');
  const worker = await parseWorkerPsd(file);
  assert.equal(worker.framing.status, 'framed');
  assert.deepEqual(worker.framing.records.map(row => [row.type, row.version]), [['liFA', 8], ['liFE', 8]]);
  for (const psd of [c.readPsdMetadataOnly(fallback.buffer), worker.psd]) {
    assert.equal(psd.linkedFiles.length, 2);
    assert.equal(psd.linkedFiles[1].linkedFile.fullPath, target);
  }
  t.mock.method(fs, 'readSync', () => { throw Object.assign(new Error('read failed'), { syscall: 'read', code: 'EIO' }); });
  await assert.rejects(readNativePsd(file), { code: 'EIO' });
});

test('a malformed declared smart object discarded by ag-psd cannot prove absence on a legacy save', async t => {
  const file = path.join(fixture(t), 'broken.psd');
  const missingCompInfo = join(u32(16), unicode(''), id('FileOpen'), u32(0));
  const bytes = synthetic({ psb: false, blocks: tagged('lnk2', record('liFD', embedded, missingCompInfo)) });
  fs.writeFileSync(file, bytes);
  const result = mockParser(t, bytes, file);
  result.incomplete = true;
  result.issues = ['open-descriptor-error'];
  assert.equal(nativeScanContext().readPsdMetadataOnly(bytes).linkedFiles?.length || 0, 0);
  await assert.rejects(readNativePsd(file), /asset_baseline_psd_metadata_invalid/);
  const worker = await parseWorkerPsd(file);
  assert.equal(worker.framing.records.length, 1);
  assert.equal(worker.psd.linkedFiles?.length || 0, 0);
});

test('native worker cross-checks PSB framing and emits only the bound slice, with a final identity check', async t => {
  const file = path.join(fixture(t), 'source.psb'), bytes = synthetic();
  fs.writeFileSync(file, bytes);
  const result = mockParser(t, bytes, file);
  const parsed = await parseWorkerPsd(file);
  try {
    assert.equal(typeof parsed.dataFor, 'function');
    const messages = [];
    await sendPsdRecords(parsed, async message => messages.push(message));
    assert.equal(messages.at(-1).sourceDigest, sha(bytes));
    assert.equal(messages.at(-1).embeddedCount, 1);
    assert.deepEqual(Buffer.concat(messages.filter(x => x.type === 'chunk').map(x => x.bytes)), embedded);
    assert.equal(messages.filter(x => x.type === 'text').some(x => x.text.includes('nativeSlice')), false);
    result.embeddedRecords[0].id = 'different';
    await assert.rejects(parseWorkerPsd(file), /metadata_invalid/);
    result.embeddedRecords[0].id = 'A';
    result.embeddedRecords[0].dataOffset--;
    await assert.rejects(parseWorkerPsd(file), /metadata_invalid/);
    result.embeddedRecords[0].dataOffset++;
    result.embeddedRecords[0].byteLength = bytes.length;
    await assert.rejects(readNativePsd(file), /metadata_invalid/);
    result.embeddedRecords[0].byteLength = embedded.length;
    result.sourceIdentity = { ...result.sourceIdentity, mtimeNs: String(BigInt(result.sourceIdentity.mtimeNs) + 1n) };
    await assert.rejects(readNativePsd(file), /source_changed/);
    result.sourceIdentity = identity(file);
    result.incomplete = true;
    result.issues = ['open-descriptor-error'];
    await assert.rejects(readNativePsd(file), /metadata_invalid/);
    parsed.check();
    fs.appendFileSync(file, 'change');
    assert.throws(parsed.check, /source_changed/);
  } finally { parsed.close(); }
});

test('native proof refresh and pre-package extraction distinguish stable parse failures from transient errors', async t => {
  const dir = fixture(t);
  const c = nativeScanContext();
  vm.runInNewContext(['refreshLegacyPsdExternalLinkProofForPath', 'extractPsdAssets', 'readFileBytesWithinBudget',
    'getWorkingSourceDiskIdentity', 'isWorkingSourceDiskIdentityEqual', 'isScanOnSaveEmbeddedPsdFile',
    'packageReviewFingerprintsMatch'].map(fn).join('\n'), c);
  let issue, drift, fingerprintRevision = 0;
  t.mock.method(nativeHelper, 'isAvailable', () => true);
  t.mock.method(nativeHelper, 'parsePsd', async file => {
    if (drift === 'disk') fs.appendFileSync(file, 'new save');
    if (drift === 'fingerprint') fingerprintRevision++;
    throw Object.assign(new Error(issue), { code: issue });
  });
  for (const ext of ['.psd', '.psb']) {
    const file = path.join(dir, 'proof' + ext);
    fs.writeFileSync(file, synthetic({ psb: ext === '.psb' }));
    const invalidated = [], parseErrors = [];
    Object.assign(c, {
      getProjects: () => [{ id: 'p', files: [{ path: file }] }], getProjectByIdFast: () => ({ id: 'p', files: [{ path: file }] }),
      isEligibleLegacyIncludedPsdProofTarget: () => true,
      getWorkingSourceSelection: () => ({ revision: 4 }),
      getPsdExternalLinkProof: () => ({ status: 'current', attempt: 'prior', sourceIdentity: c.getWorkingSourceDiskIdentity({ path: file }) }),
      invalidatePsdExternalLinkProof: (...args) => invalidated.push(args.slice(0, 4)),
      getPackageReviewSourceFingerprint: source => ({ state: 'present', ...identity(source), fingerprintRevision }),
    });
    const refresh = () => c.refreshLegacyPsdExternalLinkProofForPath('p', file, () => true, { verifyContent: true });
    const extract = strict => c.extractPsdAssets(file, 'p', () => true,
      { strict, onPsdParseError: error => parseErrors.push(error) });
    for (issue of ['Invalid realMask size', 'Invalid layer size', 'Invalid mask size', 'Invalid size: 300001x1',
      'psd_coverage_limit', 'asset_baseline_psd_metadata_invalid', 'asset_baseline_psd_metadata_limit']) {
      const outcome = await refresh();
      assert.equal(outcome.outcome, 'deterministic-unavailable', issue);
      assert.equal(outcome.reason, 'parse-error');
      assert.deepEqual(outcome.identity, c.getWorkingSourceDiskIdentity({ path: file }));
      assert.deepEqual(outcome.reviewSourceFingerprint, c.getPackageReviewSourceFingerprint(file));
      assert.deepEqual(invalidated.splice(0), [['p', file, 'prior', 4]]);
      await assert.rejects(extract(true), { code: issue });
      assert.deepEqual(parseErrors.splice(0).map(error => error.code), [issue]);
    }
    for (issue of ['native_helper_busy', 'native_helper_timeout', 'native_helper_exited', 'asset_baseline_source_changed',
      'asset_baseline_source_open_failed', 'psd_read_error', 'ENOENT', 'EIO', 'unknown_helper_failure']) {
      assert.equal((await refresh()).outcome, 'transient', issue);
      await assert.rejects(extract(true), { code: issue });
      assert.equal(parseErrors.length, 0, issue);
      assert.equal(invalidated.length, 0, issue);
    }
    issue = 'Invalid mask size';
    for (drift of ['fingerprint', 'disk']) {
      assert.equal((await refresh()).outcome, 'transient', drift);
      assert.deepEqual(invalidated.splice(0), [['p', file, 'prior', 4]]);
    }
    drift = null;
    // The native format mismatch selects ag-psd. Its failure on these same
    // corrupt bytes must also reach the ordinary pre-package callback.
    fs.writeFileSync(file, 'invalid signature');
    issue = 'psd_invalid_signature';
    const outcome = await refresh();
    assert.equal(outcome.outcome, 'deterministic-unavailable');
    assert.equal(outcome.reason, 'parse-error');
    assert.deepEqual(invalidated, [['p', file, 'prior', 4]]);
    assert.equal((await extract(false)).length, 0);
    assert.equal(parseErrors.length, 1);
    assert.match(parseErrors[0].message, /Invalid signature|source_invalid_structure/);
  }
});

test('Package Review reuses one native digest and writes through the verified spool without reading the whole PSD', async t => {
  const dir = fixture(t), file = path.join(dir, 'source.psb'), bytes = synthetic();
  fs.writeFileSync(file, bytes);
  mockParser(t, bytes, file);
  const row = { path: file, parentPsd: file, embedded: true, source: 'scan-on-save-embedded',
    embeddedIndex: 0, embeddedOriginalName: 'Inside.psb', name: 'Inside.psb' };
  const created = [];
  let digest = sha(embedded);
  t.mock.method(nativeHelper, 'extractPsdEmbedded', async params => {
    assert.equal(params.filePath, file);
    assert.deepEqual(params.sourceIdentity, identity(file));
    assert.equal(params.expectedDigest, sha(embedded));
    assert.equal(params.dataOffset, bytes.indexOf(embedded));
    const dest = path.join(params.destDir, params.leafName);
    fs.writeFileSync(dest, embedded, { flag: 'wx', mode: 0o600 });
    created.push(dest);
    return { outputIdentity: identity(dest), size: embedded.length, sha256: digest };
  });
  const c = {
    crypto, fs, path, os, require: createRequire(mainPath), readPsd: require('ag-psd').readPsd,
    normalizeTrackedFilePath: value => value, MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024,
    MAX_EMBEDDED_PSD_REVIEW_CACHE_ENTRIES: 64, embeddedPsdReviewCache: new Map(), verifiedPsdOutputDigests: new Map(),
    OWNER_ONLY_FILE_MODE: 0o600, sanitizeEmbeddedPsdAssetName: name => name, assertSafeCopySource() {},
    PackageReviewChangedError: class extends Error {}, PackageTransactionInvariantError: class extends Error {},
  };
  vm.runInNewContext(['availablePsdEngine', 'isScanOnSaveEmbeddedPsdFile', 'getEmbeddedPsdReviewCacheKey',
    'primePsdReview', 'cacheNativePsdReview', 'packageReviewFingerprintsMatch', 'getPackageReviewSourceFingerprint',
    'getStablePackageReviewSourceContentFingerprint', 'getReviewedPsdOutputDigest',
    'getPackageReviewParentFingerprint', 'serializePackageReviewStat', 'serializePackageReviewIdentityStat',
    'packageReviewStatValue', 'bindEmbeddedPsdPackageReviewResources', 'findEmbeddedPsdLinkedFileMatch',
    'writeEmbeddedPsdAssetToPackage', 'writeNativePsdResource', 'withStableReviewedPackageSource',
    'assertReviewedPackageSourceHandle', 'assertReviewedPackageSource', 'copyReviewedPackageSource',
    'captureCacheDirectoryIdentity', 'safeRealpath', 'assertCacheDirectoryIdentity', 'cacheSafetyError'].map(fn).join('\n'), c);
  const expectedFingerprint = c.getPackageReviewSourceFingerprint(file);
  const reviewed = { sourcePath: file, expectedFingerprint, handle: await fs.promises.open(file, 'r') };
  t.after(() => reviewed.handle.close());
  const entry = { embedded: true, sourceFingerprint: expectedFingerprint };
  for (let pass = 0; pass < 2; pass++) {
    const summaries = await c.primePsdReview([row, row], () => true);
    c.bindEmbeddedPsdPackageReviewResources([row], [entry], summaries);
    assert.equal(entry.embeddedResource?.contentFingerprint, embedded.length + ':' + sha(embedded));
  }
  assert.equal(nativeHelper.parsePsd.mock.callCount(), 1);
  const physical = { source: 'psd-embedded', path: path.join(dir, 'physical.psb') };
  fs.writeFileSync(physical.path, embedded);
  const fp = c.getPackageReviewSourceFingerprint(physical.path);
  t.mock.method(nativeHelper, 'sha256File', async source => ({ ...identity(source), sha256: sha(embedded) }));
  for (let pass = 0; pass < 2; pass++) {
    await c.primePsdReview([physical, physical], () => true);
    assert.equal(c.getReviewedPsdOutputDigest(physical.path, fp), sha(embedded));
    assert.equal(c.getStablePackageReviewSourceContentFingerprint(physical.path, fp), embedded.length + ':' + sha(embedded));
  }
  assert.equal(nativeHelper.sha256File.mock.callCount(), 1);
  assert.throws(() => c.getStablePackageReviewSourceContentFingerprint(physical.path, fp, embedded.length - 1), c.PackageReviewChangedError);
  fs.appendFileSync(physical.path, 'replacement');
  assert.throws(() => c.getReviewedPsdOutputDigest(physical.path, fp), c.PackageReviewChangedError);
  const final = path.join(dir, 'out.psb');
  const write = target => c.writeEmbeddedPsdAssetToPackage(row, reviewed, entry.embeddedResource, target,
    dest => assert.equal(dest, target), null, null, async (dest, fd, size, mode) => {
      assert.equal(size, BigInt(embedded.length));
      assert.equal(mode, 0o600);
      fs.writeFileSync(dest, fs.readFileSync(fd), { flag: 'wx', mode });
    });
  await write(final);
  assert.deepEqual(fs.readFileSync(final), embedded);
  digest = '0'.repeat(64);
  const refused = path.join(dir, 'refused.psb');
  await assert.rejects(write(refused));
  assert.equal(fs.existsSync(refused), false);
  assert.equal(created.length, 2);
  for (const spool of created) assert.equal(fs.existsSync(path.dirname(spool)), false);
  fs.appendFileSync(file, 'replacement');
  await assert.rejects(write(refused));
  assert.equal(created.length, 2);
  assert.equal(nativeHelper.parsePsd.mock.callCount(), 1);
});

test('ordinary extraction promotes only a bound native stage and leaves unrelated files alone on cancellation', async t => {
  const dir = fixture(t), file = path.join(dir, 'source.psb'), bytes = synthetic();
  fs.writeFileSync(file, bytes);
  const result = mockParser(t, bytes, file);
  const asset = path.join(dir, 'Photo A.png');
  fs.writeFileSync(asset, 'linked');
  result.linkedPaths = ['file:///' + asset.replace(' ', '%20'), 'file://server/share/not-local.png'];
  const cache = path.join(dir, 'crate-psd-extract-p');
  fs.mkdirSync(cache, { mode: 0o700 });
  const foreign = path.join(cache, 'other.tmp');
  fs.writeFileSync(foreign, 'not ours');
  let active = true, cancel = false;
  t.mock.method(nativeHelper, 'extractPsdEmbedded', async req => {
    assert.equal(req.destDir, cache);
    assert.equal(req.filePath, file);
    assert.equal(req.expectedDigest, sha(embedded));
    const target = path.join(req.destDir, req.leafName);
    fs.writeFileSync(target, bytes.subarray(req.dataOffset, req.dataOffset + req.byteLength), { mode: 0o600, flag: 'wx' });
    if (cancel) active = false;
    return { size: embedded.length, sha256: sha(embedded), outputIdentity: identity(target) };
  });
  const c = {
    fs, path, process, os: { tmpdir: () => dir }, crypto, setImmediate, Buffer, require: createRequire(mainPath),
    normalizePsdExternalPath, getProjects: () => [{ id: 'p', files: [] }], getProjectByIdFast: () => ({ id: 'p', files: [] }), readPsd: require('ag-psd').readPsd,
    getChosenMissingPsdOutputs: () => ({ chosen: new Map(), otherParentNames: [] }),
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024, reserveUniqueName: name => name, notePsdOutputWritten() {},
    console: { error(...args) { throw new Error(args.join(' ')); } },
  };
  vm.runInNewContext(['availablePsdEngine', 'extractPsdAssets', 'captureCacheDirectoryIdentity', 'safeRealpath',
    'cacheSafetyError', 'assertCacheDirectoryIdentity', 'safeCacheTempPath', 'isDirectCacheChild',
    'promoteEmbeddedPsdStage'].map(fn).join('\n'), c);
  const rows = await c.extractPsdAssets(file, 'p', () => active, { strict: true });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].filePath, asset);
  const promoted = rows[1];
  assert.equal(promoted.source, 'psd-embedded');
  assert.equal(promoted.psdExtractionReceipt.sourceDigest, sha(bytes));
  assert.equal(promoted.psdExtractionReceipt.outputDigest, sha(embedded));
  assert.deepEqual(fs.readFileSync(promoted.filePath), embedded);
  fs.unlinkSync(promoted.filePath);
  cancel = true;
  assert.equal((await c.extractPsdAssets(file, 'p', () => active)).length, 0);
  assert.deepEqual(fs.readdirSync(cache), ['other.tmp']);
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'not ours');
  const parent = c.captureCacheDirectoryIdentity(cache);
  const { psd } = await readNativePsd(file);
  fs.appendFileSync(file, 'changed');
  await assert.rejects(extractNativePsdSlice(psd.linkedFiles[0].nativeSlice, foreign, parent), /source_changed/);
  assert.equal(nativeHelper.extractPsdEmbedded.mock.callCount(), 2);
});

test('Swift PSD and PSB descriptor recovery, masks, aliases, XMP and exclusive extraction', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async t => {
  assert.ok(nativeHelper.isAvailable(), 'the test helper must compile and be available');
  t.after(() => nativeHelper.shutdown());
  const dir = fixture(t), file = path.join(dir, 'source.psb');
  const parse = async options => {
    const bytes = synthetic(options);
    fs.writeFileSync(file, bytes);
    return nativeHelper.parsePsd(file, { includeDigest: true, includeEmbeddedDigests: true, maxFileBytes: bytes.length });
  };
  for (const psb of [false, true]) {
    const max = psb ? 300000 : 30000;
    const rect = width => join(u32(0), u32(0), u32(1), u32(width));
    const extra = mask => join(section(mask), u32(0), Buffer.alloc(4), tagged('luni', buffer('ab')), tagged('lyid', u32(7)));
    const valid = await parse({ psb, width: max, extra: extra(join(rect(max), u32(0))) });
    assert.equal(valid.incomplete, false);
    assert.equal(valid.embeddedRecords[0].sha256, sha(embedded));
    for (const width of [-1, max + 1]) {
      await assert.rejects(parse({ psb, width }), /Invalid layer size/);
      await assert.rejects(parse({ psb, extra: extra(join(rect(width), u32(0))) }), /Invalid mask size/);
      await assert.rejects(parse({ psb, extra: extra(join(rect(1), u32(0), rect(width))) }), /Invalid realMask size/);
    }
    for (const version of [2, 8]) {
      const blocks = tagged('lnk2', record('liFD', embedded, null, version, Buffer.alloc(15, 0x57)), psb);
      const parsed = await parse({ psb, blocks });
      assert.equal(parsed.incomplete, false);
      const resource = parsed.embeddedRecords[0];
      assert.equal(resource.version, version);
      assert.equal(resource.byteLength, embedded.length);
      assert.equal(resource.sha256, sha(embedded));
      const parent = fs.lstatSync(dir, { bigint: true });
      const leafName = `v${version}-${psb ? 'psb' : 'psd'}.tmp`;
      await nativeHelper.extractPsdEmbedded({
        filePath: file, sourceIdentity: parsed.sourceIdentity, dataOffset: resource.dataOffset, byteLength: resource.byteLength,
        maxFileBytes: parsed.sourceIdentity.size, destDir: dir, parentDev: String(parent.dev), parentIno: String(parent.ino),
        leafName, expectedDigest: sha(embedded),
      });
      assert.deepEqual(fs.readFileSync(path.join(dir, leafName)), embedded);
    }
  }
  const field = (name, type, value) => join(id(name), buffer(type), value);
  const desc = (...fields) => join(u32(16), unicode(''), id('ExternalFileLink'), u32(fields.length), ...fields);
  const open = desc(
    field('refs', 'obj ', join(u32(3), buffer('Idnt'), u32(9), buffer('indx'), u32(1),
      buffer('name'), unicode(''), id('Lyr '), unicode('My layer'))),
    field('unit', 'UnFl', join(buffer('#Pxl'), u32(0))),
    field('mesh', 'ObAr', join(u32(16), unicode(''), id('point'), u32(1), id('Hrzn'), buffer('UnFl#Pxl'), u32(1), u64(0))),
    field('blob', 'raw ', section(buffer('metadata'))));
  const classed = desc(field('ref', 'obj ', join(u32(1), buffer('Idnt'), unicode(''), id('Lyr '), u32(1))));
  for (const optional of [open, classed]) {
    const parsed = await parse({ blocks: tagged('lnk2', record('liFD', embedded, optional), true, '8B64') });
    assert.equal(parsed.incomplete, false);
    assert.equal(parsed.embeddedRecords[0].sha256, sha(embedded));
  }
  const broken = await parse({ blocks: tagged('lnk2', record('liFD', embedded, desc(field('bad', 'raw ', u32(0xffffffff)))), true) });
  assert.equal(broken.incomplete, true);
  assert.deepEqual(broken.embeddedRecords, []);
  assert.ok(broken.issues.includes('open-descriptor-error'));
  const text = (name, value) => field(name, 'TEXT', unicode(value));
  const external = (link, optional) => parse({ blocks: tagged('lnkE', record('liFE', join(link, u64(11)), optional)) });
  const moved = path.join(dir, 'moved.png');
  fs.writeFileSync(moved, 'ok');
  const v8 = await parse({ blocks: join(
    tagged('lnkE', record('liFE', join(desc(text('fullPath', moved)), Buffer.alloc(16), u64(11)), null, 8)),
    tagged('lnk2', record('liFA', u64(0), null, 8), true)) });
  assert.equal(v8.incomplete, false);
  assert.deepEqual(v8.linkedRecords.map(item => [item.type, item.version]), [['liFE', 8], ['liFA', 8]]);
  assert.deepEqual(v8.linkedPaths, [moved]);
  assert.deepEqual((await external(desc(text('fullPath', '/Users/gone.png'), text('relPath', 'moved.png')), open)).linkedPaths, [moved]);
  assert.deepEqual((await external(desc(text('originalPath', moved)), Buffer.alloc(0))).linkedPaths, [moved]);
  const tag = (kind, data) => join(u16(kind), u16(data.length), padded(data, 2));
  const alias = (...tags) => {
    const bytes = join(Buffer.alloc(150), ...tags, u16(65535), u16(0));
    bytes.writeUInt16BE(bytes.length, 4);
    bytes.writeUInt16BE(2, 6);
    return bytes;
  };
  const aliasLink = data => external(desc(field('alis', 'alis', section(data))));
  const posix = alias(tag(18, buffer('folder/lamp.png')), tag(19, buffer('/Volumes/Design')));
  assert.deepEqual((await aliasLink(posix)).linkedPaths, ['/Volumes/Design/folder/lamp.png']);
  const carbon = alias(tag(2, buffer('Old:folder:lamp.png')), tag(14, unicode('Café.png').subarray(2)),
    tag(15, unicode('Art').subarray(2)));
  assert.deepEqual((await aliasLink(carbon)).linkedPaths, ['/Volumes/Art/folder/Café.png']);
  assert.deepEqual((await aliasLink(posix.subarray(0, -1))).linkedPaths, []);
  const xml = buffer('<x:xmpmeta xmlns:x="x" xmlns:xmpMM="mm" xmlns:stRef="r"><xmpMM:Ingredients>' +
    '<stRef:filePath>file:////Users/synthetic/scene%20A.png</stRef:filePath></xmpMM:Ingredients>' +
    '<stRef:filePath>/Users/synthetic/ignore.png</stRef:filePath></x:xmpmeta>');
  const resources = join(buffer('8BIM'), u16(1060), u16(0), padded(section(xml), 2));
  const xmp = await parse({ resources, blocks: Buffer.alloc(0) });
  assert.deepEqual(xmp.linkedPaths, ['/Users/synthetic/scene A.png']);
  const mesa = await parse({ resources: join(buffer('MeSa'), resources.subarray(4)) });
  assert.equal(mesa.incomplete, true);
  assert.ok(mesa.issues.includes('non-8bim-image-resource'));

  const bytes = synthetic(), parsed = await parse({});
  assert.deepEqual(parsed.sourceIdentity, identity(file));
  assert.equal(parsed.sourceDigest, sha(bytes));
  const { dataOffset, byteLength } = parsed.embeddedRecords[0];
  assert.equal(dataOffset, bytes.indexOf(embedded));
  const parent = fs.lstatSync(dir, { bigint: true });
  const params = { filePath: file, sourceIdentity: parsed.sourceIdentity, dataOffset, byteLength,
    maxFileBytes: bytes.length, destDir: dir, parentDev: String(parent.dev), parentIno: String(parent.ino),
    leafName: 'out.tmp', expectedDigest: sha(embedded) };
  const destination = path.join(dir, params.leafName);
  const extract = changes => nativeHelper.extractPsdEmbedded({ ...params, ...changes });
  const symbolic = path.join(dir, 'symlink');
  fs.symlinkSync(dir, symbolic);
  const sourceLink = path.join(dir, 'source-link');
  fs.symlinkSync(file, sourceLink);
  for (const changes of [
    { dataOffset: dataOffset - 1 }, { byteLength: byteLength - 1 }, { dataOffset: 0 }, { dataOffset: true },
    { byteLength: -1 }, { maxFileBytes: bytes.length - 1 }, { maxFileBytes: 300 * 1024 * 1024 + 1 },
    { parentIno: '0' }, { destDir: symbolic }, { filePath: sourceLink }, { leafName: '../outside' },
    { sourceIdentity: { ...parsed.sourceIdentity, ctimeNs: '0' } }, { expectedDigest: '0'.repeat(64) },
  ]) {
    await assert.rejects(extract(changes));
    assert.equal(fs.existsSync(destination), false);
  }
  fs.symlinkSync(file, destination);
  await assert.rejects(extract({}));
  assert.equal(fs.lstatSync(destination).isSymbolicLink(), true);
  fs.unlinkSync(destination);
  const result = await extract({});
  assert.deepEqual(result.outputIdentity, identity(destination));
  assert.equal(result.sha256, sha(embedded));
  assert.equal(fs.statSync(destination).mode & 0o777, 0o600);
  await assert.rejects(extract({}));
  assert.deepEqual(fs.readFileSync(destination), embedded);
  fs.appendFileSync(file, 'replacement');
  await assert.rejects(extract({ leafName: 'stale.tmp' }), /source_changed/);
  assert.equal(fs.existsSync(path.join(dir, 'stale.tmp')), false);
});
