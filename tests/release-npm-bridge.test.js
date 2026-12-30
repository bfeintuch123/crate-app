'use strict';

const assert = require('./bounded-assert');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const builderApi = require('electron-builder/out/builder');
const builderUtil = require('builder-util');
const resolver = require('app-builder-lib/out/util/resolve');
const { configureBuildCommand, createYargs, normalizeOptions } = builderApi;
const {
  PublishManager,
  getPublishConfigsForUpdateInfo,
} = require('app-builder-lib/out/publish/PublishManager');

const {
  REQUIRED_ARGS,
  authenticateElectronArchive,
  authenticateElectronArchives,
  authenticateReleaseProcess,
  forceTraversalCollector,
  releaseArgsAreExact,
  sha256,
  stageNativeHelper,
} = require('../scripts/run-electron-builder-release');
const {
  hasUniversalExecuteHeader,
} = require('../scripts/verify-app-contents');
const {
  NATIVE_HELPER_SOURCE_FILES,
  npmCacheContentPath,
} = require('../scripts/verify-macos-release-app');

const CANONICAL_NODE = fs.realpathSync(process.execPath);
const CANONICAL_NODE_SHA256 = sha256(CANONICAL_NODE);
const NODE_ENV = {
  CRATE_RELEASE_CANONICAL_NODE: CANONICAL_NODE,
  CRATE_RELEASE_CANONICAL_NODE_SHA256: CANONICAL_NODE_SHA256,
};
let cachedFixtureTarball = null;

function stageInventory(root) {
  const entries = {};
  const visit = directory => {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      entries[path.relative(root, file)] = {
        mode: stat.mode & 0o777,
        type: stat.isDirectory() ? 'directory' : 'file',
        ...(stat.isFile() ? { digest: sha256(file) } : {}),
      };
      if (stat.isDirectory()) visit(file);
    }
  };
  visit(root);
  return entries;
}

// Read the expected ZIP digest independently of the launcher's installed checksums.
function lockedElectronArm64Digest({ version, integrity }) {
  const tarball = fs.readFileSync(npmCacheContentPath(integrity));
  assert.equal('sha512-' + crypto.createHash('sha512').update(tarball).digest('base64'), integrity);
  const result = spawnSync('/usr/bin/tar', ['-xzOf', '-', 'package/checksums.json'], {
    input: tarball, encoding: 'utf8', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
  });
  assert.equal(result.status, 0, result.stderr);
  const digest = JSON.parse(result.stdout)[`electron-v${version}-darwin-arm64.zip`];
  assert.match(digest, /^[a-f0-9]{64}$/u);
  return digest;
}

function archiveFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-launcher-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archiveName = 'electron-v42.10.0-darwin-arm64.zip';
  const x64ArchiveName = 'electron-v42.10.0-darwin-x64.zip';
  const archive = path.join(root, archiveName);
  const x64Archive = path.join(root, x64ArchiveName);
  const bytes = Buffer.from('controlled authenticated Electron arm64 ZIP fixture');
  const x64Bytes = Buffer.from('controlled authenticated Electron x64 ZIP fixture');
  fs.writeFileSync(archive, bytes);
  fs.writeFileSync(x64Archive, x64Bytes);
  const packageRoot = path.join(root, 'node_modules', 'electron');
  const tarRoot = path.join(root, 'tar', 'package');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.mkdirSync(tarRoot, { recursive: true });
  const electronManifest = { name: 'electron', version: '42.10.0' };
  const files = {
    'package.json': JSON.stringify(electronManifest),
    'checksums.json': JSON.stringify({
      [archiveName]: crypto.createHash('sha256').update(bytes).digest('hex'),
      [x64ArchiveName]: crypto.createHash('sha256').update(x64Bytes).digest('hex'),
    }),
  };
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(packageRoot, name), contents);
  }
  if (!cachedFixtureTarball) {
    for (const [name, contents] of Object.entries(files)) {
      fs.writeFileSync(path.join(tarRoot, name), contents);
    }
    const tarPath = path.join(root, 'electron.tgz');
    const packed = spawnSync('/usr/bin/tar', ['-czf', tarPath, '-C', path.dirname(tarRoot), 'package'], {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, encoding: 'utf8',
    });
    assert.equal(packed.status, 0, packed.stderr);
    const tarBytes = fs.readFileSync(tarPath);
    const integrity = crypto.createHash('sha512').update(tarBytes).digest();
    cachedFixtureTarball = { tarBytes, integrity, digest: integrity.toString('hex') };
  }
  const { tarBytes, integrity, digest } = cachedFixtureTarball;
  const cache = path.join(root, 'cache');
  const contentPath = path.join(cache, '_cacache', 'content-v2', 'sha512', digest.slice(0, 2), digest.slice(2, 4), digest.slice(4));
  fs.mkdirSync(path.dirname(contentPath), { recursive: true });
  fs.writeFileSync(contentPath, tarBytes);
  const manifest = { name: 'crate-app', devDependencies: { electron: '^42.10.0' }, build: {} };
  const lock = { packages: {
    '': { devDependencies: manifest.devDependencies },
    'node_modules/electron': {
      version: '42.10.0', resolved: 'https://registry.npmjs.org/electron/-/electron-42.10.0.tgz',
      integrity: `sha512-${integrity.toString('base64')}`,
    },
  } };
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify(lock));
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts);
  for (const name of ['run-electron-builder-release.js', 'verify-macos-release-app.js',
    'patch-helper-info-plists.js', 'verify-app-contents.js']) {
    const src = path.join(__dirname, '..', 'scripts', name);
    const dst = path.join(scripts, name);
    if (name === 'run-electron-builder-release.js') {
      // Avoid re-hashing the ~110 MB Node binary 80x across synthetic launcher tests.
      const patched = fs.readFileSync(src, 'utf8').replace(
        'function sha256(filePath) {',
        `function sha256(filePath) {\n  if (filePath === ${JSON.stringify(CANONICAL_NODE)}) return ${JSON.stringify(CANONICAL_NODE_SHA256)};`
      );
      fs.writeFileSync(dst, patched);
    } else {
      fs.copyFileSync(src, dst);
    }
  }
  const launcher = require(path.join(scripts, 'run-electron-builder-release.js'));
  return { root, archive, x64Archive, bytes, x64Bytes, packageRoot, cache, contentPath, manifest, lock, launcher };
}

