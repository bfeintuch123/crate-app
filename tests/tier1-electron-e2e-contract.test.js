'use strict';

const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PSDParser } = require('../parsers/psd');
const {
  createTier1Fixture,
  verifyTier1PackageOutput,
  cleanupTier1Fixture,
} = require('./tier1-e2e-fixture');

const fixtureHelperPath = path.join(__dirname, 'tier1-e2e-fixture.js');
const electronHarnessPath = path.join(__dirname, 'tier1-electron-e2e.js');

test('Tier 1 real-Electron E2E harness and fixture builder parse cleanly without production changes', () => {
  const fixtureSrc = fs.readFileSync(fixtureHelperPath, 'utf8');
  const harnessSrc = fs.readFileSync(electronHarnessPath, 'utf8');

  assert.doesNotThrow(() => new vm.Script(fixtureSrc, { filename: 'tests/tier1-e2e-fixture.js' }));
  assert.doesNotThrow(() => new vm.Script(harnessSrc, { filename: 'tests/tier1-electron-e2e.js' }));

  assert.match(harnessSrc, /require\('\.\.\/main\.js'\)/u);
  assert.match(harnessSrc, /app\.setPath\('userData', fixture\.userDataDir\)/u);
  assert.match(harnessSrc, /cleanupTier1Fixture\(fixture\)/u);
  assert.match(harnessSrc, /show: false, focusable: false/u);
});

test('Tier 1 synthetic golden PSD fixture is parsed by real PSDParser and cleans up completely', async () => {
  const fixture = createTier1Fixture();
  try {
    assert.equal(fs.existsSync(fixture.psdPath), true);
    assert.equal(fs.existsSync(fixture.heroPath), true);

    const parser = new PSDParser();
    const assets = await parser.extractAssets(fixture.psdPath);
    const linkedPaths = assets.map(item => item.path);
    assert.equal(
      linkedPaths.some(p => path.basename(p) === 'Hero.png'),
      true,
      `Expected PSDParser to extract external Hero.png, got: ${JSON.stringify(linkedPaths)}`
    );

    // Simulate a valid packaged folder and confirm verifier enforces hashes, provenance, and leak guards.
    const simPkg = path.join(fixture.packageOutDir, 'Tier1_Smoke_2026-12-01');
    fs.mkdirSync(path.join(simPkg, 'Crate Diagnostics'), { recursive: true });
    fs.copyFileSync(fixture.psdPath, path.join(simPkg, 'Brand_Hero.psd'));
    fs.copyFileSync(fixture.heroPath, path.join(simPkg, 'Hero.png'));
    fs.writeFileSync(
      path.join(simPkg, 'embedded-badge.png'),
      require('./tier1-e2e-fixture').TINY_PNG_EMBEDDED
    );
    fs.writeFileSync(
      path.join(simPkg, 'Crate Diagnostics', 'crate-provenance.json'),
      JSON.stringify({ nodes: [{ id: 'n1' }], edges: [{ id: 'e1' }] })
    );

    const verified = verifyTier1PackageOutput(simPkg, fixture);
    assert.equal(verified.fileCount, 4);
    assert.equal(verified.diagnosticsNodeCount, 1);
    assert.equal(verified.diagnosticsEdgeCount, 1);

    // Forbidden package-root crate-provenance.json must fail closed.
    fs.writeFileSync(path.join(simPkg, 'crate-provenance.json'), '{}');
    assert.throws(() => verifyTier1PackageOutput(simPkg, fixture), /package-root crate-provenance\.json/iu);
    fs.unlinkSync(path.join(simPkg, 'crate-provenance.json'));
  } finally {
    cleanupTier1Fixture(fixture);
  }
  assert.equal(fs.existsSync(fixture.rootDir), false);
});
