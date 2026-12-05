'use strict';
// DIAG PROBE ONLY (neon-sqlite-diag, never merge).
// Targeted SQLite packaging + empty-workspace diagnostic for Crate PR #385
// on unchanged commit f804daa48a64992089fd7fe9344efe1906322a30.
//
// Sizing:
//   - SQLite only: up to 3 runs (ORDER='sqlite,sqlite,sqlite'), 10k synthetic
//     Figma assets each, isolated child process + fresh synthetic profile +
//     fresh TMPDIR per run.
//   - Per-child cap: 22 min (1320 s) -> SIGTERM (+5 s grace -> SIGKILL).
//   - Start-new-run budget: 26 min (1560 s):
//       * Run 1 starts at t = 0 min, ends by <= 22.1 min.
//       * Run 2 always starts (t <= 22.1 < 26.0 min), ends by <= 44.2 min.
//       * Run 3 starts only if Runs 1 + 2 complete within 26.0 min, ending by
//         <= 48.1 min (2886 s).
//   - Fits GitHub's 60-min job timeout (with ~5 min CI setup) and the
//     3400 s (56.67 min) memory guard deadline with >8 min margin.
const { test } = require('node:test');
const assert = require('./bounded-assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const CHILD = path.join(__dirname, 'neon-sqlite-diag-child.js');
const COUNT = Number(process.env.PKG_COUNT || 10000);
const ORDER = (process.env.PKG_ORDER || 'sqlite,sqlite,sqlite')
  .split(',')
  .map(item => item.trim())
  .filter(Boolean);
const BUDGET_MS = Number(process.env.PKG_BUDGET_MS || 26 * 60 * 1000);
const CHILD_CAP_MS = Number(process.env.PKG_CHILD_CAP_MS || 22 * 60 * 1000);
const SIGTERM_GRACE_MS = 5000;
const started = Date.now();
const runs = [];

function sanitizeLine(text) {
  let out = String(text || '');
  for (const [needle, token] of [
    [os.homedir(), '<realhome>'],
    [os.tmpdir(), '<tmp>'],
    [ROOT, '<repo>'],
  ]) {
    if (needle && needle.length > 1) out = out.split(needle).join(token);
  }
  return out.replace(/\/(?:private\/)?(?:var|tmp|Users)\/[^\s"')]+/g, '<path>');
}

function runIsolatedChild({ seq, backend }) {
  return new Promise((resolve) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `neon-sqlite-run-${seq}-`));
    const out = path.join(tmp, 'result.json');
    const childStartedAt = Date.now();
    let timedOut = false;
    let sigkillSent = false;
    let stdoutTail = '';
    let stderrTail = '';
    let stderrLinesRelayed = 0;
    const stderrRing = [];
    const liveTracker = {
      lastStageStart: null,
      lastStageEnd: null,
      lastHeartbeat: null,
      wsAttemptsSeen: 0,
    };

    const child = spawn(process.execPath, [CHILD], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: '',
        TMPDIR: tmp,
        CRATE_SFI_BACKEND: backend,
        CRATE_NEON_WORKSPACE_DIAG: '1',
        CRATE_LOG_PACKAGE_TIMING: '1',
        PKG_SEQ: String(seq),
        PKG_COUNT: String(COUNT),
        PKG_OUT: out,
      },
    });

    const handleStdoutLine = (line) => {
      if (!line) return;
      console.log(line);
      if (line.startsWith('STAGE_START ')) {
        try { liveTracker.lastStageStart = JSON.parse(line.slice('STAGE_START '.length)); } catch (_) {}
      } else if (line.startsWith('STAGE_END ')) {
        try { liveTracker.lastStageEnd = JSON.parse(line.slice('STAGE_END '.length)); } catch (_) {}
      } else if (line.startsWith('STAGE_HEARTBEAT ')) {
        try { liveTracker.lastHeartbeat = JSON.parse(line.slice('STAGE_HEARTBEAT '.length)); } catch (_) {}
      } else if (line.startsWith('WS_ATTEMPT ')) {
        liveTracker.wsAttemptsSeen += 1;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutTail += chunk;
      let idx;
      while ((idx = stdoutTail.indexOf('\n')) !== -1) {
        const line = stdoutTail.slice(0, idx).replace(/\r$/, '');
        stdoutTail = stdoutTail.slice(idx + 1);
        handleStdoutLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail += chunk;
      let idx;
      while ((idx = stderrTail.indexOf('\n')) !== -1) {
        const line = sanitizeLine(stderrTail.slice(0, idx).replace(/\r$/, '')).slice(0, 400);
        stderrTail = stderrTail.slice(idx + 1);
        if (!line) continue;
        stderrRing.push(line);
        if (stderrRing.length > 20) stderrRing.shift();
        if (stderrLinesRelayed < 50) {
          stderrLinesRelayed += 1;
          console.log(`CHILD_STDERR ${JSON.stringify({ seq, line })}`);
        }
      }
    });

    let killTimer = null;
    const capTimer = setTimeout(() => {
      timedOut = true;
      console.log(`CHILD_CAP_HIT ${JSON.stringify({
        seq,
        backend,
        childMs: Date.now() - childStartedAt,
        sending: 'SIGTERM',
        lastStageStart: liveTracker.lastStageStart,
      })}`);
      try { child.kill('SIGTERM'); } catch (_) {}
      killTimer = setTimeout(() => {
        sigkillSent = true;
        console.log(`CHILD_SIGKILL ${JSON.stringify({ seq, backend, childMs: Date.now() - childStartedAt })}`);
        try { child.kill('SIGKILL'); } catch (_) {}
      }, SIGTERM_GRACE_MS);
    }, CHILD_CAP_MS);

    child.on('close', (code, signal) => {
      clearTimeout(capTimer);
      if (killTimer) clearTimeout(killTimer);
      if (stdoutTail.trim()) handleStdoutLine(stdoutTail.trim());
      if (stderrTail.trim()) {
        const line = sanitizeLine(stderrTail.trim()).slice(0, 400);
        stderrRing.push(line);
        if (stderrRing.length > 20) stderrRing.shift();
        if (stderrLinesRelayed < 50) {
          console.log(`CHILD_STDERR ${JSON.stringify({ seq, line })}`);
        }
      }
      const childMs = Date.now() - childStartedAt;
      let record = null;
      try { record = JSON.parse(fs.readFileSync(out, 'utf8')); } catch (_) { record = null; }
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}

      if (!record) {
        const wasKilled = timedOut || Boolean(signal);
        resolve({
          seq,
          backend,
          status: wasKilled ? 'killed-at-cap' : 'no-result',
          label: wasKilled ? 'UNKNOWN' : 'HARNESS',
          failedStep: liveTracker.lastStageStart ? liveTracker.lastStageStart.step : null,
          childMs,
          exit: code,
          signal: signal || null,
          timedOut,
          sigkillSent,
          liveTracker,
          stderr: stderrRing,
        });
        return;
      }

      resolve({
        seq,
        childMs,
        exit: code,
        signal: signal || null,
        timedOut,
        sigkillSent,
        ...record,
      });
    });
  });
}

