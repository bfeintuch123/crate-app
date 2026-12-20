'use strict';

/**
 * Phase 4B — Native Watcher & APFS Package Adapter
 *
 * Isolates all native Swift helper (`parsers/native-helper.js`) watcher and
 * packaging bridge logic cleanly out of `main.js`:
 *   - Availability & test-mock detection guards (`canUseNativeProcessWatcher`, `canUseNativePackageClone`)
 *   - Native `getxattr(2)` batch last-used timestamp adapter
 *   - Native `NSWorkspace` running design-app PID adapter
 *   - Native `libproc` open-files -> `lsof -F ptn` adapter (preserving exact scan-on-close semantics)
 *   - Partial open-files adapter: healthy PIDs are used directly, only unreadable
 *     PIDs are re-read with lsof, and exited PIDs are reported as gone
 *   - Shared 500 ms process snapshot so several checks in one tick cost one call
 *   - Native Spotlight attribute (`MDItemCopyAttribute`) adapter replacing `mdls`
 *   - Native descriptor-bound, ancestry-verified APFS `fclonefileat` adapter
 */

const path = require('node:path');

let nativeHelper = null;
let watcherNativeHelper = null;
let packageNativeHelper = null;
try {
  ({
    nativeHelper,
    watcherNativeHelper,
    packageNativeHelper,
  } = require('./native-helper'));
} catch (_) {
  nativeHelper = null;
  watcherNativeHelper = null;
  packageNativeHelper = null;
}

const PROCESS_SNAPSHOT_TTL_MS = 500;
const processSnapshotCache = new WeakMap(); // client -> { at, promise }

// True only when every child_process function main.js holds is the real Node
// builtin. Test suites stub child_process with mock doubles that match exact
// legacy command strings, so native ops and hardened fallbacks stay off there.
function usesBuiltinChildProcess(execFn, execFileFn, execFileSyncFn) {
  try {
    const builtinCp = require('node:child_process');
    if (execFn !== builtinCp.exec || execFileFn !== builtinCp.execFile) return false;
    return execFileSyncFn === undefined || execFileSyncFn === builtinCp.execFileSync;
  } catch (_) {
    return false;
  }
}

function canUseNativeProcessWatcher(execFn, execFileFn, execFileSyncFn) {
  const client = watcherNativeHelper || nativeHelper;
  if (!client || !client.isAvailable()) return false;
  return usesBuiltinChildProcess(execFn, execFileFn, execFileSyncFn);
}

function canUseNativePackageClone() {
  // Permanently disabled until APFS clone creation, hardening, rollback, and
  // mixed byte-copy worker cleanup achieve descriptor-bound identity parity
  // with the package-transaction-worker writer.
  return false;
}

async function readNativeLastUsedXattrs(filePaths, timeoutMs, { client: explicitClient = null } = {}) {
  const client = explicitClient || watcherNativeHelper || nativeHelper;
  if (!client) return null;
  const response = await client.readLastUsedXattrs(filePaths, timeoutMs);
  const timestamps = response && response.timestamps;
  if (!timestamps || typeof timestamps !== 'object') return null;
  if (response.errors && typeof response.errors === 'object' && Object.keys(response.errors).length > 0) {
    throw new Error('native xattr read error');
  }

  const values = new Map();
  for (const filePath of filePaths) {
    if (!Object.prototype.hasOwnProperty.call(timestamps, filePath)) {
      throw new Error('incomplete native xattr result');
    }
    const raw = timestamps[filePath];
    values.set(filePath, typeof raw === 'number' && Number.isFinite(raw) ? raw : null);
  }
  return values;
}

/**
 * One libproc process inventory shared by every check made within
 * PROCESS_SNAPSHOT_TTL_MS (per helper client). Resolves to a frozen array of
 * `{ pid, command, exactExecutablePath }`, where `exactExecutablePath` is true
 * only when every row for that PID supplied the same non-blank `appInfo.command`
 * (never fallback `name`, and never conflicting duplicate identities for a PID).
 * A failed read is never cached, so the next caller retries (and main.js falls
 * back to /bin/ps).
 */
