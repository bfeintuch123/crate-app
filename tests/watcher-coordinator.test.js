const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function extractNamedFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} must remain source-visible for integration coverage`);
  const bodyMarker = source.indexOf(') {', start);
  const open = bodyMarker === -1 ? -1 : bodyMarker + 2;
  assert.notEqual(open, -1, `${name} must have a body`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let index = open; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (character === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (character === '*' && next === '/') {
        blockComment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === '/' && next === '/') {
      lineComment = true;
      index += 1;
      continue;
    }
    if (character === '/' && next === '*') {
      blockComment = true;
      index += 1;
      continue;
    }
    if (character === '\'' || character === '"' || character === '`') {
      quote = character;
      continue;
    }
    if (character === '{') depth += 1;
    if (character === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  assert.fail(`${name} function body was not balanced`);
}

function createWatcherCoordinator(options = {}) {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const coordinatorSource = extractNamedFunction(main, 'createWatcherCoordinator');
  const coordinatorFactory = vm.runInNewContext(`(${coordinatorSource})`);
  return coordinatorFactory(options);
}

function syntheticProject() {
  return {
    id: 'synthetic-large-project',
    status: 'watching',
    files: Array.from({ length: 267 }, (_, index) => ({
      path: `/Users/test/large-project/asset-${index}.png`,
      source: 'lsof',
    })),
    pendingFiles: [],
  };
}

function syntheticLsofOutput() {
  return Array.from({ length: 1778 }, (_, index) => {
    if (index === 0) return 'p4242';
    if (index === 1) return 'tREG';
    return `n/Users/test/large-project/asset-${(index - 2) % 267}.png`;
  }).join('\n');
}

function runNoChangeCycle(coordinator, project, lsofOutput, counters) {
  const ticket = coordinator.tryStart(project.id, 'lsof');
  if (!ticket) return false;
  const before = JSON.stringify(project);
  const parsed = lsofOutput.split('\n');
  assert.equal(parsed.length, 1778);
  for (const line of parsed) {
    if (line.startsWith('n')) void line.slice(1);
  }
  if (JSON.stringify(project) !== before) counters.storeWrites += 1;
  coordinator.finish(project.id, ticket);
  return true;
}


test('coordinator permits one heavy operation and fairly coalesces overlap by kind', () => {
  const coordinator = createWatcherCoordinator();
  const projectId = 'concurrency-fixture';
  coordinator.activate(projectId);
  const first = coordinator.tryStart(projectId, 'lsof');
  assert.ok(first);
  assert.equal(coordinator.tryStart(projectId, 'live-app'), null);
  assert.equal(coordinator.tryStart(projectId, 'last-used'), null);
  assert.equal(coordinator.snapshot(projectId).counters.skippedOverlap, 2);
  assert.equal(coordinator.defer(projectId, 'live-app'), true);
  assert.equal(coordinator.defer(projectId, 'last-used'), true);
  assert.equal(coordinator.defer(projectId, 'figma'), true);
  assert.equal(coordinator.defer(projectId, 'live-app'), true);
  assert.deepEqual(
    Array.from(coordinator.snapshot(projectId).pendingKinds),
    ['live-app', 'last-used', 'figma']
  );
  assert.equal(coordinator.snapshot(projectId).counters.deferred, 3);
  assert.equal(coordinator.snapshot(projectId).counters.coalesced, 1);
  coordinator.finish(projectId, first);
  for (const expectedKind of ['live-app', 'last-used', 'figma']) {
    assert.equal(coordinator.takeDeferred(projectId), expectedKind);
    const next = coordinator.tryStart(projectId, expectedKind);
    assert.ok(next);
    assert.equal(next.kind, expectedKind);
    coordinator.finish(projectId, next);
  }
  assert.equal(coordinator.takeDeferred(projectId), null);
  assert.equal(coordinator.snapshot(projectId).running, false);
});

