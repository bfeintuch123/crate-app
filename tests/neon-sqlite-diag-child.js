'use strict';
// DIAG PROBE ONLY (neon-sqlite-diag, never merge).
// One isolated SQLite run of the full 10k synthetic Figma one-click pathway on
// unchanged product code (commit f804daa48a64992089fd7fe9344efe1906322a30):
//   diagnostics on
//   -> click (projects:pre-package-scan loop)
//   -> prepare (projects:prepare-package-review)
//   -> Existing Assets workspace read(s) + decision (Include) + prepare-after-decision
//   -> package (projects:package, up to 2 refreshed-review confirmations)
//   -> verify (10k count, asset-identity hash, byte SHA-256 hash, manifest)
//
// Streams STAGE_START, STAGE_END, WS_ATTEMPT, STAGE_HEARTBEAT, PKG_TIMING, and
// DIAG_SIGTERM lines live to stdout so evidence survives a timeout or kill.
// Test-only workspace freshness instrumentation is gated by
// CRATE_NEON_WORKSPACE_DIAG=1 and injected at Module._compile time without
// modifying main.js on disk or changing any production behaviour.
process.env.CRATE_SFI_ALLOW_BASE = '1';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');
const { performance } = require('perf_hooks');

const SEQ = Number(process.env.PKG_SEQ || 1);
const COUNT = Number(process.env.PKG_COUNT || 10000);
const OUT = process.env.PKG_OUT || null;
const WORKSPACE_DIAG = process.env.CRATE_NEON_WORKSPACE_DIAG === '1';
const HEARTBEAT_MS = Number(process.env.PKG_HEARTBEAT_MS || 30000);
const ROOT = path.resolve(__dirname, '..');
const REAL_HOME = os.homedir();
const REAL_TMP = os.tmpdir();
const GATE_MS = 100;
const CHILD_STARTED_AT = Date.now();

// Capture real timers and stdout before figma-sfi-harness wraps timers and
// before we intercept console.* below.
const realSetInterval = global.setInterval;
const realClearInterval = global.clearInterval;
const realSetTimeout = global.setTimeout;
const rawStdoutWrite = (line) => {
  try {
    process.stdout.write(`${line}\n`);
  } catch (_) {}
};

function elapsedMs() {
  return Date.now() - CHILD_STARTED_AT;
}

function emit(tag, payload) {
  rawStdoutWrite(`${tag} ${JSON.stringify(payload)}`);
}