async function invokeFixture(fixture, args = REQUIRED_ARGS, env = {}, build = async () => [], stage = null) {
  const originalLoad = Module._load;
  const originalArgv = process.argv;
  const originalCwd = process.cwd();
  const originalCache = process.env.npm_config_cache;
  const collector = { PM: { TRAVERSAL: 'traversal' } };
  const packageManager = { PM: { NPM: 'npm', TRAVERSAL: 'traversal' }, getPackageManagerCommand: pm => pm };
  let builderCalls = 0;
  let observedArgs;
  let observedOptions;
  const stageCalls = [];
  // Never compile into a checkout from launcher tests; record the staging call instead.
  const stageNativeHelperStub = projectRoot => {
    stageCalls.push({ projectRoot, builderCallsBefore: builderCalls });
    if (stage) stage(projectRoot);
  };
  Module._load = function(request, ...rest) {
    if (request === 'lazy-val') return { Lazy: class { constructor(factory) { this.value = factory(); } } };
    if (request === 'app-builder-lib/out/node-module-collector') return collector;
    if (request === 'app-builder-lib/out/node-module-collector/packageManager.js') return packageManager;
    if (request === 'builder-util') return builderUtil;
    if (request === 'app-builder-lib/out/util/resolve') return resolver;
    if (request === 'electron-builder/out/builder') return {
      ...builderApi,
      async build(options) {
        builderCalls += 1;
        observedOptions = options;
        observedArgs = process.argv.slice(2);
        return build(options);
      },
    };
    if (request === '../node_modules/electron-builder/out/cli/cli.js') throw new Error('Local route must use the awaitable Builder API.');
    return originalLoad.call(this, request, ...rest);
  };
  try {
    process.chdir(fixture.root);
    process.env.npm_config_cache = fixture.cache;
    process.argv = [CANONICAL_NODE, 'launcher', ...args];
    let status;
    let error;
    try {
      status = await fixture.launcher.run(
        args,
        {
          ...NODE_ENV,
          CRATE_RELEASE_ELECTRON_ARCHIVE: fixture.archive,
          CRATE_RELEASE_ELECTRON_X64_ARCHIVE: fixture.x64Archive,
          ...env,
        },
        { stageNativeHelper: stageNativeHelperStub }
      );
    } catch (caught) { error = caught; }
    return { builderCalls, observedArgs, observedOptions, stageCalls, status, error };
  } finally {
    Module._load = originalLoad;
    process.argv = originalArgv;
    process.chdir(originalCwd);
    if (originalCache === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = originalCache;
  }
}

test('release launcher fixture canonicalizes an owned temporary directory alias before archive authentication', async t => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-launcher-alias-')));
  t.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));
  const alias = path.join(tempRoot, 'temp-alias');
  fs.symlinkSync(tempRoot, alias, 'dir');
  assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
  assert.equal(fs.realpathSync(alias), tempRoot);
  const originalTmpdir = process.env.TMPDIR;
  let fixture;
  try {
    process.env.TMPDIR = alias;
    assert.equal(os.tmpdir(), alias);
    fixture = archiveFixture(t);
  } finally {
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
  }
  const aliasedArchive = path.join(alias, path.basename(fixture.root), path.basename(fixture.archive));
  assert.notEqual(aliasedArchive, fixture.archive);
  assert.equal(fs.realpathSync(aliasedArchive), fixture.archive);
  assert.equal(fs.realpathSync(fixture.root), fixture.root);
  assert.equal(fs.lstatSync(fixture.archive).isFile(), true);
  assert.equal(fs.lstatSync(fixture.archive).isSymbolicLink(), false);
  const result = await invokeFixture(fixture);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.builderCalls, 1);
});

test('release launcher passes only the authenticated local ZIP directory to the supported Builder configuration', async t => {
  const fixture = archiveFixture(t);
  let snapshotFiles = null;
  const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
    snapshotFiles = fs.readdirSync(options.config.electronDist).sort();
    const snapshot = path.join(options.config.electronDist, path.basename(fixture.archive));
    assert.equal(sha256(snapshot), lockedElectronArm64Digest(fixture.lock.packages['node_modules/electron']));
    return [];
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.builderCalls, 1);
  assert.deepEqual(result.observedArgs, REQUIRED_ARGS);
  const options = result.observedOptions;
  assert.notEqual(options.config.electronDist, fixture.archive);
  assert.notEqual(options.config.electronDist, fixture.root);
  assert.deepEqual(snapshotFiles, [path.basename(fixture.archive), path.basename(fixture.x64Archive)].sort());
  assert.equal(fs.existsSync(options.config.electronDist), false);
  assert.equal(typeof options.config.afterExtract, 'function');
  assert.equal(options.publish, 'never');
  // The CLI parser preserves config scalar strings; Builder converts them when merging configuration.
  assert.equal(options.config.npmRebuild, 'false');
});

for (const [name, mutate] of [
  ['missing arm64 archive', fixture => fs.unlinkSync(fixture.archive)],
  ['missing x64 archive', fixture => fs.unlinkSync(fixture.x64Archive)],
  ['mismatched arm64 digest', fixture => fs.appendFileSync(fixture.archive, 'changed')],
  ['mismatched x64 digest', fixture => fs.appendFileSync(fixture.x64Archive, 'changed')],
  ['directory archive', fixture => { fs.unlinkSync(fixture.archive); fs.mkdirSync(fixture.archive); }],
  ['symlink archive', fixture => { fs.renameSync(fixture.archive, `${fixture.archive}.original`); fs.symlinkSync(`${fixture.archive}.original`, fixture.archive); }],
  ['wrong version', fixture => { fixture.archive = path.join(fixture.root, 'electron-v42.9.0-darwin-arm64.zip'); fs.writeFileSync(fixture.archive, fixture.bytes); }],
  ['wrong architecture', fixture => { fixture.archive = path.join(fixture.root, 'electron-v42.10.0-darwin-x64.zip'); fs.writeFileSync(fixture.archive, fixture.bytes); }],
  ['wrong platform', fixture => { fixture.archive = path.join(fixture.root, 'electron-v42.10.0-linux-arm64.zip'); fs.writeFileSync(fixture.archive, fixture.bytes); }],
  ['forged checksum package', fixture => fs.writeFileSync(path.join(fixture.packageRoot, 'checksums.json'), JSON.stringify({ [path.basename(fixture.archive)]: '0'.repeat(64), [path.basename(fixture.x64Archive)]: '0'.repeat(64) }))],
  ['mismatched installed version', fixture => fs.writeFileSync(path.join(fixture.packageRoot, 'package.json'), JSON.stringify({ name: 'electron', version: '42.9.0' }))],
  ['corrupted integrity archive', fixture => fs.appendFileSync(fixture.contentPath, 'changed')],
  ['unrelated configured override', fixture => { fixture.manifest.build.electronVersion = '42.9.0'; fs.writeFileSync(path.join(fixture.root, 'package.json'), JSON.stringify(fixture.manifest)); }],
]) {
  test(`release launcher rejects ${name} before loading Builder`, async t => {
    const fixture = archiveFixture(t);
    mutate(fixture);
    const result = await invokeFixture(fixture);
    assert.equal(result.builderCalls, 0);
    assert.ok(result.error);
  });
}

