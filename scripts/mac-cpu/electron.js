'use strict';

// Test-only entry point for an existing development Electron on a Mac with
// no Chrome. Keep all windows hidden and use Chromium's in-process CDP API.
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const { productionPage, pageControls } = require('../../tests/asset-controls-cdp-helper');
const { compare } = require('../mac-cpu-simulation');
const { openRenderer } = require('./renderer');

const root = process.cwd();
const output = path.join(root, 'renderer-output.json');
let stage = 'startup';

async function openPage({ rendererDir, bootstrapSource }) {
  stage = 'page setup';
  const page = path.join(rendererDir, 'fixture.html');
  fs.writeFileSync(page, productionPage(rendererDir, bootstrapSource), { flag: 'wx' });
  const win = new BrowserWindow({
    show: false, focusable: false, width: 1100, height: 760, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  try {
    const contents = win.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await win.loadFile(page);
    stage = 'debugger attach';
    contents.debugger.attach('1.3');
    const call = (method, params) => contents.debugger.sendCommand(method, params);
    await call('Emulation.setDeviceMetricsOverride', { width: 1100, height: 760, deviceScaleFactor: 1, mobile: false });
    return {
      ...pageControls(call),
      evaluate(expression) {
        stage = expression === 'startFixture()' ? 'fixture or CPU clock' : 'refresh or CPU timing';
        return contents.executeJavaScript(expression);
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

async function main() {
  const { size, profiles, runs } = JSON.parse(fs.readFileSync(path.join(root, 'renderer-input.json'), 'utf8'));
  const profile = path.join(root, 'electron-profile');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setAppLogsPath(path.join(root, 'electron-logs'));
  app.setActivationPolicy('accessory');
  app.disableHardwareAcceleration();
  app.on('window-all-closed', () => {});
  await app.whenReady();
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  session.defaultSession.webRequest.onBeforeRequest(({ url }, done) => {
    done({ cancel: !url.startsWith('file:') && !url.startsWith('data:') });
  });
  const result = await compare(key =>
    openRenderer(path.join(root, 'renderer-' + key), size, key === 'after', openPage), profiles, runs);
  return { driver: 'Electron ' + process.versions.electron, ...result };
}

function finish(result, status) {
  try { fs.writeFileSync(output, JSON.stringify(result), { flag: 'wx' }); }
  finally { app.exit(status); }
}

if (process.env.HOME !== root || !fs.existsSync(path.join(root, 'renderer-input.json'))) app.exit(1);
else main().then(result => finish(result, 0), () => finish({ stage }, 1));
