'use strict';

// The packaging toolchain resolves glob and minimatch in three places:
// - legacy glob 7, under @electron/asar 3.4.1 (app-builder-lib, electron-winstaller)
//   and rimraf, keeps minimatch 3, the major it was written for; minimatch 11
//   no longer gives it the parsed patterns it reads;
// - app-builder-lib declares minimatch ^10 but is overridden to minimatch 11,
//   because no patched 10.x exists, so its own file filter is checked here;
// - the top-level glob and minimatch.

const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const appBuilderLib = path.dirname(require.resolve('app-builder-lib/package.json', { paths: [root] }));
const legacyAsar = path.join(appBuilderLib, 'node_modules', '@electron', 'asar');

function resolveFrom(directory, request) {
  return require.resolve(request, { paths: [directory] });
}

function packageVersion(directory, name) {
  return require(resolveFrom(directory, `${name}/package.json`)).version;
}

function withFiles(relativePaths, callback) {
  const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-glob-compat-')));
  try {
    for (const relativePath of relativePaths) {
      const file = path.join(temporaryRoot, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, relativePath);
    }
    return callback(temporaryRoot);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

test('legacy glob keeps brace patterns with the minimatch major it was written for', () => {
  const legacyGlobDirectory = path.dirname(resolveFrom(legacyAsar, 'glob/package.json'));
  assert.equal(packageVersion(legacyAsar, 'glob').split('.')[0], '7');
  assert.equal(packageVersion(legacyGlobDirectory, 'minimatch').split('.')[0], '3');
  const legacyGlob = require(resolveFrom(legacyAsar, 'glob'));
  withFiles(['Crate.dmg', 'Crate.zip', 'ignore.txt'], directory => {
    assert.deepEqual(legacyGlob.sync('*.{dmg,zip}', { cwd: directory }).sort(), ['Crate.dmg', 'Crate.zip']);
  });
});

test('app-builder-lib file filter keeps the packaged file set for the build patterns', () => {
  const { FileMatcher } = require(path.join(appBuilderLib, 'out', 'fileMatcher.js'));
  const buildFiles = require(path.join(root, 'package.json')).build.files;
  const files = [
    'main.js',
    'preload.js',
    'renderer/index.html',
    'renderer/views/app.js',
    'parsers/linked-asset-matcher.js',
    'parsers/fixtures/sample.json',
    'assets/tray-icon.png',
    'assets/icon.icns',
    'tests/example.test.js',
    'scripts/notarize.js',
    'README.md',
  ];
  withFiles(files, directory => {
    const matcher = new FileMatcher(directory, '/app', value => value, buildFiles);
    const filter = matcher.createFilter();
    const kept = files.filter(relativePath => {
      const file = path.join(directory, relativePath);
      return filter(file, fs.statSync(file));
    });
    assert.deepEqual(kept.sort(), [
      'assets/tray-icon.png',
      'main.js',
      'parsers/linked-asset-matcher.js',
      'preload.js',
      'renderer/index.html',
      'renderer/views/app.js',
    ]);
    // A directory on the way to a kept file passes as a partial match.
    assert.equal(filter(path.join(directory, 'renderer'), fs.statSync(path.join(directory, 'renderer'))), true);
  });
});

test('top-level glob and minimatch keep brace patterns', () => {
  const glob = require('glob');
  const { minimatch } = require('minimatch');
  withFiles(['Crate.dmg', 'Crate.zip', 'ignore.txt'], directory => {
    assert.deepEqual(glob.globSync('*.{dmg,zip}', { cwd: directory }).sort(), ['Crate.dmg', 'Crate.zip']);
  });
  assert.equal(minimatch('Crate.dmg', '*.{dmg,zip}'), true);
  assert.equal(minimatch('Crate.txt', '*.{dmg,zip}'), false);
});

// tar is overridden to an exact 8.x because every 7.x release has unfixed high
// advisories. tar 8 is a new API, so the packaging paths that reach it are
// pinned here:
// - app-builder-lib extracts its SHA-256-pinned toolsets (dmgbuild, 7zip,
//   icons) with `await tar.extract({ file, cwd, strip: 1 })`, which tar 8 keeps;
// - app-builder-lib's `tar.create` runs only for tar.* targets, and Crate
//   builds only dmg and zip;
// - node-gyp's header download pipes into `tar.extract({...})` as a stream,
//   which tar 8 no longer returns. It is reached only through a native
//   rebuild, which the release build turns off (`--config.npmRebuild=false`)
//   and CI never runs (`npm ci --ignore-scripts`).
// Remove the override when app-builder-lib declares tar ^8 and a node-gyp that
// supports tar 8 reaches the tree.
const childProcess = require('node:child_process');

const TAR_OVERRIDE = Object.freeze({
  version: '8.0.5',
  resolved: 'https://registry.npmjs.org/tar/-/tar-8.0.5.tgz',
  integrity: 'sha512-iYroSHv/iVs5Bfy7uXCZVTye64oecqEETP3jvxksDcJlf8E3hreHYyhT+Qu7b+JgniditLaQbk4ZujNAnPEX9w==',
});

function readSource(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('tar is one exact, dev-only 8.x entry that every packaging dependent resolves', () => {
  const manifest = require(path.join(root, 'package.json'));
  assert.equal(manifest.overrides.tar, TAR_OVERRIDE.version);
  const lockPackages = require(path.join(root, 'package-lock.json')).packages;
  const tarEntries = Object.keys(lockPackages).filter(key => key === 'node_modules/tar' || key.endsWith('/node_modules/tar'));
  assert.deepEqual(tarEntries, ['node_modules/tar']);
  const entry = lockPackages['node_modules/tar'];
  assert.equal(entry.version, TAR_OVERRIDE.version);
  assert.equal(entry.resolved, TAR_OVERRIDE.resolved);
  assert.equal(entry.integrity, TAR_OVERRIDE.integrity);
  assert.equal(entry.dev, true);
  const nodeGyp = path.dirname(resolveFrom(root, 'node-gyp/package.json'));
  for (const directory of [appBuilderLib, nodeGyp]) {
    assert.equal(packageVersion(directory, 'tar'), TAR_OVERRIDE.version);
  }
});

test('the installed tar extracts a toolset-shaped archive with extract({ file, cwd, strip: 1 })', async () => {
  const tar = require(resolveFrom(appBuilderLib, 'tar'));
  const temporaryRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-tar-compat-')));
  try {
    const source = path.join(temporaryRoot, 'source');
    const top = path.join(source, 'toolset-1.0');
    fs.mkdirSync(path.join(top, 'bin', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(top, 'bin', 'tool'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(top, 'bin', 'tool'), 0o755);
    fs.writeFileSync(path.join(top, 'bin', 'lib', 'data.txt'), 'data');
    fs.chmodSync(path.join(top, 'bin', 'lib', 'data.txt'), 0o644);
    fs.symlinkSync('lib/data.txt', path.join(top, 'bin', 'data-link'));
    const archive = path.join(temporaryRoot, 'toolset.tar.gz');
    // The system tar builds the archive, as an upstream toolset would be.
    childProcess.execFileSync('/usr/bin/tar', ['-czf', archive, '-C', source, 'toolset-1.0'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: 'ignore',
    });
    const output = path.join(temporaryRoot, 'output');
    fs.mkdirSync(output);
    await tar.extract({ file: archive, cwd: output, strip: 1 });
    assert.equal(fs.statSync(path.join(output, 'bin', 'tool')).mode & 0o777, 0o755);
    assert.equal(fs.statSync(path.join(output, 'bin', 'lib', 'data.txt')).mode & 0o777, 0o644);
    assert.equal(fs.readFileSync(path.join(output, 'bin', 'lib', 'data.txt'), 'utf8'), 'data');
    assert.equal(fs.lstatSync(path.join(output, 'bin', 'data-link')).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(output, 'bin', 'data-link')), 'lib/data.txt');
    assert.equal(fs.existsSync(path.join(output, 'toolset-1.0')), false);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('packaging reaches tar only through the call shapes tar 8 keeps', () => {
  const tarImporters = ['out/util/electronGet.js', 'out/targets/archive.js'];
  const outDirectory = path.join(appBuilderLib, 'out');
  const importers = [];
  const walk = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.js') && /require\(["']tar["']\)/.test(fs.readFileSync(file, 'utf8'))) {
        importers.push(path.relative(appBuilderLib, file));
      }
    }
  };
  walk(outDirectory);
  assert.deepEqual(importers.sort(), tarImporters.sort());

  const electronGet = fs.readFileSync(path.join(appBuilderLib, 'out', 'util', 'electronGet.js'), 'utf8');
  const tarCalls = electronGet.match(/\btar\.\w+\(\s*\{?\s*\w*/g) || [];
  assert.ok(tarCalls.length > 0);
  for (const call of tarCalls) assert.match(call, /^tar\.extract\(\s*\{\s*file$/);

  // archive.js's tar.create runs only for tar.* targets.
  const macTargets = require(path.join(root, 'package.json')).build.mac.target.map(target => target.target);
  assert.deepEqual(macTargets.sort(), ['dmg', 'zip']);
});

test('the node-gyp path that tar 8 breaks stays unreachable in release and CI', () => {
  const { REQUIRED_ARGS } = require(path.join(root, 'scripts', 'run-electron-builder-release.js'));
  assert.ok(REQUIRED_ARGS.includes('--config.npmRebuild=false'));
  const workflow = readSource('.github/workflows/security-gate.yml');
  const installs = workflow.match(/^\s*run: npm (?:ci|install)\b.*$/gm) || [];
  assert.ok(installs.length > 0);
  for (const install of installs) assert.match(install, /--ignore-scripts\b/);
  const scripts = require(path.join(root, 'package.json')).scripts;
  for (const name of ['preinstall', 'install', 'postinstall', 'prepare']) {
    assert.equal(Object.hasOwn(scripts, name), false, `package.json must not define ${name}`);
  }
  // Known break: this node-gyp pipes its header download into a tar 8
  // extract() with no file or input. A node-gyp change fails here so the note
  // above and the override can be revisited.
  const nodeGyp = path.dirname(resolveFrom(root, 'node-gyp/package.json'));
  assert.equal(require(path.join(nodeGyp, 'package.json')).version, '12.4.0');
  const install = fs.readFileSync(path.join(nodeGyp, 'lib', 'install.js'), 'utf8');
  assert.match(install, /tar\.extract\(\{\s*strip: 1,\s*cwd: tarExtractDir,\s*filter: isValid,\s*onwarn\s*\}\)/);
});
