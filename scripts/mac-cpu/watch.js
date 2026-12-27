'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { compileFunction } = require('node:vm');
const { EventEmitter } = require('node:events');

const id = 'synthetic-watch';
const token = 'active';
const noop = () => {};

// The two revisions share no store, module globals or activation state. Only
// pinned local sources enter this loader. No Electron startup, native process
// discovery, network, shell or user store is reachable through these adapters.
function loadWatcher(source, home, db, observation, counters, timers) {
  const app = { on: noop, requestSingleInstanceLock: () => false, quit: noop,
    whenReady: () => new Promise(() => {}) };
  function unexpected() {
    counters.errors++;
    throw new Error('Unexpected watcher operation');
  }
  function execFile() { unexpected(); }
  execFile[promisify.custom] = async (command, args) => {
    if (command !== '/usr/bin/mdfind' || !args.includes(path.join(home, 'Desktop'))) unexpected();
    counters.spotlight++;
    return { stdout: Buffer.from(observation.paths.join('\0') + '\0') };
  };
  const native = {
    canUseNativeProcessWatcher: () => true,
    usesBuiltinChildProcess: () => false,
    getNativeProcessSnapshot: async () => {
      counters.appQueries++;
      return [{ pid: 222, command: '/Applications/Figma.app/Contents/MacOS/Figma' }];
    },
    getNativeRunningDesignApps: async () => ({
      pids: [222], pidToCmd: new Map([[222, '/Applications/Figma.app/Contents/MacOS/Figma']]),
    }),
    pollNativeOpenFilesPartial: async () => {
      counters.inventories++;
      return { retryPids: [], lsofText: 'p222\n' + observation.paths.map(p => 'tREG\nn' + p + '\n').join('') };
    },
  };
  function inside(file) {
    if (!path.resolve(file).startsWith(home + path.sep)) unexpected();
    return file;
  }
  const fixtureFs = {
    existsSync: file => fs.existsSync(inside(file)),
    constants: fs.constants,
    accessSync: (file, mode) => fs.accessSync(inside(file), mode),
    statSync: (file, options) => fs.statSync(inside(file), options),
    lstatSync: (file, options) => fs.lstatSync(inside(file), options),
    openSync: (file, flags) => fs.openSync(inside(file), flags),
    fstatSync: (fd, options) => fs.fstatSync(fd, options),
    readSync: (...args) => fs.readSync(...args),
    closeSync: fd => fs.closeSync(fd),
    realpathSync: { native(file) {
      if (++counters.realpaths % 128 === 0) observation.checkpoint();
      return fs.realpathSync.native(inside(file));
    } },
  };
  const adapters = {
    electron: { app, ipcMain: { handle: noop, on: noop } },
    os: { homedir: () => home, tmpdir: () => home }, fs: fixtureFs,
    child_process: { exec: unexpected, execFile },
    './startup-phase-journal': { createStartupPhaseJournal: () => ({ mark: noop, close: noop }) },
    './parsers/native-watcher-bridge': native,
    './parsers/font-handoff': { createFontListCache: noop },
    './parsers/figma-network': { FIGMA_NETWORK_LIMITS: { requestTimeoutMs: 30000 } },
    './parsers/ipc-delta-bridge': { ProjectIpcDeltaBridge: class {} },
    './parsers/project-state-machine': { ProjectLifecycleController: class {} },
    './parsers/figma-redaction': loadModule(source('parsers/figma-redaction.js')),
    './parsers/admission-budgets': { ADMISSION_LIMITS: {} },
    './provenance': loadModule(source('provenance.js')),
  };
  const load = name => {
    if (['path', 'util', 'crypto', 'url'].includes(name)) return require(name);
    // Unused destructured imports (parsers, accounts, etc.) stay unavailable.
    return adapters[name] || {};
  };
  const bind = compileFunction(source('main.js') + `
    store = benchmarkStore;
    accountSession = { generation: 1, canUseWorkspace: () => true, snapshot: () => ({ identity: { id: 'fixture' } }) };
    scheduleNeedsSaveNotificationSync = () => {};
    sendProjectFileStateToRenderer = flushChangePacing;
    watchingActivationTokens.set(id, token);
    activateWatcherCoordinator(id);
    getProjectByIdFast(id);
    const runLivePoll = pollPsForProjectCore;
    pollPsForProjectCore = (...args) => {
      countLivePoll();
      return runLivePoll(...args);
    };
    return {
      inventory: () => pollLsofForProject(id, token),
      liveApp: () => pollPsForProject(id, token),
      spotlight: () => pollLastUsedForProject(id, token),
      liveLinks: records => applyLiveAppEvidenceRefresh(id, records, token),
      illustratorDocuments: ({ before, after }) => illustratorActivationScopes.set(id, {
        activationToken: token, revision: 0, status: 'ready',
        baselineDocumentPaths: new Set(before.map(file => normalizeTrackedFilePath(file))),
        admittedDocumentPaths: new Set(after.map(file => normalizeTrackedFilePath(file))),
        allowedLinkedPaths: new Set(), excludedLinkedPaths: new Set(),
      }),
      sourceKey: file => getAssetBaselineSourceRecoveryRouteKey(getProjectByIdFast(id), file),
      intervals: { inventory: LSOF_POLL_MS, liveApp: PS_POLL_INTERVAL_MS, spotlight: LAST_USED_POLL_MS },
      coordinator: () => getWatcherCoordinator(id).snapshot(id),
      startTimers(monitor) {
        if (typeof installPowerMonitorBackgroundPollingListeners === 'function') {
          installPowerMonitorBackgroundPollingListeners(monitor);
        }
        startInactivityChecker();
        startLsofPolling(id, token);
        startPsPolling(id, token);
        startLastUsedPolling(id, token);
      },
      dispose: () => clearDeferredWatcherOperations(id),
    };
  `, ['require', 'process', '__dirname', 'console', 'benchmarkStore', 'id', 'token',
    'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'countLivePoll', 'flushChangePacing']);
  // Account for work done after the last realpath call while the coordinator
  // still owns the poll. Otherwise it can miss a backoff on the faster path.
  return bind(load, { on: noop, env: {}, versions: {}, platform: process.platform }, home,
    { log: noop, warn: noop, error: () => { counters.errors++; } }, db, id, token,
    timers.setInterval, timers.clearInterval, timers.setTimeout, timers.clearTimeout, () => counters.liveApp++,
    () => observation.checkpoint(true));
}

function loadModule(code) {
  const mod = { exports: {} };
  compileFunction(code, ['module', 'require'])(mod, require);
  return mod.exports;
}

function createFixture(root, size) {
  const home = path.join(root, 'home');
  const directory = path.join(home, 'Desktop', 'Synthetic');
  fs.mkdirSync(directory, { recursive: true });
  for (const name of ['Documents', 'Downloads']) fs.mkdirSync(path.join(home, name));
  const write = name => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, 'synthetic');
    return file;
  };
  const files = Array.from({ length: size }, (_, n) => ({
    path: write(n + '.png'), name: n + '.png', ext: '.png', source: 'manual-browse', addedAt: 1,
  }));
  return { home, files, added: [write('new-open.png'), write('new-spotlight.png')] };
}

