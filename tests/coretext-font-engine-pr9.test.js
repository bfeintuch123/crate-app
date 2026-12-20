'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const skipNative = process.platform !== 'darwin' || (process.arch !== 'arm64' && process.arch !== 'x64');
if (!skipNative) require('./native-helper-test-binary').ensureNativeHelperTestBinary();
const { NativeHelperClient } = require('../parsers/native-helper');
const {
  NATIVE_HELPER_SOURCE_FILES,
  NATIVE_HELPER_SWIFTC_ARGS,
  NATIVE_HELPER_SWIFTC_TARGETS,
} = require('../scripts/verify-macos-release-app');
const fontHandoff = require('../parsers/font-handoff');
const { buildFont, buildCollection, englishNames, nameRecord } = require('./font-fixtures');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const main = read('main.js');
function mainFunction(name) {
  const asyncStart = main.indexOf('\nasync function ' + name + '(');
  const start = asyncStart >= 0 ? asyncStart : main.indexOf('\nfunction ' + name + '(');
  assert.ok(start >= 0);
  return main.slice(start, main.indexOf('\n}\n', start) + 2);
}

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-font-engine-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test('CoreText helper recipe matches the verifier and preserves deterministic Swift guards', () => {
  const script = read('scripts/build-native-helper.sh');
  const tokens = script.split('/usr/bin/swiftc')[1].split('-o "$slice_out"')[0].replaceAll('\\', '').trim().split(/\s+/);
  const expectedPrefix = [
    ...NATIVE_HELPER_SWIFTC_ARGS.slice(0, 3),
    '-target',
    '"$target"',
    ...NATIVE_HELPER_SWIFTC_ARGS.slice(3),
  ];
  assert.deepEqual(tokens, [...expectedPrefix, ...NATIVE_HELPER_SOURCE_FILES.map(name => '"$SRC_DIR/' + name + '"')]);
  for (const target of NATIVE_HELPER_SWIFTC_TARGETS) {
    assert.ok(script.includes(`compile_slice "${target}"`), `missing target ${target}`);
  }
  assert.match(script, /\/usr\/bin\/lipo -create/);
  assert.deepEqual(NATIVE_HELPER_SWIFTC_ARGS.slice(-4), ['-framework', 'CoreText', '-framework', 'CoreServices']);
  assert.ok(NATIVE_HELPER_SOURCE_FILES.includes('FontOps.swift'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'native/crate-helper')).sort(), [...NATIVE_HELPER_SOURCE_FILES].sort());
  const swift = read('native/crate-helper/FontOps.swift');
  assert.match(swift, /CTFontCollectionCreateFromAvailableFonts/);
  assert.match(swift, /CTFontDescriptorCreateMatchingFontDescriptors/);
  assert.doesNotMatch(swift, /\.sync\b|standardizedFileURL|OSAKit|OSAScript|NSAppleScript|#file|\b(?:assert|precondition|fatalError)\(/);
});

test('client forwards registry deadlines and bounds requests before transport', async () => {
  const client = new NativeHelperClient();
  client.call = (...args) => args;
  assert.deepEqual(client.listFonts(77), ['list_fonts', {}, 77]);
  assert.deepEqual(client.resolveFonts(['A'], 88), ['resolve_fonts', { names: ['A'] }, 88]);
  await assert.rejects(client.resolveFonts(Array(2001).fill('A')), /invalid_font_request/);
});

test('registry uses the native gate and falls back for invalid replies and busy helpers', async () => {
  let native = false;
  let attempts = 0;
  const nativeHelper = {
    listFonts() { attempts++; return { mode: 'list', rows: [] }; },
    resolveFonts() { throw new Error('native_helper_busy'); },
  };
  const registry = vm.runInNewContext(mainFunction('runFontRegistry') + '\nrunFontRegistry', {
    process: { platform: 'darwin' }, canUseNativeProcessWatcher: () => native,
    require: () => ({ nativeHelper }), cachedNativeFontList: load => load(),
    FONT_REGISTRY_TIMEOUT_MS: 500, FONT_REGISTRY_MAX_BUFFER: 4096, MAX_FONT_REGISTRY_RECORDS: 20000,
    parseFontRegistryRow: () => null,
    runOsascriptInPrivateTemp: () => ({ stdout: JSON.stringify({ mode: 'list', fallback: true }) }),
  });
  assert.ok((await registry({ mode: 'list' })).fallback);
  assert.equal(attempts, 0);
  native = true;
  assert.equal((await registry({ mode: 'list' })).rows.length, 0);
  assert.equal(attempts, 1);
  nativeHelper.listFonts = () => ({ mode: 'list', rows: [[]] });
  assert.ok((await registry({ mode: 'list' })).fallback);
  nativeHelper.listFonts = nativeHelper.resolveFonts;
  assert.ok((await registry({ mode: 'list' })).fallback);
});