function getNativeProcessSnapshot(timeoutMs = 3000, { client: explicitClient = null, now = Date.now } = {}) {
  const client = explicitClient || watcherNativeHelper || nativeHelper;
  if (!client) return Promise.resolve(null);
  const startedAt = now();
  const cached = processSnapshotCache.get(client);
  if (cached && startedAt - cached.at >= 0 && startedAt - cached.at < PROCESS_SNAPSHOT_TTL_MS) {
    return cached.promise;
  }
  const promise = Promise.resolve()
    .then(() => client.runningApps([], timeoutMs, { caseSensitive: true }))
    .then(result => {
      if (!result || !Array.isArray(result.apps)) {
        throw new Error('incomplete native runningApps result');
      }
      const rawEntries = [];
      const verifiedCommandByPid = new Map();
      const unverifiedPids = new Set();
      for (const appInfo of result.apps) {
        if (!appInfo || !Number.isInteger(appInfo.pid) || appInfo.pid <= 0) continue;
        const hasExactExecutablePath = typeof appInfo.command === 'string' && appInfo.command.trim().length > 0;
        const command = hasExactExecutablePath
          ? appInfo.command
          : (typeof appInfo.name === 'string' ? appInfo.name : '');
        if (!hasExactExecutablePath) {
          unverifiedPids.add(appInfo.pid);
        } else if (verifiedCommandByPid.has(appInfo.pid) && verifiedCommandByPid.get(appInfo.pid) !== command) {
          unverifiedPids.add(appInfo.pid);
        } else {
          verifiedCommandByPid.set(appInfo.pid, command);
        }
        if (!command) continue;
        rawEntries.push({
          pid: appInfo.pid,
          command,
          hasExactExecutablePath,
        });
      }
      const apps = rawEntries.map(entry => Object.freeze({
        pid: entry.pid,
        command: entry.command,
        exactExecutablePath: entry.hasExactExecutablePath && !unverifiedPids.has(entry.pid),
      }));
      return Object.freeze(apps);
    });
  processSnapshotCache.set(client, { at: startedAt, promise });
  promise.catch(() => {
    const current = processSnapshotCache.get(client);
    if (current && current.promise === promise) processSnapshotCache.delete(client);
  });
  return promise;
}

function clearNativeProcessSnapshot({ client: explicitClient = null } = {}) {
  const client = explicitClient || watcherNativeHelper || nativeHelper;
  if (client) processSnapshotCache.delete(client);
}

async function getNativeRunningDesignApps(keywords, timeoutMs = 3000, { client: explicitClient = null } = {}) {
  const client = explicitClient || watcherNativeHelper || nativeHelper;
  if (!client) return null;
  const apps = await getNativeProcessSnapshot(timeoutMs, { client });
  if (!Array.isArray(apps)) throw new Error('incomplete native runningApps result');
  const pids = [];
  const pidToCmd = new Map();
  const seenVerifiedCmdByPid = new Map();
  const unverifiedPids = new Set();
  const filterKeywords = Array.isArray(keywords) ? keywords.filter(k => typeof k === 'string' && k.length > 0) : [];
  for (const appInfo of apps) {
    const cmd = appInfo.command;
    // Case-sensitive, exactly like `ps ... | grep` callers that match on the full path.
    if (filterKeywords.length > 0 && !filterKeywords.some(kw => cmd.includes(kw))) continue;
    pids.push(appInfo.pid);
    pidToCmd.set(appInfo.pid, cmd);
    if (appInfo.exactExecutablePath !== true) {
      unverifiedPids.add(appInfo.pid);
    } else if (seenVerifiedCmdByPid.has(appInfo.pid) && seenVerifiedCmdByPid.get(appInfo.pid) !== cmd) {
      unverifiedPids.add(appInfo.pid);
    } else {
      seenVerifiedCmdByPid.set(appInfo.pid, cmd);
    }
  }
  const exactExecutablePathPids = new Set();
  for (const pid of seenVerifiedCmdByPid.keys()) {
    if (!unverifiedPids.has(pid)) exactExecutablePathPids.add(pid);
  }
  return { pids, pidToCmd, exactExecutablePathPids };
}

