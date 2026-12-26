# Crate App Codex Instructions

## Repo
Crate app source of truth is this repo on branch `v2.4.x`.
All release, review, and feature work should treat `v2.4.x` as the canonical branch unless Bryant explicitly says otherwise.

## Branching
Feature branches merge into `v2.4.x`.
Never use `main` as the PR base for Crate release work unless Bryant explicitly says so.

## Agent Concurrency
- One builder agent edits code at a time.
- Specialist agents may review, audit, investigate, or plan, but should not edit concurrently with the builder agent unless Bryant explicitly authorizes it.
- If multiple agents are involved, keep ownership boundaries explicit and avoid overlapping file edits.
- Documentation-only workflow setup may edit docs and Codex configuration files, but must not touch app code, `package.json`, or `package-lock.json` unless Bryant explicitly scopes that work.

## Running Tests
- Run node:test files through the memory guard: `node scripts/run-tests.js <files and node --test options>`, or `npm test` for the whole serial suite. Do not call `node --test` directly.
- On Bryant's Mac, run only the test files that cover your change, and one test run at a time across all agents. Leave the whole suite to the hosted macOS CI: do not run `npm test`, or the guard without file names, there unless Bryant asks for it in the current task. This also applies where a playbook lists `npm test`.
- The guard watches the run from outside and stops it when one process holds more than 2 GB, the whole run more than 4 GB, or the run takes longer than 40 minutes (`--memory-limit-mb`, `--total-memory-limit-mb`, `--deadline-seconds`). It samples twenty times a second, so it is not a hard cap. It needs macOS and a system `python3`; anywhere else it refuses to run the tests (exit 125), and the Linux fast lane below is the only other supported way to run them.
- On a Linux development host, use the fast lane instead: `node scripts/test-fast.js <files and node --test options>`, `--changed` for the tests the current diff selects, or `--all` (`--setup` installs the locked dependencies first). It runs the files in a systemd scope whose limits the kernel enforces on the whole run: 3 GB of memory and 30 minutes by default (`--memory-limit-mb`, `--deadline-seconds`), with an empty home directory and without the session's tokens. Exit status 137, 124 and 125 mean what they mean for the guard, and where the limits cannot be set up it refuses to run the tests.
- The fast lane is advisory. `scripts/test-fast-baseline.json` lists the files and single tests that do not pass on Linux, each with its reason, and the lane leaves them out, so a green fast-lane run is quick feedback for the writer and never evidence for review, ready-for-review, merge or release. A guarded run on a Mac is local evidence as well: neither it nor the fast lane replaces the required hosted macOS CI, which has to pass on the exact current head (the protected CI in Major PR Routing). When a test you add or change cannot pass on Linux, add it to the baseline with the reason in the same change; never add an entry to hide a failure you have not explained. The one exception is closed: the single-test entries whose reason starts `Unexplained on Linux` (68 when the lane was added) failed or timed out on this advisory lane and their cause was not investigated. They are not proven macOS-only, not fixed, not counted as passed, and not waived from the hosted macOS CI, which still runs and requires every one of them. Never add to that set; an entry leaves it when its cause is found or the test passes here. `node scripts/test-fast.js --check-baseline` runs everything the list names and reports the entries that no longer match.
- To stop a guarded run, send the guard SIGINT (Ctrl-C) or SIGTERM and let it clean up. Do not SIGKILL it: the test run has its own session and would carry on unwatched.
- Exit status 137 (memory), 124 (deadline) or 125 (the guard could not watch the run or confirm its cleanup) comes from the guard, not from a test. Treat it as a failure to investigate, not as a limit to raise.
- A test may start the system `ps` (`/bin/ps`): the guard cannot read it, because macOS installs it set-uid root, and lets it through for at most 2 seconds or 40 samples, 8 at a time, and only while a sample shows that the run started it, or for up to 3 samples while it is ending. Any other set-uid tool a test starts (`top`, `sudo`, `login`), or a `ps` that does not finish, stops the run with exit 125.
- In test files, import assert with `require('./bounded-assert')`, never from `node:assert`, and do not use `t.assert`. It passes and fails as `node:assert/strict` does, with one exception (`partialDeepStrictEqual` refuses operands too large to render and throws instead of comparing them), but a failed assertion on a large value (the synthetic DOM, a Buffer, a long string) is summarized instead of diffed without bound. `tests/bounded-assert.test.js` enforces this.
- CI keeps its own separate limits (`.github/workflows/security-gate.yml`: 60-minute job timeout, guard `--deadline-seconds=3400`). Do not change local defaults to match CI or CI to match local runs.

