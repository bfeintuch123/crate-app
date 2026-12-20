'use strict';

const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  APPROVED_INSTALL_SCRIPTS,
  FORBIDDEN_ROOT_PACKAGE_MANAGER_FILES,
  ROOT_LIFECYCLE_NAMES,
  implicitInstallBehavior,
  inspectInstallScriptPolicy,
  run: runInstallScriptPolicy,
} = require('../scripts/verify-install-scripts');

const EXPECTED_INSTALL_SCRIPTS = Object.freeze([
  Object.freeze({
    lockPath: 'node_modules/electron-winstaller',
    name: 'electron-winstaller',
    version: '5.4.0',
    resolved: 'https://registry.npmjs.org/electron-winstaller/-/electron-winstaller-5.4.0.tgz',
    integrity: 'sha512-bO3y10YikuUwUuDUQRM4KfwNkKhnpVO7IPdbsrejwN9/AABJzzTQ4GeHwyzNSrVO+tEH3/Np255a3sVZpZDjvg==',
    scripts: Object.freeze({ install: 'node ./script/select-7z-arch.js' }),
    implicitInstall: null,
  }),
]);
const EXPECTED_ROOT_LIFECYCLE_NAMES = Object.freeze([
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'prepublishOnly',
  'prepack',
  'postpack',
  'publish',
  'postpublish',
  'preprepare',
  'prepare',
  'postprepare',
  'predependencies',
  'dependencies',
  'postdependencies',
  'preversion',
  'version',
  'postversion',
]);

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-install-script-policy-'));
  const packages = {};
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'crate-app',
    scripts: { start: 'electron .' },
    version: '1.0.0',
  }));
  for (const approval of EXPECTED_INSTALL_SCRIPTS) {
    packages[approval.lockPath] = {
      version: approval.version,
      resolved: approval.resolved,
      integrity: approval.integrity,
      dev: true,
      hasInstallScript: true,
    };
    const manifestPath = path.join(root, approval.lockPath, 'package.json');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({
      name: approval.name,
      version: approval.version,
      scripts: approval.scripts,
    }));
    if (approval.implicitInstall) {
      fs.writeFileSync(path.join(path.dirname(manifestPath), 'binding.gyp'), '{}');
    }
  }
  fs.writeFileSync(path.join(root, 'package-lock.json'), JSON.stringify({
    lockfileVersion: 3,
    packages,
  }));
  const targetPath = path.join(root, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, '#!/usr/bin/env node\n');
  const binRoot = path.join(root, 'node_modules', '.bin');
  fs.mkdirSync(binRoot, { recursive: true });
  fs.symlinkSync('../node-gyp/bin/node-gyp.js', path.join(binRoot, 'node-gyp'));
  return root;
}

