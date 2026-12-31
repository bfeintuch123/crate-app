'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { CrateSqliteStore } = require('../parsers/sqlite-store');

// The shared harness wraps get() to count reads. Restore the stock SQLite
// reader and count parses of the actual project strings instead.
const sqliteGet = CrateSqliteStore.prototype.get;
const compile = Module.prototype._compile;
const main = require.resolve('../main');
let h;
try {
  process.env.CRATE_SFI_BACKEND = 'sqlite';
  Module.prototype._compile = function (source, filename) {
    if (filename === main) source += `
      globalThis.__retiredCleanup = {
        store: () => store,
        replace: value => { store = value; },
        directory: ensureFigmaProjectAssetsDir,
        schedule: scheduleFigmaUnlinkCleanup,
        claim: claimFigmaUnlinkCleanupPath,
        cancel: cancelFigmaUnlinkCleanupJob,
        hydration: figmaHydrationRuns,
        beginReview: beginPackageReviewPreparing,
        endReview: endPackageReviewPreparing,
      };`;
    return compile.call(this, source, filename);
  };
  h = require('./figma-sfi-harness');
} finally {
  Module.prototype._compile = compile;
  CrateSqliteStore.prototype.get = sqliteGet;
}
const cleanup = globalThis.__retiredCleanup;
delete globalThis.__retiredCleanup;
test.beforeEach(() => h.resetSfiState());
test.after(() => h.cleanupHarness());

function fixture(count = 3) {
  const db = cleanup.store();
  const id = randomUUID();
  const peer = randomUUID();
  const dir = cleanup.directory(id);
  const paths = Array.from({ length: count }, (_, i) => path.join(dir, `export-${i}.png`));
  for (const file of paths) fs.writeFileSync(file, path.basename(file));
  const projects = [id, peer].map(key => ({ id: key, status: 'paused', files: [], pendingFiles: [] }));
  db.set('projects', projects);
  return { db, id, paths, projects, start: () => cleanup.schedule(id, paths, { retired: true }) };
}

// The read and its chunk are synchronous. Resume in the gap before the
// next timer, including when the job has already removed some paths.
function afterRead(job, n = 1) {
  const turn = new Promise(resolve => {
    globalThis.__crateSfiCleanupRead = () => {
      if (--n === 0) {
        globalThis.__crateSfiCleanupRead = null;
        resolve();
      }
    };
  });
  return Promise.race([turn, job.done.promise.then(() => assert.fail('expected another cleanup turn'))]);
}

function retained(paths) {
  return paths.filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file, 'utf8'));
}

test('unchanged retired exports parse each stored project once across cleanup turns', async t => {
  const { db, paths, projects, start } = fixture();
  projects[1].files.push({ path: paths[0] });
  projects[1].pendingFiles.push({ path: paths[1] });
  db.set('projects', projects);
  const strings = new Set(db.projectJsonById.values());
  const parse = JSON.parse;
  let parses = 0;
  t.mock.method(JSON, 'parse', (text, ...args) => {
    if (globalThis.__crateSfiInCleanupChunk() && strings.has(text)) parses++;
    return parse(text, ...args);
  });
  let reads = 0;
  globalThis.__crateSfiCleanupRead = () => { reads++; };
  const result = await start().done.promise;
  assert.deepEqual(result, { cancelled: false, kept: 2, removed: 1 });
  assert.deepEqual(retained(paths), ['export-0.png', 'export-1.png']);
  assert.ok(reads >= 2, 'index and unlink perform separate reference checks');
  assert.equal(parses, 2, 'one parse each for the owner and the paused peer');
});

test('a verified pending path at the same revision protects the last export after a yield', async () => {
  const { db, paths, projects, start } = fixture(h.sfi().chunkMaxRows + 1);
  const job = start();
  await afterRead(job, 2);
  assert.ok(job.removed > 0 && job.pending.length > 0);
  const peer = projects[1];
  const revision = db.getProjectRevisionById(peer.id);
  peer.pendingFiles.push({ path: paths.at(-1) });
  db.projectJsonById.set(peer.id, JSON.stringify(peer));
  db.get('projects'); // Another caller verified the changed row before the next chunk.
  assert.equal(db.getProjectRevisionById(peer.id), revision);
  assert.deepEqual(CrateSqliteStore.getVerifiedProjectIds(db), projects.map(p => p.id));
  assert.equal((await job.done.promise).removed, paths.length - 1);
  assert.deepEqual(retained(paths), [path.basename(paths.at(-1))]);
});

test('a one-use project reader cannot seed a stale inventory', async t => {
  const { db, paths, projects, start } = fixture();
  projects[1].files.push({ path: paths[1] });
  db.set('projects', projects);
  db.get = function (...args) {
    if (args[0] !== 'projects' || !globalThis.__crateSfiInCleanupChunk()) return sqliteGet.apply(this, args);
    delete this.get;
    const copy = sqliteGet.apply(this, args);
    copy[1].files = [];
    return copy;
  };
  t.after(() => { delete db.get; });
  await start().done.promise;
  assert.deepEqual(retained(paths), ['export-1.png']);
});

