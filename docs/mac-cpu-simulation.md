# Replay Crate CPU work on a MacBook

Use this to check whether Crate still does less work as the time available to
the CPU shrinks. The **host** row measures CPU time on your Mac. The other
rows show elapsed time with artificial slowdowns. Only the host row measures
the hardware named in the report.

## Run

From a trusted Crate checkout, with the two Git snapshots below available
locally, run the full comparison in Terminal.

```sh
node scripts/mac-cpu-simulation.js --profiles=all --only=watcher,renderer,swift
```

If using the separate source ZIP, unzip it in Downloads, keep the Terminal
working directory at the root of the Crate checkout and run the same command
using the extracted script.

```sh
node "$HOME/Downloads/crate-cpu-replay/scripts/mac-cpu-simulation.js" --profiles=all --only=watcher,renderer,swift
```

Use native Node with [thread CPU accounting](https://nodejs.org/docs/latest-v22.x/api/process.html#processthreadcpuusagepreviousvalue)
and built-in SQLite. Node 22.23.1 works. The renderer uses an existing Chrome
or, on macOS, the checkout's development Electron. With Chrome absent, an
absolute `CRATE_CPU_ELECTRON` may point to another trusted development
`Electron.app/Contents/MacOS/Electron`. The Swift check needs the existing
Apple command-line tools. No npm install, Crate sign-in, profile, app build,
power setting change or actual sleep cycle is needed.

For example, if Electron is in a different development checkout, run this
there first. Then return to the checkout with the Git history in the same
Terminal session. This variable applies to this shell only.

```sh
export CRATE_CPU_ELECTRON="$PWD/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
```

By default the runner reads Git objects directly without switching branches or
fetching. It compares these snapshots regardless of the branch or uncommitted
app edits.

| Snapshot | Git commit |
| --- | --- |
| Before the CPU changes | `10e04de3357da64d6b6364b565b27cb919d7bc9e` |
| After #495, #494, #496 and #497 | `3143797e9d5d4911faeb07ada793ddb522c5b893` |

The second snapshot uses tree `af972a410aeea7448841dcabea3f1b0e01c0fd75`.
This is also the tree of the reviewed #497 head. To check availability without
downloading anything, run both commands. A missing object fails the comparison.

```sh
GIT_NO_LAZY_FETCH=1 git --no-replace-objects cat-file -e 10e04de3357da64d6b6364b565b27cb919d7bc9e:main.js
GIT_NO_LAZY_FETCH=1 git --no-replace-objects cat-file -e af972a410aeea7448841dcabea3f1b0e01c0fd75:main.js
```

### Time a change to the watcher

Use a trusted candidate with the same source base as the second snapshot.
Set `--watcher-sha256` to the expected SHA-256 of its `main.js`. The runner
checks the file beside the `scripts` directory before loading it. A missing or
mismatched file stops the run. All other candidate files come from the pinned
tree. The digest identifies the exact code executed. It does not establish
that an unfamiliar file is safe to run.

For a local change you made on that base, run these commands from the checkout.

```sh
sha=$(shasum -a 256 main.js | cut -d' ' -f1)
node scripts/mac-cpu-simulation.js --watcher-sha256="$sha" --compare-changes --files=10000 --profiles=intel-i5 --runs=3
node scripts/mac-cpu-simulation.js --watcher-sha256="$sha" --profiles=all --files=2000 --runs=5 --only=watcher,renderer,swift
```

The first command isolates new-file handling. It compares the second snapshot
above against the same tree with the supplied watcher. Each pair changes the
order, restores the original project, warms its index outside the timed work,
and checks that both files appear exactly once. The first pair is discarded.
The summary reports insertion time, path resolutions including the duplicate
check, interval misses and backoffs for each observer. With `--json`, each
sample separates `realpaths` from `repeatRealpaths`. An inventory can exceed
its three-second interval. Spotlight can trigger the coordinator's 2.5-second
backoff threshold even if it finishes within its ten-second interval.

The second command reruns the full comparison against the original baseline.
This includes the power checks and requires the candidate to contain #497.
The renderer and Swift comparisons still use their pinned sources. Neither
of those speedups should be attributed to a watcher-only change.

### Useful runs

```sh
# Fastest smoke check, on this CPU alone
node scripts/mac-cpu-simulation.js --profiles=host --files=256 --runs=3 --only=watcher

# M1 Max and two Intel pressures, plus the automatic unpaced control
node scripts/mac-cpu-simulation.js --profiles=m1-max,intel-i9,intel-i5

# Check new-file latency on a large project under the strongest slowdown
node scripts/mac-cpu-simulation.js --files=10000 --runs=3 --profiles=intel-i5 --only=watcher

# Keep the paired samples, functional checks, pacing and skip reasons
node scripts/mac-cpu-simulation.js --profiles=all --json > "$HOME/Downloads/crate-cpu-results.json"
```

The default is 2,000 files, five measured pairs and a subset of the profiles.
`--files` accepts 128–10,000. `--runs` accepts 3, 5, 7 or 9. `--help` lists
the profile names. Without `--only`, unavailable tools are listed as skipped.
An explicitly requested workload must run. Invalid samples, unexpected
behavior and missing source fail the command. A slow result is still valid
data, so **an exit code of zero alone does not prove a speedup**.

## What to look for

1. Check the revisions, host, file count, workload coverage and functional
   checks. Run on an otherwise quiet machine at a consistent power setting.
2. Compare **CPU milliseconds** for each unpaced workload separately. Lower
   is better. Each profile discards one warm-up pair, alternates the order,
   reports the two medians and counts how many matched pairs improved.
   A higher or equal median or a lack of majority wins is flagged. Inspect
   the individual samples before drawing conclusions from a close result.
3. For each slowdown, compare **wall milliseconds** within that row. These
   include time deliberately spent waiting. Rates are targets. Scheduling,
   timer precision, I/O, caching and load affect the actual delay. Never
   multiply the host CPU result by a profile rate to claim another Mac's CPU
   usage. Do not sum the three workloads or turn them into an app CPU percentage.
4. Check new files separately. Each profile inserts one new open file and one
   Spotlight result, then repeats both observations. Each must be retained
   exactly once alongside all existing assets. The full comparison checks
   each insertion once per profile. Use `--compare-changes` for repeated
   measurements. A slow insertion can still miss a three-second
   open-file opportunity even if all unchanged polls are cheap. A Spotlight
   pass can also trigger Crate's background backoff before the ten-second
   interval expires. The replay honors that backoff outside the timed probe.

### What runs

| Workload | Measured work and correctness checks |
| --- | --- |
| Watcher | The two real `main.js` polling implementations use separate temporary SQLite stores and the same synthetic files. A compressed 30-second trace runs ten open-file inventories with eight known files, three live-app polls and three Spotlight polls. A synthetic process snapshot contains Figma and no Adobe apps. Validate all poll counts, unchanged project revision, fewer realpath calls and zero full project reads on warmed candidate polls. CPU is Node process user plus system time. |
| Power | A separate 128-file fixture exercises the actual timer setup and event handlers once. A fake monitor emits lock, unlock, suspend and resume. Held intervals model scheduling. Verify four armed intervals before the change, zero while paused afterward, four restored and one immediate catch-up per observer even on duplicate wake. Then verify new-file detection. No timing or CPU estimate is inferred from this check. |
| Renderer | Real renderer HTML, CSS and JavaScript with a synthetic IPC bridge and controlled visibility. Three projects have the requested number of files each. Ten revisions affect two unselected projects, each with both update notifications. Check hidden reads fall from ten to zero, one refresh on reveal, current data, unchanged selection and no asset-workspace reload. Inspect the indicator animation and backdrop styles. CPU is Chromium renderer-thread time. |
| Swift | The optimized Swift interpreter runs the two actual extension filters in `WatchOps.swift`. Ten passes each accept the same 67 unique matching paths from 1,024 entries including non-ASCII names, mixed case, misses and a duplicate. CPU is measured inside the Swift process, excluding interpreter startup. |

The run uses disposable profiles, files and databases. Neither `ps`, `lsof`,
Spotlight, a real Figma connection nor Adobe automation supplies the test
data. Browser requests use a local fixture with the usual app initialization
and external links removed. The Electron fallback uses hidden sandboxed
windows and [Electron's debugger transport](https://www.electronjs.org/docs/latest/api/debugger).
The code does not exercise the installed Crate binary, actual native process
enumeration, FSEvents, helper QoS, IPC cost, GPU power or battery life.

## How the slowdowns work

The following single-core scores are fixed inputs from the
[Geekbench 7 Mac chart](https://browser.geekbench.com/mac-benchmarks) on
December 19, 2026. They are representative MacBook configurations. Each
rate is the M5 reference score divided by the target score. The host control
always uses 1.0. Native Apple silicon Node on macOS selects the M5, M5 Pro or
M5 Max reference from the CPU model. Other hosts use the M5 Pro weights as
relative stress levels only.

| Family | Base | Pro | Max | Reference models |
| --- | ---: | ---: | ---: | --- |
| M5 reference | 3651 | 3680 | 3694 | 14-inch MacBook Pro, 2025 and 2026 |
| M4 | 3208 | 3344 | 3355 | 13-inch Air 2025 and 14-inch Pro 2024 |
| M3 | 2772 | 2804 | 2816 | 14-inch Pro, November 2023 |
| M2 | 2350 | 2421 | 2489 | Air 2022, 14-inch and 16-inch Pro 2023 |
| M1 | 2165 | 2204 | 2214 | Air 2020 and 14-inch Pro 2021 |

| Intel profile | Score | Reference MacBook Pro |
| --- | ---: | --- |
| `intel-i9` | 1377 | 16-inch, late 2019, i9-9980HK |
| `intel-i7` | 1186 | 13-inch, mid 2017, i7-7567U |
| `intel-i5` | 1132 | 13-inch, mid 2020, i5-8257U |

The watcher checks elapsed time against main-thread CPU time after each
poll, every 128 realpath calls and at the synthetic renderer notification.
That last checkpoint includes work after the final path lookup in the
coordinator's budget check. Swift checks after each pass. Both wait
only for the remaining delay, crediting time already spent waiting. JSON
includes `pacedWaitMs` for these two workloads. Chromium uses the
[DevTools CPU throttling rate](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Emulation.pdl)
on the fixture page only.

## What still needs another Mac

This is a regression and latency check. It cannot emulate Intel instructions,
core scheduling, storage, memory pressure, thermal limits or OS differences.
[Rosetta](https://developer.apple.com/documentation/apple-silicon/about-the-rosetta-translation-environment)
also runs on Apple silicon. To validate a specific older Mac, repeat the
same file count and runs there with native Node and `--profiles=host`. Compare
the two revisions on that machine. Separately verify an appropriate native
Crate distribution and native helper before claiming installed-app support.
At the tested revision the DMG and ZIP targets in [package.json](../package.json)
are arm64 only. The Intel profiles cannot establish that an Intel Mac can run
those artifacts.
