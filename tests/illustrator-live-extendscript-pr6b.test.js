'use strict';

// Use the existing simulated Electron/store harness and its cleanup hooks.
// Only the JSX runs in a VM. AppleScript and the Adobe DOM are simulated.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const test = require('node:test');
const assert = require('./bounded-assert');

const filename = path.join(__dirname, 'provenance-dual-write.test.js');
let harness = fs.readFileSync(filename, 'utf8');
function replaceOnce(before, after) {
  assert.equal(harness.split(before).length, 2, 'harness anchor drift ' + before);
  harness = harness.replace(before, after);
}
replaceOnce("const test = require('node:test');", "const test = new Proxy(require('node:test'), { apply() {} });");
replaceOnce('  isLsofPollInProgress(projectId) {', `
  buildIllustratorActiveSessionScripts, parseIllustratorActiveSessionOutput, getIllustratorSnapshotFailureReason,
  normalizeIllustratorHfsPath, normalizeIllustratorEvidencePath, normalizeTrackedFilePath,
  getIllustratorScopedProjectView, illustratorActivationScopes, reviseIllustratorActivationScope,
  collectIllustratorScopedHiddenPathsForProof, recordPendingFileDecision,
  watchingActivationTokens, currentSessionFilesystemEvidenceByProject, withRealpathTurnMemo,
  isLsofPollInProgress(projectId) {`);
const compiled = new Module(filename, module);
compiled.filename = filename;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\nmodule.exports = { api: metadataTestHooks, store: storeInstance, home: TEST_HOME, callIpcRaw };', filename);
const { api, store, home, callIpcRaw } = compiled.exports;
const { getIllustratorScopedProjectView: view, normalizeTrackedFilePath: normalize } = api;
const scriptPath = name => '/tmp/A "quote" and \\ backslash/' + name;
const scripts = api.buildIllustratorActiveSessionScripts({ resolveScriptPath: scriptPath });
const entry = scripts['crate-ai-active-session.applescript'];
const jsx = scripts['crate-ai-fsName.jsx'];
const failure = activeState => api.getIllustratorSnapshotFailureReason({ running: true, activeState });
const folder = fsName => ({ fsName, toString: () => fsName });
const document = (name, links = [], parent = '/Synthetic') => ({
  name, path: folder(parent), fullName: { fsName: parent + '/' + name, exists: true }, saved: false,
  placedItems: links.map(fsName => ({ file: { fsName } })),
});

function poll(documents, fallback) {
  const app = { documents, activeDocument: documents[0] };
  const result = vm.runInNewContext(jsx, { app }, { timeout: 1000 });
  return api.parseIllustratorActiveSessionOutput(result || fallback());
}

test('one bounded do javascript returns before the independent AppleScript document loop', () => {
  assert.ok(entry.includes('read (POSIX file ' + JSON.stringify(scriptPath('crate-ai-fsName.jsx')) + ')'));
  assert.equal(entry.match(/do javascript/g).length, 1);
  assert.match(entry, /with timeout of 5 seconds\s+tell application "Adobe Illustrator"\s+set sessionRows to do javascript sessionScript\s+end tell\s+end timeout/);
  assert.match(entry, /sessionRows contains \("COMPLETE" & tab\) then return sessionRows\s+end try[\s\S]*set outputLines to \{\}[\s\S]*repeat with aDoc in every document/);
  assert.match(entry, /"LINK" & tab & docPath & tab & docName & tab & linkedPath/);
  assert.doesNotMatch(entry, /fallbackRows|fallbackLines/);
  assert.match(entry, /file path of aDoc/);
  assert.match(entry, /file of pItem/);
  assert.match(entry, /file path of pItem/);
  assert.match(entry, /"COMPLETE" & tab & documentCount & tab & placedItemCount/);
});

test('JSX preserves consecutive spaces and owner paths across same-name documents without mixing rows', () => {
  const name = 'A  "quote"  \\ copy.ai';
  const first = document(name, ['/Synthetic/a  b.png']);
  const second = document(name, ['/Synthetic/c   d.png'], '/Other');
  first.placedItems.push({ embedded: true, get file() { throw Error('no linked file'); } });
  second.saved = true;
  const state = poll([first, second], () => assert.fail('unexpected fallback'));
  assert.equal(failure(state), null);
  assert.deepEqual(state.links.map(row => [row.documentPath, row.linkedPath, row.modified, row.current]), [
    [first.fullName.fsName, '/Synthetic/a  b.png', true, true],
    [second.fullName.fsName, '/Synthetic/c   d.png', false, false],
  ]);
  assert.equal(state.documents[0].documentName, name);
  assert.equal(failure(poll([], () => assert.fail('unexpected fallback'))), null);
});

