'use strict';

// Bounded SQLite WAL state & stat-keyed cache store backed by Node 24 / Electron 42's
// built-in `node:sqlite` (`DatabaseSync`). Zero external npm dependencies.
//
// Provides drop-in compatibility with Crate's `store.get / set / delete` surface while
// replacing whole-file JSON re-reads and re-writes with indexed per-project rows,
// ACID multi-key transactions, and a persistent (dev, ino, size, mtimeNs, ctimeNs)
// cache for font inspections and raster thumbnails.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const OWNER_ONLY_FILE_MODE = 0o600;
const DEFAULT_MAX_STAT_CACHE_ENTRIES = 2000;
const SQLITE_FILENAME = 'crate-state.sqlite';

// Each stat-cache family keeps its own entry cap and is evicted on its own, so
// filling one family (raster thumbnails) never evicts another (scan parses,
// font inspections, content fingerprints). Versioned scan-parse namespaces
// ('scan-parse:v<N>') share one family, so rows left by an older schema are the
// first evicted. A namespace outside this table is its own family, capped at
// the store's maxStatCacheEntries.
const STAT_CACHE_NAMESPACE_LIMITS = Object.freeze({
  'raster-thumbnail': 2000,
  'font-inspect': 4000,
  'scan-parse': 4000,
  'content-fingerprint': 4000,
});
const SCAN_PARSE_NAMESPACE_PREFIX = 'scan-parse:';
// Match the bare family and exactly its colon-prefixed versions, never
// unrelated namespaces such as scan-parse-other.
const SCAN_PARSE_FAMILY_SQL = "(namespace = 'scan-parse' OR (namespace >= 'scan-parse:' AND namespace < 'scan-parse;'))";
const CONTENT_FINGERPRINT_NAMESPACE = 'content-fingerprint';
// A hit refreshes its LRU time only when the stored time is older than this,
// so repeated hits do not each write.
const STAT_CACHE_TOUCH_INTERVAL_MS = 60_000;
// A family is counted (and trimmed) once per this many writes to it.
const STAT_CACHE_EVICTION_INTERVAL = 64;
const STAT_CACHE_EVICTION_SLACK = 32;

function hardenSqliteFile(filePath, expectedDirRealPath) {
  if (process.platform === 'win32') return true;
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(filePath, flags);
    const initialStat = fs.fstatSync(fd);
    if (!initialStat.isFile() || initialStat.nlink !== 1) return false;
    if (typeof process.getuid === 'function' && initialStat.uid !== process.getuid()) return false;
    const real = fs.realpathSync.native(filePath);
    if (path.dirname(real) !== expectedDirRealPath) return false;
    fs.fchmodSync(fd, OWNER_ONLY_FILE_MODE);
    const finalStat = fs.fstatSync(fd);
    const pathStat = fs.lstatSync(filePath);
    return (
      finalStat.isFile() &&
      finalStat.nlink === 1 &&
      finalStat.dev === initialStat.dev &&
      finalStat.ino === initialStat.ino &&
      (finalStat.mode & 0o777) === OWNER_ONLY_FILE_MODE &&
      !pathStat.isSymbolicLink() &&
      pathStat.isFile() &&
      pathStat.dev === finalStat.dev &&
      pathStat.ino === finalStat.ino &&
      pathStat.nlink === 1
    );
  } catch (error) {
    if (error && error.code === 'ENOENT') return true;
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function preflightSqlitePaths(userDataRealPath, fileName = SQLITE_FILENAME) {
  if (typeof userDataRealPath !== 'string' || !userDataRealPath || !path.isAbsolute(userDataRealPath)) {
    throw new Error('Invalid SQLite storage directory.');
  }
  const dbPath = path.join(userDataRealPath, fileName);
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!hardenSqliteFile(candidate, userDataRealPath)) {
      throw new Error('Crate could not secure local SQLite storage.');
    }
  }
  return dbPath;
}

function normalizeStatTuple(stat) {
  if (!stat || typeof stat !== 'object') return null;
  const dev = stat.dev !== undefined && stat.dev !== null ? String(stat.dev) : null;
  const ino = stat.ino !== undefined && stat.ino !== null ? String(stat.ino) : null;
  const sizeNum = typeof stat.size === 'bigint' ? Number(stat.size) : Number(stat.size);
  const mtimeNs = stat.mtimeNs !== undefined && stat.mtimeNs !== null
    ? String(stat.mtimeNs)
    : (stat.mtimeMs !== undefined && stat.mtimeMs !== null ? String(stat.mtimeMs) : null);
  const ctimeNs = stat.ctimeNs !== undefined && stat.ctimeNs !== null
    ? String(stat.ctimeNs)
    : (stat.ctimeMs !== undefined && stat.ctimeMs !== null ? String(stat.ctimeMs) : '');
  if (dev === null || ino === null || !Number.isSafeInteger(sizeNum) || sizeNum < 0 || mtimeNs === null) {
    return null;
  }
  return { dev, ino, size: sizeNum, mtimeNs, ctimeNs };
}

// The strict identity for scan-parse and content-fingerprint entries: all five
// OS identity fields must be present at full precision. There is no
// millisecond fallback, so a stat without nanosecond times is refused, never
// matched loosely.
function statIdentityPart(value) {
  if (typeof value === 'bigint') return value >= 0n ? value.toString() : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  if (typeof value === 'string') return /^\d+$/.test(value) ? value.replace(/^0+(?=\d)/, '') : null;
  return null;
}

function normalizeStrictStatTuple(stat) {
  if (!stat || typeof stat !== 'object') return null;
  const dev = statIdentityPart(stat.dev);
  const ino = statIdentityPart(stat.ino);
  const sizeText = statIdentityPart(stat.size);
  const mtimeNs = statIdentityPart(stat.mtimeNs);
  const ctimeNs = statIdentityPart(stat.ctimeNs);
  if (dev === null || ino === null || sizeText === null || mtimeNs === null || ctimeNs === null) return null;
  const size = Number(sizeText);
  if (!Number.isSafeInteger(size)) return null;
  return { dev, ino, size, mtimeNs, ctimeNs };
}

