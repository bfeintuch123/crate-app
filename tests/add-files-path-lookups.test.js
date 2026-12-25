'use strict';

// Adding many files at once records a choice for each new working file. Every
// key that takes costs a path lookup on disk, so these pin how many are made,
// and that sharing them changes no answer.
const test = require('node:test');
const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

function section(start, end) {
  const from = main.indexOf(start);
  const to = main.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `main.js no longer has ${start} before ${end}`);
  return main.slice(from, to);
}

function load() {
  const lookups = [];
  const context = vm.createContext({
    crypto, path, Map, Set, Object, Array, Number,
    SCAN_ON_OPEN_EXTENSIONS: new Set(['.ai', '.psd', '.indd']),
    isWorkingSourceFile: file => file.role !== 'asset',
    normalizeTrackedFilePath(filePath) {
      lookups.push(filePath);
      return typeof filePath === 'string' ? filePath.toLowerCase() : '';
    },
    getTrackedFileDedupKey: file => context.normalizeTrackedFilePath(file.path),
    getWorkingSourceSelection(project, file, key = context.getAssetBaselineSourceRecoveryRouteKey(project, file)) {
      return project.workingSourceSelections?.[key] || { state: 'selected' };
    },
  });
  vm.runInContext([
    section('function getNormalizedPathSet(', '// `dedupKeyOf` lets a caller'),
    section('function isAcceptedProjectFilePath(', 'function getFileCaptureSource('),
    section('function getAssetBaselineSourceRecoveryRouteKey(', '// Working-source intent is separate'),
    section('function noteWorkingFileChoiceAdmission(', 'function getWorkingFileChoiceRecoveryRevision('),
  ].join('\n'), context);
  return { context, lookups };
}

const row = (name, extra = {}) => ({ path: `/work/${name}`, ...extra });

test('recording a choice looks up each project file once, however many choices are waiting', () => {
  const { context, lookups } = load();
  const project = { id: 'p', files: [] };
  for (let index = 0; index < 60; index += 1) {
    const file = row(`source-${index}.ai`);
    lookups.length = 0;
    context.noteWorkingFileChoiceAdmission(project, file, 'manual-browse');
    assert.equal(lookups.length, project.files.length + 1, `adding file ${index + 1}`);
    project.files.push(file);
  }
  const records = Object.values(project.workingFileChoices.records);
  assert.equal(records.length, 59, 'the first file has nothing to choose between');
  assert.deepEqual(records.map(record => record.priorKeys.length), Array.from({ length: 59 }, (_, index) => index + 1));
  const obligations = context.getWorkingFileChoiceObligations(project);
  assert.equal(obligations.invalid, false);
  assert.equal(obligations.pending.length, 59);
});

test('handing over the row keys gives the same obligations as computing them', () => {
  const { context } = load();
  const project = { id: 'p', files: [row('a.ai')] };
  for (const name of ['b.ai', 'c.psd', 'd.indd']) {
    const file = row(name);
    context.noteWorkingFileChoiceAdmission(project, file, 'manual-browse');
    project.files.push(file);
  }
  const keyOf = file => context.getAssetBaselineSourceRecoveryRouteKey(project, file);
  project.workingSourceSelections = { [keyOf(row('c.psd'))]: { state: 'excluded' } };
  const compare = () => {
    const keys = new Map(project.files.map(file => [file, keyOf(file)]));
    const handedOver = JSON.stringify(context.getWorkingFileChoiceObligations(project, keys));
    assert.equal(handedOver, JSON.stringify(context.getWorkingFileChoiceObligations(project)));
    return JSON.parse(handedOver);
  };
  assert.deepEqual(compare().pending.map(([key]) => key), [keyOf(row('b.ai')), keyOf(row('d.indd'))]);

  project.files.push(row('B.AI')); // two rows for one file leave its choice without an owner
  assert.equal(compare().invalid, true);
});

test('a malformed earlier key is refused, also when a good one came before it', () => {
  const good = 'a'.repeat(64);
  for (const bad of ['A'.repeat(64), 'a'.repeat(63), `${good}\n`, '', null, 7, [good]]) {
    const { context } = load();
    const project = { id: 'p', files: [row('a.ai'), row('b.ai')] };
    const key = context.getAssetBaselineSourceRecoveryRouteKey(project, project.files[1]);
    const record = { version: 1, id: 'one', priorKeys: [good], route: 'manual-browse', acknowledged: false };
    project.workingFileChoices = { version: 1, records: { [key]: record } };
    assert.equal(context.getWorkingFileChoiceObligations(project).invalid, false);
    record.priorKeys = [good, bad];
    assert.equal(context.getWorkingFileChoiceObligations(project).invalid, true, JSON.stringify(bad));
  }
  const { context } = load();
  const project = { id: 'p', files: [row('b.ai')] };
  const key = context.getAssetBaselineSourceRecoveryRouteKey(project, project.files[0]);
  for (const priorKeys of [[good, good], [key]]) { // repeated, or naming the file itself
    project.workingFileChoices = { version: 1, records: { [key]: { version: 1, id: 'one', priorKeys, route: 'r', acknowledged: false } } };
    assert.equal(context.getWorkingFileChoiceObligations(project).invalid, true);
  }
});

test('the accepted-path check stops at its match, and a watcher pass still collects every row', () => {
  const { context, lookups } = load();
  const project = { files: [row('a.ai'), row('b.ai'), null, row('c.ai')] };
  assert.equal(context.isAcceptedProjectFilePath(project, '/work/B.ai'), true);
  assert.deepEqual(lookups, ['/work/B.ai', '/work/a.ai', '/work/b.ai']);
  assert.equal(context.isAcceptedProjectFilePath(project, '/work/missing.ai'), false);
  for (const none of [null, {}, { files: 'no' }]) assert.equal(context.isAcceptedProjectFilePath(none, '/work/a.ai'), false);
  assert.equal(context.isAcceptedProjectFilePath(project, ''), false);

  lookups.length = 0;
  assert.equal(context.isAcceptedProjectFilePath(project, '/work/a.ai', new Map()), true);
  assert.equal(lookups.length, 5);
});