test('bounded per-project admission preserves distinct paths and fails closed on overflow', () => {
  const coordinator = createWatcherCoordinator({ maxDeferredOperationsPerProject: 2 });
  const projectId = 'bounded-project';
  const otherProjectId = 'isolated-project';
  coordinator.activate(projectId);
  coordinator.activate(otherProjectId);

  assert.equal(coordinator.defer(projectId, 'chokidar-add', '/tmp/first.ai'), true);
  assert.equal(coordinator.defer(projectId, 'chokidar-add', '/tmp/second.ai'), true);
  const beforeOverflow = coordinator.snapshot(projectId);
  assert.equal(
    JSON.stringify(Array.from(beforeOverflow.pendingOperations, operation => `${operation.kind}:${operation.key}`)),
    JSON.stringify(['chokidar-add:/tmp/first.ai', 'chokidar-add:/tmp/second.ai'])
  );
  assert.equal(coordinator.defer(projectId, 'chokidar-add', '/tmp/third.ai'), false);
  assert.equal(coordinator.defer(projectId, 'chokidar-add', '/tmp/fourth.ai'), false);
  const afterOverflow = coordinator.snapshot(projectId);
  assert.equal(
    JSON.stringify(Array.from(afterOverflow.pendingOperations, operation => `${operation.kind}:${operation.key}`)),
    JSON.stringify(Array.from(beforeOverflow.pendingOperations, operation => `${operation.kind}:${operation.key}`))
  );
  assert.equal(afterOverflow.counters.queueFull, 2);

  assert.equal(coordinator.defer(projectId, 'chokidar-add', '/tmp/first.ai'), true);
  const afterDuplicate = coordinator.snapshot(projectId);
  assert.equal(
    JSON.stringify(Array.from(afterDuplicate.pendingOperations, operation => `${operation.kind}:${operation.key}`)),
    JSON.stringify(Array.from(beforeOverflow.pendingOperations, operation => `${operation.kind}:${operation.key}`))
  );
  assert.equal(afterDuplicate.counters.coalesced, 1);

  assert.equal(coordinator.defer(otherProjectId, 'chokidar-add', '/tmp/other-first.ai'), true);
  assert.equal(coordinator.defer(otherProjectId, 'chokidar-add', '/tmp/other-second.ai'), true);
  assert.equal(coordinator.defer(otherProjectId, 'chokidar-add', '/tmp/other-third.ai'), false);
  assert.equal(coordinator.snapshot(otherProjectId).counters.queueFull, 1);
  assert.equal(coordinator.takeDeferred(projectId), 'chokidar-add');
  assert.equal(coordinator.snapshot(otherProjectId).pendingOperations.length, 2);
});

test('overdue work applies bounded backoff instead of queue growth', () => {
  let now = 1000;
  const coordinator = createWatcherCoordinator({ now: () => now, maxBackoffMs: 8000 });
  const projectId = 'slow-fixture';
  coordinator.activate(projectId);
  const first = coordinator.tryStart(projectId, 'lsof');
  assert.ok(first);
  now += 3000;
  coordinator.finish(projectId, first, { overdue: true });
  assert.equal(coordinator.snapshot(projectId).counters.overdue, 1);
  coordinator.defer(projectId, 'figma');
  assert.equal(coordinator.takeDeferred(projectId), null);
  assert.equal(coordinator.tryStart(projectId, 'lsof'), null);
  assert.equal(coordinator.snapshot(projectId).counters.skippedBackoff, 1);
  now += 500;
  assert.equal(coordinator.tryStart(projectId, 'lsof'), null);
  now += 500;
  assert.equal(coordinator.takeDeferred(projectId), 'figma');
  const resumed = coordinator.tryStart(projectId, 'lsof');
  assert.ok(resumed);
  coordinator.finish(projectId, resumed);
});

test('package scan pauses background work and resumes exactly once', () => {
  const coordinator = createWatcherCoordinator();
  const projectId = 'package-fixture';
  coordinator.activate(projectId);
  const before = coordinator.snapshot(projectId).generation;
  coordinator.beginPackageScan(projectId);
  coordinator.defer(projectId, 'figma');
  assert.equal(coordinator.snapshot(projectId).packageScanActive, true);
  assert.deepEqual(Array.from(coordinator.snapshot(projectId).pendingKinds), []);
  assert.equal(coordinator.tryStart(projectId, 'lsof'), null);
  assert.equal(coordinator.snapshot(projectId).counters.skippedPackageScan, 1);
  coordinator.endPackageScan(projectId);
  assert.equal(coordinator.snapshot(projectId).packageScanActive, false);
  assert.ok(coordinator.snapshot(projectId).generation > before);
  const resumed = coordinator.tryStart(projectId, 'lsof');
  assert.ok(resumed);
  coordinator.finish(projectId, resumed);
});

