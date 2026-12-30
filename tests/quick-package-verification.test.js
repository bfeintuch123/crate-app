'use strict';

const assert = require('./bounded-assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const MiB = 1024 * 1024;
const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
function section(start, end) {
  const from = main.indexOf(start), to = main.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return main.slice(from, to);
}

// Observe only the staged tree's allocations and reads, leaving Node's fs and Buffer alone.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-quick-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const io = { ...fs }, buffers = [];
  const context = {
    fs: io, crypto, path, OWNER_ONLY_FILE_MODE: 0o600, OWNER_ONLY_DIR_MODE: 0o700,
    Buffer: { allocUnsafe(size) {
      const buffer = Buffer.allocUnsafe(size);
      buffers.push(buffer);
      return buffer;
    } },
  };
  vm.runInNewContext([
    section('function packageReviewStatValue(', 'function serializePackageReviewStat('),
    section('class PackageReviewChangedError extends Error', 'function assertReviewedPackageSource('),
    section('function serializePrivateStagedPackageStat(', 'function getPackageTransactionIdentity('),
  ].join('\n'), context);
  return { root, io, buffers, capture: context.capturePrivateStagedPackageTree, verify: context.assertPrivateStagedPackageTree };
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

test('Quick Package uses one fresh buffer per walk and hashes only bytes read through EOF', t => {
  const { root, io, buffers, capture, verify } = fixture(t);
  const files = new Map([
    ['a.bin', Buffer.alloc(2 * MiB + 7, 0x91)],
    ['sub/b.bin', Buffer.from([1, 2, 3])],
    ['sub/empty.bin', Buffer.alloc(0)],
  ]);
  fs.mkdirSync(path.join(root, 'sub'));
  for (const [name, bytes] of files) fs.writeFileSync(path.join(root, name), bytes);

  const reads = [];
  io.readSync = (fd, buffer, offset, length, position) => {
    const count = fs.readSync(fd, buffer, offset, reads.length ? length : 5, position);
    reads.push(count);
    return count;
  };
  const snapshot = capture(root, files.keys());
  for (const [name, bytes] of files) {
    const entry = snapshot.find(item => item.relativePath === name);
    assert.equal(entry.stat.size, String(bytes.length));
    assert.equal(entry.sha256, sha256(bytes));
  }
  assert.deepEqual(reads, [5, MiB, MiB, 2, 0, 3, 0, 0]);
  assert.deepEqual(buffers.map(buffer => buffer.length), [MiB]);

  reads.length = 0;
  verify(root, snapshot, { attributesOnly: true });
  assert.equal(reads.length, 0);
  assert.equal(buffers.length, 1);
  verify(root, snapshot);
  assert.deepEqual(reads, [5, MiB, MiB, 2, 0, 3, 0, 0]);
  assert.deepEqual(buffers.map(buffer => buffer.length), [MiB, MiB]);
  assert.notEqual(buffers[0], buffers[1]);
});

test('a reentrant Quick Package walk cannot overwrite bytes awaiting hashing in the outer walk', t => {
  const { root, io, buffers, capture } = fixture(t);
  const outer = path.join(root, 'outer'), inner = path.join(root, 'inner');
  for (const folder of [outer, inner]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'a'), path.basename(folder));
    fs.writeFileSync(path.join(folder, 'b'), 'second');
  }
  io.readSync = (...args) => {
    const count = fs.readSync(...args);
    io.readSync = fs.readSync;
    const nested = capture(inner, ['a', 'b']);
    assert.equal(nested.find(entry => entry.relativePath === 'a').sha256, sha256('inner'));
    return count;
  };
  const snapshot = capture(outer, ['a', 'b']);
  assert.equal(snapshot.find(entry => entry.relativePath === 'a').sha256, sha256('outer'));
  assert.equal(buffers.length, 2);
  assert.notEqual(buffers[0], buffers[1]);
});

test('Quick Package allocates no read buffer for an empty tree or a file it cannot open', t => {
  const { root, io, buffers, capture } = fixture(t);
  capture(root, []);
  const file = path.join(root, 'unreadable.bin');
  fs.writeFileSync(file, 'content');
  const denied = Object.assign(new Error('unreadable'), { code: 'EACCES' });
  io.openSync = (name, flags) => {
    if (name === file) throw denied;
    return fs.openSync(name, flags);
  };
  assert.throws(() => capture(root, ['unreadable.bin']), error => error === denied);
  assert.equal(buffers.length, 0);
});
