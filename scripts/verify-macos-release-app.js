'use strict';

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const packageJson = require('../package.json');
const afterPack = require('./patch-helper-info-plists');
const {
  RUNTIME_PARSER_FILES,
  hasThinArm64ExecuteHeader,
  hasThinX86_64ExecuteHeader,
  hasUniversalExecuteHeader,
  inspectNativeHelperResource,
  parseUniversalMachOSlices,
  resolveAsarPath,
  verifyPackagedAppContents,
} = require('./verify-app-contents');

const EXPECTED_FUSES = Object.freeze({
  RunAsNode: false,
  EnableCookieEncryption: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  LoadBrowserProcessSpecificV8Snapshot: false,
  GrantFileProtocolExtraPrivileges: true,
  WasmTrapHandlers: true,
});

const PUBLIC_APP_ID = 'com.crate.app';
const PUBLIC_TEAM_ID = 'YY7WDMUFWJ';
const EXPECTED_ARCHITECTURE = 'universal';
const EXPECTED_ARCHITECTURES = Object.freeze(['arm64', 'x86_64']);
const EXPECTED_MINIMUM_SYSTEM_VERSION = '13.0';
const SAFE_GIT_ARGUMENT_PREFIX = Object.freeze([
  '--no-optional-locks',
  '--no-replace-objects',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
]);
const ELECTRON_FUSE_SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX', 'ascii');
const EXPECTED_ELECTRON_ARCHIVE_ROOT_ENTRIES = Object.freeze([
  'Electron.app',
  'LICENSE',
  'LICENSES.chromium.html',
  'version',
]);

const EXPECTED_RUNTIME_ENTITLEMENTS = Object.freeze([
  'com.apple.security.cs.allow-jit',
  'com.apple.security.cs.allow-unsigned-executable-memory',
  'com.apple.security.cs.disable-library-validation',
]);

const EXPECTED_MAIN_ENTITLEMENTS = Object.freeze([
  ...EXPECTED_RUNTIME_ENTITLEMENTS,
  'com.apple.security.automation.apple-events',
].sort());

const EXPECTED_HELPER_ENTITLEMENTS = Object.freeze([...EXPECTED_RUNTIME_ENTITLEMENTS].sort());

const EXPECTED_PRIVACY_USAGE_KEYS = Object.freeze(['NSAppleEventsUsageDescription']);
const EXPECTED_MAIN_INFO_KEYS = Object.freeze([
  'CFBundleDisplayName',
  'CFBundleExecutable',
  'CFBundleIconFile',
  'CFBundleIdentifier',
  'CFBundleInfoDictionaryVersion',
  'CFBundleName',
  'CFBundlePackageType',
  'CFBundleShortVersionString',
  'CFBundleURLTypes',
  'CFBundleVersion',
  'DTCompiler',
  'DTSDKBuild',
  'DTSDKName',
  'DTXcode',
  'DTXcodeBuild',
  'ElectronAsarIntegrity',
  'LSApplicationCategoryType',
  'LSEnvironment',
  'LSMinimumSystemVersion',
  'NSAppTransportSecurity',
  'NSAppleEventsUsageDescription',
  'NSHighResolutionCapable',
  'NSHumanReadableCopyright',
  'NSMainNibFile',
  'NSPrefersDisplaySafeAreaCompatibilityMode',
  'NSPrincipalClass',
  'NSQuitAlwaysKeepsWindows',
  'NSRequiresAquaSystemAppearance',
  'NSSupportsAutomaticGraphicsSwitching',
].sort());
const EXPECTED_HELPER_INFO_KEYS = Object.freeze([
  'CFBundleDisplayName',
  'CFBundleExecutable',
  'CFBundleIdentifier',
  'CFBundleName',
  'CFBundlePackageType',
  'CFBundleVersion',
  'DTCompiler',
  'DTSDKBuild',
  'DTSDKName',
  'DTXcode',
  'DTXcodeBuild',
  'ElectronAsarIntegrity',
  'LSEnvironment',
  'LSUIElement',
  'NSAppleEventsUsageDescription',
  'NSSupportsAutomaticGraphicsSwitching',
].sort());
const BUILD_METADATA_KEYS = Object.freeze([
  'DTCompiler',
  'DTSDKBuild',
  'DTSDKName',
  'DTXcode',
  'DTXcodeBuild',
]);

const EXPECTED_HELPER_COUNT = 4;
const EXPECTED_FUSE_VERSION = '1';
const EXPECTED_FUSE_INDICES = Object.freeze([0, 1, 2, 3, 4, 5, 6, 7, 8]);
const FUSE_INDEX_BY_NAME = Object.freeze({
  RunAsNode: 0,
  EnableCookieEncryption: 1,
  EnableNodeOptionsEnvironmentVariable: 2,
  EnableNodeCliInspectArguments: 3,
  EnableEmbeddedAsarIntegrityValidation: 4,
  OnlyLoadAppFromAsar: 5,
  LoadBrowserProcessSpecificV8Snapshot: 6,
  GrantFileProtocolExtraPrivileges: 7,
  WasmTrapHandlers: 8,
});
const EXPECTED_NESTED_BUNDLE_NAMES = Object.freeze([
  'Electron Framework.framework',
  'Mantle.framework',
  'ReactiveObjC.framework',
  'Squirrel.framework',
]);
const EXPECTED_NESTED_BUNDLE_IDENTIFIERS = Object.freeze({
  'Electron Framework.framework': 'com.github.Electron.framework',
  'Mantle.framework': 'com.electron.mantle',
  'ReactiveObjC.framework': 'com.electron.reactive',
  'Squirrel.framework': 'com.github.Squirrel',
});
const EXPECTED_ASAR_INTEGRITY_PATH = 'Resources/app.asar';
const EXPECTED_APP_UPDATE_METADATA = Buffer.from(
  'owner: bfeintuch123\n' +
  'repo: crate-app\n' +
  'provider: github\n' +
  'updaterCacheDirName: crate-app-updater\n',
  'utf8'
);
const SOURCE_BOUND_ENTRIES = Object.freeze([
  'main.js',
  'startup-phase-journal.js',
  'runtime-identity.json',
  'account-config.json',
  'account-config.js',
  'account-credential-store.js',
  'account-provider.js',
  'account-session.js',
  'preload.js',
  'provenance.js',
  'diagnostic-summary.js',
  'renderer/app.js',
  'renderer/fonts/OFL.txt',
  'renderer/fonts/playfair-display-cyrillic.woff2',
  'renderer/fonts/playfair-display-latin-ext.woff2',
  'renderer/fonts/playfair-display-latin.woff2',
  'renderer/fonts/playfair-display-vietnamese.woff2',
  'renderer/index.html',
  'renderer/styles.css',
  'assets/tray-icon.png',
  ...RUNTIME_PARSER_FILES.map(fileName => `parsers/${fileName}`),
]);
const EXTERNAL_SOURCE_BOUND_ENTRIES = Object.freeze([
  Object.freeze({
    artifact: 'Contents/Resources/icon.icns',
    source: 'assets/icon.icns',
  }),
]);
const NATIVE_HELPER_SOURCE_DIR = 'native/crate-helper';
const NATIVE_HELPER_SOURCE_FILES = Object.freeze([
  'main.swift',
  'PsdParser.swift',
  'PdfAiParser.swift',
  'PackageOps.swift',
  'WatchOps.swift',
  'FsEventsOps.swift',
  'FontOps.swift',
]);
// Must stay token-for-token identical to scripts/build-native-helper.sh.
const NATIVE_HELPER_SWIFTC_TARGETS = Object.freeze([
  'arm64-apple-macosx13.0',
  'x86_64-apple-macosx13.0',
]);
const NATIVE_HELPER_SWIFTC_ARGS = Object.freeze([
  '-O',
  '-whole-module-optimization',
  '-parse-as-library',
  '-lz',
  '-framework',
  'Foundation',
  '-framework',
  'CryptoKit',
  '-framework',
  'CoreText',
  '-framework',
  'CoreServices',
]);
const NATIVE_HELPER_IDENTIFIER = 'crate-helper';

function nativeHelperDeveloperIdRequirement(teamIdentifier) {
  if (!/^[A-Z0-9]{10}$/u.test(String(teamIdentifier || ''))) return null;
  return `identifier "${NATIVE_HELPER_IDENTIFIER}" and anchor apple generic and ` +
    'certificate 1[field.1.2.840.113635.100.6.2.6] exists and ' +
    'certificate leaf[field.1.2.840.113635.100.6.1.13] exists and ' +
    `certificate leaf[subject.OU] = "${teamIdentifier}"`;
}

const EXPECTED_NATIVE_HELPER_REQUIREMENT = nativeHelperDeveloperIdRequirement(PUBLIC_TEAM_ID);
const SOURCE_BOUND_ENTRY_COUNT = SOURCE_BOUND_ENTRIES.length +
  EXTERNAL_SOURCE_BOUND_ENTRIES.length;
const EXPECTED_PACKAGED_MANIFEST_KEYS = Object.freeze([
  'dependencies',
  'description',
  'main',
  'name',
  'overrides',
  'productName',
  'version',
]);
const NESTED_CODE_BUNDLE_SUFFIXES = Object.freeze([
  '.app',
  '.appex',
  '.framework',
  '.plugin',
  '.xpc',
]);
const DEPENDENCY_EXCLUDED_NAMES = new Set([
  '.DS_Store',
  '.circleci',
  '.eslintrc',
  '.flowconfig',
  '.git',
  '.gitattributes',
  '.github',
  '.gitignore',
  '.gitkeep',
  '.hg',
  '.husky',
  '.idea',
  '.jshintrc',
  '.npmignore',
  '.nyc_output',
  '.svn',
  '.vs',
  '.yarn-integrity',
  '.yarn-metadata.json',
  'CHANGELOG.md',
  'CVS',
  'ChangeLog',
  'Changelog',
  'Changelog.md',
  'RCS',
  'SCCS',
  '__pycache__',
  'appveyor.yml',
  'binding.gyp',
  'bun.lock',
  'bun.lockb',
  'changelog.md',
  'circle.yml',
  'electron-builder.env',
  'node_gyp_bins',
  'node_modules',
  'npm-debug.log',
  'package-lock.json',
  'pnpm-lock.yaml',
  'thumbs.db',
  '.travis.yml',
  'yarn-error.log',
  'yarn.lock',
]);
const DEPENDENCY_TOP_LEVEL_EXCLUDED_NAMES = new Set([
  '.bin',
  '.coveralls.yml',
  'README',
  'README.md',
  'Readme',
  'Readme.md',
  '__tests__',
  'example',
  'examples',
  'karma.conf.js',
  'powered-test',
  'readme',
  'readme.markdown',
  'readme.md',
  'test',
  'tests',
]);
const DEPENDENCY_EXCLUDED_SUFFIXES = Object.freeze([
  '.a',
  '.cc',
  '.csproj',
  '.d.ts',
  '.forge-meta',
  '.hprof',
  '.iml',
  '.mk',
  '.o',
  '.obj',
  '.orig',
  '.pdb',
  '.pyc',
  '.pyo',
  '.rbc',
  '.sln',
  '.suo',
  '.swp',
  '.xproj',
]);
const DEPENDENCY_MANIFEST_REMOVED_KEYS = new Set([
  'ava',
  'bugs',
  'build',
  'bundleDependencies',
  'contributors',
  'dist',
  'eslintConfig',
  'gitHead',
  'jspm',
  'keywords',
  'nyc',
  'scripts',
  'tags',
  'xo',
]);

