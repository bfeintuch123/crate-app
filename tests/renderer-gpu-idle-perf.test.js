'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const stylesCss = fs.readFileSync(path.join(ROOT, 'renderer', 'styles.css'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'index.html'), 'utf8');

// Load the modeled renderer harness from renderer-figma-scope.test.js without
// registering its tests (same pattern as ipc-delta-renderer-wiring-pr10a2.test.js).
const rendererTestPath = path.join(__dirname, 'renderer-figma-scope.test.js');
const rendererTestSource = fs.readFileSync(rendererTestPath, 'utf8');
const fixtureEnd = rendererTestSource.indexOf('\ntest(');
assert.ok(fixtureEnd > 0, 'renderer fixture header found');
const fixture = { require: Module.createRequire(rendererTestPath), __dirname, console, setTimeout, clearTimeout };
vm.runInNewContext(rendererTestSource.slice(0, fixtureEnd), fixture);

const settle = () => new Promise(resolve => setImmediate(resolve));

function createVisibilityRendererFixture(reads = {}) {
  const handlers = {};
  const docListeners = new Map();
  const winListeners = new Map();
  const rootClasses = new Set();
  const noop = () => {};
  const { document } = fixture.createInteractiveRendererDom();

  document.hidden = false;
  document.visibilityState = 'visible';
  document.hasFocus = () => true;
  document.documentElement = {
    classList: {
      toggle(name, force) {
        const shouldHave = force === undefined ? !rootClasses.has(name) : Boolean(force);
        if (shouldHave) rootClasses.add(name);
        else rootClasses.delete(name);
        return shouldHave;
      },
      contains: name => rootClasses.has(name),
    },
  };
  document.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  };

  const progressLine = {
    textContent: '',
    getAttribute: name => (name === 'data-project-id' ? 'a' : null),
  };
  const origQuerySelectorAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = (selector) => {
    if (selector === '.figma-scan-progress') return [progressLine];
    return origQuerySelectorAll(selector);
  };

  const renderer = fixture.loadRendererHelpers(document, {
    crate: {
      ...reads,
      onFilesUpdated: fn => { handlers.files = fn; },
      onPendingFilesUpdated: fn => { handlers.pending = fn; },
      onProjectUpdated: fn => { handlers.projectUpdated = fn; },
      onPackageTrigger: noop,
      onFigmaAuthError: noop,
      onFigmaScanStarted: noop,
      onFigmaScanComplete: noop,
      onFigmaScanProgress: fn => { handlers.figmaProgress = fn; },
      onFigmaScanError: noop,
    },
  });

  renderer.window.addEventListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  };

  vm.runInContext(`
    state.projects = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
    state.selectedProjectId = 'a';
    accountStatus = { canUseWorkspace: true, revision: 1, identity: { id: 'acct-1' } };
    isTabActive = tab => tab === 'current-project';
    renderFiles = () => refreshes.push(state.selectedProjectId);
    renderProjects = () => projectListRenders.push(state.projects.length);
    setupMainProcessListeners();
  `, renderer);
  renderer.refreshes = [];
  renderer.projectListRenders = [];

  const setHidden = (hidden) => {
    document.hidden = hidden;
    document.visibilityState = hidden ? 'hidden' : 'visible';
    for (const fn of docListeners.get('visibilitychange') || []) fn();
  };
  const emitWindow = (type) => {
    for (const fn of winListeners.get(type) || []) fn();
  };

  return {
    renderer,
    document,
    rootClasses,
    progressLine,
    setHidden,
    emitWindow,
    ...handlers,
  };
}