test('release launcher rejects empty or partial local input and Node authentication failure before Builder', async t => {
  const fixture = archiveFixture(t);
  for (const env of [
    { CRATE_RELEASE_ELECTRON_ARCHIVE: '' },
    { CRATE_RELEASE_ELECTRON_X64_ARCHIVE: '' },
    { CRATE_RELEASE_CANONICAL_NODE_SHA256: '0'.repeat(64) },
  ]) {
    const result = await invokeFixture(fixture, REQUIRED_ARGS, env);
    assert.equal(result.builderCalls, 0);
    assert.ok(result.error);
  }
  const originalCwd = process.cwd();
  const originalCache = process.env.npm_config_cache;
  try {
    process.chdir(fixture.root);
    process.env.npm_config_cache = fixture.cache;
    assert.throws(() => fixture.launcher.run(
      REQUIRED_ARGS,
      { ...NODE_ENV, CRATE_RELEASE_ELECTRON_ARCHIVE: fixture.archive },
      { stageNativeHelper: () => {} }
    ), /require both arm64 and x64/u);
    assert.throws(() => fixture.launcher.run(
      REQUIRED_ARGS,
      { ...NODE_ENV, CRATE_RELEASE_ELECTRON_X64_ARCHIVE: fixture.x64Archive },
      { stageNativeHelper: () => {} }
    ), /require both arm64 and x64/u);
  } finally {
    process.chdir(originalCwd);
    if (originalCache === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = originalCache;
  }
});

test('release launcher rejects caller-supplied Builder overrides even with an authenticated ZIP', async t => {
  const fixture = archiveFixture(t);
  const originalWrite = process.stderr.write;
  process.stderr.write = () => true;
  try {
    for (const override of ['--config.electronDist=/tmp/untrusted.zip', '--config.electronDownload.force=true', '--config.afterSign=', '--publish=always']) {
      const result = await invokeFixture(fixture, [...REQUIRED_ARGS, override]);
      assert.equal(result.builderCalls, 0);
      assert.equal(result.status, 2);
    }
  } finally { process.stderr.write = originalWrite; }
});

test('release launcher preserves ordinary arguments when no local input is supplied', async t => {
  const fixture = archiveFixture(t);
  const result = await invokeFixture(fixture, REQUIRED_ARGS, { CRATE_RELEASE_ELECTRON_ARCHIVE: undefined });
  assert.ok(result.error); // A present but invalid local input cannot silently become the ordinary route.
  const originalLoad = Module._load;
  const originalArgv = process.argv;
  let observed;
  const events = [];
  Module._load = function(request, ...rest) {
    if (request === '../node_modules/electron-builder/out/cli/cli.js') {
      events.push('builder');
      observed = process.argv.slice(2);
      return {};
    }
    return originalLoad.call(this, request, ...rest);
  };
  const launcher = require('../scripts/run-electron-builder-release');
  try {
    process.argv = [CANONICAL_NODE, 'launcher', ...REQUIRED_ARGS];
    const staged = [];
    assert.equal(launcher.run(REQUIRED_ARGS, NODE_ENV, {
      stageNativeHelper: projectRoot => { staged.push(projectRoot); events.push('stage'); },
    }), 0);
    assert.deepEqual(observed, REQUIRED_ARGS);
    assert.deepEqual(staged, [fs.realpathSync(path.join(__dirname, '..'))]);
    assert.deepEqual(events, ['stage', 'builder']);

    observed = undefined;
    events.length = 0;
    assert.throws(() => launcher.run(REQUIRED_ARGS, NODE_ENV, {
      stageNativeHelper: () => { events.push('stage'); throw new Error('synthetic staging failure'); },
    }), /synthetic staging failure/u);
    assert.equal(observed, undefined);
    assert.deepEqual(events, ['stage']);
  } finally { Module._load = originalLoad; process.argv = originalArgv; }
});

test('release launcher stages the native helper exactly once, before Builder, at the canonical root', async t => {
  const fixture = archiveFixture(t);
  const result = await invokeFixture(fixture);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.builderCalls, 1);
  assert.deepEqual(result.stageCalls, [{ projectRoot: fixture.root, builderCallsBefore: 0 }]);
});

test('release launcher native helper staging failure prevents every Builder call', async t => {
  const fixture = archiveFixture(t);
  const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async () => [], () => {
    throw new Error('synthetic staging failure');
  });
  assert.equal(result.builderCalls, 0);
  assert.match(String(result.error && result.error.message), /synthetic staging failure/u);
  assert.equal(result.stageCalls.length, 1);
  const unauthenticated = await invokeFixture(fixture, REQUIRED_ARGS, {
    CRATE_RELEASE_CANONICAL_NODE_SHA256: '0'.repeat(64),
  });
  assert.equal(unauthenticated.builderCalls, 0);
  assert.equal(unauthenticated.stageCalls.length, 0);
});

