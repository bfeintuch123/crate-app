'use strict';

// PR 1A: per-namespace stat-cache caps and lazy LRU, the strict live-verified
// 'scan-parse:v<N>' / 'content-fingerprint' caches, O(1) provenance
// observation dedupe, and the scoped main.js changes (Add Files content
// fingerprints warmed off the main thread, pending rows indexed, owner notes
// indexed). Synthetic files only, in private temporary directories.

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { CrateSqliteStore, STAT_CACHE_NAMESPACE_LIMITS, SQLITE_FILENAME } = require('../parsers/sqlite-store');
const provenance = require('../provenance');

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function makeDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  const realDir = fs.realpathSync.native(dir);
  t.after(() => fs.rmSync(realDir, { recursive: true, force: true }));
  return realDir;
}

function openStore(t, userData = makeDir(t, 'crate-pr1a-store-'), options = {}) {
  const store = new CrateSqliteStore({ userDataRealPath: userData, ...options });
  t.after(() => store.close());
  return store;
}

const bigStat = filePath => fs.statSync(filePath, { bigint: true });

// Waits until the file's ctime/mtime can move on this filesystem, so a same-size
// rewrite is observable at nanosecond precision.
function rewriteSameSize(filePath, text) {
  const before = bigStat(filePath);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    fs.writeFileSync(filePath, text);
    const after = bigStat(filePath);
    if (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return after;
    const until = Date.now() + 2;
    while (Date.now() < until) { /* let the clock tick */ }
  }
  throw new Error('filesystem time did not advance');
}

function statCacheRowCount(store, namespace) {
  return Number(store.db.prepare('SELECT COUNT(*) AS count FROM file_stat_cache WHERE namespace = ?').get(namespace).count);
}

// ---------------------------------------------------------------------------
// Step 2: strict, live-verified scan-parse and content-fingerprint caches
// ---------------------------------------------------------------------------

function advanceCacheClock(t) {
  const now = Date.now;
  Date.now = () => now() + 10_000;
  t.after(() => { Date.now = now; });
}

for (const kind of ['scan-parse', 'content-fingerprint']) {
  const get = (store, options) => (kind === 'scan-parse' ? store.getScanParseCache(options) : store.getContentFingerprintCache(options));
  const set = (store, options) => (kind === 'scan-parse' ? store.setScanParseCache(options) : store.setContentFingerprintCache(options));

  test(`${kind}: requires an explicit path or descriptor and refuses recent timestamps and symlinks`, t => {
    const root = makeDir(t, 'crate-strict-cache-');
    const filePath = path.join(root, 'MixedCase.ai');
    const store = openStore(t);
    fs.writeFileSync(filePath, 'fresh');
    const stat = bigStat(filePath);
    const options = { cacheKey: filePath, schemaVersion: 1, stat, payload: 'result' };
    const now = Date.now;
    let clock = Number(stat.ctimeNs / 1_000_000n);
    Date.now = () => clock;
    t.after(() => { Date.now = now; });
    assert.equal(set(store, { ...options, filePath }), false, 'recent bytes cannot be persisted');
    clock += 10000;
    assert.equal(get(store, { ...options, filePath }), null, 'aging alone cannot create a hit');
    assert.equal(set(store, options), false);
    assert.equal(set(store, { ...options, filePath }), true);
    assert.equal(get(store, options), null);
    const alias = path.join(root, 'alias.ai');
    fs.symlinkSync(filePath, alias);
    assert.equal(get(store, { ...options, filePath: alias }), null);
    assert.equal(set(store, { ...options, filePath: alias }), false);
    assert.equal(get(store, { ...options, filePath }).payload, 'result');
    for (const field of ['mtimeNs', 'ctimeNs']) {
      const recent = { ...stat, [field]: BigInt(clock - 1000) * 1_000_000n };
      store._liveFileStat = () => recent;
      assert.equal(set(store, { ...options, filePath, stat: recent }), false, field);
    }
  });

  test(`${kind}: hit on an identical live identity; miss on any edit, save, replacement or schema bump`, t => {
    advanceCacheClock(t);
    const store = openStore(t);
    const dir = makeDir(t, `crate-pr1a-${kind}-`);
    const filePath = path.join(dir, 'Synthetic.ai');
    fs.writeFileSync(filePath, 'synthetic bytes v1');
    const stat = bigStat(filePath);
    const payload = { links: ['/Users/synthetic/Links/a.png'], count: 1 };

    assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }), null, 'cold miss');
    assert.equal(set(store, { cacheKey: filePath, filePath, schemaVersion: 1, stat, payload }), true);
    const hit = get(store, { cacheKey: filePath, filePath, schemaVersion: 1 });
    assert.deepEqual(hit.payload, payload, 'identical (dev, ino, size, mtimeNs, ctimeNs, schemaVersion) hits');
    assert.equal(typeof hit.stat.mtimeNs, 'bigint', 'the lookup took its own nanosecond live stat');

    // An open descriptor is verified with fstat.
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      assert.deepEqual(get(store, { cacheKey: filePath, schemaVersion: 1, fd }).payload, payload);
    } finally { fs.closeSync(fd); }

    // (d) schema bump
    assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion: 2 }), null, 'schema bump misses');

    // (a) byte edit changing size
    fs.writeFileSync(filePath, 'synthetic bytes v1 plus more');
    assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }), null, 'size change misses');

    // (b) same-size edit advancing mtimeNs/ctimeNs
    fs.writeFileSync(filePath, 'synthetic bytes v1');
    const sameSize = bigStat(filePath);
    assert.equal(set(store, { cacheKey: filePath, filePath, schemaVersion: 1, stat: sameSize, payload }), true);
    assert.ok(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }), 're-cached');
    const rewritten = rewriteSameSize(filePath, 'synthetic bytes V1');
    assert.equal(rewritten.size, sameSize.size, 'same size');
    assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }), null, 'same-size save misses on mtimeNs/ctimeNs');

    // (c) atomic rename replacing the inode, same bytes and size
    assert.equal(set(store, { cacheKey: filePath, filePath, schemaVersion: 1, stat: rewritten, payload }), true);
    assert.ok(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }));
    const temp = path.join(dir, 'Synthetic.ai.tmp');
    fs.writeFileSync(temp, 'synthetic bytes V1');
    fs.renameSync(temp, filePath);
    assert.notEqual(bigStat(filePath).ino, rewritten.ino, 'the rename replaced the inode');
    assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }), null, 'atomic replacement misses');

    // A deleted file never hits.
    assert.equal(set(store, { cacheKey: filePath, filePath, schemaVersion: 1, stat: bigStat(filePath), payload }), true);
    fs.rmSync(filePath);
    assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }), null, 'missing file misses');
  });

  test(`${kind}: a write is refused when the file changed after its pre-read stat, and loose stats are refused`, t => {
    advanceCacheClock(t);
    const store = openStore(t);
    const dir = makeDir(t, `crate-pr1a-${kind}-write-`);
    const filePath = path.join(dir, 'Synthetic.png');
    fs.writeFileSync(filePath, 'before parse');
    const preRead = bigStat(filePath);
    fs.writeFileSync(filePath, 'changed while parsing');
    assert.equal(set(store, { cacheKey: filePath, filePath, schemaVersion: 1, stat: preRead, payload: 'stale' }), false,
      'a result computed from older bytes is never stored');
    assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion: 1 }), null);

    const numberStat = fs.statSync(filePath); // millisecond times only
    assert.equal(set(store, { cacheKey: filePath, filePath, schemaVersion: 1, stat: numberStat, payload: 'loose' }), false,
      'a stat without nanosecond times is refused');
    assert.equal(set(store, { cacheKey: 'relative/path.png', filePath, schemaVersion: 1, stat: bigStat(filePath), payload: 'x' }), false);
    for (const schemaVersion of [0, -1, 1.5, '1', null]) {
      assert.equal(set(store, { cacheKey: filePath, filePath, schemaVersion, stat: bigStat(filePath), payload: 'x' }), false);
      assert.equal(get(store, { cacheKey: filePath, filePath, schemaVersion }), null);
    }
  });
}

