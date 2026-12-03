# Linux development smoke

A Linux development host is for source work and review only: reading and editing source, inspecting diffs, and running `git diff --check`.

Do not run the test suite on Linux. Tests run only through the existing guarded route in `AGENTS.md` (Running Tests): `node scripts/run-tests.js` on macOS, and the hosted macOS CI in `.github/workflows/security-gate.yml`. The guard refuses to run on Linux (exit 125).

Linux work does not replace the required hosted macOS CI or native QA.
