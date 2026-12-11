'use strict';
// #456: rows that pre-package discovery stages on its own project snapshot are
// not lost when the active-watch Illustrator refresh replaces that snapshot
// with a fresh store read, and the reported newCount matches what is stored.
// Source harness: Electron, the store, Spotlight metadata and Illustrator are
// simulated by tests/provenance-dual-write.test.js and all files are
// synthetic. Nothing here is native evidence.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const assert = require('./bounded-assert');

const harnessPath = path.join(__dirname, 'provenance-dual-write.test.js');
let harness = fs.readFileSync(harnessPath, 'utf8');
function replaceOnce(before, after) { assert.equal(harness.split(before).length - 1, 1, 'harness drift: ' + before); harness = harness.replace(before, after); }
replaceOnce("const test = require('node:test');", "const refreshTest = require('node:test'); const test = new Proxy(refreshTest, { apply() {} });");
// Read-only views of main-process state, a stop for the live-app refresh interval, and an
// observer of the live-app evidence refresh that leaves its behavior unchanged.
replaceOnce('  isLsofPollInProgress(projectId) {', `  stopLiveAppRefreshInterval(projectId) { const timer = psPollers.get(projectId); if (timer) clearInterval(timer); return !!timer; },
  scopeStatus(projectId) { return illustratorActivationScopes.get(projectId)?.status || null; },
  isLivePollInProgress(projectId) { return psInProgress.has(projectId); },
  observeLiveAppRefresh(callback) {
    const prior = applyLiveAppEvidenceRefresh;
    applyLiveAppEvidenceRefresh = async (...args) => { const result = await prior(...args); callback(args, result); return result; };
    return () => { applyLiveAppEvidenceRefresh = prior; };
  },
  isLsofPollInProgress(projectId) {`);
const compiled = new Module(harnessPath, module);
compiled.filename = harnessPath;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\n(' + refreshCases.toString() + ')();', harnessPath);

