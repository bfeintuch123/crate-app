'use strict';

// Minimal real-browser driver for the production renderer: Chrome over a
// private --remote-debugging-pipe, the real index.html/styles.css/app.js and a
// synthetic in-page bridge. It sends real keyboard and mouse input through
// CDP, so focus, Tab order and native button activation are the browser's.
// No Crate data, network, or private paths are used; the profile is temporary.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const childProcess = require('node:child_process');
const ciChrome = require('../scripts/ci-chrome');

function findBrowser() {
  const pinned = ciChrome.pinnedBrowser();
  if (pinned) return pinned;
  for (const candidate of [process.env.CRATE_UI_TEST_BROWSER, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']) {
    if (candidate && path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function productionPage(rendererDir, bootstrapSource) {
  const index = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
  const html = index
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]+>/u, '')
    .replace(/<link[^>]+https:\/\/fonts\.googleapis\.com[^>]+>/u, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gu, '')
    .replace('<head>', `<head><base href="${pathToFileURL(rendererDir + path.sep).href}">`);
  const cut = html.lastIndexOf('</body>');
  return html.slice(0, cut) +
    '<script src="app.js"></script><script>document.removeEventListener("DOMContentLoaded", init);\n' +
    bootstrapSource + '\nwindow.__pageReady = true;</script></body></html>';
}

// Keeps the original failure primary while reporting every cleanup failure.
function combineFailures(primary, ...cleanup) {
  const extra = cleanup.flatMap(error => error instanceof AggregateError && error.cleanup ? error.errors : [error]).filter(Boolean);
  if (!extra.length) return primary;
  const combined = new AggregateError([primary, ...extra],
    `${primary?.message || primary}; cleanup also failed: ${extra.map(error => error.message).join('; ')}`, { cause: primary });
  combined.primary = primary;
  return combined;
}

function cleanupFailure(errors) {
  if (!errors.length) return null;
  if (errors.length === 1) return errors[0];
  const combined = new AggregateError(errors, `browser cleanup failed: ${errors.map(error => error.message).join('; ')}`);
  combined.cleanup = true;
  return combined;
}

// Shared by the Chrome pipe and the hidden Electron window in the CPU replay.
function pageControls(call) {
  return {
    async emulateReducedMotion(enabled) {
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: enabled ? 'reduce' : 'no-preference' }] });
    },
    async setCpuSlowdown(rate) {
      await call('Emulation.setCPUThrottlingRate', { rate });
    },
    async startCpuMetrics() {
      await call('Performance.enable', { timeDomain: 'threadTicks' });
      return async () => {
        const { metrics } = await call('Performance.getMetrics');
        const value = metrics.find(metric => metric.name === 'ThreadTime')?.value;
        if (!Number.isFinite(value)) throw new Error('Renderer thread CPU clock unavailable');
        return value * 1000;
      };
    },
  };
}

const browserProbes = new Set([
  'controls', 'controls-reduced-motion', 'keyboard', 'in-flight', 'needs-save', 'virtual-list', 'remembered-record', 'font-rows',
]);

