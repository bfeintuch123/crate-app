'use strict';

const assert = require('./bounded-assert');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const packageJson = require('../package.json');
const packageLock = require('../package-lock.json');
const afterPack = require('../scripts/patch-helper-info-plists');
const {
  NATIVE_HELPER_FILE_MODE,
  REQUIRED_ASAR_ENTRIES,
  RUNTIME_PARSER_FILES,
  hasThinArm64ExecuteHeader,
  hasThinX86_64ExecuteHeader,
  hasUniversalExecuteHeader,
  inspectAsarEntries,
  inspectNativeHelperResource,
  inspectUnpackedEntries,
  normalizeEntry,
  verifyPackagedAppContents
} = require('../scripts/verify-app-contents');

// Synthetic Mach-O header bytes only; nothing here is executed.
function syntheticMachO({
  magic = 0xfeedfacf,
  cpuType = 0x0100000c,
  cpuSubtype = 0,
  fileType = 2,
  length = 64
} = {}) {
  const header = Buffer.alloc(16);
  header.writeUInt32LE(magic >>> 0, 0);
  header.writeUInt32LE(cpuType >>> 0, 4);
  header.writeUInt32LE(cpuSubtype >>> 0, 8);
  header.writeUInt32LE(fileType >>> 0, 12);
  const bytes = Buffer.alloc(length, 0x5a);
  header.copy(bytes, 0, 0, Math.min(16, length));
  return bytes;
}

function syntheticUniversalMachO({
  arm64Slice = syntheticMachO({ cpuType: 0x0100000c, cpuSubtype: 0, fileType: 2, length: 64 }),
  x86_64Slice = syntheticMachO({ cpuType: 0x01000007, cpuSubtype: 3, fileType: 2, length: 64 }),
  arm64FatCpuType = 0x0100000c,
  arm64FatCpuSubtype = 0,
  x86_64FatCpuType = 0x01000007,
  x86_64FatCpuSubtype = 3,
  align = 4,
  overlap = false,
  offset0Override = null,
  headerGapByte = 0,
  interSliceGapByte = 0,
  trailingBytes = Buffer.alloc(0),
} = {}) {
  const alignBytes = 1 << align;
  const headerSize = 8 + 2 * 20;
  const offset0 = offset0Override ?? Math.ceil(headerSize / alignBytes) * alignBytes;
  const offset1 = overlap
    ? offset0
    : Math.ceil((offset0 + arm64Slice.length) / alignBytes) * alignBytes;
  const bodySize = Math.max(offset0 + arm64Slice.length, offset1 + x86_64Slice.length);
  const out = Buffer.alloc(bodySize + trailingBytes.length);
  out.writeUInt32BE(0xcafebabe, 0);
  out.writeUInt32BE(2, 4);
  // Entry 0 (arm64)
  out.writeUInt32BE(arm64FatCpuType >>> 0, 8);
  out.writeUInt32BE(arm64FatCpuSubtype >>> 0, 12);
  out.writeUInt32BE(offset0 >>> 0, 16);
  out.writeUInt32BE(arm64Slice.length >>> 0, 20);
  out.writeUInt32BE(align >>> 0, 24);
  // Entry 1 (x86_64)
  out.writeUInt32BE(x86_64FatCpuType >>> 0, 28);
  out.writeUInt32BE(x86_64FatCpuSubtype >>> 0, 32);
  out.writeUInt32BE(offset1 >>> 0, 36);
  out.writeUInt32BE(x86_64Slice.length >>> 0, 40);
  out.writeUInt32BE(align >>> 0, 44);
  if (headerGapByte !== 0) {
    assert.ok(offset0 > headerSize, 'headerGapByte requires a non-empty header alignment gap');
    out[headerSize] = headerGapByte;
  }
  arm64Slice.copy(out, offset0);
  if (interSliceGapByte !== 0) {
    assert.ok(offset1 > offset0 + arm64Slice.length, 'interSliceGapByte requires a non-empty inter-slice gap');
    out[offset0 + arm64Slice.length] = interSliceGapByte;
  }
  x86_64Slice.copy(out, offset1);
  if (trailingBytes.length > 0) {
    trailingBytes.copy(out, bodySize);
  }
  return out;
}

