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
  const from = main.indexOf(start);
  const to = main.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `Missing main.js section ${start} through ${end}`);
  return main.slice(from, to);
}

// Execute the real startup gate and serialized cleanup queue. Return the queued
// task so each assertion follows the last filesystem operation, without sleeps.
const cleanup = vm.compileFunction([
  section('const OWNER_ONLY_DIR_MODE =', 'const PACKAGE_TRANSACTION_WORKER_PATH ='),
  section('const CACHE_CLEANUP_BATCH_SIZE =', 'const DEFAULT_NAMING_TEMPLATE ='),
  section('const LOCAL_PROJECT_CACHE_CATEGORIES =', 'const SAFE_FIGMA_ASSET_FORMATS ='),
  section('function hardenOwnerOnlyDirectory(', 'function preflightLocalStorePaths('),
  section('function hardenOwnerOnlyFile(', 'function safeCacheTempPath('),
  'function startup() {',
  section('    const activeProjectCacheIds =', '    // Repair legacy state')
    .replace('scheduleProjectCacheCleanup({', 'return scheduleProjectCacheCleanup({'),
  'return false; }',
  'return { startup, scheduleProjectCacheCleanup, scheduleDeletedProjectCacheCleanup };',
].join('\n'), ['store', 'CrateSqliteStore', 'fs', 'os', 'path', 'crypto']);

// Count only SQLite's JSON parsing, without replacing store.get or global JSON.
const loadStore = vm.compileFunction(fs.readFileSync(require.resolve('../parsers/sqlite-store'), 'utf8'),
  ['require', 'module', 'JSON']);
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const project = n => ({ id: id(n), status: 'paused', files: [] });
const quarantineName = '.crate-cleanup-123-456-abcdef012345';

