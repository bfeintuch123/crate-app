'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_PACKAGE_NAME_LENGTH = 180;
const MAX_PACKAGE_COMPONENT_BYTES = 255;
const MAX_PACKAGE_EXTENSION_LENGTH = 32;
const MAX_PACKAGE_NAME_ALLOCATION_ATTEMPTS = 10000;
const UNSAFE_FILENAME_CHARS = /[\x00-\x1f\x7f<>:"|?*\\/]/g;
const PACKAGE_OUTPUT_LAYOUT_MODES = Object.freeze({
  FLAT: 'flat',
  BY_EXTENSION: 'by-extension-v1',
});
const FALLBACK_EXTENSION_FOLDER = 'OTHER';
// Installable font files share one folder. Reserved: an extension spelled
// "fonts" goes to OTHER so it cannot merge with Fonts on a case-insensitive disk.
const FONTS_PACKAGE_FOLDER = 'Fonts';
const FONT_PACKAGE_EXTENSIONS = new Set(['otf', 'ttf', 'ttc', 'otc']);
const PACKAGE_OUTPUT_GROUP_FOLDERS = Object.freeze({ fonts: FONTS_PACKAGE_FOLDER });
const SAFE_EXTENSION_PATTERN = new RegExp(
  `^[a-z0-9][a-z0-9_+-]{0,${MAX_PACKAGE_EXTENSION_LENGTH - 2}}$`
);
const WINDOWS_RESERVED_PACKAGE_COMPONENT_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

class PackageNameAllocationError extends Error {
  constructor() {
    super('Package filename allocation exhausted');
    this.name = 'PackageNameAllocationError';
    this.code = 'package_name_allocation_failed';
  }
}

function realpathSync(targetPath) {
  return (fs.realpathSync.native || fs.realpathSync)(targetPath);
}

function lstatIfExists(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

function truncatePackageComponent(rawValue, maxUnits, maxBytes = MAX_PACKAGE_COMPONENT_BYTES) {
  const unitLimit = Number.isSafeInteger(maxUnits) && maxUnits > 0 ? maxUnits : 0;
  const byteLimit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : 0;
  let output = '';
  let units = 0;
  let bytes = 0;

  for (const character of `${rawValue || ''}`) {
    const codeUnit = character.charCodeAt(0);
    const safeCharacter = character.length === 1 && codeUnit >= 0xd800 && codeUnit <= 0xdfff
      ? '_'
      : character;
    const characterUnits = safeCharacter.length;
    const characterBytes = Buffer.byteLength(safeCharacter, 'utf8');
    if (units + characterUnits > unitLimit || bytes + characterBytes > byteLimit) break;
    output += safeCharacter;
    units += characterUnits;
    bytes += characterBytes;
  }
  return output;
}

function isAllowedMacSystemSymlink(targetPath) {
  const allowedTargets = {
    '/etc': '/private/etc',
    '/tmp': '/private/tmp',
    '/var': '/private/var',
  };
  const allowedTarget = allowedTargets[path.resolve(targetPath)];
  if (!allowedTarget) return false;

  try {
    return path.resolve(realpathSync(targetPath)) === allowedTarget;
  } catch (e) {
    return false;
  }
}

function assertNoUnsafeSymlinkInPath(targetPath, message) {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  const relative = path.relative(parsed.root, resolved);
  if (!relative) return;

  let current = parsed.root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatIfExists(current);
    if (!stat) return;
    if (stat.isSymbolicLink() && !isAllowedMacSystemSymlink(current)) {
      throw new Error(message);
    }
  }
}

function sanitizePackageFileName(rawName, fallbackName = 'file') {
  let fallback = `${fallbackName || 'file'}`
    .replace(UNSAFE_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (!fallback || fallback === '.' || fallback === '..') fallback = 'file';

  const normalized = `${rawName || ''}`.replace(/\0/g, '_').replace(/\\/g, '/');
  let name = path.basename(normalized)
    .replace(UNSAFE_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim();

  if (!name || name === '.' || name === '..') name = fallback;
  const rawExtension = path.extname(name);
  const extension = truncatePackageComponent(
    rawExtension,
    MAX_PACKAGE_EXTENSION_LENGTH,
    MAX_PACKAGE_COMPONENT_BYTES
  );
  const base = path.basename(name, rawExtension) || fallback;
  const maxBaseLength = Math.max(1, MAX_PACKAGE_NAME_LENGTH - extension.length);
  const maxBaseBytes = MAX_PACKAGE_COMPONENT_BYTES - Buffer.byteLength(extension, 'utf8');
  const safeBase = truncatePackageComponent(base, maxBaseLength, maxBaseBytes);
  return `${safeBase || truncatePackageComponent(fallback, maxBaseLength, maxBaseBytes)}${extension}`;
}

function sanitizePackageRelativePath(rawPath, fallbackName = 'file') {
  const normalized = `${rawPath || ''}`.replace(/\0/g, '_').replace(/\\/g, '/');
  const parts = normalized
    .split('/')
    .filter(part => part && part !== '.' && part !== '..')
    .map((part, index, allParts) => sanitizePackageFileName(part, index === allParts.length - 1 ? fallbackName : 'folder'));

  return parts.length > 0 ? path.join(...parts) : sanitizePackageFileName(fallbackName);
}

function normalizePackageOutputLayoutMode(value) {
  return value === PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION
    ? PACKAGE_OUTPUT_LAYOUT_MODES.BY_EXTENSION
    : PACKAGE_OUTPUT_LAYOUT_MODES.FLAT;
}

function getPortablePackageOutputLeafName(rawOutputName) {
  const inputName = typeof rawOutputName === 'string' ? rawOutputName : '';
  return path.posix.basename(inputName.replace(/\\/g, '/'));
}

function getPackageExtensionFolderName(rawOutputName) {
  const rawExtension = path.posix.extname(getPortablePackageOutputLeafName(rawOutputName));
  const extension = rawExtension.startsWith('.')
    ? rawExtension.slice(1).toLowerCase()
    : '';

  if (
    !SAFE_EXTENSION_PATTERN.test(extension) ||
    WINDOWS_RESERVED_PACKAGE_COMPONENT_PATTERN.test(extension) ||
    extension === FONTS_PACKAGE_FOLDER.toLowerCase()
  ) {
    return FALLBACK_EXTENSION_FOLDER;
  }
  if (FONT_PACKAGE_EXTENSIONS.has(extension)) return FONTS_PACKAGE_FOLDER;
  return extension.toUpperCase();
}

function makeOrganizedPackageLeafPortable(outputName) {
  let portableName = outputName.replace(/[. ]+$/g, suffix => '_'.repeat(suffix.length));
  const deviceStem = portableName.split('.')[0];
  if (WINDOWS_RESERVED_PACKAGE_COMPONENT_PATTERN.test(deviceStem)) {
    portableName = sanitizePackageFileName(`_${portableName}`, 'file');
  }
  return portableName;
}

function getPackageOutputRelativePath(rawOutputName, layoutMode) {
  const inputName = typeof rawOutputName === 'string' ? rawOutputName : '';
  const portableLeafName = getPortablePackageOutputLeafName(inputName)
    .replace(UNSAFE_FILENAME_CHARS, '_');
  const outputName = sanitizePackageFileName(portableLeafName, 'file');
  if (normalizePackageOutputLayoutMode(layoutMode) === PACKAGE_OUTPUT_LAYOUT_MODES.FLAT) {
    return outputName;
  }
  return path.posix.join(
    getPackageExtensionFolderName(inputName),
    makeOrganizedPackageLeafPortable(outputName)
  );
}

// A generated file that belongs with a group (the fonts note and licence text
// sit beside the fonts). Flat layout keeps everything at the package root.
function getPackageGroupedOutputRelativePath(rawOutputName, layoutMode, group) {
  const folder = Object.prototype.hasOwnProperty.call(PACKAGE_OUTPUT_GROUP_FOLDERS, group)
    ? PACKAGE_OUTPUT_GROUP_FOLDERS[group] : null;
  if (!folder) throw new Error('Unknown package output group');
  const inputName = typeof rawOutputName === 'string' ? rawOutputName : '';
  const outputName = sanitizePackageFileName(
    getPortablePackageOutputLeafName(inputName).replace(UNSAFE_FILENAME_CHARS, '_'),
    'file'
  );
  if (normalizePackageOutputLayoutMode(layoutMode) === PACKAGE_OUTPUT_LAYOUT_MODES.FLAT) return outputName;
  return path.posix.join(folder, makeOrganizedPackageLeafPortable(outputName));
}

function packageCollisionKey(rawName) {
  return sanitizePackageFileName(rawName, 'file')
    .normalize('NFC')
    .toUpperCase()
    .toLowerCase()
    .normalize('NFC');
}

function createPackageNameAllocator(existingNames = [], options = {}) {
  const usedKeys = new Set(existingNames.map(packageCollisionKey));
  const maxAttempts = Number.isSafeInteger(options.maxAttempts) && options.maxAttempts > 0
    ? options.maxAttempts
    : MAX_PACKAGE_NAME_ALLOCATION_ATTEMPTS;
  const maxSuffixLength = `_${maxAttempts - 1}`.length;
  const nextCounterByName = new Map();
  // Keep just one unsuffixed spelling so unique names don't fill a second collection.
  let lastUnsuffixedName;
  let truncatedRun = null;
  return rawName => {
    // Consume the run up front so a different spelling or a failure ends it.
    const previous = truncatedRun;
    truncatedRun = null;
    const safeName = sanitizePackageFileName(rawName, 'file');
    const ext = path.extname(safeName);
    const base = path.basename(safeName, ext);
    const resume = previous?.safeName === safeName ? previous : null;
    const attemptedKeys = resume?.attemptedKeys ?? new Set();
    const start = resume?.nextCounter ?? nextCounterByName.get(safeName) ??
      (safeName === lastUnsuffixedName ? 1 : 0);
    for (let counter = start; counter < maxAttempts; counter++) {
      const suffix = counter === 0 ? '' : `_${counter}`;
      const maxBaseLength = MAX_PACKAGE_NAME_LENGTH - ext.length - suffix.length;
      const maxBaseBytes = MAX_PACKAGE_COMPONENT_BYTES -
        Buffer.byteLength(ext, 'utf8') -
        Buffer.byteLength(suffix, 'utf8');
      if (maxBaseLength < 1) throw new PackageNameAllocationError();
      const outputBase = truncatePackageComponent(base, maxBaseLength, maxBaseBytes);
      if (!outputBase) throw new PackageNameAllocationError();
      const outputName = `${outputBase}${suffix}${ext}`;
      if (outputName.length > MAX_PACKAGE_NAME_LENGTH || Buffer.byteLength(outputName, 'utf8') > MAX_PACKAGE_COMPONENT_BYTES) {
        throw new PackageNameAllocationError();
      }
      const collisionKey = packageCollisionKey(outputName);
      if (attemptedKeys.has(collisionKey)) throw new PackageNameAllocationError();
      attemptedKeys.add(collisionKey);
      if (usedKeys.has(collisionKey)) continue;
      usedKeys.add(collisionKey);
      // Occupied keys never leave. When every suffix fits, a counter is enough.
      if (safeName.length + maxSuffixLength <= MAX_PACKAGE_NAME_LENGTH &&
          Buffer.byteLength(safeName, 'utf8') + maxSuffixLength <= MAX_PACKAGE_COMPONENT_BYTES) {
        if (counter === 0) lastUnsuffixedName = safeName;
        else nextCounterByName.set(safeName, counter + 1);
      } else if (counter === start) {
        // Truncation can repeat an earlier key, so keep the full set for this
        // run only. Never retain a scan through pre-existing reservations.
        truncatedRun = { safeName, nextCounter: counter + 1, attemptedKeys };
      }
      return outputName;
    }
    throw new PackageNameAllocationError();
  };
}

function isPathInsideDirectory(rootDir, candidatePath) {
  const root = path.resolve(rootDir);
  const candidate = path.resolve(candidatePath);
  const relative = path.relative(root, candidate);
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function ensureSafePackageDirectory(destFolder) {
  if (!destFolder || typeof destFolder !== 'string' || destFolder.includes('\0')) {
    throw new Error('Invalid package output folder');
  }

  const root = path.resolve(destFolder);
  const parent = path.dirname(root);
  assertNoUnsafeSymlinkInPath(parent, 'Package output parent folder is a symlink');
  const parentStat = lstatIfExists(parent);
  if (parentStat) {
    if (parentStat.isSymbolicLink()) {
      throw new Error('Package output parent folder is a symlink');
    }
    if (!parentStat.isDirectory()) {
      throw new Error('Package output parent folder is not a directory');
    }
  }

  const existing = lstatIfExists(root);
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error('Package output folder is a symlink');
    }
    if (!existing.isDirectory()) {
      throw new Error('Package output folder is not a directory');
    }
  } else {
    fs.mkdirSync(root, { recursive: true });
  }

  assertNoUnsafeSymlinkInPath(parent, 'Package output parent folder is a symlink');
  const currentParent = fs.lstatSync(parent);
  if (currentParent.isSymbolicLink()) {
    throw new Error('Package output parent folder is a symlink');
  }
  if (!currentParent.isDirectory()) {
    throw new Error('Package output parent folder is not a directory');
  }

  const current = fs.lstatSync(root);
  if (current.isSymbolicLink()) {
    throw new Error('Package output folder is a symlink');
  }
  if (!current.isDirectory()) {
    throw new Error('Package output folder is not a directory');
  }

  const realParent = realpathSync(parent);
  const realRoot = realpathSync(root);
  if (!isPathInsideDirectory(realParent, realRoot)) {
    throw new Error('Package output folder escapes output parent');
  }
  return root;
}

function ensureSafeDestinationDirectory(root, realRoot, destDir) {
  const resolvedRoot = path.resolve(root);
  const resolvedDestDir = path.resolve(destDir);
  if (!isPathInsideDirectory(resolvedRoot, resolvedDestDir)) {
    throw new Error('Package destination escapes package folder');
  }

  const relativeDir = path.relative(resolvedRoot, resolvedDestDir);
  if (!relativeDir) {
    const realDestDir = realpathSync(resolvedRoot);
    if (!isPathInsideDirectory(realRoot, realDestDir)) {
      throw new Error('Package destination escapes package folder');
    }
    return resolvedDestDir;
  }

  let current = resolvedRoot;
  for (const part of relativeDir.split(path.sep)) {
    if (!part || part === '.' || part === '..') {
      throw new Error('Package destination escapes package folder');
    }

    current = path.join(current, part);
    if (!isPathInsideDirectory(resolvedRoot, current)) {
      throw new Error('Package destination escapes package folder');
    }

    const existing = lstatIfExists(current);
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw new Error('Package destination directory is a symlink');
      }
      if (!existing.isDirectory()) {
        throw new Error('Package destination parent is not a directory');
      }
    } else {
      fs.mkdirSync(current);
    }

    const currentStat = fs.lstatSync(current);
    if (currentStat.isSymbolicLink()) {
      throw new Error('Package destination directory is a symlink');
    }
    if (!currentStat.isDirectory()) {
      throw new Error('Package destination parent is not a directory');
    }

    const realCurrent = realpathSync(current);
    if (!isPathInsideDirectory(realRoot, realCurrent)) {
      throw new Error('Package destination escapes package folder');
    }
  }

  return resolvedDestDir;
}