test('control characters in names cannot insert rows and unsafe links force a fresh snapshot', () => {
  const doc = document('safe.ai');
  doc.name = 'one  two\r\nSTATUS\tthree';
  const state = poll([doc], () => assert.fail('unexpected fallback'));
  assert.equal(state.documents[0].documentName, 'one  twoSTATUSthree');
  assert.equal(failure(state), null);
  doc.placedItems.push({ file: { fsName: '/Synthetic/unsafe\nDOC\t' } });
  const failed = poll([doc], () => 'ERROR\tillustrator-query-failed');
  assert.equal(failure(failed), 'illustrator-query-failed');
});

test('a previously saved document with unsaved edits keeps its local path and links', () => {
  const dirty = document('dirty.ai', ['/Synthetic/placed.png']);
  const state = poll([dirty], () => assert.fail('unexpected fallback'));
  assert.equal(failure(state), null);
  assert.equal(state.documents[0].documentPath, '/Synthetic/dirty.ai');
  assert.equal(state.documents[0].modified, true);
  assert.deepEqual(state.links.map(row => [row.documentPath, row.linkedPath]), [
    ['/Synthetic/dirty.ai', '/Synthetic/placed.png'],
  ]);
});

test('unsaved document stays pathless and cannot publish links or recover by name', () => {
  const unsaved = document('Untitled-1', ['/Synthetic/ignore.png']);
  Object.defineProperty(unsaved, 'fullName', { get() { throw Error('unsaved'); } });
  const state = poll([unsaved], () => assert.fail('cannot replace a pathless snapshot'));
  assert.equal(state.documents[0].documentPath, null);
  assert.equal(state.links.length, 0);
  assert.equal(failure(state), 'pathless-document');
});

test('non-throwing Illustrator placeholders and mismatched parents fail closed without links', () => {
  for (const [parent, fsName, exists] of [
    [folder(''), '/Untitled-1', false],
    [folder(''), '/Untitled-1', true],
    [{ fsName: '/Synthetic', toString: () => '' }, '/Synthetic/Untitled-1', true],
    [folder('/Synthetic'), '/Synthetic/Untitled-1', false],
    [folder('/Synthetic'), '/Synthetic-other/Untitled-1', true],
    [folder('/'), '/', true],
  ]) {
    const doc = document('Untitled-1', ['/Synthetic/ignore.png']);
    doc.path = parent;
    doc.fullName = { fsName, exists };
    const state = poll([doc], () => assert.fail('cannot replace a pathless snapshot'));
    assert.equal(state.documents[0].documentPath, null, fsName);
    assert.equal(state.links.length, 0, fsName);
    assert.equal(failure(state), 'pathless-document', fsName);
  }
});

test('missing, throwing or unlinked items discard the entire partial primary result', () => {
  for (const item of [{}, { file: null }, { file: { fsName: '' } },
    { get file() { throw Error('unlinked'); } }]) {
    const doc = document('Primary.ai', ['/Synthetic/partial.png']);
    doc.placedItems.push(item);
    let calls = 0;
    const state = poll([doc], () => {
      calls++;
      return 'DOC\t/Synthetic/F.ai\tF.ai\tfalse\ttrue\nLINK\t/Synthetic/F.ai\tF.ai\t/Synthetic/F.png\tfalse\ttrue\nCOMPLETE\t1\t1';
    });
    assert.equal(calls, 1);
    assert.equal(failure(state), null);
    assert.deepEqual(state.links.map(row => row.documentPath), ['/Synthetic/F.ai']);
  }
});

