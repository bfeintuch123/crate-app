---
name: crate-doctor
description: Run Crate Doctor before release, deploy, long-running QA or external coordination, when requested or when a selected playbook requires it.
---

# Crate Doctor

Use `.codex/tools/crate_doctor.py` for local Crate readiness checks.

Run from the active Crate checkout root. On remote hosts first check whether the test process can find the installed Node, npm and npx tools. Keep any authorized PATH correction local to that process.

```sh
CRATE_REPO="$PWD" python3 .codex/tools/crate_doctor.py
```

Stop on any failed check until fixed or explicitly accepted by Bryant for this scope. A previous task's exception does not carry over. Repeat a failed check only after its inputs change.

Doctor is read-only. Report the pass/fail summary, failed check names, any scoped exception and the next action. Omit secret values and private paths.