function createVerificationError(message, exitCode = 1) {
  const error = new Error(message);
  error.exitCode = exitCode;
  error.isVerificationError = true;
  return error;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasExactTrueKeys(value, expectedKeys) {
  if (!isPlainObject(value)) return false;
  const actualKeys = Object.keys(value).sort();
  return actualKeys.length === expectedKeys.length &&
    actualKeys.every((key, index) => key === expectedKeys[index]) &&
    actualKeys.every(key => value[key] === true);
}

function hasStrictTransportPolicy(infoPlist) {
  const policy = infoPlist && infoPlist.NSAppTransportSecurity;
  return isPlainObject(policy) &&
    Object.keys(policy).length === 1 &&
    policy.NSAllowsArbitraryLoads === false;
}

function privacyUsageKeys(infoPlist) {
  return Object.keys(isPlainObject(infoPlist) ? infoPlist : {})
    .filter(key => /^NS.+UsageDescription$/u.test(key))
    .sort();
}

function hasExactValues(actual, expected) {
  return Array.isArray(actual) &&
    actual.length === expected.length &&
    actual.every((value, index) => value === expected[index]);
}

function hasExactObjectKeys(value, expectedKeys) {
  return isPlainObject(value) && hasExactValues(Object.keys(value).sort(), expectedKeys);
}

function buildMetadata(infoPlist) {
  return Object.fromEntries(BUILD_METADATA_KEYS.map(key => [key, infoPlist && infoPlist[key]]));
}

function hasRequiredBuildMetadata(infoPlist) {
  return infoPlist.DTCompiler === 'com.apple.compilers.llvm.clang.1_0' &&
    /^[A-Z0-9]+$/u.test(String(infoPlist.DTSDKBuild || '')) &&
    /^macosx\d+(?:\.\d+)*$/u.test(String(infoPlist.DTSDKName || '')) &&
    /^\d+$/u.test(String(infoPlist.DTXcode || '')) &&
    /^[A-Z0-9]+$/u.test(String(infoPlist.DTXcodeBuild || ''));
}

function hasApprovedMainInfoPlist(infoPlist, options = {}) {
  const executableName = options.expectedExecutableName;
  const appId = options.expectedAppId;
  const version = options.expectedVersion;
  const escapedExecutable = String(executableName || '').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return hasExactObjectKeys(infoPlist, EXPECTED_MAIN_INFO_KEYS) &&
    hasRequiredBuildMetadata(infoPlist) &&
    infoPlist.CFBundleDisplayName === executableName &&
    infoPlist.CFBundleExecutable === executableName &&
    infoPlist.CFBundleName === executableName &&
    infoPlist.CFBundleIdentifier === appId &&
    infoPlist.CFBundleInfoDictionaryVersion === '6.0' &&
    isDeepStrictEqual(infoPlist.CFBundleURLTypes, [{ CFBundleURLName: 'Crate account sign-in', CFBundleTypeRole: 'Editor', CFBundleURLSchemes: ['com.get-crate.app'] }]) &&
    infoPlist.CFBundlePackageType === 'APPL' &&
    infoPlist.CFBundleShortVersionString === version &&
    infoPlist.CFBundleVersion === version &&
    infoPlist.CFBundleIconFile === 'icon.icns' &&
    infoPlist.LSApplicationCategoryType === packageJson.build.mac.category &&
    infoPlist.LSMinimumSystemVersion === EXPECTED_MINIMUM_SYSTEM_VERSION &&
    infoPlist.NSMainNibFile === 'MainMenu' &&
    infoPlist.NSPrincipalClass === 'AtomApplication' &&
    infoPlist.NSHighResolutionCapable === true &&
    infoPlist.NSPrefersDisplaySafeAreaCompatibilityMode === false &&
    infoPlist.NSQuitAlwaysKeepsWindows === false &&
    infoPlist.NSRequiresAquaSystemAppearance === false &&
    infoPlist.NSSupportsAutomaticGraphicsSwitching === true &&
    isDeepStrictEqual(infoPlist.LSEnvironment, { MallocNanoZone: '0' }) &&
    new RegExp(`^Copyright \\u00a9 \\d{4} ${escapedExecutable}$`, 'u')
      .test(String(infoPlist.NSHumanReadableCopyright || ''));
}

function expectedHelperIdentifier(helperName, appId) {
  const roleMatch = String(helperName || '').match(/ Helper(?: \((GPU|Plugin|Renderer)\))?\.app$/u);
  if (!roleMatch) return null;
  return `${appId}.helper${roleMatch[1] ? `.${roleMatch[1]}` : ''}`;
}

function hasApprovedHelperInfoPlist(infoPlist, helperName, options = {}) {
  const executableName = options.expectedExecutableName;
  const appId = options.expectedAppId;
  const version = options.expectedVersion;
  const helperExecutable = helperName.slice(0, -'.app'.length);
  const roleMatch = helperName.match(/ Helper(?: \((GPU|Plugin|Renderer)\))?\.app$/u);
  const helperRoleName = roleMatch && roleMatch[1] ? ` (${roleMatch[1]})` : '';
  return helperName.startsWith(`${executableName} Helper`) &&
    hasExactObjectKeys(infoPlist, EXPECTED_HELPER_INFO_KEYS) &&
    hasRequiredBuildMetadata(infoPlist) &&
    isDeepStrictEqual(buildMetadata(infoPlist), options.expectedBuildMetadata) &&
    hasValidAsarIntegrity(infoPlist) &&
    isDeepStrictEqual(infoPlist.ElectronAsarIntegrity, options.expectedAsarIntegrity) &&
    infoPlist.CFBundleDisplayName === helperExecutable &&
    infoPlist.CFBundleExecutable === helperExecutable &&
    infoPlist.CFBundleIdentifier === expectedHelperIdentifier(helperName, appId) &&
    infoPlist.CFBundleName === `Electron Helper${helperRoleName}` &&
    infoPlist.CFBundlePackageType === 'APPL' &&
    infoPlist.CFBundleVersion === version &&
    infoPlist.LSUIElement === true &&
    infoPlist.NSAppleEventsUsageDescription === afterPack.APPLE_EVENTS_USAGE_DESCRIPTION &&
    infoPlist.NSSupportsAutomaticGraphicsSwitching === true &&
    isDeepStrictEqual(infoPlist.LSEnvironment, { MallocNanoZone: '0' });
}

function hasApprovedSignatureMetadata(metadata, expectedIdentifier, expectedTeamId) {
  return isPlainObject(metadata) &&
    metadata.identifier === expectedIdentifier &&
    metadata.teamIdentifier === expectedTeamId &&
    /^[a-f0-9]{64}$/u.test(String(metadata.codeDirectoryHash || '')) &&
    Array.isArray(metadata.authorities) &&
    metadata.authorities.some(authority => /^Developer ID Application:/u.test(authority)) &&
    metadata.hardenedRuntime === true &&
    metadata.timestamped === true;
}

function hasApprovedNestedSignature(signature, expectedIdentifier, expectedTeamId) {
  return isPlainObject(signature) &&
    signature.valid === true &&
    hasApprovedSignatureMetadata(signature, expectedIdentifier, expectedTeamId) &&
    isPlainObject(signature.architectures) &&
    hasExactObjectKeys(signature.architectures, EXPECTED_ARCHITECTURES) &&
    EXPECTED_ARCHITECTURES.every(arch => hasApprovedSignatureMetadata(
      signature.architectures[arch],
      expectedIdentifier,
      expectedTeamId
    ));
}

function hasApprovedEntitlementsByArch(entitlementsByArch, expectedKeys) {
  return isPlainObject(entitlementsByArch) &&
    hasExactObjectKeys(entitlementsByArch, EXPECTED_ARCHITECTURES) &&
    EXPECTED_ARCHITECTURES.every(arch => hasExactTrueKeys(entitlementsByArch[arch], expectedKeys));
}

function hasEmptyEntitlementsByArch(entitlementsByArch) {
  return isPlainObject(entitlementsByArch) &&
    hasExactObjectKeys(entitlementsByArch, EXPECTED_ARCHITECTURES) &&
    EXPECTED_ARCHITECTURES.every(arch => (
      isPlainObject(entitlementsByArch[arch]) && Object.keys(entitlementsByArch[arch]).length === 0
    ));
}

function hasValidAsarIntegrity(infoPlist) {
  const integrity = infoPlist && infoPlist.ElectronAsarIntegrity;
  if (!isPlainObject(integrity) || Object.keys(integrity).length !== 1) return false;
  const appAsar = integrity[EXPECTED_ASAR_INTEGRITY_PATH];
  return isPlainObject(appAsar) &&
    Object.keys(appAsar).sort().join(',') === 'algorithm,hash' &&
    appAsar.algorithm === 'SHA256' &&
    typeof appAsar.hash === 'string' &&
    /^[a-f0-9]{64}$/u.test(appAsar.hash);
}

function asarIntegrityMatches(infoPlist, actualHash) {
  if (!hasValidAsarIntegrity(infoPlist) || !/^[a-f0-9]{64}$/u.test(String(actualHash || ''))) {
    return false;
  }
  return infoPlist.ElectronAsarIntegrity[EXPECTED_ASAR_INTEGRITY_PATH].hash === actualHash;
}

function expectedAsarFileIntegrity(bytes, blockSize) {
  if (!Buffer.isBuffer(bytes) || !Number.isSafeInteger(blockSize) || blockSize < 1) return null;
  const blocks = [];
  for (let offset = 0; offset < bytes.length; offset += blockSize) {
    blocks.push(hashBuffer(bytes.subarray(offset, Math.min(offset + blockSize, bytes.length))));
  }
  if (blocks.length === 0) blocks.push(hashBuffer(bytes));
  return {
    algorithm: 'SHA256',
    hash: hashBuffer(bytes),
    blockSize,
    blocks,
  };
}

function hasMachOMagic(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return false;
  return [
    0xfeedface,
    0xcefaedfe,
    0xfeedfacf,
    0xcffaedfe,
    0xcafebabe,
    0xbebafeca,
    0xcafebabf,
    0xbfbafeca,
  ].includes(bytes.readUInt32BE(0));
}

function verifyAsarFileIntegrity(asar, asarPath, options = {}) {
  const invalid = (checkedFileCount = 0, failedFileCount = 1) => ({
    valid: false,
    checkedFileCount,
    failedFileCount,
  });
  if (!asar || typeof asar.listPackage !== 'function' || typeof asar.statFile !== 'function' ||
      typeof asar.extractFile !== 'function' || typeof asarPath !== 'string' || asarPath.length === 0) {
    return invalid();
  }

  let entries;
  try {
    entries = asar.listPackage(asarPath);
  } catch (error) {
    return invalid();
  }
  if (!Array.isArray(entries) || entries.length === 0) return invalid();

  let checkedFileCount = 0;
  let failedFileCount = 0;
  for (const entry of entries) {
    const normalized = String(entry || '').replace(/^\/+/u, '');
    if (!normalized || normalized === '.' || normalized === '..' ||
        path.isAbsolute(normalized) || path.normalize(normalized).startsWith(`..${path.sep}`)) {
      failedFileCount += 1;
      continue;
    }

    try {
      const metadata = asar.statFile(asarPath, normalized, false);
      if (!isPlainObject(metadata)) {
        failedFileCount += 1;
        continue;
      }
      if (isPlainObject(metadata.files) || typeof metadata.link === 'string') {
        continue;
      }
      checkedFileCount += 1;
      const integrity = metadata.integrity;
      const validSchema = Number.isSafeInteger(metadata.size) &&
        metadata.size >= 0 &&
        isPlainObject(integrity) &&
        Object.keys(integrity).sort().join(',') === 'algorithm,blockSize,blocks,hash' &&
        integrity.algorithm === 'SHA256' &&
        /^[a-f0-9]{64}$/u.test(String(integrity.hash || '')) &&
        Number.isSafeInteger(integrity.blockSize) &&
        integrity.blockSize >= 1 &&
        Array.isArray(integrity.blocks) &&
        integrity.blocks.length === Math.max(1, Math.ceil(metadata.size / integrity.blockSize)) &&
        integrity.blocks.every(block => /^[a-f0-9]{64}$/u.test(String(block || '')));
      if (!validSchema) {
        failedFileCount += 1;
        continue;
      }

      const bytes = Buffer.from(asar.extractFile(asarPath, normalized));
      const rawBytesMatch = metadata.size === bytes.length &&
        isDeepStrictEqual(integrity, expectedAsarFileIntegrity(bytes, integrity.blockSize));
      const preSignEvidence = options.authenticatedNativeEvidence instanceof Map
        ? options.authenticatedNativeEvidence.get(normalized)
        : null;
      const authenticatedSignedNative = !rawBytesMatch &&
        metadata.unpacked === true &&
        isPlainObject(preSignEvidence) &&
        Object.keys(preSignEvidence).sort().join(',') === 'integrity,size' &&
        metadata.size === preSignEvidence.size &&
        isDeepStrictEqual(integrity, preSignEvidence.integrity) &&
        hasMachOMagic(bytes);
      if (!rawBytesMatch && !authenticatedSignedNative) {
        failedFileCount += 1;
      }
    } catch (error) {
      failedFileCount += 1;
    }
  }

  return {
    valid: checkedFileCount > 0 && failedFileCount === 0,
    checkedFileCount,
    failedFileCount,
  };
}

function isSafeExecutableName(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    path.basename(value) === value;
}

function parseCodeSignatureMetadata(output) {
  const metadata = {
    identifier: null,
    teamIdentifier: null,
    codeDirectoryHash: null,
    authorities: [],
    hardenedRuntime: false,
    timestamped: false,
  };

  for (const line of String(output || '').split(/\r?\n/u)) {
    if (line.startsWith('Identifier=')) metadata.identifier = line.slice('Identifier='.length).trim();
    if (line.startsWith('TeamIdentifier=')) {
      metadata.teamIdentifier = line.slice('TeamIdentifier='.length).trim();
    }
    if (line.startsWith('CDHashFull=')) {
      metadata.codeDirectoryHash = line.slice('CDHashFull='.length).trim().toLowerCase();
    }
    const candidateHash = line.match(/^CandidateCDHashFull\s+[^=]+=([a-f0-9]{64})$/iu);
    if (candidateHash) metadata.codeDirectoryHash = candidateHash[1].toLowerCase();
    if (line.startsWith('Authority=')) metadata.authorities.push(line.slice('Authority='.length).trim());
    if (line.startsWith('Timestamp=')) {
      const timestamp = line.slice('Timestamp='.length).trim();
      metadata.timestamped = !/^(?:none|null)$/iu.test(timestamp) &&
        Number.isFinite(Date.parse(timestamp.replace(' at ', ' ')));
    }
    if (/^CodeDirectory\b.*\bruntime\b/u.test(line)) metadata.hardenedRuntime = true;
  }

  return metadata;
}

function inspectFuseWire(wire) {
  const indices = Object.keys(wire || {})
    .filter(key => /^\d+$/u.test(key))
    .map(Number)
    .sort((left, right) => left - right);
  return {
    version: String(wire && wire.version !== undefined ? wire.version : ''),
    indices,
    states: normalizeFuseWire(wire),
  };
}

function normalizeFuseWire(wire) {
  const normalized = {};
  for (const name of Object.keys(EXPECTED_FUSES)) {
    const index = FUSE_INDEX_BY_NAME[name];
    const value = wire && wire[index];
    if (value === true || value === 49 || value === '1') {
      normalized[name] = true;
    } else if (value === false || value === 48 || value === '0') {
      normalized[name] = false;
    } else {
      normalized[name] = null;
    }
  }
  return normalized;
}

function readFuseWireFromSlice(sliceBytes) {
  if (!Buffer.isBuffer(sliceBytes) || sliceBytes.length < ELECTRON_FUSE_SENTINEL.length + 2) {
    return null;
  }
  const firstIndex = sliceBytes.indexOf(ELECTRON_FUSE_SENTINEL);
  if (firstIndex === -1) return null;
  const secondIndex = sliceBytes.indexOf(ELECTRON_FUSE_SENTINEL, firstIndex + 1);
  if (secondIndex !== -1) return null;
  const wirePosition = firstIndex + ELECTRON_FUSE_SENTINEL.length;
  if (wirePosition + 2 > sliceBytes.length) return null;
  const wireVersion = sliceBytes[wirePosition];
  const wireLength = sliceBytes[wirePosition + 1];
  if (wireVersion !== Number(EXPECTED_FUSE_VERSION) ||
      wireLength !== EXPECTED_FUSE_INDICES.length ||
      wirePosition + 2 + wireLength > sliceBytes.length) {
    return null;
  }
  const wire = { version: String(wireVersion) };
  for (let index = 0; index < wireLength; index += 1) {
    const rawByte = sliceBytes[wirePosition + 2 + index];
    if (rawByte !== 48 && rawByte !== 49) return null;
    wire[index] = rawByte;
  }
  return wire;
}

function readUniversalFuseWiresFromFramework(appPath) {
  try {
    const canonicalApp = fs.realpathSync(appPath);
    const frameworkRelative = 'Contents/Frameworks/Electron Framework.framework/Versions/A';
    if (!realDirectoryInside(canonicalApp, frameworkRelative)) return null;
    const frameworkBinary = path.join(canonicalApp, ...frameworkRelative.split('/'), 'Electron Framework');
    const bytes = readStableRegularFile(frameworkBinary);
    if (!bytes) return null;
    const slices = parseUniversalMachOSlices(bytes, { allowedFileTypes: MACHO_ALLOWED_FILETYPES });
    if (!slices) return null;
    const arm64Wire = readFuseWireFromSlice(slices.arm64.bytes);
    const x86_64Wire = readFuseWireFromSlice(slices.x86_64.bytes);
    if (!arm64Wire || !x86_64Wire) return null;
    return {
      arm64: inspectFuseWire(arm64Wire),
      x86_64: inspectFuseWire(x86_64Wire),
    };
  } catch (error) {
    return null;
  }
}

function hasApprovedInspectedFuseWire(inspected) {
  if (!isPlainObject(inspected) ||
      inspected.version !== EXPECTED_FUSE_VERSION ||
      !Array.isArray(inspected.indices) ||
      inspected.indices.length !== EXPECTED_FUSE_INDICES.length ||
      !inspected.indices.every((index, position) => index === EXPECTED_FUSE_INDICES[position]) ||
      !isPlainObject(inspected.states)) {
    return false;
  }
  if (Object.keys(inspected.states).some(name => !Object.hasOwn(EXPECTED_FUSES, name))) {
    return false;
  }
  return Object.entries(EXPECTED_FUSES).every(([name, expected]) => inspected.states[name] === expected);
}

function collectPolicyFailures(evidence, options = {}) {
  const failures = [];
  const expectedAppId = options.expectedAppId;
  const expectedTeamId = options.expectedTeamId;
  const expectedExecutableName = options.expectedExecutableName || packageJson.productName;
  const signature = evidence.signature || {};
  const infoPlist = evidence.infoPlist || {};
  const notarization = evidence.notarization || {};

  if (evidence.artifactStable !== true) {
    failures.push('Signed app changed during verification.');
  }
  if (signature.valid !== true) failures.push('Code signature verification failed.');
  if (signature.identifier !== expectedAppId) {
    failures.push('Signed bundle identifier does not match the approved app identifier.');
  }
  if (signature.teamIdentifier !== expectedTeamId) {
    failures.push('Signing team does not match the approved Crate team.');
  }
  if (!Array.isArray(signature.authorities) ||
      !signature.authorities.some(authority => /^Developer ID Application:/u.test(authority))) {
    failures.push('Developer ID Application signature is missing.');
  }
  if (signature.hardenedRuntime !== true) {
    failures.push('Hardened runtime is not enabled in the final signature.');
  }
  if (signature.timestamped !== true) failures.push('Secure signing timestamp is missing.');
  if (!/^[a-f0-9]{64}$/u.test(String(signature.codeDirectoryHash || ''))) {
    failures.push('Signed code fingerprint is missing or invalid.');
  }
  if (!isPlainObject(signature.architectures) ||
      !hasExactObjectKeys(signature.architectures, EXPECTED_ARCHITECTURES) ||
      !EXPECTED_ARCHITECTURES.every(arch => hasApprovedSignatureMetadata(
        signature.architectures[arch],
        expectedAppId,
        expectedTeamId
      ))) {
    failures.push('Code signature policy does not match across all universal architectures.');
  }

  const architecture = evidence.architecture || {};
  if (architecture.valid !== true || architecture.expected !== EXPECTED_ARCHITECTURE ||
      !hasExactValues(architecture.main, EXPECTED_ARCHITECTURES) ||
      !Number.isInteger(architecture.machOBinaryCount) || architecture.machOBinaryCount < 1) {
    failures.push('Packaged executable architectures do not match the approved universal target.');
  }

  if (infoPlist.CFBundleIdentifier !== expectedAppId) {
    failures.push('Final bundle metadata does not match the approved app identifier.');
  }
  const expectedVersion = options.expectedVersion || packageJson.version;
  if (!hasApprovedMainInfoPlist(infoPlist, {
    expectedAppId,
    expectedExecutableName,
    expectedVersion,
  })) {
    failures.push('Main app metadata contains unapproved keys or values.');
  }
  if (!isSafeExecutableName(infoPlist.CFBundleExecutable)) {
    failures.push('Bundle executable metadata is missing or invalid.');
  } else if (infoPlist.CFBundleExecutable !== expectedExecutableName) {
    failures.push('Bundle executable name does not match the approved product configuration.');
  }
  if (infoPlist.NSAppleEventsUsageDescription !== afterPack.APPLE_EVENTS_USAGE_DESCRIPTION) {
    failures.push('Apple Events purpose text is missing or changed.');
  }
  if (!hasStrictTransportPolicy(infoPlist)) {
    failures.push('App Transport Security is not the approved strict policy.');
  }
  if (!hasExactValues(privacyUsageKeys(infoPlist), EXPECTED_PRIVACY_USAGE_KEYS)) {
    failures.push('Privacy permission declarations do not match the approved policy.');
  }
  if (!hasValidAsarIntegrity(infoPlist)) {
    failures.push('Embedded ASAR integrity metadata is missing or invalid.');
  } else if (!asarIntegrityMatches(infoPlist, evidence.asarIntegrityHash)) {
    failures.push('Embedded ASAR integrity metadata does not match the packaged archive.');
  }
  const asarFileIntegrity = evidence.asarFileIntegrity || {};
  if (asarFileIntegrity.valid !== true ||
      !Number.isSafeInteger(asarFileIntegrity.checkedFileCount) ||
      asarFileIntegrity.checkedFileCount < 1 ||
      asarFileIntegrity.failedFileCount !== 0) {
    failures.push('Packaged ASAR file integrity metadata does not match the archived files.');
  }
  if (infoPlist.CFBundleShortVersionString !== expectedVersion) {
    failures.push('Final app version does not match source release metadata.');
  }
  if (infoPlist.CFBundleVersion !== expectedVersion) {
    failures.push('Final app build version does not match source release metadata.');
  }

  if (evidence.fuseVersion !== EXPECTED_FUSE_VERSION ||
      !Array.isArray(evidence.fuseIndices) ||
      evidence.fuseIndices.length !== EXPECTED_FUSE_INDICES.length ||
      !evidence.fuseIndices.every((index, position) => index === EXPECTED_FUSE_INDICES[position])) {
    failures.push('Electron fuse wire version or shape changed.');
  }
  for (const [name, expected] of Object.entries(EXPECTED_FUSES)) {
    if (!evidence.fuses || evidence.fuses[name] !== expected) {
      failures.push(`Electron fuse policy changed: ${name}.`);
    }
  }
  if (evidence.fuses && Object.keys(evidence.fuses).some(name => !Object.hasOwn(EXPECTED_FUSES, name))) {
    failures.push('Electron fuse policy contains unreviewed entries.');
  }
  const fuseSlices = evidence.fuseSlices;
  if (!isPlainObject(fuseSlices) ||
      !hasExactObjectKeys(fuseSlices, EXPECTED_ARCHITECTURES) ||
      !EXPECTED_ARCHITECTURES.every(arch => hasApprovedInspectedFuseWire(fuseSlices[arch]))) {
    failures.push('Electron fuse policy does not match across all universal architectures.');
  }

  if (!hasExactTrueKeys(evidence.mainEntitlements, EXPECTED_MAIN_ENTITLEMENTS) ||
      !hasApprovedEntitlementsByArch(evidence.mainEntitlementsByArch, EXPECTED_MAIN_ENTITLEMENTS)) {
    failures.push('Main app entitlements do not match the approved policy.');
  }

  const helpers = Array.isArray(evidence.helpers) ? evidence.helpers : [];
  const executableName = expectedExecutableName;
  const expectedHelperNames = isSafeExecutableName(executableName)
    ? [
      `${executableName} Helper.app`,
      `${executableName} Helper (GPU).app`,
      `${executableName} Helper (Plugin).app`,
      `${executableName} Helper (Renderer).app`,
    ].sort()
    : [];
  const helperNames = helpers.map(helper => helper && helper.name).sort();
  if (helpers.length !== EXPECTED_HELPER_COUNT ||
      helperNames.length !== expectedHelperNames.length ||
      !helperNames.every((name, index) => name === expectedHelperNames[index])) {
    failures.push('Expected Electron helper app set is incomplete.');
  }
  if (helpers.some(helper => (
    !hasExactTrueKeys(helper && helper.entitlements, EXPECTED_HELPER_ENTITLEMENTS) ||
    !hasApprovedEntitlementsByArch(helper && helper.entitlementsByArch, EXPECTED_HELPER_ENTITLEMENTS) ||
    !hasApprovedHelperInfoPlist(helper && helper.infoPlist, helper && helper.name, {
      expectedBuildMetadata: buildMetadata(infoPlist),
      expectedAsarIntegrity: infoPlist.ElectronAsarIntegrity,
      expectedAppId,
      expectedExecutableName,
      expectedVersion,
    }) ||
    helper.usageDescription !== afterPack.APPLE_EVENTS_USAGE_DESCRIPTION ||
    !hasExactValues(helper && helper.privacyUsageKeys, EXPECTED_PRIVACY_USAGE_KEYS)
  ))) {
    failures.push('Helper app metadata or entitlements do not match the approved policy.');
  }
  const expectedHelperIdentifiers = new Map([
    [`${executableName} Helper.app`, `${expectedAppId}.helper`],
    [`${executableName} Helper (GPU).app`, `${expectedAppId}.helper.GPU`],
    [`${executableName} Helper (Plugin).app`, `${expectedAppId}.helper.Plugin`],
    [`${executableName} Helper (Renderer).app`, `${expectedAppId}.helper.Renderer`],
  ]);
  if (helpers.some(helper => !hasApprovedNestedSignature(
    helper && helper.signature,
    expectedHelperIdentifiers.get(helper && helper.name),
    expectedTeamId
  ))) {
    failures.push('Helper app signature policy changed.');
  }

  const nestedBundles = Array.isArray(evidence.nestedBundles) ? evidence.nestedBundles : [];
  const nestedBundleNames = nestedBundles.map(bundle => bundle && bundle.name).sort();
  if (nestedBundleNames.length !== EXPECTED_NESTED_BUNDLE_NAMES.length ||
      !nestedBundleNames.every((name, index) => name === EXPECTED_NESTED_BUNDLE_NAMES[index]) ||
      nestedBundles.some(bundle => !isPlainObject(bundle && bundle.entitlements) ||
        Object.keys(bundle.entitlements).length !== 0 ||
        !hasEmptyEntitlementsByArch(bundle && bundle.entitlementsByArch))) {
    failures.push('Nested code bundle policy changed.');
  }
  if (nestedBundles.some(bundle => !hasApprovedNestedSignature(
    bundle && bundle.signature,
    EXPECTED_NESTED_BUNDLE_IDENTIFIERS[bundle && bundle.name],
    expectedTeamId
  ))) {
    failures.push('Nested code-signature policy changed.');
  }

  const packagedContents = evidence.packagedContents || {};
  if (!Number.isInteger(packagedContents.asarEntryCount) || packagedContents.asarEntryCount <= 0 ||
      !Number.isInteger(packagedContents.unpackedEntryCount) || packagedContents.unpackedEntryCount < 0) {
    failures.push('Packaged-content verification did not produce valid proof.');
  }
  if (!evidence.bundleLayout || evidence.bundleLayout.valid !== true ||
      (evidence.bundleLayout.containedQaLayout === true &&
        (!evidence.notarization || evidence.notarization.required !== false))) {
    failures.push('Final app bundle layout contains unapproved content.');
  }
  failures.push(...nativeHelperPolicyFailures(evidence.nativeHelper, expectedTeamId));
  const electronRuntime = evidence.electronRuntime || {};
  if (electronRuntime.valid !== true || electronRuntime.archiveVerified !== true ||
      electronRuntime.payloadMatches !== true ||
      !/^\d+\.\d+\.\d+$/u.test(String(electronRuntime.lockedVersion || ''))) {
    failures.push('Packaged Electron runtime does not match the authenticated locked distribution.');
  }
  const sourceBinding = evidence.sourceBinding || {};
  if (sourceBinding.matches !== true ||
      sourceBinding.manifestMatches !== true ||
      !/^[a-f0-9]{40}$/u.test(String(sourceBinding.revision || '')) ||
      sourceBinding.entryCount !== SOURCE_BOUND_ENTRY_COUNT) {
    failures.push('Packaged first-party files do not match the current source revision.');
  }
  if (sourceBinding.dependencyLockMatches !== true) {
    failures.push(
      'Packaged dependency payload does not match the reconstructed production dependency tree.'
    );
  }

  if (notarization.required === true) {
    if (sourceBinding.releaseSourceClean !== true) {
      failures.push('Public release source tree is not clean.');
    }
    if (!/^[a-f0-9]{40}$/u.test(String(options.expectedRevision || '')) ||
        sourceBinding.revision !== options.expectedRevision) {
      failures.push('Artifact source revision does not match the approved release commit.');
    }
    if (notarization.gatekeeperAccepted !== true) {
      failures.push('Gatekeeper did not accept the release app.');
    }
    if (notarization.stapleValid !== true) {
      failures.push('Notarization staple validation failed.');
    }
  }

  return failures;
}

function nativeHelperPolicyFailures(nativeHelper, expectedTeamId) {
  const helper = isPlainObject(nativeHelper) ? nativeHelper : {};
  const failures = [];
  if (helper.resourceValid !== true) {
    failures.push('Bundled native helper is missing or not approved.');
  }
  if (!hasApprovedNestedSignature(helper.signature, NATIVE_HELPER_IDENTIFIER, expectedTeamId) ||
      helper.strictRequirementValid !== true) {
    failures.push('Bundled native helper signature policy changed.');
  }
  if (!hasExactTrueKeys(helper.entitlements, EXPECTED_HELPER_ENTITLEMENTS) ||
      !hasApprovedEntitlementsByArch(helper.entitlementsByArch, EXPECTED_HELPER_ENTITLEMENTS)) {
    failures.push('Bundled native helper entitlements do not match the approved policy.');
  }
  if (helper.sourceBound !== true) {
    failures.push('Bundled native helper does not match the committed Swift sources.');
  }
  return failures;
}

function buildPrivacySafeProof(evidence, failures, options = {}) {
  const notarization = evidence.notarization || {};
  const signature = evidence.signature || {};
  const infoPlist = evidence.infoPlist || {};
  const helperCount = Array.isArray(evidence.helpers) ? evidence.helpers.length : 0;
  const nestedBundleCount = Array.isArray(evidence.nestedBundles) ? evidence.nestedBundles.length : 0;
  const packagedContents = evidence.packagedContents || {};
  const sourceBinding = evidence.sourceBinding || {};
  const electronRuntime = evidence.electronRuntime || {};
  const passed = Array.isArray(failures) && failures.length === 0;
  const expectedAppId = options.expectedAppId || PUBLIC_APP_ID;
  const expectedTeamId = options.expectedTeamId || PUBLIC_TEAM_ID;
  const expectedVersion = options.expectedVersion || packageJson.version;
  const bundleIdentifier = infoPlist.CFBundleIdentifier === expectedAppId &&
    signature.identifier === expectedAppId
    ? expectedAppId
    : null;
  const teamIdentifier = signature.teamIdentifier === expectedTeamId ? expectedTeamId : null;
  const version = infoPlist.CFBundleShortVersionString === expectedVersion
    ? expectedVersion
    : null;
  const buildVersion = infoPlist.CFBundleVersion === expectedVersion ? expectedVersion : null;
  const codeDirectoryHash = /^[a-f0-9]{64}$/u.test(String(signature.codeDirectoryHash || ''))
    ? signature.codeDirectoryHash
    : null;
  const arm64CdHash = /^[a-f0-9]{64}$/u.test(String(signature.architectures?.arm64?.codeDirectoryHash || ''))
    ? signature.architectures.arm64.codeDirectoryHash
    : null;
  const x64CdHash = /^[a-f0-9]{64}$/u.test(String(signature.architectures?.x86_64?.codeDirectoryHash || ''))
    ? signature.architectures.x86_64.codeDirectoryHash
    : null;
  const codeDirectoryHashes = codeDirectoryHash && arm64CdHash && x64CdHash
    ? { arm64: arm64CdHash, x86_64: x64CdHash }
    : null;
  const sourceRevision = /^[a-f0-9]{40}$/u.test(String(sourceBinding.revision || ''))
    ? sourceBinding.revision
    : null;

  return {
    schemaVersion: 1,
    policy: 'crate-macos-release-v1',
    releaseReady: passed && notarization.required === true,
    artifact: {
      kind: 'macos-app',
      productName: packageJson.productName,
      bundleIdentifier,
      teamIdentifier,
      version,
      buildVersion,
      codeDirectoryHash,
      codeDirectoryHashes,
      sourceRevision,
    },
    checks: {
      signedArtifactPolicy: passed ? 'pass' : 'fail',
      architecture: evidence.architecture && evidence.architecture.valid === true
        ? 'pass'
        : 'fail',
      packageManifest: sourceBinding.manifestMatches === true ? 'pass' : 'fail',
      dependencyLock: sourceBinding.dependencyLockMatches === true ? 'pass' : 'fail',
      asarFiles: evidence.asarFileIntegrity && evidence.asarFileIntegrity.valid === true
        ? 'pass'
        : 'fail',
      electronRuntime: electronRuntime.valid === true ? 'pass' : 'fail',
      nativeHelper: nativeHelperPolicyFailures(evidence.nativeHelper, expectedTeamId).length === 0
        ? 'pass'
        : 'fail',
      sourceRevision: notarization.required === true
        ? (sourceBinding.releaseSourceClean === true &&
          sourceBinding.revision === options.expectedRevision ? 'pass' : 'fail')
        : 'not-required',
      notarization: notarization.required === true
        ? (notarization.gatekeeperAccepted === true && notarization.stapleValid === true ? 'pass' : 'fail')
        : 'not-required',
    },
    counts: {
      helperApps: helperCount,
      nestedCodeBundles: helperCount + nestedBundleCount,
      asarEntries: Number.isInteger(packagedContents.asarEntryCount)
        ? packagedContents.asarEntryCount
        : 0,
      asarFilesVerified: Number.isInteger(
        evidence.asarFileIntegrity && evidence.asarFileIntegrity.checkedFileCount
      )
        ? evidence.asarFileIntegrity.checkedFileCount
        : 0,
      unpackedEntries: Number.isInteger(packagedContents.unpackedEntryCount)
        ? packagedContents.unpackedEntryCount
        : 0,
      machOBinaries: Number.isInteger(evidence.architecture && evidence.architecture.machOBinaryCount)
        ? evidence.architecture.machOBinaryCount
        : 0,
    },
  };
}

function evaluateReleaseEvidence(evidence, options = {}) {
  const failures = collectPolicyFailures(evidence, options);
  return {
    ok: failures.length === 0,
    failures,
    proof: buildPrivacySafeProof(evidence, failures, options),
  };
}

function runCommand(command, args, options = {}) {
  const environment = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    HOME: process.env.HOME || '/var/empty',
    LANG: 'C',
    LC_ALL: 'C',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
  };
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    env: environment,
    input: options.input,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: options.cwd,
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

function gitCommand(commandRunner, args, options = {}) {
  return commandRunner('/usr/bin/git', [...SAFE_GIT_ARGUMENT_PREFIX, ...args], options);
}

function gitObjectOverridesAbsent(sourceRoot, commandRunner) {
  const replacements = gitCommand(commandRunner, ['replace', '-l'], { cwd: sourceRoot });
  const graftPathResult = gitCommand(
    commandRunner,
    ['rev-parse', '--git-path', 'info/grafts'],
    { cwd: sourceRoot }
  );
  if (!replacements.ok || String(replacements.stdout || '').trim() || !graftPathResult.ok) {
    return false;
  }
  const reportedPath = String(graftPathResult.stdout || '').trim();
  if (!reportedPath) return false;
  const graftPath = path.isAbsolute(reportedPath)
    ? reportedPath
    : path.resolve(sourceRoot, reportedPath);
  try {
    const metadata = fs.lstatSync(graftPath);
    return !metadata.isSymbolicLink() && metadata.isFile() && metadata.size === 0;
  } catch (error) {
    return error && error.code === 'ENOENT';
  }
}

function sourceCheckoutMatchesRevision(sourceRoot, expectedRevision, commandRunner) {
  if (!/^[a-f0-9]{40}$/u.test(String(expectedRevision || ''))) return false;
  const revision = gitCommand(
    commandRunner,
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    { cwd: sourceRoot }
  );
  const status = gitCommand(commandRunner, [
    'status',
    '--porcelain=v1',
    '--untracked-files=all',
  ], { cwd: sourceRoot });
  return revision.ok && String(revision.stdout || '').trim().toLowerCase() === expectedRevision &&
    status.ok && String(status.stdout || '').trim() === '' &&
    gitObjectOverridesAbsent(sourceRoot, commandRunner);
}

function verifierSourceMatchesExpectedRevision(expectedRevision, commandRunner = runCommand) {
  if (!/^[a-f0-9]{40}$/u.test(String(expectedRevision || ''))) return false;
  let verifierRoot;
  try {
    const requestedRoot = path.resolve(__dirname, '..');
    const metadata = fs.lstatSync(requestedRoot);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) return false;
    verifierRoot = fs.realpathSync(requestedRoot);
  } catch (error) {
    return false;
  }
  const topLevel = gitCommand(commandRunner, ['rev-parse', '--show-toplevel'], {
    cwd: verifierRoot,
  });
  let canonicalTopLevel = '';
  try {
    canonicalTopLevel = topLevel.ok
      ? fs.realpathSync(String(topLevel.stdout || '').trim())
      : '';
  } catch (error) {
    canonicalTopLevel = '';
  }
  return canonicalTopLevel === verifierRoot &&
    sourceCheckoutMatchesRevision(verifierRoot, expectedRevision, commandRunner) &&
    sourceCheckoutMatchesRevision(verifierRoot, expectedRevision, commandRunner);
}