test('HFS converts literal slashes, retains offline volume identity and rejects unsafe components', () => {
  const hfs = value => api.normalizeIllustratorHfsPath(value).path;
  assert.equal(hfs('Offline Disk:Art/Print:A  B.ai'), '/Volumes/Offline Disk/Art:Print/A  B.ai');
  assert.equal(hfs('Offline Disk:etc:hosts'), '/Volumes/Offline Disk/etc/hosts');
  assert.equal(hfs('Macintosh HD:' + home.slice(1).replaceAll('/', ':')), home);
  for (const bad of [':relative', 'Disk::a', 'Disk:a::', '..:a', 'Disk:..:a', 'Disk:.:a', 'Disk:\0a',
    'Disk:a\t', 'Disk:\nb', 'Disk:a\x7f', 'Disk:' + 'a'.repeat(4096), 'https://example.test/file']) {
    assert.equal(hfs(bad), null);
  }
  for (const bad of ['/Users/../etc', 'file:///Users/%2e%2e/etc', 'file:///tmp/A%09B', 'Offline:../etc']) {
    assert.equal(api.normalizeIllustratorEvidencePath(bad, true).path, null);
  }
  const parsed = api.parseIllustratorActiveSessionOutput('DOC\tOffline:Art/One.ai\tOne.ai\ttrue\ttrue\nCOMPLETE\t1\t0');
  assert.equal(parsed.documents[0].documentPath, '/Volumes/Offline/Art:One.ai');
  assert.equal(api.normalizeIllustratorEvidencePath('Offline:Art/One.ai').path, null, 'legacy InDesign parsing');
});

function fixture(t) {
  const project = { id: 'synthetic-6b', status: 'watching', watchSessionId: 'live',
    files: [{ path: '/Synthetic/Kept.ai', source: 'manual-browse' }], pendingFiles: [] };
  const scope = { status: 'ready', revision: 1, activationToken: 1,
    baselineDocumentPaths: new Set(['/synthetic/hidden.ai']), excludedLinkedPaths: new Set(),
    allowedLinkedPaths: new Set(), admittedDocumentPaths: new Set() };
  api.illustratorActivationScopes.set(project.id, scope);
  t.after(() => {
    api.illustratorActivationScopes.delete(project.id);
    api.currentSessionFilesystemEvidenceByProject.delete(project.id);
    api.watchingActivationTokens.delete(project.id);
  });
  return { project, scope };
}

test('memo hits for unchanged inputs and invalidates on scope revision, identity, status and set edits', t => {
  const { project, scope } = fixture(t);
  let last = view(project);
  assert.notEqual(last, project);
  assert.equal(view(project, normalize), last);
  assert.notEqual(view(structuredClone(project)), last);
  function change(edit) {
    edit();
    const current = view(project);
    assert.notEqual(current, last);
    assert.equal(view(project), current);
    last = current;
  }
  change(() => scope.revision++);
  change(() => { scope.status = 'failed-closed'; });
  for (const set of [scope.baselineDocumentPaths, scope.allowedLinkedPaths, scope.excludedLinkedPaths, scope.admittedDocumentPaths]) {
    change(() => set.add('/synthetic/x'));
    change(() => { set.delete('/synthetic/x'); set.add('/synthetic/y'); });
  }
  change(() => api.illustratorActivationScopes.set(project.id, { ...scope }));
  change(() => api.reviseIllustratorActivationScope(project.id, api.illustratorActivationScopes.get(project.id),
    next => { next.status = 'ready'; }));
  change(() => api.illustratorActivationScopes.delete(project.id));
  assert.equal(last, project);
});

test('nested input edits, replaced rows, pending sessions and mutations of returned projections invalidate', t => {
  const { project } = fixture(t);
  const first = view(project);
  first.files[0].path = '/Synthetic/poison.ai';
  assert.equal(view(project).files[0].path, '/Synthetic/Kept.ai');
  const previous = view(project);
  project.files[0] = { ...project.files[0] };
  assert.notEqual(view(project), previous);
  const beforeReplacement = view(project);
  project.files = [...project.files];
  assert.notEqual(view(project), beforeReplacement);
  project.files[0].path = '/Synthetic/Other.ai';
  project.metadata = { labels: ['one'] };
  assert.equal(view(project).files[0].path, '/Synthetic/Other.ai');
  project.metadata.labels[0] = 'two';
  assert.deepEqual(view(project).metadata.labels, ['two']);
  project.pendingFiles.push({ path: '/Synthetic/A.png', source: 'ps-poll', captureSessionId: 'live' });
  assert.equal(view(project).pendingFiles.length, 1);
  project.pendingFiles[0].captureSessionId = 'old';
  assert.equal(view(project).pendingFiles.length, 0);
  project.watchSessionId = 'old';
  assert.equal(view(project).pendingFiles.length, 1);
  project.pendingFiles = [];
  project.files.splice(0, 1);
  assert.deepEqual(view(project).files, []);
  assert.deepEqual(view(project).pendingFiles, []);
});