test('strict caches: each of dev, ino, size, mtimeNs and ctimeNs alone decides a miss, nanosecond for nanosecond', t => {
  const store = openStore(t);
  const dir = makeDir(t, 'crate-pr1a-fields-');
  const filePath = path.join(dir, 'Synthetic.ai');
  fs.writeFileSync(filePath, 'bytes');
  // Drive the live stat directly so exactly one field differs at a time.
  const base = { dev: 16777220n, ino: 4242n, size: 5n, mtimeNs: 1765000000123456789n, ctimeNs: 1765000000987654321n };
  let live = base;
  store._liveFileStat = () => ({ ...live, isFile: () => true });
  for (const kind of ['scan', 'content']) {
    const get = () => (kind === 'scan' ? store.getScanParseCache({ cacheKey: filePath, filePath, schemaVersion: 1 }) : store.getContentFingerprintCache({ cacheKey: filePath, filePath, schemaVersion: 1 }));
    const set = () => (kind === 'scan' ? store.setScanParseCache({ cacheKey: filePath, filePath, schemaVersion: 1, stat: base, payload: kind }) : store.setContentFingerprintCache({ cacheKey: filePath, filePath, schemaVersion: 1, stat: base, payload: kind }));
    live = base;
    assert.equal(set(), true);
    assert.equal(get().payload, kind);
    for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
      live = { ...base, [field]: base[field] + 1n };
      assert.equal(get(), null, `${kind}: ${field} + 1 misses`);
    }
    live = { ...base, mtimeNs: base.mtimeNs - 1n };
    assert.equal(get(), null, `${kind}: 1 ns earlier misses`);
    live = base;
    assert.equal(get().payload, kind, `${kind}: identical identity still hits`);
  }
  // The same comparator guards the legacy getter.
  const legacy = { dev: 1, ino: 2, size: 3, mtimeNs: 4n, ctimeNs: 5n };
  assert.equal(store.setStatCache('font-inspect', '/Users/synthetic/F.otf', legacy, 1), true);
  for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
    const changed = { ...legacy, [field]: typeof legacy[field] === 'bigint' ? legacy[field] + 1n : legacy[field] + 1 };
    assert.equal(store.getStatCache('font-inspect', '/Users/synthetic/F.otf', changed), null, `legacy: ${field} misses`);
  }
});

test('scan-parse and content-fingerprint entries for the same path stay separate and survive a restart', t => {
  advanceCacheClock(t);
  const userData = makeDir(t, 'crate-pr1a-restart-');
  const dir = makeDir(t, 'crate-pr1a-restart-asset-');
  const filePath = path.join(dir, 'Synthetic.pdf');
  fs.writeFileSync(filePath, '%PDF synthetic');
  const stat = bigStat(filePath);
  let store = new CrateSqliteStore({ userDataRealPath: userData });
  assert.equal(store.setScanParseCache({ cacheKey: filePath, filePath, schemaVersion: 3, stat, payload: { parsed: true } }), true);
  assert.equal(store.setContentFingerprintCache({ cacheKey: filePath, filePath, schemaVersion: 1, stat, payload: `14:${'a'.repeat(64)}` }), true);
  store.close();
  store = openStore(t, userData);
  assert.deepEqual(store.getScanParseCache({ cacheKey: filePath, filePath, schemaVersion: 3 }).payload, { parsed: true });
  assert.equal(store.getContentFingerprintCache({ cacheKey: filePath, filePath, schemaVersion: 1 }).payload, `14:${'a'.repeat(64)}`);
  assert.equal(store.getScanParseCache({ cacheKey: filePath, filePath, schemaVersion: 1 }), null, 'another scan-parse version is another namespace');
  // The legacy getter cannot read a strict entry with a loose stat.
  assert.equal(store.getStatCache('content-fingerprint', filePath, fs.statSync(filePath)), null);
});

// ---------------------------------------------------------------------------
// Step 1: per-namespace caps, lazy LRU, batch writes, schema migration
// ---------------------------------------------------------------------------

