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
// Test-only hooks into the gate (the harness already exposes main's
// internals this way; nothing is added to production code).
replaceExactlyOnce('  captureProjectOperation,\n  runScanOnOpen',
  '  openFigmaInitialSnapshotGate, settleFigmaInitialSnapshotGate, runAfterFigmaInitialSnapshot, dropFigmaInitialSnapshotGate,\n' +
  '  markFigmaTestScanInFlight(projectId, active) { if (active) scanInFlight.add(projectId); else scanInFlight.delete(projectId); },\n' +
  '  captureProjectOperation,\n  runScanOnOpen');
const compiled = new Module(harnessPath, module);
compiled.filename = harnessPath;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\n(' + fasterLinkingCases.toString() + ')();\n', harnessPath);

function fasterLinkingCases() {
  const FILE_KEY = 'FASTLINK22';

  // Runs Start Watching for a linked project whose design file is open.
  // figmaFirst holds the snapshot's lsof answer until the first Figma poll
  // has imported its assets and finished.
  async function runScenario({ name, figmaFirst, seed }) {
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
      const starting = callIpcRaw('projects:start-watching', created.id);
      if (figmaFirst) {
        // The first Figma poll reads the file and downloads both assets while
        // the snapshot's lsof answer is held.
        await waitForCondition(() => assetDownloads === 2,
          'the first Figma poll should read and download while the snapshot waits', 5000);
        await new Promise(resolve => originalSetTimeout(resolve, 100));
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
        assert.equal(Number.isSafeInteger(current.figmaAssetBaselinePendingAt), true);
        assert.equal(current.assetBaseline.status, 'awaiting-first-scan',
          'the existing-assets reconcile must wait for the initial snapshot');
        releaseSnapshot();
      }
      await starting;
      await waitForCondition(() => {
        const current = storeInstance.data.projects.find(item => item.id === created.id);
        return !!current && Number.isSafeInteger(current.figmaAssetBaselineEstablishedAt) &&
          current.files.filter(file => file.source === 'figma-auto').length === 2;
      }, 'the Figma baseline should complete', 5000);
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

  // Today's counts (snapshot first), recorded at base 11550bd.
  const FIGMA_ROWS = ['Synthetic_Design_Asset_fast-a.png', 'Synthetic_Design_Asset_fast-b.png'];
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
  });

  // The baseline deferral gate itself.  Since #372 the Figma import commit
  // also waits for the snapshot's slot, so the end-to-end cases above cannot
  // reach a commit before the snapshot settles; these cases pin the gate.
  baselineTest('PR-5 gate: a completion waits for the snapshot of its own activation only, and obeys the package gate', () => {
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

  const orders = process.env.CRATE_PR5_BASE_REFERENCE === '1' ? [false] : [false, true];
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
  }
}