// Cooperatively restrict just this JavaScript thread. Account for work across
// polls so timer rounding does not insert a full sleep per tiny cache hit.
// Slow I/O, preemption and earlier oversleep already consume wall time.
function pacer(rate) {
  const word = new Int32Array(new SharedArrayBuffer(4));
  const start = performance.now();
  const initial = process.threadCpuUsage();
  let waitedMs = 0;
  function checkpoint(final = false) {
    if (rate === 1) return;
    const { user, system } = process.threadCpuUsage(initial);
    const now = performance.now();
    const debt = (user + system) / 1000 * rate - (now - start);
    if (debt > (final ? 0 : 0.25)) {
      Atomics.wait(word, 0, 0, debt);
      waitedMs += performance.now() - now;
    }
  }
  return { checkpoint, waited: () => waitedMs };
}

function openWatcher(source, fixture, directory, timers = globalThis) {
  const { CrateSqliteStore } = loadModule(source('parsers/sqlite-store.js'));
  fs.mkdirSync(directory);
  const db = new CrateSqliteStore({ userDataRealPath: directory });
  const { home, files, added } = fixture;
  const counters = { reads: 0, realpaths: 0, inventories: 0, spotlight: 0, liveApp: 0, appQueries: 0, errors: 0 };
  const paths = files.slice(0, 8).map(f => f.path);
  const observation = { paths, checkpoint: noop };
  const read = db.getProjectById.bind(db);
  db.getProjectById = key => { counters.reads++; return read(key); };
  let watch;
  try {
    db.upsertProject({ id, name: 'Synthetic', status: 'watching', watchStartedAt: 1,
      files, pendingFiles: [], excludedAssetKeys: [] });
    watch = loadWatcher(source, home, db, observation, counters, timers);
  } catch (error) {
    db.close();
    throw error;
  }

  // The compressed trace skips idle gaps. Honor coordinator backoff between
  // independent checks, outside their measured service time.
  async function waitForBackoff() {
    const wait = watch.coordinator().backoffUntil - Date.now();
    if (wait > watch.intervals.spotlight) throw new Error('Backoff exceeds the next Spotlight poll');
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait + 1));
  }

  async function sample(rate) {
    if (!counters.liveApp) {
      // Establish the initial three app statuses before measuring unchanged
      // polls. Dropping a whole app query must never pass as an improvement.
      await watch.liveApp();
      const apps = read(id).liveAppEvidenceStatus?.apps;
      for (const name of ['photoshop', 'illustrator', 'indesign']) {
        const status = apps?.[name]?.latest;
        if (!status?.pollFired || status.appRunning !== false || status.scriptAttempted !== false) {
          throw new Error('Incomplete synthetic app status');
        }
      }
    }
    await waitForBackoff();
    const revision = db.getProjectRevisionById(id);
    const before = { ...counters };
    const start = performance.now();
    const cpu = process.cpuUsage();
    const budget = pacer(rate);
    observation.checkpoint = budget.checkpoint;
    let maxPollMs = 0;
    let missed = 0;
    // One compressed 30 s trace. The real polls recur every 3 and 10 s.
    for (let second = 1; second <= 30; second++) {
      for (const kind of ['inventory', 'liveApp', 'spotlight']) {
        const interval = watch.intervals[kind];
        if (second * 1000 % interval) continue;
        const begin = performance.now();
        const outcome = await watch[kind]();
        if (outcome?.skipped) throw new Error('Watcher skipped a scheduled poll');
        budget.checkpoint(second === 30 && kind === 'spotlight');
        const elapsed = performance.now() - begin;
        maxPollMs = Math.max(maxPollMs, elapsed);
        if (elapsed >= interval) missed++;
      }
    }
    const { user, system } = process.cpuUsage(cpu);
    const wallMs = performance.now() - start;
    observation.checkpoint = noop;
    const work = Object.fromEntries(Object.keys(counters).map(k => [k, counters[k] - before[k]]));
    if (work.inventories !== 10 || work.spotlight !== 3 || work.liveApp !== 3 || work.appQueries !== 9 || counters.errors ||
        db.getProjectRevisionById(id) !== revision) throw new Error('Invalid steady-state watcher replay');
    return { ...work, cpuMs: (user + system) / 1000, wallMs, pacedWaitMs: budget.waited(), maxPollMs, missed };
  }

  async function verifyChanges(rate) {
    // Prove the fast path can still discover changes in both channels, then
    // re-read the new revision without duplicating or losing any file.
    const original = read(id);
    const { inventories, spotlight } = counters;
    const changes = {};
    for (const [i, kind] of ['inventory', 'spotlight'].entries()) {
      observation.paths.push(added[i]);
      for (const first of [true, false]) {
        if (kind === 'spotlight') await waitForBackoff();
        const initial = watch.coordinator();
        const realpaths = counters.realpaths;
        const start = performance.now();
        const cpu = process.cpuUsage();
        const budget = pacer(rate);
        observation.checkpoint = budget.checkpoint;
        const outcome = await watch[kind]();
        budget.checkpoint(true);
        const wallMs = performance.now() - start;
        const { user, system } = process.cpuUsage(cpu);
        observation.checkpoint = noop;
        const after = watch.coordinator();
        if (outcome?.skipped || after.running || after.pendingOperations.length) {
          throw new Error('Change verification did not finish in ' + kind);
        }
        if (first) {
          changes[kind] = {
            cpuMs: (user + system) / 1000, wallMs, pacedWaitMs: budget.waited(),
            realpaths: counters.realpaths - realpaths,
            exceededInterval: wallMs >= watch.intervals[kind],
            overdue: after.counters.overdue > initial.counters.overdue,
          };
        } else {
          changes[kind].repeatRealpaths = counters.realpaths - realpaths;
        }
        const project = read(id);
        if (counters.errors || project.files.length !== files.length ||
            !project.files.every((file, n) => file.path === files[n].path) ||
            project.pendingFiles.length !== i + 1 ||
            !project.pendingFiles.every((file, n) => file.path === added[n])) {
          throw new Error('Watcher lost or duplicated a synthetic change in ' + kind);
        }
      }
    }
    if (counters.inventories !== inventories + 2 || counters.spotlight !== spotlight + 2) {
      throw new Error('Missing change verification polls');
    }
    observation.paths.length = 8;
    db.upsertProject(original);
    return changes;
  }
  return { sample, verifyChanges, liveLinks: watch.liveLinks, sourceKey: watch.sourceKey,
    openPaths: paths, inventory: watch.inventory, spotlight: watch.spotlight,
    illustratorDocuments: watch.illustratorDocuments, project: () => read(id),
    update: project => db.upsertProject(project), revision: () => db.getProjectRevisionById(id),
    startTimers: watch.startTimers, counts: () => ({ ...counters }), close() {
    try { watch.dispose(); } finally { db.close(); }
  } };
}