test('failed readings recompute accepted owner visibility and external trust inputs', t => {
  const { project, scope } = fixture(t);
  scope.status = 'failed-closed';
  const link = { path: '/Synthetic/Asset.png', source: 'ai-linked', dependencyOwners: [project.files[0].path] };
  project.files.push(link);
  assert.equal(view(project).files.length, 2);
  scope.status = 'ready';
  assert.equal(view(project).files.length, 1);
  scope.status = 'recovering-explicit';
  assert.equal(view(project).files.length, 2);
  link.dependencyOwners[0] = '/Synthetic/Foreign.ai';
  assert.equal(view(project).files.length, 1);
  link.dependencyOwners[0] = project.files[0].path;
  assert.equal(view(project).files.length, 2);
  const previous = store.get('quickPackageOutputPaths', []);
  t.after(() => store.set('quickPackageOutputPaths', previous));
  store.set('quickPackageOutputPaths', ['/Synthetic']);
  assert.equal(view(project).files.length, 1);
  store.set('quickPackageOutputPaths', previous);
  const before = view(project);
  api.watchingActivationTokens.set(project.id, 2);
  assert.notEqual(view(project), before);
  const evidence = new Map();
  api.currentSessionFilesystemEvidenceByProject.set(project.id, evidence);
  const after = view(project);
  evidence.set('synthetic', 2);
  assert.notEqual(view(project), after);
});

test('custom and nested path resolvers bypass reuse, and symlink retargeting invalidates a cached view', t => {
  const { project, scope } = fixture(t);
  const alias = path.join(home, 'alias.ai');
  const target = path.join(home, 'target.ai');
  fs.writeFileSync(target, '');
  fs.symlinkSync(target, alias);
  scope.baselineDocumentPaths.add(normalize(target));
  project.metadata = { path: alias };
  const first = view(project);
  assert.equal(first.metadata, undefined);
  assert.equal(view(project), first);
  let calls = 0;
  const override = raw => { calls++; return normalize(raw); };
  assert.notEqual(view(project, override), view(project, override));
  assert.ok(calls >= 2);
  assert.notEqual(api.withRealpathTurnMemo(() => view(project)), first);
  fs.unlinkSync(alias);
  fs.writeFileSync(alias, '');
  assert.equal(view(project).metadata.path, alias);
});

// Count reads of unrelated history without relying on elapsed time. An empty
// hidden set keeps unrelated graph filtering out of the count.
function countHistoryVisits(project, scope, length = 1) {
  scope.baselineDocumentPaths.clear();
  let visits = 0;
  project.provenance = { observations: Array.from({ length }, () => ({
    get objectNodeId() { visits++; return 'unrelated'; },
  })) };
  return () => visits;
}

test('a matching watch session skips history only for display, including while paused', t => {
  const { project, scope } = fixture(t);
  const visits = countHistoryVisits(project, scope);
  project.watchStartedAt = 10;
  project.watchSessionId = ' live';
  const row = { path: '/Synthetic/Current.png', source: 'indd-poll', captureSessionId: 'live ', addedAt: 5 };
  project.pendingFiles.push(row);
  for (const status of ['watching', 'paused']) {
    project.status = status;
    assert.deepEqual(view(project).pendingFiles, [row]);
  }
  // A resolver populated before the view still needs the per-turn alias check.
  const resolved = new Map([project.files[0], row].map(file => [file.path, normalize(file.path)]));
  const lookup = t.mock.method(fs.realpathSync, 'native');
  assert.deepEqual(view(project, raw => resolved.get(raw)).pendingFiles, [row]);
  assert.equal(lookup.mock.calls.filter(call => call.arguments[0] === row.path).length, 1);
  t.mock.restoreAll();
  assert.equal(visits(), 0);
  assert.equal(api.collectIllustratorScopedHiddenPathsForProof(project, scope).size, 0);
  assert.equal(visits(), 1);
  project.watchSessionId = row.captureSessionId = ' ';
  assert.deepEqual(view(project).pendingFiles, [], 'blank IDs still use the legacy date');
});

