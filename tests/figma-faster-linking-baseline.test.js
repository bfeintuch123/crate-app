'use strict';

// PR-5 acceptance: Start Watching runs the first Figma poll alongside the
// initial ps/lsof snapshot.  A project with a design file already open must
// end with the same Existing, Added and Needs Review counts as when the
// snapshot finished first (today's order), even when the Figma poll finishes
// first.
//
// Reuses the real IPC/store/observer harness read-only (as the Olivia suite
// does): its own cases are suppressed and its cleanup hooks kept.  Source-level
// mock coverage only, not native-app acceptance.
const fs = require('fs');
const path = require('path');
const Module = require('module');
const assert = require('./bounded-assert');
const harnessPath = path.join(__dirname, 'provenance-dual-write.test.js');
let harness = fs.readFileSync(harnessPath, 'utf8');
function replaceExactlyOnce(before, after) {
  assert.equal(harness.split(before).length - 1, 1, `harness anchor drift: ${before}`);
  harness = harness.replace(before, after);
}
replaceExactlyOnce("const test = require('node:test');",
  "const baselineTest = require('node:test'); const test = new Proxy(baselineTest, { apply() {} });");
// Test-only hooks into the gate and the scan-state row (the harness already
// exposes main's internals this way; nothing is added to production code).
// A base-reference run (CRATE_PR5_BASE_REFERENCE=1, at 11550bd) has none of
// these functions and runs only the scenario cases.
const BASE_REFERENCE = process.env.CRATE_PR5_BASE_REFERENCE === '1';
if (!BASE_REFERENCE) {
  replaceExactlyOnce('  captureProjectOperation,\n  runScanOnOpen',
    '  openFigmaInitialSnapshotGate, settleFigmaInitialSnapshotGate, runAfterFigmaInitialSnapshot, dropFigmaInitialSnapshotGate,\n' +
    '  markFigmaTestScanInFlight(projectId, active) { if (active) scanInFlight.add(projectId); else scanInFlight.delete(projectId); },\n' +
    '  readFigmaScanStateRow, getFigmaScopeKey, advanceFigmaConnectionGeneration,\n' +
    '  recordFigmaFirstImportIntent: (typeof recordFigmaFirstImportIntent === "function" ? recordFigmaFirstImportIntent : () => null),\n' +
    // #384 fix c3: Start Watching as projects:create calls it, with the
    // creation's intent handed to its poll (route B r2, C5 rule 2).
    '  startWatching,\n' +
    '  captureProjectOperation,\n  runScanOnOpen');
}
const compiled = new Module(harnessPath, module);
compiled.filename = harnessPath;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\n(' + fasterLinkingCases.toString() + ')();\n', harnessPath);

