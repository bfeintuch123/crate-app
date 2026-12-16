'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const { FigmaParser } = require('../parsers/figma');
const { createFigmaDocumentReader } = require('../parsers/figma-stream-worker');
const { extractLinkedAssetPaths } = require('../parsers/linked-asset-matcher');

const main = fs.readFileSync(require.resolve('../main'), 'utf8');
const renderer = fs.readFileSync(require.resolve('../renderer/app'), 'utf8');
function section(source, from, to) {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}

// Exercise the production scheduler with a fake clock and no Electron.
function harness() {
  let now = 100000;
  let timer;
  const values = new Map();
  let reads = 0;
  const store = {
    kvCache: new Map(),
    get(key, fallback) {
      if (key === 'figmaQuotaRecords') reads++;
      return structuredClone(values.get(key) ?? fallback);
    },
    set(key, value) { values.set(key, structuredClone(value)); this.kvCache.set(key, JSON.stringify(value)); },
  };
  const api = new Function('store', 'crypto', [
    section(main, 'const FIGMA_SCHEDULER_BASE_INTERVAL_MS', 'function setFigmaRateLimitPolicy'),
    section(main, 'function figmaSchedulerJitter', '// The wait a timer poll'),
    `const getProjectByIdFast = () => ({ figmaTrackedFiles: [{key:'A'}, {key:'B'}, {key:'C'}] });
     const normalizeTrackedFigmaFiles = files => files;
     const getFigmaRequestState = () => ({ noMetaAt: null });
     const FIGMA_MAX_RATE_LIMIT_BACKOFF_MS = 86400000;
     return { createFigmaRequestScheduler, getFigmaPollVersionCost, configureFigmaQuotaSecretStore,
       getFigmaQuotaKeyer, readFigmaQuotaRecords, writeFigmaQuotaRecords };
    `,
    // Function declarations are hoisted.
    section(main, 'function figmaFileHash', '// The seat a genuine'),
  ].join('\n'))(store, require('node:crypto'));
  api.configureFigmaQuotaSecretStore({ readOrCreate: () => Buffer.alloc(32, 1) });
  const keyer = api.getFigmaQuotaKeyer();
  const records = api.readFigmaQuotaRecords();
  records.current = keyer.identity('synthetic');
  for (const [file, plan] of [['A', 'pro'], ['B', 'starter'], ['C', 'pro']]) {
    records.files[keyer.file(file)] = { plan, at: Date.now() };
  }
  api.writeFigmaQuotaRecords(records);
  const scheduler = api.createFigmaRequestScheduler({
    now: () => now, random: () => 0.5, setTimer: fn => (timer = fn), clearTimer() {},
    getIdentity: () => records.current, getSeat: () => 'high',
    getVersionCost: api.getFigmaPollVersionCost, runPoll: () => new Promise(() => {}),
  });
  scheduler.register('p', 1);
  return { scheduler, api, store, reads: () => reads, advance: ms => { now += ms; }, timer: () => timer };
}

for (const reason of ['resume', 'focus', 'clear']) {
  test('only the newly armed Figma callback can start a poll after ' + reason, () => {
    const { scheduler, advance, timer } = harness();
    const stale = timer();
    if (reason === 'resume') {
      advance(70000);
      assert.equal(scheduler.resume({ settleMs: 5000 }), 1);
      assert.equal(scheduler.bringForward('p'), 'resume-settling');
      assert.equal(scheduler.entry('p').nextDueAt, 176000);
    } else if (reason === 'focus') {
      advance(40000);
      assert.equal(scheduler.bringForward('p', { minSpacingMs: 30000 }), 'scheduled');
    } else {
      scheduler.clear();
      assert.equal(scheduler.timerArmed, false);
      scheduler.register('p', 2);
    }
    const current = timer();
    assert.notEqual(current, stale);
    assert.equal(current.name, 'figmaRequestSchedulerFire');
    stale();
    assert.equal(timer(), current);
    assert.equal(scheduler.timerArmed, true);
    assert.equal(scheduler.entry('p').running, false);
    current();
    assert.equal(scheduler.entry('p').running, true);
  });
}

test('external checks suppress focus without moving the normal timer', () => {
  const { scheduler, advance } = harness();
  const due = scheduler.entry('p').nextDueAt;
  advance(40000);
  scheduler.noteExternalCheck('p');
  advance(2000);
  assert.equal(scheduler.bringForward('p', { minSpacingMs: 30000 }), 'recent');
  assert.equal(scheduler.entry('p').nextDueAt, due);
  assert.equal(scheduler.bringForward('p', { minSpacingMs: 2000 }), 'scheduled');
});

