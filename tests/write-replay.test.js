'use strict';

// Run the registered main-process handlers with the existing synthetic Electron,
// filesystem and native-process fixtures. Suppress the host suite, keep its cleanup.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const harnessPath = path.join(__dirname, 'provenance-dual-write.test.js');
let harness = fs.readFileSync(harnessPath, 'utf8');
function replaceOnce(anchor, replacement) {
  if (harness.split(anchor).length !== 2) throw Error('Replay harness changed: ' + anchor);
  harness = harness.replace(anchor, replacement);
}
replaceOnce("const test = require('node:test');",
  "const replayTest = require('node:test'); const test = new Proxy(replayTest, { apply() {} });");
replaceOnce("fs.mkdtempSync(path.join(os.tmpdir(), 'crate-provenance-dual-write-home-'))",
  "fs.mkdtempSync(path.join(path.dirname(MAIN_UNDER_TEST_ROOT), 'replay-home-'))");
replaceOnce("setStub('electron', () => ({", "const openedPaths = [], appEvents = new Map(); setStub('electron', () => ({");
replaceOnce('on: () => {},\n    isReady:', 'on: (name, fn) => appEvents.set(name, fn),\n    isReady:');
replaceOnce('shell: { openPath: () => {} }', 'shell: { openPath: async p => { openedPaths.push(p); } }');
replaceOnce('  captureProjectOperation,\n  runScanOnOpen', `
  recordWorkingSourceContinuationCandidate,
  showPackageCompleteNotification, scheduleWatcherStartupTimer,
  scheduleProjectCacheCleanup, repairPersistedWatchingProjects, scheduleFigmaUnlinkCleanup,
  recoverFigmaFirstImportEffectsAtStartup, continuePackageThroughFigmaHydration,
  mockFontRegistry(fn) {
    const prior = runFontRegistry;
    runFontRegistry = fn;
    return () => { runFontRegistry = prior; };
  },
  captureProjectOperation,
  runScanOnOpen`);
const compiled = new Module(harnessPath, module);
compiled.filename = harnessPath;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\n(' + cases.toString() + ')();', harnessPath);