test('PKG neon-sqlite-diag: 10k SQLite one-click import to package + empty-workspace diagnostic (probe only)', { timeout: 52 * 60 * 1000 }, async () => {
  console.log(`PKG_SIZING ${JSON.stringify({
    order: ORDER,
    count: COUNT,
    childCapMs: CHILD_CAP_MS,
    budgetMs: BUDGET_MS,
    sigtermGraceMs: SIGTERM_GRACE_MS,
    workspaceDiag: true,
    packageTiming: true,
  })}`);

  for (let index = 0; index < ORDER.length; index++) {
    const backend = ORDER[index];
    const seq = index + 1;
    const elapsedBefore = Date.now() - started;
    if (elapsedBefore > BUDGET_MS) {
      const skipped = { seq, backend, status: 'NOT-RUN', reason: 'budget', elapsedMs: elapsedBefore };
      runs.push(skipped);
      console.log(`PKG_RUN ${JSON.stringify(skipped)}`);
      continue;
    }
    const entry = await runIsolatedChild({ seq, backend });
    runs.push(entry);
    console.log(`PKG_RUN ${JSON.stringify(entry)}`);
  }

  for (const backend of [...new Set(ORDER)]) {
    const mine = runs.filter(entry => entry.backend === backend && entry.status !== 'NOT-RUN');
    const failures = mine.filter(entry => entry.status !== 'OK' && entry.status !== 'OK-AFTER-REFRESH');
    const byLabel = {};
    for (const entry of failures) {
      const key = `${entry.label || 'UNKNOWN'}@${entry.failedStep || entry.status}`;
      byLabel[key] = (byLabel[key] || 0) + 1;
    }
    console.log(`PKG_SUMMARY ${JSON.stringify({
      backend,
      runs: mine.length,
      notRun: runs.filter(entry => entry.backend === backend && entry.status === 'NOT-RUN').length,
      ok: mine.filter(entry => entry.status === 'OK').length,
      okAfterRefresh: mine.filter(entry => entry.status === 'OK-AFTER-REFRESH').length,
      failures: byLabel,
      gateFails: mine.filter(entry => entry.gate === 'FAIL').length,
      childMsMean: mine.length ? Math.round(mine.reduce((sum, entry) => sum + entry.childMs, 0) / mine.length) : null,
    })}`);
  }
  console.log(`PKG_DONE ${JSON.stringify({ runs: runs.length, elapsedMs: Date.now() - started })}`);
  const bad = runs.filter(entry => entry.status !== 'OK' && entry.status !== 'OK-AFTER-REFRESH' && entry.status !== 'NOT-RUN');
  assert.equal(
    bad.length,
    0,
    `every run packaged all ${COUNT} assets with the expected bytes: ${JSON.stringify(bad.map(entry => [entry.seq, entry.backend, entry.label, entry.failedStep || entry.status]))}`
  );
});