test('activation replacement and quit invalidate in-flight completion', () => {
  const coordinator = createWatcherCoordinator();
  const projectId = 'lifecycle-fixture';
  coordinator.activate(projectId);
  const old = coordinator.tryStart(projectId, 'lsof');
  assert.ok(old);
  coordinator.activate(projectId);
  assert.equal(coordinator.isCurrent(projectId, old.generation), false);
  coordinator.finish(projectId, old);
  coordinator.cancel(projectId);
  assert.equal(coordinator.tryStart(projectId, 'lsof'), null);
  coordinator.activate(projectId);
  const resumed = coordinator.tryStart(projectId, 'lsof');
  assert.ok(resumed);
  coordinator.finish(projectId, resumed);
});


test('actual main mutateProject gate gives unchanged lsof polls zero writes', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const mutateProjectSource = extractNamedFunction(main, 'mutateProject');
  const psdHoldSources = ['isSimplePsdReceiptHold', 'capturePsdReceiptHeldMembers',
    'retireRemovedPsdReceiptHolds', 'normalizeTrackedFilePath']
    .map(name => extractNamedFunction(main, name)).join('\n');
  const projects = [syntheticProject()];
  let storeWrites = 0;
  let needsSaveSyncs = 0;
  const context = {
    fs, path,
    getProjects: () => projects,
    normalizeAutoCaptureProjectState: () => {},
    normalizeProjectAssetReviewState: () => {},
    safelyEnsureProjectProvenance: () => {},
    store: { set: () => { storeWrites += 1; } },
    // The "Assets need save" notice observes each persisted write (PR 2).
    scheduleNeedsSaveNotificationSync: () => { needsSaveSyncs += 1; },
  };
  const mutateProject = vm.runInNewContext(`${psdHoldSources}\n(${mutateProjectSource})`, context);
  const lsofOutput = syntheticLsofOutput();
  assert.equal(projects[0].files.length, 267);
  assert.equal(lsofOutput.split('\n').length, 1778);
  const lsofSource = main.slice(
    main.indexOf('function pollLsofForProjectCore'),
    main.indexOf('function pollLsofForProject(')
  );
  assert.match(lsofSource, /mutateProject\(projectId,[\s\S]*?persistIfChanged: true, trustResultChanged: true/);

  for (let cycle = 0; cycle < 100; cycle += 1) {
    void lsofOutput.split('\n').filter(line => line.startsWith('n')).length;
    mutateProject(projects[0].id, () => ({ changed: false, evidenceChanged: false }), {
      persistIfChanged: true,
      trustResultChanged: true,
    });
  }
  assert.equal(storeWrites, 0, '100 unchanged lsof polls must not rewrite the projects store');
  assert.equal(needsSaveSyncs, 0, 'unchanged polls schedule no notification sync');

  mutateProject(projects[0].id, project => {
    project.files.push({ path: '/Users/test/large-project/new-asset.fig', source: 'lsof' });
    return { changed: true, evidenceChanged: false };
  }, { persistIfChanged: true, trustResultChanged: true });
  assert.equal(storeWrites, 1, 'a changed lsof candidate must persist exactly once');
  assert.equal(needsSaveSyncs, 1, 'each persisted write schedules one notification sync');

  mutateProject(projects[0].id, project => {
    project.provenance = { latest: { source: 'lsof', path: '/Users/test/large-project/new-asset.fig' } };
    return { changed: true, evidenceChanged: true };
  }, { persistIfChanged: true, trustResultChanged: true });
  assert.equal(storeWrites, 2, 'a provenance/evidence mutation must persist exactly once');
});