function assertFinalDestinationInsideRoot(realRoot, destDir, finalPath) {
  const realDestDir = realpathSync(destDir);
  const realFinalPath = path.join(realDestDir, path.basename(finalPath));
  if (!isPathInsideDirectory(realRoot, realDestDir) || !isPathInsideDirectory(realRoot, realFinalPath)) {
    throw new Error('Package destination escapes package folder');
  }
}

function resolveUniquePackagePath(destFolder, rawName, options = {}) {
  const root = ensureSafePackageDirectory(destFolder);
  const realRoot = realpathSync(root);
  const fallbackName = options.fallbackName || 'file';
  const relativeName = options.preserveRelativePath
    ? sanitizePackageRelativePath(rawName, fallbackName)
    : sanitizePackageFileName(rawName, fallbackName);

  let finalPath = path.resolve(root, relativeName);
  if (!isPathInsideDirectory(root, finalPath)) {
    throw new Error('Package destination escapes package folder');
  }

  const destDir = path.dirname(finalPath);
  ensureSafeDestinationDirectory(root, realRoot, destDir);
  const allocateName = createPackageNameAllocator(fs.readdirSync(destDir));
  finalPath = path.join(destDir, allocateName(path.basename(relativeName)));
  if (!isPathInsideDirectory(root, finalPath)) {
    throw new Error('Package destination escapes package folder');
  }
  if (lstatIfExists(finalPath)) {
    throw new Error('Package destination already exists');
  }
  assertFinalDestinationInsideRoot(realRoot, destDir, finalPath);
  return finalPath;
}