test('display keeps explicit and accepted rows from earlier sessions and checks legacy dates', t => {
  const { project, scope } = fixture(t);
  project.watchStartedAt = 10;
  function add(name, fields) {
    const row = { name, path: '/Synthetic/' + name, source: 'ai-linked', captureSessionId: 'old', ...fields };
    project.pendingFiles.push(row);
    scope.allowedLinkedPaths.add(normalize(row.path));
    return row;
  }
  add('stale.png', { addedAt: 20 });
  add('manual.png', { source: 'manual-browse' });
  add('flag.png', { acceptedPending: true });
  api.recordPendingFileDecision(project, add('accepted.png'), 'accepted');
  add('before.png', { captureSessionId: '', addedAt: 9 });
  add('start.png', { captureSessionId: null, addedAt: 10 });
  add('unknown.png', { captureSessionId: ' ', addedAt: 'unknown' });
  assert.deepEqual(view(project).pendingFiles.map(row => row.name),
    ['manual.png', 'flag.png', 'accepted.png', 'start.png', 'unknown.png']);
});

test('displaying 1,001 current Illustrator links visits no acceptance history', t => {
  const { project, scope } = fixture(t);
  const visits = countHistoryVisits(project, scope, 1001);
  scope.admittedDocumentPaths.add(normalize(project.files[0].path));
  for (let i = 0; i < 1000; i++) {
    project.files.push({ path: '/Synthetic/Artwork-' + i + '.png', source: 'manual-browse' });
  }
  for (let i = 0; i < 1001; i++) {
    const path = '/Synthetic/Link-' + i + '.png';
    project.pendingFiles.push({ path, source: 'ai-linked', captureSessionId: 'live' });
    scope.allowedLinkedPaths.add(normalize(path));
  }
  const expected = project.pendingFiles.map(row => row.path);
  assert.deepEqual(view(project).pendingFiles.map(row => row.path), expected);
  assert.equal(visits(), 0);
});

for (const channel of ['projects:get-all', 'projects:get-all-summary']) {
  test(channel + ' keeps an existing asset when its working file alias moves during display', async t => {
    const { project, scope } = fixture(t);
    scope.baselineDocumentPaths.clear();
    const [owner] = project.files;
    const placed = { path: '/Synthetic/Placed.ai', source: 'ai-linked' };
    const next = { path: '/Synthetic/Next.png', source: 'ai-linked' };
    const asset = { path: '/Synthetic/Asset.png', source: 'ai-linked', assetBaselineSourcePath: owner.path };
    project.files.push(placed, next, asset);
    scope.admittedDocumentPaths.add(normalize(placed.path));
    scope.allowedLinkedPaths.add(normalize(next.path));
    scope.allowedLinkedPaths.add(normalize(asset.path));
    store.set('projects', [project]);

    // The list read resolves stored paths during deduplication. Move the alias
    // on the next link's second lookup, after checking the placed document.
    const native = fs.realpathSync.native;
    let nextReads = 0;
    const owners = [];
    t.mock.method(fs.realpathSync, 'native', raw => {
      if (raw === next.path) nextReads++;
      if (raw !== owner.path) return native(raw);
      const target = nextReads < 2 ? '/Synthetic/First.ai' : '/Synthetic/Second.ai';
      owners.push(target);
      return target;
    });
    const expected = project.files.map(file => file.path);
    const read = async () => (await callIpcRaw(channel))[0].files.map(file => file.path);
    assert.deepEqual(await read(), expected);
    assert.equal(nextReads, 2);
    assert.deepEqual(owners, ['/Synthetic/First.ai', '/Synthetic/First.ai']);
    assert.deepEqual(await read(), expected);
    assert.equal(owners.at(-1), '/Synthetic/Second.ai');
  });
}

test('a pending alias keeps the stored file check until it points to a new asset', t => {
  const { project, scope } = fixture(t);
  const visits = countHistoryVisits(project, scope);
  const alias = path.join(home, 'pending-alias.ai');
  const stored = path.join(home, 'stored.ai');
  const fresh = path.join(home, 'fresh.ai');
  for (const target of [stored, fresh]) {
    fs.writeFileSync(target, '');
    scope.allowedLinkedPaths.add(normalize(target));
  }
  project.files[0].path = stored;
  project.pendingFiles.push({ path: alias, source: 'ai-linked', captureSessionId: 'live' });
  fs.symlinkSync(stored, alias);
  assert.equal(view(project).pendingFiles.length, 1);
  assert.equal(visits(), 1);
  fs.unlinkSync(alias);
  fs.symlinkSync(fresh, alias);
  assert.equal(view(project).pendingFiles.length, 1);
  assert.equal(visits(), 1, 'no additional history scan for the new asset');
});

