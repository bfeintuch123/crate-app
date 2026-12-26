---
name: crate-tool-recovery
description: Check Crate worker capabilities, command availability, Git revisions, PR and CI evidence, T3 job results, rendering and feedback before calling tools or retrying failures.
---

# Crate tool recovery

Use the relevant section within the current workflow. This reference grants no authority. Follow the live tool contract and AGENTS.md. A capability check shows what can run. Verify what actually ran before retrying a mutation or claiming success.

## Workers and existing jobs

- Check reachability and capabilities on the target host before dispatch. Use a transport that advertises the operation. Send the requested model and effort explicitly with supported options. Omit incompatible inherited service tiers. If the requested settings are unavailable, stop and report the gap.
- For a keyed dispatch, send only the supplied key as the request identifier. T3 `delegate_task` takes `clientRequestId` and a separate `task`. On a transport that accepts just a request reference, pass the bare key in `request`. Reuse it only for retries of the same request. If the outcome is unclear, check for an existing worker before retrying.
- Identify the work type and state first. Read completed results directly. Wait on a running thread with its thread tool. Use a background command wait only for a running command that supports it. Follow a running delegate's returned next step without polling or relaunching.

## Host and checkout

- Inspect installations and the noninteractive process PATH before running commands. If an installed runtime is hidden, use an authorized process-only PATH correction. Confirm Node, npm and npx before remote Doctor checks. For tracked files use rg when available or git grep when absent.
- Verify the checkout before Git operations. For a specific revision, locate that exact object locally or in an approved snapshot before reading it. Never substitute the branch tip. Before a dependency-backed probe, verify the locked modules match the tree and runtime.
- If the inventory rules out every authorized source, stop there. A PATH miss alone does not establish absence. Never install, fetch or change credentials without authorization.
- For focused tests use `node scripts/run-tests.js` on macOS or `node scripts/test-fast.js` on Linux. Linux results are advisory. Follow the limits in AGENTS.md.

## PRs and CI

- Resolve the repository, PR, base and remote head first. For watch and unwatch pass the confirmed URL or both repository and number. End the turn after starting a watch.
- Verify the requested head is published. If absent or different, stop unless publishing it is authorized. Refresh stale tracking only if authorized and needed, then verify equality.
- Check the live operation and its approvals first. T3's built-in push needs push approval. Zero commit transfer cannot authorize a push or ref update. If push commands are forbidden, use a PR-only operation or stop.
- For a transfer limit on an authorized draft, combine the stated guarantee with the observed branch state. If the task specifies that draft creation transfers no commits when tracking matches the published head, and the first read confirms that match, create the draft once. The read need only confirm the condition. Skip redundant refreshes and separate pushes.
- Matching refs alone provide no guarantee. Stop if the tool contradicts the guarantee or its effects are uncertain or unauthorized.
- Check the required protected run's identity, conclusion and exact PR head before advancing. A green summary alone is insufficient. Apply every review and approval gate.
- For `ci_logs`, request 1 to 2,000 trailing lines. For an earlier failure retrieve the full log for that exact job through an available authorized reader. Preserve any narrower requested range.

## Other T3 calls

- Use an authorized read-only integration after a login failure only if the active instructions permit it. Keep the target and scope unchanged.
- Check renderer availability before previewing where possible. Use a linked renderer only when supported and authorized. For long files find the section, then read its bounded range.
- For T3 feedback supply the exact failing tool as subject, kind, sanitized actual and expected behavior, and workaround. Use an empty string when there is no workaround. Exclude names, private files, log contents and credentials.