function resolveExactPackagePath(destFolder, rawName, options = {}) {
  const root = ensureSafePackageDirectory(destFolder);
  const realRoot = realpathSync(root);
  const fallbackName = options.fallbackName || 'file';
  const relativeName = options.preserveRelativePath
    ? sanitizePackageRelativePath(rawName, fallbackName)
    : sanitizePackageFileName(rawName, fallbackName);

  const finalPath = path.resolve(root, relativeName);
  if (!isPathInsideDirectory(root, finalPath)) {
    throw new Error('Package destination escapes package folder');
  }

  const destDir = path.dirname(finalPath);
  ensureSafeDestinationDirectory(root, realRoot, destDir);
  assertFinalDestinationInsideRoot(realRoot, destDir, finalPath);
  return finalPath;
}

function assertSafeCopySource(sourcePath) {
  if (!sourcePath || typeof sourcePath !== 'string' || sourcePath.includes('\0')) {
    throw new Error('Invalid source path');
  }

  const stat = fs.lstatSync(sourcePath);
  if (stat.isSymbolicLink()) {
    throw new Error('Symlink source files are not copied');
  }
  if (!stat.isFile()) {
    throw new Error('Source is not a regular file');
  }
}

function copyFileIntoPackage(sourcePath, destFolder, rawName, options = {}) {
  assertSafeCopySource(sourcePath);
  const finalPath = resolveUniquePackagePath(destFolder, rawName, options);
  const copyFlags = fs.constants.COPYFILE_EXCL | (fs.constants.COPYFILE_FICLONE || 0);
  fs.copyFileSync(sourcePath, finalPath, copyFlags);
  return finalPath;
}