function fixture(t, projects) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-startup-cache-')));
  const module = { exports: {} };
  let parses = 0;
  loadStore(require, module, {
    parse(...args) { parses++; return JSON.parse(...args); },
    stringify: JSON.stringify,
  });
  const { CrateSqliteStore } = module.exports;
  let store = new CrateSqliteStore({ userDataRealPath: home });
  t.after(() => {
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  store.set('projects', projects);
  store.close();
  store = new CrateSqliteStore({ userDataRealPath: home });
  assert.equal(parses, projects.length, 'one hydration parse per row');
  parses = 0;
  function seed(name, category = 'figma-assets') {
    const dir = path.join(home, '.crate', category, name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'sample.png');
    fs.writeFileSync(file, 'keep');
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(file, 0o644);
    return file;
  }
  const promises = Object.create(fs.promises);
  const io = Object.create(fs, { promises: { value: promises } });
  const apiFor = reader => cleanup(reader, CrateSqliteStore, io, { homedir: () => home }, path, crypto);
  return { store, home, seed, promises, apiFor, parses: () => parses, ...apiFor(store) };
}

function assertHardened(file) {
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
}

for (const [label, categories] of [
  ['Figma', ['figma-assets']],
  ['presentation', ['presentation-assets']],
  ['both active', ['figma-assets', 'presentation-assets']],
]) {
  test(`startup hardens ${label} caches without reparsing the seven stored projects`, async t => {
    const projects = Array.from({ length: 7 }, (_, i) => ({
      ...project(i + 1),
      files: Array.from({ length: 1000 }, (_, j) => ({ name: `asset-${j}.png` })),
    }));
    const { store, seed, startup, parses } = fixture(t, projects);
    const files = projects.flatMap(p => categories.map(category => seed(p.id, category)));
    const revisions = () => projects.map(p => store.getProjectRevisionById(p.id));
    const before = revisions();
    const task = startup();
    const gateParses = parses();
    assert.equal(await task, true);
    const cleanupParses = parses();
    files.forEach(assertHardened);
    assert.deepEqual(revisions(), before);
    assert.deepEqual(store.get('projects'), projects);
    assert.deepEqual({ gateParses, cleanupParses }, { gateParses: 0, cleanupParses: 0 });
  });
}

test('an empty cache tree stays absent and a queued edit needs at most one fresh projects read', async t => {
  const { store, home, seed, parses, startup } = fixture(t, [project(1), project(2)]);
  assert.equal(await startup(), true);
  assert.equal(fs.existsSync(path.join(home, '.crate')), false);
  assert.equal(parses(), 0);

  const file = seed(id(1));
  const first = startup();
  store.upsertProject({ ...project(1), name: 'Changed' });
  assert.equal(await first, true);
  assert.equal(parses(), 2, 'unverified write forces a full read, then both rows are verified');
  assertHardened(file);

  const next = startup();
  store.upsertProject({ ...project(1), name: 'Changed again' });
  const copy = store.get('projects');
  copy[0].id = id(3);
  assert.equal(await next, true);
  assert.equal(parses(), 4, 'the intervening full read already verified the edit');
  assertHardened(file);
  assert.deepEqual(store.get('projects'), [{ ...project(1), name: 'Changed again' }, project(2)]);
});

test('verified IDs follow live order, replacement, rollback, delete and close', t => {
  const { store } = fixture(t, [project(1), project(2)]);
  const ids = () => store.constructor.getVerifiedProjectIds(store);
  ids().pop();
  assert.deepEqual(ids(), [id(1), id(2)], 'caller cannot mutate the ID list');
  store.projectOrder.reverse();
  assert.deepEqual(ids(), [id(2), id(1)]);
  store.projectOrder.reverse();
  store.upsertProject({ ...project(1), name: 'Edit' });
  store.upsertProject(project(1));
  assert.equal(ids(), null, 'even an identical rewrite needs a new parse');
  store.get('projects');
  assert.throws(() => store.transaction(() => {
    store.set('projects', [project(2), project(3)]);
    assert.equal(ids(), null);
    store.get('projects');
    assert.deepEqual(ids(), [id(2), id(3)]);
    throw new Error('rollback');
  }), /rollback/);
  assert.deepEqual(ids(), [id(1), id(2)]);
  assert.deepEqual(store.get('projects'), [project(1), project(2)]);
  store.delete('projects');
  assert.deepEqual(ids(), []);
  store.upsertProject(project(1));
  assert.equal(ids(), null);
  store.get('projects');
  assert.deepEqual(ids(), [id(1)]);
  store.close();
  assert.equal(ids(), null);
});

test('an ID serialized under a different SQLite key always uses the full JSON reader', async t => {
  const mismatch = { ...project(1), toJSON: () => project(2) };
  const { store, seed, startup, parses } = fixture(t, [mismatch]);
  const file = seed(id(2));
  assert.equal(await startup(), true);
  assert.equal(parses(), 3, 'gate, enumeration and active check each read the mismatched row');
  assertHardened(file);
  assert.deepEqual(store.get('projects'), [project(2)]);
});

test('a legacy ID shaped like a quarantine is validated in full and retained', async t => {
  const { seed, startup, parses } = fixture(t, [{ id: quarantineName }]);
  const file = seed(quarantineName);
  assert.equal(await startup(), true);
  assert.equal(parses(), 3);
  assertHardened(file);
});

test('startup honors the first failure of an overridden SQLite row reader', async t => {
  const { store, seed, startup } = fixture(t, [project(1)]);
  const file = seed(id(1));
  let reads = 0;
  store.projectJsonById.get = function (key) {
    if (++reads === 1) throw new Error('unreadable');
    return Map.prototype.get.call(this, key);
  };
  assert.equal(await startup(), false);
  assert.equal(reads, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
});

test('an invalid row at the same revision prevents even a verified neighbor from being touched', async t => {
  const { store, seed, startup, parses } = fixture(t, [project(1), project(2)]);
  const file = seed(id(1));
  const revision = store.getProjectRevisionById(id(2));
  const pending = startup();
  store.projectJsonById.set(id(2), '{');
  assert.equal(await pending, false, 'a row became unreadable while the cleanup was queued');
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  for (const raw of ['{', 'null', '[]', '{}', '{"id":42}', '{"id":".."}', '{"id":"a/b"}', undefined]) {
    if (raw === undefined) store.projectJsonById.delete(id(2));
    else store.projectJsonById.set(id(2), raw);
    const before = parses();
    assert.equal(await startup(), false);
    assert.equal(parses() - before, 2, 'fresh validation must inspect every row');
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    assert.equal(store.getProjectRevisionById(id(2)), revision);
  }
});

test('legacy, fake and overridden readers stay authoritative and a queued close stops cleanup', async t => {
  const { store, seed, startup, apiFor } = fixture(t, [project(1)]);
  const file = seed(id(1));
  let reads = 0;
  const fake = {
    get(key) { assert.equal(key, 'projects'); reads++; return [project(1)]; },
    getVerifiedProjectIds() { return [id(1)]; },
  };
  assert.equal(await apiFor(fake).startup(), true);
  Object.setPrototypeOf(fake, Object.getPrototypeOf(store));
  assert.equal(await apiFor(fake).startup(), true);
  assert.equal(reads, 6);
  assertHardened(file);
  fs.chmodSync(file, 0o644);
  store.get = () => { throw new Error('unreadable'); };
  assert.equal(await startup(), false);
  delete store.get;
  const prototype = Object.getPrototypeOf(store);
  const original = prototype.get;
  prototype.get = () => null;
  assert.equal(await startup(), false);
  prototype.get = original;
  const pending = startup();
  assert.ok(pending instanceof Promise);
  store.close();
  assert.equal(await pending, false);
  assert.equal(await startup(), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
});

test('finishing work on a verified project skips a repeated full read', async t => {
  const { store, seed, parses, scheduleDeletedProjectCacheCleanup } = fixture(t, [
    { ...project(1), status: 'watching' }, project(2),
  ]);
  const file = seed(id(1));
  store.upsertProject({ ...project(2), name: 'Edited' });
  assert.equal(await scheduleDeletedProjectCacheCleanup(id(1)), true);
  assert.equal(parses(), 2, 'an unverified sibling requires a full read');
  assert.equal(await scheduleDeletedProjectCacheCleanup(id(1)), true);
  assert.equal(parses(), 2, 'unchanged, verified rows need no further decoding');

  store.projectJsonById.set(id(2), '{');
  assert.equal(await scheduleDeletedProjectCacheCleanup(id(1)), false);
  assert.equal(parses(), 4, 'a corrupt sibling invalidates the previous proof');
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
});

test('a project restored while completion cleanup is queued keeps its presentation cache', async t => {
  const { store, seed, parses, scheduleDeletedProjectCacheCleanup } = fixture(t, [project(2), project(1)]);
  const file = seed(id(1), 'presentation-assets');
  store.set('projects', [project(2)]);
  const pending = scheduleDeletedProjectCacheCleanup(id(1));
  assert.equal(parses(), 1, 'even verified absence requires a full read before queueing');
  store.upsertProject(project(1));
  assert.equal(await pending, true);
  assertHardened(file);
  assert.deepEqual(store.get('projects'), [project(2), project(1)]);
});

test('an orphan, a prior quarantine and ordinary deletions require fresh reads before removal', async t => {
  for (const [name, run, expected] of [
    [id(1), f => f.startup(), [['rename', 3], ['rm', 4]]],
    [quarantineName, f => f.startup(), [['rm', 1]]],
    [id(1), f => f.scheduleProjectCacheCleanup({ projectIds: [id(1)] }), [['rename', 4], ['rm', 5]]],
    [id(1), f => f.scheduleProjectCacheCleanup({ removeOrphans: true }), [['rename', 4], ['rm', 5]]],
    [id(1), f => f.scheduleDeletedProjectCacheCleanup(id(1)), [['rename', 5], ['rm', 6]]],
  ]) {
    // One other project makes each full read visible as one parse.
    const f = fixture(t, [project(2)]);
    const file = f.seed(name);
    const observed = [];
    for (const action of ['rename', 'rm']) {
      f.promises[action] = (...args) => {
        observed.push([action, f.parses()]);
        return fs.promises[action](...args);
      };
    }
    assert.equal(await run(f), true);
    assert.deepEqual(observed, expected);
    assert.equal(fs.existsSync(file), false);
  }
});

test('losing an active ID after enumeration requires live reads on every quarantine attempt', async t => {
  const { store, seed, startup, parses, promises } = fixture(t, [project(2), project(1)]);
  const file = seed(id(1));
  const category = path.dirname(path.dirname(file));
  const attempts = [];
  promises.opendir = async dir => {
    const opened = await fs.promises.opendir(dir);
    if (dir === category) store.set('projects', [project(2)]);
    return opened;
  };
  promises.rename = async (...args) => {
    attempts.push(parses());
    if (attempts.length === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return fs.promises.rename(...args);
  };
  assert.equal(await startup(), true);
  assert.deepEqual(attempts, [3, 5], 'negative candidate check and two reads per attempt');
  assert.equal(parses(), 6, 'another full read follows rename');
  assert.deepEqual(fs.readdirSync(category), []);
});

for (const phase of ['before', 'after']) {
  test(`reactivation just ${phase} rename preserves and hardens the original cache`, async t => {
    const { store, seed, startup, parses, promises } = fixture(t, [project(2)]);
    const file = seed(id(1));
    const dir = path.dirname(file);
    let renames = 0;
    let atReactivation;
    function reactivate() {
      store.upsertProject(project(1));
      store.get('projects'); // Even with fresh proof, the rename checks must read both rows.
      atReactivation = parses();
    }
    promises.realpath = async target => {
      const result = await fs.promises.realpath(target);
      if (target === dir && phase === 'before' && atReactivation === undefined) reactivate();
      return result;
    };
    promises.rename = async (from, to) => {
      renames++;
      await fs.promises.rename(from, to);
      if (from === dir && phase === 'after') reactivate();
    };
    assert.equal(await startup(), true);
    assert.equal(parses() - atReactivation, 2);
    assert.equal(renames, phase === 'before' ? 0 : 2);
    assert.deepEqual(fs.readdirSync(path.dirname(dir)), [id(1)]);
    assertHardened(file);
  });
}

test('a failed live read after rename leaves the quarantine intact', async t => {
  const { store, seed, startup, promises } = fixture(t, [project(2)]);
  const file = seed(id(1));
  let quarantine;
  promises.rename = async (from, to) => {
    await fs.promises.rename(from, to);
    quarantine = to;
    store.projectJsonById.set(id(2), '{');
  };
  assert.equal(await startup(), false);
  assert.equal(fs.readFileSync(path.join(quarantine, path.basename(file)), 'utf8'), 'keep');
});