let testHomePath = null;
function sanitize(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string') return text;
  for (const [needle, token] of [
    [testHomePath, '<home>'],
    [REAL_TMP, '<tmp>'],
    [REAL_HOME, '<realhome>'],
    [ROOT, '<repo>'],
  ]) {
    if (needle && needle.length > 1) text = text.split(needle).join(token);
  }
  return text.replace(/\/(?:private\/)?(?:var|tmp|Users)\/[^\s"')]+/g, '<path>');
}

function callerFrames(limit = 6) {
  return String(new Error().stack || '')
    .split('\n')
    .slice(2)
    .filter(frame => frame.includes('main.js') || frame.includes('sqlite-store.js'))
    .slice(0, limit)
    .map(frame => sanitize(frame.trim().replace(/^at /, '')));
}

// Intercept console.* to capture first-import timing lines, package timing
// lines, and bounded [crate]/warn/error ring buffer without flooding stdout.
const logRing = [];
const firstImportLines = [];
const packageTimingLines = [];
const remember = (level, args) => {
  const line = args.map(value => (value instanceof Error ? value.stack || value.message : String(value))).join(' ');
  if (line.includes('(first-import)')) firstImportLines.push(line);
  if (line.includes('[crate][package-timing]')) {
    const clean = sanitize(line).slice(0, 500);
    packageTimingLines.push(clean);
    emit('PKG_TIMING', { seq: SEQ, atMs: elapsedMs(), step: currentStepName, line: clean });
  }
  if (line.includes('[crate]') || level !== 'log') {
    logRing.push(`${level}: ${line.slice(0, 400)}`);
    if (logRing.length > 40) logRing.shift();
  }
};
console.log = (...args) => remember('log', args);
console.warn = (...args) => remember('warn', args);
console.error = (...args) => remember('error', args);

// ---------- Bounded per-step SQLite + cache-clear + workspace diagnostics ----------
let currentStepName = 'setup';
let currentStepStartedAt = CHILD_STARTED_AT;
let activeOutDir = null;
let exitingOnSigterm = false;

const sqliteByWindow = Object.create(null);
const recentWrites = [];
const recentCacheClears = [];
const cacheClearsByWindow = Object.create(null);
const wsAttempts = [];
const diagCounters = {
  copiedCalls: 0,
  wsCallSeq: 0,
  wsAttemptsTotal: 0,
};
globalThis.__crateNeonDiagCounters = diagCounters;

function getWindowBucket(map, windowName) {
  if (!map[windowName]) {
    map[windowName] = {
      reads: { totalCount: 0, totalMs: 0, byMethod: Object.create(null) },
      writes: { totalCount: 0, totalMs: 0, byMethod: Object.create(null) },
    };
  }
  return map[windowName];
}

function recordSqliteOp(isWrite, method, key, dtMs) {
  const win = currentStepName || 'idle';
  const bucket = getWindowBucket(sqliteByWindow, win)[isWrite ? 'writes' : 'reads'];
  bucket.totalCount += 1;
  bucket.totalMs += dtMs;
  let m = bucket.byMethod[method];
  if (!m) {
    m = { count: 0, totalMs: 0, maxMs: 0, byKey: Object.create(null), callers: Object.create(null) };
    bucket.byMethod[method] = m;
  }
  m.count += 1;
  m.totalMs += dtMs;
  if (dtMs > m.maxMs) m.maxMs = dtMs;
  if (key) m.byKey[key] = (m.byKey[key] || 0) + 1;

  // Always capture stacks for writes and for the first 120 calls of any read
  // method in a step; thereafter sample 1-in-20 to keep overhead negligible.
  const shouldCaptureStack = isWrite || m.count <= 120 || (m.count % 20 === 0);
  if (shouldCaptureStack) {
    const frames = callerFrames(4);
    const callerKey = frames.slice(0, 3).join(' < ') || 'unknown';
    let c = m.callers[callerKey];
    if (!c) {
      c = { sampledCount: 0, sampledMs: 0 };
      m.callers[callerKey] = c;
    }
    const weight = isWrite || m.count <= 120 ? 1 : 20;
    c.sampledCount += weight;
    c.sampledMs += dtMs * weight;
    if (isWrite) {
      recentWrites.push({
        atMs: elapsedMs(),
        window: win,
        kind: `sqlite.${method}`,
        key: key || null,
        ms: Math.round(dtMs * 10) / 10,
        frames,
      });
      if (recentWrites.length > 300) recentWrites.shift();
    }
  }
}

function summarizeSqliteWindow(windowName) {
  const raw = sqliteByWindow[windowName];
  if (!raw) return null;
  const formatGroup = (group) => {
    const byMethod = {};
    for (const [method, m] of Object.entries(group.byMethod)) {
      const topCallers = Object.entries(m.callers)
        .sort((a, b) => b[1].sampledMs - a[1].sampledMs || b[1].sampledCount - a[1].sampledCount)
        .slice(0, 4)
        .map(([caller, info]) => ({
          caller,
          estCount: info.sampledCount,
          estMs: Math.round(info.sampledMs),
        }));
      byMethod[method] = {
        count: m.count,
        totalMs: Math.round(m.totalMs),
        maxMs: Math.round(m.maxMs * 10) / 10,
        ...(Object.keys(m.byKey).length ? { byKey: m.byKey } : {}),
        topCallers,
      };
    }
    return {
      totalCount: group.totalCount,
      totalMs: Math.round(group.totalMs),
      byMethod,
    };
  };
  return {
    reads: formatGroup(raw.reads),
    writes: formatGroup(raw.writes),
  };
}

function summarizeCacheClearsWindow(windowName) {
  const raw = cacheClearsByWindow[windowName];
  if (!raw) return { count: 0 };
  const topCallers = Object.entries(raw.callers)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  return {
    count: raw.count,
    byScope: raw.byScope,
    topCallers,
  };
}

// Hook CrateSqliteStore prototype methods before main.js loads.
try {
  const { CrateSqliteStore } = require('../parsers/sqlite-store');
  for (const method of ['get', 'getProjectById', 'getFigmaScanState', 'listFigmaScanState']) {
    const orig = CrateSqliteStore.prototype[method];
    if (typeof orig !== 'function') continue;
    CrateSqliteStore.prototype[method] = function neonTrackedRead(first, ...rest) {
      const t0 = performance.now();
      try {
        return orig.call(this, first, ...rest);
      } finally {
        const dt = performance.now() - t0;
        const key = method === 'get' ? (typeof first === 'string' ? first : 'other') : null;
        recordSqliteOp(false, method, key, dt);
      }
    };
  }
  for (const method of ['set', 'upsertProject', 'delete', 'putFigmaScanState']) {
    const orig = CrateSqliteStore.prototype[method];
    if (typeof orig !== 'function') continue;
    CrateSqliteStore.prototype[method] = function neonTrackedWrite(first, ...rest) {
      const t0 = performance.now();
      try {
        return orig.call(this, first, ...rest);
      } finally {
        const dt = performance.now() - t0;
        const key = method === 'set'
          ? (typeof first === 'string' ? first : 'object')
          : (method === 'upsertProject' ? 'project' : (typeof first === 'string' ? first : null));
        recordSqliteOp(true, method, key, dt);
      }
    };
  }
} catch (error) {
  emit('DIAG_WARN', { seq: SEQ, atMs: elapsedMs(), msg: `sqlite hook failed: ${sanitize(error.message)}` });
}

// Workspace freshness diagnostic receiver (populated only when CRATE_NEON_WORKSPACE_DIAG=1).
if (WORKSPACE_DIAG) {
  globalThis.__crateNeonWsDiag = {
    noteCacheClear(scope, epochBefore, epochAfter, genBefore, genAfter) {
      const win = currentStepName || 'idle';
      const frames = callerFrames(6);
      const entry = {
        atMs: elapsedMs(),
        window: win,
        scope,
        epochBefore,
        epochAfter,
        genBefore,
        genAfter,
        frames,
      };
      recentCacheClears.push(entry);
      if (recentCacheClears.length > 300) recentCacheClears.shift();
      let bucket = cacheClearsByWindow[win];
      if (!bucket) {
        bucket = { count: 0, byScope: Object.create(null), callers: Object.create(null) };
        cacheClearsByWindow[win] = bucket;
      }
      bucket.count += 1;
      bucket.byScope[scope] = (bucket.byScope[scope] || 0) + 1;
      const callerKey = frames.slice(0, 4).join(' < ') || 'unknown';
      bucket.callers[callerKey] = (bucket.callers[callerKey] || 0) + 1;
    },

    beginAttempt(projectId, retryCount, accountGen) {
      if (retryCount === 0) diagCounters.wsCallSeq += 1;
      diagCounters.wsAttemptsTotal += 1;
      const now = Date.now();
      const atStart = elapsedMs();
      const attempt = {
        callSeq: diagCounters.wsCallSeq,
        retryCount,
        step: currentStepName,
        startedWallMs: now,
        startAtMs: atStart,
        afterRefreshMs: null,
        afterSelectionMs: null,
        afterPresentationMs: null,
        accountGenAtStart: accountGen,
        markAfterRefresh(projectFound, scopedFound) {
          attempt.afterRefreshMs = Date.now() - now;
          attempt.projectFound = projectFound;
          attempt.scopedFound = scopedFound;
        },
        markAfterSelection() {
          attempt.afterSelectionMs = Date.now() - now;
        },
        markAfterPresentation(filesCount, pendingCount) {
          attempt.afterPresentationMs = Date.now() - now;
          attempt.builtFilesCount = filesCount;
          attempt.builtPendingCount = pendingCount;
        },
      };
      return attempt;
    },

    emitEarlyNull(attempt, projectFound, scopedFound) {
      const endAt = elapsedMs();
      const record = {
        seq: SEQ,
        step: attempt.step,
        callSeq: attempt.callSeq,
        retryCount: attempt.retryCount,
        phase: 'early',
        outcome: 'null',
        atMs: endAt,
        elapsedMs: Date.now() - attempt.startedWallMs,
        timings: { refreshMs: attempt.afterRefreshMs },
        failedChecks: [!projectFound ? 'projectMissing' : 'scopedProjectMissing'],
        cacheClearsDuringAttempt: recentCacheClears.filter(e => e.atMs >= attempt.startAtMs && e.atMs <= endAt).slice(-20),
        writesDuringAttempt: recentWrites.filter(e => e.atMs >= attempt.startAtMs && e.atMs <= endAt).slice(-20),
      };
      wsAttempts.push(record);
      emit('WS_ATTEMPT', record);
    },

    emitCheckFail(attempt, phase, checks, values) {
      const endAt = elapsedMs();
      const failedChecks = Object.entries(checks).filter(([, ok]) => !ok).map(([name]) => name);
      const record = {
        seq: SEQ,
        step: attempt.step,
        callSeq: attempt.callSeq,
        retryCount: attempt.retryCount,
        phase,
        outcome: values.willRetry ? 'retry' : 'null',
        atMs: endAt,
        elapsedMs: Date.now() - attempt.startedWallMs,
        timings: {
          refreshMs: attempt.afterRefreshMs,
          selectEndMs: attempt.afterSelectionMs,
          presentationEndMs: attempt.afterPresentationMs,
        },
        checks,
        failedChecks,
        values,
        cacheClearsDuringAttempt: recentCacheClears.filter(e => e.atMs >= attempt.startAtMs && e.atMs <= endAt).slice(-20),
        writesDuringAttempt: recentWrites.filter(e => e.atMs >= attempt.startAtMs && e.atMs <= endAt).slice(-20),
      };
      wsAttempts.push(record);
      emit('WS_ATTEMPT', record);
    },

    emitOk(attempt, summary) {
      const endAt = elapsedMs();
      const record = {
        seq: SEQ,
        step: attempt.step,
        callSeq: attempt.callSeq,
        retryCount: attempt.retryCount,
        phase: 'ok',
        outcome: 'ok',
        atMs: endAt,
        elapsedMs: Date.now() - attempt.startedWallMs,
        timings: {
          refreshMs: attempt.afterRefreshMs,
          selectEndMs: attempt.afterSelectionMs,
          presentationEndMs: attempt.afterPresentationMs,
        },
        summary,
        cacheClearsDuringAttempt: recentCacheClears.filter(e => e.atMs >= attempt.startAtMs && e.atMs <= endAt).slice(-20),
        writesDuringAttempt: recentWrites.filter(e => e.atMs >= attempt.startAtMs && e.atMs <= endAt).slice(-20),
      };
      wsAttempts.push(record);
      emit('WS_ATTEMPT', record);
    },
  };
}

function replaceExactOnce(src, needle, replacement, label) {
  const first = src.indexOf(needle);
  if (first === -1) throw new Error(`Workspace diag anchor not found: ${label}`);
  const last = src.lastIndexOf(needle);
  if (first !== last) throw new Error(`Workspace diag anchor not unique: ${label}`);
  return src.slice(0, first) + replacement + src.slice(first + needle.length);
}

function injectWorkspaceDiag(content) {
  let out = content;
  out = replaceExactOnce(
    out,
    'async function getProjectAssetWorkspace(projectId, retryCount = 0) {\n' +
    '  if (typeof projectId !== \'string\' || !projectId || projectId.length > 128) return null;\n' +
    '  const workspaceAccountGeneration = accountSession?.generation;',
    'async function getProjectAssetWorkspace(projectId, retryCount = 0) {\n' +
    '  if (typeof projectId !== \'string\' || !projectId || projectId.length > 128) return null;\n' +
    '  const workspaceAccountGeneration = accountSession?.generation;\n' +
    '  const __neonWs = (process.env.CRATE_NEON_WORKSPACE_DIAG === \'1\' && globalThis.__crateNeonWsDiag)\n' +
    '    ? globalThis.__crateNeonWsDiag.beginAttempt(projectId, retryCount, workspaceAccountGeneration)\n' +
    '    : null;',
    'anchor-A'
  );
  out = replaceExactOnce(
    out,
    '  const project = getProjectByIdFast(projectId);\n' +
    '  const scopedProject = project && getIllustratorScopedProjectView(project);\n' +
    '  if (!project || !scopedProject) return null;',
    '  const project = getProjectByIdFast(projectId);\n' +
    '  const scopedProject = project && getIllustratorScopedProjectView(project);\n' +
    '  if (__neonWs) __neonWs.markAfterRefresh(Boolean(project), Boolean(scopedProject));\n' +
    '  if (!project || !scopedProject) {\n' +
    '    if (__neonWs) globalThis.__crateNeonWsDiag.emitEarlyNull(__neonWs, Boolean(project), Boolean(scopedProject));\n' +
    '    return null;\n' +
    '  }',
    'anchor-B'
  );
  out = replaceExactOnce(
    out,
    '  if (!selectionProjectionIsFresh) {\n' +
    '    if (accountSession?.generation !== workspaceAccountGeneration || !accountSession?.canUseWorkspace()) return null;\n' +
    '    return retryCount < 2 ? getProjectAssetWorkspace(projectId, retryCount + 1) : null;\n' +
    '  }',
    '  if (__neonWs) __neonWs.markAfterSelection();\n' +
    '  if (!selectionProjectionIsFresh) {\n' +
    '    if (__neonWs) {\n' +
    '      try {\n' +
    '        const __curEpoch = getFileVisualProjectCacheEpoch(projectId);\n' +
    '        const __curGen = fileVisualProjectCacheGeneration;\n' +
    '        const __curAct = getActiveWatchingActivationToken(projectId);\n' +
    '        const __curSub = acceptedSourceWatchSubscriptions.get(projectId);\n' +
    '        const __curScope = getIllustratorActivationScope(projectId);\n' +
    '        const __curAccGen = accountSession?.generation;\n' +
    '        const __curCanUse = Boolean(accountSession?.canUseWorkspace());\n' +
    '        const __selSigMatch = Boolean(currentProjectAfterSelection) && selectionSignature === getPackageSelectionInputSignature(currentProjectAfterSelection);\n' +
    '        globalThis.__crateNeonWsDiag.emitCheckFail(__neonWs, \'selection\', {\n' +
    '          accountGenMatch: __curAccGen === workspaceAccountGeneration,\n' +
    '          canUseWorkspace: __curCanUse,\n' +
    '          activationTokenMatch: __curAct === workspaceActivationToken,\n' +
    '          subscriptionMatch: __curSub === workspaceSubscription,\n' +
    '          cacheEpochMatch: __curEpoch === cacheEpoch,\n' +
    '          cacheGenerationMatch: __curGen === cacheGeneration,\n' +
    '          projectFilesSameRef: project.files === projectFiles,\n' +
    '          projectPendingSameRef: project.pendingFiles === projectPendingFiles,\n' +
    '          projectExcludedPendingSameRef: project.excludedPendingFiles === projectExcludedPendingFiles,\n' +
    '          selectionSigMatch: __selSigMatch,\n' +
    '          illustratorScopeMatch: __curScope === illustratorScope,\n' +
    '          currentProjectPresent: Boolean(currentProjectAfterSelection),\n' +
    '        }, {\n' +
    '          accountGen: [workspaceAccountGeneration, __curAccGen],\n' +
    '          canUseWorkspace: __curCanUse,\n' +
    '          activationToken: [workspaceActivationToken, __curAct],\n' +
    '          cacheEpoch: [cacheEpoch, __curEpoch],\n' +
    '          cacheGeneration: [cacheGeneration, __curGen],\n' +
    '          illustratorScopeRev: [illustratorScope?.revision ?? null, __curScope?.revision ?? null],\n' +
    '          willRetry: !(accountSession?.generation !== workspaceAccountGeneration || !accountSession?.canUseWorkspace()) && retryCount < 2,\n' +
    '        });\n' +
    '      } catch (_) {}\n' +
    '    }\n' +
    '    if (accountSession?.generation !== workspaceAccountGeneration || !accountSession?.canUseWorkspace()) return null;\n' +
    '    return retryCount < 2 ? getProjectAssetWorkspace(projectId, retryCount + 1) : null;\n' +
    '  }',
    'anchor-C'
  );
  out = replaceExactOnce(
    out,
    '  if (!workspaceIsFresh) {\n' +
    '    if (accountSession?.generation !== workspaceAccountGeneration || !accountSession?.canUseWorkspace()) return null;\n' +
    '    return retryCount < 2 ? getProjectAssetWorkspace(projectId, retryCount + 1) : null;\n' +
    '  }',
    '  if (__neonWs) __neonWs.markAfterPresentation(files.length, pendingFiles.length);\n' +
    '  if (!workspaceIsFresh) {\n' +
    '    if (__neonWs) {\n' +
    '      try {\n' +
    '        const __curEpoch = getFileVisualProjectCacheEpoch(projectId);\n' +
    '        const __curGen = fileVisualProjectCacheGeneration;\n' +
    '        const __curAct = getActiveWatchingActivationToken(projectId);\n' +
    '        const __curSub = acceptedSourceWatchSubscriptions.get(projectId);\n' +
    '        const __curScope = getIllustratorActivationScope(projectId);\n' +
    '        const __curAccGen = accountSession?.generation;\n' +
    '        const __curCanUse = Boolean(accountSession?.canUseWorkspace());\n' +
    '        const __selSigMatch = Boolean(currentProject) && selectionSignature === getPackageSelectionInputSignature(currentProject);\n' +
    '        const __diskMatch = Boolean(currentProject) && diskInput === captureWorkingSourcePresentationDiskInput(presentedFiles, getWorkingSourceMembership(currentProject, packageFiles));\n' +
    '        globalThis.__crateNeonWsDiag.emitCheckFail(__neonWs, \'workspace\', {\n' +
    '          accountGenMatch: __curAccGen === workspaceAccountGeneration,\n' +
    '          canUseWorkspace: __curCanUse,\n' +
    '          activationTokenMatch: __curAct === workspaceActivationToken,\n' +
    '          subscriptionMatch: __curSub === workspaceSubscription,\n' +
    '          cacheEpochMatch: __curEpoch === cacheEpoch,\n' +
    '          cacheGenerationMatch: __curGen === cacheGeneration,\n' +
    '          projectFilesSameRef: project.files === projectFiles,\n' +
    '          projectPendingSameRef: project.pendingFiles === projectPendingFiles,\n' +
    '          projectExcludedPendingSameRef: project.excludedPendingFiles === projectExcludedPendingFiles,\n' +
    '          selectionSigMatch: __selSigMatch,\n' +
    '          illustratorScopeMatch: __curScope === illustratorScope,\n' +
    '          currentProjectPresent: Boolean(currentProject),\n' +
    '          diskInputMatch: __diskMatch,\n' +
    '        }, {\n' +
    '          accountGen: [workspaceAccountGeneration, __curAccGen],\n' +
    '          canUseWorkspace: __curCanUse,\n' +
    '          activationToken: [workspaceActivationToken, __curAct],\n' +
    '          cacheEpoch: [cacheEpoch, __curEpoch],\n' +
    '          cacheGeneration: [cacheGeneration, __curGen],\n' +
    '          illustratorScopeRev: [illustratorScope?.revision ?? null, __curScope?.revision ?? null],\n' +
    '          willRetry: !(accountSession?.generation !== workspaceAccountGeneration || !accountSession?.canUseWorkspace()) && retryCount < 2,\n' +
    '        });\n' +
    '      } catch (_) {}\n' +
    '    }\n' +
    '    if (accountSession?.generation !== workspaceAccountGeneration || !accountSession?.canUseWorkspace()) return null;\n' +
    '    return retryCount < 2 ? getProjectAssetWorkspace(projectId, retryCount + 1) : null;\n' +
    '  }',
    'anchor-D'
  );
  out = replaceExactOnce(
    out,
    '  return {\n' +
    '    projectId,\n' +
    '    files,\n' +
    '    pendingFiles,\n' +
    '    excludedPendingFiles,',
    '  if (__neonWs) {\n' +
    '    try {\n' +
    '      globalThis.__crateNeonWsDiag.emitOk(__neonWs, {\n' +
    '        filesCount: files.length,\n' +
    '        pendingCount: pendingFiles.length,\n' +
    '        excludedPendingCount: excludedPendingFiles.length,\n' +
    '        cacheEpoch: getFileVisualProjectCacheEpoch(projectId),\n' +
    '        cacheGeneration: fileVisualProjectCacheGeneration,\n' +
    '      });\n' +
    '    } catch (_) {}\n' +
    '  }\n' +
    '  return {\n' +
    '    projectId,\n' +
    '    files,\n' +
    '    pendingFiles,\n' +
    '    excludedPendingFiles,',
    'anchor-E'
  );
  out += '\n;if (process.env.CRATE_NEON_WORKSPACE_DIAG === "1" && typeof clearFileVisualProjectCache === "function") {' +
    ' const __origClearFvpc = clearFileVisualProjectCache;' +
    ' clearFileVisualProjectCache = function neonTrackedClearFileVisualProjectCache(projectId = null) {' +
    ' const epochBefore = (typeof projectId === "string" && projectId) ? getFileVisualProjectCacheEpoch(projectId) : null;' +
    ' const genBefore = fileVisualProjectCacheGeneration;' +
    ' const ret = __origClearFvpc.apply(this, arguments);' +
    ' const epochAfter = (typeof projectId === "string" && projectId) ? getFileVisualProjectCacheEpoch(projectId) : null;' +
    ' const genAfter = fileVisualProjectCacheGeneration;' +
    ' if (globalThis.__crateNeonWsDiag) globalThis.__crateNeonWsDiag.noteCacheClear(' +
    ' (typeof projectId === "string" && projectId) ? "project" : "global", epochBefore, epochAfter, genBefore, genAfter);' +
    ' return ret; }; }\n';
  out += '\n;if (process.env.CRATE_NEON_WORKSPACE_DIAG === "1" && typeof copyReviewedPackageSource === "function") {' +
    ' const __origCopyPkgSrc = copyReviewedPackageSource;' +
    ' copyReviewedPackageSource = async function neonTrackedCopyReviewedPackageSource(...args) {' +
    ' if (globalThis.__crateNeonDiagCounters) globalThis.__crateNeonDiagCounters.copiedCalls += 1;' +
    ' return __origCopyPkgSrc.apply(this, args); }; }\n';
  return out;
}

const mainPath = path.resolve(__dirname, '..', 'main.js');
const realCompile = Module.prototype._compile;
let mainInstrumented = false;
if (WORKSPACE_DIAG) {
  Module.prototype._compile = function neonDiagCompile(content, filename) {
    if (filename === mainPath) {
      content = injectWorkspaceDiag(content);
      mainInstrumented = true;
    }
    return realCompile.call(this, content, filename);
  };
}

let h;
try {
  h = require('./figma-sfi-harness');
} finally {
  Module.prototype._compile = realCompile;
}
testHomePath = h.TEST_HOME;

if (WORKSPACE_DIAG && !mainInstrumented) {
  throw new Error('CRATE_NEON_WORKSPACE_DIAG=1 was set but main.js compile hook did not run');
}

const actualBackend = typeof h.sfi === 'function' && h.sfi() ? h.sfi().backend() : h.SFI_BACKEND;
const result = {
  seq: SEQ,
  backend: h.SFI_BACKEND,
  storeBackendVerified: actualBackend,
  count: COUNT,
  workspaceDiagEnabled: WORKSPACE_DIAG,
  steps: [],
  wsAttempts,
  packageTiming: packageTimingLines,
  status: 'FAIL',
  label: 'UNKNOWN',
  failedStep: null,
};

const sha256 = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const hashList = list => sha256(Buffer.from(JSON.stringify(list)));

function pickResult(value) {
  if (!value || typeof value !== 'object') return value === undefined ? null : value;
  const out = {};
  for (const key of [
    'success', 'error', 'reason', 'copiedCount', 'embeddedCount', 'totalFiles',
    'skippedCount', 'blockedCount', 'materializable', 'newCount', 'packageMessage',
    'message', 'daysLeft', 'packageLimit',
  ]) {
    if (value[key] !== undefined) {
      out[key] = typeof value[key] === 'string' ? sanitize(value[key]).slice(0, 300) : value[key];
    }
  }
  if (typeof value.token === 'string') out.tokenPresent = true;
  if (value.review) {
    out.refreshedReview = {
      tokenPresent: typeof value.review.token === 'string',
      files: Array.isArray(value.review.files) ? value.review.files.length : null,
    };
  }
  if (Array.isArray(value.files)) out.files = value.files.length;
  if (Array.isArray(value.pendingFiles)) out.pendingFiles = value.pendingFiles.length;
  if (Array.isArray(value.errors)) out.errors = value.errors.slice(0, 5).map(item => sanitize(item).slice(0, 200));
  if (value.figmaImport) out.figmaImport = { outcome: value.figmaImport.outcome, phase: value.figmaImport.phase || null };
  if (value.existingAssetsDecision !== undefined) {
    out.existingAssetsDecision = value.existingAssetsDecision
      ? { keyPresent: typeof value.existingAssetsDecision.key === 'string', presentable: value.existingAssetsDecision.presentable === true }
      : null;
  }
  return out;
}

function summarizeAllSqlite() {
  const out = {};
  for (const win of Object.keys(sqliteByWindow)) {
    out[win] = summarizeSqliteWindow(win);
  }
  return out;
}

function summarizeAllCacheClears() {
  const out = {};
  for (const win of Object.keys(cacheClearsByWindow)) {
    out[win] = summarizeCacheClearsWindow(win);
  }
  return out;
}

function classifyStepOutcome(stepName, value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value !== 'object') return String(value);
  if (value.error) return `error:${sanitize(value.error).slice(0, 80)}`;
  if (value.success === true) return 'success';
  if (value.success === false) return 'failed';
  if (typeof value.token === 'string') return `review(files=${Array.isArray(value.files) ? value.files.length : '?'})`;
  if (Array.isArray(value.files)) {
    const ead = value.existingAssetsDecision;
    return `files=${value.files.length}${ead ? `,eadKey=${typeof ead.key === 'string'}` : ''}`;
  }
  return 'ok';
}

async function step(name, fn) {
  currentStepName = name;
  currentStepStartedAt = Date.now();
  const readsBefore = h.getScanInvocationCount();
  emit('STAGE_START', {
    seq: SEQ,
    backend: h.SFI_BACKEND,
    step: name,
    atMs: elapsedMs(),
  });
  try {
    const value = await fn();
    const ms = Date.now() - currentStepStartedAt;
    const picked = pickResult(value);
    const outcome = classifyStepOutcome(name, value);
    const sqliteStats = summarizeSqliteWindow(name);
    const cacheClears = summarizeCacheClearsWindow(name);
    const entry = {
      step: name,
      ms,
      figmaReads: h.getScanInvocationCount() - readsBefore,
      outcome,
      result: picked,
      sqliteStats,
      cacheClears,
    };
    result.steps.push(entry);
    emit('STAGE_END', {
      seq: SEQ,
      backend: h.SFI_BACKEND,
      step: name,
      atMs: elapsedMs(),
      ms,
      figmaReads: entry.figmaReads,
      outcome,
      result: picked,
      sqliteStats,
      cacheClears,
    });
    return value;
  } catch (error) {
    const ms = Date.now() - currentStepStartedAt;
    const outcome = `threw:${sanitize(error && error.message ? error.message : String(error)).slice(0, 120)}`;
    const sqliteStats = summarizeSqliteWindow(name);
    const cacheClears = summarizeCacheClearsWindow(name);
    result.steps.push({
      step: name,
      ms,
      figmaReads: h.getScanInvocationCount() - readsBefore,
      outcome,
      result: null,
      sqliteStats,
      cacheClears,
    });
    emit('STAGE_END', {
      seq: SEQ,
      backend: h.SFI_BACKEND,
      step: name,
      atMs: elapsedMs(),
      ms,
      figmaReads: h.getScanInvocationCount() - readsBefore,
      outcome,
      sqliteStats,
      cacheClears,
    });
    throw error;
  } finally {
    currentStepName = 'idle';
  }
}

function fail(stepName, label, evidence) {
  if (!result.failedStep) {
    result.failedStep = stepName;
    result.label = label;
    result.evidence = evidence;
  }
}

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full));
  }
  return out.sort();
}