function writeFileIntoPackage(destFolder, rawName, data, options = {}) {
  const finalPath = resolveUniquePackagePath(destFolder, rawName, options);
  fs.writeFileSync(finalPath, data, { flag: 'wx' });
  return finalPath;
}

function writeFileIntoPackageExact(destFolder, rawName, data, options = {}) {
  const finalPath = resolveExactPackagePath(destFolder, rawName, options);
  const existing = lstatIfExists(finalPath);
  const overwrite = options.overwrite === true;

  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error('Package destination file is a symlink');
    }
    if (!existing.isFile()) {
      throw new Error('Package destination is not a regular file');
    }
    if (!overwrite) {
      throw new Error('Package destination already exists');
    }
  }

  const flags = existing
    ? fs.constants.O_WRONLY | fs.constants.O_TRUNC
    : fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const noFollow = Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0;
  let fd = null;
  try {
    fd = fs.openSync(finalPath, flags | noFollow, 0o666);
    fs.writeFileSync(fd, data);
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return finalPath;
}

const PACKAGE_WRITER_MAX_COLLISION_REFRESHES = 4;

/**
 * Per-package-folder writer for many files. Produces the same names as
 * resolveUniquePackagePath / copyFileIntoPackage / writeFileIntoPackage, but
 * validates the package root once and reads each destination directory once,
 * keeping one name allocator per directory instead of re-listing the directory
 * for every file (O(N) instead of O(N^2) directory reads).
 *
 * Every allocation still re-checks that the destination directory is not a
 * symlink and that its real path stays inside the real package root, and
 * refuses a final path that already exists. Writes use O_CREAT | O_EXCL |
 * O_NOFOLLOW; copies use COPYFILE_EXCL. If another writer creates the
 * allocated name first, the directory is re-listed and allocation retried.
 */