test('styles.css and index.html remove layered backdrop-filter blur and idle watching pulse animations', () => {
  const strippedCss = stylesCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const strippedHtmlCss = (indexHtml.match(/<style\b[^>]*>([\s\S]*?)<\/style>/gi) || [])
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');

  assert.doesNotMatch(strippedCss, /backdrop-filter\s*:\s*blur\(/i, 'styles.css must not use backdrop-filter blur');
  assert.doesNotMatch(strippedHtmlCss, /backdrop-filter\s*:\s*blur\(/i, 'index.html inline styles must not use backdrop-filter blur');

  assert.doesNotMatch(strippedCss, /@keyframes\s+pulse\b/i, 'idle watching pulse keyframes must be removed');
  assert.doesNotMatch(strippedCss, /animation\s*:\s*pulse\b/i, 'idle watching dot must not animate continuously');

  assert.match(strippedCss, /\.project-dot\.watching\s*\{[^}]*background:\s*var\(--green\);[^}]*box-shadow:/s);
  assert.match(strippedCss, /\.app-dot\s*\{[^}]*background:\s*var\(--green\);[^}]*box-shadow:/s);
  assert.match(strippedCss, /\.app-dot\.paused,\s*\.app-dot\.packaged\s*\{[^}]*box-shadow:\s*none;/s);

  assert.match(
    strippedCss,
    /html\.crate-window-hidden\s+\*[\s\S]*?html\.crate-window-inactive\s+\*[\s\S]*?animation-play-state:\s*paused\s*!important;/s,
    'hidden and inactive windows must pause transient animations'
  );
  // Transient Figma check spinner contract remains intact for active foreground checks.
  assert.match(stylesCss, /\.app-btn\.is-figma-checking::before,[\s\S]*?animation: figma-check-spin/);
});

