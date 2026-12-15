'use strict';

const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const test = require('node:test');
const {
  ProjectIpcDeltaBridge,
  applyProjectFileDelta,
  buildIndexedSnapshot,
  diffSnapshots,
  fingerprintItem,
} = require('../parsers/ipc-delta-bridge');

test('pure reorder carries an independent order and reuses the original rows', () => {
  const base = ['a', 'b', 'c'].map(fileId => ({ fileId }));
  const next = buildIndexedSnapshot([{ fileId: 'c' }, { fileId: 'a' }, { fileId: 'b' }]);
  const delta = diffSnapshots(buildIndexedSnapshot(base), next);
  assert.deepEqual(delta, {
    changed: true, added: [], updated: [], removed: [],
    orderChanged: true, order: ['id:c', 'id:a', 'id:b'], totalCount: 3,
  });
  assert.notEqual(delta.order, next.order);
  const result = applyProjectFileDelta(base, delta);
  assert.equal(result.length, 3);
  assert.equal(result[0], base[2]);
  assert.equal(result[1], base[0]);
  assert.equal(result[2], base[1]);
});

test('equal-length reorder with replacement, update and three occurrences of one key', () => {
  const first = { id: 'd', size: 1 };
  const second = { id: 'd', size: 2 };
  const third = { id: 'd', size: 3 };
  const keep = { id: 'keep' };
  const base = [first, { id: 'gone' }, second, third, keep];
  const added = { id: 'new' };
  const changed = { ...second, size: 20 };
  const next = [{ ...keep }, { ...first }, added, changed, { ...third }];
  const delta = diffSnapshots(buildIndexedSnapshot(base), buildIndexedSnapshot(next));
  assert.deepEqual(delta, {
    changed: true, orderChanged: true, totalCount: 5,
    added: [{ key: 'id:new', item: added }],
    updated: [{ key: 'id:d#2', item: changed }],
    removed: ['id:gone'],
    order: ['id:keep', 'id:d', 'id:new', 'id:d#2', 'id:d#3'],
  });
  const result = applyProjectFileDelta(base, delta);
  assert.deepEqual(result, next);
  [keep, first, added, changed, third].forEach((row, i) => assert.equal(result[i], row));
});

test('literal suffixes and generated duplicate keys use the same slots on apply', () => {
  const base = [{ id: 'x' }, { id: 'x#2' }, { id: 'x', size: 1 }];
  const next = [base[1], base[0], { id: 'x', size: 2 }];
  const delta = diffSnapshots(buildIndexedSnapshot(base), buildIndexedSnapshot(next));
  assert.deepEqual(delta.order, ['id:x#2', 'id:x', 'id:x#3']);
  assert.deepEqual(applyProjectFileDelta(base, delta), next);
});

test('live mutations advance revisions while equivalent SQLite-style clones stay quiet', () => {
  const bridge = new ProjectIpcDeltaBridge();
  const row = { id: 'a', revision: 1, size: 10, meta: { pages: [{ name: 'A' }] } };
  const tick = item => bridge.computeProjectUpdate('project', [item]);
  assert.equal(tick(row).revision, 1);
  assert.equal(tick(row).anyChanged, false);
  row.size++;
  const edit = tick(row);
  assert.equal(edit.revision, 2);
  assert.deepEqual(edit.filesDelta.updated, [{ key: 'id:a', item: row }]);
  assert.equal(edit.filesDelta.orderChanged, false);
  const clone = JSON.parse(JSON.stringify(row));
  assert.equal(tick(clone).anyChanged, false);
  clone.meta.pages[0].name = 'B';
  const nested = tick(clone);
  assert.equal(nested.revision, 3);
  assert.equal(nested.filesDelta.updated[0].item, clone);
  clone.meta.pages.push({ name: 'C' });
  assert.equal(tick(clone).revision, 4);
  delete clone.size;
  assert.equal(tick(clone).revision, 5);
  assert.equal(tick(clone).anyChanged, false);
  bridge.clearProject('project');
  assert.equal(tick(clone).revision, 1);
  bridge.clearAll();
  assert.equal(bridge.projectState.size, 0);
});

test('shallow freezing does not hide mutations in circular pending rows', () => {
  const bridge = new ProjectIpcDeltaBridge();
  const meta = { pages: [1, 2] };
  meta.self = meta;
  const row = Object.freeze({ id: 'p', meta });
  const tick = item => bridge.computeProjectUpdate('project', [], [item]);
  assert.equal(tick(row).revision, 1);
  assert.equal(tick(structuredClone(row)).anyChanged, false);
  meta.pages.reverse();
  const edit = tick(row);
  assert.equal(edit.revision, 2);
  assert.equal(edit.pendingDelta.updated[0].item, row);
  assert.equal(tick(row).anyChanged, false);
});

test('standalone snapshots retain the original fingerprint after live edits', () => {
  const row = { id: 'row', values: [1] };
  const expected = crypto.createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 16);
  const before = buildIndexedSnapshot([row]);
  row.values[0]++;
  assert.equal(before.entries.get('id:row').fp, expected);
  assert.notEqual(fingerprintItem(row), expected);
  const delta = diffSnapshots(before, buildIndexedSnapshot([row]));
  assert.deepEqual(delta.updated, [{ key: 'id:row', item: row }]);
});

test('5,000 unchanged rows plus one addition avoid per-row hashing and serialization', t => {
  const bridge = new ProjectIpcDeltaBridge();
  const base = Array.from({ length: 5000 }, (_, i) => {
    const row = { fileId: String(i), size: i };
    return i % 2 ? Object.freeze(row) : row;
  });
  bridge.computeProjectUpdate('large', base);
  const extra = { fileId: 'extra' };
  const next = base.map((row, i) => i % 3 ? row : { ...row });
  next.splice(123, 0, extra);
  const hash = t.mock.method(crypto, 'createHash');
  const stringify = t.mock.method(JSON, 'stringify');
  const update = bridge.computeProjectUpdate('large', next);
  const hashes = hash.mock.callCount();
  const serializations = stringify.mock.callCount();
  t.mock.restoreAll();
  assert.equal(hashes, 0);
  assert.equal(serializations, 0);
  assert.deepEqual(update.filesDelta, {
    changed: true, orderChanged: true, totalCount: 5001,
    added: [{ key: 'id:extra', item: extra }], updated: [], removed: [],
    order: next.map(row => `id:${row.fileId}`),
  });
  const result = applyProjectFileDelta(base, update.filesDelta);
  assert.deepEqual(result, next);
  assert.equal(result[0], base[0]);
  assert.equal(result[123], extra);
  assert.equal(result[5000], base[4999]);
});

test('legacy deltas preserve surviving order and append additions without an order field', () => {
  const base = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const replacement = { id: 'c', size: 4 };
  const added = { id: 'd' };
  const result = applyProjectFileDelta(base, {
    changed: true, removed: ['id:b'], updated: [{ key: 'id:c', item: replacement }],
    added: [{ key: 'id:d', item: added }],
  });
  assert.deepEqual(result, [base[0], replacement, added]);
  assert.equal(result[0], base[0]);
});