test('approved lifecycle scripts match the committed lock and installed manifests', () => {
  const root = createFixture();
  try {
    assert.deepEqual(APPROVED_INSTALL_SCRIPTS, EXPECTED_INSTALL_SCRIPTS);
    assert.deepEqual(ROOT_LIFECYCLE_NAMES, EXPECTED_ROOT_LIFECYCLE_NAMES);
    assert.deepEqual(inspectInstallScriptPolicy(root), {
      ok: true,
      failures: [],
      approvedPackageCount: EXPECTED_INSTALL_SCRIPTS.length,
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('repository package-manager configuration fails closed before dependency policy passes', () => {
  assert.deepEqual(FORBIDDEN_ROOT_PACKAGE_MANAGER_FILES, ['.npmrc', 'npm-shrinkwrap.json']);
  for (const fileName of FORBIDDEN_ROOT_PACKAGE_MANAGER_FILES) {
    for (const kind of ['file', 'dangling-link']) {
      const root = createFixture();
      try {
        const target = path.join(root, fileName);
        if (kind === 'file') fs.writeFileSync(target, 'registry=https://attacker.invalid/\n');
        else fs.symlinkSync('missing-package-manager-config', target);
        const result = inspectInstallScriptPolicy(root);
        assert.equal(result.ok, false, `${fileName} ${kind}`);
        assert.equal(
          result.failures.includes('Repository package-manager configuration is not approved.'),
          true,
          `${fileName} ${kind}`
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

test('install-script policy CLI rejects every argument without inspecting the repository', () => {
  const hostile = '/Users/example/private/token\nCLOUDFLARE_API_TOKEN=secret';
  for (const argv of [['--help'], ['--'], ['first', 'second'], [''], [hostile]]) {
    const output = [];
    const errors = [];
    const exitCodes = [];
    let inspected = false;
    const result = runInstallScriptPolicy(argv, {
      inspectPolicy() {
        inspected = true;
        throw new Error('must not run');
      },
      setExitCode: code => exitCodes.push(code),
      writeError: message => errors.push(message),
      writeOutput: message => output.push(message),
    });
    assert.deepEqual(result, { exitCode: 2, result: null });
    assert.equal(inspected, false);
    assert.deepEqual(output, []);
    assert.deepEqual(errors, ['Usage: node scripts/verify-install-scripts.js']);
    assert.deepEqual(exitCodes, [2]);
    assert.equal(`${output.join('\n')}\n${errors.join('\n')}`.includes(hostile), false);
  }
});

test('new install scripts and any production install script fail closed even when present in the lockfile', () => {
  const root = createFixture();
  try {
    const lockPath = 'node_modules/unapproved';
    const lockfilePath = path.join(root, 'package-lock.json');
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    lockfile.packages[lockPath] = {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/unapproved/-/unapproved-1.0.0.tgz',
      integrity: 'sha512-unapproved',
      hasInstallScript: true,
    };
    fs.writeFileSync(lockfilePath, JSON.stringify(lockfile));
    const manifestPath = path.join(root, lockPath, 'package.json');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, JSON.stringify({
      name: 'unapproved',
      version: '1.0.0',
      scripts: { postinstall: 'node download.js' },
    }));

    const result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes('Production lifecycle scripts are not approved.'), true);
    assert.equal(result.failures.includes('Unapproved lifecycle package in package-lock.json.'), true);
    assert.equal(result.failures.includes('Unapproved installed lifecycle script.'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('promoting the approved dev lifecycle package to production fails closed', () => {
  const root = createFixture();
  try {
    const approval = EXPECTED_INSTALL_SCRIPTS[0];
    const lockfilePath = path.join(root, 'package-lock.json');
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    delete lockfile.packages[approval.lockPath].dev;
    fs.writeFileSync(lockfilePath, JSON.stringify(lockfile));

    const result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes('Production lifecycle scripts are not approved.'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approved package integrity and lifecycle command drift fail closed', () => {
  const root = createFixture();
  try {
    const approval = EXPECTED_INSTALL_SCRIPTS[0];
    const lockfilePath = path.join(root, 'package-lock.json');
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    lockfile.packages[approval.lockPath].integrity = 'sha512-substituted';
    fs.writeFileSync(lockfilePath, JSON.stringify(lockfile));

    const manifestPath = path.join(root, approval.lockPath, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.scripts.install = 'node substituted.js';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes('Approved lifecycle lock metadata changed.'), true);
    assert.equal(result.failures.includes('Approved installed lifecycle script changed.'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('approved package version, resolved source, and lifecycle marker drift fail closed', () => {
  for (const [field, replacement] of [
    ['version', '0.0.0-substituted'],
    ['resolved', 'https://registry.npmjs.org/substituted/-/substituted-1.0.0.tgz'],
    ['hasInstallScript', false],
  ]) {
    const root = createFixture();
    try {
      const approval = EXPECTED_INSTALL_SCRIPTS[0];
      const lockfilePath = path.join(root, 'package-lock.json');
      const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
      lockfile.packages[approval.lockPath][field] = replacement;
      fs.writeFileSync(lockfilePath, JSON.stringify(lockfile));

      const result = inspectInstallScriptPolicy(root);
      assert.equal(result.ok, false, `${field} drift must fail closed`);
      assert.equal(result.failures.includes('Approved lifecycle lock metadata changed.'), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('package-tree symlinks and implicit install drift fail closed', () => {
  const root = createFixture();
  try {
    const symlinkPath = path.join(root, 'node_modules', 'unexpected-link');
    fs.symlinkSync('/tmp', symlinkPath);
    assert.equal(inspectInstallScriptPolicy(root).ok, false);
    fs.unlinkSync(symlinkPath);

    const nodeModulesPath = path.join(root, 'node_modules');
    const movedNodeModulesPath = path.join(root, 'node_modules-real');
    fs.renameSync(nodeModulesPath, movedNodeModulesPath);
    fs.symlinkSync(movedNodeModulesPath, nodeModulesPath);
    assert.equal(inspectInstallScriptPolicy(root).ok, false);
    fs.unlinkSync(nodeModulesPath);
    fs.renameSync(movedNodeModulesPath, nodeModulesPath);

    const approval = EXPECTED_INSTALL_SCRIPTS.find(item => item.name === 'electron-winstaller');
    const packageRoot = path.join(root, approval.lockPath);
    const manifestPath = path.join(packageRoot, 'package.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    // Removing the explicit approved installer must not enable npm's implicit rebuild.
    delete manifest.scripts.install;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(path.join(packageRoot, 'binding.gyp'), '{}');
    assert.equal(implicitInstallBehavior(packageRoot, manifest), 'node-gyp rebuild');
    const result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(
      result.failures.includes('Approved installed lifecycle script changed.'),
      true
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('binding.gyp introduces an unapproved implicit install even without declared scripts', () => {
  const root = createFixture();
  try {
    const packageRoot = path.join(root, 'node_modules', 'inert-fixture');
    fs.mkdirSync(packageRoot);
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'inert-fixture', version: '1.0.0',
    }));
    assert.equal(inspectInstallScriptPolicy(root).ok, true);
    fs.writeFileSync(path.join(packageRoot, 'binding.gyp'), '{}');
    const result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes('Unapproved installed lifecycle script.'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('untargeted registry prepare metadata is inert', () => {
  const root = createFixture();
  try {
    const approved = EXPECTED_INSTALL_SCRIPTS.find(item => item.name === 'electron-winstaller');
    const approvedManifestPath = path.join(root, approved.lockPath, 'package.json');
    const approvedManifest = JSON.parse(fs.readFileSync(approvedManifestPath, 'utf8'));
    approvedManifest.scripts.prepare = 'node unreviewed-prepare.js';
    fs.writeFileSync(approvedManifestPath, JSON.stringify(approvedManifest));

    let result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, true);

    const unapprovedLockPath = 'node_modules/unapproved-prepare';
    const lockfilePath = path.join(root, 'package-lock.json');
    const lockfile = JSON.parse(fs.readFileSync(lockfilePath, 'utf8'));
    lockfile.packages[unapprovedLockPath] = {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/unapproved-prepare/-/unapproved-prepare-1.0.0.tgz',
      integrity: 'sha512-unapproved',
    };
    fs.writeFileSync(lockfilePath, JSON.stringify(lockfile));
    const unapprovedManifestPath = path.join(root, unapprovedLockPath, 'package.json');
    fs.mkdirSync(path.dirname(unapprovedManifestPath), { recursive: true });
    fs.writeFileSync(unapprovedManifestPath, JSON.stringify({
      name: 'unapproved-prepare',
      version: '1.0.0',
      scripts: {
        prepare: 'node prepare.js',
        prepublish: 'node prepublish.js',
      },
    }));

    result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('root lifecycle hooks and substituted dependency executable links fail closed', () => {
  const root = createFixture();
  try {
    const rootManifestPath = path.join(root, 'package.json');
    const rootManifest = JSON.parse(fs.readFileSync(rootManifestPath, 'utf8'));
    rootManifest.scripts.prepare = 'node root-prepare.js';
    fs.writeFileSync(rootManifestPath, JSON.stringify(rootManifest));
    let result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes('Root package lifecycle scripts are not approved.'), true);

    delete rootManifest.scripts.prepare;
    fs.writeFileSync(rootManifestPath, JSON.stringify(rootManifest));
    const linkPath = path.join(root, 'node_modules', '.bin', 'node-gyp');
    fs.unlinkSync(linkPath);
    fs.symlinkSync('../electron-winstaller/package.json', linkPath);
    result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes('Approved dependency executable links changed.'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('every root lifecycle trigger and implicit binding.gyp install fails closed', () => {
  for (const lifecycleName of EXPECTED_ROOT_LIFECYCLE_NAMES) {
    const root = createFixture();
    try {
      const manifestPath = path.join(root, 'package.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.scripts[lifecycleName] = `node root-${lifecycleName}.js`;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const result = inspectInstallScriptPolicy(root);
      assert.equal(result.ok, false, lifecycleName);
      assert.equal(
        result.failures.includes('Root package lifecycle scripts are not approved.'),
        true,
        lifecycleName
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  const root = createFixture();
  try {
    fs.writeFileSync(path.join(root, 'binding.gyp'), '{}');
    const result = inspectInstallScriptPolicy(root);
    assert.equal(result.ok, false);
    assert.equal(result.failures.includes('Root package lifecycle scripts are not approved.'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('build-tool path shadowing and missing approved shims fail closed', () => {
  const mutations = [
    root => fs.symlinkSync('../node-gyp/bin/node-gyp.js', path.join(root, 'node_modules', '.bin', 'node')),
    root => fs.rmSync(path.join(root, 'node_modules', '.bin', 'node-gyp')),
    root => {
      const binRoot = path.join(root, 'node_modules', '.bin');
      const movedBinRoot = path.join(root, 'node_modules', '.bin-authenticated');
      fs.renameSync(binRoot, movedBinRoot);
      fs.symlinkSync('.bin-authenticated', binRoot);
    },
  ];

  for (const mutate of mutations) {
    const root = createFixture();
    try {
      mutate(root);
      const result = inspectInstallScriptPolicy(root);
      assert.equal(result.ok, false);
      assert.equal(
        result.failures.includes('Approved dependency executable links changed.'),
        true
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