function parseJsonPlist(plistPath, commandRunner = runCommand) {
  const result = commandRunner('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath]);
  if (!result.ok) throw createVerificationError('Unable to read required app metadata.');
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw createVerificationError('Required app metadata is not valid.');
  }
}

function parseEntitlements(plistText, commandRunner = runCommand) {
  if (!String(plistText || '').trim()) return {};
  const result = commandRunner('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
    input: plistText,
  });
  if (!result.ok) throw createVerificationError('Unable to read signed entitlements.');
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw createVerificationError('Signed entitlements are not valid.');
  }
}

function readSignedEntitlementsForArch(bundlePath, arch, commandRunner = runCommand) {
  const result = commandRunner('/usr/bin/codesign', [
    '-d',
    '--entitlements',
    ':-',
    `--arch=${arch}`,
    bundlePath,
  ]);
  if (!result.ok) throw createVerificationError('Unable to read signed entitlements.');
  const combined = `${result.stdout}\n${result.stderr}`;
  const plistStart = combined.indexOf('<?xml');
  const plistEnd = combined.lastIndexOf('</plist>');
  if (plistStart === -1 || plistEnd === -1) return {};
  return parseEntitlements(
    combined.slice(plistStart, plistEnd + '</plist>'.length),
    commandRunner
  );
}

function readSignedEntitlementsByArch(bundlePath, commandRunner = runCommand) {
  const byArch = {};
  for (const arch of EXPECTED_ARCHITECTURES) {
    byArch[arch] = readSignedEntitlementsForArch(bundlePath, arch, commandRunner);
  }
  return byArch;
}

function readSignedEntitlements(bundlePath, commandRunner = runCommand) {
  return readSignedEntitlementsByArch(bundlePath, commandRunner).arm64;
}

function readSignatureDetailsByArch(bundlePath, commandRunner = runCommand, errorMessage = 'Unable to read code-signature metadata.') {
  const byArch = {};
  for (const arch of EXPECTED_ARCHITECTURES) {
    const details = commandRunner('/usr/bin/codesign', [
      '-dv',
      '--verbose=4',
      `--arch=${arch}`,
      bundlePath,
    ]);
    if (!details.ok) throw createVerificationError(errorMessage);
    byArch[arch] = parseCodeSignatureMetadata(`${details.stdout}\n${details.stderr}`);
  }
  return byArch;
}

function appleDeveloperIdRequirement(identifier, teamIdentifier) {
  if (!/^[A-Za-z0-9.-]+$/u.test(String(identifier || '')) ||
      !/^[A-Z0-9]{10}$/u.test(String(teamIdentifier || ''))) {
    return null;
  }
  return 'anchor apple generic and ' +
    'certificate leaf[field.1.2.840.113635.100.6.1.13] exists and ' +
    `certificate leaf[subject.OU] = "${teamIdentifier}" and identifier "${identifier}"`;
}

function verifyAppleDeveloperIdSignature(
  bundlePath,
  expectedIdentifier,
  expectedTeamIdentifier,
  commandRunner = runCommand
) {
  const requirement = appleDeveloperIdRequirement(expectedIdentifier, expectedTeamIdentifier);
  if (!requirement) return false;
  return commandRunner('/usr/bin/codesign', [
    '--verify',
    '--strict',
    '--verbose=4',
    `-R=${requirement}`,
    bundlePath,
  ]).ok;
}

function readNestedSignature(
  bundlePath,
  expectedIdentifier,
  expectedTeamIdentifier,
  commandRunner = runCommand
) {
  const verification = commandRunner('/usr/bin/codesign', [
    '--verify',
    '--strict',
    '--verbose=4',
    bundlePath,
  ]);
  const architectures = readSignatureDetailsByArch(
    bundlePath,
    commandRunner,
    'Unable to read nested code-signature metadata.'
  );
  return {
    valid: verification.ok && verifyAppleDeveloperIdSignature(
      bundlePath,
      expectedIdentifier,
      expectedTeamIdentifier,
      commandRunner
    ),
    ...architectures.arm64,
    architectures,
  };
}

function isNestedCodeBundleName(name) {
  return NESTED_CODE_BUNDLE_SUFFIXES.some(suffix => name.endsWith(suffix));
}

function findNestedCodeBundles(appPath) {
  const contentsPath = path.join(appPath, 'Contents');
  const bundles = [];
  const pending = [contentsPath];

  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const entryPath = path.join(current, entry.name);
      const stats = fs.lstatSync(entryPath);
      if (stats.isSymbolicLink()) {
        if (isNestedCodeBundleName(entry.name)) {
          throw createVerificationError('Nested signed-code bundle layout is invalid.');
        }
        continue;
      }
      if (!stats.isDirectory()) continue;
      if (isNestedCodeBundleName(entry.name)) bundles.push({ name: entry.name, path: entryPath });
      pending.push(entryPath);
    }
  }

  return bundles.sort((left, right) => left.name.localeCompare(right.name));
}

function hasExactTypedEntries(directoryPath, expectedTypes, optionalTypes = {}) {
  const entries = fs.readdirSync(directoryPath, { withFileTypes: true });
  const requiredNames = new Set(Object.keys(expectedTypes));
  const seenNames = new Set();
  for (const entry of entries) {
    if (seenNames.has(entry.name)) return false;
    seenNames.add(entry.name);
    const expectedType = Object.hasOwn(expectedTypes, entry.name)
      ? expectedTypes[entry.name]
      : Object.hasOwn(optionalTypes, entry.name)
        ? optionalTypes[entry.name]
        : null;
    if (!expectedType) return false;
    const metadata = fs.lstatSync(path.join(directoryPath, entry.name));
    if (metadata.isSymbolicLink()) return false;
    if (expectedType === 'directory' ? !metadata.isDirectory() : !metadata.isFile()) {
      return false;
    }
    requiredNames.delete(entry.name);
  }
  return requiredNames.size === 0;
}

function inspectBundleLayout(appPath, executableName, options = {}) {
  const requireNotarization = options.requireNotarization !== false;
  try {
    const appMetadata = fs.lstatSync(appPath);
    if (appMetadata.isSymbolicLink() || !appMetadata.isDirectory()) return { valid: false };
    const canonicalAppPath = fs.realpathSync(appPath);
    const contentsPath = path.join(appPath, 'Contents');
    const contentsMetadata = fs.lstatSync(contentsPath);
    if (contentsMetadata.isSymbolicLink() || !contentsMetadata.isDirectory() ||
        fs.realpathSync(contentsPath) !== path.join(canonicalAppPath, 'Contents')) {
      return { valid: false };
    }
    const requiredContentsEntries = {
      ...(requireNotarization ? { CodeResources: 'file' } : {}),
      Frameworks: 'directory',
      'Info.plist': 'file',
      MacOS: 'directory',
      PkgInfo: 'file',
      Resources: 'directory',
      _CodeSignature: 'directory',
    };
    const optionalContentsEntries = requireNotarization ? {} : { CodeResources: 'file' };
    if (!hasExactTypedEntries(contentsPath, requiredContentsEntries, optionalContentsEntries)) {
      return { valid: false };
    }
    if (!hasExactTypedEntries(path.join(contentsPath, 'MacOS'), {
      [executableName]: 'file',
    })) {
      return { valid: false };
    }
    const frameworkTypes = Object.fromEntries([
      `${executableName} Helper.app`,
      `${executableName} Helper (GPU).app`,
      `${executableName} Helper (Plugin).app`,
      `${executableName} Helper (Renderer).app`,
      ...EXPECTED_NESTED_BUNDLE_NAMES,
    ].map(name => [name, 'directory']));
    if (!hasExactTypedEntries(path.join(contentsPath, 'Frameworks'), frameworkTypes)) {
      return { valid: false };
    }
    if (!hasExactTypedEntries(path.join(contentsPath, '_CodeSignature'), {
      CodeResources: 'file',
    })) {
      return { valid: false };
    }
    const packageInfo = readStableRegularFile(path.join(contentsPath, 'PkgInfo'));
    if (!packageInfo || !packageInfo.equals(Buffer.from('APPL????', 'ascii'))) {
      return { valid: false };
    }

    const resourcesPath = path.join(contentsPath, 'Resources');
    const resourceEntries = fs.readdirSync(resourcesPath, { withFileTypes: true });
    const requiredResources = new Set([
      ...(requireNotarization ? ['app-update.yml'] : []),
      'app.asar',
      'icon.icns',
      'native',
    ]);
    const optionalResourceFiles = new Set(
      requireNotarization ? [] : ['app-update.yml']
    );
    const optionalResourceDirectories = new Set([
      'app.asar.unpacked',
    ]);
    for (const entry of resourceEntries) {
      const entryPath = path.join(resourcesPath, entry.name);
      const metadata = fs.lstatSync(entryPath);
      if (metadata.isSymbolicLink()) return { valid: false };
      if (optionalResourceDirectories.has(entry.name)) {
        if (!metadata.isDirectory()) return { valid: false };
        optionalResourceDirectories.delete(entry.name);
        continue;
      }
      if (optionalResourceFiles.has(entry.name)) {
        if (!metadata.isFile()) return { valid: false };
        if (entry.name === 'app-update.yml') {
          const metadataBytes = readStableRegularFile(entryPath);
          if (!metadataBytes || !metadataBytes.equals(EXPECTED_APP_UPDATE_METADATA)) {
            return { valid: false };
          }
        }
        optionalResourceFiles.delete(entry.name);
        continue;
      }
      if (requiredResources.has(entry.name)) {
        const expectedType = entry.name === 'native'
          ? 'directory'
          : 'file';
        if ((expectedType === 'directory' && !metadata.isDirectory()) ||
            (expectedType === 'file' && !metadata.isFile())) {
          return { valid: false };
        }
        if (entry.name === 'app-update.yml') {
          const metadataBytes = readStableRegularFile(entryPath);
          if (!metadataBytes || !metadataBytes.equals(EXPECTED_APP_UPDATE_METADATA)) {
            return { valid: false };
          }
        }
        if (entry.name === 'native' && inspectNativeHelperResource(resourcesPath).valid !== true) {
          return { valid: false };
        }
        requiredResources.delete(entry.name);
        continue;
      }
      if (!/^[A-Za-z0-9_]+\.lproj$/u.test(entry.name) || !metadata.isDirectory() ||
          fs.readdirSync(entryPath).length !== 0) {
        return { valid: false };
      }
    }
    const valid = requiredResources.size === 0;
    return requireNotarization
      ? { valid }
      : { valid, containedQaLayout: true };
  } catch (error) {
    return { valid: false };
  }
}

function readMachOArchitectures(filePath, commandRunner = runCommand) {
  const result = commandRunner('/usr/bin/lipo', ['-archs', filePath]);
  if (!result.ok) return [];
  return String(result.stdout || '').trim().split(/\s+/u).filter(Boolean).sort();
}

function inspectAppArchitectures(appPath, executablePath, commandRunner = runCommand) {
  const contentsPath = path.join(appPath, 'Contents');
  let canonicalContentsPath;
  let mainPath;
  try {
    canonicalContentsPath = fs.realpathSync(contentsPath);
    mainPath = fs.realpathSync(executablePath);
  } catch (error) {
    return { valid: false, expected: EXPECTED_ARCHITECTURE, main: [], machOBinaryCount: 0 };
  }
  const pending = [canonicalContentsPath];
  const visitedDirectories = new Set();
  const visitedFiles = new Set();
  let main = [];
  let machOBinaryCount = 0;
  let valid = true;

  try {
    while (pending.length > 0 && valid) {
      const current = pending.pop();
      if (visitedDirectories.has(current)) continue;
      visitedDirectories.add(current);
      for (const name of fs.readdirSync(current).sort()) {
        const absolutePath = path.join(current, name);
        const metadata = fs.lstatSync(absolutePath);
        const canonicalPath = fs.realpathSync(absolutePath);
        if (canonicalPath !== canonicalContentsPath &&
            !canonicalPath.startsWith(`${canonicalContentsPath}${path.sep}`)) {
          valid = false;
          break;
        }
        const targetMetadata = metadata.isSymbolicLink() ? fs.statSync(absolutePath) : metadata;
        if (targetMetadata.isDirectory()) {
          pending.push(canonicalPath);
          continue;
        }
        if (!targetMetadata.isFile()) {
          valid = false;
          break;
        }
        if (visitedFiles.has(canonicalPath)) continue;
        visitedFiles.add(canonicalPath);
        const fileType = commandRunner('/usr/bin/file', ['-b', canonicalPath]);
        if (!fileType.ok) {
          valid = false;
          break;
        }
        if (!/^Mach-O\b/u.test(String(fileType.stdout || '').trim())) continue;
        const architectures = readMachOArchitectures(canonicalPath, commandRunner);
        machOBinaryCount += 1;
        if (canonicalPath === mainPath) main = architectures;
        if (!hasExactValues(architectures, EXPECTED_ARCHITECTURES)) {
          valid = false;
          break;
        }
      }
    }
  } catch (error) {
    valid = false;
  }

  return {
    valid: valid && machOBinaryCount > 0 && hasExactValues(main, EXPECTED_ARCHITECTURES),
    expected: EXPECTED_ARCHITECTURE,
    main,
    machOBinaryCount,
  };
}

function hashBuffer(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function parseSha512Integrity(value) {
  const match = String(value || '').match(/^sha512-([A-Za-z0-9+/]+={0,2})$/u);
  if (!match) return null;
  const digest = Buffer.from(match[1], 'base64');
  if (digest.length !== 64 || digest.toString('base64') !== match[1]) return null;
  return digest;
}

function npmCacheContentPath(integrity, cacheRoot = process.env.npm_config_cache ||
    path.join(os.homedir(), '.npm')) {
  const digest = parseSha512Integrity(integrity);
  if (!digest) return null;
  const hex = digest.toString('hex');
  return path.join(
    cacheRoot,
    '_cacache',
    'content-v2',
    'sha512',
    hex.slice(0, 2),
    hex.slice(2, 4),
    hex.slice(4)
  );
}

function dependencyNameFromLockPath(lockPath) {
  const segments = String(lockPath || '').split('/').filter(Boolean);
  const nodeModulesIndex = segments.lastIndexOf('node_modules');
  if (nodeModulesIndex === -1 || nodeModulesIndex === segments.length - 1) return null;
  const first = segments[nodeModulesIndex + 1];
  if (first.startsWith('@')) {
    const second = segments[nodeModulesIndex + 2];
    return second ? `${first}/${second}` : null;
  }
  return first;
}

function isDependencyManifestEntry(entry) {
  const segments = String(entry || '').split('/').filter(Boolean);
  const nodeModulesIndex = segments.lastIndexOf('node_modules');
  if (nodeModulesIndex === -1) return false;
  const tail = segments.slice(nodeModulesIndex + 1);
  return (tail.length === 2 && tail[1] === 'package.json') ||
    (tail.length === 3 && tail[0].startsWith('@') && tail[2] === 'package.json');
}

function dependencyLockPathFromManifestEntry(entry) {
  const normalized = String(entry || '').replace(/^\/+|\/+$/gu, '');
  if (!isDependencyManifestEntry(normalized)) return null;
  return normalized.slice(0, -'/package.json'.length);
}

function normalizeArchiveEntry(entry) {
  const normalized = String(entry || '').replace(/^\/+|\/+$/gu, '');
  if (!normalized || normalized.includes('\\') || normalized.includes('\0')) return null;
  const segments = normalized.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function normalizeDependencyLockPath(lockPath) {
  const normalized = normalizeArchiveEntry(lockPath);
  if (!normalized || normalized !== lockPath || !normalized.startsWith('node_modules/')) {
    return null;
  }
  const segments = normalized.split('/');
  let index = 0;
  while (index < segments.length) {
    if (segments[index] !== 'node_modules') return null;
    index += 1;
    if (index >= segments.length) return null;
    if (segments[index].startsWith('@')) {
      if (index + 1 >= segments.length) return null;
      index += 2;
    } else {
      index += 1;
    }
  }
  return normalized;
}

function packageConstraintMatches(constraints, currentValue) {
  if (constraints === undefined) return true;
  if (!Array.isArray(constraints) || constraints.length === 0 ||
      constraints.some(value => typeof value !== 'string' ||
        !/^!?[A-Za-z0-9._-]+$/u.test(value)) ||
      new Set(constraints).size !== constraints.length) {
    return false;
  }
  const positive = constraints.filter(value => !value.startsWith('!'));
  if (constraints.includes(`!${currentValue}`)) return false;
  return positive.length === 0 || positive.includes(currentValue);
}

function packagePlatformMatches(metadata, platform, arch) {
  return isPlainObject(metadata) &&
    packageConstraintMatches(metadata.os, platform) &&
    packageConstraintMatches(metadata.cpu, arch);
}

function dependencySection(value, name) {
  if (value[name] === undefined) return {};
  if (!isPlainObject(value[name]) ||
      Object.values(value[name]).some(spec => typeof spec !== 'string')) {
    return null;
  }
  return value[name];
}

function dependencyTopologyMatchesManifest(manifest, lockMetadata) {
  for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const declared = dependencySection(manifest, section);
    const locked = dependencySection(lockMetadata, section);
    if (declared === null || locked === null || !isDeepStrictEqual(declared, locked)) return false;
  }
  const declaredPeerMetadata = manifest.peerDependenciesMeta === undefined
    ? {}
    : manifest.peerDependenciesMeta;
  const lockedPeerMetadata = lockMetadata.peerDependenciesMeta === undefined
    ? {}
    : lockMetadata.peerDependenciesMeta;
  return isPlainObject(declaredPeerMetadata) && isPlainObject(lockedPeerMetadata) &&
    Object.values(declaredPeerMetadata).every(isPlainObject) &&
    Object.values(lockedPeerMetadata).every(isPlainObject) &&
    isDeepStrictEqual(declaredPeerMetadata, lockedPeerMetadata);
}

function rootLockMatchesSourceManifest(sourceManifest, sourceLockfile) {
  if (!isPlainObject(sourceManifest) || !isPlainObject(sourceLockfile) ||
      sourceLockfile.lockfileVersion !== 3 || !isPlainObject(sourceLockfile.packages) ||
      !isPlainObject(sourceLockfile.packages[''])) {
    return false;
  }
  const root = sourceLockfile.packages[''];
  if (root.name !== sourceManifest.name || root.version !== sourceManifest.version) return false;
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const manifestValues = dependencySection(sourceManifest, section);
    const lockValues = dependencySection(root, section);
    if (manifestValues === null || lockValues === null ||
        !isDeepStrictEqual(manifestValues, lockValues)) {
      return false;
    }
  }
  return true;
}

function packagedManifestMatchesSource(sourceManifest, packagedManifest) {
  if (!isPlainObject(sourceManifest) || !isPlainObject(packagedManifest)) return false;
  const packagedKeys = Object.keys(packagedManifest).sort();
  return isDeepStrictEqual(packagedKeys, EXPECTED_PACKAGED_MANIFEST_KEYS) &&
    EXPECTED_PACKAGED_MANIFEST_KEYS.every(key => (
      isDeepStrictEqual(packagedManifest[key], sourceManifest[key])
    ));
}

function parseStrictVersion(value) {
  const match = String(value || '').match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
  if (!match) return null;
  const components = match.slice(1).map(Number);
  return components.every(Number.isSafeInteger) ? components : null;
}

function declaredVersionIncludes(spec, version) {
  const actual = parseStrictVersion(version);
  if (!actual) return false;
  const partial = String(spec || '').match(/^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$/u);
  if (partial) {
    const components = partial.slice(1).filter(value => value !== undefined).map(Number);
    return components.every(Number.isSafeInteger) && actual[0] === components[0] &&
      (components[1] === undefined || actual[1] === components[1]);
  }
  const match = String(spec || '').match(
    /^(\^|~|=)?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/u
  );
  if (!match) return false;
  const base = parseStrictVersion(match[2]);
  if (!base) return false;
  const comparison = actual[0] !== base[0]
    ? actual[0] - base[0]
    : (actual[1] !== base[1] ? actual[1] - base[1] : actual[2] - base[2]);
  if (comparison < 0) return false;
  if (!match[1] || match[1] === '=') return comparison === 0;
  if (match[1] === '~') return actual[0] === base[0] && actual[1] === base[1];
  if (base[0] > 0) return actual[0] === base[0];
  if (base[1] > 0) return actual[0] === 0 && actual[1] === base[1];
  return actual[0] === 0 && actual[1] === 0 && actual[2] === base[2];
}

function normalizeDependencyName(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.includes('\0')) return null;
  if (/^[A-Za-z0-9._-]+$/u.test(name)) return name;
  return /^@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(name) ? name : null;
}

function parentDependencyLockPath(lockPath) {
  const segments = String(lockPath || '').split('/');
  const index = segments.lastIndexOf('node_modules');
  return index > 0 ? segments.slice(0, index).join('/') : '';
}

function resolveDependencyLockPath(lockfile, parentLockPath, dependencyName) {
  const normalizedName = normalizeDependencyName(dependencyName);
  if (!normalizedName) return null;
  let parent = parentLockPath;
  while (true) {
    const candidate = parent
      ? `${parent}/node_modules/${normalizedName}`
      : `node_modules/${normalizedName}`;
    if (Object.hasOwn(lockfile.packages, candidate)) return candidate;
    if (!parent) return null;
    parent = parentDependencyLockPath(parent);
  }
}