function syntheticUniversalMachO64({
  arm64Slice = syntheticMachO({ cpuType: 0x0100000c, cpuSubtype: 0, fileType: 2, length: 64 }),
  x86_64Slice = syntheticMachO({ cpuType: 0x01000007, cpuSubtype: 3, fileType: 2, length: 64 }),
  align = 4,
  reserved0 = 0,
  reserved1 = 0,
} = {}) {
  const alignBytes = 1 << align;
  const headerSize = 8 + 2 * 32;
  const offset0 = Math.ceil(headerSize / alignBytes) * alignBytes;
  const offset1 = Math.ceil((offset0 + arm64Slice.length) / alignBytes) * alignBytes;
  const out = Buffer.alloc(offset1 + x86_64Slice.length);
  out.writeUInt32BE(0xcafebabf, 0);
  out.writeUInt32BE(2, 4);
  // Entry 0 (arm64)
  out.writeUInt32BE(0x0100000c, 8);
  out.writeUInt32BE(0, 12);
  out.writeBigUInt64BE(BigInt(offset0), 16);
  out.writeBigUInt64BE(BigInt(arm64Slice.length), 24);
  out.writeUInt32BE(align, 32);
  out.writeUInt32BE(reserved0 >>> 0, 36);
  // Entry 1 (x86_64)
  out.writeUInt32BE(0x01000007, 40);
  out.writeUInt32BE(3, 44);
  out.writeBigUInt64BE(BigInt(offset1), 48);
  out.writeBigUInt64BE(BigInt(x86_64Slice.length), 56);
  out.writeUInt32BE(align, 64);
  out.writeUInt32BE(reserved1 >>> 0, 68);
  arm64Slice.copy(out, offset0);
  x86_64Slice.copy(out, offset1);
  return out;
}

function writeNativeHelper(resourcesPath, bytes = syntheticUniversalMachO(), mode = 0o755) {
  const nativePath = path.join(resourcesPath, 'native');
  fs.mkdirSync(nativePath, { recursive: true });
  const helperPath = path.join(nativePath, 'crate-helper');
  fs.writeFileSync(helperPath, bytes);
  fs.chmodSync(helperPath, mode);
  return helperPath;
}

const EXPECTED_BUILD_FILES = Object.freeze([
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
  'renderer/**/*',
  'parsers/*.js',
  'assets/tray-icon.png'
]);

test('runtime UUID policy uses Node crypto without an external uuid dependency', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

  assert.equal(Object.hasOwn(packageJson.dependencies, 'uuid'), false);
  assert.equal(Object.hasOwn(packageLock.packages[''].dependencies, 'uuid'), false);
  assert.equal(Object.hasOwn(packageLock.packages, 'node_modules/uuid'), false);
  assert.equal(mainSource.includes("require('uuid')"), false);
  assert.equal((mainSource.match(/\bcrypto\.randomUUID\(\)/gu) || []).length, 19); // Explicit receipt recovery attempt plus admission, explicit-choice nonce, ledger recovery, verification retry IDs and InDesign observation epoch.
});

function listJavaScriptFiles(rootDirectory, currentDirectory = rootDirectory) {
  return fs.readdirSync(currentDirectory, { withFileTypes: true }).flatMap(entry => {
    const absolutePath = path.join(currentDirectory, entry.name);
    if (entry.isDirectory() && entry.name === 'node_modules') return [];
    if (entry.isDirectory()) return listJavaScriptFiles(rootDirectory, absolutePath);
    if (!entry.isFile() || !entry.name.endsWith('.js')) return [];
    return [path.relative(rootDirectory, absolutePath).split(path.sep).join('/')];
  });
}

function writePermissiveInfoPlist(infoPlistPath) {
  fs.mkdirSync(path.dirname(infoPlistPath), { recursive: true });
  fs.writeFileSync(infoPlistPath, [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>NSAppTransportSecurity</key>',
    '  <dict>',
    '    <key>NSAllowsArbitraryLoads</key>',
    '    <true/>',
    '    <key>NSAllowsLocalNetworking</key>',
    '    <true/>',
    '  </dict>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n'));
}

test('packaged-content policy declares every first-party parser module', () => {
  const parserFiles = listJavaScriptFiles(path.join(__dirname, '..', 'parsers')).sort();

  assert.deepEqual([...RUNTIME_PARSER_FILES].sort(), parserFiles);
});

