'use strict';

// Illustrator and InDesign report every placed link of every open document,
// every ten seconds. These run the real refresh against a real project store.
const test = require('node:test');
const assert = require('./bounded-assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { openWatcher } = require('../scripts/mac-cpu/watch');

const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function open(t, build, read = source) {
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
  const watcher = openWatcher(read, { home, files, added: [] }, path.join(root, 'store'));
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
for (const [name, app, inProject, modified, ext, excluded, missing = 0] of [
  ['links already in the project', 'indesign', true, false, '.png', 0],
  ['Illustrator links already in the project', 'illustrator', true, false, '.png', 0],
  ['new links of a saved document', 'indesign', false, false, '.png', 0],
  ['new links of an unsaved document', 'indesign', false, true, '.png', 0],
  ['placed Photoshop files', 'indesign', true, false, '.psd', 0],
  ['a project with excluded images', 'indesign', true, false, '.png', 20],
  ['a project with missing files', 'indesign', true, false, '.png', 0, 160],
  ['an Illustrator project with missing files', 'illustrator', true, false, '.png', 0, 160],
  ['new links in a project with missing files', 'indesign', false, false, '.png', 0, 160],
]) {
  test(`live links: ${name} do not look up the whole project once per link`, async t => {
    const { watcher, document, links, rows } = open(t, ({ write, row }) => {
      const document = write(app === 'indesign' ? 'layout.indd' : 'art.ai');
      const images = Array.from({ length: ROWS }, (_, n) => write(`${n}${n < LINKS ? ext : '.png'}`));
      const links = inProject ? images.slice(0, LINKS)
        : Array.from({ length: LINKS }, (_, n) => write(`links/new-${n}.png`));
      for (const image of images.slice(ROWS - missing)) fs.unlinkSync(image);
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
// One link is checked by itself, several together: each drops old lookups its own way.
for (const others of [1, 0]) {
  test(`live links: a link moved during a file read is matched by where it points now (${others + 1} links)`, async t => {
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
    const links = [checked, moved].slice(1 - others);
    const realLstat = fs.lstatSync;
    let reads = 0;
    // An excluded image makes each new link's contents be read. Repoint the
    // project's alias at that moment, after its old target was looked up.
    t.mock.method(fs, 'lstatSync', (file, options) => {
      if (file === links[0] && reads++ === 0) {
        fs.unlinkSync(alias);
        fs.symlinkSync(moved, alias);
      }
      return realLstat(file, options);
    });
    await watcher.liveLinks(links.map(link));
    assert.ok(reads > 0);
    assert.deepEqual(watcher.project().files.map(file => file.path), [document, alias, excluded, ...links.slice(0, others)],
      'the alias already is the moved file');
  });
}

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

// A document replaced by another one makes Crate read both documents, once
// before the links are matched and again when a new document is added.
// While it reads the current one, the project's alias is pointed elsewhere.
function openReplaced(t, ext) {
  const opened = open(t, ({ folder, write, row }) => {
    const replaced = write('old.indd');
    const current = write('current.indd');
    const original = write(`links/original${ext}`);
    const moved = write(`links/moved${ext}`);
    const alias = path.join(folder, `alias${ext}`);
    fs.symlinkSync(original, alias);
    return { replaced, current, moved, alias, files: [row(replaced), row(current), row(alias)] };
  });
  const { watcher, replaced, current } = opened;
  const hash = text => createHash('sha256').update(text).digest('hex');
  const [from, to, pair] = [watcher.sourceKey({ path: replaced }), watcher.sourceKey({ path: current }), hash('pair')];
  watcher.update({
    ...watcher.project(),
    workingSourceSelections: { [from]: { state: 'excluded', reason: 'continuation-replaced', pairIdentity: pair, revision: 1 } },
    workingSourceContinuations: { version: 1, pairs: { [pair]: {
      version: 1, revision: 1, evidenceIdentity: hash('evidence'), classification: 'owner-selected',
      predecessorKey: from, predecessorIdentity: hash('from'), successorKey: to, successorIdentity: hash('to'),
      decision: { authority: 'owner-choice', choice: 'replace', successorSelectionRevision: 1, predecessorSelectionRevision: 1 },
    } } },
  });
  return moveAliasDuringRead(t, opened, current);
}

function moveAliasDuringRead(t, opened, document) {
  const realLstat = fs.lstatSync;
  const state = { ...opened, reads: 0 };
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (file === document && state.reads++ === 0) {
      fs.unlinkSync(opened.alias);
      fs.symlinkSync(opened.moved, opened.alias);
    }
    return realLstat(file, options);
  });
  return state;
}

for (const modified of [false, true]) {
  test(`live links: a link moved while the ${modified ? 'unsaved' : 'saved'} project's documents are read is not added twice`, async t => {
    const state = openReplaced(t, '.png');
    const { link } = reported('indesign', state.current, modified);
    const result = await state.watcher.liveLinks([link(state.moved)]);
    assert.ok(state.reads > 0);
    assert.equal(result.stagedCount, 0);
    const project = state.watcher.project();
    assert.deepEqual(project.files.map(file => file.path), [state.replaced, state.current, state.alias]);
    assert.deepEqual(project.pendingFiles, []);
  });
}

test('live links: a new document that the project already has through a moved alias is stored once', async t => {
  const state = openReplaced(t, '.indd');
  await state.watcher.liveLinks([reported('indesign', state.moved, false).document]);
  assert.ok(state.reads > 0);
  assert.deepEqual(state.watcher.project().files.map(file => file.path), [state.replaced, state.current, state.alias]);
});

test('live links: an Illustrator document open before Watch stays out when its alias moves during the reads', async t => {
  const opened = open(t, ({ folder, write, row }) => {
    const earlier = write('links/earlier.ai');
    const moved = write('links/moved.ai');
    const added = write('added.ai');
    const alias = path.join(folder, 'alias.ai');
    fs.symlinkSync(earlier, alias);
    return { earlier, moved, added, alias, files: [row(alias)] };
  });
  opened.watcher.illustratorDocuments({ before: [opened.earlier], after: [opened.added] });
  const state = moveAliasDuringRead(t, opened, opened.added);
  await state.watcher.liveLinks([state.earlier, state.added].map(file => reported('illustrator', file, false).document));
  assert.ok(state.reads > 0);
  const project = state.watcher.project();
  assert.deepEqual(project.files.map(file => file.path), [state.alias, state.added]);
  assert.deepEqual(project.pendingFiles, []);
});

// The project's row is an alias to a file that is missing when a check starts.
function openMissing(t, excludes) {
  return open(t, ({ folder, write, row }) => {
    const document = write('layout.indd');
    const other = write('other.png');
    const missing = path.join(folder, 'links', 'missing.png');
    const alias = path.join(folder, 'alias.png');
    fs.symlinkSync(missing, alias);
    return { document, other, missing, alias, added: write('links/added.png'),
      files: [row(document), row(alias), row(other)], project: { excludedAssetKeys: excludes ? [other] : [] } };
  });
}

for (const others of [1, 0]) {
  test(`live links: a missing file that comes back during a file read is matched in the same check (${others + 1} links)`, async t => {
    const { watcher, document, other, missing, alias, added } = openMissing(t, true);
    const found = path.join(path.dirname(missing), 'found.png');
    fs.writeFileSync(found, 'back again');
    const { link } = reported('indesign', document, false);
    const links = [added, found].slice(1 - others);
    const realLstat = fs.lstatSync;
    let reads = 0;
    // The excluded image makes each new link's contents be read.
    t.mock.method(fs, 'lstatSync', (file, options) => {
      if (file === links[0] && reads++ === 0) fs.symlinkSync(found, missing);
      return realLstat(file, options);
    });
    await watcher.liveLinks(links.map(link));
    assert.ok(reads > 0);
    assert.deepEqual(watcher.project().files.map(file => file.path), [document, alias, other, ...links.slice(0, others)]);
    assert.deepEqual(watcher.project().pendingFiles, []);
  });
}

test('live links: a missing file that comes back between two checks is matched in the next one', async t => {
  const { watcher, document, other, missing, alias, added } = openMissing(t, false);
  const { link } = reported('indesign', document, false);
  await watcher.liveLinks([link(added)]);
  fs.writeFileSync(missing, 'back again');
  await watcher.liveLinks([link(added), link(missing)]);
  assert.deepEqual(watcher.project().files.map(file => file.path), [document, alias, other, added]);
  assert.deepEqual(watcher.project().pendingFiles, []);
});

test('live links: a lookup that fails once is tried again before a link is matched', async t => {
  const { watcher, document, other, missing, alias } = openMissing(t, false);
  fs.writeFileSync(missing, 'there all along');
  const { link } = reported('indesign', document, false);
  const realpath = fs.realpathSync.native;
  let calls = 0;
  t.mock.method(fs.realpathSync, 'native', (file, ...args) => {
    if (file === alias && ++calls === 1) throw Object.assign(new Error('momentary'), { code: 'ENOENT' });
    return realpath(file, ...args);
  });
  await watcher.liveLinks([link(missing)]);
  assert.ok(calls >= 2);
  assert.deepEqual(watcher.project().files.map(file => file.path), [document, alias, other]);
  assert.deepEqual(watcher.project().pendingFiles, []);
});

// Calls `onLook` after each look at a file, with whether it was missing. A look
// is a full lookup, or only a plain check for a file that is still missing.
function looks(t, file, onLook = () => {}) {
  const { realpathSync: { native: realpath }, lstatSync } = fs;
  let count = 0;
  t.mock.method(fs.realpathSync, 'native', (asked, ...args) => {
    if (asked !== file) return realpath(asked, ...args);
    let missing = true;
    try {
      const found = realpath(asked, ...args);
      missing = false;
      return found;
    } finally { onLook(++count, missing); }
  });
  t.mock.method(fs, 'lstatSync', (asked, options) => {
    const stat = lstatSync(asked, options);
    if (asked === file && options?.throwIfNoEntry === false && !stat) onLook(++count, true);
    return stat;
  });
  return () => count;
}

// These bring a missing file back during a check. What is stored must match a
// check where the file was there all along: the next one would not repair it.
for (const app of ['indesign', 'illustrator']) {
  for (const modified of [false, true]) {
    test(`live links: a missing ${app} file that comes back during a check is not added twice (${modified ? 'unsaved' : 'saved'})`, async t => {
      // The link is looked up afresh each time, and always before the save.
      const checkTwice = async returnsAt => {
        const { watcher, document, missing, alias, target } = open(t, ({ folder, write, row }) => {
          const document = write(app === 'indesign' ? 'layout.indd' : 'art.ai');
          const missing = path.join(folder, 'links', 'mount.png');
          const alias = path.join(folder, 'alias.png');
          fs.symlinkSync(missing, alias);
          return { document, missing, alias, target: write('links/target.png'), files: [row(document), row(alias)] };
        });
        if (app === 'illustrator') watcher.illustratorDocuments({ before: [], after: [document] });
        const { document: opened, link } = reported(app, document, modified);
        const back = () => fs.symlinkSync(target, missing);
        if (!returnsAt) back();
        const count = looks(t, target, n => { if (n === returnsAt) back(); });
        const records = [opened, { ...link(target), forcePending: modified }];
        await watcher.liveLinks(records);
        const looked = count();
        for (let check = 0; check < 2; check++) {
          const project = watcher.project();
          assert.deepEqual(project.files.map(file => file.path), [document, alias], `back at lookup ${returnsAt}`);
          assert.deepEqual(project.pendingFiles.map(file => file.path), [], `back at lookup ${returnsAt}`);
          await watcher.liveLinks(records);
        }
        t.mock.restoreAll();
        assert.equal(watcher.counts().errors, 0);
        return looked;
      };
      const all = await checkTwice(0);
      assert.ok(all > 1);
      for (let n = 1; n <= all; n++) await checkTwice(n);
    });
  }
}

test('live links: a missing file that comes back during a check does not cost another file its place', async t => {
  for (const failures of [1, 2]) {
    const { watcher, document, missing, alias, other, added } = open(t, ({ folder, write, row }) => {
      const document = write('layout.indd');
      const missing = path.join(folder, 'links', 'photo.png');
      const alias = path.join(folder, 'Logo.png');
      fs.symlinkSync(missing, alias);
      // Only a case-sensitive volume can hold both names.
      const other = path.join(folder, 'logo.png');
      const separate = !fs.lstatSync(other, { throwIfNoEntry: false });
      if (separate) fs.writeFileSync(other, 'another file');
      return { document, missing, alias, other: separate && other, added: write('links/added.png'),
        files: [document, alias, ...(separate ? [other] : [])].map(file => row(file)) };
    });
    if (!other) return t.skip('this volume ignores upper and lower case');
    const { link } = reported('indesign', document, false);
    const count = looks(t, alias, n => { if (n === failures) fs.writeFileSync(missing, 'back again'); });
    await watcher.liveLinks([link(added)]);
    assert.ok(count() > failures);
    t.mock.restoreAll();
    assert.deepEqual(watcher.project().files.map(file => file.path), [document, alias, other, added]);
    assert.deepEqual(watcher.project().pendingFiles, []);
  }
});

test('live links: a missing file that comes back and vanishes again does not cost another file its place', async t => {
  const { watcher, document, missing, alias, other, first, second } = open(t, ({ folder, write, row }) => {
    const document = write('layout.indd');
    const missing = path.join(folder, 'links', 'photo.png');
    const alias = path.join(folder, 'Logo.png');
    fs.symlinkSync(missing, alias);
    // Only a case-sensitive volume can hold both names.
    const other = path.join(folder, 'logo.png');
    const separate = !fs.lstatSync(other, { throwIfNoEntry: false });
    if (separate) fs.writeFileSync(other, 'another file');
    return { document, missing, alias, other: separate && other, first: write('links/first.png'), second: write('links/second.png'),
      files: [document, alias, ...(separate ? [other] : [])].map(file => row(file)) };
  });
  if (!other) return t.skip('this volume ignores upper and lower case');
  const { link } = reported('indesign', document, false);
  let back = false, gone = false;
  looks(t, alias, n => { if (n === 2) { fs.writeFileSync(missing, 'back again'); back = true; } });
  looks(t, second, () => { if (back && !gone) { fs.unlinkSync(missing); gone = true; } });
  await watcher.liveLinks([link(first), link(second)]);
  t.mock.restoreAll();
  assert.ok(gone);
  fs.writeFileSync(missing, 'back for good');
  for (let check = 0; check < 2; check++) {
    assert.deepEqual(watcher.project().files.map(file => file.path), [document, alias, other, first, second]);
    assert.deepEqual(watcher.project().pendingFiles, []);
    await watcher.liveLinks([link(first), link(second)]);
  }
});

// Two project files sit in a folder that is replaced during the check. Before,
// the first is missing and the second leads to x. After, the first leads to
// `returned` and the second to y. The replacement comes with the check's last
// look at a new file, when every row has been looked up.
async function replaceFolder(t, { kind, ext, returned, reports, project }) {
  const setUp = () => {
    const state = open(t, ({ folder, write, row }) => {
      const [before, after, current, next] = ['before', 'after', 'current', 'next'].map(name => path.join(folder, name));
      for (const dir of [before, after]) fs.mkdirSync(dir);
      const [x, y] = [write(`x${ext}`), write(`y${ext}`)];
      fs.symlinkSync(x, path.join(before, `second${ext}`));
      fs.symlinkSync(returned === 'x' ? x : write(returned + ext), path.join(after, `first${ext}`));
      fs.symlinkSync(y, path.join(after, `second${ext}`));
      fs.symlinkSync(before, current);
      fs.symlinkSync(after, next);
      const rows = [path.join(current, `first${ext}`), path.join(current, `second${ext}`)];
      const document = write('layout.indd'); // The new file counts because it is next to this one.
      const other = path.join(folder, `other-name${ext}`);
      fs.symlinkSync(rows[1], other);
      return { rows, document, other, current, next, added: write('added.png'),
        files: [document, ...rows].map(file => row(file)), project: project?.(rows) };
    });
    const { watcher, added, other } = state;
    const files = reports ? [other, added] : [added];
    const { link } = reported('indesign', null, true);
    const check = kind === 'live link'
      ? () => watcher.liveLinks(files.map(file => ({ ...link(file), forcePending: true, evidenceReason: 'app-live-evidence' })))
      : () => watcher[kind]();
    return { ...state, check, async start() {
      watcher.openPaths.length = 0;
      if (kind === 'spotlight') await watcher.inventory(); // Establish that a design application is running.
      watcher.openPaths.push(...files);
    } };
  };
  const still = setUp();
  await still.start();
  const total = looks(t, still.added);
  await still.check();
  const last = total();
  t.mock.restoreAll();
  assert.deepEqual(still.watcher.project().pendingFiles.map(file => file.path), [still.added]);

  const state = setUp();
  await state.start();
  let replaced = false;
  looks(t, state.added, n => {
    if (n === last) { fs.renameSync(state.next, state.current); replaced = true; }
  });
  await state.check();
  t.mock.restoreAll();
  assert.ok(replaced);
  for (let check = 0; check < 2; check++) {
    const stored = state.watcher.project();
    assert.deepEqual(stored.files.map(file => file.path), [state.document, ...state.rows]);
    assert.deepEqual(stored.pendingFiles.map(file => file.path), [state.added]);
    if (project) assert.deepEqual(stored.workingSourceRelationshipHolds, project(state.rows).workingSourceRelationshipHolds);
    await state.check();
  }
  assert.equal(state.watcher.counts().errors, 0);
}

for (const kind of ['inventory', 'spotlight', 'live link']) {
  test(`${kind} check: a folder replaced during the check does not cost a file its place`, t =>
    replaceFolder(t, { kind, ext: '.png', returned: 'x' }));

  test(`${kind} check: a folder replaced during the check does not cost a Photoshop file its hold`, t =>
    replaceFolder(t, { kind, ext: '.psd', returned: 'x', project: rows => ({
      workingSourceRelationshipHolds: [{ reason: 'psd-extraction-receipt-unverified', sourcePath: rows[1] }] }) }));

  test(`${kind} check: a folder replaced during the check does not add a file it already has`, t =>
    replaceFolder(t, { kind, ext: '.png', returned: 'z', reports: true }));
}

// macOS follows a link to `part/../target` or `target/` even when that part of
// it is a file. Linux refuses. Give Linux the macOS answer, so that both test it.
function followLikeMacOS(t) {
  if (process.platform === 'darwin') return;
  const realpath = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', (asked, ...args) => {
    try { return realpath(asked, ...args); } catch (error) {
      let link;
      if (error.code === 'ENOTDIR') try { link = fs.readlinkSync(asked); } catch {}
      if (!link) throw error;
      return realpath(path.resolve(path.dirname(asked), link), ...args);
    }
  });
}

// main.js without the plain check: each look at a missing file is a full lookup.
function alwaysInFull(file) {
  const text = source(file);
  if (file !== 'main.js') return text;
  const without = text.replace(/\n  if \(known\b.*\) \{\n(?: {4}.*\n)+  \}\n/, '\n');
  assert.notEqual(without, text);
  return without;
}

// One of the project's files is a link that cannot be followed when a check
// starts. After look `after` at it, a file appears and macOS can follow the
// link, while the system still reports an error for its path.
async function linkComesBack(t, { kind, to, hold, after }, read) {
  const ext = hold ? '.psd' : '.png';
  const { watcher, document, alias, other, target, added, appear } = open(t, ({ folder, write, row }) => {
    const document = write(kind === 'illustrator' ? 'art.ai' : 'layout.indd');
    const [alias, part, target] = [path.join(folder, `Logo${ext}`), path.join(folder, 'part'), write(`target${ext}`)];
    const link = () => fs.symlinkSync(to.replace('target', `target${ext}`), alias);
    if (to !== 'target/') link();
    // Only a case-sensitive volume can hold both names.
    const other = hold && write(`logo${ext}`);
    return { document, alias, other, target, added: write('added.png'),
      appear: to === 'target/' ? link : () => fs.writeFileSync(part, 'a file, not a folder'),
      files: [document, alias, ...(hold ? [other] : [])].map(file => row(file)),
      project: hold ? { workingSourceRelationshipHolds: [{ reason: 'psd-extraction-receipt-unverified', sourcePath: other }] } : {} };
  }, read);
  const files = [hold ? added : target];
  const live = kind === 'indesign' || kind === 'illustrator';
  if (kind === 'illustrator') watcher.illustratorDocuments({ before: [], after: [document] });
  watcher.openPaths.length = 0;
  if (kind === 'spotlight') await watcher.inventory(); // Establish that a design application is running.
  watcher.openPaths.push(...files);
  const check = () => live ? watcher.liveLinks(files.map(reported(kind, document, false).link)) : watcher[kind]();
  followLikeMacOS(t);
  const count = looks(t, alias, n => { if (n === after) appear(); });
  const stored = [];
  let total;
  for (let poll = 0; poll < 2; poll++) {
    const result = await check();
    total ??= count();
    const project = watcher.project();
    stored.push({ files: project.files.map(file => file.name), pending: project.pendingFiles.map(file => file.name),
      holds: (project.workingSourceRelationshipHolds || []).map(({ sourcePath }) => path.basename(sourcePath)),
      reasons: Object.values(project.liveEvidenceLedger?.candidates || {}).map(({ latest }) => latest.reason),
      changed: result?.changed, staged: result?.stagedCount, revision: watcher.revision() });
  }
  let followed = false;
  if (after) {
    assert.throws(() => fs.statSync(alias), { code: 'ENOTDIR' });
    try { followed = fs.realpathSync.native(alias) === target; } catch {}
  }
  t.mock.restoreAll();
  assert.equal(watcher.counts().errors, 0);
  return { stored, total, followed };
}

const ignoresCase = () => fs.existsSync(__filename.toUpperCase());
for (const to of ['part/../target', 'target/']) {
  for (const hold of [false, true]) {
    test(`live links: a link to ${to} that macOS can follow again ${hold ? 'does not cost another file its place and hold' : 'is not added twice'}`, async t => {
      if (hold && ignoresCase()) return t.skip('this volume ignores upper and lower case');
      const when = { kind: 'indesign', to, hold, after: 1 };
      const full = await linkComesBack(t, when, alwaysInFull);
      const now = await linkComesBack(t, when);
      t.diagnostic(`${process.platform} follows the link: ${now.followed}`);
      assert.deepEqual(now.stored, full.stored);
      if (process.platform !== 'darwin') assert.ok(now.followed);
      if (!now.followed) return;
      for (const { files, pending, holds } of now.stored) {
        assert.deepEqual(files, hold ? ['layout.indd', 'Logo.psd', 'logo.psd', 'added.png'] : ['layout.indd', 'Logo.png']);
        assert.deepEqual(pending, []);
        assert.deepEqual(holds, hold ? ['logo.psd'] : []);
      }
    });
  }
}

for (const kind of ['inventory', 'spotlight', 'indesign', 'illustrator']) {
  test(`${kind} check: a link that macOS can follow again at any look is stored as after full lookups`, async t => {
    if (ignoresCase()) return t.skip('this volume ignores upper and lower case');
    const when = { kind, to: 'part/../target', hold: true };
    const { total } = await linkComesBack(t, { ...when, after: 0 }, alwaysInFull);
    assert.ok(total > 1);
    for (let after = 1; after <= total; after++) {
      const full = await linkComesBack(t, { ...when, after }, alwaysInFull);
      const now = await linkComesBack(t, { ...when, after });
      assert.deepEqual(now, full, `back after look ${after}`);
    }
  });
}

test('a file that was missing is always looked for again, and gets the answer of a full lookup', t => {
  const text = source('main.js');
  const start = text.indexOf('function normalizeTrackedFilePath(');
  const load = () => vm.runInNewContext(`(${text.slice(start, text.indexOf('\n}\n', start) + 2)})`, { fs, path, Map });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-missing-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = name => path.join(root, name);
  fs.mkdirSync(at('real'));
  fs.writeFileSync(at('real/file.png'), 'file');
  const [normalize, fresh] = [load(), load()];
  const remembered = new Map();
  const names = { missing: 'Folder/file.png', alias: 'Alias.png', loop: 'Loop.png', climb: 'Climb.png', slash: 'Slash.png' };
  fs.symlinkSync(at('target.png'), at(names.alias));
  fs.symlinkSync(at(names.loop), at(names.loop));
  fs.symlinkSync('part/../target.png', at(names.climb));
  followLikeMacOS(t);
  const full = t.mock.method(fs.realpathSync, 'native');
  const plain = t.mock.method(fs, 'lstatSync');
  const check = (expected, step) => {
    for (const [kind, name] of Object.entries(names)) {
      for (let look = 0; look < 2; look++) {
        const answer = normalize(at(name), remembered);
        assert.equal(answer, fresh(at(name)), `${kind} ${step}`);
        // Whether macOS follows these two is up to macOS. Both answers must agree.
        if (process.platform === 'darwin' && (kind === 'climb' || kind === 'slash')) continue;
        assert.equal(answer, at(expected[kind] || name).toLowerCase(), `${kind} ${step}`);
      }
    }
  };
  check({}, 'missing');
  // Only a missing file gets a plain check. A link loop is a different error.
  const checks = name => plain.mock.calls.filter(call => call.arguments[0] === at(name)).length;
  assert.deepEqual([checks(names.missing), checks(names.loop)], [1, 0]);
  // A file takes the place of a folder, which is a different error.
  fs.writeFileSync(at('Folder'), 'not a folder');
  fs.writeFileSync(at('part'), 'not a folder');
  fs.writeFileSync(at('target.png'), 'back');
  fs.symlinkSync('target.png/', at(names.slash));
  const back = { alias: 'target.png', climb: 'target.png', slash: 'target.png' };
  check(back, 'after the target came back');
  assert.equal(checks(names.missing), 2, 'one plain check found the different error, and no more followed');
  fs.unlinkSync(at('Folder'));
  check(back, 'missing again');
  fs.symlinkSync(at('real'), at('Folder'));
  fs.unlinkSync(at(names.loop));
  fs.symlinkSync(at('real/file.png'), at(names.loop));
  check({ ...back, missing: 'real/file.png', loop: 'real/file.png' }, 'all back');

  // While a file stays missing, only the first look is a full lookup.
  const before = full.mock.callCount();
  for (let look = 0; look < 5; look++) normalize(at('gone.png'), remembered);
  assert.equal(full.mock.callCount() - before, 1);

  // Inside withRealpathTurnMemo the answer is noted there, as for any other file.
  normalize.turnMemo = new Map();
  assert.equal(normalize(at('gone.png'), remembered), at('gone.png').toLowerCase());
  assert.ok(normalize.turnMemo.has(at('gone.png')));
});
