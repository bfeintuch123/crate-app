# Crate Tier 2 Signed-DMG and Live-Adobe Smoke Playbook

## Purpose
Run a fast, repeatable **5-minute native-only smoke check** on Jenna's Mac once per weekly tester beta (or for Adobe/macOS-native PRs), verifying the real signed/notarized DMG, Gatekeeper launch, native macOS file pickers, and live Photoshop/Illustrator link integrity without contaminating Jenna's real Crate profile or original design files.

## When To Use
- **Run once per shipped weekly tester beta** (after the signed/notarized DMG is ready and before handing the build to Jenna for weekly real-work testing).
- **Optional for Adobe/macOS-native PRs** (Photoshop/Illustrator/InDesign live watcher, native file picker, Finder drop, DMG/signing, updater).
- **Do not run** on routine docs, website-copy, or non-native PRs (those use CI plus Tier 1 automated Electron E2E).

## Golden Designer Fixture Specification (Kept Locally on Jenna's Mac)
Keep one small, synthetic or Jenna-approved non-client fixture folder locally on Jenna's Mac (never committed to git, never containing private client files):

- 1 layered Photoshop file (`.psd`) with:
  - at least 1 external linked image (e.g., `links/Hero.png`)
  - at least 1 embedded Smart Object
- 1 Illustrator file (`.ai`) with:
  - at least 1 external linked asset
  - at least 1 non-system font used in text (when available)
- Optional: 1 InDesign file (`.indd`) with 1 linked image if InDesign is in scope for the week's beta.

Record the expected baseline counts for that golden fixture once (working files, linked assets, embedded assets, total packaged files) and compare each weekly beta against that baseline.

## Safety Rules (Fail Closed)
- Follow `.codex/playbooks/crate-computer-use-qa.md` privacy and real-file boundaries at all times.
- Never open, edit, move, rename, or package original fixture files directly. Always duplicate them into `/private/tmp/crate-qa-run-<id>/source-copies/` via `.codex/tools/crate_qa_preflight.py prepare`.
- Never delete Jenna's real Crate profile (`~/Library/Application Support/Crate`). Use `--isolate-profile` so `crate_qa_preflight.py` moves it aside into `<run-root>/profile-backup/` and restores it cleanly via `restore`.
- Never inspect or pull files from Desktop, Downloads, Photos, browser tabs, or unrelated project folders.
- Redact private names and local paths (`--redact`) before pasting any output into PRs, issues, or scorecards.

## 5-Minute Smoke Checklist

### Step 0: Read-Only Preflight (~15s, scripted)
```sh
python3 .codex/tools/crate_qa_preflight.py inspect --redact
```
Confirm disk space, running apps, and current `/Applications/Crate.app` state.

### Step 1: Isolate Profile, Verify/Install Signed DMG, Copy Fixture (~30s, scripted)
Run with explicit approval when preparing the weekly beta smoke:
```sh
python3 .codex/tools/crate_qa_preflight.py prepare \
  --dmg <path-to-signed-Crate.dmg> \
  --install-app \
  --quit-crate \
  --isolate-profile \
  --fixture-dir <approved-golden-fixture-dir>
```
This verifies DMG `codesign` + `spctl`, installs and re-verifies `/Applications/Crate.app`, backs up Jenna's real Crate profile without deleting it, and creates `<run-root>/source-copies/` + `<run-root>/package-out/`.

### Step 2: Clean Launch and Gatekeeper Check (~30s, Sol / manual)
- Launch `/Applications/Crate.app` from Finder or `open /Applications/Crate.app`.
- Confirm clean first-run launch, expected version visible in UI, zero Gatekeeper warnings, and zero permission crashes.

### Step 3: Native Picker / Finder Drop and Baseline Counts (~60s, Sol / manual)
- Create a new project pointing at `<run-root>/source-copies/` using the native macOS file picker (or Finder drag-and-drop).
- Confirm the visible working-file and linked-asset counts match the golden fixture baseline.

### Step 4: Live Adobe Save and Package (~90s, Sol / manual)
- Open the copied `.psd` (and/or `.ai`) **from `<run-root>/source-copies/` only** in Photoshop / Illustrator.
- Make one small edit and save inside `source-copies/`.
- Confirm Crate reflects the update cleanly without duplicate/phantom rows or hangs.
- Enable `Include diagnostic report in packages` and click **Package** into `<run-root>/package-out/`.
- Confirm **Package Complete** and **Package Details** counts agree and contain no raw internal diagnostics.

### Step 5: Hide Copies, Automated Package Verify, and Adobe Reopen Link Check (~60s, scripted + Sol)
```sh
python3 .codex/tools/crate_qa_preflight.py verify-package \
  <run-root>/package-out/<packaged-folder> \
  --hide-copies-in <run-root> \
  --redact
```
- Confirm `Package verification: PASS` (zero package-root `crate-provenance.json`, valid `Crate Diagnostics/crate-provenance.json`, zero home-path leaks, zero `.DS_Store`/`._*` junk).
- With `source-copies/` now hidden so Photoshop/Illustrator cannot silently resolve old paths, open the **packaged** `.psd` and `.ai` from `<run-root>/package-out/<packaged-folder>` in Photoshop / Illustrator.
- Confirm **zero missing-link / broken-link dialogs** and visual sanity of the opened document.

### Step 6: Restore Jenna's Profile and Log Scorecard (~30s, scripted)
Close the temporary Adobe test documents and quit Crate, then run:
```sh
python3 .codex/tools/crate_qa_preflight.py restore <run-root> --quit-crate --remove-run-root
```
Confirm `profile_restored=True` so Jenna's real Crate profile is intact.

## Weekly Beta-vs-Beta Scorecard Template (Privacy-Safe)
Record this 6-line summary per weekly beta:

```text
Version: <version> (commit <short-sha>) | Elapsed: <Xm Ys>
1. DMG codesign/spctl + clean Finder launch: PASS / FAIL
2. Native picker / Finder drop + baseline counts: PASS / FAIL (working=<N>, assets=<M>)
3. Live Adobe save + Package (UI vs disk counts): PASS / FAIL (total=<T>, errors=<E>)
4. verify-package (provenance, no leaks, no junk): PASS / FAIL
5. Hide copies -> reopen packaged PSD/AI in Ps/Ai: PASS / FAIL (missing links=<0>)
6. Profile restored cleanly for Jenna: PASS / FAIL | Notes: <redacted delta vs prior beta>
```