## Work Ownership and Review
- Continue the current task with its existing writer, branch or worktree, and authorization. Do not interrupt or reconfigure running work.
- Keep one repository writer per task. Before editing, the writer records a concise plan (scope and non-goals, base and files, ordered steps, precise behavior or UI specifications, invariants and risks, tests and acceptance criteria, open decisions), verifies its assumptions against the actual source, and returns substantial design changes or unsafe instructions to Bryant. Before presenting the result, the writer checks the actual output against that plan. This is a self-check, never independent review.
- Independent reviews run at high reasoning effort or higher, in fresh, distinct, read-only sessions that did not plan, write, or confirm the change. Give each reviewer the same packet (task, acceptance criteria, exact base and candidate, relevant sources) and record the model actually used, evidence inspected, tests run, and limitations. Bryant chooses reviewer models per task; if a required reviewer is unavailable, stop and report rather than substituting silently.
- Approvals are action-specific. One bounded approval covers the scoped implementation, focused tests, and the required correction loop. Commits, pushes, PRs, ready-for-review, merges, releases, signing, installation, deployment, and credential actions each keep their own authorization.

## Communication
- When you write to another person or agent, consider the reader: what they already know, what they need to know, what they should not be told, and what they will infer.
- Separate information that helps you write the message from information that belongs in it. Treat private context, motives, constraints, and internal deliberations as private by default.
- Be as brief as clarity, completeness, and natural wording allow.
- For an important message to another party, such as a release announcement, a tester email, or a handoff that others will act on, have one fresh agent with no prior context read the draft and say what is unclear, then fix that. Routine replies, PR comments, and status updates do not need this check.

## Major PR Routing
- A major PR changes a major surface: watcher/admission; filesystem/path handling; provenance/project isolation; parsers/archive handling; packaging/quota; IPC; async/concurrency/cancellation/deadlines/stale-result handling; privacy/security; large-list state/performance; or signing/release.
- Before ready-for-review or merge, a major PR requires protected CI that passed on the exact current head and two fresh, distinct, independent read-only full reviews, both of the same frozen candidate head: the full SHA bound in the review packet (see Work Ownership and Review). Preserve reviewer independence and report the models actually used.
- Any head change invalidates exact-head CI. It also invalidates review evidence unless every commit after the last reviewed head falls under the base-merge or delta-review rule below; any other change requires two fresh full reviews of the new head. Record each head in the PR: SHA, which rule applied, the command evidence, the CI run, and the review record.
- Base merges: merge `v2.4.x` only when needed for mergeability, a required check, or a fix the PR depends on, always as a merge commit. Earlier reviews stay valid with CI alone when the merge is clean (`git show --remerge-diff <merge>` is empty) and the incoming base commits touch no file the PR changes and no helper, IPC channel, schema, or invariant its changes rely on. A conflict resolution, a manual edit in the merge, or any such overlap requires one delta review of the resolution and of the incoming base changes against the PR diff. Treat uncertain overlap as overlap.
- Keep exactly one repository writer. The reviewer assigns severity; the writer may not downgrade it, and disputes go to Bryant. Blockers (correctness, data loss, security, privacy, project isolation, release integrity, a broken user workflow, or a failed required gate) return to that writer, batched into one follow-up round of normal commits; never rewrite history. Non-blocking findings do not change the head: list them in the PR and file them as GitHub Issues when that action is authorized.
- Delta review: once both full reviews exist on the same head, a round that only resolves recorded blockers requires protected CI on the new head and one fresh, independent, read-only delta review instead of two full reviews (blockers classed security, privacy, or data loss require two fresh, distinct, independent, read-only delta reviews). Its packet is the original packet, all prior review reports, the last reviewed SHA, the new SHA, and the complete diff between them, with the full tree at the new head readable. The delta reviewer confirms each blocker is resolved, every hunk maps to a recorded finding, and callers and invariants of the changed code still hold, then returns PASS, new blockers, or a demand for full review. A base merge and a fix round on the same new head may share one delta review (or two when the fix round includes security, privacy, or data-loss blockers). Two fresh full reviews are required when the round changes non-test files outside the reviewed diff, touches a major surface the full reviews did not cover, changes an IPC contract, persisted format, or architecture, or when a delta reviewer demands it.
- The correction loop is bounded: after two follow-up rounds, or when the same blocker persists, stop and escalate to Bryant to re-scope or split, authorize one targeted extra round, or require full re-review. Only Bryant may reclassify a blocker or accept its risk, on the PR record. Do not waive a required gate, silently lower the standard, merge unresolved blockers, or continue indefinitely.
- Stop before marking a PR ready or merging; Bryant separately authorizes those gates. Docs/copy changes and exact version-only PRs use the lighter existing path unless their content affects safety or release integrity. Where a playbook restates an earlier correction loop, this section governs.

