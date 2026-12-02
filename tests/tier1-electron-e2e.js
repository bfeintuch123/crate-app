'use strict';

// Tier 1 automated real-Electron E2E smoke test.
//
// Launches the real Electron runtime, real main.js, real sandboxed preload.js,
// real renderer/index.html + app.js, real parsers/psd.js worker pool, and real
// disk packager against a fresh isolated temp userData dir and synthetic golden
// PSD fixture -- with ZERO changes to production files and ZERO new npm deps.
//
// Run on any macOS machine with Electron installed:
//   node_modules/.bin/electron tests/tier1-electron-e2e.js
// Optional: set CRATE_E2E_SHOW=1 to show the BrowserWindow while running.
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const {
  createTier1Fixture,
  verifyTier1PackageOutput,
  cleanupTier1Fixture,
} = require('./tier1-e2e-fixture');

if (!process.versions || !process.versions.electron) {
  console.error('Tier 1 E2E must be launched with the Electron binary (e.g. node_modules/.bin/electron tests/tier1-electron-e2e.js).');
  process.exit(2);
}

const realElectron = require('electron');
const { app } = realElectron;

const SHOW_WINDOW = process.env.CRATE_E2E_SHOW === '1';
const HARD_TIMEOUT_MS = Number(process.env.CRATE_E2E_TIMEOUT_MS || 90_000);
const STEP_TIMEOUT_MS = 20_000;

const fixture = createTier1Fixture();
app.setPath('userData', fixture.userDataDir);

let capturedMainWindow = null;
let dialogMode = 'add-files';
const rendererErrors = [];
const stepTimings = [];
const startedAt = Date.now();

class SyntheticLocalAccountSession extends EventEmitter {
  constructor() {
    super();
    this.generation = 1;
    this.revision = 1;
    this.status = {
      revision: 1,
      state: 'signed_in',
      identity: {
        id: 'tier1-e2e-local',
        email: 'tier1-smoke@local.test',
        name: 'Tier 1 Smoke',
        providers: ['local'],
      },
      message: '',
    };
  }
  canUseWorkspace() {
    return true;
  }
  snapshot() {
    return { ...structuredClone(this.status), canUseWorkspace: true };
  }
  async initialize() {
    return this.snapshot();
  }
  async restore() {
    return this.snapshot();
  }
  async refresh() {
    return this.snapshot();
  }
  async startSignIn() {
    return this.snapshot();
  }
  async signOut() {
    return this.snapshot();
  }
  async manage() {
    return this.snapshot();
  }
  dispose() {}
}

class HeadlessTrayStub extends EventEmitter {
  setToolTip() {}
  setTitle() {}
  setContextMenu() {}
  setImage() {}
  destroy() {}
  isDestroyed() { return false; }
}

class HeadlessNotificationStub extends EventEmitter {
  static isSupported() { return false; }
  show() {}
  close() {}
}

const RealBrowserWindow = realElectron.BrowserWindow;
const ProxiedBrowserWindow = new Proxy(RealBrowserWindow, {
  construct(Target, args, newTarget) {
    const adjustedArgs = [...args];
    if (!SHOW_WINDOW && adjustedArgs[0] && typeof adjustedArgs[0] === 'object') {
      adjustedArgs[0] = { ...adjustedArgs[0], show: false, focusable: false };
    }
    const win = Reflect.construct(Target, adjustedArgs, Target);
    capturedMainWindow = win;
    if (!SHOW_WINDOW) {
      win.show = () => {};
      win.showInactive = () => {};
      win.focus = () => {};
    }
    win.webContents.on('console-message', (_event, level, message) => {
      if (level >= 3) {
        rendererErrors.push(`console.error: ${message}`);
      }
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      rendererErrors.push(`render-process-gone: ${JSON.stringify(details)}`);
    });
    return win;
  },
});

