'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function section(start, end) {
  const from = main.indexOf(start), to = main.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return main.slice(from, to);
}

// Run the production card, membership check and normalizer. The other gates
// describe one verified source. Only its dependencies can change readiness.
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-choice-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = { path: path.join(dir, 'Story.indd') };
  fs.writeFileSync(source.path, 'story');
  const lookups = [], exists = [], metadata = [];
  const disk = {
    lstatSync(file) { metadata.push(file); return fs.lstatSync(file); },
    realpathSync: { native(file) {
      lookups.push(file);
      disk.beforeLookup?.(file);
      const result = fs.realpathSync.native(file);
      disk.afterLookup?.(file);
      return result;
    } },
    existsSync(file) { exists.push(file); return fs.existsSync(file); },
  };
  const context = vm.createContext({
    fs: disk, path, crypto, require, Array, Object, accountSession: null,
    getWorkingFileChoiceObligations: () => ({ pending: [[source.path, { id: 'story', priorKeys: [] }]] }),
    getIllustratorScopedProjectView: () => ({ files: [source] }),
    getAssetBaselineSourceRecoveryRouteKey: (_, file) => file.path,
    getWorkingSourceVerification: p => ({ status: 'scanned', unresolved: [], requiredReferences: p.refs }),
    getWorkingSourceSelection: () => ({ state: 'selected', revision: 1 }),
    getWorkingSourceRecoveryChoiceHolds: () => new Set(),
    hasWorkingSourceRecoveryHold: () => false, hasWorkingFileDirtyHold: () => false,
    getExplicitWorkingFileIdentity: () => 'story', getWorkingSourceDiskIdentity: () => ({}),
    isWorkingSourceDiskIdentityCurrent: () => true, getWorkingFileVerificationReason: () => 'unverified',
    getActiveWatchingActivationToken: () => null, getPackageSelectionInputSignature: () => 'inputs',
    createProjectFileVisualIdentity: () => 'card', sanitizeRendererSourceName: name => name,
  });
  vm.runInContext([
    section('function normalizeTrackedFilePath(', 'function getFigmaAssetDedupKey('),
    section('function isAcceptedProjectFilePath(', 'function getFileCaptureSource('),
    section('function sanitizeWorkingFileChoiceName(', 'async function collectInDesignRecoveryReceipt('),
  ].join('\n'), context);
  const asset = name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name);
    return { path: file };
  };
  function ready(files, refs) {
    lookups.length = exists.length = metadata.length = 0;
    const project = { id: 'project', files, refs };
    return context.getWorkingFileChoicePresentation(project).choices[0].ready;
  }
  function link(name, target) {
    const file = path.join(dir, name);
    fs.symlinkSync(target.path, file);
    return { path: file };
  }
  function retarget(entry, target) {
    fs.symlinkSync(target.path, entry.path + '.new');
    fs.renameSync(entry.path + '.new', entry.path);
  }
  return { asset, link, retarget, source, ready, disk, lookups, exists, metadata, normalize: context.normalizeTrackedFilePath };
}

test('InDesign readiness resolves each exact link and its admitted row once on disk', t => {
  const f = fixture(t);
  const rows = Array.from({ length: 32 }, (_, i) => f.asset(i + '.png'));
  const refs = rows.map(row => ({ ...row }));
  assert.equal(f.ready([f.source, ...rows], refs), true);
  assert.deepEqual(f.exists, refs.map(ref => ref.path));
  assert.equal(f.lookups.length, 2 * refs.length);
  assert.deepEqual(f.lookups, refs.flatMap(ref => [ref.path, ref.path]));
  assert.ok(f.metadata.length <= rows.length + 1);
});

test('InDesign readiness resolves later ordinary assets without rescanning all rows after an early alias', t => {
  const f = fixture(t);
  const alias = f.link('placed.png', f.asset('original.png'));
  const rows = [alias, ...Array.from({ length: 31 }, (_, i) => f.asset(i + '.png'))];
  assert.equal(f.ready([f.source, ...rows], rows.map(row => ({ ...row }))), true);
  assert.deepEqual(f.exists, rows.map(row => row.path));
  // Per asset, allow the reference, the working file, the alias and the exact row.
  assert.ok(f.lookups.length <= 4 * rows.length, String(f.lookups.length));
  assert.ok(f.metadata.length <= rows.length + 1);
});

test('InDesign aliases follow current targets in project order and still require the file to exist', t => {
  const f = fixture(t);
  const a = f.asset('a.png'), b = f.asset('b.png'), ref = f.link('link.png', b);
  const files = [f.source, a, b];
  assert.equal(f.ready(files, [ref]), true);
  assert.deepEqual(f.lookups, [ref.path, f.source.path, a.path, b.path]);
  fs.unlinkSync(ref.path);
  fs.symlinkSync(a.path, ref.path);
  assert.equal(f.ready(files, [ref]), true);
  assert.deepEqual(f.lookups, [ref.path, f.source.path, a.path]);
  fs.renameSync(a.path, a.path + '.moved');
  assert.equal(f.ready(files, [ref]), false);
  assert.deepEqual(f.exists, []);
  assert.equal(f.ready([...files, ref], [ref]), false);
  assert.deepEqual(f.exists, [ref.path]);
});