// A coarse timestamp can still describe the next rewrite in the same tick.
// Do not persist such entries (or trust a recent row written by an older build).
function cacheIdentitySettled(tuple, now = Date.now()) {
  const cutoff = BigInt(now - 3000) * 1_000_000n;
  return !!tuple && BigInt(tuple.mtimeNs) < cutoff && BigInt(tuple.ctimeNs) < cutoff;
}

function writableStatTuple(namespace, stat) {
  if (statCacheFamilyOf(namespace) !== 'scan-parse' && namespace !== CONTENT_FINGERPRINT_NAMESPACE) {
    return normalizeStatTuple(stat);
  }
  const tuple = normalizeStrictStatTuple(stat);
  return cacheIdentitySettled(tuple) ? tuple : null;
}

function strictStatTuplesEqual(left, right) {
  return Boolean(left && right &&
    left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs);
}

function isSchemaVersion(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function statCacheFamilyOf(namespace) {
  return namespace.startsWith(SCAN_PARSE_NAMESPACE_PREFIX) ? 'scan-parse' : namespace;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function getNestedValue(root, parts) {
  let cursor = root;
  for (const part of parts) {
    if (!cursor || typeof cursor !== 'object' || !Object.prototype.hasOwnProperty.call(cursor, part)) {
      return undefined;
    }
    cursor = cursor[part];
  }
  return cursor;
}

function setNestedValue(root, parts, value) {
  const target = isPlainObject(root) ? { ...root } : {};
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    const next = cursor[part];
    cursor[part] = isPlainObject(next) ? { ...next } : {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
  return target;
}

function deleteNestedValue(root, parts) {
  if (!isPlainObject(root)) return root;
  const target = structuredClone(root);
  let cursor = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (!isPlainObject(cursor[part])) return target;
    cursor = cursor[part];
  }
  delete cursor[parts[parts.length - 1]];
  return target;
}

// A key alone cannot establish the ID inside a row. Keep only references to
// immutable strings already parsed by hydration or a full projects read.
const verifiedProjectJson = new WeakMap();

function parseProjectRow(store, id, json) {
  const project = JSON.parse(json);
  if (typeof id === 'string' && typeof json === 'string' && isPlainObject(project) &&
      Object.hasOwn(project, 'id') && project.id === id) {
    verifiedProjectJson.get(store)?.set(id, json);
  }
  return project;
}

function replaceProjectJson(store, id, json) {
  verifiedProjectJson.get(store)?.delete(id);
  store.projectJsonById.set(id, json);
}

class CrateSqliteStore {
  constructor({
    userDataRealPath,
    fileName = SQLITE_FILENAME,
    defaults = {},
    maxStatCacheEntries = DEFAULT_MAX_STAT_CACHE_ENTRIES,
    statCacheNamespaceLimits = null,
  }) {
    this.userDataRealPath = userDataRealPath;
    this.path = preflightSqlitePaths(userDataRealPath, fileName);
    this.defaults = structuredClone(defaults || {});
    this.maxStatCacheEntries = Math.max(64, Number(maxStatCacheEntries) || DEFAULT_MAX_STAT_CACHE_ENTRIES);
    this.statCacheNamespaceLimits = { ...STAT_CACHE_NAMESPACE_LIMITS };
    if (isPlainObject(statCacheNamespaceLimits)) {
      for (const [family, limit] of Object.entries(statCacheNamespaceLimits)) {
        if (Number.isSafeInteger(limit) && limit > 0) this.statCacheNamespaceLimits[family] = Math.max(64, limit);
      }
    }
    this.closed = false;
    this.inTransaction = false;

    this.db = new DatabaseSync(this.path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        position INTEGER NOT NULL,
        status TEXT,
        updated_at INTEGER NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_projects_position ON projects(position);
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS file_stat_cache (
        namespace TEXT NOT NULL,
        cache_key TEXT NOT NULL,
        dev TEXT NOT NULL,
        ino TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ns TEXT NOT NULL,
        ctime_ns TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        accessed_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, cache_key)
      );
      CREATE INDEX IF NOT EXISTS idx_file_stat_cache_accessed ON file_stat_cache(accessed_at);
      CREATE INDEX IF NOT EXISTS idx_file_stat_cache_namespace_accessed ON file_stat_cache(namespace, accessed_at);
      CREATE TABLE IF NOT EXISTS figma_scan_state (
        project_id TEXT NOT NULL,
        primary_key TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        row_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_id, primary_key, scope_key)
      );
    `);

    for (const candidate of [this.path, `${this.path}-wal`, `${this.path}-shm`]) {
      if (!hardenSqliteFile(candidate, this.userDataRealPath)) {
        this.close();
        throw new Error('Crate could not secure local SQLite storage.');
      }
    }

    this.stmts = {
      selectAllProjects: this.db.prepare('SELECT id, position, status, data_json FROM projects ORDER BY position ASC, rowid ASC'),
      selectProjectById: this.db.prepare('SELECT id, position, data_json FROM projects WHERE id = ?'),
      upsertProject: this.db.prepare(
        'INSERT INTO projects (id, position, status, updated_at, data_json) VALUES (?, ?, ?, ?, ?) '
        + 'ON CONFLICT(id) DO UPDATE SET position = excluded.position, status = excluded.status, '
        + 'updated_at = excluded.updated_at, data_json = excluded.data_json'
      ),
      deleteProjectById: this.db.prepare('DELETE FROM projects WHERE id = ?'),
      deleteAllProjects: this.db.prepare('DELETE FROM projects'),
      selectKv: this.db.prepare('SELECT value_json FROM kv WHERE key = ?'),
      upsertKv: this.db.prepare(
        'INSERT INTO kv (key, value_json) VALUES (?, ?) '
        + 'ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'
      ),
      deleteKv: this.db.prepare('DELETE FROM kv WHERE key = ?'),
      selectStatCache: this.db.prepare(
        'SELECT dev, ino, size, mtime_ns, ctime_ns, payload_json, accessed_at FROM file_stat_cache WHERE namespace = ? AND cache_key = ?'
      ),
      touchStatCache: this.db.prepare(
        'UPDATE file_stat_cache SET accessed_at = ? WHERE namespace = ? AND cache_key = ?'
      ),
      upsertStatCache: this.db.prepare(
        'INSERT INTO file_stat_cache (namespace, cache_key, dev, ino, size, mtime_ns, ctime_ns, payload_json, accessed_at) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(namespace, cache_key) DO UPDATE SET '
        + 'dev = excluded.dev, ino = excluded.ino, size = excluded.size, '
        + 'mtime_ns = excluded.mtime_ns, ctime_ns = excluded.ctime_ns, '
        + 'payload_json = excluded.payload_json, accessed_at = excluded.accessed_at'
      ),
      countStatCacheNamespace: this.db.prepare('SELECT COUNT(*) AS count FROM file_stat_cache WHERE namespace = ?'),
      evictOldestStatCacheNamespace: this.db.prepare(
        'DELETE FROM file_stat_cache WHERE rowid IN (SELECT rowid FROM file_stat_cache WHERE namespace = ? '
        + 'ORDER BY accessed_at ASC LIMIT ?)'
      ),
      countScanParseFamily: this.db.prepare(
        `SELECT COUNT(*) AS count FROM file_stat_cache WHERE ${SCAN_PARSE_FAMILY_SQL}`
      ),
      evictOldestScanParse: this.db.prepare(
        `DELETE FROM file_stat_cache WHERE rowid IN (SELECT rowid FROM file_stat_cache WHERE ${SCAN_PARSE_FAMILY_SQL} `
        + 'ORDER BY accessed_at ASC LIMIT ?)'
      ),
      clearScanParseFamily: this.db.prepare(`DELETE FROM file_stat_cache WHERE ${SCAN_PARSE_FAMILY_SQL}`),
      clearStatCacheNamespace: this.db.prepare('DELETE FROM file_stat_cache WHERE namespace = ?'),
      clearAllStatCache: this.db.prepare('DELETE FROM file_stat_cache'),
      selectFigmaScanState: this.db.prepare(
        'SELECT row_json FROM figma_scan_state WHERE project_id = ? AND primary_key = ? AND scope_key = ?'
      ),
      selectFigmaScanStateForProject: this.db.prepare(
        'SELECT row_json FROM figma_scan_state WHERE project_id = ? ORDER BY primary_key, scope_key'
      ),
      upsertFigmaScanState: this.db.prepare(
        'INSERT INTO figma_scan_state (project_id, primary_key, scope_key, row_json, updated_at) VALUES (?, ?, ?, ?, ?) '
        + 'ON CONFLICT(project_id, primary_key, scope_key) DO UPDATE SET '
        + 'row_json = excluded.row_json, updated_at = excluded.updated_at'
      ),
      deleteFigmaScanStateRow: this.db.prepare(
        'DELETE FROM figma_scan_state WHERE project_id = ? AND primary_key = ? AND scope_key = ?'
      ),
      deleteFigmaScanStateForProject: this.db.prepare('DELETE FROM figma_scan_state WHERE project_id = ?'),
      deleteAllFigmaScanState: this.db.prepare('DELETE FROM figma_scan_state'),
    };

    // In-memory write-through mirror of raw JSON strings & parsed templates.
    // Every public getter returns a fresh clone so caller mutations before commit
    // can never corrupt persisted state (matching electron-store's isolation contract).
    this.projectJsonById = new Map();
    verifiedProjectJson.set(this, new Map());
    // Each project's `status` column, kept in step with projectJsonById on
    // load, save, replace, delete and rollback reload. Liveness checks that
    // need only existence and status read it without parsing project JSON.
    this.projectStatusById = new Map();
    // Monotonic per-project revision counter kept in step with projectJsonById
    // on load, save, replace, delete and rollback reload, so caches can check
    // whether a project changed without object-reference equality or JSON parse.
    this._projectRevisionSeq = 0;
    this.projectRevisionById = new Map();
    // Each project's trimmed outputPath string (or null), kept in step with
    // projectJsonById so output-folder exclusion checks avoid parsing all projects.
    this.projectOutputPathById = new Map();
    // Whether each project has a truthy workingSourceLocators field, so
    // background pollers avoid parsing project JSON when none exists.
    this.projectHasWorkingSourceLocatorsById = new Map();
    this.projectOrder = [];
    this.kvCache = new Map();
    this.statCacheWrites = 0;
    this.statCacheWritesByFamily = new Map();

    this._hydrateMemoryCache();
    this._ensureDefaults();
  }

  _hydrateMemoryCache() {
    verifiedProjectJson.get(this)?.clear();
    this.projectJsonById.clear();
    this.projectStatusById.clear();
    this.projectRevisionById.clear();
    this.watcherPathIndex = null;
    this.projectOutputPathById.clear();
    this.projectHasWorkingSourceLocatorsById.clear();
    this.projectOrder = [];
    for (const row of this.stmts.selectAllProjects.all()) {
      this.projectOrder.push(row.id);
      this.projectJsonById.set(row.id, row.data_json);
      this.projectStatusById.set(row.id, typeof row.status === 'string' ? row.status : null);
      this.projectRevisionById.set(row.id, ++this._projectRevisionSeq);
      let outputPath = null;
      let hasWorkingSourceLocators = false;
      try {
        const parsed = parseProjectRow(this, row.id, row.data_json);
        if (parsed && typeof parsed.outputPath === 'string' && parsed.outputPath.trim()) {
          outputPath = parsed.outputPath;
        }
        hasWorkingSourceLocators = Boolean(parsed && parsed.workingSourceLocators);
      } catch (_) {}
      this.projectOutputPathById.set(row.id, outputPath);
      this.projectHasWorkingSourceLocatorsById.set(row.id, hasWorkingSourceLocators);
    }
    this.kvCache.clear();
  }

  _ensureDefaults() {
    const missing = [];
    for (const [key, value] of Object.entries(this.defaults)) {
      if (key === 'projects') continue;
      if (!this.stmts.selectKv.get(key)) {
        missing.push([key, value]);
      }
    }
    if (missing.length > 0) {
      this.transaction(() => {
        for (const [key, value] of missing) {
          this._setKvDirect(key, value);
        }
      });
    }
  }

  migrateFromLegacyStore(legacyStore) {
    if (!legacyStore || typeof legacyStore.get !== 'function') return false;
    // Fast pre-check avoids reading legacy JSON on ordinary subsequent startups;
    // authoritative check still runs atomically inside BEGIN IMMEDIATE below.
    const cachedMeta = this._getKvRaw('_meta');
    if (cachedMeta && cachedMeta.migratedFromLegacy === true) return false;

    const legacyProjects = legacyStore.get('projects', []);
    const legacySettings = legacyStore.get('settings', this.defaults.settings || {});
    const legacyUsage = legacyStore.get('usage', this.defaults.usage || {});
    const legacyQuickOutputs = legacyStore.get('quickPackageOutputPaths', undefined);

    let migrated = false;
    this.transaction(() => {
      // Authoritative in-transaction check against SQLite (never trust stale memory cache)
      // so two concurrent processes cannot both migrate the same profile.
      const metaRow = this.stmts.selectKv.get('_meta');
      if (metaRow) {
        try {
          const parsedMeta = JSON.parse(metaRow.value_json);
          if (parsedMeta && parsedMeta.migratedFromLegacy === true) {
            this._hydrateMemoryCache();
            this.kvCache.set('_meta', metaRow.value_json);
            return;
          }
        } catch (_) {}
      }
      const existingRows = this.stmts.selectAllProjects.all();
      const hasExistingProjects = existingRows.length > 0;
      if (Array.isArray(legacyProjects) && legacyProjects.length > 0 && !hasExistingProjects) {
        const seenLegacyIds = new Set();
        let invalidEntries = 0;
        let duplicateIds = 0;
        for (const project of legacyProjects) {
          if (!isPlainObject(project) || typeof project.id !== 'string' || !project.id) {
            invalidEntries += 1;
            continue;
          }
          if (seenLegacyIds.has(project.id)) {
            duplicateIds += 1;
            continue;
          }
          seenLegacyIds.add(project.id);
        }
        if (invalidEntries > 0 || duplicateIds > 0) {
          const err = new Error('Legacy project entries failed migration validation.');
          err.code = 'CRATE_LEGACY_MIGRATION_INVALID_PROJECTS';
          err.legacyCount = legacyProjects.length;
          err.invalidEntries = invalidEntries;
          err.duplicateIds = duplicateIds;
          throw err;
        }
        this._replaceProjectsDirect(legacyProjects);
        if (this.projectOrder.length !== legacyProjects.length) {
          const err = new Error('Legacy project migration count mismatch.');
          err.code = 'CRATE_LEGACY_MIGRATION_INVALID_PROJECTS';
          err.legacyCount = legacyProjects.length;
          err.importedCount = this.projectOrder.length;
          throw err;
        }
      } else if (hasExistingProjects) {
        this._hydrateMemoryCache();
      }
      if (isPlainObject(legacySettings) && (!hasExistingProjects || !this.stmts.selectKv.get('settings'))) {
        this._setKvDirect('settings', legacySettings);
      }
      if (isPlainObject(legacyUsage) && (!hasExistingProjects || !this.stmts.selectKv.get('usage'))) {
        this._setKvDirect('usage', legacyUsage);
      }
      if (Array.isArray(legacyQuickOutputs) && (!hasExistingProjects || !this.stmts.selectKv.get('quickPackageOutputPaths'))) {
        this._setKvDirect('quickPackageOutputPaths', legacyQuickOutputs);
      }
      this._setKvDirect('_meta', { migratedFromLegacy: true, migratedAt: Date.now() });
      migrated = true;
    });
    return migrated;
  }

  transaction(fn) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (this.inTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch (_) {}
      this._hydrateMemoryCache();
      throw error;
    } finally {
      this.inTransaction = false;
    }
  }

  _getKvRaw(key) {
    if (this.kvCache.has(key)) {
      const cached = this.kvCache.get(key);
      return cached === undefined ? undefined : JSON.parse(cached);
    }
    const row = this.stmts.selectKv.get(key);
    if (!row) {
      this.kvCache.set(key, undefined);
      return undefined;
    }
    this.kvCache.set(key, row.value_json);
    return JSON.parse(row.value_json);
  }

  _setKvDirect(key, value) {
    const json = JSON.stringify(value);
    if (this.kvCache.get(key) === json) return false;
    this.stmts.upsertKv.run(key, json);
    this.kvCache.set(key, json);
    return true;
  }

  _deleteKvDirect(key) {
    this.stmts.deleteKv.run(key);
    this.kvCache.set(key, undefined);
  }

  _replaceProjectsDirect(projects) {
    if (!Array.isArray(projects)) throw new Error('projects must be an array');
    const now = Date.now();
    const nextOrder = [];
    const seenIds = new Set();

    for (let position = 0; position < projects.length; position += 1) {
      const project = projects[position];
      if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !project.id) {
        continue;
      }
      if (seenIds.has(project.id)) continue;
      seenIds.add(project.id);
      nextOrder.push(project.id);

      const json = JSON.stringify(project);
      const prevJson = this.projectJsonById.get(project.id);
      const prevPos = this.projectOrder.indexOf(project.id);
      if (prevJson !== json || prevPos !== position) {
        const status = typeof project.status === 'string' ? project.status : null;
        const outputPath = typeof project.outputPath === 'string' && project.outputPath.trim()
          ? project.outputPath
          : null;
        this.stmts.upsertProject.run(
          project.id,
          position,
          status,
          now,
          json
        );
        replaceProjectJson(this, project.id, json);
        this.projectStatusById.set(project.id, status);
        this.projectRevisionById.set(project.id, ++this._projectRevisionSeq);
        this.projectOutputPathById.set(project.id, outputPath);
        this.projectHasWorkingSourceLocatorsById.set(project.id, Boolean(project.workingSourceLocators));
      }
    }

    for (const existingId of this.projectOrder) {
      if (!seenIds.has(existingId)) {
        this.stmts.deleteProjectById.run(existingId);
        verifiedProjectJson.get(this)?.delete(existingId);
        this.projectJsonById.delete(existingId);
        this.projectStatusById.delete(existingId);
        this.projectRevisionById.delete(existingId);
        if (this.watcherPathIndex?.projectId === existingId) this.watcherPathIndex = null;
        this.projectOutputPathById.delete(existingId);
        this.projectHasWorkingSourceLocatorsById.delete(existingId);
      }
    }
    this.projectOrder = nextOrder;
  }

  getProjectById(projectId) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (typeof projectId !== 'string' || !projectId) return null;
    const json = this.projectJsonById.get(projectId);
    if (json === undefined) return null;
    return JSON.parse(json);
  }

  // A repeated revision alone cannot prove that a replacement row is the
  // same. Compare the immutable JSON used by getProjectById without parsing it.
  captureProjectReadGuard(projectId) {
    const revision = this.getProjectRevisionById(projectId);
    if (!Number.isSafeInteger(revision)) return null;
    const json = this.projectJsonById.get(projectId);
    if (typeof json !== 'string') return null;
    return () => !this.closed && this.getProjectRevisionById(projectId) === revision &&
      this.projectJsonById.get(projectId) === json;
  }

  // Keep the immutable JSON that was current at the start of this poll.
  // A competing write during the process query must not change that view.
  captureProjectReader(projectId, revision) {
    if (!Number.isSafeInteger(revision) || revision !== this.getProjectRevisionById(projectId)) return null;
    const snapshot = this.projectJsonById.get(projectId);
    return snapshot === undefined ? null : () => JSON.parse(snapshot);
  }

  // The stored `status` column of one project, without parsing its JSON:
  // undefined when no such project is stored, otherwise its status string, or
  // null when the stored record has no string status.
  getProjectStatusById(projectId) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (typeof projectId !== 'string' || !projectId) return undefined;
    return this.projectStatusById.get(projectId);
  }

  // Returns the id of the sole project whose stored `status` column is
  // 'watching', or null when zero or multiple projects are watching.
  // Separate from getProjectStatusById so callers do not perturb its counters.
  getSoleWatchingProjectId() {
    if (this.closed) throw new Error('SQLite store is closed.');
    let watchingId = null;
    for (const [id, status] of this.projectStatusById.entries()) {
      if (status !== 'watching') continue;
      if (watchingId !== null) return null;
      watchingId = id;
    }
    return watchingId;
  }

  // Monotonic per-project revision number, or null when no such project exists.
  getProjectRevisionById(projectId) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (typeof projectId !== 'string' || !projectId) return null;
    const rev = this.projectRevisionById.get(projectId);
    return rev === undefined ? null : rev;
  }

  // Keep a single revision's stored facts. Only an exact spelling can prove
  // a duplicate without a filesystem read. Never retain resolved aliases.
  getWatcherPathIndex(projectId) {
    const revision = this.getProjectRevisionById(projectId);
    if (!Number.isSafeInteger(revision)) return null;
    const cached = this.watcherPathIndex;
    if (cached?.projectId === projectId && cached.revision === revision) return cached;

    const project = this.getProjectById(projectId);
    if (!project || !Array.isArray(project.files)) return null;
    const paths = new Set();
    for (const rows of [project.files, project.pendingFiles]) {
      if (!Array.isArray(rows)) continue;
      for (const file of rows) {
        if (typeof file?.path === 'string' && file.path) paths.add(file.path);
      }
    }
    // Include every possible session anchor directory, even those belonging
    // to currently untrusted rows. Content-based user exclusions need fresh
    // inspection, so omit this shortcut if any exclusion exists.
    const ledger = project.liveEvidenceLedger;
    let observations = null;
    if (ledger?.candidates && !Array.isArray(ledger.candidates) &&
        Array.isArray(project.excludedAssetKeys) && project.excludedAssetKeys.length === 0) {
      const summaries = new Map();
      for (const [key, entry] of Object.entries(ledger.candidates)) {
        if (entry?.latest?.quarantined === true) summaries.set(key, JSON.stringify(entry.latest));
      }
      if (summaries.size) {
        const directories = new Set();
        for (const stored of paths) {
          if (!path.isAbsolute(stored)) {
            directories.clear();
            break;
          }
          directories.add(path.resolve(path.dirname(stored)));
        }
        if (directories.size) observations = Object.freeze({
          candidateLimit: ledger.candidateLimit,
          hasDirectory: dir => directories.has(dir),
          latest: key => summaries.has(key) ? JSON.parse(summaries.get(key)) : null,
        });
      }
    }
    this.watcherPathIndex = Object.freeze({
      projectId, revision, watchStartedAt: project.watchStartedAt, observations,
      has: filePath => paths.has(filePath),
    });
    return this.watcherPathIndex;
  }

  // Known non-empty project outputPath values without parsing all project JSON.
  getProjectOutputPaths() {
    if (this.closed) throw new Error('SQLite store is closed.');
    const paths = [];
    for (const id of this.projectOrder) {
      const outputPath = this.projectOutputPathById.get(id);
      if (outputPath) paths.push(outputPath);
    }
    return paths;
  }

  hasWorkingSourceLocators(projectId) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (typeof projectId !== 'string' || !projectId) return false;
    return this.projectHasWorkingSourceLocatorsById.get(projectId) === true;
  }

  upsertProject(project) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (!project || typeof project !== 'object' || typeof project.id !== 'string' || !project.id) {
      throw new Error('Invalid project record.');
    }
    const json = JSON.stringify(project);
    const existingIndex = this.projectOrder.indexOf(project.id);
    if (existingIndex >= 0 && this.projectJsonById.get(project.id) === json) {
      return false;
    }
    const position = existingIndex >= 0 ? existingIndex : this.projectOrder.length;
    const status = typeof project.status === 'string' ? project.status : null;
    const outputPath = typeof project.outputPath === 'string' && project.outputPath.trim()
      ? project.outputPath
      : null;
    this.transaction(() => {
      this.stmts.upsertProject.run(
        project.id,
        position,
        status,
        Date.now(),
        json
      );
      if (existingIndex < 0) this.projectOrder.push(project.id);
      replaceProjectJson(this, project.id, json);
      this.projectStatusById.set(project.id, status);
      this.projectRevisionById.set(project.id, ++this._projectRevisionSeq);
      this.projectOutputPathById.set(project.id, outputPath);
      this.projectHasWorkingSourceLocatorsById.set(project.id, Boolean(project.workingSourceLocators));
    });
    return true;
  }

  // Match the live order and every exact row used by get('projects'). A
  // different reader or even one unverified row requires the full read.
  static getVerifiedProjectIds(store) {
    const verified = verifiedProjectJson.get(store);
    if (!verified || store.closed || Object.getPrototypeOf(store) !== CrateSqliteStore.prototype) return null;
    const reader = Object.getOwnPropertyDescriptor(CrateSqliteStore.prototype, 'get');
    if (Object.hasOwn(store, 'get') || reader?.value !== originalSqliteGet) return null;
    const { projectOrder, projectJsonById } = store;
    if (!Array.isArray(projectOrder) || !projectJsonById ||
        Object.getPrototypeOf(projectJsonById) !== Map.prototype || Object.hasOwn(projectJsonById, 'get')) {
      return null;
    }
    const ids = [];
    for (let i = 0; i < projectOrder.length; i += 1) {
      const id = projectOrder[i];
      const json = projectJsonById.get(id);
      if (typeof json !== 'string' || verified.get(id) !== json) return null;
      ids.push(id);
    }
    return ids;
  }

  get(key, defaultValue) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (key === 'projects') {
      const list = new Array(this.projectOrder.length);
      for (let i = 0; i < this.projectOrder.length; i += 1) {
        const id = this.projectOrder[i];
        list[i] = parseProjectRow(this, id, this.projectJsonById.get(id));
      }
      return list;
    }
    if (typeof key === 'string' && key.includes('.')) {
      const parts = key.split('.');
      const root = this._getKvRaw(parts[0]);
      const found = getNestedValue(root, parts.slice(1));
      if (found !== undefined) return found;
      const fallback = getNestedValue(this.defaults, parts);
      return fallback !== undefined ? structuredClone(fallback) : defaultValue;
    }
    const value = this._getKvRaw(key);
    if (value !== undefined) return value;
    if (Object.prototype.hasOwnProperty.call(this.defaults, key)) {
      return structuredClone(this.defaults[key]);
    }
    return defaultValue;
  }

  set(keyOrObject, value) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (isPlainObject(keyOrObject)) {
      this.transaction(() => {
        for (const [entryKey, entryValue] of Object.entries(keyOrObject)) {
          this._setSingle(entryKey, entryValue);
        }
      });
      return;
    }
    this.transaction(() => {
      this._setSingle(keyOrObject, value);
    });
  }

  _setSingle(key, value) {
    if (key === 'projects') {
      this._replaceProjectsDirect(value);
      return;
    }
    if (typeof key === 'string' && key.includes('.')) {
      const parts = key.split('.');
      const rootKey = parts[0];
      const current = this._getKvRaw(rootKey) ?? structuredClone(this.defaults[rootKey] || {});
      const updated = setNestedValue(current, parts.slice(1), value);
      this._setKvDirect(rootKey, updated);
      return;
    }
    this._setKvDirect(key, value);
  }

  delete(key) {
    if (this.closed) throw new Error('SQLite store is closed.');
    this.transaction(() => {
      if (key === 'projects') {
        this.stmts.deleteAllProjects.run();
        verifiedProjectJson.get(this)?.clear();
        this.projectJsonById.clear();
        this.projectStatusById.clear();
        this.projectRevisionById.clear();
        this.watcherPathIndex = null;
        this.projectOutputPathById.clear();
        this.projectHasWorkingSourceLocatorsById.clear();
        this.projectOrder = [];
        return;
      }
      if (typeof key === 'string' && key.includes('.')) {
        const parts = key.split('.');
        const rootKey = parts[0];
        const current = this._getKvRaw(rootKey);
        if (current === undefined) return;
        const updated = deleteNestedValue(current, parts.slice(1));
        this._setKvDirect(rootKey, updated);
        return;
      }
      this._deleteKvDirect(key);
    });
  }

  getStatCache(namespace, cacheKey, stat) {
    if (this.closed) return null;
    const tuple = normalizeStatTuple(stat);
    if (!tuple || typeof namespace !== 'string' || typeof cacheKey !== 'string') return null;
    return this._readStatCacheRow(namespace, cacheKey, tuple);
  }

  setStatCache(namespace, cacheKey, stat, payload) {
    if (this.closed) return false;
    if (typeof namespace !== 'string' || typeof cacheKey !== 'string') return false;
    const tuple = writableStatTuple(namespace, stat);
    if (!tuple) return false;
    try {
      this._writeStatCacheRow(namespace, cacheKey, tuple, JSON.stringify(payload), Date.now());
      this._noteStatCacheWrites(statCacheFamilyOf(namespace), 1);
      return true;
    } catch (_) {
      return false;
    }
  }

  // Writes many stat-cache entries in one transaction: one commit instead of
  // one per entry. Each entry is { namespace, cacheKey, stat, payload }; an
  // entry the single-entry setStatCache would refuse is skipped. Returns the
  // number of entries written (0 when the transaction fails and rolls back).
  setStatCacheBatch(entries) {
    if (this.closed || !Array.isArray(entries) || entries.length === 0) return 0;
    const rows = [];
    for (const entry of entries) {
      if (!entry || typeof entry.namespace !== 'string' || typeof entry.cacheKey !== 'string') continue;
      const tuple = writableStatTuple(entry.namespace, entry.stat);
      if (!tuple) continue;
      let json;
      try { json = JSON.stringify(entry.payload); } catch (_) { continue; }
      if (typeof json !== 'string') continue;
      rows.push({ namespace: entry.namespace, cacheKey: entry.cacheKey, tuple, json });
    }
    if (rows.length === 0) return 0;
    const writesByFamily = new Map();
    try {
      const now = Date.now();
      // A savepoint is also a transaction when standalone. Only cache rows
      // change, so rollback must not reload projects or bump their revisions.
      this.db.exec('SAVEPOINT stat_cache_batch');
      try {
        for (const row of rows) {
          this._writeStatCacheRow(row.namespace, row.cacheKey, row.tuple, row.json, now);
          const family = statCacheFamilyOf(row.namespace);
          writesByFamily.set(family, (writesByFamily.get(family) || 0) + 1);
        }
        this.db.exec('RELEASE stat_cache_batch');
      } catch (error) {
        this.db.exec('ROLLBACK TO stat_cache_batch; RELEASE stat_cache_batch');
        return 0;
      }
    } catch (_) {
      return 0;
    }
    for (const [family, count] of writesByFamily) {
      try { this._noteStatCacheWrites(family, count); } catch (_) {}
    }
    return rows.length;
  }

  _readStatCacheRow(namespace, cacheKey, tuple) {
    try {
      const row = this.stmts.selectStatCache.get(namespace, cacheKey);
      if (!row) return null;
      if (
        row.dev !== tuple.dev
        || row.ino !== tuple.ino
        || row.size !== tuple.size
        || row.mtime_ns !== tuple.mtimeNs
        || row.ctime_ns !== tuple.ctimeNs
      ) {
        return null;
      }
      const payload = JSON.parse(row.payload_json);
      // Lazy LRU: refresh the access time only when it is stale enough to
      // matter for eviction, so a burst of hits does not write per hit.
      const now = Date.now();
      if (!(Number(row.accessed_at) >= now - STAT_CACHE_TOUCH_INTERVAL_MS)) {
        try { this.stmts.touchStatCache.run(now, namespace, cacheKey); } catch (_) {}
      }
      return payload;
    } catch (_) {
      return null;
    }
  }

  _writeStatCacheRow(namespace, cacheKey, tuple, json, now) {
    this.stmts.upsertStatCache.run(
      namespace,
      cacheKey,
      tuple.dev,
      tuple.ino,
      tuple.size,
      tuple.mtimeNs,
      tuple.ctimeNs,
      json,
      now
    );
  }

  _statCacheLimitFor(family) {
    const limit = this.statCacheNamespaceLimits[family];
    return Number.isSafeInteger(limit) && limit > 0 ? limit : this.maxStatCacheEntries;
  }

  // Counts writes per family and trims that family (and only that family)
  // back under its cap once per STAT_CACHE_EVICTION_INTERVAL writes.
  _noteStatCacheWrites(family, count) {
    this.statCacheWrites += count;
    const before = this.statCacheWritesByFamily.get(family) || 0;
    const after = before + count;
    this.statCacheWritesByFamily.set(family, after);
    if (Math.floor(after / STAT_CACHE_EVICTION_INTERVAL) === Math.floor(before / STAT_CACHE_EVICTION_INTERVAL)) return;
    this._enforceStatCacheLimit(family);
  }

  _enforceStatCacheLimit(family) {
    const limit = this._statCacheLimitFor(family);
    const ranged = family === 'scan-parse';
    const row = ranged
      ? this.stmts.countScanParseFamily.get()
      : this.stmts.countStatCacheNamespace.get(family);
    const excess = (row ? Number(row.count) : 0) - limit;
    if (excess <= 0) return 0;
    const evict = excess + STAT_CACHE_EVICTION_SLACK;
    if (ranged) this.stmts.evictOldestScanParse.run(evict);
    else this.stmts.evictOldestStatCacheNamespace.run(family, evict);
    return evict;
  }

  // ---------------------------------------------------------------------------
  // Strict, live-verified file caches: 'scan-parse:v<N>' and 'content-fingerprint'.
  //
  // These never trust a caller's stat. Every lookup takes its own live stat of
  // the file via fstat on a caller-owned descriptor or a file opened here
  // without following the final symlink. It returns a payload only when the
  // stored dev, ino, size, mtimeNs and ctimeNs all equal that live stat and
  // the stored schema version equals the requested one. Any edit, save or
  // atomic replacement changes at least one of those fields, so it is a miss
  // and the caller scans afresh. A write stores the stat the caller captured
  // before reading the bytes, and is refused when the file's live stat no
  // longer equals it (the file changed while it was being read).
  // ---------------------------------------------------------------------------

  _liveFileStat({ fd = null, filePath = null } = {}) {
    let owned;
    try {
      if (fd === null) {
        if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !fs.constants.O_NOFOLLOW) return null;
        owned = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        fd = owned;
      }
      if (!Number.isInteger(fd) || fd < 0) return null;
      const stat = fs.fstatSync(fd, { bigint: true });
      return stat.isFile() ? stat : null;
    } catch (_) {
      return null;
    } finally {
      if (owned !== undefined) { try { fs.closeSync(owned); } catch (_) {} }
    }
  }

  _getVerifiedFileCache(namespace, { cacheKey, schemaVersion, fd, filePath } = {}) {
    if (this.closed || typeof cacheKey !== 'string' || !path.isAbsolute(cacheKey) || !isSchemaVersion(schemaVersion)) return null;
    const stat = this._liveFileStat({ fd, filePath });
    const tuple = normalizeStrictStatTuple(stat);
    if (!cacheIdentitySettled(tuple)) return null;
    const envelope = this._readStatCacheRow(namespace, cacheKey, tuple);
    if (!isPlainObject(envelope) || envelope.schemaVersion !== schemaVersion || !Object.hasOwn(envelope, 'payload')) return null;
    return { payload: envelope.payload, stat };
  }

  _setVerifiedFileCache(namespace, { cacheKey, schemaVersion, fd, filePath, stat, payload } = {}) {
    if (this.closed || typeof cacheKey !== 'string' || !path.isAbsolute(cacheKey) || !isSchemaVersion(schemaVersion)) return false;
    const expected = normalizeStrictStatTuple(stat);
    if (!cacheIdentitySettled(expected)) return false;
    const live = normalizeStrictStatTuple(this._liveFileStat({ fd, filePath }));
    if (!strictStatTuplesEqual(expected, live)) return false;
    try {
      const json = JSON.stringify({ schemaVersion, payload });
      if (typeof json !== 'string') return false;
      this._writeStatCacheRow(namespace, cacheKey, expected, json, Date.now());
      this._noteStatCacheWrites(statCacheFamilyOf(namespace), 1);
      return true;
    } catch (_) {
      return false;
    }
  }

  // cacheKey identifies a row only. Supply the actual absolute filePath or
  // a caller-owned fd opened with O_NOFOLLOW for live verification.
  getScanParseCache(options = {}) {
    if (!isSchemaVersion(options.schemaVersion)) return null;
    return this._getVerifiedFileCache(`${SCAN_PARSE_NAMESPACE_PREFIX}v${options.schemaVersion}`, options);
  }

  // stat: the bigint stat captured before the bytes were read.
  setScanParseCache(options = {}) {
    if (!isSchemaVersion(options.schemaVersion)) return false;
    return this._setVerifiedFileCache(`${SCAN_PARSE_NAMESPACE_PREFIX}v${options.schemaVersion}`, options);
  }

  getContentFingerprintCache(options = {}) {
    return this._getVerifiedFileCache(CONTENT_FINGERPRINT_NAMESPACE, options);
  }

  setContentFingerprintCache(options = {}) {
    return this._setVerifiedFileCache(CONTENT_FINGERPRINT_NAMESPACE, options);
  }

  // Figma scan state: one row per (project, tracked file, scope).  The row is
  // opaque JSON owned by main.js, which sanitizes it before every write.
  getFigmaScanState(projectId, primaryKey, scopeKey) {
    if (this.closed) return null;
    if (![projectId, primaryKey, scopeKey].every(value => typeof value === 'string' && value)) return null;
    const row = this.stmts.selectFigmaScanState.get(projectId, primaryKey, scopeKey);
    if (!row) return null;
    try { return JSON.parse(row.row_json); } catch (_) { return null; }
  }

  listFigmaScanState(projectId) {
    if (this.closed || typeof projectId !== 'string' || !projectId) return [];
    const rows = [];
    for (const row of this.stmts.selectFigmaScanStateForProject.all(projectId)) {
      try { rows.push(JSON.parse(row.row_json)); } catch (_) {}
    }
    return rows;
  }

  putFigmaScanState(row) {
    if (this.closed) throw new Error('SQLite store is closed.');
    if (!row || ![row.projectId, row.primaryKey, row.scopeKey].every(value => typeof value === 'string' && value)) {
      throw new TypeError('Figma scan state needs a project, tracked file and scope.');
    }
    this.stmts.upsertFigmaScanState.run(
      row.projectId,
      row.primaryKey,
      row.scopeKey,
      JSON.stringify(row),
      Number.isSafeInteger(row.updatedAt) ? row.updatedAt : Date.now()
    );
    return true;
  }

  deleteFigmaScanState(projectId, primaryKey, scopeKey) {
    if (this.closed) return 0;
    return Number(this.stmts.deleteFigmaScanStateRow.run(projectId, primaryKey, scopeKey).changes || 0);
  }

  deleteFigmaScanStateForProject(projectId) {
    if (this.closed || typeof projectId !== 'string' || !projectId) return 0;
    return Number(this.stmts.deleteFigmaScanStateForProject.run(projectId).changes || 0);
  }

  deleteAllFigmaScanState() {
    if (this.closed) return 0;
    return Number(this.stmts.deleteAllFigmaScanState.run().changes || 0);
  }

  clearStatCache(namespace = null) {
    if (this.closed) return;
    try {
      if (namespace === 'scan-parse') {
        this.stmts.clearScanParseFamily.run();
      } else if (typeof namespace === 'string' && namespace) {
        this.stmts.clearStatCacheNamespace.run(namespace);
      } else {
        this.stmts.clearAllStatCache.run();
      }
    } catch (_) {}
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    verifiedProjectJson.delete(this);
    this.watcherPathIndex = null;
    try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
    try { this.db.close(); } catch (_) {}
  }
}

const originalSqliteGet = CrateSqliteStore.prototype.get;

module.exports = {
  CrateSqliteStore,
  SQLITE_FILENAME,
  STAT_CACHE_NAMESPACE_LIMITS,
  CONTENT_FINGERPRINT_NAMESPACE,
  SCAN_PARSE_NAMESPACE_PREFIX,
  normalizeStatTuple,
  normalizeStrictStatTuple,
  preflightSqlitePaths,
};
