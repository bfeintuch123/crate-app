'use strict';

// PR 3B: the native FSEvents stream and the last-used evidence it carries.
//
// Four layers, each with the production code of that layer:
//   1. source checks on the Swift file and the release file lists;
//   2. FsEventsClient against a scripted child process;
//   3. attachFsEventsStream and the main.js watcher handlers on a manual clock,
//      with an in-memory file system and a recorded stream;
//   4. the real helper binary and real FSEvents, on macOS arm64 only.
// Layers 1 to 3 run anywhere. Only layer 4 says anything about macOS itself.
const test = require('node:test');
const assert = require('./bounded-assert');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { ensureNativeHelperTestBinary } = require('./native-helper-test-binary');
ensureNativeHelperTestBinary();
const helperModule = require('../parsers/native-helper');
const { FsEventsClient, NativeHelperClient, attachFsEventsStream, fseventsClient, parseFsEventsMessage } = helperModule;
const { NATIVE_HELPER_SOURCE_FILES, NATIVE_HELPER_SWIFTC_ARGS } = require('../scripts/verify-macos-release-app');

const ROOT = path.join(__dirname, '..');
const read = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const MAIN = read('main.js');
const HELPER = read('parsers/native-helper.js');
const FSEVENTS_SWIFT = read('native/crate-helper/FsEventsOps.swift');
const MAIN_SWIFT = read('native/crate-helper/main.swift');
const PROJECT = 'synthetic-project';

function between(source, start, end, { exclusive = false } = {}) {
  const from = source.indexOf(start);
  assert.ok(from >= 0 && source.indexOf(start, from + 1) < 0, `expected exactly one: ${start}`);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `missing end marker: ${end}`);
  return source.slice(from, exclusive ? to : to + end.length);
}
const fnOf = (source, name) => between(source,
  `\n${source.includes(`\nasync function ${name}(`) ? 'async ' : ''}function ${name}(`, '\n}\n');
const fn = name => fnOf(MAIN, name);
const constant = name => between(MAIN, `\nconst ${name} = `, ';');
const plain = value => JSON.parse(JSON.stringify(value));
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); };

async function waitFor(check, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${description}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// ---------------------------------------------------------------------------
// 1. Swift source and release lists
// ---------------------------------------------------------------------------

test('FsEventsOps.swift is in the build script, the release verifier and the source folder alike', () => {
  assert.equal(NATIVE_HELPER_SOURCE_FILES.filter(name => name === 'FsEventsOps.swift').length, 1);
  const script = read('scripts/build-native-helper.sh');
  const listed = [...script.matchAll(/"\$SRC_DIR\/([A-Za-z]+\.swift)"/g)].map(match => match[1]);
  assert.deepEqual(listed, [...NATIVE_HELPER_SOURCE_FILES]);
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'native', 'crate-helper')).sort(), [...NATIVE_HELPER_SOURCE_FILES].sort());
  // FSEvents is part of CoreServices, which the recipe already links.
  assert.match(script, /-framework CoreServices \\\n/);
  assert.equal(NATIVE_HELPER_SWIFTC_ARGS[NATIVE_HELPER_SWIFTC_ARGS.indexOf('CoreServices') - 1], '-framework');
});

test('the stream reports initial events without delay and coalesces bursts at 500 ms latency, on its own queue', () => {
  for (const flag of ['FileEvents', 'NoDefer', 'WatchRoot', 'IgnoreSelf']) {
    assert.match(FSEVENTS_SWIFT, new RegExp(`kFSEventStreamCreateFlag${flag}\\b`));
  }
  assert.match(FSEVENTS_SWIFT, /streamLatencySeconds: CFTimeInterval = 0\.5\n/);
  assert.match(FSEVENTS_SWIFT, /FSEventStreamSetDispatchQueue\(created, queue\)/);
  assert.equal(/ScheduleWithRunLoop|CFRunLoopRun/.test(FSEVENTS_SWIFT), false);
  assert.match(FSEVENTS_SWIFT, /stream\.map \{ FSEventStreamGetLatestEventId\(\$0\) \} \?\? FSEventsGetCurrentEventId\(\)/,
    'a change of paths continues from the last delivered event');
});