// Timer state is a functional property, independent of the slowdown factor.
// Hold intervals instead of firing them. Let the actual startup and catch-up
// callbacks run against SQLite and the synthetic native process adapters.
async function verifyPower(sources, root) {
  const fixture = createFixture(root, 128);
  const result = {};
  for (const key of ['before', 'after']) {
    const candidate = key === 'after';
    const monitor = new EventEmitter();
    const intervals = new Map(), pending = new Map();
    const watcher = openWatcher(sources[key], fixture, path.join(root, key), {
      setTimeout: (fn, ms) => { pending.set(fn, ms); return fn; },
      clearTimeout: fn => pending.delete(fn),
      setInterval: (fn, ms) => { intervals.set(fn, ms); return fn; },
      clearInterval: fn => intervals.delete(fn),
    });
    const check = (size, stage) => {
      if (intervals.size !== size || pending.size || watcher.counts().errors ||
          (size && [...intervals.values()].sort((a, b) => a - b).join() !== '3000,10000,10000,60000')) {
        throw new Error('Unexpected timer state at ' + stage);
      }
    };
    const drain = () => new Promise(resolve => setImmediate(resolve));
    try {
      watcher.startTimers(monitor);
      for (const [callback] of [...pending].sort((a, b) => a[1] - b[1])) {
        pending.delete(callback);
        callback();
        await drain();
      }
      check(4, 'startup');
      const cycles = [];
      for (const [pause, wake] of [['lock-screen', 'unlock-screen'], ['suspend', 'resume']]) {
        const start = watcher.counts();
        monitor.emit(pause);
        await drain();
        check(candidate ? 0 : 4, pause);
        const asleep = watcher.counts();
        if (['inventories', 'spotlight', 'liveApp'].some(k => asleep[k] !== start[k])) {
          throw new Error('Unexpected work during ' + pause);
        }
        const paused = intervals.size;
        monitor.emit(wake);
        monitor.emit(wake);
        await drain();
        check(4, wake);
        const end = watcher.counts();
        const catchUps = {
          inventory: end.inventories - start.inventories, spotlight: end.spotlight - start.spotlight,
          liveApp: end.liveApp - start.liveApp,
        };
        if (Object.values(catchUps).some(n => n !== (candidate ? 1 : 0))) {
          throw new Error('Unexpected catch-up count on ' + wake);
        }
        cycles.push({ pause, paused, restored: intervals.size, catchUps });
      }
      await watcher.verifyChanges(1);
      result[key] = { cycles, changesVerified: true };
    } finally { watcher.close(); }
  }
  return result;
}

module.exports = { createFixture, openWatcher, verifyPower };