function fasterLinkingCases() {
  const FILE_KEY = 'FASTLINK22';
  // This function is compiled into the harness, so it reads the switch itself.
  const BASE_REFERENCE = process.env.CRATE_PR5_BASE_REFERENCE === '1';

  // Runs Start Watching for a linked project whose design file is open.
  // figmaFirst holds the snapshot's lsof answer until the first Figma poll
  // has imported its assets and finished.
  // firstScan: 'ok' (two assets), 'failed' (the document read failed) or
  // 'rate-limited' (Figma answered 429).
  async function runScenario({ name, figmaFirst, seed, firstScan = 'ok' }) {
    resetTestHomeWorkspace();
    const work = path.join(TEST_HOME, 'Desktop', 'Work');
    fs.mkdirSync(work, { recursive: true });
    const created = await createProject(name);
    await callIpcRaw('projects:pause', created.id);
    const fixture = await seed({ projectId: created.id, work });
    const stored = storeInstance.data.projects.find(item => item.id === created.id);
    stored.figmaScopeMode = 'current-page';
    stored.figmaTrackedFiles = [{ key: FILE_KEY, requestedPageId: '1:1', requestedNodeId: null }];
    stored.figmaSession = null;
    roundTripFakeStore();
    // PR #385 (run 348): the link written above stands for the user's
    // committed link save, which asks for the first import; a paused project
    // keeps the request until Start Watching (Bryant's approved trigger: a
    // link save, never a background resume).  Start Watching then runs that
    // import alongside the initial snapshot, which is what this suite checks.
    // #384 fix c3 (Neon/Fable, 547-554): under route B r2 an intent reaches
    // the first poll only when it is handed to Start Watching, as
    // projects:create hands its creation intent over (main.js
    // projects:create, startWatching(id, { figmaIntent })).
    const figmaIntent = BASE_REFERENCE ? null : metadataTestHooks.recordFigmaFirstImportIntent(created.id, 'creation');

    let releaseSnapshot = null;
    const snapshotGate = figmaFirst ? new Promise(resolve => { releaseSnapshot = resolve; }) : null;
    let lsofCalls = 0;
    setChildProcessHandler(request => {
      if (isIllustratorPgrepCheck(request)) return { stdout: '' };
      if (request.kind === 'execFile' && request.command === '/bin/ps' &&
          Array.isArray(request.args) && request.args.join(' ') === 'ax -o pid= -o command=') {
        return { stdout: `222 ${fixture.processCommand}\n` };
      }
      if (request.kind === 'execFile' && request.command === '/usr/sbin/lsof') {
        lsofCalls += 1;
        const out = { stdout: `p222\n${fixture.openPaths.map((filePath, index) => `f${20 + index}\ntREG\nn${filePath}\n`).join('')}` };
        return snapshotGate && lsofCalls === 1 ? snapshotGate.then(() => out) : out;
      }
      return { stdout: '' };
    });

    const previousFigmaStub = STUBS.get('./parsers/figma');
    const { FigmaParser } = require('../parsers/figma');
    let scans = 0;
    const assets = [makeSyntheticFigmaAsset(FILE_KEY, 'fast-a'), makeSyntheticFigmaAsset(FILE_KEY, 'fast-b')];
    class FastLinkingFigmaParser extends FigmaParser {
      async getStoredToken() { return 'synthetic-figma-token'; }
      async autoTrackScan() {
        scans += 1;
        if (firstScan === 'failed') {
          const failed = makeSyntheticFigmaScan(FILE_KEY, []);
          failed.scopeEntries[0] = {
            ...failed.scopeEntries[0],
            fileFetchStatus: 'failed',
            fileFetchFailureReason: 'request-failed',
            assetFetchStatus: 'not-attempted',
            lockStatus: 'unresolved',
            lockedPageId: null,
            lockedPageName: null,
          };
          failed.errors = ['Figma file request failed.'];
          return failed;
        }
        if (firstScan === 'rate-limited') {
          return { ...makeSyntheticFigmaScan(FILE_KEY, []), rateLimited: true, retryAfterMs: 60_000 };
        }
        return makeSyntheticFigmaScan(FILE_KEY, assets);
      }
    }
    setStub('./parsers/figma', () => ({ FigmaParser: FastLinkingFigmaParser }));
    const previousFetchHandler = testFetchHandler;
    let assetDownloads = 0;
    testFetchHandler = async () => {
      assetDownloads += 1;
      return syntheticFigmaAssetResponse(true);
    };
    try {
      testRendererEvents.length = 0;
      const starting = BASE_REFERENCE
        ? callIpcRaw('projects:start-watching', created.id)
        : metadataTestHooks.startWatching(created.id, { figmaIntent });
      if (figmaFirst) {
        // Phase 2C: the first Figma poll reads the file and stages deferred rows
        // (zero CDN downloads) while the snapshot's lsof answer is held.
        await waitForCondition(() => scans === 1,
          'the first Figma poll should read while the snapshot waits', 5000);
        await new Promise(resolve => originalSetTimeout(resolve, 100));
        assert.equal(assetDownloads, 0, 'Phase 2C: first Figma inventory defers CDN downloads until Package');
        const current = storeInstance.data.projects.find(item => item.id === created.id);
        assert.equal(lsofCalls, 1, 'the snapshot must still be waiting on lsof');
        // Its import is a Figma commit, which goes through the watcher slot
        // the snapshot holds (#372), so nothing lands yet.  Baseline deferral
        // (PR-5): the Figma baseline is not completed and the existing-assets
        // reconcile has not run before the snapshot settles.
        assert.equal(current.files.filter(file => file.source === 'figma-auto').length, 0,
          'the Figma import waits for the snapshot');
        assert.equal(current.figmaAssetBaselineEstablishedAt, undefined,
          'the Figma baseline must wait for the initial snapshot');
        // D-F1: during the initial snapshot even the pending lock waits, as
        // at base (where the first Figma poll began after the snapshot).
        assert.equal(Number.isSafeInteger(current.figmaAssetBaselinePendingAt), false,
          'the Figma pending lock waits for the initial snapshot');
        assert.equal(current.assetBaseline.status, 'awaiting-first-scan',
          'the existing-assets reconcile must wait for the initial snapshot');
        releaseSnapshot();
      }
      await starting;
      if (firstScan === 'ok') {
        await waitForCondition(() => {
          const current = storeInstance.data.projects.find(item => item.id === created.id);
          // PR #385 (SFI): the Existing Assets transition is an after-commit
          // effect of the release; its durable mark clears once it ran (the
          // field does not exist at base, so the base reference is unchanged).
          return !!current && Number.isSafeInteger(current.figmaAssetBaselineEstablishedAt) &&
            current.files.filter(file => file.source === 'figma-auto').length === 2 &&
            !Number.isSafeInteger(current.figmaFirstImportEffectsPendingAt);
        }, 'the Figma baseline should complete', 5000);
      } else {
        await waitForCondition(() => testRendererEvents.some(event => (
          event.channel === 'figma:scan-complete' && event.data && event.data.projectId === created.id
        )), 'the failed first Figma poll should report', 5000);
        await new Promise(resolve => originalSetTimeout(resolve, 100));
      }
      const current = storeInstance.data.projects.find(item => item.id === created.id);
      const isSourceRow = file => ['.ai', '.psd', '.indd', '.fig'].includes(
        String(file.ext || path.extname(file.path || '')).toLowerCase()
      );
      const assetRows = current.files.filter(file => file && !isSourceRow(file));
      const summary = {
        existing: assetRows.filter(file => file.assetOrigin === 'existing').map(file => file.name).sort(),
        added: assetRows.filter(file => file.assetOrigin === 'added').map(file => file.name).sort(),
        needsReview: (current.pendingFiles || []).map(file => file.name).sort(),
        baselineStatus: current.assetBaseline && current.assetBaseline.status,
        ...(firstScan === 'ok' ? {} : {
          figmaBaselineEstablished: Number.isSafeInteger(current.figmaAssetBaselineEstablishedAt),
        }),
      };
      if (process.env.CRATE_PR5_DEBUG) console.log('PR5-SUMMARY', name, JSON.stringify(summary));
      return { scans, summary };
    } finally {
      testFetchHandler = previousFetchHandler;
      if (previousFigmaStub) STUBS.set('./parsers/figma', previousFigmaStub);
      else STUBS.delete('./parsers/figma');
      setChildProcessHandler(null);
    }
  }

  // Scenario A (new-project lsof guard): no accepted files yet; the open
  // design file the designer chose is waiting in Needs Review, and the app
  // also holds an old image handle in the same folder.  The guard keeps that
  // handle out (it is captured when the project already has files).
  async function seedNewProject({ projectId, work }) {
    const aiPath = path.join(work, 'Open Design.ai');
    const handlePath = path.join(work, 'Open Handle.png');
    fs.writeFileSync(aiPath, '%PDF-1.7\nsynthetic design\n%%EOF\n');
    fs.writeFileSync(handlePath, 'synthetic image handle');
    const stored = storeInstance.data.projects.find(item => item.id === projectId);
    stored.files = [];
    stored.pendingFiles = [{
      path: aiPath, name: 'Open Design.ai', ext: '.ai', addedAt: Date.now(), source: 'manual-browse',
    }];
    roundTripFakeStore();
    return {
      processCommand: '/Applications/Figma.app/Contents/MacOS/Figma',
      openPaths: [aiPath, handlePath],
    };
  }

  // Scenario B (baseline deferral): an accepted Illustrator file is open and
  // its first scan finds a linked image.
  const LINKED_PATH = '/Users/CrateQA/fast-linking-linked-asset.png';
  async function seedOpenSource({ projectId, work }) {
    const sourcePath = path.join(work, 'Linked Source.ai');
    fs.writeFileSync(sourcePath, `%PDF-1.7\n${LINKED_PATH}\n%%EOF\n`);
    await setProjectFiles(projectId, {
      files: [{ path: sourcePath, name: 'Linked Source.ai', ext: '.ai', addedAt: Date.now(), source: 'manual-browse' }],
      preserveAwaitingAssetBaseline: true,
    });
    return {
      processCommand: '/Applications/Adobe Illustrator 2026/Adobe Illustrator.app/Contents/MacOS/Adobe Illustrator',
      openPaths: [sourcePath],
    };
  }

  async function withLinkedAssetPresent(work) {
    const realAccess = fs.promises.access;
    fs.promises.access = async (...args) => {
      if (path.resolve(String(args[0])) === path.resolve(LINKED_PATH)) return;
      return realAccess.apply(fs.promises, args);
    };
    try {
      return await work();
    } finally {
      fs.promises.access = realAccess;
    }
  }

  // Clean Phase 2C deferred Figma layer names (extension-less until Package hydration).
  const FIGMA_ROWS = ['Asset fast-a', 'Asset fast-b'];
  const EXPECTED = Object.freeze({
    newProject: {
      existing: FIGMA_ROWS,
      added: [],
      needsReview: ['Open Design.ai'],
      baselineStatus: 'decision-required',
    },
    openSource: {
      existing: [...FIGMA_ROWS, 'fast-linking-linked-asset.png'],
      added: [],
      needsReview: [],
      baselineStatus: 'decision-required',
    },
    // Recorded at base 11550bd (CRATE_PR5_BASE_REFERENCE=1) for both the
    // failed and the rate-limited first poll.
    failedFirstPoll: {
      existing: ['fast-linking-linked-asset.png'],
      added: [],
      needsReview: [],
      baselineStatus: 'decision-required',
      figmaBaselineEstablished: false,
    },
  });

  // The baseline deferral gate itself.  Since #372 the Figma import commit
  // also waits for the snapshot's slot, so the end-to-end cases above cannot
  // reach a commit before the snapshot settles; these cases pin the gate.
  if (!BASE_REFERENCE) baselineTest('PR-5 gate: a completion waits for the snapshot of its own activation only, and obeys the package gate', () => {
    const hooks = metadataTestHooks;
    const projectId = 'pr5-gate-project';
    const ran = [];
    // No gate: runs at once.
    assert.equal(hooks.runAfterFigmaInitialSnapshot(projectId, 1, () => ran.push('no-gate')), 'ran');
    // Open gate for activation 1: deferred; another activation runs at once.
    hooks.openFigmaInitialSnapshotGate(projectId, 1);
    assert.equal(hooks.runAfterFigmaInitialSnapshot(projectId, 1, () => ran.push('deferred-a')), 'deferred');
    assert.equal(hooks.runAfterFigmaInitialSnapshot(projectId, 2, () => ran.push('other-activation')), 'ran');
    assert.deepEqual(ran, ['no-gate', 'other-activation']);
    // Settling with another activation does nothing; its own runs the queue.
    hooks.settleFigmaInitialSnapshotGate(projectId, 2);
    assert.deepEqual(ran, ['no-gate', 'other-activation']);
    hooks.settleFigmaInitialSnapshotGate(projectId, 1);
    assert.deepEqual(ran, ['no-gate', 'other-activation', 'deferred-a']);
    // A deferred completion that settles while a package scan is active is
    // dropped (a Figma write never lands during packaging).
    hooks.openFigmaInitialSnapshotGate(projectId, 3);
    hooks.runAfterFigmaInitialSnapshot(projectId, 3, () => ran.push('during-package'));
    hooks.markFigmaTestScanInFlight(projectId, true);
    try {
      hooks.settleFigmaInitialSnapshotGate(projectId, 3);
    } finally {
      hooks.markFigmaTestScanInFlight(projectId, false);
    }
    assert.equal(ran.includes('during-package'), false);
    // Ending the session drops what is queued.
    hooks.openFigmaInitialSnapshotGate(projectId, 4);
    hooks.runAfterFigmaInitialSnapshot(projectId, 4, () => ran.push('dropped'));
    hooks.dropFigmaInitialSnapshotGate(projectId);
    hooks.settleFigmaInitialSnapshotGate(projectId, 4);
    assert.equal(ran.includes('dropped'), false);
  });

  // Fable F3: the scan-state row a link check writes (create and
  // set-figma-link): it exists, both completion flags are false, and it is
  // fenced by the Figma connection the check ran under.
  async function withLinkCheckParser(validate, work) {
    const previousFigmaStub = STUBS.get('./parsers/figma');
    const { FigmaParser } = require('../parsers/figma');
    class LinkCheckParser extends FigmaParser {
      // No token: the first scan stops at once and writes no scan state, so
      // the row seen is the link check's own.
      async getStoredToken() { return null; }
      async validateTrackedFileScope(fileKey, scopeEntry) { return validate(fileKey, scopeEntry); }
    }
    setStub('./parsers/figma', () => ({ FigmaParser: LinkCheckParser }));
    try {
      return await work();
    } finally {
      if (previousFigmaStub) STUBS.set('./parsers/figma', previousFigmaStub);
      else STUBS.delete('./parsers/figma');
    }
  }
  const checkResult = (pageId, version) => ({
    valid: true,
    scope: { scopeMode: 'current-page', lockStatus: 'locked', lockedPageId: pageId, lockedPageName: 'Checked Page', statusReason: null },
    changeToken: { source: 'depth1', version, touchedAt: '2026-12-01T10:00:00Z' },
  });
  const rowFor = (projectId, key, pageId) => metadataTestHooks.readFigmaScanStateRow(
    projectId, key, metadataTestHooks.getFigmaScopeKey({ scopeMode: 'current-page', requestedPageId: pageId, requestedNodeId: null })
  );

  if (!BASE_REFERENCE) baselineTest('PR-5 F3: create and set-figma-link store the checked page and version with both flags false', { timeout: 20000 }, async () => {
    await withLinkCheckParser(() => checkResult('1:1', '41'), async () => {
      const created = await callIpc('projects:create', 'PR5 row create', 'branding', 'current-page',
        'https://www.figma.com/file/ROWKEY1/Row?page-id=1%3A1');
      assert.ok(created && created.id, JSON.stringify(created));
      const row = rowFor(created.id, 'ROWKEY1', '1:1');
      assert.ok(row, 'create stores the row');
      assert.equal(row.documentComplete, false);
      assert.equal(row.assetsComplete, false);
      assert.deepEqual(row.changeToken, { source: 'depth1', version: '41', touchedAt: '2026-12-01T10:00:00Z' });
      assert.equal(row.lockStatus, 'locked');
      assert.equal(row.lockedPageId, '1:1');
      assert.equal(row.lockedPageName, 'Checked Page');
      assert.equal(row.resolvedKey, 'ROWKEY1');
      assert.equal(row.lastReadEndedAt, null);
    });
    await withLinkCheckParser(() => checkResult('2:2', '42'), async () => {
      const project = storeInstance.data.projects.find(item => item.name === 'PR5 row create');
      const relinked = await callIpc('projects:set-figma-link', project.id, {
        action: 'replace', url: 'https://www.figma.com/file/ROWKEY2/Row?page-id=2%3A2', scopeMode: 'current-page',
      });
      assert.equal(relinked.success, true, JSON.stringify(relinked));
      assert.equal(rowFor(project.id, 'ROWKEY1', '1:1'), null, 'the old link\'s row is purged');
      const row = rowFor(project.id, 'ROWKEY2', '2:2');
      assert.ok(row, 'set-figma-link stores the new link\'s row');
      assert.equal(row.documentComplete, false);
      assert.equal(row.assetsComplete, false);
      assert.equal(row.changeToken.version, '42');
      assert.equal(row.lockedPageId, '2:2');
    });
  });

  if (!BASE_REFERENCE) baselineTest('PR-5 F3: a link check that ends under a newer Figma connection stores no row', { timeout: 20000 }, async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let started = false;
    await withLinkCheckParser(async () => {
      started = true;
      await gate;
      return checkResult('1:1', '43');
    }, async () => {
      const creating = callIpc('projects:create', 'PR5 row stale', 'branding', 'current-page',
        'https://www.figma.com/file/ROWKEY3/Row?page-id=1%3A1');
      await waitForCondition(() => started, 'the link check starts');
      // Disconnect, connect, sign-out or an account switch while it runs.
      metadataTestHooks.advanceFigmaConnectionGeneration();
      release();
      const created = await creating;
      assert.ok(created && created.id, JSON.stringify(created));
      assert.equal(rowFor(created.id, 'ROWKEY3', '1:1'), null, 'a stale check stores nothing');
    });
  });

  const orders = BASE_REFERENCE ? [false] : [false, true];
  for (const figmaFirst of orders) {
    const label = figmaFirst ? 'a Figma poll that finishes first' : 'natural order';
    baselineTest(`PR-5 acceptance A (new-project lsof guard), ${label}: today's Existing, Added and Needs Review`, { timeout: 20000 }, async () => {
      const result = await runScenario({ name: `Fast linking A ${figmaFirst}`, figmaFirst, seed: seedNewProject });
      assert.equal(result.scans, 1);
      assert.deepEqual(result.summary, EXPECTED.newProject);
    });
    baselineTest(`PR-5 acceptance B (baseline deferral), ${label}: today's Existing, Added and Needs Review`, { timeout: 20000 }, async () => {
      const result = await withLinkedAssetPresent(() => runScenario({ name: `Fast linking B ${figmaFirst}`, figmaFirst, seed: seedOpenSource }));
      assert.equal(result.scans, 1);
      assert.deepEqual(result.summary, EXPECTED.openSource);
    });
    // Bryant D-F1: a first Figma poll that fails or is rate-limited leaves
    // the project's baseline where base leaves it.
    for (const firstScan of ['failed', 'rate-limited']) {
      baselineTest(`PR-5 D-F1: a ${firstScan} first Figma poll, ${label}, reaches base's baseline state`, { timeout: 20000 }, async () => {
        const result = await withLinkedAssetPresent(() => runScenario({
          name: `Fast linking D-F1 ${firstScan} ${figmaFirst}`, figmaFirst, seed: seedOpenSource, firstScan,
        }));
        assert.equal(result.scans, 1);
        assert.deepEqual(result.summary, EXPECTED.failedFirstPoll);
      });
    }
  }
}