test('positioned TTC reads skip unrelated bytes and installed-copy offers use the actual instance face', async t => {
  const bytes = buildCollection([
    { extraTables: [['glyf', Buffer.alloc(2 * 1024 * 1024)]] },
    { names: [...englishNames({ postscriptName: 'Flex', version: 'Version 2' }),
      nameRecord(256, 'Bold'), nameRecord(257, 'Flex-Bold')],
      fvar: { instances: [{ subfamilyNameId: 256, postscriptNameId: 257 }] }, fsType: 2 },
  ]);
  const file = path.join(workspace(t), 'Example.ttc');
  fs.writeFileSync(file, bytes);
  const fd = fs.openSync(file, 'r');
  const original = fs.readSync;
  let total = 0;
  let parsed;
  try {
    fs.readSync = function (handle, buffer, offset, length, position) {
      if (handle === fd) {
        assert.ok(Number.isSafeInteger(position));
        total += length;
      }
      return original(handle, buffer, offset, length, position);
    };
    parsed = fontHandoff.readFontFacesFromFd(fd, bytes.length);
  } finally {
    fs.readSync = original;
    fs.closeSync(fd);
  }
  assert.ok(total > 0 && total < 4096);
  assert.deepEqual(parsed, fontHandoff.readFontFaces(bytes));
  assert.equal(parsed.faces[1].restricted, true);
  assert.deepEqual(fontHandoff.findFace(parsed, 'Flex-Bold'), { faceIndex: 1, via: 'named-instance' });
  const confirm = vm.runInNewContext(mainFunction('confirmInstalledFontCandidate') + '\nconfirmInstalledFontCandidate', {
    fontHandoff, getFontLocationExclusion: () => null, inspectFontFile: () => ({ parsed, fingerprint: { state: 'present' } }),
  });
  assert.equal((await confirm('Flex-Bold', { path: file }, { assert() {} })).version, 'Version 2');
  assert.equal(await confirm('Flex-bold', { path: file }, { assert() {} }), null);
});

test('async handle hashes every byte across short reads and leaves the cursor untouched', async t => {
  const file = path.join(workspace(t), 'Regular.ttf');
  const bytes = buildFont({ signature: 'TRUE', extraTables: [['glyf', Buffer.alloc(1024 * 1024 + 3, 37)]] });
  fs.writeFileSync(file, bytes);
  const fd = fs.openSync(file, 'r');
  const handle = await fs.promises.open(file, 'r');
  let total = 0;
  const shortReads = {
    stat: () => handle.stat(),
    async read(buffer, start, length, position) {
      assert.ok(Number.isSafeInteger(position));
      assert.ok(length <= 256 * 1024);
      const result = await handle.read(buffer, start, Math.min(length, 32768), position);
      total += result.bytesRead;
      return result;
    },
  };
  try {
    const expected = crypto.createHash('sha256').update(bytes).digest('hex');
    const facts = await fontHandoff.readFontFactsAsync(shortReads);
    assert.ok(total > bytes.length && total < bytes.length + 4096);
    assert.equal(facts.sha256, expected);
    assert.deepEqual(facts, fontHandoff.readFontFacts(fd));
    assert.deepEqual(await fontHandoff.readFontFactsAsync(handle), facts);
    const header = Buffer.alloc(4);
    assert.equal((await handle.read(header, 0, 4, null)).bytesRead, 4);
    assert.equal(header.readUInt32BE(0), 0x10000);
    assert.throws(() => fontHandoff.readFontFacesFromFd(fd, fontHandoff.MAX_FONT_FILE_BYTES + 1), /too-large/);
    assert.throws(() => fontHandoff.readFontFacesFromFd(fd, 32), /malformed/);
  } finally {
    await handle.close();
    fs.closeSync(fd);
  }
});