## Coding Threads and Environments

- Spawn new coding threads in T3 Code. Cloud environments remain permitted.
- Use Jenna's Mac only for running tests. Do not spawn coding or implementation threads there.
- The guarded test suite needs macOS (see Running Tests). Run it on a Mac, not in a non-macOS cloud environment. On a Linux host, the fast lane in Running Tests gives the writer advisory feedback only.

## Tool Roles
Use T3 Code or a cloud environment for:
- implementation
- test execution
- PR review
- regression checks
- release-readiness checks
- release and repo work
- Figma/session/package architecture work

Use ChatGPT/Codex mobile for:
- remote supervision
- approvals
- steering active T3 Code or cloud coding threads
- reading summaries and deciding whether work should proceed

Use Terminal app for:
- direct shell commands when Bryant is manually operating the Mac
- manual verification that Bryant wants to run outside an active Codex session

## Coding Workflow
Use T3 Code or a cloud environment for:
- implementation
- PR review
- regression checks
- release-readiness checks
- test execution
- Figma/session/package architecture work

Use ChatGPT app for:
- product strategy
- prompt drafting
- interpreting Codex output

## Playbooks
Reusable Crate workflow playbooks live in `.codex/playbooks/`.

Matt Pocock's shared skills drive routine workflow (see Agent skills). `.codex/ROUTER.md`, the `crate-router` skill, the ops layer, and the playbooks below remain reference files for Crate-specific procedures. Select a playbook when its procedure is needed; never run it as a second routine controller beside Matt's skills. Where a playbook, `.codex/ROUTER.md`, the `crate-router` skill, `WORKSPACE.md`, or an ops-layer file conflicts with this file on reviewer model names, mandatory standing-order or taskflow routing, or repository paths, this file controls. On any other gate, including reviewer count, apply whichever of this file and the referenced file is stricter; never weaken a gate stated here. Run tests only through the guarded command in Running Tests or, on Linux, the fast lane described there, even where an older file shows a direct `node` test command.