test('Keep Both stays unavailable when an earlier alias moves, then the exact file moves', t => {
  const f = fixture(t);
  const exact = f.asset('art.png'), earlier = f.link('prior.png', exact), next = f.asset('next.png');
  // The reference still sees art.png. Switch the two entries one at a time,
  // with the first project comparison of either entry between the switches.
  const changes = [earlier, exact];
  f.disk.afterLookup = file => {
    if (!changes.length || (file !== exact.path && file !== earlier.path)) return;
    f.retarget(changes.shift(), next);
  };
  assert.equal(f.ready([f.source, earlier, exact], [{ ...exact }]), false);
  assert.equal(changes.length, 0);
  assert.deepEqual(f.exists, []);
});

test('Keep Both honors the earlier match when the exact folder alias moves first', t => {
  const f = fixture(t);
  function folder(name) {
    const dir = path.join(path.dirname(f.source.path), name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'art.png'), name);
    return { path: dir };
  }
  const old = folder('old'), next = folder('new');
  const earlier = f.link('earlier', old), exact = f.link('chosen', old);
  const rows = [earlier, exact].map(dir => ({ path: path.join(dir.path, 'art.png') }));
  const changes = [exact, earlier];
  f.disk.afterLookup = file => {
    if (changes.length && rows.some(row => row.path === file)) f.retarget(changes.shift(), next);
  };
  assert.equal(f.ready([f.source, ...rows], [{ ...rows[1] }]), true);
  assert.equal(changes.length, 0);
  assert.deepEqual(f.exists, [rows[1].path]);
});

for (const other of ['earlier alias', 'later alias', 'none']) {
  test('InDesign reference retargeted before its exact row is checked, ' + other, t => {
    const f = fixture(t);
    const a = f.asset('a.png'), b = f.asset('b.png'), ref = f.link('link.png', a);
    const alias = f.link('alias.png', a);
    const files = [f.source, ref, b];
    if (other === 'earlier alias') files.unshift(alias);
    if (other === 'later alias') files.push(alias);
    f.disk.afterLookup = file => {
      if (file !== ref.path) return;
      f.disk.afterLookup = null;
      fs.unlinkSync(file);
      fs.symlinkSync(b.path, file);
    };
    assert.equal(f.ready(files, [{ ...ref }]), other !== 'none');
    assert.deepEqual(f.exists, other === 'none' ? [] : [ref.path]);
    assert.equal(fs.realpathSync.native(ref.path), fs.realpathSync.native(b.path));
  });
}

test('a failed exact comparison cannot retry that row, but a duplicate remains eligible', t => {
  const f = fixture(t);
  const ref = f.link('link.png', f.asset('asset.png'));
  let calls = 0;
  f.disk.beforeLookup = file => {
    if (file === ref.path && ++calls === 2) throw Object.assign(new Error('access'), { code: 'EACCES' });
  };
  assert.equal(f.ready([f.source, ref], [ref]), false);
  assert.equal(calls, 2);
  assert.deepEqual(f.exists, []);
  calls = 0;
  assert.equal(f.ready([f.source, ref, ref], [ref]), true);
  assert.equal(calls, 3);
  assert.deepEqual(f.exists, [ref.path]);
});

test('a repeated reference cannot reuse the preceding disk match', t => {
  const f = fixture(t);
  const ref = f.link('link.png', f.asset('asset.png'));
  let calls = 0;
  f.disk.beforeLookup = file => {
    if (file === ref.path && ++calls === 4) throw Object.assign(new Error('access'), { code: 'EACCES' });
  };
  assert.equal(f.ready([f.source, ref], [ref, ref]), false);
  assert.equal(calls, 4);
  assert.deepEqual(f.exists, [ref.path]);
});

test('unusual project rows retain the short-circuiting scan without reading ahead', t => {
  const f = fixture(t);
  const row = f.asset('asset.png');
  const unexpected = () => { throw new Error('unreachable row'); };
  for (const odd of [null, {}, { path: 4 }, { path: 'relative' }, { path: '/bad\0path' },
    Object.create(row), { get path() { return unexpected(); } },
    new Proxy(row, { get: unexpected, getOwnPropertyDescriptor: unexpected, getPrototypeOf: unexpected })]) {
    assert.equal(f.ready([f.source, row, odd], [row]), true);
    assert.deepEqual(f.lookups, [row.path, f.source.path, row.path]);
  }
  const files = [f.source, row];
  Object.defineProperty(files, 2, { get: unexpected });
  assert.equal(f.ready(files, [row]), true);
  assert.deepEqual(f.lookups, [row.path, f.source.path, row.path]);
});

test('only the original scan reads a proxied reference list', t => {
  const f = fixture(t);
  const row = f.asset('asset.png');
  const reads = [];
  const refs = new Proxy([row], {
    get(target, key) { reads.push(key); return target[key]; },
  });
  assert.equal(f.ready([f.source, row], refs), true);
  assert.deepEqual(reads, ['every', 'length', '0']);
});

test('InDesign preserves the original scan for realpath counters and turn memos', t => {
  const f = fixture(t);
  const row = f.asset('asset.png');
  f.normalize.realpathCounter = { count: 0 };
  assert.equal(f.ready([f.source, row], [row]), true);
  assert.equal(f.normalize.realpathCounter.count, 3);
  f.normalize.realpathCounter = null;
  f.normalize.turnMemo = new Map();
  assert.equal(f.ready([f.source, row], [row]), true);
  assert.deepEqual(f.lookups, [row.path, f.source.path]);
});
