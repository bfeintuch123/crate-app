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