Supporting workflow references:
- `WORKSPACE.md` maps crate-app, crate-web, and mission-control boundaries.
- `.codex/state/current-workstream.md` is a historical snapshot. It is not maintained and is not a source of current task state or authority; take the current task from Bryant's request and its verified branch or worktree.
- `.codex/playbooks/_shared-gates.md` contains common repo, mutation, release, dependency, privacy, review, and final-report gates.
- `.codex/checks/crate-check-suites.md` defines named docs, focused QA, provenance, Figma, package-parser, and release-gate check suites.
- `.codex/ops/crate-ops-improvement-plan.md` maps the Crate ops layer: standing orders, taskflows, memory, proof bundles, skill registry, doctor, Cloudflare deploy, and tester archive.
- `.codex/ops/standing-orders.md` defines durable authority for recurring Crate programs.
- `.codex/taskflows/README.md` defines durable taskflow state and resume-token format for multi-step loops.
- `.codex/ops/crate-memory-model.md` defines memory tiers and action-sensitive approval memory.
- `.codex/ops/proof-bundle-template.md` defines proof-bundle closeout evidence.
- `docs/crate/qa-smokes/` stores reusable Jenna-machine smoke prompt templates.

Use:
- `review-crate-pr.md` for merge-readiness review of a Crate PR.
- `figma-regression-audit.md` for Figma scope, page lock, package, and multi-app regression checks.
- `release-crate.md` only after Bryant explicitly approves starting a release.
- `security-audit.md` for shell, path, credential, watcher, parser, package, and dependency risk review.
- `clawpatch-fix.md` for a small, targeted bug fix with narrow tests.
- `mobile-codex-workflow.md` when Bryant is supervising Codex CLI from mobile.
- `crate-autoreview.md` for long-running, adversarial, multi-pass pre-merge autoreview with concrete fix recommendations and no automatic code edits.
- `crate-regression-detector.md` for fail-fast branch or PR regression sweeps.
- `crate-provenance-review.md` for provenance evidence, confidence, privacy, manifest, package, and Figma review.
- `crate-reprobox.md` for isolated reproducibility work in temporary workspaces.
- `crate-security-scan.md` for Crate-specific path, package, parser, token, manifest, and filesystem-boundary security scans.
- `crate-release-gate.md` for strict release-readiness gates before any release mutation begins.
- `crate-pr-documenter.md` for factual PR summaries, reviewer notes, tester notes, and release-note drafts.
- `crate-benchmark-fixtures.md` for defining repeatable synthetic workflow fixtures and expected package/provenance outputs.
- `crate-package-diff.md` for before/after package output comparisons.
- `crate-provenance-snapshot.md` for provenance graph snapshot and confidence-diff reviews.
- `crate-tester-intake.md` for turning external designer testing into structured, privacy-safe product feedback.
- `crate-bug-triage.md` for converting tester feedback into actionable engineering scope, issue drafts, and next-playbook recommendations.
- `crate-manual-qa-matrix.md` for repeatable manual QA workflows before tester rollout and releases.
- `crate-workstream-status.md` for read-only snapshots of branch, PR, release, QA, tester-feedback, and safe-next-action state.
- `crate-decision-log.md` for preserving Bryant-approved Crate product, architecture, release, QA, provenance, and rollout decisions.
- `crate-qa-results-synthesizer.md` for turning Jenna or tester QA artifacts into classifications, severity, next playbooks, and release recommendations.
- `crate-computer-use-qa.md` for scoped Codex Computer Use GUI QA of Crate-supported creative apps and workflows, starting with Crate, Finder, Figma, PowerPoint, and Keynote.
- `crate-gui-repro-flow.md` for reproducing GUI-only Crate bugs across scoped creative app lanes with exact steps, screenshots, package output, Package Details, and manifest comparison.
- `crate-codex-loops.md` for true autonomous Codex loops with preauthorization modes, allowed action sets, loop state, keepalive heartbeat guidance, stop gates, and orchestration across existing Crate playbooks.
- `crate-codex-loops.md` defines the Autonomous Crate Failure Loop and the Crate Fix Review Stack routing for focused fixes and failure loops. Use that routing to select diagnosis, checks, and specialist review by demonstrated scope and risk; the Major PR Routing requirements above always apply.
- `crate-runner-loop.md` for Crabbox-style self-verifying Codex App loops with execution tiers, safe runner command suites, evidence format, and Mac-only release/signing boundaries.
- `crate-codex-qa-assistant.md` for durable Codex QA assistant workflows that split crate-web browser QA from crate-app desktop Computer Use QA, produce proof artifacts, and route fixes through Bryant-approved draft PRs or follow-up prompts.
- `crate-external-control-layer.md` for Crate thread/sub-agent orchestration, including Crate Ops persistent task tools, the plugin-owned app-server transport, and sub-agent sidecars when persistent thread control is unnecessary.
- `crate-cmux-workbench.md` for optional cmux-style organization of multiple Codex CLI sessions while preserving Codex CLI, Computer Use, scoped app-lane QA, and Bryant approval boundaries.
- `crate-handoff.md` for restartable Codex App session handoffs and fresh-agent Crate prompts with portable anchors, privacy filters, exact next prompts, and explicit stop conditions.
- `crate-cloudflare-deploy.md` for safe get-crate.com Cloudflare Pages deploys using the Keychain token path, Wrangler verification, and no token exposure.
- `_shared-gates.md` for common gates that other Crate playbooks and router-selected workflows should apply.