function collectReachableLockPaths(sourceManifest, sourceLockfile, rootRequests, options = {}) {
  const paths = new Set();
  if (!rootLockMatchesSourceManifest(sourceManifest, sourceLockfile)) {
    return { valid: false, paths };
  }
  const platform = options.platform || 'darwin';
  const arch = options.arch || 'arm64';
  const allowDev = options.allowDev === true;
  if (!Array.isArray(rootRequests) || rootRequests.some(request => (
    !isPlainObject(request) || normalizeDependencyName(request.name) !== request.name ||
    typeof request.spec !== 'string' || request.parent !== '' ||
    typeof request.optional !== 'boolean'
  ))) {
    return { valid: false, paths };
  }
  const queue = rootRequests.map(request => ({ ...request }));

  while (queue.length > 0) {
    const request = queue.shift();
    if (!isPlainObject(request) || normalizeDependencyName(request.name) !== request.name ||
        typeof request.spec !== 'string' || typeof request.parent !== 'string' ||
        typeof request.optional !== 'boolean') {
      return { valid: false, paths: new Set() };
    }
    const lockPath = resolveDependencyLockPath(sourceLockfile, request.parent, request.name);
    if (!lockPath) {
      if (request.optional) continue;
      return { valid: false, paths: new Set() };
    }
    const metadata = sourceLockfile.packages[lockPath];
    if (!isPlainObject(metadata) || (!allowDev && metadata.dev === true)) {
      return { valid: false, paths: new Set() };
    }
    if (options.verifyVersions !== false &&
        !declaredVersionIncludes(request.spec, metadata.version)) {
      return { valid: false, paths: new Set() };
    }
    if (!packagePlatformMatches(metadata, platform, arch)) {
      if (request.optional) continue;
      return { valid: false, paths: new Set() };
    }
    if (paths.has(lockPath)) continue;
    paths.add(lockPath);

    const required = dependencySection(metadata, 'dependencies');
    const optional = dependencySection(metadata, 'optionalDependencies');
    const peers = dependencySection(metadata, 'peerDependencies');
    const peerMetadata = metadata.peerDependenciesMeta === undefined
      ? {}
      : metadata.peerDependenciesMeta;
    if (required === null || optional === null || peers === null || !isPlainObject(peerMetadata)) {
      return { valid: false, paths: new Set() };
    }
    for (const name of Object.keys(required).sort()) {
      queue.push({ name, spec: required[name], optional: false, parent: lockPath });
    }
    for (const name of Object.keys(optional).sort()) {
      queue.push({ name, spec: optional[name], optional: true, parent: lockPath });
    }
    for (const name of Object.keys(peers).sort()) {
      const optionalPeer = isPlainObject(peerMetadata[name]) && peerMetadata[name].optional === true;
      queue.push({ name, spec: peers[name], optional: optionalPeer, parent: lockPath });
    }
  }

  return { valid: true, paths };
}

function collectReachableProductionLockPaths(sourceManifest, sourceLockfile, options = {}) {
  const rootDependencies = dependencySection(sourceManifest, 'dependencies');
  const rootOptionalDependencies = dependencySection(sourceManifest, 'optionalDependencies');
  if (rootDependencies === null || rootOptionalDependencies === null) {
    return { valid: false, paths: new Set() };
  }
  const rootRequests = [
    ...Object.entries(rootDependencies).sort(([left], [right]) => left.localeCompare(right))
      .map(([name, spec]) => ({ name, spec, optional: false, parent: '' })),
    ...Object.entries(rootOptionalDependencies).sort(([left], [right]) => left.localeCompare(right))
      .map(([name, spec]) => ({ name, spec, optional: true, parent: '' })),
  ];
  const reachable = collectReachableLockPaths(
    sourceManifest,
    sourceLockfile,
    rootRequests,
    options
  );
  if (!reachable.valid) return reachable;

  const platform = options.platform || 'darwin';
  const arch = options.arch || 'arm64';
  const eligible = Object.entries(sourceLockfile.packages)
    .filter(([lockPath, metadata]) => lockPath && lockPath.includes('node_modules') &&
      isPlainObject(metadata) && metadata.dev !== true &&
      packagePlatformMatches(metadata, platform, arch))
    .map(([lockPath]) => lockPath)
    .sort();
  return {
    valid: isDeepStrictEqual([...reachable.paths].sort(), eligible),
    paths: reachable.paths,
  };
}

function collectReachableVerifierToolLockPaths(sourceManifest, sourceLockfile, options = {}) {
  const invalid = () => ({ valid: false, paths: new Set() });
  const devDependencies = dependencySection(sourceManifest, 'devDependencies');
  if (devDependencies === null || typeof devDependencies['electron-builder'] !== 'string') {
    return invalid();
  }
  const builderLockPath = resolveDependencyLockPath(
    sourceLockfile,
    '',
    'electron-builder'
  );
  const builderMetadata = builderLockPath && sourceLockfile.packages[builderLockPath];
  if (!builderLockPath || !isPlainObject(builderMetadata) ||
      !declaredVersionIncludes(devDependencies['electron-builder'], builderMetadata.version)) {
    return invalid();
  }
  const builderReachable = collectReachableLockPaths(sourceManifest, sourceLockfile, [{
    name: 'electron-builder',
    optional: false,
    parent: '',
    spec: devDependencies['electron-builder'],
  }], {
    ...options,
    allowDev: true,
    verifyVersions: false,
  });
  if (!builderReachable.valid) return invalid();

  const requiredTools = ['@electron/asar', '@electron/fuses'];
  const rootRequests = [];
  for (const name of requiredTools) {
    const lockPath = resolveDependencyLockPath(sourceLockfile, '', name);
    const metadata = lockPath && sourceLockfile.packages[lockPath];
    if (!lockPath || !builderReachable.paths.has(lockPath) || !isPlainObject(metadata) ||
        typeof metadata.version !== 'string') {
      return invalid();
    }
    rootRequests.push({
      name,
      optional: false,
      parent: '',
      spec: metadata.version,
    });
  }
  return collectReachableLockPaths(sourceManifest, sourceLockfile, rootRequests, {
    ...options,
    allowDev: true,
    verifyVersions: true,
  });
}

function canonicalDependencyPackageRoot(sourceRoot, nodeModulesRoot, lockPath) {
  let current = sourceRoot;
  try {
    for (const segment of lockPath.split('/')) {
      current = path.join(current, segment);
      const metadata = fs.lstatSync(current);
      if (metadata.isSymbolicLink() || !metadata.isDirectory()) return null;
    }
    const canonical = fs.realpathSync(current);
    return canonical.startsWith(`${nodeModulesRoot}${path.sep}`) ? canonical : null;
  } catch (error) {
    return null;
  }
}

function hasApprovedDependencyPackagingConfig(sourceManifest) {
  const build = isPlainObject(sourceManifest && sourceManifest.build) ? sourceManifest.build : {};
  if (build.disableDefaultIgnoredFiles !== undefined ||
      build.onNodeModuleFile !== undefined ||
      build.removePackageScripts === false ||
      build.includePdb === true) {
    return false;
  }
  const patterns = Array.isArray(build.files) ? build.files : [];
  return patterns.every(pattern => !JSON.stringify(pattern).includes('node_modules'));
}

function dependencyPathIsExcluded(relativePath, packageName) {
  const segments = String(relativePath || '').split('/').filter(Boolean);
  for (let index = 0; index < segments.length; index += 1) {
    const name = segments[index];
    const parentPath = segments.slice(0, index).join('/');
    if (DEPENDENCY_EXCLUDED_NAMES.has(name) || name.startsWith('._') ||
        DEPENDENCY_EXCLUDED_SUFFIXES.some(suffix => name.endsWith(suffix)) ||
        /^electron-builder\.(?:json5?|ya?ml|toml|ts)$/u.test(name)) {
      return true;
    }
    if (index === 0 && DEPENDENCY_TOP_LEVEL_EXCLUDED_NAMES.has(name)) {
      return true;
    }
    if (index === 0 && packageName === 'libui-node' &&
        (name === 'build' || name === 'docs' || name === 'src')) {
      return true;
    }
    if (parentPath.endsWith('build') &&
        (name === 'gyp-mac-tool' || name === 'Makefile' || name.endsWith('.mk') ||
          name.endsWith('.gypi') || name.endsWith('.Makefile'))) {
      return true;
    }
    if (parentPath.endsWith('Release') && (name === '.deps' || name === 'obj.target')) {
      return true;
    }
    if (index === 0 && name === 'src' &&
        (packageName === 'keytar' || packageName === 'keytar-prebuild')) {
      return true;
    }
    if (index === 0 && packageName === 'lzma-native' &&
        (name === 'build' || name === 'deps')) {
      return true;
    }
  }
  return false;
}

function readStableRegularFile(filePath) {
  let descriptor = null;
  try {
    const pathMetadata = fs.lstatSync(filePath);
    if (pathMetadata.isSymbolicLink() || !pathMetadata.isFile()) return null;
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
    );
    const before = fs.fstatSync(descriptor);
    if (!before.isFile() || before.dev !== pathMetadata.dev || before.ino !== pathMetadata.ino) {
      return null;
    }
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor);
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || bytes.length !== before.size) {
      return null;
    }
    return bytes;
  } catch (error) {
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch (error) {
        // The caller fails closed when the authenticated read cannot complete.
      }
    }
  }
}

function directoryIdentity(directoryPath) {
  try {
    const metadata = fs.lstatSync(directoryPath);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) return null;
    return {
      dev: metadata.dev,
      ino: metadata.ino,
      realpath: fs.realpathSync(directoryPath),
    };
  } catch (error) {
    return null;
  }
}

function directoryIdentityMatches(directoryPath, expected) {
  const actual = directoryIdentity(directoryPath);
  return Boolean(actual && expected && actual.dev === expected.dev && actual.ino === expected.ino &&
    actual.realpath === expected.realpath);
}

function stableRegularFileDigest(filePath) {
  let descriptor = null;
  try {
    const pathMetadata = fs.lstatSync(filePath);
    if (pathMetadata.isSymbolicLink() || !pathMetadata.isFile()) return null;
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
    );
    const before = fs.fstatSync(descriptor);
    if (!before.isFile() || before.dev !== pathMetadata.dev || before.ino !== pathMetadata.ino) {
      return null;
    }
    const digest = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    while (true) {
      const count = fs.readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) break;
      digest.update(chunk.subarray(0, count));
      total += count;
    }
    const after = fs.fstatSync(descriptor);
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || total !== before.size) {
      return null;
    }
    return {
      digest: digest.digest('hex'),
      mode: before.mode & 0o7777,
      size: before.size,
    };
  } catch (error) {
    return null;
  } finally {
    if (descriptor !== null) {
      try {
        fs.closeSync(descriptor);
      } catch (error) {
        // The caller fails closed when the stable read cannot finish.
      }
    }
  }
}

function fingerprintAppTree(appPath) {
  const fingerprint = crypto.createHash('sha256');
  const pending = [{ absolutePath: appPath, relativePath: '' }];
  let entryCount = 0;
  let totalBytes = 0;
  try {
    while (pending.length > 0) {
      const current = pending.pop();
      const names = fs.readdirSync(current.absolutePath).sort().reverse();
      for (const name of names) {
        entryCount += 1;
        if (entryCount > 100000) return null;
        const absolutePath = path.join(current.absolutePath, name);
        const relativePath = current.relativePath ? `${current.relativePath}/${name}` : name;
        const metadata = fs.lstatSync(absolutePath);
        if (metadata.isDirectory()) {
          fingerprint.update(`D\0${relativePath}\0${metadata.mode & 0o7777}\0`);
          pending.push({ absolutePath, relativePath });
          continue;
        }
        if (metadata.isSymbolicLink()) {
          fingerprint.update(`L\0${relativePath}\0${fs.readlinkSync(absolutePath)}\0`);
          continue;
        }
        if (!metadata.isFile()) return null;
        const evidence = stableRegularFileDigest(absolutePath);
        if (!evidence) return null;
        totalBytes += evidence.size;
        if (totalBytes > 4 * 1024 * 1024 * 1024) return null;
        fingerprint.update(
          `F\0${relativePath}\0${evidence.mode}\0${evidence.size}\0${evidence.digest}\0`
        );
      }
    }
    return fingerprint.digest('hex');
  } catch (error) {
    return null;
  }
}

function createPrivateAppSnapshot(appPath, options = {}) {
  const sourcePath = path.resolve(appPath);
  const copyRunner = options.copyRunner || runCommand;
  const temporaryParent = path.resolve(options.temporaryParent || process.env.TMPDIR || os.tmpdir());
  let temporaryRoot = null;
  try {
    const sourceMetadata = fs.lstatSync(sourcePath);
    const parentMetadata = fs.lstatSync(temporaryParent);
    if (sourceMetadata.isSymbolicLink() || !sourceMetadata.isDirectory() ||
        !sourcePath.endsWith('.app') || parentMetadata.isSymbolicLink() ||
        !parentMetadata.isDirectory()) {
      throw new Error('invalid');
    }
    const canonicalSourcePath = fs.realpathSync(sourcePath);
    const sourceIdentity = directoryIdentity(canonicalSourcePath);
    const sourceFingerprint = fingerprintAppTree(canonicalSourcePath);
    if (!sourceIdentity || !sourceFingerprint) throw new Error('invalid');
    temporaryRoot = fs.mkdtempSync(
      path.join(fs.realpathSync(temporaryParent), '.crate-signed-app-proof-')
    );
    fs.chmodSync(temporaryRoot, 0o700);
    const rootIdentity = directoryIdentity(temporaryRoot);
    if (!rootIdentity) throw new Error('invalid');
    const snapshotPath = path.join(temporaryRoot, path.basename(sourcePath));
    const copied = copyRunner('/usr/bin/ditto', [
      '--rsrc',
      '--extattr',
      '--acl',
      canonicalSourcePath,
      snapshotPath,
    ]);
    const initialFingerprint = copied.ok ? fingerprintAppTree(snapshotPath) : null;
    if (!initialFingerprint || initialFingerprint !== sourceFingerprint ||
        !directoryIdentityMatches(canonicalSourcePath, sourceIdentity) ||
        fingerprintAppTree(canonicalSourcePath) !== sourceFingerprint) {
      throw new Error('invalid');
    }
    return {
      appPath: snapshotPath,
      cleanup() {
        try {
          if (!directoryIdentityMatches(temporaryRoot, rootIdentity)) return false;
          const quarantineRoot = path.join(
            path.dirname(temporaryRoot),
            `.crate-signed-app-cleanup-${crypto.randomUUID()}`
          );
          fs.renameSync(temporaryRoot, quarantineRoot);
          if (!directoryIdentityMatches(quarantineRoot, {
            ...rootIdentity,
            realpath: quarantineRoot,
          })) {
            return false;
          }
          fs.rmSync(quarantineRoot, { recursive: true, force: false });
          return !fs.existsSync(quarantineRoot);
        } catch (error) {
          return false;
        }
      },
      isStable() {
        return directoryIdentityMatches(canonicalSourcePath, sourceIdentity) &&
          fingerprintAppTree(canonicalSourcePath) === sourceFingerprint &&
          directoryIdentityMatches(temporaryRoot, rootIdentity) &&
          fingerprintAppTree(snapshotPath) === initialFingerprint;
      },
    };
  } catch (error) {
    if (temporaryRoot) {
      try {
        fs.rmSync(temporaryRoot, { recursive: true, force: true });
      } catch (cleanupError) {
        // The public verifier reports one fixed snapshot failure below.
      }
    }
    throw createVerificationError('Unable to create a stable app verification snapshot.', 2);
  }
}

function packageFileEvidence(bytes, relativePath, options = {}) {
  const evidence = {
    kind: 'sha256',
    rawDigest: hashBuffer(bytes),
    rawSize: bytes.length,
  };
  const isPackageManifest = relativePath === 'package.json' ||
    relativePath.endsWith('/package.json');
  if (isPackageManifest || relativePath === 'checksums.json') {
    try {
      evidence.json = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      return null;
    }
  }
  if (!options.sealForPackaging) return evidence;
  if (isPackageManifest) {
    return {
      ...evidence,
      kind: 'manifest',
      value: cleanDependencyManifest(evidence.json),
    };
  }
  if (relativePath.endsWith('.node') || relativePath.endsWith('.dylib')) {
    const nativeEvidence = {
      ...evidence,
      rawBytes: Buffer.from(bytes),
    };
    if (typeof options.nativeFileMatcher === 'function') {
      return { ...nativeEvidence, kind: 'native-custom' };
    }
    const digest = canonicalNativeDigestFromBytes(bytes, options.commandRunner);
    return digest ? { ...nativeEvidence, kind: 'native', digest } : null;
  }
  return evidence;
}

function collectPackageFiles(packageRoot, packageName, options = {}) {
  const files = new Map();
  const pending = [{ absolutePath: packageRoot, relativePath: '' }];
  try {
    const rootMetadata = fs.lstatSync(packageRoot);
    if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
      return { valid: false, files };
    }
    while (pending.length > 0) {
      const current = pending.pop();
      for (const name of fs.readdirSync(current.absolutePath).sort()) {
        const relativePath = current.relativePath ? `${current.relativePath}/${name}` : name;
        if (options.archiveInventory && !current.relativePath && name === 'node_modules') continue;
        if (!options.archiveInventory && dependencyPathIsExcluded(relativePath, packageName)) continue;
        const absolutePath = path.join(current.absolutePath, name);
        const metadata = fs.lstatSync(absolutePath);
        if (metadata.isSymbolicLink()) return { valid: false, files: new Map() };
        if (metadata.isDirectory()) {
          pending.push({ absolutePath, relativePath });
        } else if (metadata.isFile()) {
          const bytes = readStableRegularFile(absolutePath);
          const evidence = bytes && packageFileEvidence(bytes, relativePath, options);
          if (!evidence) return { valid: false, files: new Map() };
          files.set(relativePath, evidence);
        } else {
          return { valid: false, files: new Map() };
        }
      }
    }
  } catch (error) {
    return { valid: false, files: new Map() };
  }
  return { valid: files.has('package.json'), files };
}

function collectExpectedPackageFiles(packageRoot, packageName, options = {}) {
  return collectPackageFiles(packageRoot, packageName, {
    ...options,
    archiveInventory: false,
    sealForPackaging: options.sealForPackaging !== false,
  });
}

function collectArchivePackageFiles(packageRoot) {
  return collectPackageFiles(packageRoot, '', {
    archiveInventory: true,
    sealForPackaging: false,
  });
}

function archivePackageMatchesInstalled(archiveFiles, installedFiles) {
  const archiveEntries = [...archiveFiles.keys()].sort();
  const installedEntries = [...installedFiles.keys()].sort();
  for (const entry of archiveEntries) {
    if (!installedFiles.has(entry)) return false;
    if (archiveFiles.get(entry).rawDigest !== installedFiles.get(entry).rawDigest) {
      return false;
    }
  }
  const actualExtras = installedEntries.filter(entry => !archiveFiles.has(entry));
  return isDeepStrictEqual(actualExtras, []);
}

function packageEvidenceMapsEqual(left, right) {
  const leftEntries = [...left.keys()].sort();
  const rightEntries = [...right.keys()].sort();
  return isDeepStrictEqual(leftEntries, rightEntries) && leftEntries.every(entry => (
    left.get(entry).rawDigest === right.get(entry).rawDigest
  ));
}

function authenticatedPackageStateMatches(packageRoot, authenticated) {
  if (!authenticated || !directoryIdentityMatches(packageRoot, authenticated.rootIdentity)) {
    return false;
  }
  const current = collectArchivePackageFiles(packageRoot);
  return current.valid && packageEvidenceMapsEqual(authenticated.authenticatedFiles, current.files);
}

