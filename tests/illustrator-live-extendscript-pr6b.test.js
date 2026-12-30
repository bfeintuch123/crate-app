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
  watchingActivationTokens, currentSessionFilesystemEvidenceByProject, withRealpathTurnMemo,
  isLsofPollInProgress(projectId) {`);
const compiled = new Module(filename, module);
compiled.filename = filename;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(harness + '\nmodule.exports = { api: metadataTestHooks, store: storeInstance, home: TEST_HOME };', filename);
const { api, store, home } = compiled.exports;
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

test('manual photos keep their project and resolve distinct paths in current row order', t => {
  const { project, scope } = fixture(t);
  scope.baselineDocumentPaths.clear();
  const files = Array.from({ length: 8 }, (_, i) => ({
    path: `/Synthetic/Photo-${i}.png`, source: 'manual-browse',
  }));
  project.files = files;
  const lookup = t.mock.method(fs.realpathSync, 'native');
  const check = () => {
    lookup.mock.resetCalls();
    const rows = [...files];
    const result = view(project);
    assert.equal(result, project);
    assert.equal(result.files, files);
    assert.equal(files.length, rows.length);
    rows.forEach((row, i) => assert.equal(files[i], row));
    assert.deepEqual(lookup.mock.calls.map(call => call.arguments[0]), [...new Set(rows.map(row => row.path))]);
  };
  check();
  check();
  files[1].path = files[0].path;
  files.pop();
  files.reverse();
  check();
  api.illustratorActivationScopes.delete(project.id);
  check();
});

test('manual views preserve scope reads between a filtered view and reentry', t => {
  const { project, scope } = fixture(t);
  const hidden = scope.baselineDocumentPaths;
  project.metadata = { path: [...hidden][0] };
  assert.equal(view(project).metadata, undefined);
  scope.baselineDocumentPaths = new Set();
  assert.equal(view(project), project);

  // The prior snapshot is checked first. The projection must use the restored
  // hidden set when it builds the next view, even without a revision change.
  let reads = 0;
  Object.defineProperty(scope, 'baselineDocumentPaths', {
    configurable: true, get() { return ++reads === 1 ? new Set() : hidden; },
  });
  assert.equal(view(project).metadata, undefined);
  Object.defineProperty(scope, 'baselineDocumentPaths', { value: new Set() });
  Object.defineProperty(scope, 'baselineFlag', { get() { throw Error('scope unavailable'); } });
  assert.throws(() => view(project), /scope unavailable/);
});

test('a cached manual view rechecks aliases before the scope changes again', t => {
  const { project, scope } = fixture(t);
  const hidden = scope.baselineDocumentPaths;
  project.metadata = { path: [...hidden][0] };
  const empty = new Set();
  scope.baselineDocumentPaths = empty;
  assert.equal(view(project), project);
  let restored = false;
  Object.defineProperty(scope, 'baselineDocumentPaths', { get: () => restored ? hidden : empty });
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (file, ...args) => {
    restored = true;
    return native(file, ...args);
  });
  assert.equal(view(project), project);
  assert.equal(restored, true);
  assert.equal(view(project).metadata, undefined);
});

test('a manual view rechecks scope, pending rows and capture source after in-place changes', t => {
  const { project, scope } = fixture(t);
  const hidden = [...scope.baselineDocumentPaths][0];
  project.metadata = { path: hidden };
  const filtered = view(project);
  assert.equal(filtered.metadata, undefined);
  scope.baselineDocumentPaths.clear();
  assert.equal(view(project), project);
  scope.baselineDocumentPaths.add(hidden);
  const again = view(project);
  assert.notEqual(again, filtered);
  assert.equal(again.metadata, undefined);
  scope.baselineDocumentPaths.clear();
  scope.excludedLinkedPaths.add(hidden);
  assert.equal(view(project).metadata, undefined);
  scope.excludedLinkedPaths.clear();

  const photo = { path: '/Synthetic/Photo.png', source: 'manual-browse' };
  project.files.push(photo);
  assert.equal(view(project), project);
  photo.source = 'ai-linked';
  assert.deepEqual(view(project).files.map(file => file.path), ['/Synthetic/Kept.ai']);
  photo.source = 'manual-browse';
  assert.equal(view(project), project);
  project.pendingFiles.push({ path: '/Synthetic/Old.png', source: 'ai-linked', captureSessionId: 'old' });
  assert.deepEqual(view(project).pendingFiles, []);
  project.pendingFiles.pop();
  assert.equal(view(project), project);
});

test('manual views preserve caller path resolution and failed or incomplete scope handling', t => {
  const { project, scope } = fixture(t);
  scope.baselineDocumentPaths.clear();
  const raw = project.files[0].path;
  const resolved = [];
  view(project, value => { resolved.push(value); return normalize(value); });
  assert.deepEqual(resolved, [raw]);
  api.withRealpathTurnMemo(() => {
    view(project);
    assert.equal(normalize.turnMemo.has(raw), true);
  });
  const lookup = t.mock.method(fs.realpathSync, 'native');
  view(project, normalize);
  assert.ok(lookup.mock.callCount() > 0, 'explicit default resolver');
  for (const status of ['initializing', 'failed-closed', 'recovering-explicit']) {
    scope.status = status;
    lookup.mock.resetCalls();
    assert.equal(view(project), project);
    assert.ok(lookup.mock.callCount() > 0, status);
  }
});

test('manual views do not trust malformed lists or empty size hints', t => {
  const { project, scope } = fixture(t);
  const hidden = [...scope.baselineDocumentPaths][0];
  project.metadata = { path: hidden };
  Object.defineProperty(scope.baselineDocumentPaths, 'size', { value: 0 });
  assert.equal(view(project).metadata, undefined);
  scope.baselineDocumentPaths = { size: 0 };
  assert.throws(() => view(project), TypeError);
  scope.baselineDocumentPaths = new Set();
  assert.throws(() => view({ ...project, pendingFiles: { length: 0 } }), TypeError);
  const pendingFiles = Object.assign([], { [Symbol.iterator]: null });
  assert.throws(() => view({ ...project, pendingFiles }), TypeError);
  const file = { source: 'manual-browse', get path() { throw Error('unavailable'); } };
  assert.throws(() => view({ ...project, files: [file] }), /unavailable/);
});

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