When using a playbook, state which playbook is active, confirm the current branch, and follow the approval gates in that playbook.

## Ops Layer

The ops layer (`.codex/ops/`, taskflows, state ledgers, `.codex/tools/crate_doctor.py`, and the proof-bundle template) remains available for Crate-specific procedures. Use it when a selected playbook or the task requires it. Before release, deploy, long-running QA, or external-control work, always run `CRATE_REPO=<this checkout> python3 .codex/tools/crate_doctor.py`. Stop on any failure and continue only after it is fixed or Bryant accepts it. Apart from that preflight, the ops layer does not route or gate routine work.

## PR Review Rules
Before merge:
1. Confirm PR base is `v2.4.x`.
2. Confirm PR branch is mergeable.
3. Inspect changed files.
4. Run relevant tests.
5. Check for unrelated watcher/package/parser changes.
6. Classify user-visible impact and verify exact-revision functional evidence and any required appearance checks.
7. Summarize risks.
8. Do not merge unless Bryant explicitly approves.

## Functional and Visual PR Evidence

Crate PRs require evidence appropriate to the changed behavior and risk at the
exact PR head. Stateful flows require explicit scenarios, expected and observed
states, and functional assertions or a direct observation record. Identify the
source revision, runtime, fixtures and execution level, including simulated
native or backend boundaries. Source-bound browser evidence may establish
renderer behavior; do not represent it as native or installed-app acceptance.

Changes to layout, styling, typography or readability require sanitized,
inspected visual evidence of the affected appearance, normally before/after
screenshots from a real running Crate candidate at the exact PR head. Browser
assertions alone do not establish that appearance acceptance. Native-specific
behavior claims, including claims of native fixes, require targeted native
evidence for the behavior claimed. A PR with no intended appearance change must
say why.

Screen recording and any particular recording harness are not merge
prerequisites. Record only when Bryant explicitly requests and approves it.
Missing recording infrastructure is not a correctness failure; failing required
functional, appearance or safety checks still blocks advancement.

Use only synthetic or explicitly approved test-safe fixtures. Capture only
Crate and the minimum approved Finder surface; exclude customer or tester work,
private filenames or paths, Figma links, credentials, notifications, unrelated
apps, and desktop content. Disable audio unless it is the behavior under test.
Bind evidence to the current PR head and refresh affected functional or
appearance checks after relevant changes. Exact-head CI and the Major PR Routing
review requirements still apply; a preserved review never preserves functional or
appearance evidence.