const VOLATILE = /(At|Time|time|Date|date|Ms|ms|Id|id|uuid|Uuid|path|Path|token|Token|sessionId)$/;
function normalizeManifest(value) {
  if (Array.isArray(value)) return value.map(normalizeManifest);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (VOLATILE.test(key)) continue;
    out[key] = normalizeManifest(value[key]);
  }
  return out;
}

function gate() {
  const gated = {};
  let over = 0;
  for (const kind of ['stage', 'stage-index', 'delta', 'release', 'discard']) {
    const entries = h.parseFirstImportLines(firstImportLines, kind);
    gated[kind] = {
      n: entries.length,
      max: entries.reduce((value, entry) => Math.max(value, Number.isFinite(entry.rowsMs) ? entry.rowsMs : 0), 0),
    };
    over += entries.filter(entry => !(entry.rowsMs <= GATE_MS)).length;
  }
  result.gated = gated;
  result.gate = over === 0 ? 'PASS' : 'FAIL';
}

const heartbeatTimer = realSetInterval(() => {
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  emit('STAGE_HEARTBEAT', {
    seq: SEQ,
    backend: h.SFI_BACKEND,
    step: currentStepName,
    atMs: elapsedMs(),
    stepElapsedMs: Date.now() - currentStepStartedAt,
    rssMb,
    copiedCalls: diagCounters.copiedCalls,
    wsAttemptsTotal: diagCounters.wsAttemptsTotal,
    sqliteInStep: summarizeSqliteWindow(currentStepName),
    cacheClearsInStep: summarizeCacheClearsWindow(currentStepName),
  });
}, HEARTBEAT_MS);
if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