function refreshCases() {
  const stored = id => storeInstance.data.projects.find(project => project.id === id);
  const pause = ms => new Promise(resolve => originalSetTimeout(resolve, ms));
  const base = filePath => path.basename(filePath);
  const isIdentityRead = ({ kind, command, args }) => kind === 'execFile' && command === '/usr/bin/osascript' && Array.isArray(args) &&
    args.some(arg => path.basename(String(arg)) === 'crate-source-document-identity.js');

  // The packaged app's store returns a new copy on every read; the harness store returns live
  // objects, which would let an unsaved row on a handler's snapshot look stored.
  async function withCopyingStore(work) {
    const liveGet = storeInstance.get;
    storeInstance.get = function copiedGet(key, fallback) {
      const value = liveGet.call(this, key, fallback);
      return key === 'projects' ? structuredClone(value) : value;
    };
    try { return await work(); } finally { delete storeInstance.get; }
  }

  // A simulated Illustrator with complete readings, and Spotlight last-used metadata that marks
  // `recentLastUsedPaths` as used during this session.
  function illustrator() {
    const app = { running: true, docs: [], queries: 0, recentLastUsedPaths: [] };
    setChildProcessHandler(request => {
      const { kind, command, args } = request;
      const xattrPaths = bulkXattrPaths(request);
      if (xattrPaths.length) {
        const recent = new Set(app.recentLastUsedPaths.map(item => path.resolve(item).toLowerCase()));
        return {
          stdout: formatBulkXattrOutput(xattrPaths, filePath => encodeLastUsedXattr(
            recent.has(path.resolve(filePath).toLowerCase()) ? Date.now() + 5000 : Date.now() - 400 * 86400000
          )),
        };
      }
      if (isIdentityRead(request)) return { stdout: '' };
      if (isIllustratorPgrepCheck({ kind, command, args })) return { stdout: app.running ? '654\n' : '' };
      if (isOsascriptInvocation({ kind, command, args }, 'crate-ai-active-session.applescript')) {
        app.queries++;
        const rows = [];
        let links = 0;
        app.docs.forEach((doc, index) => {
          const name = base(doc.path), current = index === 0;
          rows.push(`DOC\t${doc.path}\t${name}\t${doc.modified === true}\t${current}`);
          for (const link of doc.links || []) { rows.push(`LINK\t${doc.path}\t${name}\t${link}\t${doc.modified === true}\t${current}`); links++; }
        });
        return { stdout: app.docs.length ? [...rows, `COMPLETE\t${app.docs.length}\t${links}`].join('\n') + '\n' : 'STATUS\tno-documents\nCOMPLETE\t0\t0\n' };
      }
      return { stdout: '' };
    });
    return app;
  }

  async function poll(id) {
    await metadataTestHooks.waitForWatcherIdle(id);
    for (let attempt = 0; attempt < 60; attempt++) {
      const outcome = await metadataTestHooks.pollPsForProject(id, metadataTestHooks.getActiveWatchingActivationToken(id));
      if (!(outcome && outcome.skipped)) break;
      await pause(100);
      await metadataTestHooks.waitForWatcherIdle(id);
    }
    await metadataTestHooks.waitForWatcherIdle(id);
  }

  const uniqueBytes = (tag, filePath) => Buffer.concat([createSyntheticPngBytes(), Buffer.from('sample:' + tag + ':' + base(filePath))]);

  // A watched project whose saved Illustrator document links one included asset, with the
  // Illustrator activation scope ready and no live-app timer left to read at an arbitrary step.
  async function setup(tag) {
    resetTestHomeWorkspace();
    currentPsdFixture = { children: [], linkedFiles: [] };
    const dir = path.join(TEST_HOME, 'Desktop', `Sample_${tag}`);
    fs.mkdirSync(dir, { recursive: true });
    const file = name => path.join(dir, name);
    const f = { dir, file, doc: file('Layout.ai'), swatch: file('Swatch1.png'), scanOnly: file('ScanOnly.png'), overlap: file('Overlap.png') };
    for (const item of [f.swatch, f.scanOnly, f.overlap]) fs.writeFileSync(item, uniqueBytes(tag, item));
    const app = illustrator();
    const project = await createProject(`Sample ${tag}`);
    const id = project.id;
    await waitForCondition(() => app.queries >= 1, 'activation query');
    writeSyntheticAiFile(f.doc, f.swatch);
    await emitWatcher('add', f.doc);
    await metadataTestHooks.waitForWatcherIdle(id);
    app.docs = [{ path: f.doc, links: [f.swatch] }];
    await poll(id);
    await poll(id);
    await callIpcRaw('projects:set-existing-assets-decision', id, 'include', (await callIpcRaw('projects:get-asset-workspace', id))?.existingAssetsDecision?.key);
    await poll(id);
    await waitForCondition(() => metadataTestHooks.getWatcherStartupTimer(id, 'live-app') === undefined, 'live-app startup poll fired');
    await waitForCondition(() => {
      const coordinator = metadataTestHooks.getWatcherCoordinatorSnapshot(id);
      return !coordinator.running && coordinator.pendingOperations.length === 0;
    }, 'setup: no watcher operation running or deferred');
    await metadataTestHooks.waitForWatcherIdle(id);
    await waitForCondition(() => !metadataTestHooks.isLivePollInProgress(id), 'live poll finished', 5000);
    assert.equal(metadataTestHooks.stopLiveAppRefreshInterval(id), true, 'setup: live-app refresh interval stopped');
    assert.equal(stored(id).status, 'watching', 'setup: project is watching');
    assert.equal(metadataTestHooks.scopeStatus(id), 'ready', 'setup: Illustrator activation scope ready');
    const names = rows(id).map(row => row.name);
    assert.ok(names.includes('Layout.ai') && names.includes('Swatch1.png'), 'setup: document and link tracked: ' + JSON.stringify(names));
    for (const absent of [f.scanOnly, f.overlap]) assert.equal(occurrences(id, absent), 0, 'setup: ' + base(absent) + ' not yet tracked');
    return { f, app, id };
  }

  const rows = id => [...(stored(id).files || []), ...(stored(id).pendingFiles || [])];
  const occurrences = (id, filePath) => rows(id).filter(row => path.resolve(row.path) === path.resolve(filePath)).length;
  const pendingOccurrences = (id, filePath) => (stored(id).pendingFiles || []).filter(row => path.resolve(row.path) === path.resolve(filePath)).length;

  // One package scan with the live-app evidence refresh observed; returns the scan result and
  // the refreshes the scan itself ran.
  async function scan(c) {
    const refreshes = [];
    const restore = metadataTestHooks.observeLiveAppRefresh((args, result) => {
      if (args[0] === c.id) refreshes.push({ stagedCount: result?.stagedCount || 0 });
    });
    let result;
    try { result = await callIpcRaw('projects:pre-package-scan', c.id); } finally { restore(); }
    await metadataTestHooks.waitForWatcherIdle(c.id);
    assert.ok(result && !result.error, 'pre-package scan completed: ' + JSON.stringify(result && { error: result.error, newCount: result.newCount }));
    return { result, refreshes };
  }

  // Store totals before a scan, to compare with the reported count.
  const totals = id => ({ files: (stored(id).files || []).length, pending: (stored(id).pendingFiles || []).length });

  refreshTest('#456: a scan-only image found by discovery survives the active-watch Illustrator refresh and is stored once', { timeout: 120000 }, async () => {
    await withCopyingStore(async () => {
      const c = await setup('scan_only');
      const before = totals(c.id);
      c.app.recentLastUsedPaths = [c.f.scanOnly];
      const { result, refreshes } = await scan(c);
      assert.equal(refreshes.length, 1, 'the scan ran the active-watch Illustrator refresh');
      assert.equal(refreshes[0].stagedCount, 0, 'the refresh had nothing new to stage');
      assert.equal(pendingOccurrences(c.id, c.f.scanOnly), 1, 'ScanOnly.png stored as one pending row');
      assert.equal(occurrences(c.id, c.f.scanOnly), 1, 'ScanOnly.png stored exactly once');
      const after = totals(c.id);
      assert.equal(result.newCount, 1, 'newCount reports the one stored discovery row');
      assert.equal((after.files - before.files) + (after.pending - before.pending), result.newCount, 'newCount matches the rows the scan stored');

      // A second scan of the same session finds nothing new and stores no duplicate.
      const again = await scan(c);
      assert.equal(again.refreshes.length, 1, 'the second scan also ran the refresh');
      assert.equal(again.result.newCount, 0, 'second scan: nothing new');
      assert.equal(occurrences(c.id, c.f.scanOnly), 1, 'second scan: ScanOnly.png still stored once');
      assert.deepEqual(totals(c.id), after, 'second scan: store unchanged');
    });
  });

  refreshTest('#456: with a store that hands out live objects, the refresh read is the scan snapshot itself and the discovery row is still counted once', { timeout: 120000 }, async () => {
    const c = await setup('live_store');
    const before = totals(c.id);
    c.app.recentLastUsedPaths = [c.f.scanOnly];
    const { result, refreshes } = await scan(c);
    assert.equal(refreshes.length, 1, 'the scan ran the active-watch Illustrator refresh');
    assert.equal(occurrences(c.id, c.f.scanOnly), 1, 'ScanOnly.png stored exactly once');
    const after = totals(c.id);
    assert.equal(result.newCount, 1, 'newCount still counts the discovery row');
    assert.equal((after.files - before.files) + (after.pending - before.pending), result.newCount, 'newCount matches the rows the scan stored');
  });

  refreshTest('#456: a link both discovery and the Illustrator refresh find is stored and counted once, beside a scan-only discovery row', { timeout: 120000 }, async () => {
    await withCopyingStore(async () => {
      const c = await setup('overlap');
      const before = totals(c.id);
      // The working document now links Overlap.png, unsaved; Spotlight also marks it and a
      // scan-only image as used during this session.
      c.app.docs = [{ path: c.f.doc, modified: true, links: [c.f.swatch, c.f.overlap] }];
      c.app.recentLastUsedPaths = [c.f.overlap, c.f.scanOnly];
      const { result, refreshes } = await scan(c);
      assert.equal(refreshes.length, 1, 'the scan ran the active-watch Illustrator refresh');
      assert.equal(refreshes[0].stagedCount, 1, 'the refresh stored Overlap.png itself');
      assert.equal(occurrences(c.id, c.f.overlap), 1, 'Overlap.png stored exactly once');
      const overlapRow = rows(c.id).find(row => path.resolve(row.path) === path.resolve(c.f.overlap));
      assert.notEqual(overlapRow.source, 'lastused-scan', 'the stored Overlap.png row is the one the refresh stored');
      assert.equal(occurrences(c.id, c.f.scanOnly), 1, 'ScanOnly.png stored exactly once');
      assert.equal(pendingOccurrences(c.id, c.f.scanOnly), 1, 'ScanOnly.png stored as a pending row');
      const after = totals(c.id);
      assert.equal(result.newCount, 2, 'newCount counts Overlap.png once and ScanOnly.png once');
      assert.equal((after.files - before.files) + (after.pending - before.pending), result.newCount, 'newCount matches the rows the scan stored');
    });
  });
}
