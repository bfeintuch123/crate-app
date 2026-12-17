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