test('synchronous dispatch never uses the overload that compiles the source path length into the helper', () => {
  assert.match(FSEVENTS_SWIFT, /\n\s+queue\.sync\(flags: \[\]\) \{\n/);
  for (const name of NATIVE_HELPER_SOURCE_FILES) {
    const code = read(`native/crate-helper/${name}`).replace(/\/\/[^\n]*/g, '');
    assert.equal(/\.sync\s*(?:\{|\(\s*execute:)/.test(code), false, `${name}: use sync(flags: []) { ... }`);
  }
});

test('stop, shutdown and stdin EOF each tear the stream down and exit 0', () => {
  const serve = between(FSEVENTS_SWIFT, 'static func serve(', '\n    }\n');
  assert.match(serve, /case "fsevents_stop", "shutdown":\n\s+stopStream\(\)\n\s+CrateHelperMain\.writeResponse\([^\n]+\n\s+exit\(0\)/);
  assert.match(serve, /\/\/ stdin EOF[^\n]*\n\s+stopStream\(\)\n\s+exit\(0\)\n/);
  const release = between(FSEVENTS_SWIFT, 'private static func releaseStream()', '\n    }\n');
  assert.match(release, /FSEventStreamStop\(active\)\n\s+FSEventStreamInvalidate\(active\)\n\s+FSEventStreamRelease\(active\)/);
  assert.match(FSEVENTS_SWIFT, /released\.wait\(timeout: /, 'a blocked stdout cannot hold the exit');
  // main.swift only hands the process over; its own shutdown and EOF paths stay as they were.
  assert.match(MAIN_SWIFT, /if op == "fsevents_start" \{[\s\S]{0,260}?inFlight\.wait\(\)\n\s+FsEventsOps\.serve\(startRequest: req\)\n/);
  assert.match(FSEVENTS_SWIFT, /static func serve\(startRequest: \[String: Any\]\) -> Never/);
});

test('every flag that means events were lost becomes a rescan signal, never a walk', () => {
  for (const [flag, reason] of [['KernelDropped', 'kernel_dropped'], ['UserDropped', 'user_dropped'],
    ['RootChanged', 'root_changed'], ['MustScanSubDirs', 'must_scan_subdirs'], ['EventIdsWrapped', 'event_ids_wrapped']]) {
    assert.match(FSEVENTS_SWIFT, new RegExp(`kFSEventStreamEventFlag${flag}\\) \\{ return "${reason}" \\}`));
    assert.deepEqual(parseFsEventsMessage({ event: 'rescan', reason, path: null }), { type: 'rescan', reason, path: null });
  }
  assert.equal(/FileManager|opendir|readdir|enumerator/.test(FSEVENTS_SWIFT), false);
});

test('a file is checked for extension, scope and ignored patterns before any getxattr', () => {
  const handler = between(FSEVENTS_SWIFT, 'private static func handleFile(', '\n    }\n');
  const order = ['config.lastUsedExtensions.contains(ext)', 'if !isPrimary && !mayReadLastUsed { return }',
    'admittedPath(eventPath), !isIgnored(filePath) else { return }', 'lstat(eventPath', 'lastUsedMilliseconds(eventPath)'];
  const positions = order.map(text => handler.indexOf(text));
  assert.equal(positions.includes(-1), false, JSON.stringify(positions));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.match(handler, /isXattrChange = has\(flags, kFSEventStreamEventFlagItemXattrMod\)/);
  assert.match(FSEVENTS_SWIFT, /WatchOps\.readLastUsedXattrs\(paths: \[filePath\]\)/, 'one decoder for the 16-byte timespec');
  assert.match(FSEVENTS_SWIFT, /located\.depth <= config\.maxDepth \+ 1/);
  assert.match(FSEVENTS_SWIFT, /contains\("\/\."\)\n\s+\|\| filePath\.contains\("node_modules"\)\n\s+\|\| [^\n]+hasPrefix\("~\$"\)/);
});

test('Swift recognizes physical Keynote children before the regular extension and xattr filters', () => {
  const dispatch = between(FSEVENTS_SWIFT, 'private static func handleEvent(', '\n    }\n');
  assert.match(dispatch, /handleKeynoteBundle\(eventPath,[\s\S]*handleFile\(eventPath,/);
  const bundle = between(FSEVENTS_SWIFT, 'private static func handleKeynoteBundle(', '\n    }\n');
  assert.match(bundle, /admittedPath\(bundle\)/);
  assert.match(bundle, /physicalDirectory\(bundle, as: given\)/);
  assert.match(bundle, /resolvedPath\(path\) == path/);
  assert.doesNotMatch(bundle, /lastUsedMilliseconds/);
  assert.match(FSEVENTS_SWIFT, /maxKeynoteChildDepth = 4/);
  assert.match(HELPER, /FSEVENTS_MAX_KEYNOTE_CHILD_DEPTH = 4/);
  for (const field of ['mtimeNs', 'ctimeNs', 'mtimeMs', 'ctimeMs']) {
    assert.ok(FSEVENTS_SWIFT.includes(`event["${field}"]`));
  }
});

// ---------------------------------------------------------------------------
// 2. FsEventsClient
// ---------------------------------------------------------------------------

const CONFIG = { roots: ['/synthetic/Desktop'], exactPaths: [], primaryExtensions: ['.psd'], lastUsedExtensions: ['.psd', '.png'], maxDepth: 3 };

// A child that speaks the helper protocol. `onStart` is JavaScript run after the
// start response; `out` writes one raw line.
function scriptedClient(t, onStart = '', { start = 'ok', options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fsevents-client-'));
  const log = path.join(dir, 'requests.log');
  const script = path.join(dir, 'helper.js');
  fs.writeFileSync(script, `
    const fs = require('fs');
    const out = line => fs.writeSync(1, line + '\\n');
    const say = value => out(JSON.stringify(value));
    let buffer = '';
    process.stdin.on('data', chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf('\\n')) >= 0; buffer = buffer.slice(at + 1)) {
        const request = JSON.parse(buffer.slice(0, at));
        fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(request) + '\\n');
        if (request.op === 'shutdown') { say({ id: request.id, ok: true }); process.exit(0); }
        if (request.op === 'fsevents_start') {
          if (${JSON.stringify(start)} !== 'ok') { say({ id: request.id, ok: false, error: ${JSON.stringify(start)} }); continue; }
          say({ id: request.id, ok: true });
          ${onStart}
          continue;
        }
        say({ id: request.id, ok: true, result: { pid: process.pid } });
      }
    });
    process.stdin.on('end', () => { fs.appendFileSync(${JSON.stringify(log)}, '"eof"\\n'); process.exit(0); });
  `);
  const binary = path.join(dir, 'crate-helper');
  fs.writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
  const client = new FsEventsClient(binary, options);
  client.isAvailable = () => !client.isInCrashBackoff();
  t.after(async () => { await client.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { client, binary, requests: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []) };
}

const fileEvent = (filePath, extra = {}) => ({ event: 'file', path: filePath, kinds: ['modified'], exists: true, ino: '7', size: 3, mtimeMs: 10.5, ...extra });

test('the client delivers only well-formed events and survives every malformed line', async t => {
  const good = fileEvent('/synthetic/Desktop/a.psd', { kinds: ['modified', 'owner'], lastUsedMs: 5, secret: 'x' });
  const { client } = scriptedClient(t, `
    out('{not json'); out('null'); out('[]'); out('7'); out('');
    for (const value of ${JSON.stringify([
      fileEvent('relative.psd'), fileEvent('/nul\0.psd'), fileEvent(`/${'p'.repeat(5000)}.psd`), fileEvent(7),
      { ...fileEvent('/a.psd'), exists: 'yes' }, { ...fileEvent('/a.psd'), kinds: null },
      { event: 'rescan', reason: 'because', path: null }, { event: 'rescan', reason: 'user_dropped' }, { event: 'else', path: '/a.psd' },
      { id: 999, ok: true },
    ])}) say(value);
    say(${JSON.stringify(good)});
    say({ event: 'rescan', reason: 'directory', path: '/synthetic/Desktop/new' });
  `);
  const events = [], ends = [];
  const stream = client.openStream(CONFIG, { onEvent: event => { events.push(event); throw new Error('listener failure'); }, onEnd: code => ends.push(code) });
  await stream.ready;
  await waitFor(() => events.length >= 2, 'the valid events');
  assert.deepEqual(events, [
    { type: 'file', path: '/synthetic/Desktop/a.psd', exists: true, kinds: ['modified'], signature: '7:3:10.5ms:?', lastUsedMs: 5 },
    { type: 'rescan', reason: 'directory', path: '/synthetic/Desktop/new' },
  ]);
  assert.deepEqual(ends, []);
});

test('one event split across reads is reassembled, and an endless line ends the stream at the bound', async t => {
  const line = JSON.stringify(fileEvent('/synthetic/Desktop/café.psd'));
  const split = scriptedClient(t, `
    const bytes = Buffer.from(${JSON.stringify(line)} + '\\n'), at = bytes.indexOf(0xc3) + 1;
    fs.writeSync(1, bytes.subarray(0, at)); setTimeout(() => fs.writeSync(1, bytes.subarray(at)), 60);
  `);
  const events = [];
  await split.client.openStream(CONFIG, { onEvent: event => events.push(event.path) }).ready;
  await waitFor(() => events.length === 1, 'the split event');
  assert.deepEqual(events, ['/synthetic/Desktop/café.psd']);

  assert.ok(helperModule.MAX_FSEVENTS_LINE_BYTES <= 1024 * 1024);
  const endless = scriptedClient(t, `setInterval(() => fs.writeSync(1, 'x'.repeat(600)), 5);`, { options: { maxStdoutLineBytes: 2048 } });
  const ends = [];
  await endless.client.openStream(CONFIG, { onEnd: code => ends.push(code) }).ready;
  await waitFor(() => ends.length > 0, 'the bound');
  assert.deepEqual(ends, ['native_helper_response_too_large']);
  assert.equal(endless.client.unexpectedExitTimes.length, 0, 'a stop of our own is not a crash');
});

test('close asks the helper to stop, reaps it, and silences it at once', async t => {
  const { client, requests } = scriptedClient(t, `setInterval(() => say(${JSON.stringify(fileEvent('/synthetic/Desktop/a.psd'))}), 2);`);
  let events = 0;
  const ends = [];
  const stream = client.openStream(CONFIG, { onEvent: () => { events++; }, onEnd: code => ends.push(code) });
  await stream.ready;
  const { child } = client;
  await waitFor(() => events > 0, 'an event');
  const closing = stream.close(), before = events;
  await closing;
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'the helper to exit');
  assert.equal(child.exitCode, 0);
  assert.equal(events, before);
  assert.deepEqual(ends, []);
  assert.deepEqual(requests().map(request => request.op), ['fsevents_start', 'shutdown']);
  assert.deepEqual(requests()[0], { id: 1, op: 'fsevents_start', ...CONFIG });
  await assert.rejects(stream.update(CONFIG), /^Error: fsevents_stream_closed$/);
  await stream.close();
  assert.throws(() => client.ping(), /^Error: fsevents_stream_closed$/, 'only openStream starts a process');
});

test('closing stdin alone ends the helper process', async t => {
  const { client, requests } = scriptedClient(t);
  await client.openStream(CONFIG).ready;
  const { child } = client;
  child.stdin.end();
  await waitFor(() => child.exitCode !== null, 'exit on EOF');
  assert.equal(child.exitCode, 0);
  assert.equal(requests().at(-1), 'eof');
});

test('a refused start and a crash each report one sanitized code, and repeated crashes disable the stream', async t => {
  const refused = scriptedClient(t, '', { start: 'fsevents_create_failed' });
  await assert.rejects(refused.client.openStream(CONFIG).ready, /^Error: fsevents_create_failed$/);

  const { client } = scriptedClient(t, 'process.exit(9);');
  for (let attempt = 1; attempt <= helperModule.CRASH_LOOP_EXIT_LIMIT; attempt++) {
    const ends = [];
    const stream = client.openStream(CONFIG, { onEnd: code => ends.push(code) });
    await stream.ready;
    await waitFor(() => ends.length > 0, 'the crash');
    await assert.rejects(stream.update(CONFIG), /^Error: fsevents_stream_closed$/, 'a request never starts a replacement process');
    assert.deepEqual(ends, ['native_helper_exited']);
    assert.equal(client.session, null);
  }
  assert.equal(client.isAvailable(), false);
  assert.throws(() => client.openStream(CONFIG), /native_helper_unavailable/);
});

test('the stream has its own client and process, so other helper requests neither wait for it nor end it', async t => {
  const { watcherNativeHelper, packageNativeHelper, nativeHelper } = helperModule;
  assert.ok(fseventsClient instanceof FsEventsClient);
  assert.equal(new Set([fseventsClient, watcherNativeHelper, packageNativeHelper, nativeHelper]).size, 4);

  const flood = `setInterval(() => { for (let i = 0; i < 50; i++) say(${JSON.stringify(fileEvent('/synthetic/Desktop/a.psd'))}); }, 1);`;
  const { client, binary } = scriptedClient(t, flood);
  const other = new NativeHelperClient(binary);
  other.isAvailable = () => true;
  t.after(() => other.shutdown());
  let events = 0;
  await client.openStream(CONFIG, { onEvent: () => { events++; } }).ready;
  const { pid } = await other.call('parse_psd', { filePath: '/synthetic/a.psd' }, 5000);
  assert.notEqual(pid, client.child.pid);
  await other.shutdown();
  const before = events;
  await waitFor(() => events > before, 'the stream to continue');
  // A plain client ignores event lines instead of matching them to a request.
  const ignored = other._handleLine({ pending: new Map() }, JSON.stringify(fileEvent('/a.psd')));
  assert.equal(ignored, undefined);
});

// ---------------------------------------------------------------------------
// 3. Routing, on a manual clock
// ---------------------------------------------------------------------------

function createClock() {
  let now = 1_000_000, sequence = 0;
  const timers = new Map();
  const add = (callback, delay, every) => {
    const id = ++sequence;
    timers.set(id, { id, callback, at: now + Math.max(0, Number(delay) || 0), every });
    return id;
  };
  return {
    now: () => now,
    size: () => timers.size,
    setTimeout: (callback, delay) => add(callback, delay, null),
    setInterval: (callback, delay) => add(callback, delay, delay),
    clear: id => { timers.delete(id); },
    async advance(ms) {
      const end = now + ms;
      await settle();
      for (;;) {
        const next = [...timers.values()].filter(timer => timer.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        now = next.at;
        if (next.every === null) timers.delete(next.id); else next.at += next.every;
        next.callback();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

// Just enough of fs.promises for a reconcile, and a record of what it read.
function memoryFiles() {
  const files = new Map(), read = [], directories = new Map(), aliases = new Map();
  let inode = 100;
  const resolve = value => {
    for (const [alias, real] of [...aliases].reverse()) {
      if (value === alias || value.startsWith(alias + '/')) return real + value.slice(alias.length);
    }
    return value;
  };
  return {
    read, aliases, directories,
    set: (filePath, times = {}) => files.set(filePath, { ino: ++inode, size: 1, mtimeMs: 0, birthtimeMs: 0, ctimeMs: 0, ...times }),
    promises: {
      async realpath(value) { return resolve(value); },
      async lstat(filePath) {
        const stat = files.get(filePath);
        if (stat) return { ...stat, isFile: () => true, isDirectory: () => false };
        if (!directories.has(filePath)) directories.set(filePath, ++inode);
        return { dev: 1, ino: directories.get(filePath), size: 1, mtimeMs: 0, birthtimeMs: 0, ctimeMs: 0,
          isFile: () => false, isDirectory: () => !aliases.has(filePath) };
      },
      async opendir(directory) {
        read.push(directory);
        const children = new Map();
        for (const filePath of files.keys()) {
          if (!filePath.startsWith(`${directory}/`)) continue;
          const [name, ...rest] = filePath.slice(directory.length + 1).split('/');
          children.set(name, rest.length > 0);
        }
        const entries = children.entries();
        return {
          async read() {
            const next = entries.next();
            if (next.done) return null;
            const [name, isDirectory] = next.value;
            return { name, isDirectory: () => isDirectory, isFile: () => !isDirectory };
          },
          async close() {},
        };
      },
    },
  };
}

function recordedStreamClient() {
  const record = { opened: [], updates: [], closed: 0, failStart: null, failUpdate: null, stream: null };
  record.client = {
    openStream(config, listeners) {
      if (record.failStart === 'throw') throw new Error('native_helper_unavailable');
      record.opened.push(plain(config));
      Object.assign(record, listeners);
      record.stream = {
        ready: record.failStart ? Promise.reject(new Error(record.failStart)) : record.ready || Promise.resolve(),
        update: async config => { record.updates.push(plain(config)); if (record.failUpdate) throw new Error(record.failUpdate); },
        close: async () => { record.closed++; },
      };
      return record.stream;
    },
  };
  return record;
}

class FakeWatcher extends EventEmitter {
  constructor(paths) { super(); this.added = [...paths]; this.removed = []; this.closes = 0; }
  add(paths) { this.added.push(...[paths].flat()); return this; }
  unwatch(paths) { this.removed.push(...[paths].flat()); return this; }
  close() { this.closes++; this.removeAllListeners(); return Promise.resolve(); }
}

const ATTACH = `${between(HELPER, '\nconst FSEVENTS_SETTLE_MS', '\nconst FSEVENTS_CONFIG_RETRY_MS', { exclusive: true })}
  const FSEVENTS_CONFIG_RETRY_MS = 1000;${['fileSignature', 'attachFsEventsStream'].map(name => fnOf(HELPER, name)).join('')}`;

function router(options = {}) {
  const clock = createClock(), files = memoryFiles(), record = recordedStreamClient();
  const watcher = new FakeWatcher([]), events = [], logs = [], lastUsed = [], accepted = new Set(options.accepted || []);
  for (const name of ['add', 'change', 'unlink']) watcher.on(name, filePath => events.push(`${name} ${filePath}`));
  Object.assign(record, options.record);
  options.prepare?.(files);
  const context = vm.createContext({ path, fs: files, Set, Map, Promise, Date: { now: clock.now },
    setTimeout: clock.setTimeout, clearTimeout: clock.clear });
  vm.runInContext(ATTACH, context);
  const attached = context.attachFsEventsStream({
    client: record.client, watcher, roots: ['/r/Desktop', '/r/Documents'],
    primaryExtensions: new Set(options.primary || ['.psd', '.ai']), lastUsedExtensions: new Set(['.psd', '.ai', '.png']),
    isAccepted: filePath => accepted.has(filePath), onLastUsed: (...args) => lastUsed.push(args), log: code => logs.push(code),
    ...(options.reconcileLimits ? { reconcileLimits: options.reconcileLimits } : {}),
  });
  let mtime = 0;
  return {
    clock, files, record, watcher, events, logs, lastUsed, accepted, attached,
    file: (filePath, kinds, extra = {}) => record.onEvent(parseFsEventsMessage(
      fileEvent(filePath, { kinds, mtimeMs: ++mtime, ...extra }))),
    rescan: (reason, directory = null) => record.onEvent(parseFsEventsMessage({ event: 'rescan', reason, path: directory })),
    take() { return events.splice(0); },
  };
}

test('new files are adds, saves are changes, and one settled event comes out of a burst', async () => {
  const r = router({ accepted: ['/r/Desktop/known.psd'] });
  await settle();
  assert.deepEqual(r.record.opened, [{ roots: ['/r/Desktop', '/r/Documents'], exactPaths: [],
    primaryExtensions: ['.psd', '.ai'], lastUsedExtensions: ['.psd', '.ai', '.png'], maxDepth: 3 }]);
  r.file('/r/Desktop/new.psd', ['created']);
  for (let i = 0; i < 5; i++) r.file('/r/Desktop/new.psd', ['created', 'modified']);
  r.file('/r/Desktop/old.psd', ['modified']);
  r.file('/r/Desktop/known.psd', ['created', 'renamed']);
  await r.clock.advance(100);
  assert.deepEqual(r.take(), ['add /r/Desktop/new.psd', 'change /r/Desktop/old.psd', 'change /r/Desktop/known.psd']);
  r.file('/r/Desktop/new.psd', ['created', 'modified']);
  await r.clock.advance(100);
  assert.deepEqual(r.take(), ['change /r/Desktop/new.psd'], 'FSEvents repeats old flags; a file is new once');
  await r.clock.advance(50); // initial coverage pass
  assert.equal(r.clock.size(), 0);
});

test('an atomic save is one change, a removal is an unlink, and unchanged content coalesces within the burst', async () => {
  const r = router(), saved = '/r/Desktop/saved.psd';
  await settle();
  r.file(saved, ['renamed'], { exists: false });
  r.file('/r/Desktop/.tmp-saved.psd', ['created']);
  await r.clock.advance(50);
  r.file(saved, ['renamed'], { ino: '8', mtimeMs: 900 });
  await r.clock.advance(100);
  assert.deepEqual(r.take(), [`change ${saved}`]);
  r.file(saved, ['renamed', 'modified'], { ino: '8', mtimeMs: 900 });
  await r.clock.advance(100);
  assert.deepEqual(r.take(), [], 'an attribute change repeats the earlier flags with the same content');
  r.file(saved, ['removed'], { exists: false });
  await r.clock.advance(100);
  assert.deepEqual(r.take(), [`unlink ${saved}`]);
  r.file(saved, ['created'], { ino: '9' });
  await r.clock.advance(100);
  assert.deepEqual(r.take(), [`add ${saved}`]);
});

test('ignored names, other formats and files below depth 3 are dropped here too', async () => {
  const r = router();
  await settle();
  const outside = ['/r/Desktop/.hidden.psd', '/r/Desktop/.git/a.psd', '/r/Desktop/.DS_Store', '/r/Desktop/node_modules/a.psd', '/r/Desktop/~$a.psd',
    '/r/Desktop/1/2/3/4/deep.psd', '/r/Other/a.psd', '/r/DesktopOther/a.psd', '/r/Desktop/a.txt'];
  for (const filePath of outside) r.file(filePath, ['created'], { lastUsedMs: 5 });
  r.file('/r/Desktop/photo.png', ['created']);
  r.file('/r/Desktop/1/2/3/ok.psd', ['created'], { lastUsedMs: 6 });
  r.file('/r/Desktop/photo.png', [], { lastUsedMs: 7 });
  r.file('/r/Desktop/gone.png', [], { lastUsedMs: 8, exists: false });
  await r.clock.advance(100);
  assert.deepEqual(r.take(), ['add /r/Desktop/1/2/3/ok.psd'], 'an image is never an add');
  assert.deepEqual(r.lastUsed, [['/r/Desktop/1/2/3/ok.psd', 6], ['/r/Desktop/photo.png', 7]]);
});

test('exact sources join the stream in one request, and only that path is admitted', async () => {
  const r = router();
  r.watcher.add('/work/Job/cover.ai');
  r.watcher.add('/work/Job/inner.ai');
  await settle();
  assert.deepEqual(r.record.opened.map(config => config.exactPaths), [['/work/Job/cover.ai', '/work/Job/inner.ai']]);
  r.file('/work/Job/cover.ai', ['renamed']);
  r.file('/work/Job/sibling.ai', ['renamed']);
  await r.clock.advance(100);
  assert.deepEqual(r.take(), ['add /work/Job/cover.ai']);
  assert.equal(r.watcher.unwatch('/work/Job/inner.ai'), r.watcher);
  r.watcher.add('/work/Job/third.ai');
  await settle();
  assert.deepEqual(r.record.updates.map(config => config.exactPaths), [['/work/Job/cover.ai', '/work/Job/third.ai']],
    'changes made in one turn are one request');
  assert.deepEqual([r.watcher.added, r.watcher.removed], [[], []], 'chokidar itself watches nothing');
});

for (const [name, record, drive] of [
  ['cannot be opened', { failStart: 'throw' }, () => {}],
  ['refuses to start', { failStart: 'fsevents_start_failed' }, () => {}],
  ['ends at runtime', {}, r => r.record.onEnd('native_helper_exited')],
  ['refuses new paths', { failUpdate: 'native_helper_timeout' }, r => r.watcher.add('/work/second.ai')],
]) {
  test(`chokidar takes the same watcher over once when the stream ${name}`, async () => {
    const r = router({ record });
    r.watcher.add('/work/first.ai');
    await settle();
    drive(r);
    await settle();
    r.record.onEnd?.('native_helper_exited');
    const exact = name === 'refuses new paths' ? ['/work/first.ai', '/work/second.ai'] : ['/work/first.ai'];
    assert.deepEqual(r.watcher.added, ['/r/Desktop', '/r/Documents', ...exact]);
    assert.equal(r.attached.mode(), 'chokidar');
    assert.equal(r.logs.length, 1);
    assert.match(r.logs[0], /^[a-z0-9_]+$/);
    // Saved after the stream was lost and before chokidar was ready.
    r.files.set('/r/Desktop/gap.psd', { mtimeMs: r.clock.now() + 10, birthtimeMs: 0 });
    r.files.set('/r/Desktop/before.psd', { mtimeMs: r.clock.now() - 60_000 });
    r.watcher.emit('ready');
    await r.clock.advance(1000);
    assert.deepEqual(r.take(), ['change /r/Desktop/gap.psd']);
    r.watcher.add('/work/later.ai');
    r.watcher.unwatch('/work/first.ai');
    assert.deepEqual([r.watcher.added.at(-1), r.watcher.removed], ['/work/later.ai', ['/work/first.ai']]);
    assert.equal(r.record.opened.length <= 1, true, 'the stream is not retried within one activation');
    r.watcher.close();
    assert.equal(r.clock.size(), 0);
  });
}

test('an error text that is not a code never reaches the log', async () => {
  const r = router();
  await settle();
  r.record.onEnd('spawn /Users/private/Client ENOENT');
  assert.deepEqual(r.logs, ['fsevents_failed']);
});

test('close stops the stream, its timers and every later event', async () => {
  const r = router();
  await settle();
  r.file('/r/Desktop/a.psd', ['created']);
  r.rescan('user_dropped');
  assert.ok(r.clock.size() > 0);
  r.watcher.close();
  assert.equal(r.clock.size(), 0);
  assert.deepEqual([r.record.closed, r.watcher.closes], [1, 1]);
  r.watcher.on('add', () => assert.fail('no event after close'));
  r.file('/r/Desktop/b.psd', ['created']);
  r.record.onEnd('native_helper_exited');
  await r.clock.advance(5000);
  assert.deepEqual([r.watcher.added, r.logs], [[], []]);

  const early = router();
  early.watcher.close();
  await settle();
  assert.equal(early.record.opened.length, 0, 'closed in the same turn: no process is started');
});

for (const reason of ['kernel_dropped', 'user_dropped', 'must_scan_subdirs', 'root_changed', 'event_ids_wrapped']) {
  test(`${reason} looks up what may have been missed, within the watched scope`, async () => {
    const r = router({ accepted: ['/r/Desktop/restored.psd'] }), start = r.clock.now();
    r.watcher.add('/work/exact.ai');
    await settle();
    await r.clock.advance(1000);
    r.files.read.length = 0;
    const now = { mtimeMs: start + 500, birthtimeMs: start + 500, ctimeMs: start + 500 };
    r.files.set('/r/Desktop/new.psd', now);
    r.files.set('/r/Desktop/1/2/3/deep.psd', { ...now, birthtimeMs: 0 });
    r.files.set('/r/Desktop/restored.psd', { ctimeMs: start + 500 });
    r.files.set('/work/exact.ai', { ...now, birthtimeMs: 0 });
    r.files.set('/r/Desktop/untouched.psd', {});
    r.files.set('/r/Desktop/merely-opened.psd', { ctimeMs: start + 500 });
    for (const skipped of ['/r/Desktop/1/2/3/4/too-deep.psd', '/r/Desktop/.git/a.psd', '/r/Desktop/node_modules/a.psd', '/r/Desktop/i.png', '/work/other.ai']) {
      r.files.set(skipped, now);
    }
    r.rescan(reason);
    r.rescan(reason);
    await r.clock.advance(250);
    assert.deepEqual(r.take().sort(), ['add /r/Desktop/new.psd', 'change /r/Desktop/1/2/3/deep.psd',
      'change /r/Desktop/restored.psd', 'change /work/exact.ai']);
    assert.deepEqual(r.files.read.sort(), ['/r/Desktop', '/r/Desktop/1', '/r/Desktop/1/2', '/r/Desktop/1/2/3', '/r/Documents']);
    r.rescan(reason);
    await r.clock.advance(2000);
    assert.deepEqual(r.take(), [], 'a second pass repeats nothing');
    assert.equal(r.record.updates.length > 0, reason === 'root_changed', 'only a moved root resolves the roots again');
  });
}

test('one lost subtree is read alone, and a folder moved into place reports the files in it', async () => {
  const r = router();
  await settle();
  await r.clock.advance(250);
  r.files.read.length = 0;
  r.files.set('/r/Desktop/lost/a.psd', { mtimeMs: r.clock.now(), birthtimeMs: r.clock.now() });
  r.files.set('/r/Desktop/lost/old.psd', {});
  r.files.set('/r/Documents/b.psd', { mtimeMs: r.clock.now() });
  r.rescan('must_scan_subdirs', '/r/Desktop/lost');
  await r.clock.advance(250);
  assert.deepEqual(r.files.read, ['/r/Desktop/lost']);
  assert.deepEqual(r.take(), ['add /r/Desktop/lost/a.psd']);
  r.files.set('/r/Documents/Moved/1/brief.ai', {});
  r.rescan('directory', '/r/Documents/Moved');
  await r.clock.advance(250);
  assert.deepEqual(r.take(), ['add /r/Documents/Moved/1/brief.ai'], 'its file times did not change');
  r.files.set('/r/Desktop/1/2/3/4/a.psd', {});
  r.files.set('/r/Desktop/.git/a.psd', {});
  for (const skipped of ['/r/Elsewhere', '/r/Desktop/1/2/3/4', '/r/Desktop/.git']) r.rescan('directory', skipped);
  await r.clock.advance(250);
  assert.deepEqual(r.files.read.slice(1), ['/r/Documents/Moved', '/r/Documents/Moved/1']);
});

test('a reconcile stops at its limits, and a burst of signals stays one pass at a time', async () => {
  for (const limits of [{ maxEntries: 40 }, { maxFiles: 40 }, { maxDirectories: 1 }, { maxMs: 0 }]) {
    const r = router({ reconcileLimits: { maxDirectories: 100, maxEntries: 1000, maxFiles: 1000, maxMs: 10_000, ...limits } });
    await settle();
    for (let i = 0; i < 200; i++) r.files.set(`/r/Desktop/${i}.psd`, { mtimeMs: r.clock.now() });
    for (let i = 0; i < 500; i++) r.rescan('must_scan_subdirs', `/r/Desktop/folder-${i}`);
    r.rescan('kernel_dropped');
    assert.equal(r.clock.size(), 1);
    await r.clock.advance(10_000);
    if (!limits.maxDirectories) assert.ok(r.take().length <= 40);
    assert.ok(r.files.read.length <= 2);
    assert.deepEqual(r.logs, ['reconcile_limit']);
  }
  const { maxDirectories, maxEntries, maxFiles, maxMs } = helperModule.FSEVENTS_RECONCILE_LIMITS;
  assert.ok([maxDirectories, maxEntries, maxFiles, maxMs].every(limit => Number.isSafeInteger(limit) && limit > 0));
});

test('only the first native acknowledgement covers saves made while start was pending', async () => {
  let acknowledge;
  const r = router({ record: { ready: new Promise(resolve => { acknowledge = resolve; }) } });
  await r.clock.advance(500);
  r.files.set('/r/Desktop/before.psd', { mtimeMs: r.clock.now() - 501 });
  r.files.set('/r/Desktop/gap.psd', { mtimeMs: r.clock.now() });
  await r.clock.advance(500);
  assert.deepEqual(r.files.read, []);
  acknowledge();
  await r.clock.advance(250);
  assert.deepEqual(r.take(), ['change /r/Desktop/gap.psd']);
  r.watcher.add('/work/other.ai');
  await r.clock.advance(1000);
  assert.deepEqual(r.files.read, ['/r/Desktop', '/r/Documents']);
  assert.deepEqual(r.take(), []);
});

test('the configured alias is pinned and a redirected subtree or changed directory is skipped', async () => {
  const root = '/r/Desktop', real = '/volume/Desktop';
  const r = router({ prepare: files => files.aliases.set(root, real) });
  r.files.set(real + '/valid.psd', { mtimeMs: r.clock.now() });
  await r.clock.advance(250);
  assert.deepEqual(r.take(), ['change /r/Desktop/valid.psd']);
  r.files.read.length = 0;
  r.files.aliases.set(root + '/sub', '/outside');
  r.rescan('directory', root + '/sub');
  await r.clock.advance(250);
  assert.deepEqual(r.files.read, []);
  const open = r.files.promises.opendir;
  r.files.set(real + '/changed/source.psd');
  r.files.promises.opendir = async name => {
    const dir = await open(name);
    r.files.directories.set(name, 9876);
    return dir;
  };
  r.rescan('directory', root + '/changed');
  await r.clock.advance(250);
  assert.deepEqual(r.files.read, [real + '/changed']);
  assert.deepEqual(r.take(), []);
  r.files.aliases.set(root, '/elsewhere');
  r.rescan('directory', root);
  await r.clock.advance(250);
  assert.deepEqual(r.files.read, [real + '/changed']);
});

for (const reason of ['close', 'deadline', 'unwatch']) {
  test(`exact reconciliation stops on ${reason} while a read is outstanding`, async () => {
    const r = router({ reconcileLimits: { ...helperModule.FSEVENTS_RECONCILE_LIMITS, maxMs: 50 } });
    const first = '/work/one.ai', second = '/work/two.ai', reads = [];
    r.watcher.add([first, second]);
    r.files.set(first, { mtimeMs: r.clock.now() });
    r.files.set(second, { mtimeMs: r.clock.now() });
    const lookup = r.files.promises.lstat;
    let release;
    r.files.promises.lstat = async name => {
      if (name.startsWith('/work/')) reads.push(name);
      if (name === first) await new Promise(resolve => { release = resolve; });
      return lookup(name);
    };
    await r.clock.advance(250);
    assert.deepEqual(reads, [first]);
    if (reason === 'close') await r.watcher.close();
    if (reason === 'unwatch') { r.watcher.unwatch([first, second]); r.watcher.add(first); }
    if (reason === 'deadline') {
      await r.clock.advance(50);
      assert.deepEqual(r.logs, ['reconcile_limit']);
      r.rescan('user_dropped');
      await r.clock.advance(250);
    }
    release();
    await r.clock.advance(1000);
    assert.deepEqual(reads, [first]);
    assert.deepEqual(r.take(), []);
    assert.equal(r.clock.size(), 0);
  });
}

test('an exact source removed during fallback startup stays retired in the recovery pass', async () => {
  const r = router(), file = '/work/retired.ai';
  r.watcher.add(file);
  await settle();
  r.record.onEnd('native_helper_exited');
  r.watcher.unwatch(file);
  r.files.set(file, { mtimeMs: r.clock.now() });
  r.watcher.emit('ready');
  await r.clock.advance(500);
  assert.deepEqual(r.watcher.removed, [file]);
  assert.deepEqual(r.take(), []);
});

test('exact reconciliation observes the file count even before walking roots', async () => {
  const r = router({ reconcileLimits: { ...helperModule.FSEVENTS_RECONCILE_LIMITS, maxFiles: 1 } });
  for (const file of ['/work/a.ai', '/work/b.ai']) {
    r.files.set(file, { mtimeMs: r.clock.now() });
    r.watcher.add(file);
  }
  await r.clock.advance(250);
  assert.deepEqual(r.take(), ['change /work/a.ai']);
  assert.deepEqual(r.files.read, []);
  assert.deepEqual(r.logs, ['reconcile_limit']);
});

test('Keynote child edits belong only to the in-scope bundle, including exact and newly saved documents', async () => {
  const r = router({ primary: ['.key', '.psd'] });
  const deck = '/r/Desktop/1/2/3/Deck.key', exact = '/work/Exact.key';
  r.watcher.add(exact);
  await settle();
  r.file(deck, ['created']);
  r.file(deck + '/Index/Metadata.iwa', ['modified']);
  r.file(exact + '/Data/photo.png', ['modified'], { lastUsedMs: 123 });
  r.file('/work/Other.key/Data/photo.png', ['modified']);
  r.file('/r/Desktop/1/2/3/4/Deep.key/Data/photo.png', ['modified']);
  for (const suffix of ['.hidden/a.psd', 'node_modules/a.psd', 'Data/~$temp', '1/2/3/4/photo.png']) {
    r.file('/r/Desktop/Skipped.key/' + suffix, ['modified']);
  }
  await r.clock.advance(100);
  assert.deepEqual(r.take(), ['add ' + deck, 'change ' + exact]);
  assert.deepEqual(r.lastUsed, []);
  r.files.set(deck + '/Index/Metadata.iwa', { mtimeMs: r.clock.now() });
  r.files.set(exact + '/Data/photo.png', { mtimeMs: r.clock.now() });
  await r.clock.advance(150);
  assert.deepEqual(r.take().sort(), ['change ' + deck, 'change ' + exact].sort());
  r.watcher.unwatch(exact);
  r.file(exact + '/Data/photo.png', ['modified']);
  await r.clock.advance(100);
  assert.deepEqual(r.take(), []);
});

test('same-size saves in consecutive settle windows keep distinct nanosecond identities', async () => {
  const r = router(), file = '/r/Desktop/rapid.ai';
  await settle();
  for (const ctimeNs of ['1700000000000000001', '1700000000000000002']) {
    r.file(file, ['modified'], { mtimeMs: 10.5, ctimeMs: 10.5, mtimeNs: '1700000000000000000', ctimeNs });
    await r.clock.advance(100);
    assert.deepEqual(r.take(), ['change ' + file]);
  }
});

test('signature precision includes fractional milliseconds and lossless mtime and ctime nanoseconds', () => {
  const signature = extra => parseFsEventsMessage(fileEvent('/r/Desktop/rapid.ai', extra)).signature;
  const ns = { mtimeNs: '1700000000000000001', ctimeNs: '1700000000000000002' };
  assert.notEqual(signature(ns), signature({ ...ns, ctimeNs: '1700000000000000003' }));
  assert.notEqual(signature(ns), signature({ ...ns, mtimeNs: '1700000000000000002' }));
  assert.notEqual(signature({ mtimeMs: 10.1 }), signature({ mtimeMs: 10.2 }));
  assert.notEqual(signature({ ctimeMs: 10.1 }), signature({ ctimeMs: 10.2 }));
});

test('more waiting files than the bound become one reconcile instead of more memory', async () => {
  const r = router();
  await settle();
  for (let i = 0; i < 5000; i++) r.file(`/r/Desktop/${i}.psd`, ['created']);
  assert.equal(r.clock.size(), 2, 'the settle timer and one reconcile timer');
  await r.clock.advance(100);
  assert.equal(r.take().length, 4096);
});

// --- main.js ---

function gateContext(overrides = {}) {
  class FSWatcher extends EventEmitter {}
  const chokidar = { FSWatcher, watch: () => {} };
  const context = { process: { platform: 'darwin' }, chokidar, attachFsEventsStream, fseventsClient: { isAvailable: () => true },
    canUseHardenedProcessFallback: () => true, ...overrides };
  vm.runInNewContext(`${constant('loadedChokidarWatch')}${fn('canUseNativeFsEventsWatcher')}
    globalThis.can = canUseNativeFsEventsWatcher;`, context);
  return context;
}

test('canUseNativeFsEventsWatcher needs macOS, the helper, the real chokidar and the real child_process', () => {
  assert.equal(gateContext().can(), true);
  assert.equal(gateContext({ process: { platform: 'linux' } }).can(), false);
  assert.equal(gateContext({ fseventsClient: { isAvailable: () => false } }).can(), false);
  assert.equal(gateContext({ fseventsClient: null }).can(), false);
  assert.equal(gateContext({ attachFsEventsStream: null }).can(), false);
  assert.equal(gateContext({ canUseHardenedProcessFallback: () => false }).can(), false);
  // The stub every main.js suite installs, and one that keeps the module but replaces watch().
  assert.equal(gateContext({ chokidar: { watch: () => ({ on: () => {}, close: () => {} }) } }).can(), false);
  const patched = gateContext();
  patched.chokidar.watch = () => {};
  assert.equal(patched.can(), false);
});

test('chokidar is created by the unchanged statement, with the roots unless the stream takes them', () => {
  assert.equal(MAIN.split('\n  const watcher = chokidar.watch(watchPaths, {\n').length, 2);
  assert.match(MAIN, /const nativeWatchRoots = canUseNativeFsEventsWatcher\(\) \? watchPaths\.splice\(0\) : null;\n {2}const watcher = chokidar\.watch\(watchPaths, \{\n/);
  assert.equal(MAIN.split('watcher.on(\'add\'').length, 2, 'one add handler');
  assert.equal(MAIN.split('watcher.on(\'change\'').length, 2, 'one change handler');
});

const PRODUCTION = [
  ...['PRIMARY_DESIGN_EXTENSIONS', 'SCAN_ON_OPEN_EXTENSIONS', 'LSOF_IMAGE_EXTENSIONS', 'watcherCoordinators', 'watcherStartupTimers',
    'watcherDeferredOperations', 'watcherDeferredTimers', 'BACKGROUND_WATCHER_BUDGET_MS', 'BACKGROUND_WATCHER_DRAIN_TIMEOUT_MS',
    'MAX_DEFERRED_WATCHER_OPERATIONS_PER_PROJECT', 'runningSaveScans', 'presentationSaveScans',
    'heldSaveEvents', 'heldSaveRetryTimers', 'HELD_SAVE_RETRY_MS', 'scanOnSaveTimers',
    'scanOnSavePresentationTimers', 'scanOnSaveIllustratorTimers', 'SAVE_SCAN_DEBOUNCE_MS', 'ILLUSTRATOR_SAVE_SCAN_DEBOUNCE_MS',
    'lastUsedPollers', 'NATIVE_LAST_USED_SETTLE_MS', 'NATIVE_LAST_USED_RETRY_MS', 'MAX_NATIVE_LAST_USED_PATHS',
    'MAX_ACCEPTED_SOURCE_WATCH_PATHS'].map(constant),
  ...['createWatcherCoordinator', 'getWatcherCoordinator', 'activateWatcherCoordinator', 'pauseWatcherCoordinatorForPackage',
    'resumeWatcherCoordinatorAfterPackage', 'cancelWatcherCoordinator', 'flushSaveScansForPackage', 'trackRunningSaveScan',
    'holdSaveEvent', 'scheduleHeldSaveRetry', 'replayHeldSaveEvents', 'clearHeldSaveEvents', 'clearDeferredWatcherOperations',
    'deferWatcherOperation', 'scheduleDeferredWatcherOperation', 'runBackgroundWatcherOperation', 'stopLastUsedPolling',
    'scheduleOwnedSaveScan', 'cancelPendingSaveScans', 'scheduleScanOnSaveIllustrator', 'scheduleScanOnSave',
    'scheduleScanOnSavePresentation', 'runPresentationSaveScans', 'stopWatching', 'isWithinDefaultWatchRoots',
    'isAcceptedSourceWatchSubscriptionCurrent', 'qualifyWorkingSourceWatchPath', 'getWorkingSourceWatchCoverage',
    'syncAcceptedSourceWatchSubscriptions', 'captureAccountAuthorization',
    'captureAccountCurrent', 'captureWatchingScanEvent', 'pollLastUsedForProjectCore', 'createNativeLastUsedIntake'].map(fn),
  'function installWatcher(projectId, activationToken, watchPaths) {',
  between(MAIN, '  const nativeCoverageStart = Date.now();', '  syncAcceptedSourceWatchSubscriptions(projectId);\n  startLsofPolling', { exclusive: true }),
  '  syncAcceptedSourceWatchSubscriptions(projectId);\n}',
].join('\n');

const DESKTOP = '/home/Desktop';

// The whole main.js side: stream event in, parser scan or staged file out.
function mainFixture({ accepted = [], directories = [], bundles = [], native = true, record = {} } = {}) {
  const clock = createClock(), stream = recordedStreamClient();
  Object.assign(stream, record);
  const state = { accepted: new Set(accepted), files: accepted.map(filePath => ({ path: filePath })), birthAndMtime: clock.now(), excluded: new Set() };
  const account = { allowed: true, generation: 1, identity: 'account-a' };
  const scans = [], staged = [], logs = [], sent = [], watchersMade = [], started = clock.now();
  const project = { id: PROJECT, status: 'watching', watchStartedAt: started, get files() { return state.files; }, pendingFiles: [] };
  const scan = kind => async (_projectId, filePath, _token, operation) => {
    scans.push({ kind, name: path.basename(filePath), at: clock.now() - started, current: operation.current() });
    return { success: true };
  };
  const noop = () => {};
  const normalize = value => (typeof value === 'string' ? value.trim().toLowerCase() : '');
  const context = vm.createContext({
    path, Promise, Set, Map, Object, JSON,
    Date: class extends Date { static now() { return clock.now(); } },
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clear, clearInterval: clock.clear,
    console: { log: noop, warn: noop, error: (...args) => logs.push(args.join(' ')) },
    os: { homedir: () => '/home' },
    fs: {
      existsSync: () => true, promises: memoryFiles().promises, realpathSync: { native: value => value },
      lstatSync(filePath) {
        const directory = directories.includes(filePath) || bundles.includes(filePath);
        return { isSymbolicLink: () => false, isDirectory: () => directory, isFile: () => !directory, nlink: directory ? 3 : 1 };
      },
    },
    require: name => {
      assert.equal(name, './parsers/keynote-iwa');
      return { isKeynoteDirectoryBundle: candidate => bundles.includes(candidate),
        findKeynoteBundleRoot: require('../parsers/keynote-iwa').findKeynoteBundleRoot };
    },
    chokidar: { watch: paths => { const made = new FakeWatcher(paths); watchersMade.push(made); return made; } },
    canUseNativeFsEventsWatcher: () => native, fseventsClient: stream.client,
    store: { getProjectRevisionById: () => state.revision ?? 1 },
    accountSession: { canUseWorkspace: () => account.allowed, get generation() { return account.generation; },
      snapshot: () => ({ identity: { id: account.identity } }) },
    acceptedSourceWatchSubscriptions: new Map(), watchers: new Map(),
    lastFileActivity: new Map(), inactivityNotified: new Set(), designAppRunningCache: new Map([[PROJECT, true]]),
    scannedDesignFiles: new Map(), designFilePids: new Map(), assetBaselineScans: new Map(),
    watchingActivationTokens: new Map([[PROJECT, 1]]), watchingActivationSequence: 1, figmaFirstImportIntents: new Map(),
    normalizeTrackedFilePath: normalize,
    isActiveWatchingProject: (_id, token) => project.status === 'watching' && (token === null || context.watchingActivationTokens.get(PROJECT) === token),
    isBoundWatchingActivationCurrent: () => project.status === 'watching',
    getProjects: () => [project], getProjectByIdFast: () => project,
    getFreshActiveWatchingProject: () => (project.status === 'watching' ? project : null),
    isAcceptedProjectFilePath: (_project, filePath) => state.accepted.has(filePath),
    getNormalizedPathSet: rows => new Set((rows || []).map(row => normalize(row.path))),
    isUnacceptedGenericChangeInCurrentWatchSession: async (_project, filePath) => state.accepted.has(filePath) || state.birthAndMtime >= started,
    getBoundedChokidarAddStats: async () => ({}),
    captureProjectOperation: () => {
      const current = context.captureWatchingScanEvent(PROJECT, 1);
      return { close: current.close, current: current.current, currentIgnoringScope: current.current, adoptScope: () => true };
    },
    mutateProject: (_projectId, mutate) => mutate(project),
    deduplicateFiles: files => files,
    stageLiveObservedFile: (_project, entry, options) => {
      staged.push({ name: path.basename(entry.path), source: entry.source, reason: options.reason,
        forcePending: options.forcePending === true, allowDirect: options.allowDirect === true });
      if (!options.allowDirect) return { changed: true, decision: 'pending-candidate' };
      state.accepted.add(entry.path);
      return { changed: true, decision: 'direct-add' };
    },
    isScanOnSaveEmbeddedPsdFile: () => false, hasWorkingSourceSelectionState: () => true, isWorkingSourceFile: () => true, getTrackedFileDedupKey: file => file.path,
    getIllustratorScopedProjectView: value => value,
    getWorkingSourceMembership: value => ({ facts: new Map(value.files.map(file => [file.path, { included: true }])) }),
    appendICloudWorkspaceScanDirs: directories => directories, getKnownPackageOutputPaths: () => [],
    isAutoCaptureExcludedPath: filePath => state.excluded.has(filePath),
    execFileAsync: async () => assert.fail('no subprocess is started for a file event'),
    LIVE_CAPTURE_DECISIONS: { DIRECT_ADD: 'direct-add' }, OBSERVER_KINDS: { CHOKIDAR: 'chokidar', SPOTLIGHT_LAST_USED: 'spotlight' },
    recordSessionObservedFile: noop, markCurrentSessionFilesystemEvidence: noop,
    sendProjectFileStateToRenderer: () => sent.push(clock.now() - started),
    clearCurrentSessionFilesystemEvidence: noop, waitForLsofIdle: async () => {},
    runScanOnOpen: scan('open'), runScanOnSave: scan('psd-save'), runScanOnSavePresentation: scan('embedded'),
    ...Object.fromEntries(['closeExistingAssetsNotifications', 'closeNeedsSaveNotifications', 'dropFigmaInitialSnapshotGate',
      'discardFigmaFirstImportRun', 'stopLsofPolling', 'stopFigmaPolling', 'stopPsPolling'].map(name => [name, noop])),
  });
  vm.runInContext(`${ATTACH}${PRODUCTION}
    globalThis.api = { installWatcher, stopWatching, activateWatcherCoordinator, pauseWatcherCoordinatorForPackage,
      resumeWatcherCoordinatorAfterPackage, syncAcceptedSourceWatchSubscriptions };`, context);
  const attach = context.attachFsEventsStream;
  context.attachFsEventsStream = options => {
    stream.options = options;
    return attach(options);
  };
  context.api.activateWatcherCoordinator(PROJECT);
  context.api.installWatcher(PROJECT, 1, [DESKTOP]);
  let mtime = 0;
  return {
    api: context.api, context, clock, state, account, project, scans, staged, logs, sent, stream, watcher: watchersMade[0],
    event: (filePath, kinds, extra = {}) => stream.onEvent(parseFsEventsMessage(fileEvent(filePath, { kinds, mtimeMs: ++mtime, ...extra }))),
    used: (filePath, lastUsedMs = clock.now()) => stream.onEvent(parseFsEventsMessage(fileEvent(filePath, { kinds: [], lastUsedMs }))),
    async pause() { const done = context.api.pauseWatcherCoordinatorForPackage(PROJECT); await settle(); return done; },
  };
}

test('without the native stream, chokidar gets the roots and nothing else changes', async () => {
  const f = mainFixture({ native: false });
  await settle();
  assert.deepEqual([f.watcher.added, f.stream.opened], [[DESKTOP], []]);
  assert.equal(Object.hasOwn(f.watcher, 'add'), false);
});

test('the stream covers the default roots and the exact sources outside them', async () => {
  const outside = '/work/Job/Cover.ai', f = mainFixture({ accepted: [outside, `${DESKTOP}/in.psd`] });
  await settle();
  assert.deepEqual(f.watcher.added, []);
  assert.deepEqual(f.stream.opened.map(config => [config.roots, config.exactPaths]), [[[DESKTOP], [outside]]]);
  assert.deepEqual(f.stream.opened[0].lastUsedExtensions.filter(ext => ext === '.psd' || ext === '.png'), ['.psd', '.png']);
  assert.equal(f.stream.opened[0].primaryExtensions.includes('.png'), false);
  f.event(outside, ['renamed']);
  await f.clock.advance(5000);
  assert.deepEqual(f.scans.map(entry => entry.kind), ['open']);
  f.state.files = [];
  f.api.syncAcceptedSourceWatchSubscriptions(PROJECT);
  await settle();
  assert.deepEqual(f.stream.updates.map(config => config.exactPaths), [[]]);
});

test('native saves take the same routes: .ai debounce, one presentation pass, PSD save scan, new-file add', async () => {
  const ai = `${DESKTOP}/Design.ai`, deck = `${DESKTOP}/Deck.pptx`, psd = `${DESKTOP}/Art.psd`;
  const f = mainFixture({ accepted: [ai, deck, psd] });
  await settle();
  for (let i = 0; i < 6; i++) {
    f.event(ai, ['modified']);
    f.event(deck, ['renamed'], { exists: i % 2 === 1 });
    await f.clock.advance(200);
  }
  f.event(psd, ['renamed']);
  f.event(`${DESKTOP}/Fresh.psd`, ['created']);
  await f.clock.advance(20_000);
  assert.deepEqual(f.scans.filter(entry => entry.name === 'Design.ai').map(entry => entry.kind), ['open'], 'a burst is one scan');
  assert.deepEqual(f.scans.filter(entry => entry.name === 'Deck.pptx').map(entry => entry.kind), ['open', 'embedded']);
  assert.deepEqual(f.scans.filter(entry => entry.name === 'Art.psd').map(entry => entry.kind), ['psd-save']);
  assert.deepEqual(f.staged.filter(entry => entry.name === 'Fresh.psd'), [
    { name: 'Fresh.psd', source: 'chokidar-add', reason: 'chokidar-add', forcePending: false, allowDirect: true }]);
  assert.ok(f.scans.every(entry => entry.current));
  assert.deepEqual(f.logs, []);
  assert.equal(f.clock.size(), 0);
});

test('Keynote Index and Data changes use the presentation scan, never last-used capture', async () => {
  const deck = DESKTOP + '/Deck.key', f = mainFixture({ accepted: [deck] });
  await settle();
  for (const suffix of ['Index/Metadata.iwa', 'Data/photo.png']) {
    f.event(deck + '/' + suffix, ['modified'], { lastUsedMs: f.clock.now() });
    await f.clock.advance(5000);
    assert.deepEqual(f.scans.splice(0).map(row => [row.name, row.kind]), [['Deck.key', 'open'], ['Deck.key', 'embedded']]);
    assert.ok(f.staged.every(row => row.name === 'Deck.key'));
  }
});

test('a refused save can retry identical metadata and a rapid same-size rewrite reaches admission', async () => {
  const file = DESKTOP + '/retry.psd', f = mainFixture();
  await settle();
  const identity = { mtimeMs: 10.25, ctimeNs: '1700000000000000001' };
  f.context.getBoundedChokidarAddStats = async () => null;
  f.event(file, ['created'], identity);
  await f.clock.advance(1000);
  assert.deepEqual(f.staged, []);
  f.context.getBoundedChokidarAddStats = async () => ({});
  f.event(file, ['created'], identity);
  await f.clock.advance(1000);
  assert.equal(f.staged[0].source, 'chokidar-add');
  f.event(file, ['modified'], { ...identity, ctimeNs: '1700000000000000002' });
  await f.clock.advance(5000);
  assert.deepEqual(f.scans.map(row => row.kind), ['open', 'psd-save']);
});

test('native membership builds once per revision and refreshes on add, remove and account replacement', async () => {
  const file = DESKTOP + '/logo.png', f = mainFixture();
  await settle();
  const normalize = f.context.getNormalizedPathSet;
  let builds = 0;
  f.context.getNormalizedPathSet = rows => { builds++; return normalize(rows); };
  for (let i = 0; i < 100; i++) f.used(file);
  assert.equal(builds, 1);
  f.state.files.push({ path: file });
  f.state.revision = 2;
  f.used(file);
  assert.equal(builds, 2);
  f.state.files.splice(0);
  f.state.revision++;
  f.used(file);
  assert.equal(builds, 3);
  f.account.identity = 'account-b';
  f.state.files.push({ path: file });
  f.used(file);
  assert.equal(builds, 4);
  await f.clock.advance(1000);
  assert.deepEqual(f.staged, []);
});

test('a native save during a package scan is held and replayed once', async () => {
  const ai = `${DESKTOP}/Design.ai`, f = mainFixture({ accepted: [ai] });
  await settle();
  assert.equal(await f.pause(), true);
  f.event(ai, ['modified']);
  await f.clock.advance(5000);
  assert.deepEqual(f.scans, []);
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(5000);
  assert.deepEqual(f.scans.map(entry => entry.name), ['Design.ai']);
});

const LAPSES = {
  'access lapses': f => { f.account.allowed = false; },
  'access lapses and returns': f => { f.account.generation++; },
  'the account changes': f => { f.account.identity = 'account-b'; },
  'watching stops': f => { f.project.status = 'paused'; },
};
for (const [name, lapse] of Object.entries(LAPSES)) {
  test(`nothing from the stream is written once ${name}`, async () => {
    const ai = `${DESKTOP}/Design.ai`, f = mainFixture({ accepted: [ai] });
    await settle();
    f.event(ai, ['modified']);
    f.event(`${DESKTOP}/Fresh.psd`, ['created']);
    f.used(`${DESKTOP}/logo.png`);
    await f.clock.advance(150);
    lapse(f);
    f.event(`${DESKTOP}/Later.psd`, ['created']);
    if (name !== 'the account changes') f.used(`${DESKTOP}/later.png`);
    await f.clock.advance(20_000);
    // Under a new identity of the same generation a new event is a new authority.
    const later = name === 'the account changes' ? ['Later.psd'] : [];
    assert.deepEqual(f.staged.map(entry => entry.name), later);
    assert.deepEqual(f.scans.map(entry => entry.name), later);
    assert.equal(f.clock.size(), 0);
  });
}

test('stopping closes the stream and the watcher together', async () => {
  const f = mainFixture();
  await settle();
  f.event(`${DESKTOP}/Fresh.psd`, ['created']);
  f.used(`${DESKTOP}/logo.png`);
  f.api.stopWatching(PROJECT);
  assert.deepEqual([f.stream.closed, f.watcher.closes], [1, 1]);
  await f.clock.advance(5000);
  assert.deepEqual([f.staged, f.clock.size()], [[], 0]);
});

test('runtime fallback retires plain .key folders and hands valid bundles and regular files to chokidar', async () => {
  const bundle = '/work/Deck.key', local = DESKTOP + '/Local.key', archive = '/work/Archive.key', design = '/work/Design.ai';
  const valid = '/work/Valid.key';
  const f = mainFixture({ accepted: [bundle, local, archive, design, valid], directories: [bundle, local], bundles: [valid] });
  await settle();
  const subscription = f.context.acceptedSourceWatchSubscriptions.get(PROJECT);
  const membership = f.context.getWorkingSourceMembership(f.project);
  const coverage = filePath => f.context.getWorkingSourceWatchCoverage(f.project, { path: filePath }, membership);
  assert.equal(subscription.nativeEvents, true);
  assert.equal(coverage(bundle).status, 'exact-enrolled');
  assert.equal(coverage(local).status, 'default-root');
  assert.deepEqual(f.stream.opened[0].exactPaths, [archive, bundle, design, valid]);
  assert.equal(f.stream.options.isAccepted(design), true); // warm the native index

  f.stream.onEnd('native_helper_exited');
  assert.equal(subscription.nativeEvents, false);
  assert.deepEqual([...subscription.paths.values()], [archive, design, valid]);
  assert.deepEqual(f.watcher.added, [DESKTOP, archive, design, valid]);
  assert.deepEqual(f.watcher.removed, [], 'chokidar never owned the retired folder');
  for (const filePath of [bundle, local]) {
    assert.deepEqual(plain(coverage(filePath)), { status: 'unsupported', reason: 'source-not-regular', nativeDelivery: 'unverified' });
  }
  for (const filePath of [archive, design, valid]) assert.equal(coverage(filePath).status, 'exact-enrolled');
  const checks = [];
  f.context.isAcceptedProjectFilePath = (project, filePath) => { checks.push([project.id, filePath]); return false; };
  assert.equal(f.stream.options.isAccepted(design), false);
  assert.deepEqual(checks, [[PROJECT, design]]);
  f.state.files = [];
  f.api.syncAcceptedSourceWatchSubscriptions(PROJECT);
  assert.deepEqual(f.watcher.removed, [archive, design, valid], 'later removals reach the active chokidar watcher');
});

test('late fallback from a closed watcher cannot resync its replacement', async () => {
  const bundle = '/work/Deck.key';
  const f = mainFixture({ accepted: [bundle], directories: [bundle] });
  await settle();
  const { onEnd, options } = f.stream;
  await f.watcher.close();
  f.api.installWatcher(PROJECT, 1, [DESKTOP]);
  await settle();
  const replacement = f.context.acceptedSourceWatchSubscriptions.get(PROJECT);
  f.state.files = []; // a stale sync would now retire the replacement's path
  onEnd('native_helper_exited');
  options.onFallback();
  assert.equal(replacement.nativeEvents, true);
  assert.deepEqual([...replacement.paths.values()], [bundle]);
  assert.deepEqual(replacement.watcher.added, []);
  assert.deepEqual(f.watcher.added, []);
});

test('a lost stream is logged as a code and chokidar continues with the same handlers', async () => {
  const ai = `${DESKTOP}/Design.ai`, f = mainFixture({ accepted: [ai] });
  await settle();
  f.stream.onEnd('native_helper_exited');
  assert.deepEqual(f.watcher.added, [DESKTOP]);
  assert.deepEqual(f.logs, ['[crate][watcher] native file events unavailable (native_helper_exited); chokidar is watching']);
  f.watcher.emit('change', ai);
  await f.clock.advance(5000);
  assert.deepEqual(f.scans.map(entry => entry.name), ['Design.ai']);
});

// --- Last-used evidence ---

test('a file opened for a moment is staged as pending last-used evidence, in one pass per burst', async () => {
  const f = mainFixture({ accepted: [`${DESKTOP}/mine.psd`] });
  await settle();
  f.used(`${DESKTOP}/logo.png`);
  f.used(`${DESKTOP}/logo.png`, f.clock.now() + 1);
  f.used(`${DESKTOP}/source.psd`);
  f.used(`${DESKTOP}/mine.psd`);
  await f.clock.advance(250);
  assert.deepEqual(f.staged, ['logo.png', 'source.psd'].map(name => ({
    name, source: 'lastused-poll', reason: 'lastused-broad-observer', forcePending: true, allowDirect: false })));
  assert.deepEqual(f.sent, [250]);
  assert.deepEqual(f.scans, []);
  await f.clock.advance(5000);
  assert.equal(f.clock.size(), 0);
});

test('last-used evidence needs a running design app, a time in this session and a capturable file', async () => {
  const f = mainFixture();
  await settle();
  f.used(`${DESKTOP}/before.png`, f.project.watchStartedAt - 1);
  f.used(`${DESKTOP}/at-start.png`, f.project.watchStartedAt);
  f.state.excluded.add(`${DESKTOP}/Package/out.png`);
  for (const name of ['Screenshot 1.png', 'deck.key', 'deck.pptx', '~draft.psd', 'Package/out.png', '.hidden.png',
    '.cache/a.png', 'node_modules/a.png', '~$a.psd', '1/2/3/4/deep.png', 'font.ttf', 'doc.pdf']) f.used(`${DESKTOP}/${name}`);
  f.used('/elsewhere/a.png');
  await f.clock.advance(5000);
  assert.deepEqual(f.staged.map(entry => entry.name), ['at-start.png']);

  f.staged.length = 0;
  f.context.designAppRunningCache.set(PROJECT, false);
  f.used(`${DESKTOP}/idle.png`);
  await f.clock.advance(5000);
  assert.deepEqual(f.staged, []);
});

test('last-used evidence waits out a package scan, keeps its account, and stays bounded', async () => {
  const f = mainFixture();
  await settle();
  await f.pause();
  for (let i = 0; i < 300; i++) f.used(`${DESKTOP}/${i}.png`);
  await f.clock.advance(5000);
  assert.deepEqual(f.staged, []);
  assert.equal(f.clock.size(), 1, 'one retry timer');
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(5000);
  assert.equal(f.staged.length, 256);
  assert.equal(f.staged[0].name, '44.png', 'the oldest reports go first; the Spotlight poll still finds them');

  f.staged.length = 0;
  await f.pause();
  f.used(`${DESKTOP}/old-account.png`);
  f.account.identity = 'account-b';
  f.used(`${DESKTOP}/new-account.png`);
  f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
  await f.clock.advance(5000);
  assert.deepEqual(f.staged.map(entry => entry.name), ['new-account.png']);
});

test('package pause during admitted locator refresh preserves the batch and newer reports under the original authority', async () => {
  for (const retire of ['none', 'account', 'activation', 'replacement']) {
    const f = mainFixture();
    await settle();
    f.project.workingSourceLocators = {};
    let release;
    f.context.refreshWorkingSourceLocators = () => new Promise(resolve => { release = resolve; });
    f.used(DESKTOP + '/first.png');
    f.used(DESKTOP + '/second.png');
    await f.clock.advance(250);
    assert.equal(typeof release, 'function');
    const paused = f.pause();
    f.used(DESKTOP + '/second.png');
    f.used(DESKTOP + '/third.png');
    if (retire === 'account') f.account.generation++;
    if (retire === 'activation') f.context.watchingActivationTokens.set(PROJECT, 2);
    if (retire === 'replacement') {
      f.account.identity = 'account-b';
      f.used(DESKTOP + '/new.png');
    }
    release();
    assert.equal(await paused, true);
    f.context.refreshWorkingSourceLocators = async () => {};
    await f.clock.advance(1500);
    assert.deepEqual(f.staged, []);
    f.api.resumeWatcherCoordinatorAfterPackage(PROJECT);
    await f.clock.advance(5000);
    const expected = { none: ['first.png', 'second.png', 'third.png'], replacement: ['new.png'] };
    assert.deepEqual(f.staged.map(row => row.name), expected[retire] || []);
    assert.equal(f.clock.size(), 0);
  }
});

test('access that lapses while a last-used pass waits ends that pass before it stages anything', async () => {
  for (const lapses of [false, true]) {
    const f = mainFixture();
    await settle();
    f.project.workingSourceLocators = {};
    f.context.refreshWorkingSourceLocators = async () => { if (lapses) f.account.generation++; };
    f.used(`${DESKTOP}/logo.png`);
    await f.clock.advance(5000);
    assert.equal(f.staged.length, lapses ? 0 : 1);
  }
});

// ---------------------------------------------------------------------------
// 4. The real helper and the real FSEvents
// ---------------------------------------------------------------------------

const REAL_HELPER_SKIP = process.platform === 'darwin' && new FsEventsClient().isAvailable()
  ? false : 'requires macOS and a native helper binary';

async function realStream(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'crate-fsevents-real-')));
  const desktop = path.join(dir, 'Desktop'), link = path.join(dir, 'DesktopLink'), job = path.join(dir, 'Job');
  fs.mkdirSync(path.join(desktop, '1', '2', '3', '4'), { recursive: true });
  fs.mkdirSync(job);
  fs.symlinkSync(desktop, link);
  const client = new FsEventsClient();
  t.after(async () => { await client.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); });
  const events = [], ends = [];
  const open = async (extra = {}) => {
    const stream = client.openStream({ ...CONFIG, roots: [link], exactPaths: [path.join(job, 'exact.psd')], ...extra },
      { onEvent: event => events.push(event), onEnd: code => ends.push(code) });
    await stream.ready;
    return stream;
  };
  const seen = (filePath, check = () => true) => events.some(event => event.path === filePath && check(event));
  return { dir, desktop, link, job, client, events, ends, open, seen };
}

test('real FSEvents: creates, atomic saves and exact sources are reported under the given root, ignored files are not', { skip: REAL_HELPER_SKIP }, async t => {
  const f = await realStream(t), name = value => path.join(f.desktop, value), linked = value => path.join(f.link, value);
  await f.open();
  for (const ignored of ['.hidden.psd', '~$lock.psd', 'notes.txt', '1/2/3/4/deep.psd']) fs.writeFileSync(name(ignored), 'x');
  fs.writeFileSync(path.join(f.job, 'sibling.psd'), 'x');
  fs.writeFileSync(name('1/2/3/ok.psd'), 'x');
  await waitFor(() => f.seen(linked('1/2/3/ok.psd'), event => event.exists && event.kinds.includes('created')), 'a create at depth 3');
  for (const target of [name('1/2/3/ok.psd'), path.join(f.job, 'exact.psd')]) {
    fs.writeFileSync(`${target}.tmp`, 'replacement');
    fs.renameSync(`${target}.tmp`, target);
  }
  await waitFor(() => f.seen(linked('1/2/3/ok.psd'), event => event.kinds.includes('renamed')), 'the atomic replacement');
  await waitFor(() => f.seen(path.join(f.job, 'exact.psd'), event => event.exists), 'the exact source');
  fs.unlinkSync(name('1/2/3/ok.psd'));
  await waitFor(() => f.seen(linked('1/2/3/ok.psd'), event => !event.exists), 'the removal');
  assert.deepEqual([...new Set(f.events.filter(event => event.type === 'file').map(event => event.path))].sort(),
    [path.join(f.job, 'exact.psd'), linked('1/2/3/ok.psd')].sort());
  assert.deepEqual(f.ends, []);
});

test('real FSEvents: a last-used date written to an image is read in process, and an update of paths keeps the stream', { skip: REAL_HELPER_SKIP }, async t => {
  const f = await realStream(t), image = path.join(f.desktop, 'logo.png');
  fs.writeFileSync(image, 'x');
  const stream = await f.open();
  const { pid } = f.client.child;
  await stream.update({ ...CONFIG, roots: [f.link], exactPaths: [] });
  assert.equal(f.client.child.pid, pid);
  const seconds = Math.floor(Date.now() / 1000), time = Buffer.alloc(16);
  time.writeBigInt64LE(BigInt(seconds), 0);
  time.writeBigInt64LE(500_000_000n, 8);
  execFileSync('/usr/bin/xattr', ['-wx', 'com.apple.lastuseddate#PS', time.toString('hex'), image]);
  await waitFor(() => f.seen(path.join(f.link, 'logo.png'), event => event.lastUsedMs === seconds * 1000 + 500), 'the last-used date');
});

test('real helper: stdin EOF ends a streaming process with exit 0', { skip: REAL_HELPER_SKIP }, async t => {
  const f = await realStream(t);
  await f.open();
  const { child } = f.client;
  child.stdin.end();
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 'exit on EOF', 5000);
  assert.equal(child.exitCode, 0);
});