async function launch({ browser, rendererDir, bootstrapSource, width = 1100, height = 760, isolated = false, probe }) {
  const pinned = process.env.CRATE_UI_TEST_BROWSER_PIN === '1' && browser === process.env.CRATE_UI_TEST_BROWSER;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  // processExited: an actual exit/close of the spawned process was observed.
  // transportFailure: the CDP pipe (or the spawn) failed; the process may still be alive.
  let directory = null, child = null, nextId = 0, buffer = '', processExited = false, transportFailure = null, closed = false;
  const tracing = browserProbes.has(probe) && Number.isInteger(width) && Number.isInteger(height);
  const started = performance.now();
  // The guard can stop the worker before cleanup. Emit each stage immediately,
  // matching its process group to the guard without logging CDP traffic or paths.
  function trace(event, code, signal) {
    if (!tracing || !Number.isInteger(child?.pid)) return;
    try {
      const record = { probe, width, height, pgid: child.pid, ms: Math.round(performance.now() - started), event, code, signal };
      fs.writeSync(2, `asset-controls-browser ${JSON.stringify(record)}\n`);
    } catch (_) { /* Diagnostics must never change the test or its cleanup. */ }
  }
  const pending = new Map();
  const rejectPending = error => {
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  };
  const failTransport = error => {
    if (!transportFailure) trace('transport-error');
    transportFailure ||= error;
    rejectPending(transportFailure);
  };
  const markExited = (code, signal) => {
    if (!processExited) trace('exit', code, signal);
    processExited = true;
    rejectPending(transportFailure || new Error('browser exited'));
  };
  const waitForExit = async timeoutMs => {
    const deadline = Date.now() + timeoutMs;
    while (!processExited && Date.now() < deadline) await sleep(25);
    return processExited;
  };
  // Ends the owned browser process group and removes the fixture directory.
  // Every cleanup failure is collected; none is swallowed except an already
  // absent group (ESRCH). Only the detached group this launch spawned is signalled.
  async function close() {
    if (closed) return;
    closed = true;
    const errors = [];
    try {
      const owned = child && Number.isInteger(child.pid) && child.pid > 0;
      if (owned && !processExited) {
        if (!transportFailure) {
          try { await Promise.race([send('Browser.close'), sleep(3000)]); } catch (_) { /* fall through to termination */ }
          await waitForExit(5000);
        }
        if (!processExited) {
          trace('group-kill-requested');
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') errors.push(error); }
          if (!await waitForExit(5000)) errors.push(new Error(`browser process group ${child.pid} did not exit after SIGKILL`));
        }
      }
      for (const stream of child ? [child.stdio[3], child.stdio[4]] : []) stream?.destroy();
      if (pinned) {
        try { ciChrome.verifyIdentity(browser); } catch (error) { errors.push(error); }
      }
    } finally {
      if (directory) {
        try { fs.rmSync(directory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
      }
    }
    const failure = cleanupFailure(errors);
    if (failure) throw failure;
  }
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (transportFailure || processExited || !child) { reject(transportFailure || new Error('browser exited')); return; }
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    child.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0', error => {
      if (error) failTransport(error);
    });
    if (method === 'Browser.close') trace('close-requested');
  });
  try {
    if (pinned) ciChrome.verifyIdentity(browser);
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crate-asset-controls-'));
    const page = path.join(directory, 'fixture.html');
    fs.writeFileSync(page, productionPage(rendererDir, bootstrapSource));
    child = childProcess.spawn(browser, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-component-update', '--allow-file-access-from-files',
      ...(isolated ? ['--use-mock-keychain', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND'] : []),
      '--hide-scrollbars', '--force-device-scale-factor=1',
      `--user-data-dir=${path.join(directory, 'profile')}`, `--window-size=${width},${height}`,
      '--remote-debugging-pipe', pathToFileURL(page).href,
    ], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      ...(isolated ? { env: { HOME: directory, TMPDIR: directory, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } } : {}),
    });
    // A failed spawn (for example EACCES) is reported asynchronously; handle it
    // and any pipe error so the test fails cleanly instead of crashing Node.
    child.once('spawn', () => trace('spawn'));
    child.on('error', error => failTransport(error));
    child.on('exit', markExited);
    child.on('close', markExited);
    for (const stream of [child.stdio[3], child.stdio[4]]) stream?.on('error', error => failTransport(error));
    child.stdio[4]?.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let end;
      while ((end = buffer.indexOf('\0')) !== -1) {
        const message = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        const waiter = message.id !== undefined && pending.get(message.id);
        if (!waiter) continue;
        pending.delete(message.id);
        if (waiter.method === 'Browser.close') trace(message.error ? 'close-rejected' : 'close-acknowledged');
        if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
        else waiter.resolve(message.result);
      }
    });
    let target;
    for (let attempt = 0; attempt < 100 && !target; attempt += 1) {
      const { targetInfos } = await send('Target.getTargets');
      target = targetInfos.find(info => info.type === 'page' && info.url.startsWith('file://'));
      if (!target) await sleep(50);
    }
    if (!target) throw new Error('page target unavailable');
    const { sessionId } = await send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    async function evaluate(expression) {
      const result = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) {
        throw new Error(`page: ${result.exceptionDetails.exception?.description || result.exceptionDetails.text}`);
      }
      return result.result.value;
    }
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (await evaluate('window.__pageReady === true && document.readyState === "complete"').catch(() => false)) {
        trace('page-ready');
        break;
      }
      await sleep(50);
    }
    await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    const keys = {
      Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
    };
    async function press(name, modifiers = 0) {
      const key = keys[name];
      await call('Input.dispatchKeyEvent', { type: 'keyDown', modifiers, ...key });
      await call('Input.dispatchKeyEvent', { type: 'keyUp', modifiers, key: key.key, code: key.code, windowsVirtualKeyCode: key.windowsVirtualKeyCode });
    }
    async function clickAt(x, y, clickCount = 1) {
      await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount });
      await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount });
    }
    async function moveAway() { await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }); }
    async function screenshot(file) {
      const { data } = await call('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    }
    async function setViewport(nextWidth, nextHeight) {
      await call('Emulation.setDeviceMetricsOverride', { width: nextWidth, height: nextHeight, deviceScaleFactor: 1, mobile: false });
    }
    return { evaluate, press, clickAt, moveAway, screenshot, setViewport, close, sleep, ...pageControls(call) };
  } catch (error) {
    try { await close(); } catch (cleanupError) { throw combineFailures(error, cleanupError); }
    throw error;
  }
}

// Runs a test body against a page and always closes it. A failing body stays
// the primary failure even when closing the browser also fails.
async function withBrowserPage(options, run, launcher = launch) {
  const page = await launcher(options);
  let failure = null;
  try { return await run(page); }
  catch (error) { failure = error; throw error; }
  finally {
    try { await page.close(); }
    catch (cleanupError) {
      // A throw from finally replaces the pending one, so report both here.
      throw failure ? combineFailures(failure, cleanupError) : cleanupError;
    }
  }
}

module.exports = { findBrowser, launch, withBrowserPage, combineFailures, productionPage, pageControls };