function cases() {
  const { twice } = require('./same-millisecond');
  const { CALLBACK } = require('../account-config');
  const replayed = new Set();
  function replay(channel, ...args) {
    replayed.add(channel);
    return twice(() => callIpcRaw(channel, ...structuredClone(args)));
  }

  function accountFixture(t) {
    const identity = { id: '12345678-1234-1234-1234-123456789abc', email: 'user@example.test', verified: true };
    const tokens = { access_token: 'synthetic', refresh_token: 'rotated' };
    const effects = { opened: [], exchanges: 0, refreshes: 0, revokes: 0, writes: 0, clears: 0 };
    const session = testAccountSession;
    const { config, provider, credentials, openExternal, now } = session;
    session.now = () => Date.now();
    session.config = { issuer: 'https://example.test', origin: 'https://example.test', clientId: 'test', redirectUri: CALLBACK };
    session.openExternal = async url => { effects.opened.push(url); };
    session.provider = {
      exchange: async () => { effects.exchanges++; return tokens; },
      refresh: async () => { effects.refreshes++; return tokens; },
      validate: async () => ({ subject: identity.id, expiresAt: Date.now() + 3600000 }),
      me: async () => identity,
      revoke: async () => { effects.revokes++; },
    };
    session.credentials = {
      write() { effects.writes++; },
      clear() { effects.clears++; },
    };
    t.after(async () => {
      session.shutdown();
      Object.assign(session, { config, provider, credentials, openExternal, now });
      await session.restore();
    });
    return effects;
  }

  replayTest('sign-in opens once and the same browser return exchanges once', async t => {
    const effects = accountFixture(t);
    await replay('account:begin');
    assert.equal(effects.opened.length, 1);
    const state = new URL(effects.opened[0]).searchParams.get('state');
    const callback = CALLBACK + '?state=' + state + '&code=synthetic';
    await twice(() => appEvents.get('open-url')({ preventDefault() {} }, callback));
    await new Promise(setImmediate);
    assert.equal(effects.exchanges, 1);
    assert.equal(effects.writes, 1);
    assert.equal((await callIpcRaw('account:get')).state, 'signed_in');
    await replay('account:refresh');
    assert.equal(effects.refreshes, 1);
    assert.equal(effects.writes, 3, 'rotation and verified identity each saved once');
  });

  replayTest('retrying Open Browser reuses the attempt and Cancel ends it once', async t => {
    const effects = accountFixture(t);
    await callIpcRaw('account:begin');
    await replay('account:reopen');
    assert.equal(effects.opened.length, 2);
    assert.equal(effects.opened[1] === effects.opened[0], true);
    const before = testAccountSession.generation;
    await replay('account:cancel');
    assert.equal(testAccountSession.generation, before + 1);
    assert.equal(testAccountSession.pending, null);
  });

  replayTest('Cancel on separate turns at one timestamp retires only the intended sign-in', async t => {
    accountFixture(t);
    const waiting = await callIpcRaw('account:begin');
    const before = testAccountSession.generation;
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    try {
      const first = await callIpcRaw('account:cancel');
      await new Promise(setImmediate);
      assert.equal(Date.now(), now);
      const replayed = await callIpcRaw('account:cancel');
      assert.equal(first.revision, waiting.revision + 1);
      assert.deepEqual(replayed, first);
      assert.equal(testAccountSession.generation, before + 1);

      const next = await callIpcRaw('account:begin');
      assert.equal((await callIpcRaw('account:cancel')).revision, next.revision + 1);
      t.mock.timers.tick(1);
      // Bare cancels must still retire workspace operations independently.
      const generation = testAccountSession.generation;
      await callIpcRaw('account:cancel');
      await callIpcRaw('account:cancel');
      assert.equal(testAccountSession.generation, generation + 2);
    } finally {
      t.mock.timers.reset();
    }
  });

  replayTest('duplicate account management opens one browser tab', async t => {
    const effects = accountFixture(t);
    await replay('account:manage');
    assert.equal(effects.opened.length, 1);
    await callIpcRaw('account:manage');
    assert.equal(effects.opened.length, 2, 'a later request is independent');
  });

  replayTest('sign-out clears once and both callers see revocation confirmed', async t => {
    const effects = accountFixture(t);
    const results = await replay('account:logout');
    await testAccountSession.restore(); // The shared cleanup calls workspace IPC.
    assert.equal(effects.revokes, 1);
    assert.equal(effects.clears, 1);
    for (const result of results) {
      assert.equal(result.canUseWorkspace, false);
      assert.equal(result.message, 'Signed out of Crate.');
    }
  });

  async function fixture({ image = false, watching = false } = {}) {
    resetTestHomeWorkspace();
    const { id } = await createProject('Replay');
    if (!watching) await callIpcRaw('projects:pause', id);
    const file = path.join(TEST_HOME, 'Desktop', 'Image.png');
    fs.writeFileSync(file, createSyntheticPngBytes());
    const out = path.join(TEST_HOME, 'Documents');
    if (image) {
      manualDialogFor([file]);
      await callIpcRaw('projects:add-files', id);
    }
    return { id, file, out, workspace: () => callIpcRaw('projects:get-asset-workspace', id) };
  }

  replayTest('project creation starts one watch and rejects the competing creation', async () => {
    const [project, other] = await replay('projects:create', 'Synthetic');
    assert.equal(project.status, 'watching');
    assert.equal(other.error, 'project_creation_in_flight');
    assert.deepEqual((await callIpcRaw('projects:get-all')).map(p => p.id), [project.id]);
  });

  replayTest('restarting a paused watch twice keeps one activation and a usable response', async () => {
    const { id } = await fixture();
    const results = await replay('projects:start-watching', id);
    assert.deepEqual(results.map(r => r?.status), ['watching', 'watching']);
    assert.equal(watcherRecords.filter(r => !r.closed).length, 1);
    await replay('projects:pause', id);
    assert.equal((await getProject(id)).status, 'paused');
    assert.equal(watcherRecords.filter(r => !r.closed).length, 0);
  });

  replayTest('Add Files opens once and commits one copy of the picked file', async () => {
    const { id, file } = await fixture();
    const before = testShowOpenDialogCount;
    manualDialogFor([file]);
    const [, duplicate] = await replay('projects:add-files', id, 'add-one');
    assert.equal(duplicate.error, 'add_files_operation_in_progress');
    assert.equal(testShowOpenDialogCount - before, 1);
    assert.deepEqual((await getProject(id)).files.map(row => row.path), [file]);
  });

  replayTest('canceling the same file picker twice drops its late result', async () => {
    const { id, file } = await fixture();
    let finish;
    nextOpenDialogResult = new Promise(resolve => { finish = resolve; });
    const add = callIpcRaw('projects:add-files', id, 'held');
    const cancelled = await replay('projects:cancel-add-files', id, 'held');
    finish({ canceled: false, filePaths: [file] });
    await add;
    assert.deepEqual(cancelled, [true, false]);
    assert.deepEqual((await getProject(id)).files, []);
  });

  replayTest('replaying one asset exclusion cannot undo it', async () => {
    const { id, workspace } = await fixture({ image: true });
    const [asset] = (await workspace()).files;
    await replay('projects:remove-file', id, asset.visualIdentity);
    assert.equal((await workspace()).files[0].excluded, true);
    await callIpcRaw('projects:remove-file', id, asset.visualIdentity);
    assert.equal((await workspace()).files[0].excluded, false, 'later restore still works');
  });

  replayTest('pending choices admit once and remember only one rejected row', async () => {
    const { id, file, workspace } = await fixture();
    const other = path.join(TEST_HOME, 'Desktop', 'Other.png');
    fs.writeFileSync(other, createSyntheticPngBytes(32, 24, 66));
    await setProjectFiles(id, { pendingFiles: [makePendingFile(file, 'indd-linked'), makePendingFile(other, 'indd-linked')] });
    await replay('projects:accept-pending', id, file);
    await replay('projects:reject-pending', id, other);
    const project = await getProject(id);
    assert.deepEqual(project.files.map(row => row.path), [file]);
    assert.deepEqual(project.pendingFiles, []);
    assert.deepEqual((await workspace()).excludedPendingFiles.map(f => f.name), ['Other.png']);
  });

  replayTest('replayed delete removes only its project and delete-all empties the workspace', async () => {
    const { id } = await fixture();
    const survivor = await createProject('Other');
    await replay('projects:delete', id);
    assert.deepEqual((await callIpcRaw('projects:get-all')).map(p => p.id), [survivor.id]);
    await replay('projects:delete-all');
    assert.deepEqual(await callIpcRaw('projects:get-all'), []);
  });

  replayTest('Quick Package opens a single master file picker', async () => {
    const before = testShowOpenDialogCount;
    await replay('v2:browse-file');
    assert.equal(testShowOpenDialogCount - before, 1);
  });

  replayTest('a failed file picker releases the request and allows a retry', async () => {
    const { file } = await fixture();
    const before = testShowOpenDialogCount;
    nextOpenDialogResult = Promise.reject(new Error('synthetic picker failure'));
    await assert.rejects(replay('v2:browse-file'), /synthetic picker failure/);
    manualDialogFor([file]);
    assert.equal(await callIpcRaw('v2:browse-file'), file);
    assert.equal(testShowOpenDialogCount - before, 2);
  });

  replayTest('a pause between two watch starts fences the old activation', async () => {
    const { id } = await fixture();
    const old = callIpcRaw('projects:start-watching', id);
    const pause = callIpcRaw('projects:pause', id);
    assert.equal(metadataTestHooks.getActiveWatchingActivationToken(id), null);
    const latest = callIpcRaw('projects:start-watching', id);
    assert.equal(await old, null);
    await pause;
    assert.equal((await latest).status, 'watching');
    assert.equal(watcherRecords.filter(r => !r.closed).length, 1);
  });

  replayTest('the folder is revealed once and another folder can still be opened', async () => {
    const { out } = await fixture();
    await replay('shell:open-folder', out);
    assert.deepEqual(openedPaths, [out]);
    await Promise.all([callIpcRaw('shell:open-folder', out), callIpcRaw('shell:open-folder', TEST_HOME)]);
    assert.deepEqual(openedPaths, [out, out, TEST_HOME]);
  });

  replayTest('a completed Include or Exclude can be retried without reversing it', async () => {
    const { id, workspace } = await fixture({ image: true });
    const [asset] = (await workspace()).files;
    for (const intent of ['exclude', 'include']) {
      await replay('projects:remove-file', id, asset.visualIdentity, intent);
      assert.equal((await workspace()).files[0].excluded, intent === 'exclude');
      await callIpcRaw('projects:remove-file', id, asset.visualIdentity, intent);
      assert.equal((await workspace()).files[0].excluded, intent === 'exclude');
    }
  });

  replayTest('only one destination sheet opens and only its owner gets a path', async () => {
    const { out } = await fixture();
    manualDialogFor([out]);
    const before = testShowOpenDialogCount;
    assert.deepEqual(await replay('projects:select-output'), [out, null]);
    assert.equal(testShowOpenDialogCount - before, 1);
  });

  replayTest('overlapping pre-scans settle with one complete set of package inputs', async () => {
    const { id, file } = await fixture({ image: true });
    const results = await replay('projects:pre-package-scan', id);
    assert.deepEqual(results.map(r => r.error).sort(), ['package_scan_incomplete', undefined]);
    assert.deepEqual(results.find(r => !r.error).files.map(f => f.path), [file]);
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.ok(review.token, review.error);
  });

  replayTest('only one simultaneous package review owns a usable token and closes once', async () => {
    const { id, out } = await fixture({ image: true });
    const reviews = await replay('projects:prepare-package-review', id, out);
    const valid = reviews.filter(r => r.token);
    assert.equal(valid.length, 1, JSON.stringify(reviews.map(r => r.error)));
    const closed = await replay('projects:package-review-closed', id, valid[0].token);
    assert.deepEqual(closed.map(r => r.closed), [true, false]);
  });

  replayTest('package replay writes one output, uses one quota slot and retires the token', async () => {
    const { id, out, file } = await fixture({ image: true });
    const review = await callIpcRaw('projects:prepare-package-review', id, out);
    assert.ok(review.token, review.error);
    const [result, duplicate] = await replay('projects:package', id, out, review.token);
    assert.equal(result.success, true, result.error);
    assert.equal(duplicate.error, 'package_in_flight');
    const later = await callIpcRaw('projects:package', id, out, review.token);
    assert.equal(later.error, 'package_review_replayed');
    assert.deepEqual(fs.readdirSync(out), [path.basename(result.folderPath)]);
    assert.deepEqual(fs.readFileSync(path.join(result.folderPath, 'Image.png')), fs.readFileSync(file));
    assert.equal((await callIpcRaw('usage:get')).packagesThisMonth, 1);
  });

  replayTest('Quick Package replay publishes one copy of the master file and charges once', async () => {
    resetTestHomeWorkspace();
    const master = path.join(TEST_HOME, 'Documents', 'Art.ai');
    writeSyntheticAiFile(master);
    const [result, other] = await replay('v2:package-file', master);
    assert.equal(result.success, true, result.error);
    assert.equal(other.error, 'package_in_flight');
    assert.deepEqual(fs.readdirSync(path.join(TEST_HOME, 'Desktop')), [path.basename(result.outputDir)]);
    assert.deepEqual(fs.readFileSync(result.files[0].copied), fs.readFileSync(master));
    assert.equal((await callIpcRaw('usage:get')).packagesThisMonth, 1);
  });

  replayTest('monthly rollover and setting writes retain one consistent value', async t => {
    storeInstance.set('usage.resetDate', '2000-01-01');
    storeInstance.set('usage.packagesThisMonth', 7);
    const [usage, reread] = await replay('usage:get');
    assert.deepEqual(reread, usage);
    assert.equal(usage.packagesThisMonth, 0);
    assert.ok(usage.resetDate > '2000-01-01');
    const writes = t.mock.method(storeInstance, 'set');
    await replay('settings:update', 'packagePortablePictures', true);
    assert.equal((await callIpcRaw('settings:get')).packagePortablePictures, true);
    await callIpcRaw('settings:update', 'packagePortablePictures', false);
    assert.deepEqual(writes.mock.calls.filter(c => c.arguments[0] === 'settings.packagePortablePictures')
      .map(c => c.arguments[1]), [true, false]);
  });

  replayTest('a deferred package completion notification is shown once', async t => {
    testNotificationSupported = true;
    const timers = t.mock.method(global, 'setTimeout', () => ({}));
    assert.equal(metadataTestHooks.showPackageCompleteNotification('Synthetic', 1, { deferShow: true }), true);
    const show = timers.mock.calls.at(-1).arguments[0];
    timers.mock.restore();
    const notification = testNotifications.at(-1);
    const shown = t.mock.method(notification, 'show');
    await twice(show);
    notification.close();
    assert.equal(shown.mock.callCount(), 1);
  });

  replayTest('each watcher startup timer runs once and leaves its replacement intact', async t => {
    const timers = t.mock.method(global, 'setTimeout', () => ({}));
    const starts = [];
    for (const kind of ['lsof', 'live-app', 'last-used']) {
      const schedule = label => {
        metadataTestHooks.scheduleWatcherStartupTimer('project', kind, 500, () => starts.push(label));
        return timers.mock.calls.at(-1).arguments[0];
      };
      const old = schedule('retired');
      const current = schedule(kind);
      await twice(old);
      assert.ok(metadataTestHooks.getWatcherStartupTimer('project', kind));
      await twice(current);
      assert.equal(metadataTestHooks.getWatcherStartupTimer('project', kind), undefined);
    }
    assert.deepEqual(starts, ['lsof', 'live-app', 'last-used']);
  });

  replayTest('a baseline decision includes one Existing asset and retires the batch key', async () => {
    const { id, file, workspace } = await fixture();
    const source = path.join(TEST_HOME, 'Desktop', 'Original.ai');
    writeSyntheticAiFile(source);
    const stored = await setProjectFiles(id, {
      files: [{ ...makePendingFile(source, 'manual-browse'), projectRole: 'source', assetOrigin: 'added' }],
      pendingFiles: [{ ...makePendingFile(file, 'scan-on-open'), projectRole: 'asset', assetOrigin: 'existing', captureState: 'observed' }],
    });
    stored.assetBaseline = { schemaVersion: 1, status: 'decision-required', decision: null, establishedAt: Date.now() };
    const decision = (await workspace()).existingAssetsDecision;
    assert.ok(decision.key);
    const [first, other] = await replay('projects:set-existing-assets-decision', id, 'include', decision.key);
    assert.equal(first.success, true);
    assert.equal(other.error, 'asset_baseline_population_changed');
    const project = await getProject(id);
    assert.equal(project.assetBaseline.status, 'included');
    assert.deepEqual(project.pendingFiles, []);
    assert.equal(project.files.filter(row => row.path === file && row.acceptedPending).length, 1);
  });

  replayTest('a working file choice applies once at the given revision', async () => {
    const { id, workspace } = await fixture();
    const files = ['Original.ai', 'Successor.ai'].map(name => path.join(TEST_HOME, 'Desktop', name));
    for (const source of files) {
      writeSyntheticAiFile(source);
      manualDialogFor([source]);
      await callIpcRaw('projects:add-files', id);
    }
    const [card] = (await workspace()).workingFileChoices.choices;
    assert.ok(card.ready);
    const choices = await replay('projects:resolve-working-file-choice', id, {
      id: card.id, revision: card.revision, choice: 'keep-both', predecessorIdentity: null,
    });
    assert.equal(choices.filter(r => r.success).length, 1);
    assert.deepEqual((await workspace()).workingFileChoices.choices, []);
  });

  replayTest('a path continuation and a working source exclusion advance once each', async () => {
    const { id, workspace } = await fixture();
    const files = ['Original.ai', 'Successor.ai'].map(name => {
      const source = path.join(TEST_HOME, 'Desktop', name);
      writeSyntheticAiFile(source);
      return { ...makePendingFile(source, 'user-added'), fileId: name, projectRole: 'source' };
    });
    await setProjectFiles(id, { files });
    assert.ok(metadataTestHooks.recordWorkingSourceContinuationCandidate(id, files[0].path, files[1].path));
    const [pair] = (await workspace()).sourceContinuation.candidates;
    const continued = await replay('projects:resolve-working-source-continuation', id, {
      pairIdentity: pair.pairIdentity, evidenceIdentity: pair.evidenceIdentity,
      expectedRevision: pair.revision, choice: 'keep-both',
      predecessorSelectionRevision: pair.predecessor.selectionRevision,
      successorSelectionRevision: pair.successor.selectionRevision,
    });
    assert.equal(continued.filter(r => r.success).length, 1, JSON.stringify(continued.map(r => r.error)));
    const row = (await workspace()).files.find(f => f.name === 'Original.ai');
    const decisions = await replay('projects:set-working-source-selection', id, row.visualIdentity, {
      action: 'exclude', expectedRevision: row.selectionRevision,
    });
    assert.equal(decisions.filter(r => r.success).length, 1, JSON.stringify(decisions.map(r => r.error)));
    const after = (await workspace()).files.find(f => f.name === row.name);
    assert.equal(after.selectionRevision, row.selectionRevision + 1);
    assert.equal(after.sourceSelection, 'excluded');
  });

  function font(version) {
    const { buildFont, englishNames } = require('./font-fixtures');
    const file = path.join(TEST_HOME, 'Library', 'Fonts', String(version), 'Replay-Bold.otf');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buildFont({ names: englishNames({
      family: 'Replay', style: 'Bold', postscriptName: 'Replay-Bold', version: 'Version ' + version + '.000',
    }) }));
    return file;
  }

  replayTest('a duplicated font pick, licence confirmation and removal affect one font', async () => {
    const { id } = await fixture({ image: true });
    manualDialogFor([font(1)]);
    const [added, other] = await replay('fonts:add-files', id);
    assert.equal(added.added, 1);
    assert.equal(other.error, 'font_picker_open');
    const review = () => callIpcRaw('projects:prepare-package-review', id);
    const rows = (await review()).fonts.rows;
    assert.equal(rows.length, 1);
    const [row] = rows;
    const confirmed = await replay('fonts:confirm-licence', id, row.key, { confirmed: true, sha256: row.sha256 });
    assert.equal(confirmed[0].success, true);
    assert.equal((await review()).fonts.rows[0].outcome, 'included');
    const removed = await replay('fonts:set-row-choice', id, row.key, 'remove');
    assert.equal(removed[0].success, true);
    assert.equal((await review()).fonts, undefined);
  });

  replayTest('replayed installed family lookup offers one set of copies and stores one selection', async t => {
    const { id } = await fixture({ image: true });
    const rows = [1, 2].map(v => ['Replay-Bold', 'Replay', 'Bold', font(v)]);
    t.after(metadataTestHooks.mockFontRegistry(async request => request.mode === 'list'
      ? { rows } : { results: { 'Replay-Bold': rows } }));
    const [first, second] = await replay('fonts:add-installed', id, { families: ['Replay'] });
    assert.equal(first.choices.length, 1);
    assert.deepEqual(second.choices, first.choices);
    const choice = first.choices[0].options.find(item => item.version === 'Version 2.000');
    const results = await replay('fonts:choose-installed-copy', id, choice.id);
    assert.equal(results.filter(r => r.success).length, 1);
    const review = await callIpcRaw('projects:prepare-package-review', id);
    assert.equal(review.fonts.rows.length, 1);
    assert.equal(review.fonts.rows[0].faces[0].version, choice.version);
    const [otherFamily, sameFamily] = await Promise.all([
      callIpcRaw('fonts:add-installed', id, { families: ['Unregistered'] }),
      callIpcRaw('fonts:add-installed', id, { families: ['Replay'] }),
    ]);
    assert.deepEqual(otherFamily.choices, []);
    assert.equal(sameFamily.choices.length, 1);
  });

  replayTest('installed font retries on a paused project get a fresh lookup after another watch starts', async t => {
    const { id } = await fixture();
    const request = { families: ['Replay'] };
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let lookups = 0;
    t.after(metadataTestHooks.mockFontRegistry(async query => {
      if (query.mode !== 'list') return { results: {} };
      if (++lookups === 1) await held;
      return { rows: [] };
    }));
    const old = callIpcRaw('fonts:add-installed', id, request);
    assert.equal(lookups, 1);
    const other = await createProject('Other');
    assert.equal(other.status, 'watching');
    assert.equal((await getProject(id)).status, 'paused');
    const retries = replay('fonts:add-installed', id, request);
    release();
    assert.equal((await old).error, 'font_operation_stale');
    const [first, second] = await retries;
    assert.equal(lookups, 2);
    assert.equal(first.success, true);
    assert.deepEqual(second, first);
  });

  replayTest('one Figma connect verifies and stores once, and disconnect removes it once', async t => {
    const { FigmaParser } = require('../parsers/figma');
    let verified = 0, saved = 0, deleted = 0;
    class SyntheticConnection extends FigmaParser {
      async verifyTokenCandidate() { verified++; return { valid: true }; }
      async storeToken() { saved++; return true; }
      async deleteToken() { deleted++; return deleted === 1; }
    }
    setStub('./parsers/figma', () => ({ FigmaParser: SyntheticConnection }));
    t.after(() => STUBS.delete('./parsers/figma'));
    const connected = await replay('figma:connect', 'synthetic');
    const disconnected = await replay('figma:disconnect');
    assert.deepEqual({ verified, saved, deleted }, { verified: 1, saved: 1, deleted: 1 });
    assert.ok([...connected, ...disconnected].every(r => r.success));
  });

  replayTest('repeating a link save does not supersede its own page lock check', async t => {
    const { id } = await fixture();
    const { FigmaParser } = require('../parsers/figma');
    let checks = 0;
    class SyntheticLink extends FigmaParser {
      async getStoredToken() { return 'synthetic'; }
      async validateTrackedFileScope(fileKey, scope) {
        checks++;
        return { valid: true, scope: { scopeMode: scope.scopeMode, lockStatus: 'locked',
          lockedPageId: scope.requestedPageId, lockedPageName: 'One' } };
      }
    }
    setStub('./parsers/figma', () => ({ FigmaParser: SyntheticLink }));
    t.after(() => STUBS.delete('./parsers/figma'));
    const results = await replay('projects:set-figma-link', id, {
      action: 'replace', url: 'https://www.figma.com/file/Synthetic/Design?page-id=1%3A1', scopeMode: 'current-page',
    });
    assert.equal(checks, 1);
    assert.ok(results.every(r => r.success));
    assert.deepEqual((await getProject(id)).figmaTrackedFiles.map(f => f.requestedPageId), ['1:1']);
  });

  for (const trigger of ['figma:scan-project', 'figma:scan-now', 'poll']) {
    replayTest('duplicate ' + trigger + ' delivers one first import', async () => {
      const { projectId, fileKey, activationToken } = await createSyntheticFigmaScanProject('First import');
      let scans = 0;
      const scan = () => {
        scans++;
        return makeSyntheticFigmaScan(fileKey, [makeSyntheticFigmaAsset(fileKey, 'first')]);
      };
      await withSyntheticFigmaScans([scan, scan], async () => syntheticFigmaAssetResponse(), async () => {
        if (trigger === 'poll') await twice(() => metadataTestHooks.runFigmaPoll(projectId, activationToken));
        else if (trigger === 'figma:scan-project') await replay('figma:scan-project', projectId);
        else await replay('figma:scan-now');
      });
      assert.equal(scans, 1);
      const files = (await getProject(projectId)).files.filter(f => f.source === 'figma-auto');
      assert.deepEqual(files.map(f => f.figmaAssetIdentity), ['synthetic-image-first']);
    });
  }

  replayTest('two hydration jobs download a deferred Figma image once', async () => {
    const { projectId, fileKey } = await createSyntheticFigmaScanProject('Hydration');
    const scan = makeSyntheticFigmaScan(fileKey, [makeSyntheticFigmaAsset(fileKey, 'deferred')]);
    let downloads = 0;
    await withSyntheticFigmaScans([scan], async () => {
      downloads++;
      return syntheticFigmaAssetResponse();
    }, async () => {
      await callIpcRaw('figma:scan-project', projectId);
      const project = await getProject(projectId);
      assert.equal(project.files[0].figmaBytesDeferred, true);
      assert.equal(downloads, 0);
      assert.equal((await callIpc('projects:set-existing-assets-decision', projectId, 'include')).success, true);
      const results = await twice(() => metadataTestHooks.continuePackageThroughFigmaHydration(projectId));
      assert.deepEqual(results, [null, null]);
    });
    assert.equal(downloads, 1);
    const files = (await getProject(projectId)).files;
    assert.equal(files.length, 1);
    assert.equal(fs.readFileSync(files[0].path, 'utf8'), 'synthetic Figma image bytes');
  });

  replayTest('two inactivity ticks open one reminder, then keep watching and pause are repeatable', async () => {
    const { id } = await fixture({ watching: true, image: true });
    metadataTestHooks.startInactivityChecker();
    const tick = () => runTrackedIntervalCallbacksForDelay(60000);
    await twice(tick, Date.now() + 3 * 60 * 60 * 1000);
    assert.equal(testMessageBoxes.length, 1);
    await replay('inactivity:keep-watching', id);
    await tick();
    assert.equal(testMessageBoxes.length, 1);
    assert.equal((await getProject(id)).status, 'watching');
    await replay('inactivity:pause', id);
    assert.equal((await getProject(id)).status, 'paused');
  });

  replayTest('startup repair retains one watcher and completes pending import work once', async () => {
    const { id } = await fixture();
    const latest = await createProject('Latest');
    const older = storeInstance.data.projects.find(p => p.id === id);
    older.status = 'watching';
    older.watchStartedAt = latest.watchStartedAt - 1000;
    older.figmaFirstImportEffectsPendingAt = Date.now();
    const survivors = await twice(() => metadataTestHooks.repairPersistedWatchingProjects());
    assert.deepEqual(survivors.map(p => p.id), [latest.id, latest.id]);
    assert.equal((await getProject(id)).status, 'paused');
    assert.deepEqual(await twice(() => metadataTestHooks.recoverFigmaFirstImportEffectsAtStartup()), [1, 0]);
    assert.equal((await getProject(id)).figmaFirstImportEffectsPendingAt, undefined);
  });

  replayTest('duplicate cache sweeps remove only an orphan and one discarded Figma download', async () => {
    const { id } = await fixture();
    const dir = path.join(TEST_HOME, '.crate', 'figma-assets');
    const orphan = 'ab123456-1234-4234-8234-123456789abc';
    const create = (owner, name) => {
      fs.mkdirSync(path.join(dir, owner), { recursive: true, mode: 0o700 });
      const file = path.join(dir, owner, name);
      fs.writeFileSync(file, 'synthetic', { mode: 0o600 });
      return file;
    };
    const live = create(id, 'keep.png');
    const stale = create(id, 'stale.png');
    const unused = create(orphan, 'orphan.png');
    await setProjectFiles(id, { files: [makePendingFile(live, 'manual-browse')] });
    const clean = await twice(() => metadataTestHooks.scheduleProjectCacheCleanup({ removeOrphans: true }));
    assert.deepEqual(clean, [true, true]);
    assert.equal(fs.existsSync(unused), false);
    assert.equal(fs.existsSync(stale), true);
    const jobs = await twice(() => metadataTestHooks.scheduleFigmaUnlinkCleanup(id, [live, stale]));
    const results = await Promise.all(jobs.map(job => job.done.promise));
    assert.ok(results.every(r => r.removed === 1 && r.kept === 1));
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.readFileSync(live, 'utf8'), 'synthetic');
  });

  for (const channel of ['inventory', 'spotlight']) {
    replayTest('replaying the ' + channel + ' job admits one pending file in SQLite', () =>
      withActiveWatchTestStore('Watch', ['known.png'], async ({ id, token, db, write }) => {
        const handles = [];
        const poll = installActiveWatchInventory(id, token, handles);
        await poll.inventory();
        const image = write('Desktop/known', 'new.png');
        handles.push(image);
        await twice(poll[channel]);
        await metadataTestHooks.waitForWatcherIdle(id);
        assert.deepEqual(db.getProjectById(id).pendingFiles.map(f => f.path), [image]);
      }));
  }

  replayTest('two live app polls keep one set of project rows', async () => {
    const { id, file } = await fixture({ watching: true, image: true });
    const token = metadataTestHooks.getActiveWatchingActivationToken(id);
    await twice(() => metadataTestHooks.pollPsForProject(id, token));
    await metadataTestHooks.waitForWatcherIdle(id);
    const project = await getProject(id);
    assert.deepEqual(project.files.map(f => f.path), [file]);
    assert.equal(getLatestLiveAppStatus(project).pollFired, true);
  });

  replayTest('read paths that normalize stored rows or populate caches also tolerate replay', async t => {
    const { id } = await fixture({ image: true });
    t.after(metadataTestHooks.mockFontRegistry(async () => ({ rows: [] })));
    testNativeFileVisualImage = createTestNativeImage(64);
    const [workspace] = await replay('projects:get-asset-workspace', id);
    const [row] = workspace.files;
    const visuals = await replay('projects:get-file-visual', id, row.visualIdentity, row.visualRevision);
    assert.deepEqual(visuals.map(v => v.kind), ['thumbnail', 'thumbnail']);
    for (const [channel, ...args] of [
      ['projects:get-all'], ['projects:get-all-summary'], ['projects:get-one', id],
      ['projects:get-files', id], ['account:get'], ['settings:get'],
      ['figma:status'], ['figma:project-assets', id], ['fonts:list-installed', id],
      ['v2:supported-extensions'],
    ]) {
      const [first, second] = await replay(channel, ...args);
      assert.ok(first && !first.error, channel);
      assert.deepEqual(second, first, channel);
    }
    assert.equal((await getProject(id)).files.length, 1);
  });

  // New registrations must get a real fixture. A filtered run intentionally
  // dispatches only part of the inventory.
  if (!process.execArgv.some(arg => /^--test-(name-pattern|skip-pattern|only)/.test(arg))) {
    replayTest('every registered IPC handler received two deliveries', () => {
      assert.deepEqual([...replayed].sort(), [...ipcHandlers.keys()].sort());
    });
  }
}