test('only a ready display with standard Sets skips history for an admitted document', t => {
  const { project, scope } = fixture(t);
  const visits = countHistoryVisits(project, scope);
  const row = { path: '/Synthetic/Doc.ai', source: 'app-opened', captureEvidence: { appFamily: 'illustrator' },
    captureSessionId: 'live' };
  project.pendingFiles.push(row);
  scope.admittedDocumentPaths.add(normalize(row.path));
  assert.deepEqual(view(project).pendingFiles, [row]);
  assert.equal(visits(), 0);
  assert.equal(api.collectIllustratorScopedHiddenPathsForProof(project, scope).size, 0);
  assert.equal(visits(), 2, 'proof still checks both session and scope authority');
  scope.status = 'initializing';
  assert.deepEqual(view(project).pendingFiles, [row]);
  assert.equal(visits(), 3);
  scope.status = 'ready';
  for (const key of ['allowedLinkedPaths', 'admittedDocumentPaths']) {
    const before = visits();
    scope[key].has = () => true;
    assert.deepEqual(view(project).pendingFiles, [row]);
    assert.equal(visits(), before + 1, key);
    delete scope[key].has;
  }
});

test('malformed scope sets preserve earlier acceptance and the original lookup errors', t => {
  const { project, scope } = fixture(t);
  scope.baselineDocumentPaths.clear();
  const row = { path: '/Synthetic/Link.png', source: 'ai-linked', captureSessionId: 'live' };
  project.pendingFiles.push(row);
  // Use the caller-supplied resolver so the cache snapshot does not inspect the malformed set.
  const read = () => view(project, raw => normalize(raw)).pendingFiles;
  const overridden = Object.defineProperty(new Set(), 'has', {
    get() { throw new TypeError('unexpected lookup'); },
  });
  for (const malformed of [null, {}, Object.create(Set.prototype), overridden]) {
    for (const key of ['allowedLinkedPaths', 'admittedDocumentPaths']) {
      scope[key] = malformed;
      row.acceptedPending = true;
      assert.deepEqual(read(), [row]);
      delete row.acceptedPending;
      assert.throws(read, TypeError);
      scope[key] = new Set();
    }
  }
  Object.defineProperty(scope, 'allowedLinkedPaths', { get() { throw new TypeError('unavailable'); } });
  row.acceptedPending = true;
  assert.deepEqual(read(), [row]);
  delete row.acceptedPending;
  assert.throws(read, TypeError);
});

test('proof still hides an alias that leaves the allowed set between session and scope checks', t => {
  const { project, scope } = fixture(t);
  scope.baselineDocumentPaths.clear();
  scope.allowedLinkedPaths.add('/synthetic/first.png');
  const row = { path: '/Synthetic/Alias.png', source: 'ai-linked', captureSessionId: 'live' };
  project.pendingFiles.push(row);
  project.provenance = { observations: [{}] };
  const native = fs.realpathSync.native;
  let reads = 0;
  t.mock.method(fs.realpathSync, 'native', raw => {
    if (raw !== row.path) return native(raw);
    return ++reads <= 2 ? '/Synthetic/First.png' : '/Synthetic/Second.png';
  });
  assert.deepEqual([...api.collectIllustratorScopedHiddenPathsForProof(project, scope)], ['/synthetic/first.png']);
  assert.equal(reads, 4);
});

test('a live link still needs its recorded baseline owner, and a scope miss still hides it', t => {
  const { project, scope } = fixture(t);
  const row = { path: '/Synthetic/Link.png', source: 'ai-linked', captureSessionId: 'live',
    assetBaselineSourcePath: '/Synthetic/Missing.ai' };
  project.pendingFiles.push(row);
  scope.allowedLinkedPaths.add(normalize(row.path));
  assert.deepEqual(view(project).pendingFiles, []);
  row.assetBaselineSourcePath = project.files[0].path;
  assert.deepEqual(view(project).pendingFiles, [row]);
  delete row.assetBaselineSourcePath;
  scope.allowedLinkedPaths.clear();
  assert.deepEqual(view(project).pendingFiles, []);
});