test('stat cache: filling raster-thumbnail past its cap never evicts scan-parse, font-inspect or content-fingerprint entries', t => {
  advanceCacheClock(t);
  assert.deepEqual({ ...STAT_CACHE_NAMESPACE_LIMITS }, {
    'raster-thumbnail': 2000, 'font-inspect': 4000, 'scan-parse': 4000, 'content-fingerprint': 4000,
  });
  const store = openStore(t);
  const dir = makeDir(t, 'crate-pr1a-evict-');
  const strictFile = path.join(dir, 'Strict.ai');
  fs.writeFileSync(strictFile, 'strict');
  const strictStat = bigStat(strictFile);
  assert.equal(store.setScanParseCache({ cacheKey: strictFile, filePath: strictFile, schemaVersion: 1, stat: strictStat, payload: 'scan' }), true);
  assert.equal(store.setContentFingerprintCache({ cacheKey: strictFile, filePath: strictFile, schemaVersion: 1, stat: strictStat, payload: 'content' }), true);
  const fontStat = { dev: 1, ino: 2, size: 3, mtimeNs: 4n, ctimeNs: 5n };
  assert.equal(store.setStatCache('font-inspect', '/Users/synthetic/Font.otf', fontStat, { sha256: 'f' }), true);

  const thumb = index => ({
    namespace: 'raster-thumbnail',
    cacheKey: `/Users/synthetic/Thumbs/${index}.png`,
    stat: { dev: 9, ino: 1000 + index, size: index, mtimeNs: BigInt(index), ctimeNs: BigInt(index) },
    payload: { dataUrl: 'data:image/png;base64,AA==' },
  });
  // Batch fill, then single writes that cross several eviction checkpoints.
  assert.equal(store.setStatCacheBatch(Array.from({ length: 2100 }, (_, index) => thumb(index))), 2100);
  for (let index = 2100; index < 2300; index += 1) {
    const entry = thumb(index);
    assert.equal(store.setStatCache(entry.namespace, entry.cacheKey, entry.stat, entry.payload), true);
  }
  const thumbs = statCacheRowCount(store, 'raster-thumbnail');
  assert.ok(thumbs <= 2000 + 64, `raster-thumbnail stays near its own cap (${thumbs})`);
  assert.ok(thumbs >= 2000 - 64, `raster-thumbnail is trimmed, not cleared (${thumbs})`);
  assert.equal(store.getScanParseCache({ cacheKey: strictFile, filePath: strictFile, schemaVersion: 1 }).payload, 'scan');
  assert.equal(store.getContentFingerprintCache({ cacheKey: strictFile, filePath: strictFile, schemaVersion: 1 }).payload, 'content');
  assert.deepEqual(store.getStatCache('font-inspect', '/Users/synthetic/Font.otf', fontStat), { sha256: 'f' });
  // The newest thumbnails survive; the oldest were evicted.
  const newest = thumb(2299);
  assert.deepEqual(store.getStatCache(newest.namespace, newest.cacheKey, newest.stat), newest.payload);
});

test('stat cache: scan-parse versions share one family cap and the oldest rows go first', t => {
  const store = openStore(t, undefined, { statCacheNamespaceLimits: { 'scan-parse': 64 } });
  const dir = makeDir(t, 'crate-pr1a-family-');
  const files = [];
  for (let index = 0; index < 140; index += 1) {
    const filePath = path.join(dir, `File-${index}.ai`);
    fs.writeFileSync(filePath, `bytes ${index}`);
    files.push(filePath);
  }
  const now = Date.now;
  let clock = now() + 10_000;
  Date.now = () => clock;
  t.after(() => { Date.now = now; });
  for (let index = 0; index < files.length; index += 1) {
    clock += 1;
    const schemaVersion = index < 70 ? 1 : 2;
    assert.equal(store.setScanParseCache({ cacheKey: files[index], filePath: files[index], schemaVersion, stat: bigStat(files[index]), payload: index }), true);
  }
  const family = Number(store.db.prepare("SELECT COUNT(*) AS count FROM file_stat_cache WHERE namespace LIKE 'scan-parse:%'").get().count);
  assert.ok(family <= 64 + 64, `family stays bounded (${family})`);
  assert.equal(store.getScanParseCache({ cacheKey: files[0], filePath: files[0], schemaVersion: 1 }), null, 'oldest v1 rows evicted first');
  assert.equal(store.getScanParseCache({ cacheKey: files[139], filePath: files[139], schemaVersion: 2 }).payload, 139, 'newest v2 rows kept');
});

test('stat cache: a hit refreshes its LRU time lazily (only when older than 60 s)', t => {
  const store = openStore(t);
  const stat = { dev: 1, ino: 1, size: 1, mtimeNs: 1n, ctimeNs: 1n };
  assert.equal(store.setStatCache('font-inspect', '/Users/synthetic/a.otf', stat, { ok: true }), true);
  const accessedAt = () => Number(store.db.prepare('SELECT accessed_at FROM file_stat_cache WHERE cache_key = ?').get('/Users/synthetic/a.otf').accessed_at);
  const written = accessedAt();
  store.getStatCache('font-inspect', '/Users/synthetic/a.otf', stat);
  assert.equal(accessedAt(), written, 'a fresh row is not rewritten on a hit');
  store.db.prepare('UPDATE file_stat_cache SET accessed_at = ? WHERE cache_key = ?').run(written - 120_000, '/Users/synthetic/a.otf');
  assert.deepEqual(store.getStatCache('font-inspect', '/Users/synthetic/a.otf', stat), { ok: true });
  assert.ok(accessedAt() >= written, 'a stale row is touched on a hit');
  const miss = { ...stat, size: 2 };
  store.db.prepare('UPDATE file_stat_cache SET accessed_at = ? WHERE cache_key = ?').run(5, '/Users/synthetic/a.otf');
  assert.equal(store.getStatCache('font-inspect', '/Users/synthetic/a.otf', miss), null);
  assert.equal(accessedAt(), 5, 'a miss never touches the row');
});

test('stat cache: setStatCacheBatch writes in one transaction, skips invalid entries and rolls back on failure', t => {
  const store = openStore(t);
  const stat = index => ({ dev: 1, ino: index, size: index, mtimeNs: BigInt(index), ctimeNs: BigInt(index) });
  const written = store.setStatCacheBatch([
    { namespace: 'font-inspect', cacheKey: '/Users/synthetic/1.otf', stat: stat(1), payload: 1 },
    { namespace: 'font-inspect', cacheKey: '/Users/synthetic/2.otf', stat: null, payload: 2 },
    { namespace: 7, cacheKey: '/Users/synthetic/3.otf', stat: stat(3), payload: 3 },
    null,
    { namespace: 'font-inspect', cacheKey: '/Users/synthetic/4.otf', stat: stat(4), payload: 4 },
  ]);
  assert.equal(written, 2);
  assert.equal(store.getStatCache('font-inspect', '/Users/synthetic/1.otf', stat(1)), 1);
  assert.equal(store.getStatCache('font-inspect', '/Users/synthetic/4.otf', stat(4)), 4);
  assert.equal(store.setStatCacheBatch([]), 0);
  assert.equal(store.setStatCacheBatch('nope'), 0);

  // A failing write inside the batch rolls the whole batch back.
  const upsert = store.stmts.upsertStatCache;
  let calls = 0;
  store.stmts.upsertStatCache = { run(...args) { calls += 1; if (calls === 2) throw new Error('synthetic write failure'); return upsert.run(...args); } };
  try {
    assert.equal(store.setStatCacheBatch([
      { namespace: 'font-inspect', cacheKey: '/Users/synthetic/5.otf', stat: stat(5), payload: 5 },
      { namespace: 'font-inspect', cacheKey: '/Users/synthetic/6.otf', stat: stat(6), payload: 6 },
    ]), 0);
  } finally { store.stmts.upsertStatCache = upsert; }
  assert.equal(store.getStatCache('font-inspect', '/Users/synthetic/5.otf', stat(5)), null, 'rolled back');
  assert.equal(store.inTransaction, false);
});

