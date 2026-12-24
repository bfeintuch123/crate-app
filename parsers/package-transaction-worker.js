'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  captureDirectoryBundleIdentity,
  copyDirectoryBundleSteps,
  isPathInsideDirectory,
  isSafeBundleRelPath,
  isSameDirectoryBundleIdentity,
  removeCreatedBundleEntries,
  verifyDirectoryBundleCopySteps,
} = require('./package-safety');

const MAX_CHUNK_BYTES = 1024 * 1024;
const OWNER_ONLY_FILE_MODE = 0o600;
const OWNERSHIP_ACK_TIMEOUT_MS = 30_000;
// How long a bundle copy works before it reports progress and takes messages.
const BUNDLE_SLICE_MS = 50;

function parseIdentity(value) {
  if (!value || !/^\d+$/u.test(value.dev) || !/^\d+$/u.test(value.ino)) return null;
  return { dev: BigInt(value.dev), ino: BigInt(value.ino) };
}

function parseAncestries(value, identity) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 8) return null;
  const ancestries = value.map(candidate => {
    if (!Array.isArray(candidate) || candidate.length === 0 || candidate.length > 256) return null;
    const ancestry = candidate.map(parseIdentity);
    if (
      ancestry.some(item => item === null) ||
      ancestry[0].dev !== identity.dev ||
      ancestry[0].ino !== identity.ino
    ) return null;
    return ancestry;
  });
  return ancestries.some(item => item === null) ? null : ancestries;
}

function currentDirectoryMatchesAncestry(identity, ancestry) {
  let relativePath = '.';
  for (const expected of ancestry) {
    const stat = fs.statSync(relativePath, { bigint: true });
    if (!stat.isDirectory() || stat.dev !== expected.dev || stat.ino !== expected.ino) return false;
    relativePath = path.join(relativePath, '..');
  }
  const stat = fs.statSync('.', { bigint: true });
  return stat.dev === identity.dev && stat.ino === identity.ino;
}

function currentDirectoryMatches(identity, ancestries) {
  return Array.isArray(ancestries) && ancestries.some(ancestry => (
    currentDirectoryMatchesAncestry(identity, ancestry)
  ));
}

function exactDirectoryMatches(candidatePath, identity) {
  try {
    const stat = fs.lstatSync(candidatePath, { bigint: true });
    return !stat.isSymbolicLink() &&
      stat.isDirectory() &&
      stat.dev === identity.dev &&
      stat.ino === identity.ino;
  } catch (_) {
    return false;
  }
}