function authenticateInstalledPackageSnapshot(packageRoot, packageName, metadata, options = {}) {
  const invalid = () => ({
    authenticatedFiles: new Map(),
    files: new Map(),
    rootIdentity: null,
    valid: false,
  });
  const expectedDigest = parseSha512Integrity(metadata && metadata.integrity);
  if (!expectedDigest || typeof metadata.resolved !== 'string' ||
      !metadata.resolved.startsWith('https://registry.npmjs.org/')) {
    return invalid();
  }
  const rootIdentity = directoryIdentity(packageRoot);
  if (!rootIdentity) return invalid();
  const installedInventory = collectArchivePackageFiles(packageRoot);
  const expectedInventory = collectExpectedPackageFiles(packageRoot, packageName, options);
  if (!installedInventory.valid || !expectedInventory.valid ||
      !directoryIdentityMatches(packageRoot, rootIdentity) ||
      [...expectedInventory.files].some(([entry, evidence]) => (
        !installedInventory.files.has(entry) ||
        installedInventory.files.get(entry).rawDigest !== evidence.rawDigest
      ))) {
    return invalid();
  }
  if (typeof options.archiveVerifier === 'function') {
    const valid = options.archiveVerifier({ metadata, packageName, packageRoot }) === true &&
      directoryIdentityMatches(packageRoot, rootIdentity);
    return valid ? {
      authenticatedFiles: installedInventory.files,
      files: expectedInventory.files,
      rootIdentity,
      valid: true,
    } : invalid();
  }

  const cachePath = npmCacheContentPath(metadata.integrity, options.npmCacheRoot);
  const archiveBytes = readStableRegularFile(cachePath);
  if (!archiveBytes) return invalid();
  const actualDigest = crypto.createHash('sha512').update(archiveBytes).digest();
  if (!crypto.timingSafeEqual(actualDigest, expectedDigest)) return invalid();

  const commandRunner = options.commandRunner || runCommand;
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-lock-archive-'));
  try {
    const privateArchivePath = path.join(temporaryRoot, 'authenticated-package.tgz');
    fs.writeFileSync(privateArchivePath, archiveBytes, { flag: 'wx', mode: 0o600 });
    const listing = commandRunner('/usr/bin/tar', ['-tzf', privateArchivePath]);
    const verboseListing = commandRunner('/usr/bin/tar', ['-tvzf', privateArchivePath]);
    if (!listing.ok || !verboseListing.ok) return invalid();
    const entries = String(listing.stdout || '').trim().split(/\r?\n/u).filter(Boolean);
    const verboseEntries = String(verboseListing.stdout || '').trim().split(/\r?\n/u).filter(Boolean);
    const normalizedEntries = entries.map(entry => {
      const withoutDirectoryMarker = entry.endsWith('/') ? entry.slice(0, -1) : entry;
      const normalized = normalizeArchiveEntry(withoutDirectoryMarker);
      return normalized && normalized === withoutDirectoryMarker &&
        (normalized === 'package' || normalized.startsWith('package/'))
        ? normalized
        : null;
    });
    if (entries.length === 0 || entries.length !== verboseEntries.length ||
        normalizedEntries.some(entry => entry === null) ||
        new Set(normalizedEntries).size !== normalizedEntries.length ||
        verboseEntries.some(line => line[0] !== '-' && line[0] !== 'd') ||
        entries.length !== new Set(entries).size) {
      return invalid();
    }

    const extraction = commandRunner('/usr/bin/tar', [
      '-xzf',
      privateArchivePath,
      '-C',
      temporaryRoot,
    ]);
    if (!extraction.ok) return invalid();
    const archiveRoot = path.join(temporaryRoot, 'package');
    const archiveInventory = collectArchivePackageFiles(archiveRoot);
    const archiveMatches = archiveInventory.valid &&
      archivePackageMatchesInstalled(
        archiveInventory.files,
        installedInventory.files
      );
    const valid = archiveMatches &&
      directoryIdentityMatches(packageRoot, rootIdentity);
    return valid ? {
      authenticatedFiles: installedInventory.files,
      files: expectedInventory.files,
      rootIdentity,
      valid: true,
    } : invalid();
  } catch (error) {
    return invalid();
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function installedPackageMatchesLockArchive(packageRoot, packageName, metadata, options = {}) {
  return authenticateInstalledPackageSnapshot(packageRoot, packageName, metadata, {
    ...options,
    sealForPackaging: false,
  }).valid;
}

function authenticateVerifierToolchain(sourceRoot, options = {}) {
  const invalid = () => ({
    packageCount: 0,
    recheck: () => false,
    tools: null,
    valid: false,
  });
  let canonicalSourceRoot;
  let canonicalNodeModulesRoot;
  let sourceRootIdentity;
  let nodeModulesIdentity;
  const sourceEvidence = new Map();
  let sourceManifest;
  let sourceLockfile;
  try {
    sourceRootIdentity = directoryIdentity(sourceRoot);
    if (!sourceRootIdentity) return invalid();
    canonicalSourceRoot = sourceRootIdentity.realpath;
    const nodeModulesRoot = path.join(canonicalSourceRoot, 'node_modules');
    nodeModulesIdentity = directoryIdentity(nodeModulesRoot);
    if (!nodeModulesIdentity) return invalid();
    canonicalNodeModulesRoot = nodeModulesIdentity.realpath;
    for (const relativePath of ['package.json', 'package-lock.json']) {
      const bytes = readStableRegularFile(path.join(canonicalSourceRoot, relativePath));
      if (!bytes) return invalid();
      sourceEvidence.set(relativePath, hashBuffer(bytes));
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (!isPlainObject(parsed)) return invalid();
      if (relativePath === 'package.json') sourceManifest = parsed;
      else sourceLockfile = parsed;
    }
  } catch (error) {
    return invalid();
  }

  const reachable = collectReachableVerifierToolLockPaths(
    sourceManifest,
    sourceLockfile,
    options
  );
  if (!reachable.valid || reachable.paths.size === 0) return invalid();
  const packageRechecks = [];
  const packageRoots = new Map();
  for (const lockPath of [...reachable.paths].sort()) {
    const normalizedLockPath = normalizeDependencyLockPath(lockPath);
    const metadata = sourceLockfile.packages[lockPath];
    const packageName = dependencyNameFromLockPath(normalizedLockPath);
    if (!normalizedLockPath || !isPlainObject(metadata) || !packageName ||
        typeof metadata.version !== 'string' || !parseSha512Integrity(metadata.integrity)) {
      return invalid();
    }
    const packageRoot = canonicalDependencyPackageRoot(
      canonicalSourceRoot,
      canonicalNodeModulesRoot,
      normalizedLockPath
    );
    if (!packageRoot) return invalid();
    const authenticated = authenticateInstalledPackageSnapshot(
      packageRoot,
      packageName,
      metadata,
      {
        ...options,
        sealForPackaging: false,
      }
    );
    const manifest = authenticated.files.get('package.json')?.json;
    if (!authenticated.valid || !isPlainObject(manifest) ||
        manifest.name !== packageName || manifest.version !== metadata.version ||
        !dependencyTopologyMatchesManifest(manifest, metadata)) {
      return invalid();
    }
    packageRechecks.push(() => authenticatedPackageStateMatches(packageRoot, authenticated));
    packageRoots.set(normalizedLockPath, packageRoot);
  }

  const recheck = () => {
    if (!directoryIdentityMatches(canonicalSourceRoot, sourceRootIdentity) ||
        !directoryIdentityMatches(path.join(canonicalSourceRoot, 'node_modules'), nodeModulesIdentity)) {
      return false;
    }
    for (const [relativePath, digest] of sourceEvidence) {
      const bytes = readStableRegularFile(path.join(canonicalSourceRoot, relativePath));
      if (!bytes || hashBuffer(bytes) !== digest) return false;
    }
    return packageRechecks.every(check => check());
  };
  if (!recheck()) return invalid();
  if (typeof options.afterToolAuthentication === 'function') {
    options.afterToolAuthentication();
  }
  if (!recheck()) return invalid();

  try {
    const customLoaders = typeof options.loadAsar === 'function' &&
      typeof options.loadFuses === 'function';
    if (!customLoaders) {
      let verifierModuleRoot;
      try {
        verifierModuleRoot = fs.realpathSync(path.resolve(__dirname, '..'));
      } catch (error) {
        return invalid();
      }
      if (verifierModuleRoot !== canonicalSourceRoot ||
          Object.keys(require.cache).some(modulePath => (
            [...packageRoots.values()].some(packageRoot => (
              modulePath === packageRoot || modulePath.startsWith(`${packageRoot}${path.sep}`)
            ))
          ))) {
        return invalid();
      }
    }
    const loadTool = (name, customLoader) => {
      if (customLoaders) return customLoader();
      const lockPath = resolveDependencyLockPath(sourceLockfile, '', name);
      const packageRoot = packageRoots.get(lockPath);
      const entryPath = require.resolve(name, { paths: [canonicalSourceRoot] });
      const canonicalEntry = fs.realpathSync(entryPath);
      if (!packageRoot || !canonicalEntry.startsWith(`${packageRoot}${path.sep}`) ||
          require.cache[entryPath]) {
        throw new Error('invalid verifier tool');
      }
      return require(entryPath);
    };
    const asar = loadTool('@electron/asar', options.loadAsar);
    const fuses = loadTool('@electron/fuses', options.loadFuses);
    if (!asar || typeof asar.extractFile !== 'function' || typeof asar.getRawHeader !== 'function' ||
        !fuses || typeof fuses.getCurrentFuseWire !== 'function' || !recheck()) {
      return invalid();
    }
    return {
      packageCount: reachable.paths.size,
      recheck,
      tools: {
        asar,
        getFuseWire: executablePath => fuses.getCurrentFuseWire(executablePath),
      },
      valid: true,
    };
  } catch (error) {
    return invalid();
  }
}

function normalizeElectronRuntimeSegment(segment, executableName) {
  const suffixes = ['', ' (GPU)', ' (Plugin)', ' (Renderer)'];
  for (const suffix of suffixes) {
    if (segment === `${executableName} Helper${suffix}`) return `Electron Helper${suffix}`;
    if (segment === `${executableName} Helper${suffix}.app`) {
      return `Electron Helper${suffix}.app`;
    }
  }
  return segment;
}

function normalizeElectronRuntimePath(relativePath, executableName) {
  return relativePath.split('/').map(segment => (
    normalizeElectronRuntimeSegment(segment, executableName)
  )).join('/');
}

function electronRuntimePathIsExcluded(relativePath) {
  const segments = relativePath.split('/');
  if (segments.includes('_CodeSignature')) return true;
  return /^Electron Helper(?: \((?:GPU|Plugin|Renderer)\))?\.app\/Contents\/Info\.plist$/u
    .test(relativePath);
}

function collectElectronRuntimeTree(rootPath, executableName) {
  const entries = new Map();
  const pending = [{ absolutePath: rootPath, relativePath: '' }];
  try {
    const rootMetadata = fs.lstatSync(rootPath);
    if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
      return { valid: false, entries };
    }
    while (pending.length > 0) {
      const current = pending.pop();
      for (const name of fs.readdirSync(current.absolutePath).sort()) {
        const relativePath = current.relativePath ? `${current.relativePath}/${name}` : name;
        const normalizedPath = normalizeElectronRuntimePath(relativePath, executableName);
        const absolutePath = path.join(current.absolutePath, name);
        const metadata = fs.lstatSync(absolutePath);
        if (electronRuntimePathIsExcluded(normalizedPath)) continue;
        if (entries.has(normalizedPath)) return { valid: false, entries: new Map() };
        if (metadata.isSymbolicLink()) {
          entries.set(normalizedPath, {
            type: 'link',
            target: normalizeElectronRuntimePath(fs.readlinkSync(absolutePath), executableName),
          });
        } else if (metadata.isDirectory()) {
          entries.set(normalizedPath, { type: 'directory' });
          pending.push({ absolutePath, relativePath });
        } else if (metadata.isFile()) {
          entries.set(normalizedPath, {
            absolutePath,
            mode: metadata.mode & 0o777,
            type: 'file',
          });
        } else {
          return { valid: false, entries: new Map() };
        }
      }
    }
  } catch (error) {
    return { valid: false, entries: new Map() };
  }
  return { valid: entries.size > 0, entries };
}

function normalizeElectronFuseBytes(filePath) {
  try {
    const bytes = fs.readFileSync(filePath);
    let offset = 0;
    let found = 0;
    while (offset < bytes.length) {
      const sentinelIndex = bytes.indexOf(ELECTRON_FUSE_SENTINEL, offset);
      if (sentinelIndex === -1) break;
      const wirePosition = sentinelIndex + ELECTRON_FUSE_SENTINEL.length;
      const wireVersion = bytes[wirePosition];
      const wireLength = bytes[wirePosition + 1];
      if (wireVersion !== Number(EXPECTED_FUSE_VERSION) ||
          wireLength !== EXPECTED_FUSE_INDICES.length ||
          wirePosition + 2 + wireLength > bytes.length) {
        return false;
      }
      for (let index = 0; index < wireLength; index += 1) {
        const rawByte = bytes[wirePosition + 2 + index];
        if (rawByte !== 48 && rawByte !== 49) return false;
      }
      bytes.fill(48, wirePosition + 2, wirePosition + 2 + wireLength);
      found += 1;
      offset = wirePosition + 2 + wireLength;
    }
    if (found !== 1) return false;
    fs.writeFileSync(filePath, bytes);
    return true;
  } catch (error) {
    return false;
  }
}

function isFrameworkInfoPlistPath(normalizedPath) {
  return /(?:^|\/)Info\.plist$/u.test(normalizedPath);
}

function isArchSpecificV8SnapshotPath(normalizedPath) {
  return /^Electron Framework\.framework\/Versions\/A\/Resources\/[^/]+\.bin$/u.test(normalizedPath);
}

function frameworkInfoPlistMatches(
  packagedPath,
  arm64SourcePath,
  x64SourcePath,
  commandRunner = runCommand,
  expectedAsarIntegrity = null
) {
  try {
    if (!hasValidAsarIntegrity({ ElectronAsarIntegrity: expectedAsarIntegrity })) {
      return false;
    }
    const packagedPlist = parseJsonPlist(packagedPath, commandRunner);
    const arm64Plist = parseJsonPlist(arm64SourcePath, commandRunner);
    const x64Plist = parseJsonPlist(x64SourcePath, commandRunner);
    if (!isPlainObject(packagedPlist) || !isPlainObject(arm64Plist) || !isPlainObject(x64Plist)) {
      return false;
    }
    const { ElectronAsarIntegrity: packagedIntegrity, ...packagedWithoutIntegrity } = packagedPlist;
    if (!hasValidAsarIntegrity({ ElectronAsarIntegrity: packagedIntegrity }) ||
        !isDeepStrictEqual(packagedIntegrity, expectedAsarIntegrity)) {
      return false;
    }
    return isDeepStrictEqual(packagedWithoutIntegrity, arm64Plist) &&
      isDeepStrictEqual(packagedWithoutIntegrity, x64Plist);
  } catch (error) {
    return false;
  }
}

function canonicalThinElectronRuntimeFileMatches(
  packagedThinPath,
  sourceThinPath,
  normalizedPath,
  commandRunner = runCommand
) {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-electron-runtime-'));
  const packagedCopy = path.join(temporaryRoot, 'packaged');
  const sourceCopy = path.join(temporaryRoot, 'source');
  try {
    fs.copyFileSync(packagedThinPath, packagedCopy);
    fs.copyFileSync(sourceThinPath, sourceCopy);
    for (const filePath of [packagedCopy, sourceCopy]) {
      if (!commandRunner('/usr/bin/codesign', ['--remove-signature', filePath]).ok ||
          !commandRunner('/usr/bin/strip', ['-S', filePath]).ok) {
        return false;
      }
      if (normalizedPath ===
          'Electron Framework.framework/Versions/A/Electron Framework' &&
          !normalizeElectronFuseBytes(filePath)) {
        return false;
      }
    }
    return hashBuffer(fs.readFileSync(packagedCopy)) === hashBuffer(fs.readFileSync(sourceCopy));
  } catch (error) {
    return false;
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function canonicalElectronRuntimeFileMatches(
  packagedPath,
  arm64SourcePath,
  x64SourcePath,
  normalizedPath,
  commandRunner = runCommand,
  options = {}
) {
  const packagedType = commandRunner('/usr/bin/file', ['-b', packagedPath]);
  const arm64Type = commandRunner('/usr/bin/file', ['-b', arm64SourcePath]);
  const x64Type = commandRunner('/usr/bin/file', ['-b', x64SourcePath]);
  if (!packagedType.ok || !arm64Type.ok || !x64Type.ok) return false;
  const packagedIsMachO = /^Mach-O\b/u.test(String(packagedType.stdout || '').trim());
  const arm64IsMachO = /^Mach-O\b/u.test(String(arm64Type.stdout || '').trim());
  const x64IsMachO = /^Mach-O\b/u.test(String(x64Type.stdout || '').trim());
  if (packagedIsMachO !== arm64IsMachO || packagedIsMachO !== x64IsMachO) return false;
  if (!packagedIsMachO) {
    if (isFrameworkInfoPlistPath(normalizedPath)) {
      return frameworkInfoPlistMatches(
        packagedPath,
        arm64SourcePath,
        x64SourcePath,
        commandRunner,
        options.expectedAsarIntegrity ?? null
      );
    }
    const packagedHash = hashBuffer(fs.readFileSync(packagedPath));
    const arm64Hash = hashBuffer(fs.readFileSync(arm64SourcePath));
    const x64Hash = hashBuffer(fs.readFileSync(x64SourcePath));
    if (packagedHash === arm64Hash && packagedHash === x64Hash) return true;
    if (path.basename(path.dirname(normalizedPath)) === 'MainMenu.nib') {
      return packagedHash === x64Hash || packagedHash === arm64Hash;
    }
    return false;
  }

  const packagedFatBytes = readStableRegularFile(packagedPath);
  if (!packagedFatBytes ||
      !parseUniversalMachOSlices(packagedFatBytes, { allowedFileTypes: MACHO_ALLOWED_FILETYPES }) ||
      !hasExactValues(readMachOArchitectures(packagedPath, commandRunner), EXPECTED_ARCHITECTURES)) {
    return false;
  }

  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-electron-universal-'));
  const packagedArm64 = path.join(temporaryRoot, 'packaged-arm64');
  const packagedX64 = path.join(temporaryRoot, 'packaged-x86_64');
  try {
    if (!commandRunner('/usr/bin/lipo', ['-thin', 'arm64', packagedPath, '-output', packagedArm64]).ok ||
        !commandRunner('/usr/bin/lipo', ['-thin', 'x86_64', packagedPath, '-output', packagedX64]).ok) {
      return false;
    }
    return canonicalThinElectronRuntimeFileMatches(
      packagedArm64,
      arm64SourcePath,
      normalizedPath,
      commandRunner
    ) && canonicalThinElectronRuntimeFileMatches(
      packagedX64,
      x64SourcePath,
      normalizedPath,
      commandRunner
    );
  } catch (error) {
    return false;
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function electronRuntimePayloadMatches(appPath, electronAppPaths, executableName, options = {}) {
  try {
    if (!isPlainObject(electronAppPaths) ||
        typeof electronAppPaths.arm64 !== 'string' ||
        typeof electronAppPaths.x64 !== 'string') {
      return false;
    }
    const packagedMain = path.join(appPath, 'Contents', 'MacOS', executableName);
    const arm64Main = path.join(electronAppPaths.arm64, 'Contents', 'MacOS', 'Electron');
    const x64Main = path.join(electronAppPaths.x64, 'Contents', 'MacOS', 'Electron');
    const packagedMainMode = fs.lstatSync(packagedMain).mode & 0o777;
    const arm64MainMode = fs.lstatSync(arm64Main).mode & 0o777;
    const x64MainMode = fs.lstatSync(x64Main).mode & 0o777;
    if ((packagedMainMode & 0o111) === 0 ||
        packagedMainMode !== arm64MainMode ||
        packagedMainMode !== x64MainMode) {
      return false;
    }
    const matcher = options.runtimeFileMatcher || ((packagedPath, arm64Path, x64Path, relativePath) => (
      canonicalElectronRuntimeFileMatches(
        packagedPath,
        arm64Path,
        x64Path,
        relativePath,
        options.commandRunner || runCommand,
        { expectedAsarIntegrity: options.expectedAsarIntegrity ?? null }
      )
    ));
    if (!matcher(packagedMain, arm64Main, x64Main, 'Contents/MacOS/Electron')) return false;

    const packaged = collectElectronRuntimeTree(
      path.join(appPath, 'Contents', 'Frameworks'),
      executableName
    );
    const arm64Source = collectElectronRuntimeTree(
      path.join(electronAppPaths.arm64, 'Contents', 'Frameworks'),
      'Electron'
    );
    const x64Source = collectElectronRuntimeTree(
      path.join(electronAppPaths.x64, 'Contents', 'Frameworks'),
      'Electron'
    );
    if (!packaged.valid || !arm64Source.valid || !x64Source.valid) return false;
    const expectedEntriesSet = new Set([
      ...arm64Source.entries.keys(),
      ...x64Source.entries.keys(),
    ]);
    for (const entry of arm64Source.entries.keys()) {
      if (!x64Source.entries.has(entry) && !isArchSpecificV8SnapshotPath(entry)) return false;
    }
    for (const entry of x64Source.entries.keys()) {
      if (!arm64Source.entries.has(entry) && !isArchSpecificV8SnapshotPath(entry)) return false;
    }
    const packagedEntries = [...packaged.entries.keys()].sort();
    const expectedEntries = [...expectedEntriesSet].sort();
    if (!isDeepStrictEqual(packagedEntries, expectedEntries)) return false;
    for (const entry of expectedEntries) {
      const packagedItem = packaged.entries.get(entry);
      const arm64Item = arm64Source.entries.get(entry);
      const x64Item = x64Source.entries.get(entry);
      if (arm64Item && !x64Item) {
        if (packagedItem.type !== 'file' || arm64Item.type !== 'file' ||
            packagedItem.mode !== arm64Item.mode ||
            hashBuffer(fs.readFileSync(packagedItem.absolutePath)) !==
              hashBuffer(fs.readFileSync(arm64Item.absolutePath))) {
          return false;
        }
        continue;
      }
      if (x64Item && !arm64Item) {
        if (packagedItem.type !== 'file' || x64Item.type !== 'file' ||
            packagedItem.mode !== x64Item.mode ||
            hashBuffer(fs.readFileSync(packagedItem.absolutePath)) !==
              hashBuffer(fs.readFileSync(x64Item.absolutePath))) {
          return false;
        }
        continue;
      }
      if (packagedItem.type !== arm64Item.type || arm64Item.type !== x64Item.type) return false;
      if (arm64Item.type === 'link' &&
          (packagedItem.target !== arm64Item.target || packagedItem.target !== x64Item.target)) {
        return false;
      }
      if (arm64Item.type === 'file' &&
          (packagedItem.mode !== arm64Item.mode || packagedItem.mode !== x64Item.mode)) {
        return false;
      }
      if (arm64Item.type === 'file' &&
          !matcher(packagedItem.absolutePath, arm64Item.absolutePath, x64Item.absolutePath, entry)) {
        return false;
      }
    }
    return true;
  } catch (error) {
    return false;
  }
}

function invalidElectronRuntimeEvidence(lockedVersion = '') {
  return {
    valid: false,
    lockedVersion,
    archiveVerified: false,
    payloadMatches: false,
  };
}

function collectElectronRuntimeEvidence(
  appPath,
  sourceRoot,
  electronArchiveInput,
  executableName,
  commandRunner = runCommand,
  options = {}
) {
  let lockedVersion = '';
  const invalid = () => invalidElectronRuntimeEvidence(lockedVersion);
  try {
    const electronArchives = isPlainObject(electronArchiveInput)
      ? electronArchiveInput
      : { arm64: electronArchiveInput, x64: options.electronX64Archive };
    const sourceRevision = String(options.sourceRevision || '').toLowerCase();
    if (!isSafeExecutableName(executableName) ||
        typeof electronArchives.arm64 !== 'string' || !electronArchives.arm64 ||
        typeof electronArchives.x64 !== 'string' || !electronArchives.x64 ||
        !/^[a-f0-9]{40}$/u.test(sourceRevision)) {
      return invalid();
    }
    if (!gitObjectOverridesAbsent(sourceRoot, commandRunner)) return invalid();
    const manifestResult = gitCommand(commandRunner, ['show', `${sourceRevision}:package.json`], {
      cwd: sourceRoot,
    });
    const lockfileResult = gitCommand(commandRunner, ['show', `${sourceRevision}:package-lock.json`], {
      cwd: sourceRoot,
    });
    if (!manifestResult.ok || !lockfileResult.ok) return invalid();
    const sourceManifest = JSON.parse(String(manifestResult.stdout || ''));
    const sourceLockfile = JSON.parse(String(lockfileResult.stdout || ''));
    const electronMetadata = sourceLockfile.packages &&
      sourceLockfile.packages['node_modules/electron'];
    lockedVersion = electronMetadata && electronMetadata.version;
    const declaredElectron = sourceManifest.devDependencies &&
      sourceManifest.devDependencies.electron;
    if (!rootLockMatchesSourceManifest(sourceManifest, sourceLockfile) ||
        !isPlainObject(electronMetadata) || electronMetadata.dev !== true ||
        typeof lockedVersion !== 'string' || !/^\d+\.\d+\.\d+$/u.test(lockedVersion) ||
        typeof declaredElectron !== 'string' ||
        !declaredVersionIncludes(declaredElectron, lockedVersion)) {
      return invalid();
    }

    const electronPackageRoot = path.join(sourceRoot, 'node_modules', 'electron');
    const authenticatedElectron = authenticateInstalledPackageSnapshot(
      electronPackageRoot,
      'electron',
      electronMetadata,
      { ...options, sealForPackaging: false }
    );
    if (!authenticatedElectron.valid) {
      return invalid();
    }
    if (typeof options.afterElectronDependencyAuthentication === 'function') {
      options.afterElectronDependencyAuthentication();
    }
    const installedManifest = authenticatedElectron.authenticatedFiles.get('package.json')?.json;
    const checksums = authenticatedElectron.authenticatedFiles.get('checksums.json')?.json;
    const archiveSpecs = [
      { arch: 'arm64', archiveName: `electron-v${lockedVersion}-darwin-arm64.zip`, archivePath: electronArchives.arm64 },
      { arch: 'x64', archiveName: `electron-v${lockedVersion}-darwin-x64.zip`, archivePath: electronArchives.x64 },
    ];
    if (!isPlainObject(installedManifest) || !isPlainObject(checksums) ||
        installedManifest.name !== 'electron' || installedManifest.version !== lockedVersion) {
      return invalid();
    }
    const authenticatedArchives = {};
    for (const spec of archiveSpecs) {
      const expectedChecksum = checksums[spec.archiveName];
      if (!/^[a-f0-9]{64}$/u.test(String(expectedChecksum || ''))) return invalid();
      const archiveBytes = readStableRegularFile(spec.archivePath);
      if (!archiveBytes || crypto.createHash('sha256').update(archiveBytes).digest('hex') !==
          expectedChecksum) {
        return invalid();
      }
      authenticatedArchives[spec.arch] = { archiveName: spec.archiveName, bytes: archiveBytes };
    }

    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-electron-archive-'));
    try {
      const privateRoot = path.join(temporaryRoot, 'authenticated');
      fs.mkdirSync(privateRoot, { mode: 0o700 });
      const extractor = options.extractElectronArchive || ((archivePath, outputPath) => (
        commandRunner('/usr/bin/ditto', ['-x', '-k', archivePath, outputPath]).ok
      ));
      const extractedApps = {};
      for (const arch of ['arm64', 'x64']) {
        const { archiveName, bytes } = authenticatedArchives[arch];
        const extractedRoot = path.join(temporaryRoot, `extracted-${arch}`);
        fs.mkdirSync(extractedRoot, { mode: 0o700 });
        const privateArchivePath = path.join(privateRoot, archiveName);
        fs.writeFileSync(privateArchivePath, bytes, { flag: 'wx', mode: 0o600 });
        if (!extractor(privateArchivePath, extractedRoot) ||
            !hasExactTypedEntries(extractedRoot, {
              'Electron.app': 'directory',
              LICENSE: 'file',
              'LICENSES.chromium.html': 'file',
              version: 'file',
            }) ||
            !hasExactValues(
              fs.readdirSync(extractedRoot).sort(),
              [...EXPECTED_ELECTRON_ARCHIVE_ROOT_ENTRIES].sort()
            ) ||
            fs.readFileSync(path.join(extractedRoot, 'version'), 'utf8').trim() !== lockedVersion) {
          return invalid();
        }
        extractedApps[arch] = path.join(extractedRoot, 'Electron.app');
      }
      const payloadMatches = electronRuntimePayloadMatches(
        appPath,
        extractedApps,
        executableName,
        {
          commandRunner,
          expectedAsarIntegrity: options.expectedAsarIntegrity ?? null,
          runtimeFileMatcher: options.runtimeFileMatcher,
        }
      );
      const dependencyStable = authenticatedPackageStateMatches(
        electronPackageRoot,
        authenticatedElectron
      );
      return {
        valid: payloadMatches && dependencyStable,
        lockedVersion,
        archiveVerified: true,
        payloadMatches: payloadMatches && dependencyStable,
      };
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
  } catch (error) {
    return invalid();
  }
}

function cleanDependencyManifest(sourceManifest) {
  const clean = {};
  const dependencies = isPlainObject(sourceManifest.dependencies) ? sourceManifest.dependencies : {};
  const removeBabel = !Object.keys(dependencies).some(name => name.startsWith('babel'));
  for (const [key, value] of Object.entries(sourceManifest)) {
    if (key.startsWith('_') || DEPENDENCY_MANIFEST_REMOVED_KEYS.has(key) ||
        (removeBabel && key === 'babel')) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function collectExpectedProductionPackages(sourceRoot, sourceManifest, options = {}) {
  const packages = new Map();
  const rechecks = [];
  if (!hasApprovedDependencyPackagingConfig(sourceManifest)) return { valid: false, packages };
  const lockfile = options.sourceLockfile;
  if (!isPlainObject(lockfile) || !isPlainObject(lockfile.packages)) {
    return { valid: false, packages };
  }

  const platform = options.platform || 'darwin';
  const arch = options.arch || 'arm64';
  const nodeModulesRoot = path.resolve(sourceRoot, 'node_modules');
  let canonicalNodeModulesRoot;
  try {
    const nodeModulesMetadata = fs.lstatSync(nodeModulesRoot);
    if (nodeModulesMetadata.isSymbolicLink() || !nodeModulesMetadata.isDirectory()) {
      return { valid: false, packages };
    }
    canonicalNodeModulesRoot = fs.realpathSync(nodeModulesRoot);
  } catch (error) {
    return { valid: false, packages };
  }
  const reachable = collectReachableProductionLockPaths(sourceManifest, lockfile, {
    arch,
    platform,
  });
  if (!reachable.valid) return { valid: false, packages };
  for (const lockPath of [...reachable.paths].sort()) {
    const metadata = lockfile.packages[lockPath];
    const normalizedLockPath = normalizeDependencyLockPath(lockPath);
    const name = dependencyNameFromLockPath(normalizedLockPath);
    const version = metadata.version;
    if (!normalizedLockPath || !name || typeof version !== 'string' ||
        !parseSha512Integrity(metadata.integrity)) {
      return { valid: false, packages: new Map() };
    }
    const packageRoot = canonicalDependencyPackageRoot(
      sourceRoot,
      canonicalNodeModulesRoot,
      normalizedLockPath
    );
    if (!packageRoot) {
      return { valid: false, packages: new Map() };
    }
    if (!fs.existsSync(packageRoot)) {
      return { valid: false, packages: new Map() };
    }
    const authenticated = authenticateInstalledPackageSnapshot(packageRoot, name, metadata, {
      ...options,
      sealForPackaging: true,
    });
    if (!authenticated.valid) {
      return { valid: false, packages: new Map() };
    }
    const manifest = authenticated.files.get('package.json')?.json;
    if (!isPlainObject(manifest) || manifest.name !== name || manifest.version !== version ||
        !dependencyTopologyMatchesManifest(manifest, metadata)) {
      return { valid: false, packages: new Map() };
    }
    packages.set(normalizedLockPath, {
      files: authenticated.files,
      name,
      root: normalizedLockPath,
      version,
    });
    rechecks.push(() => authenticatedPackageStateMatches(packageRoot, authenticated));
  }
  if (typeof options.onDependencyEvidenceSealed === 'function') {
    options.onDependencyEvidenceSealed(packages);
  }
  if (typeof options.afterDependencyAuthentication === 'function') {
    options.afterDependencyAuthentication();
  }
  return {
    valid: packages.size > 0,
    packages,
    recheck: () => rechecks.every(recheck => recheck()),
  };
}

function collectActualUnpackedFiles(asarPath) {
  const root = `${asarPath}.unpacked`;
  const files = new Set();
  const directories = new Set();
  let rootMetadata;
  try {
    rootMetadata = fs.lstatSync(root);
  } catch (error) {
    return error && error.code === 'ENOENT'
      ? { valid: true, exists: false, files, directories }
      : { valid: false, exists: false, files, directories };
  }
  try {
    if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) {
      return { valid: false, exists: true, files, directories };
    }
    const pending = [root];
    while (pending.length > 0) {
      const current = pending.pop();
      for (const name of fs.readdirSync(current).sort()) {
        const absolutePath = path.join(current, name);
        const metadata = fs.lstatSync(absolutePath);
        if (metadata.isSymbolicLink()) return { valid: false, exists: true, files: new Set(), directories: new Set() };
        const relativePath = normalizeArchiveEntry(
          path.relative(root, absolutePath).split(path.sep).join('/')
        );
        if (metadata.isDirectory()) {
          if (!relativePath || (relativePath !== 'node_modules' && !relativePath.startsWith('node_modules/'))) {
            return { valid: false, exists: true, files: new Set(), directories: new Set() };
          }
          directories.add(relativePath);
          pending.push(absolutePath);
          continue;
        }
        if (!metadata.isFile() || !relativePath || !relativePath.startsWith('node_modules/')) {
          return { valid: false, exists: true, files: new Set(), directories: new Set() };
        }
        files.add(relativePath);
      }
    }
  } catch (error) {
    return { valid: false, exists: true, files: new Set(), directories: new Set() };
  }
  return { valid: true, exists: true, files, directories };
}

function inspectRawAsarHeaderUnpacked(asar, asarPath) {
  const unpackedFiles = new Set();
  const unpackedDirs = new Set();
  if (typeof asar.getRawHeader !== 'function') {
    return { valid: true, hasUnpacked: false, unpackedFiles, unpackedDirs };
  }
  let header;
  try {
    const raw = asar.getRawHeader(asarPath);
    if (isPlainObject(raw && raw.header)) {
      header = raw.header;
    } else if (raw && typeof raw.headerString === 'string') {
      header = JSON.parse(raw.headerString);
    } else {
      return { valid: false, hasUnpacked: false, unpackedFiles, unpackedDirs };
    }
  } catch (error) {
    return { valid: false, hasUnpacked: false, unpackedFiles, unpackedDirs };
  }
  if (!isPlainObject(header) || !isPlainObject(header.files) || Boolean(header.unpacked)) {
    return { valid: false, hasUnpacked: false, unpackedFiles, unpackedDirs };
  }
  let hasUnpacked = false;
  const pending = [{ node: header, prefix: '' }];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const [name, child] of Object.entries(current.node.files)) {
      if (!name || name === '.' || name === '..' || name.includes('/') ||
          name.includes('\\') || name.includes('\0') || !isPlainObject(child)) {
        return { valid: false, hasUnpacked: false, unpackedFiles: new Set(), unpackedDirs: new Set() };
      }
      const relativePath = current.prefix ? `${current.prefix}/${name}` : name;
      const isDependencyPath = relativePath === 'node_modules' ||
        relativePath.startsWith('node_modules/');
      const isUnpacked = Boolean(child.unpacked);
      if (isUnpacked) {
        hasUnpacked = true;
        if (!isDependencyPath) {
          return { valid: false, hasUnpacked: false, unpackedFiles: new Set(), unpackedDirs: new Set() };
        }
      }
      if (Object.hasOwn(child, 'link')) {
        if (typeof child.link !== 'string' || Object.hasOwn(child, 'files') ||
            isDependencyPath || isUnpacked) {
          return { valid: false, hasUnpacked: false, unpackedFiles: new Set(), unpackedDirs: new Set() };
        }
      } else if (Object.hasOwn(child, 'files')) {
        if (!isPlainObject(child.files)) {
          return { valid: false, hasUnpacked: false, unpackedFiles: new Set(), unpackedDirs: new Set() };
        }
        if (isUnpacked) unpackedDirs.add(relativePath);
        pending.push({ node: child, prefix: relativePath });
      } else if (isUnpacked) {
        unpackedFiles.add(relativePath);
      }
    }
  }
  return { valid: true, hasUnpacked, unpackedFiles, unpackedDirs };
}

function collectPackagedDependencyFiles(asar, asarPath) {
  const files = new Map();
  const integrityBlockSizes = new Map();
  const seenEntries = new Set();
  const unpackedFiles = new Set();
  const unpackedDirs = new Set();
  const rawHeader = inspectRawAsarHeaderUnpacked(asar, asarPath);
  if (!rawHeader.valid) return { valid: false, files: new Map() };
  let hasUnpackedHeaderEntry = rawHeader.hasUnpacked;
  for (const file of rawHeader.unpackedFiles) unpackedFiles.add(file);
  for (const dir of rawHeader.unpackedDirs) unpackedDirs.add(dir);
  try {
    for (const entry of asar.listPackage(asarPath)) {
      const normalized = normalizeArchiveEntry(entry);
      if (!normalized || seenEntries.has(normalized)) return { valid: false, files: new Map() };
      seenEntries.add(normalized);
      const metadata = asar.statFile(asarPath, normalized, false);
      const isUnpacked = Boolean(metadata && metadata.unpacked);
      if (isUnpacked) hasUnpackedHeaderEntry = true;
      if (normalized !== 'node_modules' && !normalized.startsWith('node_modules/')) {
        if (isUnpacked) return { valid: false, files: new Map() };
        continue;
      }
      if (metadata && metadata.link) return { valid: false, files: new Map() };
      if (metadata && metadata.files) {
        if (isUnpacked) unpackedDirs.add(normalized);
        continue;
      }
      if (files.has(normalized)) return { valid: false, files: new Map() };
      files.set(normalized, Buffer.from(asar.extractFile(asarPath, normalized)));
      if (Number.isSafeInteger(metadata?.integrity?.blockSize) &&
          metadata.integrity.blockSize >= 1) {
        integrityBlockSizes.set(normalized, metadata.integrity.blockSize);
      }
      if (isUnpacked) unpackedFiles.add(normalized);
    }
  } catch (error) {
    return { valid: false, files: new Map() };
  }
  const actualUnpacked = collectActualUnpackedFiles(asarPath);
  if (!actualUnpacked.valid ||
      (!actualUnpacked.exists && hasUnpackedHeaderEntry) ||
      !isDeepStrictEqual([...actualUnpacked.files].sort(), [...unpackedFiles].sort()) ||
      [...unpackedDirs].some(dir => !actualUnpacked.directories.has(dir))) {
    return { valid: false, files: new Map() };
  }
  return { valid: files.size > 0, files, integrityBlockSizes };
}

const MACHO_64_MAGIC_LE = 0xfeedfacf;
const MACHO_FAT_MAGIC_BE = 0xcafebabe;
const MACHO_FAT_MAGIC_64_BE = 0xcafebabf;
const MACHO_CPU_TYPE_ARM64 = 0x0100000c;
const MACHO_CPU_TYPE_X86_64 = 0x01000007;
const MACHO_ALLOWED_CPU_TYPES = new Set([MACHO_CPU_TYPE_ARM64, MACHO_CPU_TYPE_X86_64]);
const MACHO_ALLOWED_FILETYPES = new Set([2, 6, 8]); // MH_EXECUTE, MH_DYLIB, MH_BUNDLE
const MACHO_ZEROFILL_SECTION_TYPES = new Set([0x01, 0x0c, 0x12]); // S_ZEROFILL, S_GB_ZEROFILL, S_THREAD_LOCAL_ZEROFILL
const MACHO_LINKEDIT_DATA_COMMANDS = new Set([
  0x1e, // LC_SEGMENT_SPLIT_INFO
  0x26, // LC_FUNCTION_STARTS
  0x29, // LC_DATA_IN_CODE
  0x2b, // LC_DYLIB_CODE_SIGN_DRS
  0x2e, // LC_LINKER_OPTIMIZATION_HINT
  0x36, // LC_ATOM_INFO
  0x80000033, // LC_DYLD_EXPORTS_TRIE
  0x80000034, // LC_DYLD_CHAINED_FIXUPS
]);
const MACHO_INLINE_MIN_SIZES = new Map([
  [0x0c, 24], // LC_LOAD_DYLIB
  [0x0d, 24], // LC_ID_DYLIB
  [0x0e, 12], // LC_LOAD_DYLINKER
  [0x1b, 24], // LC_UUID
  [0x20, 24], // LC_LAZY_LOAD_DYLIB
  [0x24, 16], // LC_VERSION_MIN_MACOSX
  [0x27, 12], // LC_DYLD_ENVIRONMENT
  [0x2a, 16], // LC_SOURCE_VERSION
  [0x32, 24], // LC_BUILD_VERSION
  [0x80000018, 24], // LC_LOAD_WEAK_DYLIB
  [0x8000001c, 12], // LC_RPATH
  [0x8000001f, 24], // LC_REEXPORT_DYLIB
  [0x80000023, 24], // LC_LOAD_UPWARD_DYLIB
  [0x80000028, 24], // LC_MAIN
]);
const MACHO_DYSYMTAB_RANGES = [
  [32, 36, 8], // tocoff, ntoc (dylib_table_of_contents)
  [40, 44, 56], // modtaboff, nmodtab (dylib_module_64)
  [48, 52, 4], // extrefsymoff, nextrefsyms (dylib_reference)
  [56, 60, 4], // indirectsymoff, nindirectsyms (uint32)
  [64, 68, 8], // extreloff, nextrel (relocation_info)
  [72, 76, 8], // locreloff, nlocrel (relocation_info)
];
const MACHO_DYLD_INFO_RANGES = [
  [8, 12], // rebase
  [16, 20], // bind
  [24, 28], // weak_bind
  [32, 36], // lazy_bind
  [40, 44], // export
];

function readSafeUInt64LE(bytes, offset) {
  const value = bytes.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(value);
}

function safeRangeEnd(start, length) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0) {
    return null;
  }
  const end = start + length;
  return Number.isSafeInteger(end) && end >= start ? end : null;
}

function readSingleCodeSignatureHeader(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 32) return null;
  const magic = bytes.readUInt32LE(0);
  const cputype = bytes.readUInt32LE(4);
  const filetype = bytes.readUInt32LE(12);
  const ncmds = bytes.readUInt32LE(16);
  const sizeofcmds = bytes.readUInt32LE(20);
  if (magic !== MACHO_64_MAGIC_LE ||
      !MACHO_ALLOWED_CPU_TYPES.has(cputype) ||
      !MACHO_ALLOWED_FILETYPES.has(filetype) ||
      ncmds < 1 ||
      sizeofcmds < 8) {
    return null;
  }
  const cmdsEnd = safeRangeEnd(32, sizeofcmds);
  if (cmdsEnd === null || cmdsEnd > bytes.length) return null;

  let offset = 32;
  let codeSig = null;
  for (let index = 0; index < ncmds; index += 1) {
    if (offset + 8 > cmdsEnd) return null;
    const cmd = bytes.readUInt32LE(offset);
    const cmdsize = bytes.readUInt32LE(offset + 4);
    if (cmdsize < 8 || (cmdsize % 8) !== 0 || offset + cmdsize > cmdsEnd) return null;
    if (cmd === 0x1d) {
      if (codeSig !== null || cmdsize < 16) return null;
      const dataoff = bytes.readUInt32LE(offset + 8);
      const datasize = bytes.readUInt32LE(offset + 12);
      const sigEnd = safeRangeEnd(dataoff, datasize);
      if (dataoff <= 0 || (dataoff % 16) !== 0 || sigEnd === null || sigEnd > bytes.length) {
        return null;
      }
      codeSig = { dataoff, datasize };
    }
    offset += cmdsize;
  }
  if (offset !== cmdsEnd || codeSig === null) return null;
  return { cputype, filetype, codeSig };
}

// Normalizes the 1..15 zero bytes of 16-byte LC_CODE_SIGNATURE alignment padding
// that older macOS codesign --remove-signature (e.g. macOS 15) leaves at the end
// of __LINKEDIT, matching newer macOS codesign output so /usr/bin/strip -S can
// canonicalize the binary without weakening any signing or tamper checks.
function trimRemovedSignaturePadding(originalBytes, removedBytes) {
  if (!Buffer.isBuffer(originalBytes) || !Buffer.isBuffer(removedBytes)) return removedBytes;
  const original = readSingleCodeSignatureHeader(originalBytes);
  if (!original || removedBytes.length !== original.codeSig.dataoff || removedBytes.length < 32) {
    return removedBytes;
  }

  const magic = removedBytes.readUInt32LE(0);
  const cputype = removedBytes.readUInt32LE(4);
  const filetype = removedBytes.readUInt32LE(12);
  const ncmds = removedBytes.readUInt32LE(16);
  const sizeofcmds = removedBytes.readUInt32LE(20);
  if (magic !== MACHO_64_MAGIC_LE ||
      cputype !== original.cputype ||
      filetype !== original.filetype ||
      ncmds < 1 ||
      sizeofcmds < 8) {
    return removedBytes;
  }
  const cmdsEnd = safeRangeEnd(32, sizeofcmds);
  if (cmdsEnd === null || cmdsEnd > removedBytes.length) return removedBytes;

  let offset = 32;
  let linkedit = null;
  let symtab = null;
  let seenDysymtab = false;
  let seenDyldInfo = false;
  const seenLinkeditData = new Set();
  const otherSegments = [];
  const linkeditRanges = [];
  const linkeditZeroOffsets = [];

  for (let index = 0; index < ncmds; index += 1) {
    if (offset + 8 > cmdsEnd) return removedBytes;
    const cmd = removedBytes.readUInt32LE(offset);
    const cmdsize = removedBytes.readUInt32LE(offset + 4);
    if (cmdsize < 8 || (cmdsize % 8) !== 0 || offset + cmdsize > cmdsEnd) return removedBytes;

    if (cmd === 0x19) {
      if (cmdsize < 72) return removedBytes;
      const segname = removedBytes.subarray(offset + 8, offset + 24).toString('latin1').replace(/\0+$/u, '');
      const vmsize = readSafeUInt64LE(removedBytes, offset + 32);
      const fileoff = readSafeUInt64LE(removedBytes, offset + 40);
      const filesize = readSafeUInt64LE(removedBytes, offset + 48);
      const nsects = removedBytes.readUInt32LE(offset + 64);
      const segEnd = safeRangeEnd(fileoff, filesize);
      if (vmsize === null || segEnd === null || segEnd > removedBytes.length || 72 + nsects * 80 !== cmdsize) {
        return removedBytes;
      }
      if (segname === '__LINKEDIT') {
        if (linkedit !== null ||
            nsects !== 0 ||
            filesize > vmsize ||
            fileoff < cmdsEnd ||
            segEnd !== removedBytes.length) {
          return removedBytes;
        }
        linkedit = { cmdOffset: offset, fileoff, filesize, vmsize, end: segEnd };
      } else {
        otherSegments.push({ fileoff, end: segEnd });
        for (let sectionIndex = 0; sectionIndex < nsects; sectionIndex += 1) {
          const secOff = offset + 72 + sectionIndex * 80;
          const secSize = readSafeUInt64LE(removedBytes, secOff + 40);
          const secFileOff = removedBytes.readUInt32LE(secOff + 48);
          const reloff = removedBytes.readUInt32LE(secOff + 56);
          const nreloc = removedBytes.readUInt32LE(secOff + 60);
          const secType = removedBytes.readUInt32LE(secOff + 64) & 0xff;
          if (secSize === null || reloff !== 0 || nreloc !== 0) return removedBytes;
          if (!MACHO_ZEROFILL_SECTION_TYPES.has(secType) && secSize > 0) {
            const secEnd = safeRangeEnd(secFileOff, secSize);
            if (secEnd === null || secFileOff < fileoff || secEnd > segEnd) return removedBytes;
          }
        }
      }
    } else if (cmd === 0x02) {
      if (symtab !== null || cmdsize < 24) return removedBytes;
      const symoff = removedBytes.readUInt32LE(offset + 8);
      const nsyms = removedBytes.readUInt32LE(offset + 12);
      const stroff = removedBytes.readUInt32LE(offset + 16);
      const strsize = removedBytes.readUInt32LE(offset + 20);
      if (strsize <= 0) return removedBytes;
      const strEnd = safeRangeEnd(stroff, strsize);
      if (strEnd === null) return removedBytes;
      symtab = { stroff, strsize, strEnd };
      linkeditRanges.push([stroff, strEnd]);
      if (nsyms > 0) {
        const symEnd = safeRangeEnd(symoff, nsyms * 16);
        if (symEnd === null) return removedBytes;
        linkeditRanges.push([symoff, symEnd]);
      } else if (symoff > 0) {
        linkeditZeroOffsets.push(symoff);
      }
    } else if (cmd === 0x0b) {
      if (seenDysymtab || cmdsize < 80) return removedBytes;
      seenDysymtab = true;
      for (const [offPos, countPos, elemSize] of MACHO_DYSYMTAB_RANGES) {
        const fieldOff = removedBytes.readUInt32LE(offset + offPos);
        const count = removedBytes.readUInt32LE(offset + countPos);
        if (count > 0) {
          const end = safeRangeEnd(fieldOff, count * elemSize);
          if (end === null) return removedBytes;
          linkeditRanges.push([fieldOff, end]);
        } else if (fieldOff > 0) {
          linkeditZeroOffsets.push(fieldOff);
        }
      }
    } else if (cmd === 0x22 || cmd === 0x80000022) {
      if (seenDyldInfo || cmdsize < 48) return removedBytes;
      seenDyldInfo = true;
      for (const [offPos, sizePos] of MACHO_DYLD_INFO_RANGES) {
        const fieldOff = removedBytes.readUInt32LE(offset + offPos);
        const size = removedBytes.readUInt32LE(offset + sizePos);
        if (size > 0) {
          const end = safeRangeEnd(fieldOff, size);
          if (end === null) return removedBytes;
          linkeditRanges.push([fieldOff, end]);
        } else if (fieldOff > 0) {
          linkeditZeroOffsets.push(fieldOff);
        }
      }
    } else if (MACHO_LINKEDIT_DATA_COMMANDS.has(cmd)) {
      if (seenLinkeditData.has(cmd) || cmdsize < 16) return removedBytes;
      seenLinkeditData.add(cmd);
      const dataoff = removedBytes.readUInt32LE(offset + 8);
      const datasize = removedBytes.readUInt32LE(offset + 12);
      if (datasize > 0) {
        const end = safeRangeEnd(dataoff, datasize);
        if (end === null) return removedBytes;
        linkeditRanges.push([dataoff, end]);
      } else if (dataoff > 0) {
        linkeditZeroOffsets.push(dataoff);
      }
    } else if (MACHO_INLINE_MIN_SIZES.has(cmd)) {
      if (cmdsize < MACHO_INLINE_MIN_SIZES.get(cmd)) return removedBytes;
    } else {
      return removedBytes;
    }
    offset += cmdsize;
  }

  if (offset !== cmdsEnd || linkedit === null || symtab === null) return removedBytes;
  for (const segment of otherSegments) {
    if (segment.end > linkedit.fileoff) return removedBytes;
  }

  let maxEnd = 0;
  for (const [start, end] of linkeditRanges) {
    if (start < linkedit.fileoff || end < start || end > linkedit.end) return removedBytes;
    if (end > maxEnd) maxEnd = end;
  }
  if (maxEnd !== symtab.strEnd) return removedBytes;
  for (const cursor of linkeditZeroOffsets) {
    if (cursor < linkedit.fileoff || cursor > symtab.strEnd) return removedBytes;
  }

  const gap = linkedit.end - maxEnd;
  if (gap < 1 || gap > 15 || (linkedit.end % 16) !== 0) return removedBytes;
  for (let index = maxEnd; index < linkedit.end; index += 1) {
    if (removedBytes[index] !== 0) return removedBytes;
  }

  const trimmed = Buffer.from(removedBytes.subarray(0, maxEnd));
  trimmed.writeBigUInt64LE(BigInt(linkedit.filesize - gap), linkedit.cmdOffset + 48);
  return trimmed;
}

function canonicalThinNativeDigestFromBytes(bytes, commandRunner = runCommand) {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-native-proof-'));
  const privatePath = path.join(temporaryRoot, 'native');
  try {
    fs.writeFileSync(privatePath, bytes, { flag: 'wx', mode: 0o600 });
    commandRunner('/usr/bin/codesign', ['--remove-signature', privatePath]);
    const removedBytes = fs.readFileSync(privatePath);
    const normalizedBytes = trimRemovedSignaturePadding(bytes, removedBytes);
    if (normalizedBytes !== removedBytes) {
      fs.writeFileSync(privatePath, normalizedBytes, { mode: 0o600 });
    }
    if (!commandRunner('/usr/bin/strip', ['-S', privatePath]).ok) return null;
    return hashBuffer(fs.readFileSync(privatePath));
  } catch (error) {
    return null;
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function canonicalNativeDigestFromBytes(bytes, commandRunner = runCommand) {
  if (Buffer.isBuffer(bytes) && bytes.length >= 4) {
    const magic = bytes.readUInt32BE(0);
    if (magic === MACHO_FAT_MAGIC_BE || magic === MACHO_FAT_MAGIC_64_BE) {
      const slices = parseUniversalMachOSlices(bytes, { allowedFileTypes: MACHO_ALLOWED_FILETYPES });
      if (!slices) return null;
      const arm64Digest = canonicalThinNativeDigestFromBytes(slices.arm64.bytes, commandRunner);
      const x86_64Digest = canonicalThinNativeDigestFromBytes(slices.x86_64.bytes, commandRunner);
      if (!arm64Digest || !x86_64Digest) return null;
      return hashBuffer(Buffer.from(`universal:arm64:${arm64Digest}:x86_64:${x86_64Digest}`, 'utf8'));
    }
  }
  return canonicalThinNativeDigestFromBytes(bytes, commandRunner);
}

function compileNativeHelper(sourceBytesByName, { commandRunner = runCommand } = {}) {
  if (!isPlainObject(sourceBytesByName) ||
      !hasExactValues(Object.keys(sourceBytesByName).sort(), [...NATIVE_HELPER_SOURCE_FILES].sort()) ||
      !NATIVE_HELPER_SOURCE_FILES.every(name => Buffer.isBuffer(sourceBytesByName[name]))) {
    return null;
  }
  let temporaryRoot = null;
  try {
    temporaryRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'crate-native-helper-build-'));
    fs.chmodSync(temporaryRoot, 0o700);
    const sourcePaths = NATIVE_HELPER_SOURCE_FILES.map(name => {
      const sourcePath = path.join(temporaryRoot, name);
      fs.writeFileSync(sourcePath, sourceBytesByName[name], { flag: 'wx', mode: 0o600 });
      return sourcePath;
    });
    const outputDirectory = path.join(temporaryRoot, 'out');
    fs.mkdirSync(outputDirectory, { mode: 0o700 });
    const slicePaths = [];
    for (const target of NATIVE_HELPER_SWIFTC_TARGETS) {
      const archLabel = target.split('-')[0];
      const slicePath = path.join(outputDirectory, `${NATIVE_HELPER_IDENTIFIER}-${archLabel}`);
      const result = commandRunner('/usr/bin/swiftc', [
        '-O',
        '-whole-module-optimization',
        '-parse-as-library',
        '-target',
        target,
        ...NATIVE_HELPER_SWIFTC_ARGS.slice(3),
        ...sourcePaths,
        '-o',
        slicePath,
      ], { cwd: temporaryRoot });
      if (!result || result.ok !== true) return null;
      const sliceBytes = readStableRegularFile(slicePath);
      const validSlice = archLabel === 'arm64'
        ? hasThinArm64ExecuteHeader(sliceBytes)
        : hasThinX86_64ExecuteHeader(sliceBytes);
      if (!validSlice) return null;
      slicePaths.push(slicePath);
    }
    const outputPath = path.join(outputDirectory, NATIVE_HELPER_IDENTIFIER);
    const lipoResult = commandRunner('/usr/bin/lipo', [
      '-create',
      ...slicePaths,
      '-output',
      outputPath,
    ], { cwd: temporaryRoot });
    if (!lipoResult || lipoResult.ok !== true) return null;
    const bytes = readStableRegularFile(outputPath);
    return bytes && hasUniversalExecuteHeader(bytes) ? bytes : null;
  } catch (error) {
    return null;
  } finally {
    if (temporaryRoot) fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function realDirectoryInside(rootPath, relativePath) {
  let current = rootPath;
  for (const segment of relativePath.split('/')) {
    current = path.join(current, segment);
    const metadata = fs.lstatSync(current);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) return false;
  }
  return true;
}

// Reads each committed Swift source only when the tree lists exactly the approved
// files as regular blobs and the checkout bytes hash to those exact blob OIDs.
function readCommittedNativeHelperSources(sourceRoot, revision, commandRunner) {
  if (!/^[a-f0-9]{40}$/u.test(String(revision || ''))) return null;
  try {
    if (!realDirectoryInside(sourceRoot, NATIVE_HELPER_SOURCE_DIR)) return null;
    const listing = gitCommand(
      commandRunner,
      ['ls-tree', '--name-only', revision, '--', `${NATIVE_HELPER_SOURCE_DIR}/`],
      { cwd: sourceRoot }
    );
    if (!listing.ok) return null;
    const listedNames = String(listing.stdout || '').split('\n').filter(Boolean).map(line => (
      line.startsWith(`${NATIVE_HELPER_SOURCE_DIR}/`)
        ? line.slice(NATIVE_HELPER_SOURCE_DIR.length + 1)
        : null
    ));
    if (!hasExactValues(listedNames.sort(), [...NATIVE_HELPER_SOURCE_FILES].sort())) return null;
    const sourceBytesByName = {};
    for (const name of NATIVE_HELPER_SOURCE_FILES) {
      const entry = `${NATIVE_HELPER_SOURCE_DIR}/${name}`;
      const treeEntry = gitCommand(commandRunner, ['ls-tree', revision, '--', entry], {
        cwd: sourceRoot,
      });
      const treeMatch = treeEntry.ok && String(treeEntry.stdout || '').trim().match(
        /^100644 blob ([a-f0-9]{40})\t(.+)$/u
      );
      const bytes = readStableRegularFile(path.join(sourceRoot, ...entry.split('/')));
      const sourceObject = bytes && gitCommand(commandRunner, ['hash-object', '--stdin'], {
        cwd: sourceRoot,
        input: bytes,
      });
      if (!treeMatch || treeMatch[2] !== entry || !sourceObject || !sourceObject.ok ||
          String(sourceObject.stdout || '').trim().toLowerCase() !== treeMatch[1]) {
        return null;
      }
      sourceBytesByName[name] = bytes;
    }
    return sourceBytesByName;
  } catch (error) {
    return null;
  }
}

function invalidNativeHelperEvidence() {
  return {
    resourceValid: false,
    signature: null,
    strictRequirementValid: false,
    entitlements: null,
    entitlementsByArch: null,
    sourceBound: false,
  };
}

function collectNativeHelperEvidence(
  appPath,
  sourceRoot,
  revision,
  commandRunner = runCommand,
  options = {}
) {
  if (Object.hasOwn(options, 'nativeHelperEvidence') && options.nativeHelperEvidence !== undefined) {
    return isPlainObject(options.nativeHelperEvidence)
      ? { ...options.nativeHelperEvidence }
      : options.nativeHelperEvidence;
  }
  const evidence = invalidNativeHelperEvidence();
  const resourcesPath = path.join(appPath, 'Contents', 'Resources');
  const helperPath = path.join(resourcesPath, 'native', NATIVE_HELPER_IDENTIFIER);
  const resource = inspectNativeHelperResource(resourcesPath);
  if (resource.valid !== true) return evidence;
  evidence.resourceValid = true;
  try {
    evidence.signature = readNestedSignature(
      helperPath,
      NATIVE_HELPER_IDENTIFIER,
      options.expectedTeamId,
      commandRunner
    );
  } catch (error) {
    evidence.signature = null;
  }
  const requirement = nativeHelperDeveloperIdRequirement(options.expectedTeamId);
  evidence.strictRequirementValid = Boolean(requirement) && commandRunner('/usr/bin/codesign', [
    '--verify',
    '--strict',
    '--verbose=4',
    `-R=${requirement}`,
    helperPath,
  ]).ok === true;
  try {
    evidence.entitlementsByArch = readSignedEntitlementsByArch(helperPath, commandRunner);
    evidence.entitlements = evidence.entitlementsByArch.arm64;
  } catch (error) {
    evidence.entitlementsByArch = null;
    evidence.entitlements = null;
  }
  const sourceBytesByName = readCommittedNativeHelperSources(sourceRoot, revision, commandRunner);
  if (sourceBytesByName) {
    const compiler = options.nativeHelperCompiler || compileNativeHelper;
    let rebuiltBytes = null;
    try {
      rebuiltBytes = compiler(sourceBytesByName, { commandRunner });
    } catch (error) {
      rebuiltBytes = null;
    }
    const packagedDigest = canonicalNativeDigestFromBytes(resource.bytes, commandRunner);
    const rebuiltDigest = Buffer.isBuffer(rebuiltBytes)
      ? canonicalNativeDigestFromBytes(rebuiltBytes, commandRunner)
      : null;
    evidence.sourceBound = Boolean(packagedDigest && rebuiltDigest && packagedDigest === rebuiltDigest);
  }
  const finalResource = inspectNativeHelperResource(resourcesPath);
  if (finalResource.valid !== true || !finalResource.bytes.equals(resource.bytes)) {
    evidence.resourceValid = false;
    evidence.sourceBound = false;
  }
  return evidence;
}

function packagePayloadMatches(expectedPackage, actualFiles, options = {}) {
  const expectedEntries = [...expectedPackage.files.keys()].sort();
  const actualEntries = [...actualFiles.keys()].sort();
  if (!isDeepStrictEqual(expectedEntries, actualEntries)) return false;
  const authenticatedNativeEvidence = new Map();
  for (const entry of expectedEntries) {
    const packagedBytes = actualFiles.get(entry);
    const evidence = expectedPackage.files.get(entry);
    if (evidence.kind === 'manifest') {
      const packagedManifest = JSON.parse(packagedBytes.toString('utf8'));
      if (!isDeepStrictEqual(packagedManifest, evidence.value)) return false;
    } else if (evidence.kind === 'native-custom') {
      if (typeof options.nativeFileMatcher !== 'function' ||
          !options.nativeFileMatcher(packagedBytes, evidence)) return false;
    } else if (evidence.kind === 'native') {
      if (canonicalNativeDigestFromBytes(packagedBytes, options.commandRunner) !== evidence.digest) {
        return false;
      }
    } else if (hashBuffer(packagedBytes) !== evidence.rawDigest) {
      return false;
    }
    if ((evidence.kind === 'native-custom' || evidence.kind === 'native') &&
        options.authenticatedNativeEvidence instanceof Map) {
      const blockSize = options.nativeIntegrityBlockSizes instanceof Map
        ? options.nativeIntegrityBlockSizes.get(entry)
        : null;
      const preSignIntegrity = expectedAsarFileIntegrity(evidence.rawBytes, blockSize);
      if (!hasMachOMagic(evidence.rawBytes) ||
          evidence.rawSize !== evidence.rawBytes.length ||
          evidence.rawDigest !== preSignIntegrity?.hash) {
        return false;
      }
      authenticatedNativeEvidence.set(entry, {
        size: evidence.rawSize,
        integrity: preSignIntegrity,
      });
    }
  }
  if (options.authenticatedNativeEvidence instanceof Map) {
    for (const [entry, evidence] of authenticatedNativeEvidence) {
      options.authenticatedNativeEvidence.set(entry, evidence);
    }
  }
  return true;
}

function dependencyPackageInventoriesMatch(
  expectedPackages,
  actualPackages,
  sourceManifest,
  sourceLockfile,
  options = {}
) {
  if (!(expectedPackages instanceof Map) || !(actualPackages instanceof Map) ||
      expectedPackages.size === 0 || actualPackages.size === 0 ||
      actualPackages.size > expectedPackages.size || !isPlainObject(sourceManifest) ||
      !isPlainObject(sourceLockfile) || !isPlainObject(sourceLockfile.packages)) {
    return false;
  }
  const authenticatedNativeEvidence = new Map();
  const payloadMatches = (expectedPackage, actualPackage) => {
    if (expectedPackage.name !== actualPackage.name ||
        expectedPackage.version !== actualPackage.version) {
      return false;
    }
    const packageNativeEvidence = new Map();
    const packageIntegrityBlockSizes = new Map();
    for (const entry of expectedPackage.files.keys()) {
      const blockSize = options.nativeIntegrityBlockSizes instanceof Map
        ? options.nativeIntegrityBlockSizes.get(`${actualPackage.root}/${entry}`)
        : null;
      if (blockSize !== null && blockSize !== undefined) {
        packageIntegrityBlockSizes.set(entry, blockSize);
      }
    }
    if (!packagePayloadMatches(expectedPackage, actualPackage.files, {
      ...options,
      authenticatedNativeEvidence: packageNativeEvidence,
      nativeIntegrityBlockSizes: packageIntegrityBlockSizes,
    })) {
      return false;
    }
    for (const [entry, evidence] of packageNativeEvidence) {
      authenticatedNativeEvidence.set(`${actualPackage.root}/${entry}`, evidence);
    }
    return true;
  };
  const actualTree = {
    packages: Object.fromEntries([...actualPackages.keys()].map(root => [root, {}])),
  };
  const mappedExpected = new Map();
  const usedActual = new Set();
  const visited = new Set();
  const queue = [];
  const addRequests = (expectedParent, actualParent, metadata, includePeers) => {
    const required = dependencySection(metadata, 'dependencies');
    const optional = dependencySection(metadata, 'optionalDependencies');
    const peers = includePeers ? dependencySection(metadata, 'peerDependencies') : {};
    const peerMetadata = includePeers && metadata.peerDependenciesMeta !== undefined
      ? metadata.peerDependenciesMeta
      : {};
    if (required === null || optional === null || peers === null || !isPlainObject(peerMetadata)) {
      return false;
    }
    for (const name of Object.keys(required).sort()) {
      queue.push({ actualParent, expectedParent, name, optional: false });
    }
    for (const name of Object.keys(optional).sort()) {
      queue.push({ actualParent, expectedParent, name, optional: true });
    }
    for (const name of Object.keys(peers).sort()) {
      const optionalPeer = isPlainObject(peerMetadata[name]) &&
        peerMetadata[name].optional === true;
      queue.push({ actualParent, expectedParent, name, optional: optionalPeer });
    }
    return true;
  };
  if (!addRequests('', '', sourceManifest, false)) return false;

  // Electron Builder hoists identical production packages and emits one copy for
  // multiple lock paths. Follow the actual Node resolution graph and require
  // every parent edge to resolve to the authenticated version and bytes from the
  // lockfile. This permits safe hoisting without allowing topology swaps.
  while (queue.length > 0) {
    const request = queue.shift();
    const expectedRoot = resolveDependencyLockPath(
      sourceLockfile,
      request.expectedParent,
      request.name
    );
    if (!expectedRoot || !expectedPackages.has(expectedRoot)) {
      if (request.optional) continue;
      return false;
    }
    const actualRoot = resolveDependencyLockPath(
      actualTree,
      request.actualParent,
      request.name
    );
    const expectedPackage = expectedPackages.get(expectedRoot);
    const actualPackage = actualRoot && actualPackages.get(actualRoot);
    if (!actualPackage || !payloadMatches(expectedPackage, actualPackage)) return false;
    if (mappedExpected.has(expectedRoot) && mappedExpected.get(expectedRoot) !== actualRoot) {
      return false;
    }
    mappedExpected.set(expectedRoot, actualRoot);
    usedActual.add(actualRoot);
    const pair = `${expectedRoot}\0${actualRoot}`;
    if (visited.has(pair)) continue;
    visited.add(pair);
    const metadata = sourceLockfile.packages[expectedRoot];
    if (!isPlainObject(metadata) ||
        !addRequests(expectedRoot, actualRoot, metadata, true)) {
      return false;
    }
  }
  const valid = mappedExpected.size === expectedPackages.size &&
    usedActual.size === actualPackages.size;
  if (valid && options.authenticatedNativeEvidence instanceof Map) {
    for (const [entry, evidence] of authenticatedNativeEvidence) {
      options.authenticatedNativeEvidence.set(entry, evidence);
    }
  }
  return valid;
}

function dependencyInventoryMatchesLock(asar, asarPath, sourceRoot, sourceManifest, options = {}) {
  const expected = collectExpectedProductionPackages(sourceRoot, sourceManifest, options);
  const packaged = collectPackagedDependencyFiles(asar, asarPath);
  if (!expected.valid || !packaged.valid) return false;

  const actualPackages = new Map();
  const roots = [];
  for (const [entry, bytes] of packaged.files) {
    if (!isDependencyManifestEntry(entry)) continue;
    const root = dependencyLockPathFromManifestEntry(entry);
    const pathName = dependencyNameFromLockPath(root);
    const manifest = JSON.parse(bytes.toString('utf8'));
    if (!root || !pathName || manifest.name !== pathName || typeof manifest.version !== 'string') {
      return false;
    }
    if (actualPackages.has(root)) return false;
    const actualPackage = { files: new Map(), name: manifest.name, root, version: manifest.version };
    actualPackages.set(root, actualPackage);
    roots.push(actualPackage);
  }
  roots.sort((left, right) => right.root.length - left.root.length);
  for (const [entry, bytes] of packaged.files) {
    const owner = roots.find(candidate => entry === candidate.root || entry.startsWith(`${candidate.root}/`));
    if (!owner || entry === owner.root) return false;
    owner.files.set(entry.slice(owner.root.length + 1), bytes);
  }

  const authenticatedNativeEvidence = new Map();
  const payloadMatches = dependencyPackageInventoriesMatch(
    expected.packages,
    actualPackages,
    sourceManifest,
    options.sourceLockfile,
    {
      ...options,
      authenticatedNativeEvidence,
      nativeIntegrityBlockSizes: packaged.integrityBlockSizes,
    }
  );
  const valid = payloadMatches && expected.recheck();
  if (valid && options.authenticatedNativeEvidence instanceof Map) {
    for (const [entry, evidence] of authenticatedNativeEvidence) {
      options.authenticatedNativeEvidence.set(entry, evidence);
    }
  }
  return valid;
}

function collectSourceBinding(appPath, commandRunner, options = {}) {
  let sourceRoot;
  try {
    sourceRoot = fs.realpathSync(options.sourceRoot || path.resolve(__dirname, '..'));
  } catch (error) {
    return {
      matches: false,
      manifestMatches: false,
      dependencyLockMatches: false,
      releaseSourceClean: false,
      revision: '',
      entryCount: SOURCE_BOUND_ENTRY_COUNT,
    };
  }
  const topLevelResult = gitCommand(commandRunner, ['rev-parse', '--show-toplevel'], {
    cwd: sourceRoot,
  });
  let sourceTopLevel = '';
  try {
    sourceTopLevel = topLevelResult.ok
      ? fs.realpathSync(String(topLevelResult.stdout || '').trim())
      : '';
  } catch (error) {
    sourceTopLevel = '';
  }
  const sourceRootIsGitTopLevel = sourceTopLevel === sourceRoot;
  const revisionResult = gitCommand(
    commandRunner,
    ['rev-parse', '--verify', 'HEAD^{commit}'],
    { cwd: sourceRoot }
  );
  const revision = revisionResult.ok ? revisionResult.stdout.trim().toLowerCase() : '';
  if (!/^[a-f0-9]{40}$/u.test(revision) || !sourceRootIsGitTopLevel ||
      !gitObjectOverridesAbsent(sourceRoot, commandRunner)) {
    return {
      matches: false,
      manifestMatches: false,
      dependencyLockMatches: false,
      releaseSourceClean: false,
      revision: '',
      entryCount: SOURCE_BOUND_ENTRY_COUNT,
    };
  }
  let asar = options.asar;
  if (!asar) {
    try {
      asar = require('@electron/asar');
    } catch (error) {
      throw createVerificationError('Unable to verify packaged source binding.');
    }
  }

  const asarPath = resolveAsarPath(appPath);
  let matches = true;
  let manifestMatches = false;
  let dependencyLockMatches = false;
  const authenticatedNativeEvidence = new Map();
  try {
    for (const entry of SOURCE_BOUND_ENTRIES) {
      const treeEntry = gitCommand(commandRunner, ['ls-tree', revision, '--', entry], {
        cwd: sourceRoot,
      });
      const packagedBytes = asar.extractFile(asarPath, entry);
      const packagedObject = gitCommand(commandRunner, ['hash-object', '--stdin'], {
        cwd: sourceRoot,
        input: packagedBytes,
      });
      const treeMatch = treeEntry.ok && String(treeEntry.stdout || '').trim().match(
        /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/u
      );
      if (!treeMatch || treeMatch[3] !== entry || !packagedObject.ok ||
          String(packagedObject.stdout || '').trim().toLowerCase() !== treeMatch[2]) {
        matches = false;
      }
    }
    for (const entry of EXTERNAL_SOURCE_BOUND_ENTRIES) {
      const treeEntry = gitCommand(commandRunner, ['ls-tree', revision, '--', entry.source], {
        cwd: sourceRoot,
      });
      const packagedBytes = readStableRegularFile(path.join(
        appPath,
        ...entry.artifact.split('/')
      ));
      const packagedObject = packagedBytes && gitCommand(commandRunner, ['hash-object', '--stdin'], {
        cwd: sourceRoot,
        input: packagedBytes,
      });
      const treeMatch = treeEntry.ok && String(treeEntry.stdout || '').trim().match(
        /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/u
      );
      if (!treeMatch || treeMatch[3] !== entry.source || !packagedObject ||
          !packagedObject.ok ||
          String(packagedObject.stdout || '').trim().toLowerCase() !== treeMatch[2]) {
        matches = false;
      }
    }

    const manifestResult = gitCommand(commandRunner, ['show', `${revision}:package.json`], {
      cwd: sourceRoot,
    });
    const lockfileResult = gitCommand(commandRunner, ['show', `${revision}:package-lock.json`], {
      cwd: sourceRoot,
    });
    if (!manifestResult.ok || !lockfileResult.ok) throw new Error('Source metadata is unavailable.');
    const sourceManifest = JSON.parse(String(manifestResult.stdout || ''));
    const sourceLockfile = JSON.parse(String(lockfileResult.stdout || ''));
    const packagedManifest = JSON.parse(asar.extractFile(asarPath, 'package.json').toString('utf8'));
    manifestMatches = rootLockMatchesSourceManifest(sourceManifest, sourceLockfile) &&
      packagedManifestMatchesSource(sourceManifest, packagedManifest);
    dependencyLockMatches = dependencyInventoryMatchesLock(
      asar,
      asarPath,
      sourceRoot,
      sourceManifest,
      {
        arch: options.arch,
        commandRunner: options.nativeCommandRunner || commandRunner,
        nativeFileMatcher: options.nativeFileMatcher,
        npmCacheRoot: options.npmCacheRoot,
        platform: options.platform,
        archiveVerifier: options.archiveVerifier,
        afterDependencyAuthentication: options.afterDependencyAuthentication,
        onDependencyEvidenceSealed: options.onDependencyEvidenceSealed,
        authenticatedNativeEvidence,
        sourceLockfile,
      }
    );
  } catch (error) {
    matches = false;
    manifestMatches = false;
    dependencyLockMatches = false;
  }

  const releaseSourceClean = sourceRootIsGitTopLevel &&
    sourceCheckoutMatchesRevision(sourceRoot, revision, commandRunner);
  if (!releaseSourceClean) {
    matches = false;
    manifestMatches = false;
    dependencyLockMatches = false;
  }
  if (matches && manifestMatches && dependencyLockMatches && releaseSourceClean &&
      options.authenticatedNativeEvidence instanceof Map) {
    for (const [entry, evidence] of authenticatedNativeEvidence) {
      options.authenticatedNativeEvidence.set(entry, evidence);
    }
  }
  return {
    matches,
    manifestMatches,
    dependencyLockMatches,
    releaseSourceClean,
    revision,
    entryCount: SOURCE_BOUND_ENTRY_COUNT,
  };
}

function expectedTeamIdentifier() {
  const identity = packageJson.build && packageJson.build.mac && packageJson.build.mac.identity;
  const match = typeof identity === 'string' ? identity.match(/\(([A-Z0-9]{10})\)\s*$/u) : null;
  if (packageJson.build.appId !== PUBLIC_APP_ID || !match || match[1] !== PUBLIC_TEAM_ID) {
    throw createVerificationError('Canonical public signing identity is not configured.', 2);
  }
  return PUBLIC_TEAM_ID;
}

async function collectReleaseEvidenceFromSnapshot(appPath, options = {}) {
  if (process.platform !== 'darwin') {
    throw createVerificationError('The signed macOS app verifier must run on macOS.', 2);
  }

  const resolvedAppPath = path.resolve(appPath);
  let appStats;
  try {
    appStats = fs.lstatSync(resolvedAppPath);
  } catch (error) {
    throw createVerificationError('The app bundle input is missing or unreadable.', 2);
  }
  if (appStats.isSymbolicLink() || !appStats.isDirectory() || !resolvedAppPath.endsWith('.app')) {
    throw createVerificationError('The app bundle input is invalid.', 2);
  }
  const initialAppIdentity = directoryIdentity(resolvedAppPath);
  if (!initialAppIdentity) {
    throw createVerificationError('The app bundle input is invalid.', 2);
  }

  const commandRunner = options.commandRunner || runCommand;
  const requireNotarization = options.requireNotarization !== false;
  const expectedExecutableName = options.expectedExecutableName || packageJson.productName;
  const expectedAppId = options.expectedAppId || PUBLIC_APP_ID;
  const expectedTeamId = expectedTeamIdentifier();
  if (!isSafeExecutableName(expectedExecutableName)) {
    throw createVerificationError('The approved executable name is invalid.', 2);
  }
  const requestedSourceRoot = path.resolve(options.sourceRoot || path.resolve(__dirname, '..'));
  let sourceRoot = requestedSourceRoot;
  let sourceRootStats;
  try {
    sourceRootStats = fs.lstatSync(requestedSourceRoot);
    sourceRoot = fs.realpathSync(requestedSourceRoot);
  } catch (error) {
    throw createVerificationError('The release proof source root is missing or unreadable.', 2);
  }
  let verifierSourceRoot = '';
  try {
    verifierSourceRoot = fs.realpathSync(path.resolve(__dirname, '..'));
  } catch (error) {
    throw createVerificationError('The verifier source root is unavailable.', 2);
  }
  if (sourceRootStats.isSymbolicLink() || !sourceRootStats.isDirectory() ||
      (requireNotarization && sourceRoot === verifierSourceRoot)) {
    throw createVerificationError('The release proof source root is invalid.', 2);
  }
  const verifyVerifierSource = options.verifyVerifierSource || verifierSourceMatchesExpectedRevision;
  if (requireNotarization && !verifyVerifierSource(options.expectedRevision, commandRunner)) {
    throw createVerificationError(
      'The signed-app verifier is not running from the clean approved release commit.',
      2
    );
  }
  const infoPlistPath = path.join(resolvedAppPath, 'Contents', 'Info.plist');
  const infoPlist = parseJsonPlist(infoPlistPath, commandRunner);
  if (!isSafeExecutableName(infoPlist.CFBundleExecutable)) {
    throw createVerificationError('Bundle executable metadata is missing or invalid.');
  }
  const executablePath = path.join(resolvedAppPath, 'Contents', 'MacOS', infoPlist.CFBundleExecutable);
  let executableStats;
  try {
    executableStats = fs.lstatSync(executablePath);
  } catch (error) {
    throw createVerificationError('The signed app executable is missing.');
  }
  if (executableStats.isSymbolicLink() || !executableStats.isFile() ||
      (executableStats.mode & 0o111) === 0) {
    throw createVerificationError('The signed app executable is invalid.');
  }

  const signatureVerification = commandRunner('/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    '--verbose=4',
    resolvedAppPath,
  ]);
  const initialSignatureByArch = readSignatureDetailsByArch(
    resolvedAppPath,
    commandRunner,
    'Unable to read code-signature metadata.'
  );
  const signature = {
    valid: signatureVerification.ok && verifyAppleDeveloperIdSignature(
      resolvedAppPath,
      expectedAppId,
      expectedTeamId,
      commandRunner
    ),
    ...initialSignatureByArch.arm64,
    architectures: initialSignatureByArch,
  };

  const inspectArchitectures = options.inspectArchitectures || inspectAppArchitectures;
  const architecture = inspectArchitectures(resolvedAppPath, executablePath, commandRunner);

  const allNestedBundles = findNestedCodeBundles(resolvedAppPath);
  const bundleLayout = inspectBundleLayout(
    resolvedAppPath,
    infoPlist.CFBundleExecutable,
    { requireNotarization }
  );
  const helperBundles = allNestedBundles.filter(bundle => bundle.name.endsWith('.app'));
  const helpers = helperBundles.map(helper => {
    const helperInfo = parseJsonPlist(path.join(helper.path, 'Contents', 'Info.plist'), commandRunner);
    const entitlementsByArch = readSignedEntitlementsByArch(helper.path, commandRunner);
    return {
      name: helper.name,
      infoPlist: helperInfo,
      signature: readNestedSignature(
        helper.path,
        expectedHelperIdentifier(helper.name, expectedAppId),
        expectedTeamId,
        commandRunner
      ),
      entitlements: entitlementsByArch.arm64,
      entitlementsByArch,
      usageDescription: helperInfo.NSAppleEventsUsageDescription,
      privacyUsageKeys: privacyUsageKeys(helperInfo),
    };
  });
  const nestedBundles = allNestedBundles
    .filter(bundle => !bundle.name.endsWith('.app'))
    .map(bundle => {
      const entitlementsByArch = readSignedEntitlementsByArch(bundle.path, commandRunner);
      return {
        name: bundle.name,
        signature: readNestedSignature(
          bundle.path,
          EXPECTED_NESTED_BUNDLE_IDENTIFIERS[bundle.name],
          expectedTeamId,
          commandRunner
        ),
        entitlements: entitlementsByArch.arm64,
        entitlementsByArch,
      };
    });

  let packagedContents = null;
  try {
    const verifyContents = options.verifyPackagedContents || verifyPackagedAppContents;
    packagedContents = verifyContents(resolvedAppPath);
  } catch (error) {
    packagedContents = null;
  }

  const fuseReader = options.getFuseWire || (async executablePath => {
    const { getCurrentFuseWire } = require('@electron/fuses');
    return getCurrentFuseWire(executablePath);
  });
  let fuseWire;
  try {
    fuseWire = await fuseReader(executablePath);
  } catch (error) {
    throw createVerificationError('Unable to read the Electron fuse policy.');
  }
  const inspectedFuses = inspectFuseWire(fuseWire);
  const universalFuseReader = options.getUniversalFuseWires || readUniversalFuseWiresFromFramework;
  const fuseSlices = universalFuseReader(resolvedAppPath);
  let asar = options.asar;
  if (!asar) {
    try {
      asar = require('@electron/asar');
    } catch (error) {
      throw createVerificationError('Unable to verify packaged source binding.');
    }
  }
  const asarPath = resolveAsarPath(resolvedAppPath);
  let asarIntegrityHash;
  try {
    const rawHeader = asar.getRawHeader(asarPath);
    if (!rawHeader || typeof rawHeader.headerString !== 'string') {
      throw new Error('Invalid ASAR header.');
    }
    asarIntegrityHash = hashBuffer(Buffer.from(rawHeader.headerString, 'utf8'));
  } catch (error) {
    throw createVerificationError('Unable to verify the packaged ASAR integrity header.');
  }
  const authenticatedNativeEvidence = new Map();
  const sourceBinding = collectSourceBinding(resolvedAppPath, commandRunner, {
    asar,
    arch: options.arch,
    nativeFileMatcher: options.nativeFileMatcher,
    nativeCommandRunner: options.nativeCommandRunner,
    npmCacheRoot: options.npmCacheRoot,
    platform: options.platform,
    archiveVerifier: options.archiveVerifier,
    afterDependencyAuthentication: options.afterDependencyAuthentication,
    onDependencyEvidenceSealed: options.onDependencyEvidenceSealed,
    authenticatedNativeEvidence,
    sourceRoot,
  });
  let nativeHelper = collectNativeHelperEvidence(
    resolvedAppPath,
    sourceRoot,
    sourceBinding.revision,
    commandRunner,
    {
      expectedTeamId,
      nativeHelperCompiler: options.nativeHelperCompiler,
      nativeHelperEvidence: options.nativeHelperEvidence,
    }
  );
  const asarFileIntegrity = verifyAsarFileIntegrity(asar, asarPath, {
    authenticatedNativeEvidence,
  });
  const verifyElectronRuntime = options.verifyElectronRuntime || collectElectronRuntimeEvidence;
  let electronRuntime = verifyElectronRuntime(
    resolvedAppPath,
    sourceRoot,
    {
      arm64: options.electronArchive,
      x64: options.electronX64Archive,
    },
    infoPlist.CFBundleExecutable,
    commandRunner,
    {
      archiveVerifier: options.archiveVerifier,
      afterElectronDependencyAuthentication: options.afterElectronDependencyAuthentication,
      electronX64Archive: options.electronX64Archive,
      expectedAsarIntegrity: infoPlist.ElectronAsarIntegrity,
      extractElectronArchive: options.extractElectronArchive,
      npmCacheRoot: options.npmCacheRoot,
      runtimeFileMatcher: options.runtimeFileMatcher,
      sourceRevision: sourceBinding.revision,
    }
  );
  if (!sourceCheckoutMatchesRevision(sourceRoot, sourceBinding.revision, commandRunner)) {
    sourceBinding.matches = false;
    sourceBinding.manifestMatches = false;
    sourceBinding.dependencyLockMatches = false;
    sourceBinding.releaseSourceClean = false;
    electronRuntime = {
      ...electronRuntime,
      valid: false,
      payloadMatches: false,
    };
    if (isPlainObject(nativeHelper)) nativeHelper = { ...nativeHelper, sourceBound: false };
  }

  const notarization = {
    required: requireNotarization,
    gatekeeperAccepted: null,
    stapleValid: null,
  };
  if (requireNotarization) {
    notarization.gatekeeperAccepted = commandRunner('/usr/sbin/spctl', [
      '--assess',
      '--type',
      'execute',
      '--verbose=4',
      resolvedAppPath,
    ]).ok;
    notarization.stapleValid = commandRunner('/usr/bin/xcrun', [
      'stapler',
      'validate',
      resolvedAppPath,
    ]).ok;
  }

  const mainEntitlementsByArch = readSignedEntitlementsByArch(resolvedAppPath, commandRunner);
  const mainEntitlements = mainEntitlementsByArch.arm64;
  if (typeof options.beforeFinalArtifactRecheck === 'function') {
    await options.beforeFinalArtifactRecheck();
  }
  const artifactIdentityMatchedBeforeFinalChecks = directoryIdentityMatches(
    resolvedAppPath,
    initialAppIdentity
  );
  if (typeof options.beforeFinalArtifactIdentityConfirmation === 'function') {
    await options.beforeFinalArtifactIdentityConfirmation();
  }
  const finalSignatureVerification = commandRunner('/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    '--verbose=4',
    resolvedAppPath,
  ]);
  let finalSignatureByArch = null;
  try {
    finalSignatureByArch = readSignatureDetailsByArch(resolvedAppPath, commandRunner);
  } catch (error) {
    finalSignatureByArch = null;
  }
  const finalTrustAccepted = verifyAppleDeveloperIdSignature(
    resolvedAppPath,
    expectedAppId,
    expectedTeamId,
    commandRunner
  );
  if (requireNotarization) {
    notarization.gatekeeperAccepted = notarization.gatekeeperAccepted === true &&
      commandRunner('/usr/sbin/spctl', [
        '--assess',
        '--type',
        'execute',
        '--verbose=4',
        resolvedAppPath,
      ]).ok;
    notarization.stapleValid = notarization.stapleValid === true &&
      commandRunner('/usr/bin/xcrun', [
        'stapler',
        'validate',
        resolvedAppPath,
      ]).ok;
  }
  const artifactStable = artifactIdentityMatchedBeforeFinalChecks &&
    finalSignatureVerification.ok &&
    finalTrustAccepted &&
    finalSignatureByArch !== null &&
    isDeepStrictEqual(finalSignatureByArch, initialSignatureByArch) &&
    directoryIdentityMatches(resolvedAppPath, initialAppIdentity);

  return {
    artifactPath: resolvedAppPath,
    artifactStable,
    signature,
    architecture,
    infoPlist,
    asarIntegrityHash,
    asarFileIntegrity,
    fuseVersion: inspectedFuses.version,
    fuseIndices: inspectedFuses.indices,
    fuses: inspectedFuses.states,
    fuseSlices,
    mainEntitlements,
    mainEntitlementsByArch,
    helpers,
    nestedBundles,
    bundleLayout,
    packagedContents,
    sourceBinding,
    nativeHelper,
    electronRuntime,
    notarization,
  };
}

async function collectReleaseEvidence(appPath, options = {}) {
  const createSnapshot = options.createAppSnapshot || createPrivateAppSnapshot;
  let snapshot;
  try {
    snapshot = createSnapshot(appPath, {
      copyRunner: options.snapshotCommandRunner,
      temporaryParent: options.snapshotTemporaryParent,
    });
  } catch (error) {
    if (error && error.isVerificationError === true) throw error;
    throw createVerificationError('Unable to create a stable app verification snapshot.', 2);
  }
  if (!snapshot || !snapshot.appPath || typeof snapshot.isStable !== 'function' ||
      typeof snapshot.cleanup !== 'function') {
    throw createVerificationError('Unable to create a stable app verification snapshot.', 2);
  }

  let evidence = null;
  let verificationError = null;
  try {
    evidence = await collectReleaseEvidenceFromSnapshot(snapshot.appPath, options);
    evidence.artifactPath = path.resolve(appPath);
    evidence.artifactStable = evidence.artifactStable === true && snapshot.isStable();
  } catch (error) {
    verificationError = error;
  }
  const cleanupComplete = snapshot.cleanup();
  if (!cleanupComplete) {
    throw createVerificationError('Unable to remove the app verification snapshot.', 2);
  }
  if (verificationError) throw verificationError;
  return evidence;
}

function parseCliArguments(argv) {
  const parsed = {
    appPath: null,
    electronArchive: null,
    electronX64Archive: null,
    expectedAppId: null,
    expectedExecutableName: null,
    expectedRevision: null,
    json: false,
    requireNotarization: true,
    sourceRoot: null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--allow-unnotarized') {
      parsed.requireNotarization = false;
      continue;
    }
    if (argument === '--json') {
      parsed.json = true;
      continue;
    }
    if (argument === '--expected-app-id') {
      const appId = argv[index + 1];
      if (!appId || !/^[A-Za-z0-9.-]+$/u.test(appId)) {
        throw createVerificationError('Expected app identifier is missing or invalid.', 2);
      }
      parsed.expectedAppId = appId;
      index += 1;
      continue;
    }
    if (argument === '--expected-executable-name') {
      const executableName = argv[index + 1];
      if (!isSafeExecutableName(executableName)) {
        throw createVerificationError('Expected executable name is missing or invalid.', 2);
      }
      parsed.expectedExecutableName = executableName;
      index += 1;
      continue;
    }
    if (argument === '--electron-archive') {
      const electronArchive = argv[index + 1];
      if (!electronArchive || !path.isAbsolute(electronArchive)) {
        throw createVerificationError('Electron proof archive must be an absolute path.', 2);
      }
      parsed.electronArchive = path.resolve(electronArchive);
      index += 1;
      continue;
    }
    if (argument === '--electron-x64-archive') {
      const electronX64Archive = argv[index + 1];
      if (!electronX64Archive || !path.isAbsolute(electronX64Archive)) {
        throw createVerificationError('Electron x64 proof archive must be an absolute path.', 2);
      }
      parsed.electronX64Archive = path.resolve(electronX64Archive);
      index += 1;
      continue;
    }
    if (argument === '--expected-revision') {
      const revision = String(argv[index + 1] || '').toLowerCase();
      if (!/^[a-f0-9]{40}$/u.test(revision)) {
        throw createVerificationError('Expected release revision is missing or invalid.', 2);
      }
      parsed.expectedRevision = revision;
      index += 1;
      continue;
    }
    if (argument === '--source-root') {
      const sourceRoot = argv[index + 1];
      if (!sourceRoot || !path.isAbsolute(sourceRoot)) {
        throw createVerificationError('Release proof source root must be an absolute path.', 2);
      }
      parsed.sourceRoot = path.resolve(sourceRoot);
      index += 1;
      continue;
    }
    if (argument.startsWith('--')) throw createVerificationError('Unknown verifier option.', 2);
    if (parsed.appPath) throw createVerificationError('Only one app bundle may be verified at a time.', 2);
    parsed.appPath = argument;
  }

  if (!parsed.appPath) throw createVerificationError('An app bundle path is required.', 2);
  if (parsed.expectedAppId && parsed.requireNotarization) {
    throw createVerificationError(
      'Expected app identifier overrides are restricted to contained QA.',
      2
    );
  }
  if (parsed.expectedAppId && !parsed.expectedExecutableName) {
    throw createVerificationError(
      'Contained QA app identifier overrides require an explicit executable name.',
      2
    );
  }
  if (!parsed.expectedAppId && parsed.expectedExecutableName) {
    throw createVerificationError(
      'Executable name overrides are restricted to contained QA.',
      2
    );
  }
  if (!parsed.electronArchive || !parsed.electronX64Archive) {
    throw createVerificationError('Authenticated arm64 and x64 Electron proof archives are required.', 2);
  }
  if (parsed.requireNotarization && !parsed.expectedRevision) {
    throw createVerificationError('Public release verification requires an approved commit revision.', 2);
  }
  if (!parsed.sourceRoot) {
    throw createVerificationError('A release proof source root is required.', 2);
  }
  if (parsed.requireNotarization && parsed.sourceRoot === path.resolve(__dirname, '..')) {
    throw createVerificationError('Public release proof must use a separate source reconstruction.', 2);
  }
  return parsed;
}