const electronProxy = new Proxy(realElectron, {
  get(target, prop, receiver) {
    if (prop === 'BrowserWindow') return ProxiedBrowserWindow;
    if (prop === 'Tray') return HeadlessTrayStub;
    if (prop === 'Notification') return HeadlessNotificationStub;
    if (prop === 'dialog') {
      return {
        ...target.dialog,
        async showOpenDialog(...args) {
          const opts = args.length === 2 ? args[1] : args[0];
          const props = Array.isArray(opts?.properties) ? opts.properties : [];
          if (props.includes('openDirectory') || dialogMode === 'select-output') {
            return { canceled: false, filePaths: [fixture.packageOutDir] };
          }
          return { canceled: false, filePaths: [fixture.psdPath] };
        },
        async showMessageBox() {
          return { response: 0, checkboxChecked: false };
        },
      };
    }
    if (prop === 'shell') {
      return {
        ...target.shell,
        async openExternal() {},
        async openPath() { return ''; },
        showItemInFolder() {},
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});

// Intercept ONLY electron boundary + local test account session before loading real main.js.
const originalLoad = Module._load;
const accountSessionAbsPath = path.resolve(__dirname, '..', 'account-session.js');
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'electron') return electronProxy;
  if (request === './account-session' || request === accountSessionAbsPath) {
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (resolved === accountSessionAbsPath) {
      const actual = originalLoad.call(this, request, parent, isMain);
      return { ...actual, AccountSession: SyntheticLocalAccountSession };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function evalInPage(fn, ...args) {
  if (!capturedMainWindow || capturedMainWindow.isDestroyed()) {
    throw new Error('Main BrowserWindow is not available.');
  }
  const serializedArgs = args.map(arg => JSON.stringify(arg)).join(', ');
  const expression = `(${fn.toString()})(${serializedArgs})`;
  return capturedMainWindow.webContents.executeJavaScript(expression, true);
}

async function waitFor(label, predicateFn, timeoutMs = STEP_TIMEOUT_MS, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicateFn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastError ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out waiting for: ${label}${suffix}`);
}

async function runStep(name, fn) {
  const t0 = Date.now();
  const result = await fn();
  const elapsedMs = Date.now() - t0;
  stepTimings.push({ name, elapsedMs, status: 'PASS' });
  console.log(`[tier1-e2e] PASS ${name} (${elapsedMs} ms)`);
  return result;
}

async function runSmokeScenario() {
  await runStep('1. Boot real main.js + preload.js + renderer', async () => {
    await waitFor('mainWindow creation', () => capturedMainWindow && !capturedMainWindow.isDestroyed());
    await waitFor('renderer #btn-start-project visible', async () => evalInPage(() => {
      const btn = document.getElementById('btn-start-project');
      return !!(window.crate && btn && !btn.closest('.hidden'));
    }));
  });

  await runStep('2. Enable diagnostic reports via real settings IPC', async () => {
    await evalInPage(async () => {
      await window.crate.updateSetting('includeDiagnosticReport', true);
      const settings = await window.crate.getSettings();
      if (!settings || settings.includeDiagnosticReport !== true) {
        throw new Error('includeDiagnosticReport setting did not persist.');
      }
    });
  });

  await runStep('3. Create project via real UI form', async () => {
    await evalInPage(() => {
      document.getElementById('btn-start-project').click();
      const input = document.getElementById('input-project-name');
      input.value = 'Tier1 Smoke';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btn-create-project').click();
    });
    await waitFor('#files-view active with Tier1 Smoke', async () => evalInPage(() => {
      const view = document.getElementById('files-view');
      const nameEl = document.getElementById('files-project-name');
      return !!(view && !view.classList.contains('hidden') && nameEl && nameEl.textContent.trim() === 'Tier1 Smoke');
    }));
  });

  await runStep('4. Add golden PSD via real projects:add-files + parsers/psd.js', async () => {
    dialogMode = 'add-files';
    await evalInPage(() => {
      document.getElementById('btn-add-files').click();
    });

    await waitFor('Brand_Hero.psd admitted and existing assets prompt or metrics updated', async () => evalInPage(() => {
      const modal = document.getElementById('modal-existing-assets');
      if (modal && !modal.classList.contains('hidden')) {
        const includeBtn = document.getElementById('btn-include-existing-assets');
        if (includeBtn) includeBtn.click();
      }
      const list = document.getElementById('project-file-list');
      const text = list ? list.textContent : '';
      const existing = Number(document.getElementById('metric-existing-count')?.textContent || '0');
      const added = Number(document.getElementById('metric-added-count')?.textContent || '0');
      const totalAssets = existing + added;
      return text.includes('Brand_Hero.psd') && totalAssets >= 1 ? { totalAssets, existing, added } : null;
    }));
  });

  await runStep('5. Toggle asset exclude/include in Review Assets UI', async () => {
    await evalInPage(() => {
      document.getElementById('btn-review-assets').click();
    });
    await waitFor('#asset-review-workspace visible', async () => evalInPage(() => {
      const ws = document.getElementById('asset-review-workspace');
      return !!(ws && !ws.classList.contains('hidden'));
    }));

    const toggleMode = await waitFor('an enabled Exclude control in Review Assets', async () => evalInPage(() => {
      const skipAll = document.getElementById('btn-skip-all-existing');
      if (skipAll && !skipAll.disabled && !skipAll.closest('.hidden')) {
        skipAll.click();
        return 'batch-skip';
      }
      const rowExclude = document.querySelector('#existing-assets-list button[data-action="exclude"]:not([disabled]), #added-assets-list button[data-action="exclude"]:not([disabled]), #file-list button.asset-action-btn:not([disabled])');
      if (rowExclude) {
        rowExclude.click();
        return 'row-exclude';
      }
      return null;
    }));

    await waitFor(`excluded count >= 1 after ${toggleMode}`, async () => evalInPage(() => {
      const count = Number(document.getElementById('filter-count-excluded')?.textContent || '0');
      return count >= 1;
    }));

    await evalInPage(() => {
      const includeAll = document.getElementById('btn-include-all-existing');
      if (includeAll && !includeAll.disabled && !includeAll.closest('.hidden')) {
        includeAll.click();
        return;
      }
      const rowInclude = document.querySelector('#file-list button[data-action="include"]:not([disabled]), #file-list button[data-action="restore"]:not([disabled])');
      if (rowInclude) rowInclude.click();
    });
    await waitFor('excluded count returns to 0 after re-include', async () => evalInPage(() => {
      const count = Number(document.getElementById('filter-count-excluded')?.textContent || '0');
      return count === 0;
    }));

    await evalInPage(() => {
      document.getElementById('btn-review-assets-continue').click();
    });
    await waitFor('returned from Review Assets to project dashboard', async () => evalInPage(() => {
      const ws = document.getElementById('asset-review-workspace');
      return !!(ws && ws.classList.contains('hidden'));
    }));
  });

  const packageResult = await runStep('6. Package Project via real Package Review modal', async () => {
    dialogMode = 'select-output';
    await evalInPage(() => {
      document.getElementById('btn-package').click();
    });
    await waitFor('#modal-package visible and review ready', async () => evalInPage(() => {
      const modal = document.getElementById('modal-package');
      const changeBtn = document.getElementById('btn-change-dest');
      const confirmBtn = document.getElementById('btn-confirm-package');
      return !!(modal && !modal.classList.contains('hidden') && changeBtn && !changeBtn.disabled && confirmBtn && !confirmBtn.disabled);
    }));

    await evalInPage(() => {
      document.getElementById('btn-change-dest').click();
    });
    await waitFor('destination folder applied and Confirm Package enabled', async () => evalInPage(() => {
      const destText = document.getElementById('modal-dest-path')?.textContent?.trim() || '';
      const confirmBtn = document.getElementById('btn-confirm-package');
      return !!(confirmBtn && !confirmBtn.disabled && destText === 'Selected output folder');
    }));

    await evalInPage(() => {
      document.getElementById('btn-confirm-package').click();
    });

    return waitFor('#modal-success visible (Package Complete)', async () => evalInPage(() => {
      const modal = document.getElementById('modal-success');
      if (!modal || modal.classList.contains('hidden')) return null;
      return {
        title: document.getElementById('success-title')?.textContent?.trim() || '',
        message: document.getElementById('success-message')?.textContent?.trim() || '',
        successPath: document.getElementById('success-path')?.textContent?.trim() || '',
      };
    }), 30_000);
  });

  await runStep('7. Verify packaged files on disk match UI and golden hashes', async () => {
    const outEntries = fs.readdirSync(fixture.packageOutDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => path.join(fixture.packageOutDir, entry.name));
    if (outEntries.length !== 1) {
      throw new Error(`Expected exactly 1 packaged folder in ${fixture.packageOutDir}, found ${outEntries.length}`);
    }
    const packagedDir = outEntries[0];
    const verified = verifyTier1PackageOutput(packagedDir, fixture);
    if (packageResult.title !== 'Package Complete') {
      throw new Error(`Unexpected success modal title: ${packageResult.title}`);
    }
    if (rendererErrors.length > 0) {
      throw new Error(`Renderer errors observed during E2E: ${rendererErrors.join(' | ')}`);
    }
    return verified;
  });
}

const hardTimer = setTimeout(() => {
  console.error(`[tier1-e2e] FAIL hard timeout exceeded (${HARD_TIMEOUT_MS} ms)`);
  cleanupTier1Fixture(fixture);
  app.exit(1);
}, HARD_TIMEOUT_MS);

// Load the 100% real production main.js.
require('../main.js');

app.whenReady().then(async () => {
  try {
    await runSmokeScenario();
    clearTimeout(hardTimer);
    const totalMs = Date.now() - startedAt;
    console.log(`[tier1-e2e] ALL ${stepTimings.length} STEPS PASSED in ${totalMs} ms`);
    await sleep(150);
    cleanupTier1Fixture(fixture);
    app.exit(0);
  } catch (err) {
    clearTimeout(hardTimer);
    console.error('[tier1-e2e] FAIL:', err && err.stack ? err.stack : err);
    if (rendererErrors.length > 0) {
      console.error('[tier1-e2e] Renderer errors:', rendererErrors);
    }
    cleanupTier1Fixture(fixture);
    app.exit(1);
  }
});