test('mixed plans reserve both tiers independently and roll back on a short bucket', () => {
  for (const blocked of [true, false]) {
    const { scheduler, advance, timer } = harness();
    advance(60000);
    if (blocked) scheduler.charge(2, scheduler.capacity(2, 'starter'), 'starter');
    timer()();
    const entry = scheduler.entry('p');
    assert.equal(entry.running, !blocked);
    assert.deepEqual(entry.reserved.map(({ plan, tier, count }) => [plan, tier, count]),
      blocked ? [] : [['pro', 3, 2], ['pro', 2, 2], ['starter', 3, 1], ['starter', 2, 1]]);
    if (blocked) assert.equal(scheduler.available(2, 'pro'), scheduler.capacity(2, 'pro'));
  }
});

test('quota reads isolate mutations, invalidate on write and reset, and expire cooldowns', () => {
  const { api, reads, scheduler, store } = harness();
  const at = Date.now();
  const records = api.readFigmaQuotaRecords(at);
  const count = reads();
  records.unkeyed.cooldowns.pro = at + 10;
  assert.deepEqual(api.readFigmaQuotaRecords(at).unkeyed.cooldowns, {});
  assert.equal(reads(), count);
  api.writeFigmaQuotaRecords(records, at);
  assert.equal(api.readFigmaQuotaRecords(at).unkeyed.cooldowns.pro, at + 10);
  scheduler.resetBudget();
  api.readFigmaQuotaRecords(at);
  assert.equal(reads(), count + 2);
  assert.deepEqual(api.readFigmaQuotaRecords(at + 10).unkeyed.cooldowns, {});
  store.set('figmaQuotaRecords', { version: 4, current: records.current });
  assert.equal(api.readFigmaQuotaRecords(at + 10).current, null);
});

test('account switch and sign-out discard pending IDs and obsolete follow-up reads', async () => {
  for (const allowed of [false, true]) {
    let reads = 0;
    let settle;
    const read = new Promise(resolve => { settle = resolve; });
    const app = new Function('window', `
      let accountStatus = { revision: 1, identity: { id: 'old' }, canUseWorkspace: true };
      let accountWorkspaceEpoch = 1, projectListReadEpoch = 1, projectRefreshGeneration = 0;
      let projectRefreshFollowUp, projectRefreshInFlight, pendingProjectRefreshIds = new Set();
      const state = { figmaScanProgress: {} }, accountStartupLoaded = false, projectCreationPhase = 'idle';
      let projectCreationFollowUpRead, assetWorkspaceRequestGeneration = 0, assetWorkspaceRequestId = 0;
      let notificationPackageTriggerId = 0, notificationPackageTriggerInFlight = false;
      const detachProjectCreationRecoveryRead = () => {}, renderNeedsSaveAlert = () => {},
        resetProjectReviewBanner = () => {}, setSelectedProject = () => {}, renderAccount = () => {},
        reconcileCurrentAssetReviewBatchControls = () => {}, projectListReadIsCurrent = e => e === projectListReadEpoch;
      ${section(renderer, 'function acceptAccountSnapshot', 'async function initializeAccountUI')}
      ${section(renderer, 'function readProjectSummaries', 'async function getAccountCurrentProjects')}
      ${section(renderer, 'function applyProjectRefresh', '// ===== Main Process Listeners')}
      return { refreshProjectState, acceptAccountSnapshot, pending: () => pendingProjectRefreshIds.size, state };
    `)({ crate: { getProjects: () => { reads++; return read; } } });
    app.refreshProjectState('old');
    await Promise.resolve();
    const later = app.refreshProjectState('old');
    assert.equal(app.pending(), 1);
    app.acceptAccountSnapshot({ revision: 2, canUseWorkspace: allowed, identity: allowed ? { id: 'new' } : null });
    assert.equal(app.pending(), 0);
    settle([{ id: 'old' }]);
    assert.equal(await later, false);
    assert.equal(reads, 1);
    assert.equal(app.state.projects, undefined);
  }
});

test('branch and modern routes select the correct key and normalize instance chains', () => {
  for (const route of ['file', 'design', 'board', 'slides', 'deck', 'site', 'buzz', 'make']) {
    for (const prefix of ['https://www.figma.com/', 'figma://']) {
      const url = prefix + route + '/MAIN/branch/BR_AN-CH/title?node-id=I12-34%3B56-78';
      assert.deepEqual(FigmaParser._figmaFileKeyCandidates(url), ['BR_AN-CH']);
      assert.equal(FigmaParser.parseScopeFromTrackedUrl(url).requestedNodeId, 'I12:34;56:78');
      assert.equal(FigmaParser.extractFileKey(prefix + route + '/MAIN'), 'MAIN');
    }
  }
});