function safeCliErrorMessage(error) {
  return error && error.isVerificationError === true
    ? error.message
    : 'Crate signed-app policy failed.';
}

async function runCli(argv = process.argv.slice(2), dependencies = {}) {
  const writeOutput = dependencies.writeOutput || (message => console.log(message));
  const writeError = dependencies.writeError || (message => console.error(message));
  let exitCode = 0;
  let result = null;
  try {
    const cli = (dependencies.parseArguments || parseCliArguments)(argv);
    const expectedAppId = cli.expectedAppId || PUBLIC_APP_ID;
    const expectedExecutableName = cli.expectedExecutableName || packageJson.productName;
    const evidence = await (dependencies.collectEvidence || collectReleaseEvidence)(cli.appPath, {
      asar: dependencies.asar,
      electronArchive: cli.electronArchive,
      electronX64Archive: cli.electronX64Archive,
      expectedAppId,
      expectedExecutableName,
      expectedRevision: cli.expectedRevision,
      getFuseWire: dependencies.getFuseWire,
      getUniversalFuseWires: dependencies.getUniversalFuseWires,
      requireNotarization: cli.requireNotarization,
      sourceRoot: cli.sourceRoot || undefined,
    });
    result = (dependencies.evaluateEvidence || evaluateReleaseEvidence)(evidence, {
      expectedAppId,
      expectedExecutableName,
      expectedTeamId: (dependencies.teamIdentifier || expectedTeamIdentifier)(),
      expectedVersion: packageJson.version,
      expectedRevision: cli.expectedRevision,
    });

    if (cli.json) {
      writeOutput(JSON.stringify(result.proof, null, 2));
    } else if (result.ok) {
      const mode = cli.requireNotarization ? 'release-ready' : 'contained QA';
      writeOutput(`Crate signed-app policy passed (${mode}; ${result.proof.counts.helperApps} helpers).`);
    }

    if (!result.ok) {
      if (!cli.json) {
        writeError(['Crate signed-app policy failed.', ...result.failures.map(item => `- ${item}`)].join('\n'));
      }
      exitCode = 1;
    }
  } catch (error) {
    writeError(safeCliErrorMessage(error));
    exitCode = Number.isInteger(error && error.exitCode) ? error.exitCode : 1;
  }
  if (typeof dependencies.setExitCode === 'function') dependencies.setExitCode(exitCode);
  else if (exitCode !== 0) process.exitCode = exitCode;
  return { exitCode, result };
}