function createPackageDirectoryWriter(destFolder) {
  const root = ensureSafePackageDirectory(destFolder);
  const realRoot = realpathSync(root);
  const directories = new Map(); // resolved destDir -> { allocateName }

  const getDirectoryState = (destDir, refresh) => {
    let state = directories.get(destDir);
    if (!state) {
      ensureSafeDestinationDirectory(root, realRoot, destDir);
    }
    if (!state || refresh) {
      // Names this writer already handed out stay reserved across a refresh.
      const allocated = state ? state.allocated : [];
      state = {
        allocated,
        allocateName: createPackageNameAllocator([...fs.readdirSync(destDir), ...allocated]),
      };
      directories.set(destDir, state);
    }
    return state;
  };

  const assertDirectoryStillSafe = destDir => {
    const stat = fs.lstatSync(destDir);
    if (stat.isSymbolicLink()) throw new Error('Package destination directory is a symlink');
    if (!stat.isDirectory()) throw new Error('Package destination parent is not a directory');
  };

  const resolveRelative = (rawName, options) => {
    const fallbackName = options.fallbackName || 'file';
    const relativeName = options.preserveRelativePath
      ? sanitizePackageRelativePath(rawName, fallbackName)
      : sanitizePackageFileName(rawName, fallbackName);
    const candidate = path.resolve(root, relativeName);
    if (!isPathInsideDirectory(root, candidate)) {
      throw new Error('Package destination escapes package folder');
    }
    return { relativeName, destDir: path.dirname(candidate) };
  };

  const allocate = (rawName, options, refresh) => {
    const { relativeName, destDir } = resolveRelative(rawName, options);
    const state = getDirectoryState(destDir, refresh);
    assertDirectoryStillSafe(destDir);
    const allocatedName = state.allocateName(path.basename(relativeName));
    state.allocated.push(allocatedName);
    const finalPath = path.join(destDir, allocatedName);
    if (!isPathInsideDirectory(root, finalPath)) {
      throw new Error('Package destination escapes package folder');
    }
    assertFinalDestinationInsideRoot(realRoot, destDir, finalPath);
    return finalPath;
  };

  const withFreshName = (rawName, options, create) => {
    for (let attempt = 0; attempt <= PACKAGE_WRITER_MAX_COLLISION_REFRESHES; attempt++) {
      const finalPath = allocate(rawName, options, attempt > 0);
      if (lstatIfExists(finalPath)) continue;
      if (!create) return finalPath;
      try {
        create(finalPath);
        return finalPath;
      } catch (error) {
        if (error && error.code === 'EEXIST') continue;
        throw error;
      }
    }
    throw new Error('Package destination already exists');
  };

  return {
    root,
    resolveUniquePath(rawName, options = {}) {
      return withFreshName(rawName, options, null);
    },
    writeFile(rawName, data, options = {}) {
      const noFollow = Number.isInteger(fs.constants.O_NOFOLLOW) ? fs.constants.O_NOFOLLOW : 0;
      return withFreshName(rawName, options, finalPath => {
        const fd = fs.openSync(
          finalPath,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
          0o666
        );
        try {
          fs.writeFileSync(fd, data);
        } finally {
          fs.closeSync(fd);
        }
      });
    },
    copyFile(sourcePath, rawName, options = {}) {
      assertSafeCopySource(sourcePath);
      const copyFlags = fs.constants.COPYFILE_EXCL | (fs.constants.COPYFILE_FICLONE || 0);
      return withFreshName(rawName, options, finalPath => {
        fs.copyFileSync(sourcePath, finalPath, copyFlags);
      });
    },
  };
}