process.on('SIGTERM', () => {
  if (exitingOnSigterm) return;
  exitingOnSigterm = true;
  realClearInterval(heartbeatTimer);
  const stepElapsedMs = Date.now() - currentStepStartedAt;
  const sigtermSnapshot = {
    seq: SEQ,
    backend: h.SFI_BACKEND,
    activeStep: currentStepName,
    atMs: elapsedMs(),
    stepElapsedMs,
    rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    copiedCalls: diagCounters.copiedCalls,
    wsAttemptsTotal: diagCounters.wsAttemptsTotal,
    sqliteInActiveStep: summarizeSqliteWindow(currentStepName),
    cacheClearsInActiveStep: summarizeCacheClearsWindow(currentStepName),
  };
  emit('DIAG_SIGTERM', sigtermSnapshot);
  result.status = 'killed-at-cap';
  fail(currentStepName, 'UNKNOWN', { reason: 'sigterm-at-child-cap', snapshot: sigtermSnapshot });
  result.childWorkMs = elapsedMs();
  try { gate(); } catch (_) {}
  result.sqliteByStep = summarizeAllSqlite();
  result.cacheClearsByStep = summarizeAllCacheClears();
  result.copiedCalls = diagCounters.copiedCalls;
  result.lastLog = logRing.map(sanitize);
  try {
    if (OUT) fs.writeFileSync(OUT, JSON.stringify(result));
  } catch (_) {}
  try {
    if (activeOutDir) fs.rmSync(activeOutDir, { recursive: true, force: true });
  } catch (_) {}
  try { h.cleanupHarness(); } catch (_) {}
  process.exit(124);
});