for (const [name, replace] of [
  ['overwrite', fixture => fs.writeFileSync(fixture.archive, 'unauthenticated replacement')],
  ['rename', fixture => { fs.renameSync(fixture.archive, `${fixture.archive}.old`); fs.writeFileSync(fixture.archive, 'unauthenticated replacement'); }],
  ['symlink', fixture => { fs.unlinkSync(fixture.archive); fs.writeFileSync(`${fixture.archive}.replacement`, 'unauthenticated symlink target'); fs.symlinkSync(`${fixture.archive}.replacement`, fixture.archive); }],
  ['deletion', fixture => fs.unlinkSync(fixture.archive)],
]) {
  test(`release launcher isolates authenticated bytes from original ZIP ${name} after authentication`, async t => {
    const fixture = archiveFixture(t);
    let snapshotDir;
    const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
      snapshotDir = options.config.electronDist;
      const snapshotArm64 = path.join(snapshotDir, path.basename(fixture.archive));
      const snapshotX64 = path.join(snapshotDir, path.basename(fixture.x64Archive));
      assert.notEqual(snapshotArm64, fixture.archive);
      assert.equal(fs.realpathSync(snapshotDir), snapshotDir);
      assert.equal(fs.lstatSync(snapshotDir).mode & 0o777, 0o700);
      assert.equal(fs.lstatSync(snapshotArm64).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(snapshotX64).mode & 0o777, 0o600);
      replace(fixture);
      assert.deepEqual(fs.readFileSync(snapshotArm64), fixture.bytes);
      assert.deepEqual(fs.readFileSync(snapshotX64), fixture.x64Bytes);
      assert.equal(sha256(snapshotArm64), crypto.createHash('sha256').update(fixture.bytes).digest('hex'));
      assert.equal(sha256(snapshotX64), crypto.createHash('sha256').update(fixture.x64Bytes).digest('hex'));
      return [];
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    assert.equal(fs.existsSync(snapshotDir), false);
    assert.equal(fs.existsSync(fixture.contentPath), true);
  });
}

test('release launcher snapshot survives its return through asynchronous Builder success', async t => {
  const fixture = archiveFixture(t);
  let signalStarted;
  let releaseBuild;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const completion = new Promise(resolve => { releaseBuild = resolve; });
  let snapshotDir;
  let settled = false;
  const pending = invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
    snapshotDir = options.config.electronDist;
    signalStarted();
    await completion;
    assert.deepEqual(fs.readFileSync(path.join(snapshotDir, path.basename(fixture.archive))), fixture.bytes);
    assert.deepEqual(fs.readFileSync(path.join(snapshotDir, path.basename(fixture.x64Archive))), fixture.x64Bytes);
    return [];
  }).then(result => {
    settled = true;
    return result;
  });
  t.after(async () => { releaseBuild(); await pending; });
  await Promise.race([
    started,
    pending.then(result => {
      throw result.error || new Error('Launcher settled before asynchronous Builder completion.');
    }),
  ]);
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(fs.existsSync(snapshotDir), true);
  assert.equal(fs.existsSync(fixture.archive), true);
  releaseBuild();
  const result = await pending;
  assert.equal(result.status, 0);
  assert.equal(result.error, undefined);
  assert.equal(fs.existsSync(snapshotDir), false);
  assert.deepEqual(fs.readFileSync(fixture.archive), fixture.bytes);
});

test('release launcher cleans its owned snapshot after asynchronous Builder failure', async t => {
  const fixture = archiveFixture(t);
  const failure = new Error('controlled build cancellation');
  let snapshotDir;
  const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
    snapshotDir = options.config.electronDist;
    await Promise.resolve();
    assert.equal(fs.existsSync(snapshotDir), true);
    throw failure;
  });
  assert.equal(result.error, failure);
  assert.equal(fs.existsSync(snapshotDir), false);
  assert.deepEqual(fs.readFileSync(fixture.archive), fixture.bytes);
});

for (const change of ['unrelated-file', 'archive-symlink', 'directory-replacement']) {
  test(`release launcher refuses snapshot cleanup after ${change} and preserves unrelated content`, async t => {
    const fixture = archiveFixture(t);
    let directory;
    let unrelated;
    const cleanupRoots = [];
    t.after(() => { for (const root of cleanupRoots) fs.rmSync(root, { recursive: true, force: true }); });
    const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
      directory = options.config.electronDist;
      const snapshotArm64 = path.join(directory, path.basename(fixture.archive));
      cleanupRoots.push(directory);
      if (change === 'directory-replacement') {
        fs.renameSync(directory, `${directory}.held`);
        cleanupRoots.push(`${directory}.held`);
        fs.mkdirSync(directory, { mode: 0o700 });
      }
      unrelated = path.join(directory, 'unrelated-fixture');
      fs.writeFileSync(unrelated, 'preserve unrelated content');
      if (change === 'archive-symlink') {
        fs.unlinkSync(snapshotArm64);
        fs.symlinkSync(fixture.archive, snapshotArm64);
        fs.unlinkSync(unrelated); // Isolate the changed-archive guard from the extra-content guard.
        unrelated = fixture.archive;
      }
      return [];
    });
    assert.match(result.error.message, /snapshot cleanup refused/u);
    assert.equal(fs.existsSync(directory), true);
    assert.equal(fs.existsSync(unrelated), true);
    assert.deepEqual(fs.readFileSync(fixture.archive), fixture.bytes);
  });
}