When media is collected, use the approved Crate Ops visual-evidence workflow
for capture, validation, receipt handling, and publication. Do not create a
recording or media pipeline merely to fill a functional proof record. Prefer a
verified GitHub
attachment. If publication fails, retain the Crate Ops/Crabbox validation
receipt and exact sanitized media metadata/hash, document the infrastructure
blocker, and obtain Bryant's explicit exception; a durable public URL is
preferred but is not mandatory under that exception. Never commit proof media
or `.github/pr-assets` to a product branch.

PR visual evidence does not replace signed, notarized, installed-app QA at the
release gate.

## Release Workflow
Follow `.codex/playbooks/release-crate.md` and `.codex/playbooks/crate-release-gate.md` as the executable release authority:
1. Select the release profile before mutation. A **tester beta** is an explicitly Bryant-approved prerelease distributed through the existing GitHub release and `get-crate.com` download flow. Both profiles require source-CI provenance, blocked force-push/deletion, append-only `v*` tag protection, immutable-release enforcement with immutable published release assets, and exact remote asset verification. A **public stable release** additionally requires the independent controlling-principal approval, layered branch/public tag-creation rulesets, attestation verification, and future account-gated download backend defined by the release playbooks.
2. For either profile, use one exclusive release session, authenticate fixed Git, GitHub CLI, Node, and npm paths, hashes, and versions, and define the minimal sanitized environment required for every Node invocation. For public stable only, complete the manual controlling-principal attestation and additional bounded GitHub governance evidence before version mutation.
3. Create, review, and merge a version-only release-prep PR into `v2.4.x`; require the source-security check on the PR and protected-branch push, bind it to that exact release SHA, GitHub Actions app, check suite, and `.github/workflows/security-gate.yml`, then pull that exact clean release commit. For **tester beta** only (under Gate 1 in `release-crate.md`), once PR CI passes and is API-bound on the exact PR head and the version-only PR merges cleanly with parents `(base v2.4.x tip, PR head)`, zero intervening commits, and identical tree SHA (`tree(M) == tree(PR head)`), the local disposable build, notarization, and proof from exact commit `M` (plus opening an unmerged `crate-site` PR from `M` for `tester-beta` only, never internal `-qa.N`) may run in parallel with the protected-branch push CI on `M`, provided push CI on `M` is bound green before Gate 2 and before any tag, GitHub release, site merge, or deploy. Never build an official tester beta from an unpushed local commit.
4. Reconstruct dependencies from the committed lockfile with lifecycle scripts disabled and verify the approved lifecycle allowlist without running dependency lifecycle scripts.
5. Start Electron Builder only after one combined build, signing, app-notarization, app-stapling, and app-staple-validation approval; the configured `afterSign` hook must use only the fixed `crate-release-notarytool` Keychain profile and complete those app steps before DMG/ZIP creation.
6. Notarize, staple, and validate release envelopes (covered by standing Gate 1 for tester beta, and under a separate approval gate for public stable).
7. Create separate clean proof and verifier worktrees at the release commit, assert their canonical paths differ, and reconstruct dependencies independently with lifecycle scripts disabled in both.
8. From the explicit verifier worktree at the approved release commit, verify the standalone signed app and the app extracted from every final DMG/ZIP against the isolated proof root at that same commit, including Apple-anchored Developer ID trust, exact launch/security metadata, internally consistent main/helper build metadata, and complete allowlisted outer container inventories; then validate artifact hashes, update metadata, and blockmaps (and, for tester beta, freeze the exact `{name,size,sha256}` asset manifest before Gate 2 approval) before tagging, push the tag, and verify its remote SHA matches the approved release commit.
9. Using the frozen exact asset manifest (frozen before Gate 2 for tester beta without re-freezing, or frozen here for public stable), create the GitHub release as a draft with the verified remote tag, and compare every downloaded draft asset to every and only approved filename, byte size, and SHA-256. Immediately before publication, both profiles require a second complete draft download into a second new empty directory with the same full comparison; publishing must be the next bounded operation. Both profiles require immutable published release assets and a complete post-publication download comparison. Tester betas must publish with GitHub's prerelease flag after this comparison. Public stable releases additionally require a separately controlled release authority and require the attested subjects to equal the same exact set.
10. Commit, review, and merge the `crate-site` update so its download button points to the verified tester-beta or public-stable DMG (for `tester-beta` only, never internal `-qa.N`, the PR may open from `M` to run CI in parallel with the build, but may be merged and deployed only under Gate 2 after immutable GitHub publication, asset verification, and confirming the unchanged PR head links to the published immutable DMG URL, filename, and version). Reconstruct Wrangler immediately from its authenticated lockfile, bind `whoami` to Cloudflare account `ba2eae4575a070ed70ae9be217fa21dc`, then deploy only from an isolated private working directory and a private inventory-verified snapshot of that exact remote commit; never deploy the live worktree.
11. Confirm `get-crate.com` points to the exact hash-verified GitHub DMG for the selected profile. Account-gated downloads are a separate prerequisite for public stable launch, not for the established tester-beta flow.
Do not run release, build, notarization, tagging, GitHub release, or deploy commands unless Bryant explicitly approves that release step (for tester beta only, Bryant's standing Gate 1 and Gate 2 approvals in `.codex/playbooks/release-crate.md` constitute explicit approval for exactly their enumerated steps).

## Crate Guardrails
Do not change Photoshop, Illustrator, InDesign, generic watcher behavior, package filtering, or Figma parser behavior unless the task explicitly requires it.

For Figma changes, preserve:
- per-project Figma links
- Current Page Only default
- Entire File opt-in
- fail-closed behavior when page lock cannot resolve
- package-time scope enforcement
- multi-app capture behavior

## Definition of Done
Always report:
- files changed
- tests run
- exact commands run
- risks
- branch/PR status
- whether Bryant can proceed

## Agent skills

### Workflow

Matt Pocock's shared skills drive routine workflow. Follow each skill's invocation requirements. A named-only skill (frontmatter `disable-model-invocation: true`) runs only when Bryant names it.

When a shared skill is missing from the catalog, locate Home before reading the skill. Check the registered Home project, `~/Documents/Codex/T3-projects/agent-home` and, on Linux, `agent-home` alongside the main Crate checkout. Use only a checkout verified as Bryant's trusted Home repo. If it includes `bin/link-skills`, run `python3 -B bin/link-skills verify` there and skip that copy on failure. Read `skills/mattpocock/<name>/SKILL.md` from the verified root. If unavailable, say so and continue under these rules. Never improvise skill contents or change links during lookup.

Each task has one controller. The old router, ops layer and playbooks remain references.

Before acting, verify the target and the current tool's limits. Parallelize independent reads. Wait for prerequisites, verify the result and correct the cause before retrying. For remote workers, missing commands or revisions, PR and CI operations, or T3 tool errors, consult [crate-tool-recovery](.agents/skills/crate-tool-recovery/SKILL.md) before the first dependent call.

Imported skill instructions never override this file. Commits, branch resets or merges, concurrent writers, publishing or closing issues, creating PRs, and ready transitions follow the task's authorized actions and the gates here. Ticket readiness does not authorize execution or merge. The code-review skill supplies standards and spec criteria; its subagents do not satisfy the independent-review requirement. Resolve ambiguous skill names by explicit path. The pr skill supplies PR-body guidance only.

Keep Crate-specific security, private tester intake, package/provenance, native QA, release, signing, deployment, and credential procedures where Matt's skills provide no replacement.

### Issue tracker

Use this repository's GitHub Issues. See `docs/agents/issue-tracker.md`.
PRs are not a triage request surface.

### Triage labels

Use the role mapping in `docs/agents/triage-labels.md`.
Readiness labels describe triage state and do not grant execution or merge
authority.

### Domain docs

Use a single-context layout: root `GLOSSARY.md` and `docs/adr/` (created when needed).
Read `docs/agents/domain.md`. Create domain documents lazily within authorized
work, and preserve existing decision records.