test('streamed scoped paints resolve GIFs opportunistically while ordinary refs stay required', async () => {
  const reader = createFigmaDocumentReader({ scopeEntry: { scopeMode: 'current-page', requestedPageId: '1:1' } });
  reader.write(Buffer.from(JSON.stringify({ document: { type: 'DOCUMENT', id: '0:0', children: [
    { type: 'CANVAS', id: '1:1', children: [{ id: '2:1', type: 'FRAME', name: 'Motion',
      strokes: [{ type: 'IMAGE', imageRef: 'still', gifRef: 'animation' }],
      background: [{ type: 'IMAGE', imageRef: 'back', gifRef: 'still' }] }] },
    { type: 'CANVAS', id: '1:2', strokes: [{ type: 'IMAGE', imageRef: 'outside' }] },
  ] } })));
  const summary = reader.end();
  assert.deepEqual(summary.imageRefs, ['still', 'animation', 'back']);
  assert.deepEqual(summary.imageNodeIds, ['2:1']);
  const parser = new FigmaParser();
  const images = { still: 'https://example.test/a.png', back: 'https://example.test/b.png' };
  parser._fetchAPI = async () => ({ meta: { images } });
  const read = () => parser._extractAssetsFromSummary('KEY', summary, null, 'token');
  assert.equal((await read()).scope.assetFetchStatus, 'success');
  images.animation = 'https://example.test/a.gif';
  assert.deepEqual((await read()).assets.map(a => a.imageRef), ['still', 'animation', 'back']);
  delete images.still;
  assert.equal((await read()).scope.assetFetchFailureReason, 'incomplete');
});

test('render refresh bounds count and encoded characters and matches raw IDs', async () => {
  const parser = new FigmaParser();
  const shortIds = Array.from({ length: 1200 }, (_, i) => i + ':1');
  const longIds = Array.from({ length: 45 }, (_, i) => 'I1:' + i + ';2:3'.repeat(45));
  const calls = [];
  parser._fetchAPI = async endpoint => {
    const encoded = endpoint.split('ids=')[1].split('&')[0];
    calls.push(encoded);
    return { images: Object.fromEntries(encoded.split(',').map(id => [decodeURIComponent(id), 'fresh'])) };
  };
  const refresh = ids => parser.refreshFigmaAssetUrls(ids.map(nodeId => ({ fileKey: 'KEY', nodeId })), 'token');
  const short = await refresh(shortIds);
  assert.deepEqual(calls.map(ids => ids.split(',').length), [500, 500, 200]);
  assert.deepEqual(Object.keys(short.KEY.nodes), shortIds);
  calls.length = 0;
  const long = await refresh(longIds);
  assert.ok(calls.length > 1);
  assert.ok(calls.every(ids => ids.length <= 4000 && ids.includes('%3B') && ids.includes('%3A')));
  assert.deepEqual(Object.keys(long.KEY.nodes), longIds);
  assert.throws(() => parser._imageEndpoint('KEY', ['I' + '1:2;'.repeat(1000)]), /too long/);
});

test('only Figma support caches are pruned, only ZIP-backed .fig bypasses raw matching', async () => {
  const skip = new Function('path', 'homedir', section(main, '  const figmaSupportDir =', '  const scanDirs = appendICloud') +
    'return skipFigmaCache;')(path, '/synthetic');
  const root = '/synthetic/Library/Application Support/Figma';
  assert.equal(skip(root, 'GPUCache'), true);
  assert.equal(skip(root, 'Code Cache'), true);
  assert.equal(skip(root, 'Drafts'), false);
  assert.equal(skip('/synthetic/Documents', 'Cache'), false);
  const io = { promises: Object.create(fs.promises) };
  const extract = new Function('path', 'extractLinkedAssetPaths', 'fs', 'MAX_PARSE_FILE_SIZE',
    section(main, 'async function extractLinkedAssetsRegex(', '/**\n * Legacy PowerPoint') +
    'return extractLinkedAssetsRegex;')(path, extractLinkedAssetPaths, io, 100);
  const raw = Buffer.from('/Users/synthetic/placed.png');
  const zip = Buffer.concat([Buffer.from([80, 75, 3, 4]), raw]);
  assert.deepEqual(await extract('file.fig', { sourceBuffer: raw, strict: true }), [raw.toString()]);
  assert.deepEqual(await extract('file.FIG', { sourceBuffer: zip, strict: true }), []);
  assert.deepEqual(await extract('file.pdf', { sourceBuffer: zip, strict: true }), [raw.toString()]);
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'figma-zip-'));
  try {
    const file = path.join(dir, 'fixture.fig');
    fs.writeFileSync(file, raw);
    assert.deepEqual(await extract(file, { strict: true }), [raw.toString()]);
    fs.writeFileSync(file, zip);
    assert.deepEqual(await extract(file, { strict: true }), []);
    // A readable ZIP header cannot establish success if the ordinary
    // extractor read fails. Keep the failure visible to the receipt writer.
    io.promises.readFile = async () => { throw new Error('synthetic read refusal'); };
    let failures = 0;
    assert.deepEqual(await extract(file, { onOrdinaryScanFailure: () => { failures++; } }), []);
    assert.equal(failures, 1);
    await assert.rejects(extract(file, { strict: true }), /synthetic read refusal/);
    fs.appendFileSync(file, Buffer.alloc(100));
    await assert.rejects(extract(file, { strict: true }), /source_too_large/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