test('locked successful extraction continuation removes only official defaults before product integrity and preserves hooks', async t => {
  const fixture = archiveFixture(t);
  const hookPath = path.join(fixture.root, 'existing-after-extract.cjs');
  fs.writeFileSync(hookPath, `const fs = require('node:fs'); const path = require('node:path');
    module.exports = async context => {
      const resources = path.join(context.appOutDir, 'Electron.app', 'Contents', 'Resources');
      if (fs.existsSync(path.join(resources, 'default_app.asar')) || fs.existsSync(path.join(context.appOutDir, 'version'))) throw new Error('Existing hook must observe standard cleanup.');
      fs.writeFileSync(${JSON.stringify(path.join(fixture.root, 'existing-hook-ran'))}, 'ran');
    };`);
  fixture.manifest.build = { ...require('../package.json').build, afterExtract: hookPath };
  fs.writeFileSync(path.join(fixture.root, 'package.json'), JSON.stringify(fixture.manifest));
  const electronGet = require('app-builder-lib/out/util/electronGet');
  const { createElectronFrameworkSupport } = require('app-builder-lib/out/electron/ElectronFramework');
  const { computeData } = require('app-builder-lib/out/asar/integrity');
  const { getConfig, validateConfiguration } = require('app-builder-lib/out/util/config/config');
  const { Arch, log } = require('builder-util');
  const { Platform } = require('app-builder-lib');
  const { EXPECTED_NESTED_BUNDLE_NAMES, inspectBundleLayout, evaluateReleaseEvidence } = require('../scripts/verify-macos-release-app');
  const originalExtract = electronGet.extractArchive;
  const originalDownload = electronGet.downloadElectronArtifactZip;
  const originalLog = log.info;
  let downloads = 0;
  let snapshotDir;
  const output = path.join(fixture.root, 'stage');
  const x64Output = path.join(fixture.root, 'stage-x64');
  const app = path.join(output, 'Electron.app');
  const contents = path.join(app, 'Contents');
  const resources = path.join(contents, 'Resources');
  const frameworkBytes = Buffer.from('controlled expected runtime content');
  electronGet.extractArchive = async (archive, destination) => {
    const expectedArm64 = path.join(snapshotDir, path.basename(fixture.archive));
    const expectedX64 = path.join(snapshotDir, path.basename(fixture.x64Archive));
    assert.equal(archive === expectedArm64 || archive === expectedX64, true);
    assert.deepEqual(fs.readFileSync(archive), archive === expectedArm64 ? fixture.bytes : fixture.x64Bytes);
    const targetApp = path.join(destination, 'Electron.app');
    const targetContents = path.join(targetApp, 'Contents');
    const targetResources = path.join(targetContents, 'Resources');
    for (const directory of ['Resources', 'MacOS', 'Frameworks', '_CodeSignature']) fs.mkdirSync(path.join(targetContents, directory), { recursive: true });
    for (const name of [...EXPECTED_NESTED_BUNDLE_NAMES, 'Electron Helper.app', 'Electron Helper (GPU).app', 'Electron Helper (Plugin).app', 'Electron Helper (Renderer).app']) {
      fs.mkdirSync(path.join(targetContents, 'Frameworks', name));
    }
    fs.writeFileSync(path.join(targetContents, 'Frameworks', 'Electron Framework.framework', 'runtime'), frameworkBytes);
    fs.writeFileSync(path.join(targetContents, 'MacOS', 'Electron'), frameworkBytes);
    for (const name of ['CodeResources', 'Info.plist']) fs.writeFileSync(path.join(targetContents, name), 'controlled metadata');
    fs.writeFileSync(path.join(targetContents, 'PkgInfo'), 'APPL????');
    fs.writeFileSync(path.join(targetContents, '_CodeSignature', 'CodeResources'), 'controlled signature placeholder');
    fs.writeFileSync(path.join(targetResources, 'default_app.asar'), 'official default app fixture');
    fs.writeFileSync(path.join(targetResources, 'icon.icns'), 'controlled icon');
    fs.mkdirSync(path.join(targetResources, 'app.asar.unpacked'));
    fs.writeFileSync(path.join(targetResources, 'app-update.yml'), 'owner: bfeintuch123\nrepo: crate-app\nprovider: github\nupdaterCacheDirName: crate-app-updater\n');
    fs.writeFileSync(path.join(destination, 'version'), '42.10.0');
    fs.writeFileSync(path.join(destination, 'LICENSE'), 'preserve official runtime license');
  };
  electronGet.downloadElectronArtifactZip = async () => { downloads += 1; throw new Error('Downloader is forbidden.'); };
  log.info = () => {};
  try {
    const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
      snapshotDir = options.config.electronDist;
      const config = await getConfig(fixture.root, null, options.config);
      await validateConfiguration(config, { isEnabled: false });
      for (const key of ['afterPack', 'afterSign', 'electronFuses', 'mac', 'asar', 'asarUnpack']) assert.deepEqual(config[key], fixture.manifest.build[key]);
      assert.equal(options.publish, 'never');
      assert.equal(config.npmRebuild, false);
      const packager = { config, projectDir: fixture.root, platform: Platform.MAC };
      const framework = await createElectronFrameworkSupport({ electronVersion: '42.10.0' }, packager);
      // Exercise BOTH arm64 and x64 extraction & afterExtract cleanup (universal build flow).
      await framework.prepareApplicationStageDirectory({ packager, appOutDir: x64Output, platformName: 'darwin', arch: 'x64' });
      assert.equal(fs.existsSync(path.join(x64Output, 'Electron.app', 'Contents', 'Resources', 'default_app.asar')), true);
      await config.afterExtract({ packager, appOutDir: x64Output, electronPlatformName: 'darwin', arch: Arch.x64 });
      assert.equal(fs.existsSync(path.join(x64Output, 'Electron.app', 'Contents', 'Resources', 'default_app.asar')), false);
      assert.equal(fs.existsSync(path.join(x64Output, 'version')), false);

      await framework.prepareApplicationStageDirectory({ packager, appOutDir: output, platformName: 'darwin', arch: 'arm64' });
      assert.equal(fs.existsSync(path.join(resources, 'default_app.asar')), true);
      assert.equal(fs.existsSync(path.join(output, 'version')), true);
      const retainedBefore = stageInventory(output);
      await config.afterExtract({ packager, appOutDir: output, electronPlatformName: 'darwin', arch: Arch.arm64 });
      assert.equal(fs.existsSync(path.join(resources, 'default_app.asar')), false);
      assert.equal(fs.existsSync(path.join(output, 'version')), false);
      assert.equal(fs.readFileSync(path.join(fixture.root, 'existing-hook-ran'), 'utf8'), 'ran');
      delete retainedBefore['Electron.app/Contents/Resources/default_app.asar'];
      delete retainedBefore.version;
      assert.deepEqual(stageInventory(output), retainedBefore);
      const source = path.join(fixture.root, 'synthetic-product');
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, 'package.json'), '{"name":"controlled-product","version":"1.0.0"}');
      const asar = await import('@electron/asar');
      await asar.createPackage(source, path.join(resources, 'app.asar'));
      const integrity = await computeData({ resourcesPath: resources, resourcesRelativePath: 'Resources', resourcesDestinationPath: resources, extraResourceMatchers: [] });
      assert.deepEqual(Object.keys(integrity), ['Resources/app.asar']);
      const evidence = { infoPlist: { ElectronAsarIntegrity: integrity }, asarIntegrityHash: integrity['Resources/app.asar'].hash };
      assert.equal(evaluateReleaseEvidence(evidence).failures.some(message => message.startsWith('Embedded ASAR integrity metadata')), false);
      assert.equal(inspectBundleLayout(app, 'Electron').valid, false);
      // Electron Builder copies the staged helper (extraResources) before afterPack.
      fs.mkdirSync(path.join(resources, 'native'));
      fs.writeFileSync(path.join(resources, 'native', 'crate-helper'), syntheticHelperBytes('extra-resource'));
      fs.chmodSync(path.join(resources, 'native', 'crate-helper'), 0o755);
      assert.equal(inspectBundleLayout(app, 'Electron').valid, true);
      const extra = { ...integrity, 'Resources/default_app.asar': integrity['Resources/app.asar'] };
      assert.equal(evaluateReleaseEvidence({ ...evidence, infoPlist: { ElectronAsarIntegrity: extra } }).failures.includes('Embedded ASAR integrity metadata is missing or invalid.'), true);
      fs.writeFileSync(path.join(resources, 'default_app.asar'), 'unexpected retained default');
      assert.equal(inspectBundleLayout(app, 'Electron').valid, false);
      return [];
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0);
    assert.equal(downloads, 0);
    assert.equal(fs.existsSync(snapshotDir), false);
  } finally {
    electronGet.extractArchive = originalExtract;
    electronGet.downloadElectronArtifactZip = originalDownload;
    log.info = originalLog;
  }
});