test('index.html inline script CSP sha256 hash matches the actual inline script body', () => {
  const cspMatch = indexHtml.match(/script-src[^"]*'sha256-([^']+)'/);
  assert.ok(cspMatch, 'CSP script-src sha256 hash present');
  const scriptMatches = [...indexHtml.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptMatches.length, 1, 'expected exactly one inline script block');
  const actualHash = crypto.createHash('sha256').update(scriptMatches[0][1], 'utf8').digest('base64');
  assert.equal(actualHash, cspMatch[1], 'inline script sha256 must match CSP header');
});

test('window visibility and focus events toggle pause classes and coalesce hidden file refreshes into one read', async () => {
  const targetedReads = [];
  let summaryReads = 0;
  const fx = createVisibilityRendererFixture({
    getProject: async id => {
      targetedReads.push(id);
      return { id, name: `updated-${targetedReads.length}` };
    },
    getProjectsSummary: async () => {
      summaryReads += 1;
      return [{ id: 'a', name: 'summary-a' }, { id: 'b', name: 'summary-b' }];
    },
  });

  assert.equal(fx.rootClasses.has('crate-window-hidden'), false);
  assert.equal(fx.rootClasses.has('crate-window-inactive'), false);

  fx.emitWindow('blur');
  assert.equal(fx.rootClasses.has('crate-window-inactive'), true);
  fx.emitWindow('focus');
  assert.equal(fx.rootClasses.has('crate-window-inactive'), false);

  // Establish revision 1 while visible.
  fx.files({ projectId: 'a', revision: 1 });
  await settle();
  assert.deepEqual(targetedReads, ['a']);
  assert.equal(fx.renderer.refreshes.length, 1);

  // Hide the window: duplicate revision 1 should not even queue a deferred read.
  fx.setHidden(true);
  assert.equal(fx.rootClasses.has('crate-window-hidden'), true);
  fx.files({ projectId: 'a', revision: 1 });
  fx.pending({ projectId: 'a', revision: 1 });
  await settle();
  fx.setHidden(false);
  await settle();
  assert.deepEqual(targetedReads, ['a'], 'stale duplicate while hidden must trigger zero reads on reveal');
  assert.equal(fx.renderer.refreshes.length, 1);

  // Hide again and flood 20 newer revisions for project a: zero reads while hidden,
  // exactly one targeted read + render on reveal.
  fx.setHidden(true);
  for (let rev = 2; rev <= 21; rev += 1) {
    fx.files({ projectId: 'a', revision: rev });
    fx.pending({ projectId: 'a', revision: rev });
  }
  await settle();
  assert.deepEqual(targetedReads, ['a'], 'no IPC project reads while window is hidden');
  assert.equal(summaryReads, 0);
  assert.equal(fx.renderer.refreshes.length, 1);

  fx.setHidden(false);
  await settle();
  assert.equal(fx.rootClasses.has('crate-window-hidden'), false);
  assert.deepEqual(targetedReads, ['a', 'a'], 'exactly one targeted refresh flushes on reveal');
  assert.equal(summaryReads, 0);
  assert.equal(fx.renderer.refreshes.length, 2);

  // Duplicate of already-flushed revision 21 after reveal stays deduplicated.
  fx.pending({ projectId: 'a', revision: 21 });
  await settle();
  assert.deepEqual(targetedReads, ['a', 'a']);
});

test('multi-project and projectUpdated events while hidden coalesce into one summary read on reveal', async () => {
  const targetedReads = [];
  let summaryReads = 0;
  const fx = createVisibilityRendererFixture({
    getProject: async id => {
      targetedReads.push(id);
      return { id, name: id };
    },
    getProjectsSummary: async () => {
      summaryReads += 1;
      return [{ id: 'a', name: 'A-fresh' }, { id: 'b', name: 'B-fresh' }];
    },
  });

  fx.setHidden(true);
  fx.files({ projectId: 'a', revision: 1 });
  fx.files({ projectId: 'b', revision: 1 });
  fx.projectUpdated({ projectId: 'a' });
  await settle();
  assert.equal(targetedReads.length, 0);
  assert.equal(summaryReads, 0);
  assert.equal(fx.renderer.refreshes.length, 0);

  fx.setHidden(false);
  await settle();
  assert.equal(targetedReads.length, 0);
  assert.equal(summaryReads, 1, 'multiple/non-file hidden updates coalesce into one summary read');
  assert.deepEqual(fx.renderer.refreshes, ['a']);
});

test('account logout or switch while hidden clears deferred refreshes and Figma progress DOM updates', async () => {
  let reads = 0;
  const fx = createVisibilityRendererFixture({
    getProject: async id => { reads += 1; return { id, name: id }; },
    getProjectsSummary: async () => { reads += 1; return []; },
  });

  fx.setHidden(true);
  fx.files({ projectId: 'a', revision: 3 });
  fx.figmaProgress({ projectId: 'a', phase: 'reading', current: 2, total: 10 });
  await settle();
  assert.equal(reads, 0);
  assert.equal(fx.progressLine.textContent, '', 'hidden Figma progress must not mutate DOM');

  // Account signs out while hidden -> must discard all deferred refreshes and progress.
  fx.renderer.acceptAccountSnapshot({ revision: 2, canUseWorkspace: false, identity: null });
  fx.setHidden(false);
  await settle();
  assert.equal(reads, 0, 'signed-out reveal must not flush previous account refresh');
  assert.equal(fx.progressLine.textContent, '');

  // Sign back in and verify Figma progress flushes once on reveal for the active account.
  fx.renderer.acceptAccountSnapshot({ revision: 3, canUseWorkspace: true, identity: { id: 'acct-2' } });
  fx.setHidden(true);
  fx.figmaProgress({ projectId: 'a', phase: 'reading', current: 5, total: 10 });
  assert.equal(fx.progressLine.textContent, '', 'still deferred while hidden');
  fx.setHidden(false);
  assert.notEqual(fx.progressLine.textContent, '', 'latest Figma progress flushes once on reveal');
});

test('observeAssetWindow skips requestAnimationFrame while hidden and paints once on reveal', () => {
  const fx = createVisibilityRendererFixture({});
  let rafCallbacks = [];
  let paints = 0;
  let resizeCallback = null;

  fx.renderer.window.requestAnimationFrame = fn => {
    rafCallbacks.push(fn);
    return rafCallbacks.length;
  };
  fx.renderer.window.cancelAnimationFrame = () => {};
  fx.renderer.window.ResizeObserver = class {
    constructor(cb) { resizeCallback = cb; }
    observe() {}
    disconnect() {}
  };

  const list = { isConnected: true };
  const scroller = { addEventListener() {}, removeEventListener() {} };
  const owner = fx.renderer.observeAssetWindow(list, scroller, () => { paints += 1; });

  // Hidden resize must not schedule rAF or paint.
  fx.setHidden(true);
  resizeCallback();
  resizeCallback();
  assert.equal(rafCallbacks.length, 0, 'no rAF scheduled while hidden');
  assert.equal(paints, 0);

  // Revealing schedules exactly one paint frame.
  fx.setHidden(false);
  assert.equal(rafCallbacks.length, 1, 'one rAF scheduled on reveal');
  rafCallbacks.shift()();
  assert.equal(paints, 1);

  owner.dispose();
});

test('B2: hidden updates to unrelated projects preserve selected project Review Assets controls and in-flight workspace reads', async () => {
  const { document, elements } = fixture.createInteractiveRendererDom();
  const docListeners = new Map();
  const winListeners = new Map();
  const handlers = {};
  const noop = () => {};

  document.hidden = false;
  document.visibilityState = 'visible';
  document.hasFocus = () => true;
  document.documentElement = {
    classList: {
      toggle() { return false; },
      contains() { return false; },
    },
  };
  document.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  };

  const makeProjectA = (status = 'watching') => ({
    id: 'a',
    name: 'Project A',
    status,
    files: [
      {
        name: 'hero.png',
        path: '/Users/test/Desktop/hero.png',
        ext: '.png',
        assetOrigin: 'existing',
        projectRole: 'asset',
      },
    ],
    pendingFiles: [],
    excludedAssetKeys: [],
    figmaTrackedFiles: [],
  });
  const makeWorkspaceA = () => ({
    projectId: 'a',
    files: [
      {
        name: 'hero.png',
        path: '/Users/test/Desktop/hero.png',
        ext: '.png',
        assetOrigin: 'existing',
        projectRole: 'asset',
        protectedSource: false,
        included: true,
        excluded: false,
        visualIdentity: 'vis-hero',
        visualRevision: 'rev-1',
      },
    ],
    pendingFiles: [],
    semanticCounts: { included: 1, excluded: 0, pending: 0 },
  });

  let summaryCalls = 0;
  let workspaceCalls = 0;
  let nextSummary = null;
  let pendingWorkspaceResolve = null;
  const existingDecisionCalls = [];

  const renderer = fixture.loadRendererHelpers(document, {
    crate: {
      getProject: async id => ({ id, name: `Project ${id.toUpperCase()}`, status: 'paused', files: [], pendingFiles: [] }),
      getProjectsSummary: async () => {
        summaryCalls += 1;
        return nextSummary();
      },
      getAssetWorkspace: async id => {
        assert.equal(id, 'a');
        workspaceCalls += 1;
        if (pendingWorkspaceResolve) {
          return new Promise(resolve => { pendingWorkspaceResolve = resolve; });
        }
        return makeWorkspaceA();
      },
      setExistingAssetsDecision: async (projectId, decision) => {
        existingDecisionCalls.push({ projectId, decision });
        return { success: true };
      },
      onFilesUpdated: fn => { handlers.files = fn; },
      onPendingFilesUpdated: fn => { handlers.pending = fn; },
      onProjectUpdated: fn => { handlers.projectUpdated = fn; },
      onPackageTrigger: noop,
      onFigmaAuthError: noop,
      onFigmaScanStarted: noop,
      onFigmaScanComplete: noop,
      onFigmaScanProgress: noop,
      onFigmaScanError: noop,
    },
  });
  renderer.window.addEventListener = (type, fn) => {
    if (!winListeners.has(type)) winListeners.set(type, []);
    winListeners.get(type).push(fn);
  };

  const setHidden = (hidden) => {
    document.hidden = hidden;
    document.visibilityState = hidden ? 'hidden' : 'visible';
    for (const fn of docListeners.get('visibilitychange') || []) fn();
  };

  const initialA = makeProjectA('watching');
  const state = vm.runInContext(`
    accountStatus = { canUseWorkspace: true, revision: 1, identity: { id: 'acct-1' } };
    isTabActive = tab => tab === 'current-project';
    setupMainProcessListeners();
    state;
  `, renderer);
  state.projects = [
    initialA,
    { id: 'b', name: 'Project B', status: 'paused', files: [], pendingFiles: [] },
    { id: 'c', name: 'Project C', status: 'paused', files: [], pendingFiles: [] },
  ];
  state.selectedProjectId = 'a';

  // 1. Load authoritative workspace for A and open the actual Review Assets workspace -> Exclude All is enabled.
  await renderer.renderFiles();
  renderer.openAssetReviewWorkspace();
  assert.equal(workspaceCalls, 1);
  assert.equal(elements['asset-review-workspace'].classList.contains('hidden'), false, 'Review Assets workspace is open');
  assert.equal(elements['btn-skip-all-existing'].disabled, false, 'Exclude All starts enabled for A');
  assert.ok(renderer.getCurrentAssetReviewBatchWorkspace(initialA), 'authoritative receipt exists for A');

  // 2. Hide window and send file updates for unrelated projects B and C.
  // Reveal triggers one summary read returning cloned objects for A, B, and C.
  nextSummary = () => [
    makeProjectA('watching'),
    { id: 'b', name: 'Project B', status: 'paused', files: [{ name: 'b.png', path: '/Users/test/Desktop/b.png' }], pendingFiles: [] },
    { id: 'c', name: 'Project C', status: 'paused', files: [{ name: 'c.png', path: '/Users/test/Desktop/c.png' }], pendingFiles: [] },
  ];
  setHidden(true);
  handlers.files({ projectId: 'b', revision: 1 });
  handlers.files({ projectId: 'c', revision: 1 });
  await settle();
  assert.equal(summaryCalls, 0);

  setHidden(false);
  await settle();
  assert.equal(summaryCalls, 1, 'unrelated hidden updates coalesce into one summary read');
  assert.equal(workspaceCalls, 1, 'unchanged selected project A does not rerender');
  assert.equal(state.projects[0], initialA, 'unchanged A preserves project object identity');
  assert.equal(state.projects[1].files.length, 1, 'updated project B receives new summary');
  assert.equal(state.projects[2].files.length, 1, 'updated project C receives new summary');
  assert.equal(elements['asset-review-workspace'].classList.contains('hidden'), false, 'Review Assets stays open');
  assert.ok(renderer.getCurrentAssetReviewBatchWorkspace(state.projects[0]), 'receipt remains valid for A');
  assert.equal(elements['btn-skip-all-existing'].disabled, false, 'Exclude All stays enabled after unrelated reveal');

  // Verify the real Review Assets batch action executes with the preserved receipt.
  const skipped = await renderer.submitExistingAssetsBatchDecision('skip');
  assert.equal(skipped, true, 'real Exclude All submission succeeds after unrelated reveal');
  assert.deepEqual(existingDecisionCalls, [{ projectId: 'a', decision: 'skip' }]);
  // Reload authoritative A reference for the subsequent in-flight & mutation checks.
  const postSkipA = state.projects[0];
  assert.equal(elements['btn-skip-all-existing'].disabled, false, 'Exclude All remains enabled after refresh');

  // 3. Outstanding in-flight workspace read for A must not be invalidated by unrelated hidden B/C reveal.
  let resolveInFlightWorkspace = null;
  pendingWorkspaceResolve = true;
  const inFlightRender = renderer.renderFiles();
  await settle();
  assert.equal(workspaceCalls, 3);
  resolveInFlightWorkspace = pendingWorkspaceResolve;
  pendingWorkspaceResolve = null;
  assert.equal(typeof resolveInFlightWorkspace, 'function');

  nextSummary = () => [
    makeProjectA('watching'),
    { id: 'b', name: 'Project B', status: 'paused', files: [{ name: 'b.png', path: '/Users/test/Desktop/b.png' }, { name: 'b2.png', path: '/Users/test/Desktop/b2.png' }], pendingFiles: [] },
    { id: 'c', name: 'Project C', status: 'paused', files: [{ name: 'c.png', path: '/Users/test/Desktop/c.png' }, { name: 'c2.png', path: '/Users/test/Desktop/c2.png' }], pendingFiles: [] },
  ];
  setHidden(true);
  handlers.files({ projectId: 'b', revision: 2 });
  handlers.files({ projectId: 'c', revision: 2 });
  setHidden(false);
  await settle();
  assert.equal(summaryCalls, 3);
  assert.equal(state.projects[0], postSkipA, 'in-flight A identity stays intact across unrelated summary');

  resolveInFlightWorkspace(makeWorkspaceA());
  await inFlightRender;
  assert.equal(workspaceCalls, 3, 'in-flight A render finishes without being aborted or restarted');
  assert.ok(renderer.getCurrentAssetReviewBatchWorkspace(state.projects[0]), 'in-flight A render commits authoritative receipt');
  assert.equal(elements['btn-skip-all-existing'].disabled, false, 'Exclude All enables once in-flight A render settles');

  // 4. If A genuinely changed on the backend (e.g. auto-paused), replace A and refresh its workspace.
  nextSummary = () => [
    makeProjectA('paused'),
    { id: 'b', name: 'Project B', status: 'watching', files: [], pendingFiles: [] },
    { id: 'c', name: 'Project C', status: 'paused', files: [], pendingFiles: [] },
  ];
  setHidden(true);
  handlers.files({ projectId: 'b', revision: 3 });
  handlers.files({ projectId: 'c', revision: 3 });
  setHidden(false);
  await settle();
  assert.equal(summaryCalls, 4);
  assert.notEqual(state.projects[0], postSkipA, 'changed project A is replaced');
  assert.equal(state.projects[0].status, 'paused');
  assert.equal(workspaceCalls, 4, 'changed selected project A rerenders with fresh workspace');
  assert.equal(elements['btn-skip-all-existing'].disabled, false, 'Exclude All re-enables on refreshed A workspace');
});

test('B1: same-identity account revision transition does not suppress restarted or monotonic file revisions', async () => {
  const targetedReads = [];
  let summaryReads = 0;
  const fx = createVisibilityRendererFixture({
    getProject: async id => {
      targetedReads.push(id);
      return { id, name: `read-${targetedReads.length}` };
    },
    getProjectsSummary: async () => {
      summaryReads += 1;
      return [{ id: 'a', name: 'summary-a' }, { id: 'b', name: 'summary-b' }];
    },
  });

  // 1. Restarted file revision sequence after reveal:
  //    hidden rev 30 under account rev 1 -> same-identity account rev 2 -> reveal -> rev 1 accepted.
  fx.setHidden(true);
  fx.files({ projectId: 'a', revision: 30 });
  fx.renderer.acceptAccountSnapshot({ revision: 2, canUseWorkspace: true, identity: { id: 'acct-1' } });
  await settle();
  assert.equal(targetedReads.length, 0, 'no reads while hidden');

  fx.setHidden(false);
  await settle();
  assert.deepEqual(targetedReads, ['a'], 'reveal still flushes pending project refresh once');
  assert.equal(summaryReads, 0);
  const afterFirstReveal = vm.runInContext("fileRefreshRevisions.get('a')", fx.renderer);
  assert.equal(afterFirstReveal, undefined, 'obsolete account-rev-1 max must not be stamped under account rev 2');

  fx.files({ projectId: 'a', revision: 1 });
  await settle();
  assert.deepEqual(targetedReads, ['a', 'a'], 'restarted revision 1 under account rev 2 is accepted');
  fx.pending({ projectId: 'a', revision: 1 });
  await settle();
  assert.deepEqual(targetedReads, ['a', 'a'], 'duplicate revision 1 under account rev 2 is deduplicated');
  fx.files({ projectId: 'a', revision: 2 });
  await settle();
  assert.deepEqual(targetedReads, ['a', 'a', 'a'], 'revision 2 under account rev 2 is accepted');

  // 2. Restarted file revision sequence arriving before reveal:
  //    hidden rev 30 under account rev 2 -> account rev 3 -> hidden rev 1 -> reveal -> rev 1 deduped, rev 2 accepted.
  fx.setHidden(true);
  fx.files({ projectId: 'a', revision: 30 });
  fx.renderer.acceptAccountSnapshot({ revision: 3, canUseWorkspace: true, identity: { id: 'acct-1' } });
  fx.files({ projectId: 'a', revision: 1 });
  await settle();
  assert.equal(targetedReads.length, 3, 'still zero reads while hidden');

  fx.setHidden(false);
  await settle();
  assert.equal(targetedReads.length, 4, 'coalesced into one reveal read');
  const afterSecondReveal = vm.runInContext("fileRefreshRevisions.get('a')", fx.renderer);
  assert.deepEqual(
    { accountRevision: afterSecondReveal?.accountRevision, revision: afterSecondReveal?.revision },
    { accountRevision: 3, revision: 1 },
    'reveal records rev 1 (not obsolete rev 30) under account rev 3'
  );

  fx.pending({ projectId: 'a', revision: 1 });
  await settle();
  assert.equal(targetedReads.length, 4, 'duplicate rev 1 under account rev 3 stays deduplicated');
  fx.files({ projectId: 'a', revision: 2 });
  await settle();
  assert.equal(targetedReads.length, 5, 'subsequent rev 2 under account rev 3 is accepted');

  // 3. Normal same-account token refresh (no delta bridge reset, monotonic revision continues 30 -> 31):
  fx.setHidden(true);
  fx.files({ projectId: 'a', revision: 30 });
  fx.renderer.acceptAccountSnapshot({ revision: 4, canUseWorkspace: true, identity: { id: 'acct-1' } });
  await settle();
  assert.equal(targetedReads.length, 5);

  fx.setHidden(false);
  await settle();
  assert.equal(targetedReads.length, 6, 'reveal flushes once after normal same-account refresh');

  fx.files({ projectId: 'a', revision: 31 });
  await settle();
  assert.equal(targetedReads.length, 7, 'next monotonic revision 31 is accepted');
  fx.pending({ projectId: 'a', revision: 31 });
  await settle();
  assert.equal(targetedReads.length, 7, 'duplicate monotonic revision 31 is deduplicated');
});

test('B3: obsolete account follow-up cannot swallow a new account reveal refresh', async () => {
  let resolveOldRead;
  const oldReadPromise = new Promise(resolve => { resolveOldRead = resolve; });
  const targetedReads = [];
  let summaryReads = 0;

  const fx = createVisibilityRendererFixture({
    getProject: async id => {
      targetedReads.push(id);
      if (targetedReads.length === 1) return oldReadPromise;
      return { id, name: `new-acct-${id}` };
    },
    getProjectsSummary: async () => {
      summaryReads += 1;
      return [{ id: 'b', name: 'new-acct-summary-b' }];
    },
  });

  // 1. Old account (acct-1): hold an in-flight read and queue an old-account follow-up.
  const oldInFlight = fx.renderer.refreshProjectState('a', { fileEvent: true, revisioned: true });
  await Promise.resolve();
  const oldFollowUp = fx.renderer.refreshProjectState('a', { fileEvent: true, revisioned: true });
  assert.deepEqual(targetedReads, ['a']);
  assert.equal(vm.runInContext('pendingProjectRefreshIds.size', fx.renderer), 1);

  // 2. Hide window and switch to a new account (acct-2) before the old read settles.
  fx.setHidden(true);
  fx.renderer.acceptAccountSnapshot({ revision: 2, canUseWorkspace: true, identity: { id: 'acct-2' } });
  assert.equal(vm.runInContext('pendingProjectRefreshIds.size', fx.renderer), 0);

  // 3. Receive a new-account hidden file event for project b and reveal while oldInFlight is still pending.
  fx.files({ projectId: 'b', revision: 1 });
  fx.setHidden(false);
  assert.equal(vm.runInContext('pendingProjectRefreshIds.has("b")', fx.renderer), true);
  assert.deepEqual(targetedReads, ['a'], 'new-account read waits for old in-flight read to settle');

  // 4. Resolve the old-account read: obsolete follow-up returns false, while new-account follow-up runs and applies b.
  resolveOldRead({ id: 'a', name: 'stale-old-acct-a' });
  assert.equal(await oldInFlight, false, 'stale old-account read does not apply');
  assert.equal(await oldFollowUp, false, 'obsolete old-account follow-up returns false without clearing replacement');
  await settle();
  await settle();

  assert.deepEqual(targetedReads, ['a', 'b'], 'new-account follow-up executes targeted read for b');
  assert.equal(summaryReads, 0);
  assert.equal(vm.runInContext('pendingProjectRefreshIds.size', fx.renderer), 0, 'no project IDs stranded');
  assert.equal(
    vm.runInContext("state.projects.find(p => p.id === 'a')?.name", fx.renderer),
    'A',
    'stale old-account payload never overwrote state'
  );
  assert.equal(
    vm.runInContext("state.projects.find(p => p.id === 'b')?.name", fx.renderer),
    'new-acct-b',
    'new-account project b applied cleanly'
  );
  const recordedB = vm.runInContext("fileRefreshRevisions.get('b')", fx.renderer);
  assert.deepEqual(
    { accountRevision: recordedB?.accountRevision, revision: recordedB?.revision },
    { accountRevision: 2, revision: 1 },
    'new-account revision stays recorded without false rollback'
  );
});