test('stat cache: a database created before PR 1A opens cleanly, gains the namespace index and keeps its rows', t => {
  const userData = makeDir(t, 'crate-pr1a-migrate-');
  const dbPath = path.join(userData, SQLITE_FILENAME);
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE file_stat_cache (
      namespace TEXT NOT NULL, cache_key TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL,
      size INTEGER NOT NULL, mtime_ns TEXT NOT NULL, ctime_ns TEXT NOT NULL,
      payload_json TEXT NOT NULL, accessed_at INTEGER NOT NULL, PRIMARY KEY (namespace, cache_key));
    CREATE INDEX idx_file_stat_cache_accessed ON file_stat_cache(accessed_at);
  `);
  legacy.prepare('INSERT INTO file_stat_cache VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('font-inspect', '/Users/synthetic/Legacy.otf', '1', '2', 3, '4', '5', JSON.stringify({ legacy: true }), 1);
  legacy.close();
  fs.chmodSync(dbPath, 0o600);

  const store = openStore(t, userData);
  const indexes = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'file_stat_cache'").all().map(row => row.name);
  assert.ok(indexes.includes('idx_file_stat_cache_namespace_accessed'));
  assert.ok(indexes.includes('idx_file_stat_cache_accessed'), 'the earlier index is kept');
  assert.deepEqual(store.getStatCache('font-inspect', '/Users/synthetic/Legacy.otf', { dev: 1, ino: 2, size: 3, mtimeNs: 4n, ctimeNs: 5n }), { legacy: true });
  // Reopening again is a no-op migration.
  store.close();
  const again = openStore(t, userData);
  assert.deepEqual(again.getStatCache('font-inspect', '/Users/synthetic/Legacy.otf', { dev: 1, ino: 2, size: 3, mtimeNs: 4n, ctimeNs: 5n }), { legacy: true });
});

test('stat cache: the legacy get/set signatures keep their millisecond fallback', t => {
  const store = openStore(t);
  const dir = makeDir(t, 'crate-pr1a-legacy-');
  const filePath = path.join(dir, 'thumb.png');
  fs.writeFileSync(filePath, 'png');
  const st = fs.statSync(filePath);
  assert.equal(store.setStatCache('raster-thumbnail', filePath, st, { dataUrl: 'x' }), true);
  assert.deepEqual(store.getStatCache('raster-thumbnail', filePath, st), { dataUrl: 'x' });
  store.clearStatCache('raster-thumbnail');
  assert.equal(store.getStatCache('raster-thumbnail', filePath, st), null);
});

// ---------------------------------------------------------------------------
// provenance.js: O(1) observation dedupe, byte-identical to the linear search
// ---------------------------------------------------------------------------

// The pre-PR-1A implementations, kept verbatim as the reference.
function referenceNormalizeForHash(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(item => referenceNormalizeForHash(item) ?? null);
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const normalized = {};
    for (const key of Object.keys(value).sort()) {
      const nextValue = referenceNormalizeForHash(value[key]);
      if (nextValue !== undefined) normalized[key] = nextValue;
    }
    return normalized;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'boolean') return value;
  return String(value);
}
const referenceJsonObject = value => (value !== null && typeof value === 'object' && !Array.isArray(value)
  ? JSON.parse(JSON.stringify(referenceNormalizeForHash(value)))
  : {});
function referenceAppend(prov, input) {
  const observation = provenance.createObservationRecord(input);
  const existing = prov.observations.find(item => item && item.dedupeKey === observation.dedupeKey);
  if (existing) return { observation: existing, added: false };
  prov.observations.push(observation);
  return { observation, added: true };
}

// Observations whose index differs by a multiple of 1,300 share one dedupe key
// (the key covers observer kind, kind, project, session, subject, object and
// relation; observedAt and payload vary).
function syntheticObservation(index, observedAt) {
  const k = index % 1300;
  return {
    projectId: 'proj-synthetic',
    sessionId: 'session-1',
    observedAt,
    kind: 'session_observed_file',
    observer: { kind: k % 3 ? 'parser' : 'lsof', method: `m-${index % 5}`, extra: index % 2 ? undefined : -0 },
    subjectNodeId: `node_session_${k % 7}`,
    objectNodeId: `node_file_${k}`,
    relationType: 'session_observed_file',
    confidence: 'likely',
    payload: { path: ` /Users/synthetic/file-${index % 1300}.png `, list: [1, undefined, NaN, -0, new Date(0)], nested: { b: 2, a: 1 } },
  };
}

test('provenance: normalized observer/payload JSON matches the JSON round trip exactly', () => {
  const sparse = [1, , 3]; // eslint-disable-line no-sparse-arrays
  const protoKeyed = JSON.parse('{"__proto__": {"polluted": true}, "safe": 1}');
  const cases = [
    { a: ' x ', b: [1, undefined, null, NaN, Infinity, -0], c: new Date(0), d: true, e: 10n, f: undefined },
    { sparse, nested: { deep: [{ z: 1, a: -0 }] } },
    protoKeyed,
    { '10': 'ten', '2': 'two', b: 'b', a: 'a' },
    { map: new Map([[1, 2]]), boxed: new String('xy'), sym: Symbol('s') },
  ];
  for (const payload of cases) {
    const record = provenance.createObservationRecord({ payload, observer: payload, kind: 'k', observedAt: 1 });
    const expected = referenceJsonObject(payload);
    assert.equal(JSON.stringify(record.payload), JSON.stringify(expected));
    assert.deepEqual(record.payload, expected);
    assert.deepEqual(record.observer, { ...referenceJsonObject(payload), kind: record.observer.kind });
    assert.equal(Object.getPrototypeOf(record.payload), Object.prototype, 'no stray prototype survives');
    assert.equal(record.payload.polluted, undefined);
  }
});

test('provenance: indexed dedupe yields byte-identical provenance to the linear search across 2,600 observations', () => {
  const indexed = provenance.createEmptyProvenance({ sessionId: 'session-1' });
  const linear = provenance.createEmptyProvenance({ sessionId: 'session-1' });
  for (let index = 0; index < 2600; index += 1) {
    const input = syntheticObservation(index, 1000 + index);
    const actual = provenance.appendObservation(indexed, input);
    const expected = referenceAppend(linear, input);
    assert.equal(actual.added, expected.added, `observation ${index}`);
    assert.equal(actual.observation.id, expected.observation.id);
  }
  assert.equal(indexed.observations.length, 1300, 'every distinct observation kept once, every repeat deduplicated');
  assert.equal(JSON.stringify(indexed), JSON.stringify(linear));
});

test('provenance: no new observation is dropped when the observations array is changed outside appendObservation', () => {
  const prov = provenance.createEmptyProvenance({ sessionId: 'session-1' });
  const reference = provenance.createEmptyProvenance({ sessionId: 'session-1' });
  const both = (fn) => { fn(prov); fn(reference); };
  const append = input => {
    const actual = provenance.appendObservation(prov, input);
    const expected = referenceAppend(reference, input);
    assert.equal(actual.added, expected.added);
  };
  for (let index = 0; index < 300; index += 1) append(syntheticObservation(index, index));
  // External push, splice, in-place replacement and array replacement.
  both(p => p.observations.push(provenance.createObservationRecord(syntheticObservation(5000, 1))));
  append(syntheticObservation(5000, 2)); // now a duplicate of the external push
  both(p => p.observations.splice(10, 5));
  for (let index = 8; index < 20; index += 1) append(syntheticObservation(index, 9000 + index)); // 10..14 re-added
  both(p => { p.observations[3] = provenance.createObservationRecord(syntheticObservation(7000, 3)); });
  append(syntheticObservation(3, 1)); // its old slot was replaced: it is new again
  append(syntheticObservation(7000, 4)); // duplicate of the in-place replacement
  both(p => { p.observations = p.observations.slice(0, 50); });
  for (let index = 0; index < 400; index += 1) append(syntheticObservation(index, 20000 + index));
  both(p => { p.observations[60].dedupeKey = 'externally-renamed'; });
  append(syntheticObservation(60, 1)); // the key left the array: new again
  assert.equal(JSON.stringify(prov), JSON.stringify(reference));
  const keys = prov.observations.map(item => item.dedupeKey);
  assert.equal(new Set(keys).size, keys.length, 'no duplicate keys were introduced');
});

// ---------------------------------------------------------------------------
// main.js (scoped): owner-note index, Add Files content fingerprints, pins
// ---------------------------------------------------------------------------

function extractTopLevel(name) {
  const starts = [`\nfunction ${name}(`, `\nasync function ${name}(`, `\nclass ${name} `];
  const start = starts.map(marker => mainSource.indexOf(marker)).filter(index => index >= 0).sort((a, b) => a - b)[0];
  assert.ok(start >= 0, `missing ${name}`);
  const end = mainSource.indexOf('\n}\n', start + 1);
  assert.ok(end > start, `unterminated ${name}`);
  return mainSource.slice(start + 1, end + 2);
}

function sliceMain(start, end) {
  const a = mainSource.indexOf(start);
  const b = mainSource.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `Missing main.js section ${start} -> ${end}`);
  return mainSource.slice(a, b);
}

test('main.js: owner notes over one row index make the same noteDependencyOwner calls as one pass per note', () => {
  const context = {
    path,
    MAX_DEPENDENCY_OWNERS: 3,
    OWNER_RECORD_ELIGIBLE_SOURCES: new Set(['scan-on-open', 'lsof', 'manual-browse']),
    getFileCaptureSource: file => file && file.source,
    isScanOnSaveEmbeddedPsdFile: file => !!(file && file.source === 'scan-on-save-embedded'),
    normalizeTrackedFilePath: filePath => (typeof filePath === 'string' && filePath.trim() ? path.resolve(filePath.trim()).toLowerCase() : ''),
  };
  vm.createContext(context);
  vm.runInContext([extractTopLevel('noteDependencyOwner'), extractTopLevel('noteDependencyOwnerOnRows'),
    extractTopLevel('noteDependencyOwnersOnRows'), 'globalThis.api = { noteDependencyOwnerOnRows, noteDependencyOwnersOnRows };'].join('\n'), context);
  const { noteDependencyOwnerOnRows, noteDependencyOwnersOnRows } = context.api;
  const makeRows = () => [
    { path: '/Users/Synthetic/A.png', source: 'scan-on-open' },
    { path: '/users/synthetic/a.png', source: 'lsof' },
    { path: '/Users/synthetic/B.png', source: 'manual-browse', dependencyOwners: ['/Users/synthetic/Doc1.ai'] },
    { path: null, source: 'figma-auto' },
    null,
    { path: '/Users/synthetic/C.png', source: 'scan-on-save-embedded' },
    { path: '/Users/synthetic/D.png', source: 'scan-on-open' },
  ];
  const notes = [
    ['/Users/synthetic/a.png', '/Users/synthetic/Doc1.ai'],
    ['/Users/synthetic/A.png', '/Users/synthetic/Doc2.ai'],
    ['/Users/synthetic/B.png', '/Users/synthetic/Doc1.ai'],
    ['/Users/synthetic/D.png', '/Users/synthetic/Doc1.ai'],
    ['/Users/synthetic/D.png', '/Users/synthetic/Doc2.ai'],
    ['/Users/synthetic/D.png', '/Users/synthetic/Doc3.ai'],
    ['/Users/synthetic/D.png', '/Users/synthetic/Doc4.ai'],
    ['', '/Users/synthetic/Doc1.ai'],
    ['/Users/synthetic/C.png', '/Users/synthetic/Doc1.ai'],
    ['/Users/synthetic/missing.png', '/Users/synthetic/Doc1.ai'],
  ];
  for (let prefix = 0; prefix <= notes.length; prefix += 1) {
    const expectedRows = makeRows();
    let expectedChanged = false;
    for (const [assetPath, ownerPath] of notes.slice(0, prefix)) expectedChanged = noteDependencyOwnerOnRows(expectedRows, assetPath, ownerPath) || expectedChanged;
    const actualRows = makeRows();
    const actualChanged = noteDependencyOwnersOnRows(actualRows, notes.slice(0, prefix));
    assert.equal(actualChanged, expectedChanged, `changed for ${prefix} notes`);
    assert.equal(JSON.stringify(actualRows), JSON.stringify(expectedRows), `rows for ${prefix} notes`);
  }
});

// hooks.beforeRead(readIndex) runs inside each awaited handle.read of the
// async warming read, and hooks.beforeClose inside its awaited handle.close,
// so a test can change state while file I/O is in flight.
function createFingerprintHarness(store, hooks = {}) {
  const counters = { openSync: 0, promisesOpen: 0, reads: 0 };
  const openHandle = async (...args) => {
    counters.promisesOpen += 1;
    const handle = await fs.promises.open(...args);
    if (typeof hooks.beforeRead === 'function') {
      const read = handle.read.bind(handle);
      handle.read = async (buffer, offset, length, position) => {
        const result = await read(buffer, offset, Math.min(length, hooks.readLimit ?? length), position);
        await hooks.beforeRead(counters.reads++, buffer);
        return result;
      };
    }
    if (typeof hooks.beforeClose === 'function') {
      const close = handle.close.bind(handle);
      handle.close = async () => { await close(); await hooks.beforeClose(); };
    }
    return handle;
  };
  const countingFs = {
    ...fs,
    constants: fs.constants,
    openSync: (...args) => { counters.openSync += 1; return fs.openSync(...args); },
    readSync(fd, buffer, offset, length, position) {
      const count = fs.readSync(fd, buffer, offset, Math.min(length, hooks.readLimit ?? length), position);
      hooks.afterReadSync?.(buffer);
      return count;
    },
    closeSync(fd) { fs.closeSync(fd); hooks.afterCloseSync?.(); },
    promises: { ...fs.promises, open: openHandle },
  };
  const context = {
    fs: countingFs, path, crypto, Buffer, BigInt, JSON, Map, Number, Error,
    store,
    MAX_PARSE_FILE_SIZE: 300 * 1024 * 1024,
    inferProjectFileRole: () => 'asset',
  };
  vm.createContext(context);
  vm.runInContext([
    sliceMain('const EMBEDDED_MEDIA_EXTENSIONS = new Set([', '\n\nfunction safeEmbeddedMediaDisplayName('),
    extractTopLevel('PackageReviewChangedError'),
    extractTopLevel('isDeferredFigmaAssetFile'),
    extractTopLevel('normalizeTrackedFilePath'),
    extractTopLevel('isPackageContentFingerprint'),
    extractTopLevel('packageReviewStatValue'),
    extractTopLevel('serializePackageReviewStat'),
    extractTopLevel('serializePackageReviewIdentityStat'),
    extractTopLevel('getPackageReviewParentFingerprint'),
    extractTopLevel('getPackageReviewSourceFingerprint'),
    extractTopLevel('packageReviewFingerprintsMatch'),
    extractTopLevel('getStablePackageReviewSourceContentFingerprint'),
    sliceMain('const assetContentFingerprintCache = new Map();', 'function createAssetReviewExclusionContext('),
    'globalThis.api = { getAssetReviewContentFingerprint, primeAssetReviewContentFingerprints, assetContentFingerprintCache,',
    '  createAddFilesReadBuffer, getStablePackageReviewSourceContentFingerprint,',
    '  getStablePackageReviewSourceContentFingerprintAsync, getPackageReviewSourceFingerprint };',
  ].join('\n'), context);
  return { api: context.api, counters };
}

const contentFingerprintOf = bytes => `${Buffer.byteLength(bytes)}:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

for (const [outer, inner] of [['async', 'async'], ['async', 'sync'], ['sync', 'sync']]) {
  test(`Add Files: a nested ${inner} read cannot overwrite an unfinished ${outer} chunk in the same operation`, async t => {
    const dir = makeDir(t, 'crate-add-files-overlap-');
    const files = ['a.png', 'b.png'].map(name => path.join(dir, name));
    const bytes = [Buffer.alloc(23, 1), Buffer.alloc(17, 2)];
    files.forEach((file, i) => fs.writeFileSync(file, bytes[i]));
    const reads = [];
    let nested;
    // Force re-entry after the read filled its buffer but before hash.update.
    // The production primer normally awaits each file before taking the next.
    function afterRead(buffer) {
      reads.push(buffer.buffer);
      if (reads.length === 1) {
        nested = read[inner](files[1]);
        return nested;
      }
    }
    const { api } = createFingerprintHarness(null, {
      readLimit: 7, beforeRead: (_, buffer) => afterRead(buffer), afterReadSync: afterRead,
    });
    const scratch = api.createAddFilesReadBuffer();
    const fingerprint = api.getPackageReviewSourceFingerprint;
    const read = {
      async: async file => (await api.getStablePackageReviewSourceContentFingerprintAsync(file, fingerprint(file), 1024, () => true, scratch))?.value,
      sync: file => api.getStablePackageReviewSourceContentFingerprint(file, fingerprint(file), 1024, scratch),
    };
    const result = await read[outer](files[0]);
    assert.equal(await nested, contentFingerprintOf(bytes[1]));
    assert.equal(result, contentFingerprintOf(bytes[0]));
    assert.equal(reads.length, 9, 'seven data chunks and two EOF reads');
    assert.ok(reads[0] !== reads[1], 'overlapping readers need separate storage');
    assert.equal(new Set(reads).size, 2);
  });
}

test('Add Files: cancellation and failed reads or closes release the buffer for a retry', async t => {
  const file = path.join(makeDir(t, 'crate-add-files-retry-'), 'retry.png');
  const bytes = Buffer.from('synthetic retry');
  fs.writeFileSync(file, bytes);
  const buffers = new Set();
  const failures = [];
  let failAt, current = true;
  function check(step, buffer) {
    if (buffer) buffers.add(buffer.buffer);
    if (failAt === 'cancel') current = false;
    if (failAt === step) {
      failures.push(step);
      throw new Error(step);
    }
  }
  const { api } = createFingerprintHarness(null, {
    beforeRead: (_, buffer) => check('async read', buffer),
    beforeClose: () => check('async close'),
    afterReadSync: buffer => check('sync read', buffer),
    afterCloseSync: () => check('sync close'),
  });
  const scratch = api.createAddFilesReadBuffer();
  const fingerprint = api.getPackageReviewSourceFingerprint(file);
  const readAsync = () => api.getStablePackageReviewSourceContentFingerprintAsync(file, fingerprint, 1024, () => current, scratch);
  const readSync = () => api.getStablePackageReviewSourceContentFingerprint(file, fingerprint, 1024, scratch);
  failAt = 'cancel';
  assert.equal(await readAsync(), null);
  current = true;
  failAt = 'async read';
  assert.equal(await readAsync(), null);
  failAt = 'async close';
  assert.equal((await readAsync()).value, contentFingerprintOf(bytes), 'async close errors remain best effort');
  failAt = 'sync read';
  assert.throws(readSync, /sync read/);
  failAt = 'sync close';
  assert.throws(readSync, /sync close/);
  failAt = null;
  assert.equal(readSync(), contentFingerprintOf(bytes));
  assert.deepEqual(failures, ['async read', 'async close', 'sync read', 'sync close']);
  assert.equal(buffers.size, 1);
});

test('Add Files: warmed content fingerprints equal the synchronous result, skip the synchronous read, and re-read after any change', async t => {
  const userData = makeDir(t, 'crate-pr1a-fp-store-');
  const dir = makeDir(t, 'crate-pr1a-fp-assets-');
  const image = path.join(dir, 'Hero.png');
  const notMedia = path.join(dir, 'Layout.ai');
  fs.writeFileSync(image, 'synthetic png v1');
  fs.writeFileSync(notMedia, 'synthetic ai');
  let store = new CrateSqliteStore({ userDataRealPath: userData });
  t.after(() => store.close());
  const row = { path: image, name: 'Hero.png', ext: '.png', source: 'manual-browse' };

  // Baseline: the synchronous path alone, in a fresh process-like context.
  const cold = createFingerprintHarness(store);
  const syncOnly = cold.api.getAssetReviewContentFingerprint(row);
  assert.equal(syncOnly, contentFingerprintOf('synthetic png v1'));
  assert.equal(cold.counters.openSync, 1, 'the synchronous path reads the file');

  // Inside the safety window a live digest still primes this process.
  const now = Date.now;
  const fresh = createFingerprintHarness(store);
  const writtenAt = Number(bigStat(image).ctimeNs / 1_000_000n);
  try {
    Date.now = () => writtenAt;
    assert.deepEqual([...await fresh.api.primeAssetReviewContentFingerprints([image])], ['hashed']);
    assert.equal(statCacheRowCount(store, 'content-fingerprint'), 0);
    assert.equal(fresh.api.getAssetReviewContentFingerprint(row), syncOnly);
    assert.equal(fresh.counters.openSync, 0);
  } finally { Date.now = now; }
  advanceCacheClock(t);
  // Warmed: hashing happens asynchronously; the synchronous call reads nothing.
  const warm = createFingerprintHarness(store);
  assert.deepEqual([...await warm.api.primeAssetReviewContentFingerprints([image, notMedia])], ['hashed']);
  assert.equal(warm.counters.promisesOpen, 1);
  assert.equal(warm.api.getAssetReviewContentFingerprint(row), syncOnly);
  assert.equal(warm.counters.openSync, 0, 'no main-thread read after warming');

  // Restart: the persisted entry is verified against the live stat; no read at all.
  store.close();
  store = new CrateSqliteStore({ userDataRealPath: userData });
  const restarted = createFingerprintHarness(store);
  assert.deepEqual([...await restarted.api.primeAssetReviewContentFingerprints([image])], ['persisted']);
  assert.equal(restarted.counters.promisesOpen, 0, 'persisted hit opens nothing');
  assert.equal(restarted.api.getAssetReviewContentFingerprint(row), syncOnly);
  assert.equal(restarted.counters.openSync, 0);

  // Every change misses: size change, same-size save, atomic replacement.
  const current = () => fs.readFileSync(image, 'utf8');
  const changes = {
    'size change': () => fs.writeFileSync(image, `${current()} longer`),
    'same-size save': () => {
      const text = current();
      const flipped = text[0] === 's' ? `S${text.slice(1)}` : `s${text.slice(1)}`;
      assert.equal(rewriteSameSize(image, flipped).size, BigInt(Buffer.byteLength(text)));
    },
    'atomic replacement': () => {
      const text = current();
      const before = bigStat(image).ino;
      const temp = path.join(dir, 'Hero.tmp');
      fs.writeFileSync(temp, text);
      fs.renameSync(temp, image);
      assert.notEqual(bigStat(image).ino, before);
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    // The persisted entry is current immediately before the change...
    const settle = createFingerprintHarness(store);
    await settle.api.primeAssetReviewContentFingerprints([image]);
    assert.deepEqual([...await createFingerprintHarness(store).api.primeAssetReviewContentFingerprints([image])], ['persisted'], `${name}: current before`);
    change();
    const bytes = fs.readFileSync(image, 'utf8');
    // ...and is never reused after it.
    const harness = createFingerprintHarness(store);
    assert.deepEqual([...await harness.api.primeAssetReviewContentFingerprints([image])], ['hashed'], `${name}: persisted entry not reused`);
    assert.equal(harness.api.getAssetReviewContentFingerprint(row), contentFingerprintOf(bytes), `${name}: current bytes`);
    assert.equal(harness.counters.openSync, 0);
    // A change after warming is caught by the synchronous call itself.
    fs.appendFileSync(image, '+');
    assert.equal(harness.api.getAssetReviewContentFingerprint(row), contentFingerprintOf(`${bytes}+`), `${name}: a change after warming is read again`);
    assert.equal(harness.counters.openSync, 1);
  }
});

test('Image hashes: repeat passes over a project larger than the old 256-entry limit reread nothing, except files that changed', t => {
  const dir = makeDir(t, 'crate-fp-large-');
  const COUNT = 700;
  const rows = Array.from({ length: COUNT }, (_, index) => {
    const file = path.join(dir, `Image ${index}.png`);
    fs.writeFileSync(file, `synthetic image ${index}`);
    return { path: file, name: path.basename(file), ext: '.png', source: 'manual-browse' };
  });
  const { api, counters } = createFingerprintHarness(openStore(t));
  const pass = () => rows.map(row => api.getAssetReviewContentFingerprint(row));
  const first = pass();
  assert.deepEqual(first, rows.map((_, index) => contentFingerprintOf(`synthetic image ${index}`)));
  assert.equal(counters.openSync, COUNT, 'the first pass reads each file once');
  assert.deepEqual(pass(), first);
  assert.deepEqual(pass(), first);
  assert.equal(counters.openSync, COUNT, 'later passes read nothing');

  // A larger cache never means an older answer: a changed file is read again.
  rewriteSameSize(rows[3].path, 'Synthetic image 3');
  fs.writeFileSync(rows[699].path, 'replaced');
  const changed = pass();
  assert.equal(changed[3], contentFingerprintOf('Synthetic image 3'));
  assert.equal(changed[699], contentFingerprintOf('replaced'));
  assert.equal(counters.openSync, COUNT + 2, 'only the two changed files are read');
});

test('Image hashes: the cache stays bounded and drops its oldest entry first', () => {
  const { limit, cache, remember } = vm.runInNewContext([
    'const assetContentFingerprintCache = new Map();',
    sliceMain('const ASSET_CONTENT_FINGERPRINT_CACHE_LIMIT = ', 'function getAssetReviewContentFingerprint('),
    extractTopLevel('rememberAssetContentFingerprint'),
    '({ limit: ASSET_CONTENT_FINGERPRINT_CACHE_LIMIT, cache: assetContentFingerprintCache, remember: rememberAssetContentFingerprint })',
  ].join('\n'));
  assert.ok(limit >= 10000, 'holds every media file of a large project');
  for (let index = 0; index <= limit; index += 1) remember(`file ${index}`, 'hash');
  assert.equal(cache.size, limit);
  assert.equal(cache.has('file 0'), false);
  assert.equal(cache.has(`file ${limit}`), true);
});

test('Add Files: warming an operation that is already stale opens, caches and stores nothing', async t => {
  const store = openStore(t);
  const dir = makeDir(t, 'crate-pr1a-fp-cancel-');
  const files = ['a.png', 'b.png'].map(name => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, `bytes ${file}`);
  const harness = createFingerprintHarness(store);
  assert.deepEqual([...await harness.api.primeAssetReviewContentFingerprints(files, () => false)], []);
  assert.equal(harness.counters.promisesOpen, 0);
  assert.equal(harness.api.assetContentFingerprintCache.size, 0);
  assert.equal(statCacheRowCount(store, 'content-fingerprint'), 0);
  for (const file of files) assert.equal(store.getContentFingerprintCache({ cacheKey: file.toLowerCase(), filePath: file, schemaVersion: 1 }), null);
});

test('Add Files: sign-out, delete-all or cancellation during an in-flight warming read never writes the path or hash back', async t => {
  const dir = makeDir(t, 'crate-pr1a-fp-midflight-');
  const files = ['a.png', 'b.png'].map(name => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, `bytes ${file}`);
  // read 0: while the data chunk is read; read 1: while the end-of-file read is
  // in flight; close: after the read returned its hash, before the warming
  // writes either cache.
  for (const staleAt of ['read 0', 'read 1', 'close']) {
    const store = openStore(t);
    let current = true;
    let harness = null;
    const goStale = () => {
      // The operation goes stale and the account's caches are cleared
      // (sign-out / projects:delete-all) while this I/O is awaited.
      current = false;
      store.clearStatCache();
      harness.api.assetContentFingerprintCache.clear();
    };
    harness = createFingerprintHarness(store, {
      beforeRead(readIndex) { if (staleAt === `read ${readIndex}`) goStale(); },
      beforeClose() { if (staleAt === 'close' && current) goStale(); },
    });
    const primed = [...await harness.api.primeAssetReviewContentFingerprints(files, () => current)];
    const label = `stale during ${staleAt}`;
    assert.deepEqual(primed, [], `${label}: nothing reported warmed`);
    assert.equal(harness.counters.promisesOpen, 1, `${label}: the next file is never opened`);
    assert.equal(harness.api.assetContentFingerprintCache.size, 0, `${label}: no in-memory entry written back`);
    assert.equal(statCacheRowCount(store, 'content-fingerprint'), 0, `${label}: no SQLite row written back`);
    for (const file of files) {
      assert.equal(store.getContentFingerprintCache({ cacheKey: file.toLowerCase(), filePath: file, schemaVersion: 1 }), null, label);
    }
  }

  // The read itself returns no result once its operation went stale mid-read.
  for (const staleAtRead of [0, 1]) {
    let current = true;
    const harness = createFingerprintHarness(openStore(t), { beforeRead(readIndex) { if (readIndex === staleAtRead) current = false; } });
    const fingerprint = harness.api.getPackageReviewSourceFingerprint(files[0]);
    assert.equal(await harness.api.getStablePackageReviewSourceContentFingerprintAsync(files[0], fingerprint, 1024 * 1024, () => current), null,
      `read returns nothing when stale during read ${staleAtRead}`);
  }
  const fresh = createFingerprintHarness(openStore(t));
  const freshResult = await fresh.api.getStablePackageReviewSourceContentFingerprintAsync(files[0], fresh.api.getPackageReviewSourceFingerprint(files[0]), 1024 * 1024, () => true);
  assert.equal(freshResult.value, contentFingerprintOf(`bytes ${files[0]}`), 'a current read still returns its hash');
});

test('Add Files: a persisted fingerprint is used only when its live stat equals the fingerprint the write will recompute', async t => {
  const dir = makeDir(t, 'crate-pr1a-fp-bind-');
  const image = path.join(dir, 'Bind.png');
  fs.writeFileSync(image, 'synthetic bind');
  const live = fs.statSync(image, { bigint: true });
  const wrongValue = `99:${'b'.repeat(64)}`;
  const writes = [];
  const fakeStore = {
    // A store answer whose stat is not the file's current stat (a race between
    // the fingerprint and the lookup) must not be bound to the current key.
    getContentFingerprintCache: () => ({ payload: wrongValue, stat: { ...live, ino: live.ino + 1n } }),
    setContentFingerprintCache: options => { writes.push(options); return true; },
  };
  const harness = createFingerprintHarness(fakeStore);
  assert.deepEqual([...await harness.api.primeAssetReviewContentFingerprints([image])], ['hashed']);
  const row = { path: image, name: 'Bind.png', ext: '.png', source: 'manual-browse' };
  assert.equal(harness.api.getAssetReviewContentFingerprint(row), contentFingerprintOf('synthetic bind'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].payload, contentFingerprintOf('synthetic bind'));
  assert.equal(writes[0].stat.ino, live.ino, 'the stored stat is the one read before hashing');

  // A malformed persisted payload is never used either.
  const malformed = createFingerprintHarness({ getContentFingerprintCache: () => ({ payload: 'not-a-fingerprint', stat: live }), setContentFingerprintCache: () => true });
  assert.deepEqual([...await malformed.api.primeAssetReviewContentFingerprints([image])], ['hashed']);
  // A size prefix that disagrees with the file is never used.
  const wrongSize = createFingerprintHarness({ getContentFingerprintCache: () => ({ payload: wrongValue, stat: live }), setContentFingerprintCache: () => true });
  assert.deepEqual([...await wrongSize.api.primeAssetReviewContentFingerprints([image])], ['hashed']);
});

test('main.js PR 1A pins: Add Files warms then indexes pending rows; package guard, UUID count and Watch-start snapshot unchanged', () => {
  const handler = sliceMain("registerTrustedIpcHandler('projects:add-files',", '// --- Session file scan');
  assert.ok(handler.includes('if (primeCandidates.length > 0) await primeAssetReviewContentFingerprints(primeCandidates, () => operation.current(), scratch, () => cancelled);'));
  assert.ok(handler.indexOf('await primeAssetReviewContentFingerprints(') < handler.indexOf('const result = mutateProject(projectId, (project) => {'),
    'warming happens before the synchronous project write');
  assert.ok(handler.includes('const includedFingerprint = getAssetReviewContentFingerprint(authorizedFile, null, scratch);'), 'the write still computes the fingerprint itself');
  assert.ok(handler.includes('const pendingFile = pendingByKey.get(key);'));
  assert.equal(handler.includes('(project.pendingFiles || []).find('), false);
  assert.equal(mainSource.split('crypto.randomUUID()').length - 1, 19);
  assert.equal(mainSource.split('.current(true)').length - 1, 1, 'the package guard is the only lease check that reads the stored project');
  assert.ok(mainSource.includes("reason: 'initial-snapshot-linked-regex',"), 'Watch-start linked-asset regex pass is kept');
  const prePackage = sliceMain("registerTrustedIpcHandler('projects:pre-package-scan',", '// Figma authoritative recovery pass for package-time scan.');
  assert.equal(prePackage.split('noteDependencyOwnersOnRows(').length - 1, 2);
  assert.equal(prePackage.includes('getProjects().find(p => p.id === projectId);\n      const proofTarget'), false);
});