test('parser inventory ignores generated dependency trees', t => {
  const rootDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-parser-inventory-'));
  t.after(() => fs.rmSync(rootDirectory, { recursive: true, force: true }));

  fs.mkdirSync(path.join(rootDirectory, 'nested'), { recursive: true });
  fs.mkdirSync(path.join(rootDirectory, 'node_modules', 'example'), { recursive: true });
  fs.writeFileSync(path.join(rootDirectory, 'nested', 'first-party.js'), 'module.exports = true;');
  fs.writeFileSync(path.join(rootDirectory, 'node_modules', 'example', 'index.js'), 'module.exports = true;');

  assert.deepEqual(listJavaScriptFiles(rootDirectory), ['nested/first-party.js']);
});

test('electron-builder uses the explicit Crate runtime allowlist', () => {
  assert.deepEqual(packageJson.build.files, EXPECTED_BUILD_FILES);
  assert.equal(packageJson.build.files.some(pattern => pattern === '**/*'), false);
  assert.equal(packageJson.build.extraFiles, undefined);
  assert.deepEqual(packageJson.build.extraResources, [
    { from: 'native/bin/crate-helper', to: 'native/crate-helper' }
  ]);
  assert.equal(packageJson.build.mac.extraFiles, undefined);
  assert.equal(packageJson.build.mac.extraResources, undefined);
});

test('electron-builder locks production execution to the signed ASAR', () => {
  assert.deepEqual(packageJson.build.asar, { smartUnpack: false });
  assert.deepEqual(packageJson.build.electronFuses, {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: true
  });
});

test('mac build metadata separates main-process Automation from helper entitlements', () => {
  const mainEntitlements = fs.readFileSync(path.join(__dirname, '..', 'entitlements.plist'), 'utf8');
  const inheritedEntitlements = fs.readFileSync(
    path.join(__dirname, '..', 'entitlements.inherit.plist'),
    'utf8'
  );

  assert.equal(packageJson.build.mac.entitlements, 'entitlements.plist');
  assert.equal(packageJson.build.mac.entitlementsInherit, 'entitlements.inherit.plist');
  assert.match(mainEntitlements, /com\.apple\.security\.automation\.apple-events/);
  assert.equal(
    inheritedEntitlements.includes('com.apple.security.automation.apple-events'),
    false
  );
  for (const entitlement of [
    'com.apple.security.cs.allow-jit',
    'com.apple.security.cs.allow-unsigned-executable-memory',
    'com.apple.security.cs.disable-library-validation'
  ]) {
    assert.match(mainEntitlements, new RegExp(entitlement.replaceAll('.', '\\.'), 'u'));
    assert.match(inheritedEntitlements, new RegExp(entitlement.replaceAll('.', '\\.'), 'u'));
  }
});

test('mac build metadata requests strict transport and omits unused permissions', () => {
  assert.equal(
    packageJson.build.mac.extendInfo.NSAppTransportSecurity.NSAllowsArbitraryLoads,
    false
  );
  for (const usageDescription of [
    'NSAudioCaptureUsageDescription',
    'NSBluetoothAlwaysUsageDescription',
    'NSBluetoothPeripheralUsageDescription',
    'NSCameraUsageDescription',
    'NSMicrophoneUsageDescription'
  ]) {
    assert.equal(packageJson.build.mac.extendInfo[usageDescription], null);
  }
});

test('packaged-content policy accepts the required runtime and dependencies', () => {
  assert.equal(REQUIRED_ASAR_ENTRIES.includes('/startup-phase-journal.js'), true);
  assert.equal(REQUIRED_ASAR_ENTRIES.includes('/account-config.json'), true);
  assert.equal(REQUIRED_ASAR_ENTRIES.includes('/diagnostic-summary.js'), true);
  assert.equal(REQUIRED_ASAR_ENTRIES.includes('/parsers/working-source-recovery-core.js'), true);
  assert.equal(REQUIRED_ASAR_ENTRIES.includes('/parsers/figma-credential-store.js'), true);
  assert.equal(REQUIRED_ASAR_ENTRIES.includes('/parsers/figma-redaction.js'), true);
  assert.equal(REQUIRED_ASAR_ENTRIES.includes('/parsers/figma-stream-worker.js'), true);
  const result = inspectAsarEntries([
    '/assets',
    '/renderer',
    '/renderer/fonts',
    '/parsers',
    '/node_modules',
    '/node_modules/electron-store/index.js',
    ...REQUIRED_ASAR_ENTRIES
  ]);

  assert.deepEqual(result.invalidEntries, []);
  assert.deepEqual(result.disallowedEntries, []);
  assert.deepEqual(result.missingEntries, []);
});