if (require.main === module) {
  console.error('Crate signed-app policy failed.');
  process.exitCode = 2;
}

module.exports = {
  EXPECTED_ARCHITECTURE,
  EXPECTED_ARCHITECTURES,
  EXPECTED_MINIMUM_SYSTEM_VERSION,
  EXTERNAL_SOURCE_BOUND_ENTRIES,
  EXPECTED_FUSES,
  EXPECTED_FUSE_INDICES,
  EXPECTED_FUSE_VERSION,
  EXPECTED_HELPER_ENTITLEMENTS,
  EXPECTED_HELPER_INFO_KEYS,
  EXPECTED_MAIN_INFO_KEYS,
  EXPECTED_MAIN_ENTITLEMENTS,
  EXPECTED_NATIVE_HELPER_REQUIREMENT,
  EXPECTED_NESTED_BUNDLE_NAMES,
  EXPECTED_PRIVACY_USAGE_KEYS,
  NATIVE_HELPER_IDENTIFIER,
  NATIVE_HELPER_SOURCE_DIR,
  NATIVE_HELPER_SOURCE_FILES,
  NATIVE_HELPER_SWIFTC_ARGS,
  NATIVE_HELPER_SWIFTC_TARGETS,
  PUBLIC_APP_ID,
  PUBLIC_TEAM_ID,
  SAFE_GIT_ARGUMENT_PREFIX,
  SOURCE_BOUND_ENTRIES,
  authenticateVerifierToolchain,
  canonicalNativeDigestFromBytes,
  collectNativeHelperEvidence,
  collectPackagedDependencyFiles,
  compileNativeHelper,
  collectElectronRuntimeEvidence,
  collectReachableProductionLockPaths,
  collectReachableVerifierToolLockPaths,
  collectSourceBinding,
  collectReleaseEvidence,
  createPrivateAppSnapshot,
  dependencyPackageInventoriesMatch,
  evaluateReleaseEvidence,
  expectedTeamIdentifier,
  installedPackageMatchesLockArchive,
  packagePayloadMatches,
  packagedManifestMatchesSource,
  rootLockMatchesSourceManifest,
  electronRuntimePayloadMatches,
  inspectFuseWire,
  inspectAppArchitectures,
  inspectBundleLayout,
  npmCacheContentPath,
  normalizeFuseWire,
  parseCliArguments,
  parseCodeSignatureMetadata,
  readFuseWireFromSlice,
  readUniversalFuseWiresFromFramework,
  runCli,
  safeCliErrorMessage,
  trimRemovedSignaturePadding,
  nativeHelperDeveloperIdRequirement,
  verifyAsarFileIntegrity,
  verifierSourceMatchesExpectedRevision,
};
