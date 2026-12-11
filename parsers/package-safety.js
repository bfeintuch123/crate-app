'use strict';

const fs = require('fs');
const path = require('path');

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
  return rawName => {
    const safeName = sanitizePackageFileName(rawName, 'file');
    const ext = path.extname(safeName);
    const base = path.basename(safeName, ext);
    const attemptedKeys = new Set();
    for (let counter = 0; counter < maxAttempts; counter++) {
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
  ensureSafePackageDirectory,
  resolveUniquePackagePath,
  resolveExactPackagePath,
  assertSafeCopySource,
  copyFileIntoPackage,
  createPackageDirectoryWriter,
  removeCreatedPackageFiles,
  writeFileIntoPackage,
  writeFileIntoPackageExact,
};