function pathIsMissing(candidatePath) {
  try {
    fs.lstatSync(candidatePath);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

function parseOwnedOutputs(value) {
  if (!Array.isArray(value)) return { valid: false, outputs: [] };
  const seen = new Set();
  const identityByLeaf = new Map();
  const outputs = [];
  let valid = true;
  for (const item of value) {
    const identity = parseIdentity(item?.identity);
    const key = identity && isSafeLeafName(item?.leafName)
      ? `${item.leafName}\0${identity.dev}\0${identity.ino}`
      : null;
    if (!key) {
      valid = false;
      continue;
    }
    const identityKey = `${identity.dev}\0${identity.ino}`;
    const existingIdentity = identityByLeaf.get(item.leafName);
    if (existingIdentity && existingIdentity !== identityKey) {
      valid = false;
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    identityByLeaf.set(item.leafName, identityKey);
    outputs.push({ leafName: item.leafName, identity });
  }
  return { valid, outputs };
}

// Records of a bundle copy, the bundle folder itself first (relPath '').
function parseBundleEntries(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const valid = value.every((entry, index) => entry && typeof entry.relPath === 'string' &&
    (index === 0 ? entry.relPath === '' : isSafeBundleRelPath(entry.relPath)) && (entry.kind === 'directory' || entry.kind === 'file') &&
    parseIdentity(entry));
  return valid && value[0].kind === 'directory' ? value : null;
}

function parseOwnedBundles(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const bundles = value.map(item => ({ leafName: item?.leafName, entries: parseBundleEntries(item?.entries) }));
  return bundles.every(item => isSafeLeafName(item.leafName) && item.entries) ? bundles : null;
}

function isSafeLeafName(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\0');
}

function normalizeChunk(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function sanitizeAndUnlinkOwnedPath(childName, identity, options = {}) {
  let stat;
  try { stat = fs.lstatSync(childName, { bigint: true }); } catch (_) { return false; }
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.dev !== identity.dev ||
    stat.ino !== identity.ino
  ) return false;
  let quarantineDirectory = null;
  let quarantineIdentity = null;
  let quarantinePath = null;
  let fd = null;
  try {
    quarantineDirectory = fs.mkdtempSync(path.join(path.dirname(childName), '.crate-cleanup-'));
    fs.chmodSync(quarantineDirectory, 0o700);
    const quarantineStat = fs.lstatSync(quarantineDirectory, { bigint: true });
    if (
      quarantineStat.isSymbolicLink() ||
      !quarantineStat.isDirectory() ||
      (quarantineStat.mode & 0o777n) !== 0o700n
    ) return false;
    quarantineIdentity = { dev: quarantineStat.dev, ino: quarantineStat.ino };
    quarantinePath = path.join(quarantineDirectory, 'owned-output');
    options.beforeOwnedQuarantineRename?.({
      childName,
      quarantineDirectory,
      quarantinePath,
      identity,
    });
    if (
      !exactDirectoryMatches(quarantineDirectory, quarantineIdentity) ||
      !pathIsMissing(quarantinePath)
    ) return false;
    fs.renameSync(childName, quarantinePath);
    if (!exactDirectoryMatches(quarantineDirectory, quarantineIdentity)) return false;
    const quarantinedStat = fs.lstatSync(quarantinePath, { bigint: true });
    if (
      quarantinedStat.isSymbolicLink() ||
      !quarantinedStat.isFile() ||
      quarantinedStat.dev !== identity.dev ||
      quarantinedStat.ino !== identity.ino
    ) {
      // A link restores a displaced regular file without replacing a new
      // occupant. Leave the quarantine intact if restoration is impossible.
      if (quarantinedStat.isFile()) {
        fs.linkSync(quarantinePath, childName);
        fs.unlinkSync(quarantinePath);
        fs.rmdirSync(quarantineDirectory);
      }
      return false;
    }
    fd = fs.openSync(quarantinePath, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    const openedStat = fs.fstatSync(fd, { bigint: true });
    if (
      !openedStat.isFile() ||
      openedStat.dev !== identity.dev ||
      openedStat.ino !== identity.ino
    ) return false;
    fs.ftruncateSync(fd, 0);
    fs.fsyncSync(fd);
  } catch (_) {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
  try {
    options.beforeOwnedQuarantineUnlink?.({
      childName,
      quarantineDirectory,
      quarantinePath,
      identity,
    });
    if (!exactDirectoryMatches(quarantineDirectory, quarantineIdentity)) return false;
    const finalStat = fs.lstatSync(quarantinePath, { bigint: true });
    if (
      !finalStat.isSymbolicLink() &&
      finalStat.isFile() &&
      finalStat.dev === identity.dev &&
      finalStat.ino === identity.ino
    ) {
      // As on the original worker path, unlink is by name. A writer that
      // finds this private directory could still swap the leaf after lstat.
      fs.unlinkSync(quarantinePath);
      options.beforeOwnedQuarantineDirectoryRemove?.({
        childName,
        quarantineDirectory,
        quarantinePath,
        identity,
      });
      if (
        !exactDirectoryMatches(quarantineDirectory, quarantineIdentity) ||
        fs.readdirSync(quarantineDirectory).length !== 0
      ) return false;
      fs.rmdirSync(quarantineDirectory);
      return pathIsMissing(quarantineDirectory);
    }
  } catch (_) {}
  return false;
}

function startPackageTransactionWorker(port = process.parentPort, options = {}) {
  if (!port || typeof port.on !== 'function' || typeof port.postMessage !== 'function') {
    throw new Error('package transaction worker requires a parent port');
  }

  const exit = typeof options.exit === 'function' ? options.exit : code => process.exit(code);
  const ownershipAckTimeoutMs = Number.isSafeInteger(options.ownershipAckTimeoutMs) &&
    options.ownershipAckTimeoutMs > 0
    ? options.ownershipAckTimeoutMs
    : OWNERSHIP_ACK_TIMEOUT_MS;
  let state = 'awaiting-init';
  let outputFd = null;
  let outputIdentity = null;
  let outputLeafName = null;
  let expectedLength = null;
  let bytesWritten = 0n;
  let expectedSequence = 0;
  let transactionIdentity = null;
  let ancestries = null;
  let ownedOutputs = [];
  const ownedOutputKeys = new Set();
  let ownershipTimer = null;
  let ownedBundles = []; // { leafName, entries }
  let bundleOperation = null; // { leafName, steps, created, reported, totalBytes }

  const clearOwnershipTimer = () => {
    if (ownershipTimer) clearTimeout(ownershipTimer);
    ownershipTimer = null;
  };

  const closeOutput = () => {
    if (outputFd === null) return;
    try { fs.closeSync(outputFd); } catch (_) {}
    outputFd = null;
  };
  const sanitizeDescriptor = (fd, identity) => {
    if (fd === null || !identity) return false;
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino) return false;
      fs.ftruncateSync(fd, 0);
      fs.fsyncSync(fd);
      return true;
    } catch (_) {
      return false;
    }
  };
  const removeOwnedRecordsFromDirectory = records => {
    const recordsByLeaf = new Map();
    for (const record of records) {
      const entries = recordsByLeaf.get(record.leafName) || [];
      entries.push(record.identity);
      recordsByLeaf.set(record.leafName, entries);
    }
    const fallbackIdentities = new Map();
    for (const [leafName, identities] of recordsByLeaf) {
      let matchedOriginalLeaf = false;
      for (const identity of identities) {
        if (sanitizeAndUnlinkOwnedPath(leafName, identity, options)) {
          matchedOriginalLeaf = true;
          break;
        }
      }
      if (!matchedOriginalLeaf && identities.length === 1) {
        const [identity] = identities;
        fallbackIdentities.set(`${identity.dev}\0${identity.ino}`, identity);
      }
    }
    if (fallbackIdentities.size === 0) return;
    let childNames = [];
    try { childNames = fs.readdirSync('.'); } catch (_) {}
    for (const childName of childNames) {
      let stat;
      try { stat = fs.lstatSync(childName, { bigint: true }); } catch (_) { continue; }
      const identity = fallbackIdentities.get(`${stat.dev}\0${stat.ino}`);
      if (!identity) continue;
      if (sanitizeAndUnlinkOwnedPath(childName, identity, options)) {
        fallbackIdentities.delete(`${identity.dev}\0${identity.ino}`);
      }
    }
  };
  const removeOutput = () => {
    const identity = outputIdentity;
    sanitizeDescriptor(outputFd, identity);
    closeOutput();
    if (identity && outputLeafName) {
      removeOwnedRecordsFromDirectory([{ leafName: outputLeafName, identity }]);
    }
  };
  const removeOwnedOutputs = () => {
    if (!transactionIdentity) return;
    try {
      const cwdStat = fs.statSync('.', { bigint: true });
      if (cwdStat.dev !== transactionIdentity.dev || cwdStat.ino !== transactionIdentity.ino) return;
    } catch (_) {
      return;
    }
    removeOwnedRecordsFromDirectory(ownedOutputs);
  };
  // During a failed copy the parent can already have released earlier
  // entries. Pin and check those against the worker's write digests before
  // removing them here. The unfinished write still has a live parent pin.
  const removeBundleFile = (file, record) => {
    if (!record.sha256) return sanitizeAndUnlinkOwnedPath(file, record);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== record.dev ||
          stat.ino !== record.ino || stat.size !== BigInt(record.size)) return false;
      const hash = require('node:crypto').createHash('sha256');
      const buffer = Buffer.allocUnsafe(Math.min(MAX_CHUNK_BYTES, record.size));
      for (let offset = 0; offset < record.size;) {
        const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, record.size - offset), offset);
        if (!count) return false;
        hash.update(buffer.subarray(0, count));
        offset += count;
      }
      if (hash.digest('hex') !== record.sha256) return false;
      return sanitizeAndUnlinkOwnedPath(file, record);
    } finally { fs.closeSync(fd); }
  };
  const removeOwnedBundles = () => {
    if (bundleOperation) {
      try { bundleOperation.steps.return(); } catch (_) {} // closes open files
      removeCreatedBundleEntries(bundleOperation.created, removeBundleFile);
      bundleOperation = null;
    }
    if (!transactionIdentity || ownedBundles.length === 0) return;
    let names = [];
    try {
      const cwdStat = fs.statSync('.', { bigint: true });
      if (cwdStat.dev !== transactionIdentity.dev || cwdStat.ino !== transactionIdentity.ino) return;
      names = fs.readdirSync('.');
    } catch (_) {
      return;
    }
    for (const { leafName, entries, copiedHere } of ownedBundles) {
      const rootIdentity = parseIdentity(entries[0]);
      // The copy may have been renamed within this folder.
      const name = [leafName, ...names].find(candidate => exactDirectoryMatches(candidate, rootIdentity));
      if (!name) continue;
      removeCreatedBundleEntries(entries.map(entry => ({
        path: path.join(name, entry.relPath),
        directory: entry.kind === 'directory',
        sha256: copiedHere && entry.sha256, size: entry.size,
        ...parseIdentity(entry),
      })), removeBundleFile);
    }
  };
  const resetOutput = () => {
    clearOwnershipTimer();
    outputFd = null;
    outputIdentity = null;
    outputLeafName = null;
    expectedLength = null;
    bytesWritten = 0n;
    expectedSequence = 0;
  };
  const rememberOwnedOutput = (leafName, identity) => {
    const key = `${leafName}\0${identity.dev}\0${identity.ino}`;
    if (ownedOutputKeys.has(key)) return;
    ownedOutputKeys.add(key);
    ownedOutputs.push({ leafName, identity });
  };
  const finish = (code, message = null) => {
    if (state === 'finished') return;
    state = 'finished';
    clearOwnershipTimer();
    if (code === 0) closeOutput();
    else {
      removeOutput();
      removeOwnedBundles();
      removeOwnedOutputs();
    }
    if (message) {
      try { port.postMessage(message); } catch (_) {}
    }
    setImmediate(() => exit(code));
  };
  const fail = () => finish(72, { type: 'failed' });

  const initializeSession = message => {
    const identity = parseIdentity(message.identity);
    const parsedAncestries = identity ? parseAncestries(message.ancestries, identity) : null;
    const parsedOwnedOutputs = parseOwnedOutputs(message.ownedOutputs);
    const parsedOwnedBundles = parseOwnedBundles(message.ownedBundles);
    transactionIdentity = identity;
    if (!identity || !parsedAncestries || !parsedOwnedOutputs.valid || !parsedOwnedBundles) {
      ownedOutputs = [];
      fail();
      return;
    }
    ownedOutputs = parsedOwnedOutputs.outputs;
    ownedBundles = parsedOwnedBundles;
    for (const owned of ownedOutputs) {
      ownedOutputKeys.add(`${owned.leafName}\0${owned.identity.dev}\0${owned.identity.ino}`);
    }
    ancestries = parsedAncestries;
    if (!currentDirectoryMatches(identity, ancestries) || !Number.isInteger(fs.constants.O_NOFOLLOW)) {
      fail();
      return;
    }
    process.umask(0o077);
    state = 'idle';
    port.postMessage({ type: 'session-ready' });
  };

  const initializeWrite = message => {
    if (!isSafeLeafName(message.leafName) || !/^\d+$/u.test(message.expectedLength)) {
      fail();
      return;
    }
    if (!currentDirectoryMatches(transactionIdentity, ancestries)) {
      fail();
      return;
    }
    expectedLength = BigInt(message.expectedLength);
    outputLeafName = message.leafName;
    outputFd = fs.openSync(
      outputLeafName,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        fs.constants.O_NOFOLLOW,
      OWNER_ONLY_FILE_MODE
    );
    const openedStat = fs.fstatSync(outputFd, { bigint: true });
    outputIdentity = { dev: openedStat.dev, ino: openedStat.ino };
    fs.fchmodSync(outputFd, OWNER_ONLY_FILE_MODE);
    const hardenedStat = fs.fstatSync(outputFd, { bigint: true });
    if (
      !openedStat.isFile() ||
      !hardenedStat.isFile() ||
      hardenedStat.dev !== outputIdentity.dev ||
      hardenedStat.ino !== outputIdentity.ino ||
      openedStat.nlink !== 1n ||
      hardenedStat.nlink !== 1n ||
      (hardenedStat.mode & 0o777n) !== BigInt(OWNER_ONLY_FILE_MODE)
    ) {
      fail();
      return;
    }
    state = 'awaiting-ownership-ack';
    ownershipTimer = setTimeout(fail, ownershipAckTimeoutMs);
    ownershipTimer.unref?.();
    port.postMessage({
      type: 'opened',
      outputIdentity: { dev: `${outputIdentity.dev}`, ino: `${outputIdentity.ino}` },
    });
  };

  // --- Directory bundles (.key) ---
  //
  // The main process sends the bundle it reviewed; this process, not Crate's
  // window, does the reading, writing and hashing. The exchange starts like a
  // file's: the new folder's identity is acknowledged before content is written.

  const startBundle = (message, createOperation) => {
    if (!isSafeLeafName(message.leafName) || !currentDirectoryMatches(transactionIdentity, ancestries)) {
      fail();
      return false;
    }
    // Node caches the working directory's path; this folder may have moved since.
    process.chdir('.');
    if (!currentDirectoryMatches(transactionIdentity, ancestries)) {
      fail();
      return false;
    }
    bundleOperation = createOperation();
    return true;
  };

  const initializeBundleCopy = message => {
    const source = message.source;
    if (!source || typeof source.root !== 'string' || !path.isAbsolute(source.root) ||
      !parseBundleEntries(source.entries) || !Number.isSafeInteger(source.totalBytes)) {
      fail();
      return;
    }
    if (!isSameDirectoryBundleIdentity(source, captureDirectoryBundleIdentity(source.root)) ||
      isPathInsideDirectory(fs.realpathSync(source.root), fs.realpathSync('.'))) {
      fail();
      return;
    }
    const started = startBundle(message, () => {
      const created = [];
      return {
        kind: 'copy',
        leafName: message.leafName,
        // Relative, so it stays bound to this folder wherever the folder moves.
        steps: copyDirectoryBundleSteps(source, message.leafName, created),
        created,
        reported: 0,
        totalBytes: source.totalBytes,
      };
    });
    if (!started) return;
    state = 'bundle';
    advanceBundle();
  };

  // The generator yields immediately after exclusive creation. Never resume
  // into a file write (or create a child) until the parent owns that inode.
  const reportBundleCreation = record => {
    state = 'awaiting-bundle-ack';
    ownershipTimer = setTimeout(fail, ownershipAckTimeoutMs);
    ownershipTimer.unref?.();
    const outputIdentity = { dev: String(record.dev), ino: String(record.ino) };
    if (!record.relPath) port.postMessage({ type: 'opened', outputIdentity });
    else port.postMessage({ type: 'bundle-progress', created: [{
      relPath: record.relPath, kind: record.directory ? 'directory' : 'file', ...outputIdentity,
    }] });
  };

  const acknowledgeBundleOwnership = message => {
    const acknowledged = parseIdentity(message.outputIdentity);
    const record = bundleOperation.created[bundleOperation.reported];
    if (!acknowledged || acknowledged.dev !== record.dev || acknowledged.ino !== record.ino ||
      (message.relPath ?? '') !== record.relPath) {
      fail();
      return;
    }
    clearOwnershipTimer();
    bundleOperation.reported++;
    state = 'bundle';
    advanceBundle();
  };

  const initializeBundleVerification = message => {
    const entries = parseBundleEntries(message.entries);
    if (!entries) {
      fail();
      return;
    }
    const started = startBundle(message, () => ({
      kind: 'verify',
      leafName: message.leafName,
      steps: verifyDirectoryBundleCopySteps(message.leafName, entries),
      created: [],
      reported: 0,
      totalBytes: 0,
    }));
    if (!started) return;
    state = 'bundle';
    advanceBundle();
  };

  // Yield for each creation, and send heartbeats during long copies and verification.
  const advanceBundle = () => {
    if (state !== 'bundle') return;
    try {
      const operation = bundleOperation;
      if (!currentDirectoryMatches(transactionIdentity, ancestries)) {
        fail();
        return;
      }
      const sliceStarted = Date.now();
      let step;
      do {
        step = operation.steps.next();
        if (operation.created.length > operation.reported) {
          reportBundleCreation(operation.created[operation.reported]);
          return;
        }
      } while (!step.done && Date.now() - sliceStarted < BUNDLE_SLICE_MS);
      if (!step.done) {
        port.postMessage({ type: 'bundle-progress', created: [] });
        setImmediate(advanceBundle);
        return;
      }
      if (!currentDirectoryMatches(transactionIdentity, ancestries)) {
        fail();
        return;
      }
      bundleOperation = null;
      state = 'idle';
      if (operation.kind === 'copy') ownedBundles.push({ leafName: operation.leafName, entries: step.value, copiedHere: true });
      port.postMessage({
        type: 'complete',
        bytesWritten: `${operation.totalBytes}`,
        ...(operation.kind === 'copy' ? {
          outputIdentity: { dev: step.value[0].dev, ino: step.value[0].ino },
          entries: step.value,
        } : {}),
      });
    } catch (_) {
      fail();
    }
  };

  const acknowledgeOwnership = message => {
    const acknowledgedIdentity = parseIdentity(message.outputIdentity);
    if (
      state !== 'awaiting-ownership-ack' ||
      !acknowledgedIdentity ||
      acknowledgedIdentity.dev !== outputIdentity?.dev ||
      acknowledgedIdentity.ino !== outputIdentity?.ino ||
      !currentDirectoryMatches(transactionIdentity, ancestries)
    ) {
      fail();
      return;
    }
    const descriptorStat = fs.fstatSync(outputFd, { bigint: true });
    const pathStat = fs.lstatSync(outputLeafName, { bigint: true });
    if (
      !descriptorStat.isFile() ||
      !pathStat.isFile() ||
      pathStat.isSymbolicLink() ||
      descriptorStat.dev !== outputIdentity.dev ||
      descriptorStat.ino !== outputIdentity.ino ||
      pathStat.dev !== outputIdentity.dev ||
      pathStat.ino !== outputIdentity.ino ||
      descriptorStat.nlink !== 1n ||
      pathStat.nlink !== 1n ||
      (descriptorStat.mode & 0o777n) !== BigInt(OWNER_ONLY_FILE_MODE) ||
      (pathStat.mode & 0o777n) !== BigInt(OWNER_ONLY_FILE_MODE)
    ) {
      fail();
      return;
    }
    clearOwnershipTimer();
    state = 'writing';
    port.postMessage({ type: 'ready' });
  };

  const initializeCleanup = () => {
    if (!currentDirectoryMatches(transactionIdentity, ancestries)) {
      fail();
      return;
    }
    removeOwnedBundles();
    removeOwnedOutputs();
    if (!currentDirectoryMatches(transactionIdentity, ancestries) || fs.readdirSync('.').length !== 0) {
      fail();
      return;
    }
    finish(0, { type: 'complete', bytesWritten: '0' });
  };

  const currentOutputMatches = () => {
    if (outputFd === null || !outputIdentity || !outputLeafName) return false;
    const descriptorStat = fs.fstatSync(outputFd, { bigint: true });
    const pathStat = fs.lstatSync(outputLeafName, { bigint: true });
    return descriptorStat.isFile() &&
      pathStat.isFile() &&
      !pathStat.isSymbolicLink() &&
      descriptorStat.dev === outputIdentity.dev &&
      descriptorStat.ino === outputIdentity.ino &&
      pathStat.dev === outputIdentity.dev &&
      pathStat.ino === outputIdentity.ino &&
      descriptorStat.nlink === 1n &&
      pathStat.nlink === 1n &&
      (descriptorStat.mode & 0o777n) === BigInt(OWNER_ONLY_FILE_MODE) &&
      (pathStat.mode & 0o777n) === BigInt(OWNER_ONLY_FILE_MODE);
  };

  const writeChunk = message => {
    if (
      state !== 'writing' ||
      !Number.isSafeInteger(message.sequence) ||
      message.sequence !== expectedSequence
    ) {
      fail();
      return;
    }
    if (!currentDirectoryMatches(transactionIdentity, ancestries) || !currentOutputMatches()) {
      fail();
      return;
    }
    const chunk = normalizeChunk(message.data);
    if (!chunk || chunk.length === 0 || chunk.length > MAX_CHUNK_BYTES) {
      fail();
      return;
    }
    const nextTotal = bytesWritten + BigInt(chunk.length);
    if (nextTotal > expectedLength) {
      fail();
      return;
    }
    let offset = 0;
    while (offset < chunk.length) {
      const written = fs.writeSync(outputFd, chunk, offset, chunk.length - offset, null);
      if (written <= 0) {
        fail();
        return;
      }
      offset += written;
    }
    if (!currentDirectoryMatches(transactionIdentity, ancestries) || !currentOutputMatches()) {
      fail();
      return;
    }
    bytesWritten = nextTotal;
    expectedSequence++;
    port.postMessage({ type: 'ack', sequence: message.sequence });
  };

  const finishWrite = message => {
    if (
      state !== 'writing' ||
      !Number.isSafeInteger(message.sequence) ||
      message.sequence !== expectedSequence ||
      bytesWritten !== expectedLength
    ) {
      fail();
      return;
    }
    if (!currentDirectoryMatches(transactionIdentity, ancestries)) {
      fail();
      return;
    }
    fs.fsyncSync(outputFd);
    const finalStat = fs.fstatSync(outputFd, { bigint: true });
    const pathStat = fs.lstatSync(outputLeafName, { bigint: true });
    if (
      !finalStat.isFile() ||
      !pathStat.isFile() ||
      pathStat.isSymbolicLink() ||
      finalStat.dev !== outputIdentity.dev ||
      finalStat.ino !== outputIdentity.ino ||
      pathStat.dev !== outputIdentity.dev ||
      pathStat.ino !== outputIdentity.ino ||
      finalStat.nlink !== 1n ||
      pathStat.nlink !== 1n ||
      (finalStat.mode & 0o777n) !== BigInt(OWNER_ONLY_FILE_MODE) ||
      (pathStat.mode & 0o777n) !== BigInt(OWNER_ONLY_FILE_MODE)
    ) {
      fail();
      return;
    }
    if (!currentDirectoryMatches(transactionIdentity, ancestries)) {
      fail();
      return;
    }
    const completedBytes = bytesWritten;
    const completedIdentity = outputIdentity;
    const completedLeafName = outputLeafName;
    closeOutput();
    rememberOwnedOutput(completedLeafName, completedIdentity);
    resetOutput();
    state = 'idle';
    port.postMessage({
      type: 'complete',
      bytesWritten: `${completedBytes}`,
      outputIdentity: { dev: `${completedIdentity.dev}`, ino: `${completedIdentity.ino}` },
    });
  };

  port.on('message', event => {
    try {
      const message = event && Object.prototype.hasOwnProperty.call(event, 'data')
        ? event.data
        : event;
      if (!message || typeof message !== 'object') {
        fail();
      } else if (state === 'awaiting-init' && message.type === 'init-session') {
        initializeSession(message);
      } else if (state === 'idle' && message.type === 'write-start') {
        initializeWrite(message);
      } else if (state === 'awaiting-ownership-ack' && message.type === 'ownership-ack') {
        acknowledgeOwnership(message);
      } else if (state === 'idle' && message.type === 'bundle-copy') {
        initializeBundleCopy(message);
      } else if (state === 'awaiting-bundle-ack' && message.type === 'ownership-ack') {
        acknowledgeBundleOwnership(message);
      } else if (state === 'idle' && message.type === 'bundle-verify') {
        initializeBundleVerification(message);
      } else if (state === 'idle' && message.type === 'cleanup') {
        initializeCleanup();
      } else if (state === 'idle' && message.type === 'release') {
        finish(0, { type: 'released' });
      } else if (message.type === 'chunk') {
        writeChunk(message);
      } else if (message.type === 'end') {
        finishWrite(message);
      } else {
        fail();
      }
    } catch (_) {
      fail();
    }
  });

  return { fail };
}

if (process.parentPort) startPackageTransactionWorker();

module.exports = {
  MAX_CHUNK_BYTES,
  OWNERSHIP_ACK_TIMEOUT_MS,
  startPackageTransactionWorker,
  sanitizeAndUnlinkOwnedPath,
};