test('async inspection checks source and fence, closes the handle and caches only stable facts', async t => {
  const file = path.join(workspace(t), 'Collection.ttc');
  const bytes = buildCollection([{}, { names: englishNames({ postscriptName: 'Other' }), fsType: 2 }]);
  const serialize = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String);
  for (const scenario of ['stable', 'changed', 'replaced', 'stale', 'read-error']) {
    fs.writeFileSync(file, bytes);
    let opened;
    let stale = false;
    const cache = new Map();
    const inspect = vm.runInNewContext(mainFunction('inspectFontFile') + '\ninspectFontFile', {
      fs: { constants: fs.constants, promises: {
        async open(source, flags) {
          assert.ok(flags & fs.constants.O_NOFOLLOW);
          opened = await fs.promises.open(source, flags);
          return opened;
        },
      } },
      fontHandoff: {
        ...fontHandoff,
        async readFontFactsAsync(handle) {
          if (scenario === 'read-error') throw new Error('read failed');
          const facts = await fontHandoff.readFontFactsAsync(handle);
          if (scenario === 'changed') fs.appendFileSync(file, 'changed');
          if (scenario === 'replaced') {
            fs.renameSync(file, file + '.previous');
            fs.writeFileSync(file, bytes);
          }
          if (scenario === 'stale') stale = true;
          return facts;
        },
      },
      store: null, realpathSync: fs.realpathSync, fontFactsCache: cache,
      rememberFontFacts: (key, facts) => cache.set(key, facts),
      serializePackageReviewStat: serialize,
      packageReviewFingerprintsMatch: (left, right) => JSON.stringify(left) === JSON.stringify(right),
      getPackageReviewSourceFingerprint: source => ({
        state: 'present', source: serialize(fs.lstatSync(source, { bigint: true })),
      }),
    });
    const pending = inspect(file, { assert() { if (stale) throw new Error('stale operation'); } });
    if (scenario === 'stale') await assert.rejects(pending, /stale operation/);
    else {
      const result = await pending;
      if (scenario === 'stable') {
        assert.deepEqual(result.parsed, fontHandoff.readFontFaces(bytes));
        assert.equal(result.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
      } else assert.equal(result.fingerprint.state, 'unavailable');
    }
    assert.equal(opened.fd, -1);
    assert.equal(cache.size, scenario === 'stable' ? 1 : 0);
  }
});

test('font listing invalidates on nested directory changes, missing root creation and 30 second TTL', async t => {
  const root = path.join(workspace(t), 'Library', 'Fonts');
  let now = 0;
  let loads = 0;
  const list = fontHandoff.createFontListCache([root], () => now);
  const load = async () => ++loads;
  assert.equal(await list(load), 1);
  const nested = path.join(root, 'Family', 'Styles');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(await list(load), 2);
  assert.equal(await list(load), 2);
  fs.writeFileSync(path.join(nested, 'Bold.otf'), buildFont());
  fs.utimesSync(nested, 100, 100);
  assert.equal(await list(load), 3);
  now = 29999;
  assert.equal(await list(load), 3);
  now = 30000;
  assert.equal(await list(load), 4);
});

test('listing memoizes parent realpaths per walk and still resolves symlink leaves', t => {
  const dir = workspace(t);
  const files = ['a.ttf', 'b.ttf', 'link.ttf'].map(name => path.join(dir, name));
  for (const file of files.slice(0, 2)) fs.writeFileSync(file, buildFont());
  fs.symlinkSync(files[0], files[2]);
  const calls = [];
  const resolve = fontHandoff.createFontPathResolver(file => { calls.push(file); return fs.realpathSync(file); });
  assert.deepEqual(files.map(resolve), files.map(file => fs.realpathSync(file)));
  assert.deepEqual(calls, [dir, files[2]]);
});

test('arm64 macOS CoreText lists registered faces and resolves an exact name', { skip: skipNative }, async t => {
  const client = new NativeHelperClient();
  t.after(() => client.shutdown());
  const listed = await client.listFonts();
  assert.equal(listed.mode, 'list');
  assert.ok(listed.rows.length > 0 && listed.rows.length <= 20000);
  for (let i = 1; i < listed.rows.length; i++) {
    assert.ok(Buffer.compare(Buffer.from(listed.rows[i - 1][0]), Buffer.from(listed.rows[i][0])) <= 0);
  }
  const face = listed.rows.find(([name]) => name === 'Helvetica') ||
    listed.rows.find(([name, , , file]) => /^[A-Za-z][A-Za-z0-9-]+$/.test(name) && file.startsWith('/System/Library/Fonts/'));
  assert.ok(face);
  const resolved = await client.resolveFonts([face[0], 'CrateSyntheticMissingFont-PR9']);
  assert.equal(resolved.mode, 'resolve');
  assert.ok(resolved.results[face[0]].some(row => row[0] === face[0] && row[3] === face[3]));
  assert.deepEqual(resolved.results['CrateSyntheticMissingFont-PR9'], []);
});