async function main() {
  if (actualBackend !== 'sqlite') {
    fail('setup', 'HARNESS', { reason: `expected sqlite backend, got ${actualBackend}` });
    return;
  }

  let project;
  await step('setup', async () => {
    await h.callIpc('settings:update', 'includeDiagnosticReport', true);
    project = await h.createSfiProject('PKG10K Figma only', 'FA');
    h.setToken('synthetic-token');
    const assetList = Array.from({ length: COUNT }, (_, index) => h.sfiAsset('FA', index));
    // Each asset's bytes name its own URL, so a packaged file's identity is its content.
    h.setFetchHandler(async (rawUrl) => {
      const key = String(rawUrl).split('?')[0];
      return { ok: true, status: 200, buffer: async () => Buffer.from(`synthetic ${key}`), json: async () => ({}) };
    });
    h.setScanResult(h.sfiScanResult('FA', assetList));
    const expectedIdentities = assetList.map(asset => String(asset.url).split('?')[0]).sort();
    result.expected = {
      rows: COUNT,
      files: COUNT,
      identitiesHash: hashList(expectedIdentities),
      shaHash: hashList(expectedIdentities.map(key => sha256(Buffer.from(`synthetic ${key}`))).sort()),
    };
    return { success: true };
  });

  // 1. One Package click: pre-package scan, asked again while the import runs.
  let answer;
  let clicks = 0;
  await step('click', async () => {
    do {
      answer = await h.callIpcRaw('projects:pre-package-scan', project.id);
      clicks += 1;
    } while (answer && answer.figmaImport && ['started', 'running'].includes(answer.figmaImport.outcome) && clicks < 500);
    return answer;
  });
  result.clicks = clicks;
  const imported = await h.projectById(project.id);
  result.actual = { rows: h.figmaRows(imported).length };
  result.baselineAfterImport = {
    established: Number.isSafeInteger(imported.figmaAssetBaselineEstablishedAt),
    status: imported.assetBaseline ? imported.assetBaseline.status : null,
  };
  if (answer && answer.error) {
    fail('click', 'PRODUCT', { error: sanitize(answer.error), rows: result.actual.rows });
    return;
  }
  if (result.actual.rows !== COUNT) {
    fail('click', 'PRODUCT', { expectedRows: COUNT, rows: result.actual.rows });
  }

  // 2. Package Review prepare, with the click's proof token.
  let review = await step('prepare', () => h.callIpcRaw('projects:prepare-package-review', project.id, undefined, answer && answer.proofHandoffToken));

  // 3. Existing Assets workspace read(s) and decision, then prepare again.
  if (review && review.error === 'asset_baseline_decision_required') {
    let key;
    for (let attempt = 1; attempt <= 4 && !key; attempt++) {
      const workspace = await step(`workspace-${attempt}`, () => h.callIpcRaw('projects:get-asset-workspace', project.id));
      key = workspace && workspace.existingAssetsDecision ? workspace.existingAssetsDecision.key : undefined;
      if (!key) await h.sleep(250);
    }
    if (!key) {
      fail('decision', 'PRODUCT', {
        reason: 'the asset workspace never returned an Existing Assets key (null or no decision after 4 reads)',
        wsAttemptsCount: wsAttempts.length,
        wsFailureSummary: wsAttempts.map(a => ({
          step: a.step,
          retryCount: a.retryCount,
          phase: a.phase,
          outcome: a.outcome,
          elapsedMs: a.elapsedMs,
          failedChecks: a.failedChecks || [],
          cacheClears: (a.cacheClearsDuringAttempt || []).length,
          writes: (a.writesDuringAttempt || []).length,
        })),
      });
      return;
    }
    const decided = await step('decision', () => h.callIpcRaw('projects:set-existing-assets-decision', project.id, 'include', key));
    if (!decided || decided.success !== true) {
      fail('decision', 'PRODUCT', { error: sanitize(decided && decided.error) });
      return;
    }
    review = await step('prepare-after-decision', () => h.callIpcRaw('projects:prepare-package-review', project.id));
  }
  if (!review || typeof review.token !== 'string') {
    fail('prepare', 'PRODUCT', { error: sanitize(review && review.error), materializable: review && review.materializable });
    return;
  }
  result.reviewFiles = Array.isArray(review.files) ? review.files.length : null;
  if (result.reviewFiles !== COUNT) {
    fail('prepare', 'PRODUCT', { expectedReviewFiles: COUNT, reviewFiles: result.reviewFiles });
  }

  // 4. Package, confirming a refreshed review at most twice.
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neon-pkg10k-out-'));
  activeOutDir = outDir;
  try {
    let token = review.token;
    let packaged = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      packaged = await step(`package-${attempt}`, () => h.callIpcRaw('projects:package', project.id, outDir, token));
      if (packaged && packaged.success) break;
      if (packaged && packaged.error === 'package_review_changed' && packaged.review && typeof packaged.review.token === 'string' && attempt < 3) {
        result.refreshes = (result.refreshes || 0) + 1;
        token = packaged.review.token;
        continue;
      }
      break;
    }
    result.packageResult = pickResult(packaged);
    if (!packaged || !packaged.success) {
      const error = packaged && packaged.error;
      const label = error === 'limit_reached' ? 'HARNESS' : 'PRODUCT';
      fail('package', label, { error: sanitize(error), reason: packaged && packaged.reason, refreshes: result.refreshes || 0 });
      return;
    }

    // 5. Verify packaged output: count, identities, SHA-256 bytes, and manifest.
    await step('verify', async () => {
      result.actual.copiedCount = packaged.copiedCount;
      const folder = fs.readdirSync(outDir).map(entry => path.join(outDir, entry)).find(entry => fs.statSync(entry).isDirectory());
      if (!folder) {
        fail('verify', 'PRODUCT', { reason: 'success without a package folder' });
        return { success: false, reason: 'no-folder' };
      }
      const files = walk(folder);
      const assetFiles = files.filter(file => !file.startsWith('Crate Diagnostics'));
      const identities = [];
      const shas = [];
      for (const file of assetFiles) {
        const bytes = fs.readFileSync(path.join(folder, file));
        shas.push(sha256(bytes));
        const text = bytes.toString('utf8');
        identities.push(text.startsWith('synthetic ') ? text.slice('synthetic '.length) : `unknown:${sha256(bytes).slice(0, 12)}`);
      }
      identities.sort();
      shas.sort();
      result.actual.filesOnDisk = assetFiles.length;
      result.actual.identitiesHash = hashList(identities);
      result.actual.identityCount = identities.length;
      result.actual.shaHash = hashList(shas);
      const manifestFile = path.join(folder, 'Crate Diagnostics', 'crate-provenance.json');
      result.manifestPresent = fs.existsSync(manifestFile);
      result.manifestHash = result.manifestPresent
        ? hashList(normalizeManifest(JSON.parse(fs.readFileSync(manifestFile, 'utf8'))))
        : null;
      const identitiesMatch = result.actual.identitiesHash === result.expected.identitiesHash;
      const shaMatch = result.actual.shaHash === result.expected.shaHash;
      if (packaged.copiedCount !== COUNT || assetFiles.length !== COUNT) {
        fail('verify', 'PRODUCT', { copiedCount: packaged.copiedCount, filesOnDisk: assetFiles.length, expected: COUNT });
      } else if (!identitiesMatch || !shaMatch) {
        fail('verify', 'PRODUCT', { identitiesMatch, shaMatch });
      } else if (!result.manifestHash) {
        fail('verify', 'PRODUCT', { reason: 'no manifest with diagnostics on' });
      }
      return {
        success: !result.failedStep,
        copiedCount: packaged.copiedCount,
        filesOnDisk: assetFiles.length,
        identitiesMatch,
        shaMatch,
        manifestPresent: result.manifestPresent,
      };
    });
  } finally {
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (_) {}
    activeOutDir = null;
  }

  if (!result.failedStep) {
    result.status = result.refreshes ? 'OK-AFTER-REFRESH' : 'OK';
    result.label = 'OK';
  }
}

main().then(() => {}, (error) => {
  const stack = sanitize(String(error && error.stack || error)).slice(0, 4000);
  const fromProduct = /main\.js|sqlite-store\.js/.test(String(error && error.stack));
  fail(
    result.steps.length ? result.steps[result.steps.length - 1].step : 'setup',
    fromProduct ? 'PRODUCT' : 'HARNESS',
    { exception: stack }
  );
  process.exitCode = 1;
}).finally(() => {
  if (exitingOnSigterm) return;
  realClearInterval(heartbeatTimer);
  result.childWorkMs = elapsedMs();
  try { gate(); } catch (_) {}
  result.sqliteByStep = summarizeAllSqlite();
  result.cacheClearsByStep = summarizeAllCacheClears();
  result.copiedCalls = diagCounters.copiedCalls;
  if (result.failedStep) result.lastLog = logRing.map(sanitize);
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result));
  h.cleanupHarness();
  const exitTimer = realSetTimeout(() => process.exit(process.exitCode || 0), 100);
  if (typeof exitTimer.unref === 'function') exitTimer.unref();
});