test('local extraction hook rejects a symlink cleanup target without deleting unrelated files', async t => {
  const fixture = archiveFixture(t);
  const { Arch } = require('builder-util');
  let snapshotDir;
  const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
    snapshotDir = options.config.electronDist;
    const output = path.join(fixture.root, 'unsafe-stage');
    const resources = path.join(output, 'Electron.app', 'Contents', 'Resources');
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(output, 'version'), '42.10.0');
    fs.symlinkSync(fixture.archive, path.join(resources, 'default_app.asar'));
    await options.config.afterExtract({ appOutDir: output, electronPlatformName: 'darwin', arch: Arch.arm64, packager: { config: options.config } });
    throw new Error('Unsafe hook must not complete.');
  });
  assert.match(result.error.message, /cleanup target is invalid/u);
  assert.deepEqual(fs.readFileSync(fixture.archive), fixture.bytes);
  assert.equal(fs.readFileSync(path.join(fixture.root, 'unsafe-stage', 'version'), 'utf8'), '42.10.0');
  assert.equal(fs.existsSync(snapshotDir), false);
});

test('local extraction hook preserves an existing asynchronous hook failure and cleans the snapshot', async t => {
  const fixture = archiveFixture(t);
  const hook = path.join(fixture.root, 'failing-after-extract.cjs');
  fs.writeFileSync(hook, "module.exports = async () => { await Promise.resolve(); throw new Error('controlled existing hook failure'); };");
  fixture.manifest.build.afterExtract = hook;
  fs.writeFileSync(path.join(fixture.root, 'package.json'), JSON.stringify(fixture.manifest));
  const { Arch } = require('builder-util');
  let snapshotDir;
  const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
    snapshotDir = options.config.electronDist;
    const output = path.join(fixture.root, 'hook-failure-stage');
    const resources = path.join(output, 'Electron.app', 'Contents', 'Resources');
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(resources, 'default_app.asar'), 'official default app fixture');
    fs.writeFileSync(path.join(output, 'version'), '42.10.0');
    await options.config.afterExtract({ appOutDir: output, electronPlatformName: 'darwin', arch: Arch.arm64, packager: { config: options.config } });
    throw new Error('Existing hook failure must propagate.');
  });
  assert.equal(result.error.message, 'controlled existing hook failure');
  assert.equal(fs.existsSync(path.join(fixture.root, 'hook-failure-stage', 'version')), false);
  assert.equal(fs.existsSync(snapshotDir), false);
  assert.deepEqual(fs.readFileSync(fixture.archive), fixture.bytes);
});

test('locked extraction fails without a downloader if the private snapshot disappears before extraction', async t => {
  const fixture = archiveFixture(t);
  const electronGet = require('app-builder-lib/out/util/electronGet');
  const { createElectronFrameworkSupport } = require('app-builder-lib/out/electron/ElectronFramework');
  const originalDownload = electronGet.downloadElectronArtifactZip;
  let downloads = 0;
  let snapshotDir;
  let extractionError;
  electronGet.downloadElectronArtifactZip = async () => { downloads += 1; throw new Error('Downloader is forbidden.'); };
  try {
    const result = await invokeFixture(fixture, REQUIRED_ARGS, {}, async options => {
      snapshotDir = options.config.electronDist;
      fs.rmSync(snapshotDir, { recursive: true, force: true });
      const packager = { config: options.config, projectDir: fixture.root };
      const framework = await createElectronFrameworkSupport({ electronVersion: '42.10.0' }, packager);
      try {
        await framework.prepareApplicationStageDirectory({ packager, appOutDir: path.join(fixture.root, 'unused-stage'), platformName: 'darwin', arch: 'arm64' });
      } catch (caught) {
        extractionError = caught;
        throw caught;
      }
    });
    assert.ok(result.error);
    assert.match(String(extractionError && extractionError.message), /specified electronDist does not exist/u);
    assert.equal(downloads, 0);
    assert.equal(fs.existsSync(snapshotDir), false);
    assert.equal(fs.existsSync(path.join(fixture.root, 'unused-stage')), false);
  } finally { electronGet.downloadElectronArtifactZip = originalDownload; }
});

test('release launcher authenticates the retained real Electron ZIP when explicitly supplied for focused validation', {
  skip: !process.env.CRATE_TEST_RETAINED_ELECTRON_ARCHIVE,
}, () => {
  const archive = process.env.CRATE_TEST_RETAINED_ELECTRON_ARCHIVE;
  const expectedDigest = lockedElectronArm64Digest(require('../package-lock.json').packages['node_modules/electron']);
  assert.equal(sha256(archive), expectedDigest);
  const authenticated = authenticateElectronArchive(archive);
  assert.equal(authenticated.digest, expectedDigest);
  assert.equal(crypto.createHash('sha256').update(authenticated.bytes).digest('hex'), expectedDigest);
});

test('release launcher requires local update metadata without publishing', () => {
  assert.equal(releaseArgsAreExact(REQUIRED_ARGS), true);
  assert.equal(releaseArgsAreExact(REQUIRED_ARGS.slice(0, -2)), false);
  assert.equal(releaseArgsAreExact([...REQUIRED_ARGS.slice(0, -1), 'always']), false);
  assert.equal(releaseArgsAreExact([...REQUIRED_ARGS].reverse()), false);
});