// Native replacement for `mdls -name <attr> -raw <path>`. Resolves to a Map of
// path -> { [attribute]: number | string | null }. A path Spotlight could not
// open maps to all-null values, exactly like mdls "(null)" / failure. Throws on
// a malformed response so callers fall back to /usr/bin/mdls.
async function readNativeMdItemAttrs(filePaths, attributes, timeoutMs = 2000, { client: explicitClient = null } = {}) {
  const client = explicitClient || watcherNativeHelper || nativeHelper;
  if (!client || typeof client.mdItemAttrs !== 'function') return null;
  const response = await client.mdItemAttrs(filePaths, attributes, timeoutMs);
  const items = response && response.items;
  if (!items || typeof items !== 'object' || Array.isArray(items)) {
    throw new Error('incomplete native md item result');
  }
  const values = new Map();
  for (const filePath of filePaths) {
    if (!Object.prototype.hasOwnProperty.call(items, filePath)) {
      throw new Error('incomplete native md item result');
    }
    const raw = items[filePath];
    const entry = {};
    for (const attribute of attributes) {
      const value = raw && typeof raw === 'object' ? raw[attribute] : null;
      entry[attribute] = (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string'
        ? value
        : null;
    }
    values.set(filePath, entry);
  }
  return values;
}

/**
 * Formats native `libproc` open-file results into exact `lsof -F ptn` output,
 * always emitting `p<pid>` headers for every valid PID so scan-on-close triggers
 * identically when a running app closes its last file.
 */
function formatNativeOpenFilesAsLsofF(validPids, files) {
  const byPid = new Map();
  for (const entry of files) {
    if (!entry || !Number.isInteger(entry.pid) || typeof entry.path !== 'string') continue;
    if (!entry.path || entry.path.includes('\n') || entry.path.includes('\r')) continue;
    let list = byPid.get(entry.pid);
    if (!list) {
      list = [];
      byPid.set(entry.pid, list);
    }
    list.push(entry.path);
  }
  const lines = [];
  for (const pid of validPids) {
    lines.push(`p${pid}`);
    const paths = byPid.get(pid);
    if (!paths) continue;
    for (const filePath of paths) {
      lines.push('tREG');
      lines.push(`n${filePath}`);
    }
  }
  return lines.join('\n');
}

/**
 * Partial-failure-aware open-file read for the live lsof poll.
 *
 * Returns null when the native answer cannot be trusted at all (the caller then
 * runs lsof for every PID). Otherwise returns:
 *   - lsofText:   `lsof -F ptn` text for the PIDs whose inventory is complete
 *   - healthyPids: those PIDs
 *   - gonePids:   PIDs that exited (ESRCH) — their files really are closed
 *   - retryPids:  PIDs whose inventory is unknown (eperm / vm_limit / any
 *                 unclassified failure). The caller re-reads only these with
 *                 lsof and must never treat their files as closed if that also
 *                 fails (no false scan-on-close).
 */
async function pollNativeOpenFilesPartial(validPids, timeoutMs = 12000, {
  client: explicitClient = null,
  extensions = [],
  allowedPrefixes = [],
  excludedSubstrings = [],
} = {}) {
  const client = explicitClient || watcherNativeHelper || nativeHelper;
  if (!client || !Array.isArray(validPids) || validPids.length === 0) return null;
  const response = await client.openFiles(validPids, extensions, timeoutMs, { allowedPrefixes, excludedSubstrings });
  if (!response || !Array.isArray(response.files)) return null;
  const failedList = Array.isArray(response.failedPids) ? response.failedPids : [];
  if (!failedList.every(pid => Number.isInteger(pid) && validPids.includes(pid))) return null;
  const failed = new Set(failedList);
  // `complete` must agree with `failedPids`; anything else is not trustworthy.
  if ((response.complete === true) !== (failed.size === 0)) return null;
  const pidErrors = response.pidErrors && typeof response.pidErrors === 'object' && !Array.isArray(response.pidErrors)
    ? response.pidErrors
    : {};
  const healthyPids = [];
  const gonePids = [];
  const retryPids = [];
  for (const pid of validPids) {
    if (!failed.has(pid)) {
      healthyPids.push(pid);
    } else if (pidErrors[String(pid)] === 'esrch') {
      gonePids.push(pid);
    } else {
      retryPids.push(pid);
    }
  }
  const healthy = new Set(healthyPids);
  const files = response.files.filter(entry => entry && healthy.has(entry.pid));
  return {
    lsofText: healthyPids.length > 0 ? formatNativeOpenFilesAsLsofF(healthyPids, files) : '',
    healthyPids,
    gonePids,
    retryPids,
  };
}

// PIDs that have a `p<pid>` header in `lsof -F` output (i.e. lsof could read them).
function getLsofReportedPids(lsofText) {
  const pids = new Set();
  if (typeof lsofText !== 'string' || !lsofText) return pids;
  for (const line of lsofText.split('\n')) {
    if (line.length < 2 || line[0] !== 'p') continue;
    const pid = Number(line.slice(1));
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return pids;
}

async function pollNativeOpenFilesAsLsofF(validPids, timeoutMs = 12000, { client: explicitClient = null } = {}) {
  const client = explicitClient || watcherNativeHelper || nativeHelper;
  if (!client || !Array.isArray(validPids) || validPids.length === 0) return null;
  const response = await client.openFiles(validPids, [], timeoutMs);
  if (
    !response ||
    !Array.isArray(response.files) ||
    response.complete !== true ||
    (Array.isArray(response.failedPids) && response.failedPids.length > 0)
  ) {
    return null;
  }
  return formatNativeOpenFilesAsLsofF(validPids, response.files);
}

async function tryNativeVerifiedClone({
  sourceMeta,
  group,
  filePath,
  ancestries,
  mode,
  PackageReviewChangedError,
  PackageTransactionInvariantError,
}) {
  const client = packageNativeHelper || nativeHelper;
  if (
    !client ||
    !sourceMeta ||
    typeof sourceMeta.sourcePath !== 'string' ||
    typeof sourceMeta.dev !== 'bigint' ||
    typeof sourceMeta.ino !== 'bigint' ||
    typeof sourceMeta.size !== 'bigint'
  ) {
    return null;
  }

  let cloneResult = null;
  try {
    cloneResult = await client.cloneVerifiedFile({
      sourcePath: sourceMeta.sourcePath,
      expectedSourceDev: `${sourceMeta.dev}`,
      expectedSourceIno: `${sourceMeta.ino}`,
      expectedSourceSize: `${sourceMeta.size}`,
      destDir: group.path,
      expectedDestDev: `${group.identity.dev}`,
      expectedDestIno: `${group.identity.ino}`,
      ancestries,
      leafName: path.basename(filePath),
      mode,
    });
  } catch (error) {
    if (error && error.code === 'source_changed' && typeof PackageReviewChangedError === 'function') {
      throw new PackageReviewChangedError();
    }
    if (
      error &&
      typeof PackageTransactionInvariantError === 'function' &&
      (error.code === 'dest_dir_changed' ||
        error.code === 'dest_already_exists' ||
        error.code === 'fchmod_failed' ||
        error.code === 'dest_verify_failed')
    ) {
      throw new PackageTransactionInvariantError();
    }
    return null;
  }

  if (cloneResult && cloneResult.cloned === true && cloneResult.outputIdentity) {
    return {
      dev: BigInt(cloneResult.outputIdentity.dev),
      ino: BigInt(cloneResult.outputIdentity.ino),
      bytesWritten: cloneResult.bytesWritten,
    };
  }
  return null;
}

function shutdownNativeHelper() {
  for (const client of [watcherNativeHelper, packageNativeHelper, nativeHelper]) {
    try {
      client?.shutdown?.();
    } catch (_) {}
  }
}

module.exports = {
  PROCESS_SNAPSHOT_TTL_MS,
  canUseNativePackageClone,
  canUseNativeProcessWatcher,
  clearNativeProcessSnapshot,
  formatNativeOpenFilesAsLsofF,
  getLsofReportedPids,
  getNativeProcessSnapshot,
  getNativeRunningDesignApps,
  pollNativeOpenFilesAsLsofF,
  pollNativeOpenFilesPartial,
  readNativeLastUsedXattrs,
  readNativeMdItemAttrs,
  shutdownNativeHelper,
  tryNativeVerifiedClone,
  usesBuiltinChildProcess,
};