test('packaged-content policy rejects internal and sensitive workspace files', () => {
  const result = inspectAsarEntries([
    ...REQUIRED_ASAR_ENTRIES,
    '/.env',
    '/.codex/playbooks/crate-security-scan.md',
    '/docs/crate/security-notes.md',
    '/tests/app-content-policy.test.js',
    '/crate-web/.env.local',
    '/mission-control/index.js',
    '/scripts/notarize.js',
    '/node_modules/example/.env.production',
    '/node_modules/example/private-key.pem'
  ]);

  assert.deepEqual(result.missingEntries, []);
  assert.deepEqual(result.disallowedEntries, [
    '/.env',
    '/.codex/playbooks/crate-security-scan.md',
    '/docs/crate/security-notes.md',
    '/tests/app-content-policy.test.js',
    '/crate-web/.env.local',
    '/mission-control/index.js',
    '/scripts/notarize.js',
    '/node_modules/example/.env.production',
    '/node_modules/example/private-key.pem'
  ]);
});

test('packaged-content policy fails when a runtime file is absent', () => {
  const result = inspectAsarEntries(REQUIRED_ASAR_ENTRIES.filter(entry => entry !== '/preload.js'));
  assert.deepEqual(result.missingEntries, ['/preload.js']);
});

test('the window loads nothing from the web, and its bundled fonts are the packaged ones', () => {
  const renderer = path.join(__dirname, '..', 'renderer');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(renderer, 'styles.css'), 'utf8');
  // A stylesheet that is slow to arrive holds back the first paint and app.js.
  const loaded = [...html.matchAll(/<(?:link|script|img)\b[^>]*?\b(?:href|src)="([^"]*)"/g)].map(match => match[1]);
  assert.ok(loaded.includes('styles.css') && loaded.includes('app.js'));
  assert.deepEqual(loaded.filter(url => /^(?:[a-z]+:)?\/\//i.test(url)), []);
  const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)[1];
  assert.equal(policy.replace(/'sha256-[^']+'/, 'HASH'),
    "default-src 'self'; script-src 'self' HASH; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self';");

  assert.doesNotMatch(css, /url\(\s*['"]?(?:https?:)?\/\//i);
  // Every character range, weight and byte as Google serves them to a Mac, so the headings cannot change unnoticed.
  const fonts = {
    cyrillic: ['d7f9db9b1034978ebebdf7312aa4aee55dff3ef6039e7ff71413780bd4a05558', 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116'],
    vietnamese: ['8fa67d5f0ab2a1d0b924729a0411a069b384d7a236edd96a6767ef342a6d048f', 'U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB'],
    'latin-ext': ['5628567856d60d714e7a35bcac9e3de08b336d63b12138f61b970990a1ee9547', 'U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF'],
    latin: ['5d91eb5d522a03081946c44c8ca17c902230dfed5f0f9b5014262135d47b15b2', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD'],
  };
  // First in the stylesheet and outside any comment or other rule, so the browser uses them.
  const rules = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
  assert.ok(rules.startsWith(Object.entries(fonts).map(([name, [, range]]) => `@font-face { font-family: 'Playfair Display'; font-style: normal; font-weight: 700 900; ` +
    `font-display: swap; src: url('fonts/playfair-display-${name}.woff2') format('woff2'); unicode-range: ${range}; } `).join('')), 'the four font rules');
  assert.equal(rules.split('@font-face').length, 5);
  // The licence travels with the fonts, and nothing else is in the folder.
  const digests = { 'OFL.txt': '0bb2b43ffd21233963b5d0c0eb6f1abffa776ec53c56131b5818708f2730ffd6',
    ...Object.fromEntries(Object.entries(fonts).map(([name, [sha256]]) => [`playfair-display-${name}.woff2`, sha256])) };
  assert.deepEqual(Object.fromEntries(fs.readdirSync(path.join(renderer, 'fonts')).map(name =>
    [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(renderer, 'fonts', name))).digest('hex')])), digests);
  assert.deepEqual(REQUIRED_ASAR_ENTRIES.filter(entry => entry.startsWith('/renderer/fonts/')).sort(),
    Object.keys(digests).map(name => `/renderer/fonts/${name}`).sort());
  assert.deepEqual(inspectAsarEntries([...REQUIRED_ASAR_ENTRIES, '/renderer/fonts', '/renderer/fonts/extra.woff2', '/renderer/fonts/run.js']).disallowedEntries,
    ['/renderer/fonts/extra.woff2', '/renderer/fonts/run.js']);
});

test('packaged-content policy rejects traversal-shaped entries', () => {
  assert.equal(normalizeEntry('/renderer/../.env'), null);
  const result = inspectAsarEntries([...REQUIRED_ASAR_ENTRIES, '/renderer/../.env']);
  assert.deepEqual(result.invalidEntries, ['/renderer/../.env']);
});

test('unpacked-content policy permits production dependencies only', () => {
  const accepted = inspectUnpackedEntries([
    '/node_modules',
    '/node_modules/example/build/Release/addon.node'
  ]);
  assert.deepEqual(accepted.invalidEntries, []);
  assert.deepEqual(accepted.disallowedEntries, []);

  const rejected = inspectUnpackedEntries([
    '/node_modules/example/build/Release/addon.node',
    '/node_modules/example/.npmrc',
    '/node_modules/example/id_ed25519',
    '/.env',
    '/docs/security.md'
  ]);
  assert.deepEqual(rejected.disallowedEntries, [
    '/node_modules/example/.npmrc',
    '/node_modules/example/id_ed25519',
    '/.env',
    '/docs/security.md'
  ]);
});

test('packaged app verification accepts an injected safe ASAR inventory', () => {
  const appBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-content-policy-app-'));
  const asarPath = path.join(appBundle, 'Contents', 'Resources', 'app.asar');
  fs.mkdirSync(path.dirname(asarPath), { recursive: true });
  fs.writeFileSync(asarPath, 'synthetic test placeholder');
  writeNativeHelper(path.dirname(asarPath));

  try {
    const result = verifyPackagedAppContents(appBundle, {
      asar: { listPackage: () => REQUIRED_ASAR_ENTRIES },
      unpackedEntries: []
    });
    assert.equal(result.asarEntryCount, REQUIRED_ASAR_ENTRIES.length);
    assert.equal(result.unpackedEntryCount, 0);
  } finally {
    fs.rmSync(appBundle, { recursive: true, force: true });
  }
});

test('existing afterPack hook invokes packaged-content verification', async () => {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-after-pack-policy-'));
  const appBundle = path.join(appOutDir, 'Crate.app');
  writePermissiveInfoPlist(path.join(appBundle, 'Contents', 'Info.plist'));
  let verifiedPath = null;

  try {
    await afterPack({
      electronPlatformName: 'darwin',
      appOutDir,
      packager: { appInfo: { productFilename: 'Crate' } },
      verifyPackagedContents: candidatePath => {
        verifiedPath = candidatePath;
      }
    });
    assert.equal(verifiedPath, appBundle);
    const transportPolicy = JSON.parse(execFileSync('/usr/bin/plutil', [
      '-extract',
      'NSAppTransportSecurity',
      'json',
      '-o',
      '-',
      path.join(appBundle, 'Contents', 'Info.plist'),
    ], { encoding: 'utf8' }));
    assert.deepEqual(transportPolicy, afterPack.STRICT_APP_TRANSPORT_SECURITY);
  } finally {
    fs.rmSync(appOutDir, { recursive: true, force: true });
  }
});

test('afterPack hardens the final app transport policy before signing', () => {
  const appBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-after-pack-ats-'));
  const infoPlistPath = path.join(appBundle, 'Contents', 'Info.plist');
  writePermissiveInfoPlist(infoPlistPath);

  try {
    assert.equal(afterPack.hardenMainInfoPlist(appBundle), infoPlistPath);
    const transportPolicy = JSON.parse(execFileSync('/usr/bin/plutil', [
      '-extract',
      'NSAppTransportSecurity',
      'json',
      '-o',
      '-',
      infoPlistPath,
    ], { encoding: 'utf8' }));
    assert.deepEqual(transportPolicy, afterPack.STRICT_APP_TRANSPORT_SECURITY);
  } finally {
    fs.rmSync(appBundle, { recursive: true, force: true });
  }
});

test('native helper resource accepts only one regular mode-0755 universal (arm64 + x86_64) executable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-native-resource-'));
  let caseIndex = 0;
  const freshResources = () => {
    const resourcesPath = path.join(root, `case-${caseIndex += 1}`, 'Resources');
    fs.mkdirSync(resourcesPath, { recursive: true });
    return resourcesPath;
  };
  const rejects = (label, setup) => {
    const resourcesPath = freshResources();
    setup(resourcesPath);
    assert.deepEqual(inspectNativeHelperResource(resourcesPath), { valid: false, bytes: null }, label);
  };

  try {
    assert.equal(NATIVE_HELPER_FILE_MODE, 0o755);
    const validResources = freshResources();
    const validBytes = syntheticUniversalMachO();
    writeNativeHelper(validResources, validBytes);
    const accepted = inspectNativeHelperResource(validResources);
    assert.equal(accepted.valid, true);
    assert.equal(Buffer.compare(accepted.bytes, validBytes), 0);
    const validFat64Bytes = syntheticUniversalMachO64();
    const validFat64Resources = freshResources();
    writeNativeHelper(validFat64Resources, validFat64Bytes);
    assert.equal(inspectNativeHelperResource(validFat64Resources).valid, true);
    assert.equal(hasUniversalExecuteHeader(validFat64Bytes), true);
    assert.equal(hasThinArm64ExecuteHeader(syntheticMachO({ length: 32 })), true);
    assert.equal(hasThinX86_64ExecuteHeader(syntheticMachO({ cpuType: 0x01000007, cpuSubtype: 3, length: 32 })), true);
    assert.equal(hasUniversalExecuteHeader(validBytes), true);

    rejects('missing native directory', () => {});
    rejects('empty native directory', resourcesPath => {
      fs.mkdirSync(path.join(resourcesPath, 'native'));
    });
    rejects('native is a file', resourcesPath => {
      fs.writeFileSync(path.join(resourcesPath, 'native'), syntheticUniversalMachO());
    });
    for (const sibling of ['extra-file', '.DS_Store']) {
      rejects(`extra sibling ${sibling}`, resourcesPath => {
        writeNativeHelper(resourcesPath);
        fs.writeFileSync(path.join(resourcesPath, 'native', sibling), 'synthetic');
      });
    }
    rejects('extra sibling directory', resourcesPath => {
      writeNativeHelper(resourcesPath);
      fs.mkdirSync(path.join(resourcesPath, 'native', 'extra-directory'));
    });
    rejects('symlinked native directory', resourcesPath => {
      const realNative = path.join(path.dirname(resourcesPath), 'real-native');
      fs.mkdirSync(realNative);
      fs.writeFileSync(path.join(realNative, 'crate-helper'), syntheticUniversalMachO());
      fs.chmodSync(path.join(realNative, 'crate-helper'), 0o755);
      fs.symlinkSync(realNative, path.join(resourcesPath, 'native'));
    });
    rejects('symlinked helper', resourcesPath => {
      const target = path.join(path.dirname(resourcesPath), 'real-helper');
      fs.writeFileSync(target, syntheticUniversalMachO());
      fs.chmodSync(target, 0o755);
      fs.mkdirSync(path.join(resourcesPath, 'native'));
      fs.symlinkSync(target, path.join(resourcesPath, 'native', 'crate-helper'));
    });
    rejects('helper directory', resourcesPath => {
      fs.mkdirSync(path.join(resourcesPath, 'native', 'crate-helper'), { recursive: true });
    });
    rejects('helper FIFO', resourcesPath => {
      fs.mkdirSync(path.join(resourcesPath, 'native'));
      const created = require('node:child_process').spawnSync('/usr/bin/mkfifo', [
        path.join(resourcesPath, 'native', 'crate-helper')
      ]);
      assert.equal(created.status, 0);
    });
    for (const mode of [0o644, 0o700, 0o775, 0o4755]) {
      rejects(`mode ${mode.toString(8)}`, resourcesPath => {
        const helperPath = writeNativeHelper(resourcesPath, syntheticUniversalMachO(), mode);
        assert.equal(fs.lstatSync(helperPath).mode & 0o7777, mode);
      });
    }
    const javaClass = Buffer.alloc(64);
    javaClass.writeUInt32BE(0xcafebabe, 0);
    javaClass.writeUInt32BE(0x00000037, 4);
    for (const [label, bytes] of [
      ['thin arm64 only', syntheticMachO({ cpuType: 0x0100000c, cpuSubtype: 0 })],
      ['thin x86_64 only', syntheticMachO({ cpuType: 0x01000007, cpuSubtype: 3 })],
      ['duplicate arm64 slices', syntheticUniversalMachO({
        x86_64Slice: syntheticMachO({ cpuType: 0x0100000c, cpuSubtype: 0 }),
        x86_64FatCpuType: 0x0100000c,
        x86_64FatCpuSubtype: 0,
      })],
      ['universal with arm64e slice', syntheticUniversalMachO({
        arm64Slice: syntheticMachO({ cpuType: 0x0100000c, cpuSubtype: 2 }),
        arm64FatCpuSubtype: 2,
      })],
      ['universal with x86_64h slice', syntheticUniversalMachO({
        x86_64Slice: syntheticMachO({ cpuType: 0x01000007, cpuSubtype: 8 }),
        x86_64FatCpuSubtype: 8,
      })],
      ['universal with dylib slice', syntheticUniversalMachO({
        x86_64Slice: syntheticMachO({ cpuType: 0x01000007, cpuSubtype: 3, fileType: 6 }),
      })],
      ['universal with overlapping slices', syntheticUniversalMachO({ overlap: true })],
      ['universal with non-zero header alignment gap', syntheticUniversalMachO({ align: 6, headerGapByte: 0x42 })],
      ['universal with non-zero inter-slice alignment gap', syntheticUniversalMachO({
        arm64Slice: syntheticMachO({ cpuType: 0x0100000c, cpuSubtype: 0, fileType: 2, length: 68 }),
        interSliceGapByte: 0x7f,
      })],
      ['universal with trailing payload bytes after last slice', syntheticUniversalMachO({
        trailingBytes: Buffer.from('#!/bin/sh\necho hidden\n'),
      })],
      ['universal with misaligned slice offset', syntheticUniversalMachO({ offset0Override: 52 })],
      ['FAT64 with non-zero reserved field', syntheticUniversalMachO64({ reserved1: 1 })],
      ['java class magic', javaClass],
      ['32-bit arm', syntheticMachO({ magic: 0xfeedface, cpuType: 12 })],
      ['MH_DYLIB', syntheticMachO({ fileType: 6 })],
      ['MH_BUNDLE', syntheticMachO({ fileType: 8 })],
      ['shell script', Buffer.from('#!/bin/sh\necho synthetic\n'.padEnd(64, ' '))],
      ['empty file', Buffer.alloc(0)],
      ['31-byte file', syntheticMachO({ length: 31 })]
    ]) {
      rejects(label, resourcesPath => writeNativeHelper(resourcesPath, bytes));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('packaged app verification rejects a missing or invalid bundled helper but keeps bare ASAR input', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-content-policy-helper-'));
  const options = {
    asar: { listPackage: () => REQUIRED_ASAR_ENTRIES },
    unpackedEntries: []
  };
  const expectRejected = appBundle => {
    assert.throws(() => verifyPackagedAppContents(appBundle, options), error => (
      error.message === 'Bundled native helper is missing or not approved.' && error.exitCode === 1
    ));
  };
  try {
    const appBundle = path.join(root, 'Crate.app');
    const resourcesPath = path.join(appBundle, 'Contents', 'Resources');
    fs.mkdirSync(resourcesPath, { recursive: true });
    fs.writeFileSync(path.join(resourcesPath, 'app.asar'), 'synthetic test placeholder');
    expectRejected(appBundle);

    fs.mkdirSync(path.join(resourcesPath, 'native'));
    expectRejected(appBundle);

    const helperPath = writeNativeHelper(resourcesPath, syntheticUniversalMachO(), 0o644);
    expectRejected(appBundle);
    fs.chmodSync(helperPath, 0o755);
    fs.writeFileSync(helperPath, syntheticMachO({ cpuType: 0x01000007 }));
    expectRejected(appBundle);
    fs.writeFileSync(helperPath, syntheticMachO({ cpuType: 0x0100000c }));
    expectRejected(appBundle);

    fs.writeFileSync(helperPath, syntheticUniversalMachO());
    assert.equal(verifyPackagedAppContents(appBundle, options).asarEntryCount, REQUIRED_ASAR_ENTRIES.length);

    const bareAsar = path.join(root, 'bare', 'app.asar');
    fs.mkdirSync(path.dirname(bareAsar));
    fs.writeFileSync(bareAsar, 'synthetic test placeholder');
    assert.equal(verifyPackagedAppContents(bareAsar, options).asarEntryCount, REQUIRED_ASAR_ENTRIES.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