function removeCreatedPackageFiles(destFolder, filePaths) {
  const root = path.resolve(destFolder);
  const rootStat = lstatIfExists(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;

  const realRoot = realpathSync(root);
  let removed = 0;
  for (const filePath of filePaths || []) {
    try {
      const candidate = path.resolve(String(filePath || ''));
      if (!isPathInsideDirectory(root, candidate)) continue;

      const stat = lstatIfExists(candidate);
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
      if (!isPathInsideDirectory(realRoot, realpathSync(path.dirname(candidate)))) continue;

      fs.unlinkSync(candidate);
      removed += 1;
    } catch (error) {
      // Preserve the original admission failure while cleanup remains best effort.
    }
  }
  return removed;
}

// --- Directory bundles (a document that is a folder, such as a .key package) ---

const DIRECTORY_BUNDLE_LIMITS = Object.freeze({
  maxDepth: 16,
  maxEntries: 25000,
  // Same ceiling as ADMISSION_LIMITS.archiveFileBytes, for the same document zipped.
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
});
const BUNDLE_COPY_BUFFER_BYTES = 1024 * 1024;

// Copying is written as steps (generators that pause after each chunk or file) so
// one implementation serves both the synchronous Quick Package copy and the
// package worker, which reports progress between steps.
function drainSteps(steps) {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

// O_NONBLOCK so that opening a path swapped for a FIFO cannot hang.
const BUNDLE_READ_FLAGS = fs.constants.O_RDONLY |
  (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
const BUNDLE_CREATE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
  (fs.constants.O_NOFOLLOW || 0);

// `stat` must be a bigint stat. Ids and times are strings so entries stay
// exact and can cross JSON and structured clone.
function describeBundleEntry(relPath, stat) {
  if (stat.isSymbolicLink()) throw new Error('Directory bundle contains a symlink');
  const kind = stat.isDirectory() ? 'directory' : (stat.isFile() ? 'file' : null);
  if (!kind) throw new Error('Directory bundle contains a special file');
  return {
    relPath,
    kind,
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: Number(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  };
}

function isSameBundleEntry(left, right) {
  return left.relPath === right.relPath && left.kind === right.kind && left.dev === right.dev &&
    left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs;
}

/**
 * Record every file and folder in a directory bundle, the bundle folder itself
 * included (relPath ''), sorted by relPath. Throws on a symlink, a special file,
 * or a limit. Two captures compare equal only if nothing was added, removed,
 * replaced or written in between.
 */
function captureDirectoryBundleIdentity(bundlePath, options = {}) {
  if (!bundlePath || typeof bundlePath !== 'string' || bundlePath.includes('\0')) {
    throw new Error('Invalid source path');
  }
  const limits = { ...DIRECTORY_BUNDLE_LIMITS, ...options };
  // resolve() also drops a trailing slash, which would make lstat follow a symlink.
  const root = path.resolve(bundlePath);
  const entries = [];
  let totalBytes = 0;

  const visit = (relPath, depth) => {
    const absolutePath = relPath ? path.join(root, relPath) : root;
    const entry = describeBundleEntry(relPath, fs.lstatSync(absolutePath, { bigint: true }));
    if (!relPath && entry.kind !== 'directory') throw new Error('Source is not a directory bundle');
    if (entries.length >= limits.maxEntries) throw new Error('Directory bundle has too many entries');
    entries.push(entry);
    if (entry.kind === 'file') {
      totalBytes += entry.size;
      if (totalBytes > limits.maxTotalBytes) throw new Error('Directory bundle is too large');
      return;
    }
    if (depth > limits.maxDepth) throw new Error('Directory bundle is nested too deeply');
    const names = [];
    const directory = fs.opendirSync(absolutePath);
    try {
      for (let child = directory.readSync(); child; child = directory.readSync()) {
        if (entries.length + names.length >= limits.maxEntries) {
          throw new Error('Directory bundle has too many entries');
        }
        names.push(child.name);
      }
    } finally {
      directory.closeSync();
    }
    for (const name of names) visit(relPath ? `${relPath}/${name}` : name, depth + 1);
    // The listing and the children above were read by path; confirm it was this folder.
    const after = describeBundleEntry(relPath, fs.lstatSync(absolutePath, { bigint: true }));
    if (!isSameBundleEntry(entry, after)) throw new Error('Directory bundle changed while it was read');
  };
  visit('', 0);

  entries.sort((left, right) => (left.relPath < right.relPath ? -1 : left.relPath > right.relPath ? 1 : 0));
  return { root, entries, totalBytes };
}

function isSameDirectoryBundleIdentity(left, right) {
  return Boolean(left && right) && left.root === right.root && left.entries.length === right.entries.length &&
    left.entries.every((entry, index) => isSameBundleEntry(entry, right.entries[index]));
}

// Captured entries are sorted by relPath.
function findBundleEntry(entries, relPath) {
  let low = 0;
  let high = entries.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const candidate = entries[middle].relPath;
    if (candidate === relPath) return entries[middle];
    if (candidate < relPath) low = middle + 1;
    else high = middle - 1;
  }
  return null;
}

// Every separator and drive form is refused, not only those of this platform, so a
// captured path can never resolve differently somewhere else. macOS does allow
// `a\b.jpg` and `C:b.jpg` as file names: a bundle that holds one is refused whole
// (its copy fails, nothing is left behind) rather than copied without that file.
function isSafeBundleRelPath(relPath) {
  return typeof relPath === 'string' && !/[\0\\]/.test(relPath) && !/^[A-Za-z]:/.test(relPath) &&
    relPath.split('/').every(part => part !== '' && part !== '.' && part !== '..');
}

/**
 * Open a file of a captured bundle for reading. `entry` must belong to
 * `identity`, every folder from the bundle root down to it must still be the
 * captured folder, and the opened file must still be the captured file.
 */
function openVerifiedBundleFile(identity, entry) {
  const relPath = entry && entry.relPath;
  if (!isSafeBundleRelPath(relPath)) throw new Error('Directory bundle entry has an unsafe path');
  const root = path.resolve(identity.root);
  const filePath = path.resolve(root, relPath);
  if (!filePath.startsWith(root + path.sep)) throw new Error('Directory bundle entry has an unsafe path');
  const captured = findBundleEntry(identity.entries, relPath);
  if (!captured || captured.kind !== 'file' || !isSameBundleEntry(captured, entry)) {
    throw new Error('Directory bundle entry was not captured');
  }
  const parts = relPath.split('/');
  for (let depth = 0; depth < parts.length; depth += 1) {
    const folder = parts.slice(0, depth).join('/');
    const expected = findBundleEntry(identity.entries, folder);
    const current = describeBundleEntry(folder, fs.lstatSync(path.join(root, folder), { bigint: true }));
    if (!expected || expected.kind !== 'directory' || !isSameBundleEntry(expected, current)) {
      throw new Error('Directory bundle folder changed while it was read');
    }
  }

  const fd = fs.openSync(filePath, BUNDLE_READ_FLAGS);
  try {
    if (!isSameBundleEntry(entry, describeBundleEntry(entry.relPath, fs.fstatSync(fd, { bigint: true })))) {
      throw new Error('Directory bundle changed while it was read');
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

// Reads a captured file once through `buffer`, writing each chunk to `outputFd`
// unless that is null. Returns the SHA-256 of the bytes read.
function* digestVerifiedBundleFile(identity, entry, buffer, outputFd = null) {
  const digest = crypto.createHash('sha256');
  const inputFd = openVerifiedBundleFile(identity, entry);
  try {
    for (let position = 0; position < entry.size;) {
      const read = fs.readSync(inputFd, buffer, 0, Math.min(buffer.length, entry.size - position), position);
      if (read === 0) throw new Error('Directory bundle changed while it was copied');
      digest.update(buffer.subarray(0, read));
      for (let written = 0; outputFd !== null && written < read;) {
        written += fs.writeSync(outputFd, buffer, written, read - written);
      }
      position += read;
      yield;
    }
    return digest.digest('hex');
  } finally {
    fs.closeSync(inputFd);
  }
}

function isSameInode(targetPath, created) {
  const stat = fs.lstatSync(targetPath, { bigint: true });
  return stat.dev === created.dev && stat.ino === created.ino &&
    (created.directory ? stat.isDirectory() : stat.isFile());
}

// Removes only the files and folders this copy created; a folder that has since
// gained other content is left in place.
function removeCreatedBundleEntries(created) {
  for (const item of [...created].reverse()) {
    try {
      if (!isSameInode(item.path, item)) continue;
      if (item.directory) fs.rmdirSync(item.path);
      else fs.unlinkSync(item.path);
    } catch (error) {
      // Preserve the original copy failure while cleanup remains best effort.
    }
  }
}

// The finished copy must hold exactly what was created, one for one. Entries are
// matched by inode and names compared in NFC, because HFS+ lists names in NFD.
// File contents are then read back and compared with the bytes that were copied.
//
// Times are compared exactly. A volume that rewrites them after a file is closed
// (some SMB servers, or a synced folder) therefore fails the copy instead of
// weakening the check: a changed time is also how a later write would show.
//
// Returns the copy's entries, each file with its SHA-256.
function* assertCopiedBundleMatches(copied, created, buffer) {
  const digests = new Map(); // copied file entry -> expected SHA-256
  const expected = new Map(created.map(record => [`${record.dev}:${record.ino}`, record]));
  const matches = copied.entries.length === created.length && copied.entries.every(entry => {
    const key = `${entry.dev}:${entry.ino}`;
    const record = expected.get(key);
    expected.delete(key);
    if (record && !record.directory) digests.set(entry, record.sha256);
    return record && entry.relPath.normalize('NFC') === record.relPath.normalize('NFC') &&
      entry.kind === (record.directory ? 'directory' : 'file') && (record.directory ||
        (entry.size === record.size && entry.mtimeNs === record.mtimeNs && entry.ctimeNs === record.ctimeNs));
  });
  if (!matches) throw new Error('Package copy changed before it was finished');
  yield* assertBundleDigests(copied, digests, buffer);
  return copied.entries.map(entry => (digests.has(entry) ? { ...entry, sha256: digests.get(entry) } : { ...entry }));
}

function* assertBundleDigests(copied, digests, buffer) {
  for (const [entry, sha256] of digests) {
    if ((yield* digestVerifiedBundleFile(copied, entry, buffer)) !== sha256) {
      throw new Error('Package copy does not match the source bundle');
    }
  }
}

/**
 * Steps that check a finished copy again: the same files and folders, unchanged
 * since `entries` was returned by the copy, holding the same bytes.
 */
function* verifyDirectoryBundleCopySteps(bundlePath, entries, limits = {}) {
  const copied = captureDirectoryBundleIdentity(bundlePath, limits);
  if (copied.entries.length !== entries.length ||
    !copied.entries.every((entry, index) => isSameBundleEntry(entry, entries[index]))) {
    throw new Error('Package copy changed before it was finished');
  }
  const digests = new Map();
  copied.entries.forEach((entry, index) => { if (entry.kind === 'file') digests.set(entry, entries[index].sha256); });
  yield* assertBundleDigests(copied, digests, Buffer.allocUnsafe(BUNDLE_COPY_BUFFER_BYTES));
}

function isInsideRealDirectory(realRoot, targetPath) {
  let existing = path.resolve(targetPath);
  while (!lstatIfExists(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  return isPathInsideDirectory(realRoot, realpathSync(existing));
}

/**
 * Copy a directory bundle into a package folder under a unique name.
 *
 * Names inside the bundle are kept exactly. Each source file is opened without
 * following symlinks and must still be the captured file; the whole bundle is
 * captured again afterwards, and the copy is checked against what was created.
 * Any difference, or any other failure, removes the partial copy and throws.
 * Pass `expectedIdentity` to also require that the bundle has not changed since
 * an earlier capture.
 *
 * @returns {{finalPath: string, identity: object, verify: Function, cleanup: Function}}
 * The identity belongs to the source. The caller can recheck the finished
 * copy or remove its owned entries if a later package step fails.
 */
function copyDirectoryBundleIntoPackage(sourcePath, destFolder, rawName, options = {}) {
  const { expectedIdentity = null, limits = {}, ...nameOptions } = options;
  const identity = captureDirectoryBundleIdentity(sourcePath, limits);
  if (expectedIdentity && !isSameDirectoryBundleIdentity(expectedIdentity, identity)) {
    throw new Error('Directory bundle changed before it was copied');
  }
  if (!destFolder || typeof destFolder !== 'string' || destFolder.includes('\0')) {
    throw new Error('Invalid package output folder');
  }
  if (isInsideRealDirectory(realpathSync(identity.root), destFolder)) {
    throw new Error('Package output folder is inside the source bundle');
  }

  const finalPath = resolveUniquePackagePath(destFolder, rawName, nameOptions);
  const created = [];
  try {
    const entries = drainSteps(copyDirectoryBundleSteps(identity, finalPath, created, limits));
    return {
      finalPath, identity,
      verify: () => drainSteps(verifyDirectoryBundleCopySteps(finalPath, entries, limits)),
      cleanup: () => removeCreatedBundleEntries(created),
    };
  } catch (error) {
    removeCreatedBundleEntries(created);
    throw error;
  }
}

/**
 * Steps that copy the captured bundle `identity` to the new folder `outputRoot`,
 * which must not exist. Pauses after creating each item and after each chunk, the
 * first time with only `outputRoot` itself created. Every item is added to
 * `created` as soon as it exists; on failure the caller removes those with
 * removeCreatedBundleEntries. Returns the verified entries of the copy.
 */
function* copyDirectoryBundleSteps(identity, outputRoot, created, limits = {}) {
  const directories = new Map(); // relPath -> created directory record
  const buffer = Buffer.allocUnsafe(BUNDLE_COPY_BUFFER_BYTES);
  // Sorted by relPath, so a folder always precedes its contents.
  for (const entry of identity.entries) {
    if (entry.relPath && !isSafeBundleRelPath(entry.relPath)) throw new Error('Directory bundle entry has an unsafe path');
    const outputPath = entry.relPath ? path.join(outputRoot, entry.relPath) : outputRoot;
    if (entry.relPath) {
      const parentPath = path.posix.dirname(entry.relPath);
      const parent = directories.get(parentPath === '.' ? '' : parentPath);
      if (!isSameInode(parent.path, parent)) throw new Error('Package destination directory was replaced');
    }
    if (entry.kind === 'directory') {
      fs.mkdirSync(outputPath, { mode: 0o700 }); // fails if the name exists
      const { dev, ino } = fs.lstatSync(outputPath, { bigint: true });
      const record = { path: outputPath, directory: true, dev, ino, relPath: entry.relPath };
      created.push(record);
      directories.set(entry.relPath, record);
      yield;
      continue;
    }
    const outputFd = fs.openSync(outputPath, BUNDLE_CREATE_FLAGS, 0o600);
    try {
      const { dev, ino } = fs.fstatSync(outputFd, { bigint: true });
      const record = { path: outputPath, directory: false, dev, ino, relPath: entry.relPath, size: entry.size };
      created.push(record);
      yield; // The worker must obtain ownership acknowledgement before writing.
      if (!isSameInode(outputPath, record) || fs.fstatSync(outputFd, { bigint: true }).nlink !== 1n) {
        throw new Error('Package destination file was replaced');
      }
      record.sha256 = yield* digestVerifiedBundleFile(identity, entry, buffer, outputFd);
      // Some filesystems assign the final inode number on the first write.
      const finished = fs.fstatSync(outputFd, { bigint: true });
      Object.assign(record, {
        dev: finished.dev, ino: finished.ino, mtimeNs: String(finished.mtimeNs), ctimeNs: String(finished.ctimeNs),
      });
    } finally {
      fs.closeSync(outputFd);
    }
    yield;
  }
  if (!isSameDirectoryBundleIdentity(identity, captureDirectoryBundleIdentity(identity.root, limits))) {
    throw new Error('Directory bundle changed while it was copied');
  }
  return yield* assertCopiedBundleMatches(captureDirectoryBundleIdentity(outputRoot, limits), created, buffer);
}

module.exports = {
  FALLBACK_EXTENSION_FOLDER,
  FONTS_PACKAGE_FOLDER,
  PACKAGE_OUTPUT_LAYOUT_MODES,
  PackageNameAllocationError,
  truncatePackageComponent,
  sanitizePackageFileName,
  sanitizePackageRelativePath,
  getPackageExtensionFolderName,
  getPackageOutputRelativePath,
  getPackageGroupedOutputRelativePath,
  normalizePackageOutputLayoutMode,
  packageCollisionKey,
  createPackageNameAllocator,
  isPathInsideDirectory,
  isInsideRealDirectory,
  ensureSafePackageDirectory,
  resolveUniquePackagePath,
  resolveExactPackagePath,
  assertSafeCopySource,
  copyFileIntoPackage,
  createPackageDirectoryWriter,
  removeCreatedPackageFiles,
  writeFileIntoPackage,
  writeFileIntoPackageExact,
  DIRECTORY_BUNDLE_LIMITS,
  captureDirectoryBundleIdentity,
  isSafeBundleRelPath,
  isSameDirectoryBundleIdentity,
  openVerifiedBundleFile,
  copyDirectoryBundleIntoPackage,
  drainSteps,
  copyDirectoryBundleSteps,
  verifyDirectoryBundleCopySteps,
  removeCreatedBundleEntries,
};