test('release launcher gives Electron Builder explicit local update metadata configuration', async () => {
  const parser = createYargs();
  configureBuildCommand(parser);
  const options = normalizeOptions(parser.parse(REQUIRED_ARGS));
  const publishConfig = {
    provider: 'github',
    owner: 'bfeintuch123',
    repo: 'crate-app',
  };

  assert.equal(options.publish, 'never');
  assert.deepEqual(options.config.publish, publishConfig);
  assert.deepEqual(
    await getPublishConfigsForUpdateInfo({}, [publishConfig], 3),
    [publishConfig]
  );
});

test('release launcher keeps Electron Builder upload scheduling unreachable', async () => {
  const handlers = {};
  const cancellationToken = { cancelled: false };
  const packager = {
    cancellationToken,
    onAfterPack(handler) {
      handlers.afterPack = handler;
    },
    onArtifactCreated(handler) {
      handlers.artifactCreated = handler;
    },
  };
  const manager = new PublishManager(packager, { publish: 'never' }, cancellationToken);
  let uploadWasScheduled = false;
  manager.scheduleUpload = async () => {
    uploadWasScheduled = true;
  };

  assert.equal(manager.isPublish, false);
  await handlers.artifactCreated({
    file: '/private/tmp/Crate-test.dmg',
    packager: null,
    publishConfig: { provider: 'github' },
  });
  assert.equal(uploadWasScheduled, false);
});

test('release launcher binds the authenticated Node to the running executable', () => {
  const env = {
    CRATE_RELEASE_CANONICAL_NODE: CANONICAL_NODE,
    CRATE_RELEASE_CANONICAL_NODE_SHA256: sha256(CANONICAL_NODE),
  };
  assert.equal(authenticateReleaseProcess(env), CANONICAL_NODE);
  assert.throws(() => authenticateReleaseProcess(env, { currentExecutable: __filename }));
  assert.throws(() => authenticateReleaseProcess({
    ...env,
    CRATE_RELEASE_CANONICAL_NODE_SHA256: '0'.repeat(64),
  }));
});

test('release launcher forces Electron Builder to its in-process traversal collector', async () => {
  const traversalOnly = forceTraversalCollector();
  const selected = await traversalOnly({}).value;
  assert.equal(selected.pm, 'traversal');
  assert.equal(await selected.workspaceRoot, undefined);

  const collector = require('app-builder-lib/out/node-module-collector');
  const selectedFromPatchedExport = await collector.determinePackageManagerEnv({}).value;
  assert.equal(selectedFromPatchedExport.pm, 'traversal');
  assert.equal(await selectedFromPatchedExport.workspaceRoot, undefined);
});

test('release launcher blocks any unexpected npm subprocess request', () => {
  forceTraversalCollector();
  const packageManager = require('app-builder-lib/out/node-module-collector/packageManager.js');
  assert.throws(
    () => packageManager.getPackageManagerCommand(packageManager.PM.NPM),
    /unexpected npm subprocess/u
  );
  assert.equal(packageManager.getPackageManagerCommand(packageManager.PM.TRAVERSAL), 'traversal');
});

test('traversal collector builds the production graph without a package-manager command', async () => {
  forceTraversalCollector();
  const collectorModule = require('app-builder-lib/out/node-module-collector');
  const tempDirManager = {
    getTempFile() {
      throw new Error('Traversal collector must not request command output files.');
    },
  };
  const collector = collectorModule.getCollectorByPackageManager(
    collectorModule.PM.TRAVERSAL,
    path.join(__dirname, '..'),
    tempDirManager
  );
  const result = await collector.getNodeModules({ packageName: 'crate-app' });
  assert.equal(result.nodeModules.length > 0, true);
  assert.equal(result.nodeModules.some(dependency => dependency.name === 'electron-store'), true);
});

// Synthetic universal Fat Mach-O (arm64 + x86_64) header bytes only; never executed.
function syntheticHelperBytes(marker = 'staged') {
  const makeSlice = (cpuType, cpuSubtype) => {
    const slice = Buffer.alloc(64, 0);
    slice.writeUInt32LE(0xfeedfacf, 0);
    slice.writeUInt32LE(cpuType >>> 0, 4);
    slice.writeUInt32LE(cpuSubtype >>> 0, 8);
    slice.writeUInt32LE(2, 12);
    Buffer.from(marker).copy(slice, 32, 0, Math.min(32, Buffer.byteLength(marker)));
    return slice;
  };
  const arm64Slice = makeSlice(0x0100000c, 0);
  const x64Slice = makeSlice(0x01000007, 3);
  const fat = Buffer.alloc(64 + 64 + 64, 0);
  fat.writeUInt32BE(0xcafebabe, 0);
  fat.writeUInt32BE(2, 4);
  fat.writeUInt32BE(0x0100000c, 8);
  fat.writeUInt32BE(0, 12);
  fat.writeUInt32BE(64, 16);
  fat.writeUInt32BE(64, 20);
  fat.writeUInt32BE(4, 24);
  fat.writeUInt32BE(0x01000007, 28);
  fat.writeUInt32BE(3, 32);
  fat.writeUInt32BE(128, 36);
  fat.writeUInt32BE(64, 40);
  fat.writeUInt32BE(4, 44);
  arm64Slice.copy(fat, 64);
  x64Slice.copy(fat, 128);
  return fat;
}

function nativeProjectFixture(t, sourceDirectory = path.join(__dirname, '..', 'native', 'crate-helper')) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-native-stage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sources = path.join(root, 'native', 'crate-helper');
  fs.mkdirSync(sources, { recursive: true });
  for (const name of NATIVE_HELPER_SOURCE_FILES) {
    fs.copyFileSync(path.join(sourceDirectory, name), path.join(sources, name));
  }
  return { root, sources, bin: path.join(root, 'native', 'bin'), output: path.join(root, 'native', 'bin', 'crate-helper') };
}