test('an overridden row order that restores itself cannot hide a verified peer', async () => {
  const { db, paths, projects, start } = fixture();
  projects[1].files.push({ path: paths[0] });
  db.set('projects', projects);
  db.get('projects');
  const order = db.projectOrder;
  db.projectOrder = new Proxy(order, {
    get(target, key) {
      if (key !== '1') return target[key];
      db.projectOrder = order;
      return order[0];
    },
  });
  await start().done.promise;
  assert.deepEqual(retained(paths), ['export-0.png']);
});

test('replacing the store with the same IDs uses its current rows', async t => {
  const { db, paths, projects, start } = fixture();
  const dir = fs.mkdtempSync(path.join(h.TEST_HOME, 'replacement-'));
  const alt = new CrateSqliteStore({ userDataRealPath: fs.realpathSync.native(dir) });
  t.after(() => { cleanup.replace(db); alt.close(); });
  projects[0].files.push({ path: paths[0] });
  alt.set('projects', projects);
  alt.get('projects');
  const job = start();
  await afterRead(job);
  cleanup.replace(alt);
  await job.done.promise;
  assert.deepEqual(retained(paths), ['export-0.png']);
});

test('a rollback followed by a committed peer edit protects only the committed path', async () => {
  const { db, paths, projects, start } = fixture();
  const job = start();
  await afterRead(job);
  assert.throws(() => db.transaction(() => {
    db.upsertProject({ ...projects[1], files: [{ path: paths[0] }] });
    db.get('projects');
    throw new Error('abort edit');
  }), /abort edit/);
  db.upsertProject({ ...projects[1], files: [{ path: paths[1] }] });
  await job.done.promise;
  assert.deepEqual(retained(paths), ['export-1.png']);
});

for (const change of ['owner deleted', 'unreadable row', 'reader error', 'review', 'transfer', 'hydration']) {
  test(`retired cleanup keeps all remaining bytes after ${change}`, async t => {
    const { db, id, paths, projects, start } = fixture();
    const job = start();
    await afterRead(job);
    if (change === 'owner deleted') db.set('projects', projects.slice(1));
    if (change === 'unreadable row') {
      const peer = projects[1].id;
      const old = db.projectJsonById.get(peer);
      db.projectJsonById.set(peer, '{');
      t.after(() => db.projectJsonById.set(peer, old));
    }
    if (change === 'reader error') {
      db.get = () => { throw new Error('read failed'); };
      t.after(() => { delete db.get; });
    }
    if (change === 'review') {
      cleanup.beginReview(id);
      t.after(() => cleanup.endReview(id));
    }
    if (change === 'transfer') {
      h.sfi().maps().transferBlocks.set(id, true);
      t.after(() => h.sfi().maps().transferBlocks.delete(id));
    }
    if (change === 'hydration') {
      cleanup.hydration.set(id, {});
      t.after(() => cleanup.hydration.delete(id));
    }
    assert.equal((await job.done.promise).removed, 0);
    assert.deepEqual(retained(paths), ['export-0.png', 'export-1.png', 'export-2.png']);
  });
}

test('a late alias, claim and hard link protect paths joining an active job', async () => {
  const { db, id, paths, projects } = fixture(4);
  const job = cleanup.schedule(id, [paths[0]], { retired: true });
  await afterRead(job);
  const alias = path.join(h.TEST_HOME, 'reference.png');
  fs.symlinkSync(paths[1], alias);
  projects[1].files.push({ path: alias });
  db.set('projects', projects);
  cleanup.claim(id, paths[2]);
  fs.linkSync(paths[3], path.join(h.TEST_HOME, 'hard-link.png'));
  assert.equal(cleanup.schedule(id, paths, { retired: true }), job);
  assert.deepEqual(await job.done.promise, { cancelled: false, kept: 3, removed: 1 });
  assert.deepEqual(retained(paths), ['export-1.png', 'export-2.png', 'export-3.png']);
});

test('cancellation during a render wait leaves a fresh job to validate new references', async t => {
  const { db, id, paths, projects, start } = fixture();
  const job = start();
  await afterRead(job);
  const waiting = Promise.withResolvers();
  const finish = Promise.withResolvers();
  cleanup.hydration.set(id, {
    renderChecks: true,
    finished: { get promise() { waiting.resolve(); return finish.promise; } },
  });
  t.after(() => { cleanup.hydration.delete(id); finish.resolve(); });
  await Promise.race([waiting.promise, job.done.promise.then(() => assert.fail('expected a render wait'))]);
  cleanup.cancel(id);
  assert.equal((await job.done.promise).cancelled, true);
  assert.equal(retained(paths).length, 3);
  projects[0].pendingFiles.push({ path: paths[2] });
  db.set('projects', projects);
  cleanup.hydration.delete(id);
  const next = start();
  finish.resolve();
  assert.deepEqual(await next.done.promise, { cancelled: false, kept: 1, removed: 2 });
  assert.deepEqual(retained(paths), ['export-2.png']);
});
