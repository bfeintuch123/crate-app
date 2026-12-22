'use strict';

// Illustrator and InDesign report every placed link of every open document,
// every ten seconds. These run the real refresh against a real project store.
const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openWatcher } = require('../scripts/mac-cpu/watch');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function open(t, build) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-live-links-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const folder = path.join(home, 'Desktop', 'Synthetic');
  for (const dir of [path.join(folder, 'links'), path.join(home, 'Documents'), path.join(home, 'Downloads')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const write = (name, bytes = `bytes of ${name}`) => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, bytes);
    return file;
  };
  const row = (file, origin = 'manual-browse') => ({
    path: file, name: path.basename(file), ext: path.extname(file), source: origin, addedAt: 1,
  });
  const { files, project = {}, ...rest } = build({ folder, write, row });
  const watcher = openWatcher(source, { home, files, added: [] }, path.join(root, 'store'));
  t.after(() => watcher.close());
  watcher.update({ ...watcher.project(), ...project });
  return { folder, watcher, ...rest };
}

// What the InDesign and Illustrator readers report for a document and a link.
const reported = (app, document, modified) => ({
  document: {
    filePath: document, source: 'app-opened', appFamily: app, sourceDocumentPath: document,
    observerMethod: app === 'indesign' ? 'indesign-live-applescript' : 'illustrator-active-session',
    evidenceStrength: 'structured-app-document', documentModified: modified, savedEvidence: !modified,
    filesystemSaved: !modified, allowDirect: !modified, forcePending: modified, requiresSave: modified,
  },
  link: file => ({
    filePath: file, source: app === 'indesign' ? 'indd-poll' : 'ai-linked', appFamily: app,
    observerMethod: app === 'indesign' ? 'indesign-live-applescript' : 'illustrator-active-session',
    evidenceStrength: 'structured-app-link', sourceDocumentPath: document, relationshipSourcePath: document,
    documentModified: modified, savedEvidence: !modified, filesystemSaved: !modified, allowDirect: !modified,
    requiresSave: modified,
  }),
});

const LINKS = 30;
const ROWS = 200;
for (const [name, app, inProject, modified, ext, excluded] of [
  ['links already in the project', 'indesign', true, false, '.png', 0],
  ['Illustrator links already in the project', 'illustrator', true, false, '.png', 0],
  ['new links of a saved document', 'indesign', false, false, '.png', 0],
  ['new links of an unsaved document', 'indesign', false, true, '.png', 0],
  ['placed Photoshop files', 'indesign', true, false, '.psd', 0],
  ['a project with excluded images', 'indesign', true, false, '.png', 20],
]) {
  test(`live links: ${name} do not look up the whole project once per link`, async t => {
    const { watcher, document, links, rows } = open(t, ({ write, row }) => {
      const document = write(app === 'indesign' ? 'layout.indd' : 'art.ai');
      const images = Array.from({ length: ROWS }, (_, n) => write(`${n}${n < LINKS ? ext : '.png'}`));
      const links = inProject ? images.slice(0, LINKS)
        : Array.from({ length: LINKS }, (_, n) => write(`links/new-${n}.png`));
      return { document, links, rows: [document, ...images], files: [document, ...images].map(file => row(file)),
        project: { excludedAssetKeys: images.slice(ROWS - excluded) } };
    });
    const { document: opened, link } = reported(app, document, modified);
    const records = [opened, ...links.map(link)];

    for (const pass of ['first', 'second', 'third']) {
      const before = watcher.counts().realpaths;
      const revision = watcher.revision();
      const result = await watcher.liveLinks(records);
      const lookups = watcher.counts().realpaths - before;
      // A few walks over the rows, plus a few lookups per link. One walk per
      // link would be 6,000 or more.
      assert.ok(lookups <= 8 * ROWS + 20 * LINKS, `${pass} check made ${lookups} lookups`);
      // The second check of a new link still notes that it was accepted.
      if (pass === 'third' && !modified) {
        assert.equal(result.changed, false);
        assert.equal(watcher.revision(), revision, 'an unchanged check stores nothing');
      }
      const project = watcher.project();
      const added = inProject ? [] : links;
      assert.deepEqual(project.files.map(file => file.path), modified ? rows : [...rows, ...added]);
      assert.deepEqual(project.pendingFiles.map(file => file.path), modified ? added : []);
    }
  });
}

// These report links without their document: a reported document makes an
// earlier step read and store the project before the links are matched.
test('live links: a link moved during a file read is matched by where it points now', async t => {
  const { watcher, document, alias, moved, excluded, checked } = open(t, ({ folder, write, row }) => {
    const document = write('layout.indd');
    const original = write('links/original.png');
    const alias = path.join(folder, 'alias.png');
    fs.symlinkSync(original, alias);
    const excluded = write('excluded.png');
    return { document, alias, excluded, moved: write('links/moved.png'), checked: write('links/checked.png'),
      files: [row(document), row(alias), row(excluded)], project: { excludedAssetKeys: [excluded] } };
  });
  const { link } = reported('indesign', document, false);
  const realLstat = fs.lstatSync;
  let reads = 0;
  // An excluded image makes each new link's contents be read. Repoint the
  // project's alias at that moment, after its old target was looked up.
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (file === checked && reads++ === 0) {
      fs.unlinkSync(alias);
      fs.symlinkSync(moved, alias);
    }
    return realLstat(file, options);
  });
  await watcher.liveLinks([link(checked), link(moved)]);
  assert.ok(reads > 0);
  assert.deepEqual(watcher.project().files.map(file => file.path), [document, alias, excluded, checked],
    'the alias already is the moved file');
});

test('live links: a copy of an excluded image stays out while that image is in the project', async t => {
  const same = 'the same picture';
  const { watcher, document, excluded, fresh, copy } = open(t, ({ write, row }) => {
    const document = write('layout.indd');
    const excluded = write('picture.png', same);
    return { document, excluded, fresh: write('links/fresh.png'), copy: write('links/copy.png', same),
      files: [row(document), row(excluded)], project: { excludedAssetKeys: [excluded] } };
  });
  const { link } = reported('indesign', document, false);
  await watcher.liveLinks([link(copy), link(fresh)]);
  assert.deepEqual(watcher.project().files.map(file => file.path), [document, excluded, fresh]);
});

test('live links: links are checked against the rows left after stored duplicates merge', async t => {
  const same = 'the same picture';
  const { watcher, document, kept, fresh, copy } = open(t, ({ write, row }) => {
    const document = write('layout.indd');
    // Two stored copies of one extracted picture, the second one excluded.
    // Adding the first link merges them and drops the excluded row.
    const kept = write('picture.png', same);
    const excluded = write('links/picture.png', same);
    return { document, kept, fresh: write('links/fresh.png'), copy: write('links/copy.png', same),
      files: [row(document), row(kept, 'embedded-media'), row(excluded, 'embedded-media')],
      project: { excludedAssetKeys: [excluded] } };
  });
  const { link } = reported('indesign', document, false);
  await watcher.liveLinks([link(fresh), link(copy)]);
  assert.deepEqual(watcher.project().files.map(file => file.path), [document, kept, fresh, copy]);
});