test('native helper staging replaces a stale output with the freshly compiled helper', {
  skip: process.platform !== 'darwin' || !fs.existsSync('/usr/bin/swiftc') ? 'requires macOS with /usr/bin/swiftc' : false,
}, t => {
  const project = nativeProjectFixture(t);
  fs.mkdirSync(project.bin, { mode: 0o755 });
  fs.writeFileSync(project.output, 'stale helper from an earlier build', { mode: 0o644 });
  const staleIdentity = fs.lstatSync(project.output);
  const originalUmask = process.umask(0o077);
  // The default compiler, run for real once, with its finished bytes read as
  // lipo writes them. A second compile to compare against would repeat what
  // release-artifact-policy.test.js proves: the same sources give the same
  // bytes from different directories.
  const commands = [];
  let compiled = null;
  const commandRunner = (command, args, { cwd } = {}) => {
    const result = spawnSync(command, args, {
      cwd,
      encoding: 'utf8',
      env: { HOME: process.env.HOME || '/var/empty', LANG: 'C', LC_ALL: 'C', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', TMPDIR: process.env.TMPDIR || os.tmpdir() },
    });
    const ok = !result.error && result.status === 0;
    commands.push(command);
    if (command === '/usr/bin/swiftc') {
      for (const name of NATIVE_HELPER_SOURCE_FILES) {
        assert.equal(fs.readFileSync(path.join(cwd, name)).equals(fs.readFileSync(path.join(project.sources, name))), true, name);
      }
    }
    if (ok && command === '/usr/bin/lipo') compiled = fs.readFileSync(args[args.indexOf('-output') + 1]);
    return { ok, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
  let staged;
  try {
    staged = stageNativeHelper(project.root, { commandRunner });
  } finally {
    process.umask(originalUmask);
  }
  const written = fs.readFileSync(project.output);
  const metadata = fs.lstatSync(project.output);
  assert.equal(staged.path, project.output);
  assert.equal(staged.digest, crypto.createHash('sha256').update(written).digest('hex'));
  assert.equal(metadata.mode & 0o7777, 0o755);
  assert.equal(metadata.isFile() && !metadata.isSymbolicLink(), true);
  assert.equal(metadata.ino === staleIdentity.ino && written.equals(Buffer.from('stale helper from an earlier build')), false);
  assert.equal(written.readUInt32BE(0), 0xcafebabe);
  assert.equal(hasUniversalExecuteHeader(written), true);
  assert.deepEqual(commands, ['/usr/bin/swiftc', '/usr/bin/swiftc', '/usr/bin/lipo']);
  assert.equal(Buffer.isBuffer(compiled) && compiled.equals(written), true);
});

test('native helper staging creates the output directory and refuses unsafe inputs and outputs', t => {
  const compiled = syntheticHelperBytes();
  const compilerCalls = [];
  const compileNativeHelperStub = sources => {
    compilerCalls.push(Object.keys(sources));
    return Buffer.from(compiled);
  };
  const options = { compileNativeHelper: compileNativeHelperStub };

  const fresh = nativeProjectFixture(t);
  const staged = stageNativeHelper(fresh.root, options);
  assert.equal(fs.lstatSync(fresh.bin).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(fresh.output).equals(compiled), true);
  assert.equal(fs.lstatSync(fresh.output).mode & 0o7777, 0o755);
  assert.equal(staged.digest, crypto.createHash('sha256').update(compiled).digest('hex'));
  assert.deepEqual(compilerCalls, [[...NATIVE_HELPER_SOURCE_FILES]]);

  const symlinkedBin = nativeProjectFixture(t);
  const outsideBin = path.join(symlinkedBin.root, 'outside-bin');
  fs.mkdirSync(outsideBin);
  fs.symlinkSync(outsideBin, symlinkedBin.bin);
  assert.throws(() => stageNativeHelper(symlinkedBin.root, options), /directory is invalid/u);
  assert.deepEqual(fs.readdirSync(outsideBin), []);

  const symlinkedOutput = nativeProjectFixture(t);
  fs.mkdirSync(symlinkedOutput.bin);
  const outsideFile = path.join(symlinkedOutput.root, 'outside-file');
  fs.writeFileSync(outsideFile, 'must stay unchanged');
  fs.symlinkSync(outsideFile, symlinkedOutput.output);
  assert.throws(() => stageNativeHelper(symlinkedOutput.root, options), /not a regular file/u);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'must stay unchanged');
  assert.equal(fs.lstatSync(symlinkedOutput.output).isSymbolicLink(), true);

  const directoryOutput = nativeProjectFixture(t);
  fs.mkdirSync(directoryOutput.output, { recursive: true });
  assert.throws(() => stageNativeHelper(directoryOutput.root, options), /not a regular file/u);

  compilerCalls.length = 0;
  for (const [label, mutate, pattern] of [
    ['extra source', project => fs.writeFileSync(path.join(project.sources, 'Extra.swift'), '// extra\n'), /approved file set/u],
    ['missing source', project => fs.rmSync(path.join(project.sources, 'WatchOps.swift')), /approved file set/u],
    ['symlinked source file', project => {
      const outside = path.join(project.root, 'outside-main.swift');
      fs.renameSync(path.join(project.sources, 'main.swift'), outside);
      fs.symlinkSync(outside, path.join(project.sources, 'main.swift'));
    }, /authentication input is invalid/u],
    ['symlinked source directory', project => {
      const outside = path.join(project.root, 'outside-sources');
      fs.renameSync(project.sources, outside);
      fs.symlinkSync(outside, project.sources);
    }, /sources are missing|directory is invalid/u],
    ['missing source directory', project => fs.rmSync(project.sources, { recursive: true }), /sources are missing/u],
  ]) {
    const project = nativeProjectFixture(t);
    mutate(project);
    assert.throws(() => stageNativeHelper(project.root, options), pattern, label);
    assert.equal(fs.existsSync(project.bin), false, label);
  }
  assert.equal(compilerCalls.length, 0);

  const failedCompile = nativeProjectFixture(t);
  fs.mkdirSync(failedCompile.bin);
  fs.writeFileSync(failedCompile.output, 'stale');
  assert.throws(
    () => stageNativeHelper(failedCompile.root, { compileNativeHelper: () => null }),
    /compilation failed/u
  );
  assert.equal(fs.readFileSync(failedCompile.output, 'utf8'), 'stale');

  const aliasRoot = path.join(fresh.root, 'alias');
  fs.symlinkSync(fresh.root, aliasRoot);
  assert.throws(() => stageNativeHelper(aliasRoot, options), /project root is invalid/u);
  assert.throws(() => stageNativeHelper('relative/project', options), /project root is invalid/u);
});
