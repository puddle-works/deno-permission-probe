# Deno and swamp permission and offline audit

For one swamp workflow or behavior method, report the last recorded probe of it;
and, only when run is true, run it once with no network and record whether it
succeeded, the network, file and environment access its own code attempted, and
whether the given input files changed.

## For the user

Your builder will give you a one-line command to run it. It asks for the values
below.

| What to enter                                                                                                             | Kind    | Default  |
| ------------------------------------------------------------------------------------------------------------------------- | ------- | -------- |
| The swamp workflow to probe, or the behavior whose method is probed.                                                      | string  | required |
| The behavior's method. Empty means target is a workflow.                                                                  | string  | empty    |
| Run the target once with no network and record the result. Only when true; otherwise the last recorded probe is reported. | boolean | `false`  |
| Absolute path of the swamp repo that holds the target. Empty means the current repo.                                      | string  | empty    |
| The target's own inputs, as a JSON object. Only their names are recorded.                                                 | string  | empty    |
| Files to hash before and after the run, separated by commas, relative to the target's repo.                               | string  | empty    |

**You get:** with `run` false (the default), the latest probe recorded for the
target, as text: when it ran, its repo folder and method, whether it succeeded
without network, the network, file and environment access its own code attempted
(at most 20 lines a kind, then "... and N more"; the data keeps them all), the
line "Programs it started, and what they accessed, aren't captured.", and which
input files changed. With `run` true it first runs the target once, with the
network blocked, and records that. With no probe recorded you get no answer, and
the phrase says "No probe has been recorded for that yet."

Ask it in a phrase, which reads the latest probe and starts nothing:

```text
permissions needed by baseline-check
```

### What to know before probing

- **Disk.** The first probe on a swamp version downloads swamp's source for that
  version (about 100 MB) and its dependencies (about 275 MB) into
  `$XDG_CACHE_HOME/deno-permission-probe/`, or
  `~/.cache/deno-permission-probe/`. This uses the network; the target's own run
  never does. Only the version in use is kept: the next probe after a swamp
  update deletes the older one, and a download a stopped probe left behind a day
  later. Why its own copy: the installed swamp is a compiled program, and
  compiled Deno programs don't write Deno's permission log, so the probe runs
  swamp from source. `swamp source fetch` keeps a copy under `~/.swamp/source`,
  but the probe touches no cache but its own.
- **What is checked.** The download must be the commit the installed swamp's
  version names, or it isn't used. The target must exist
  (`swamp workflow
  validate` or `swamp behavior get`, which also bundle its
  extension code with network first), and so must each input file. The sandbox
  is `sandbox-exec` on macOS and `unshare -rn` on Linux; on Ubuntu 24.04,
  `unshare -rn` is refused until
  `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.
- **What is recorded.** Network attempts (URLs without sign-in, query string or
  fragment), files read, written or opened (Deno logs a read and a write for
  nearly every operation, so the operation in the stack decides; an open whose
  mode it doesn't show is "opened"), and env variable names. Env values in a
  path or URL show as their names, such as `$HOME`. An entry whose stack doesn't
  say whose code made it is kept and marked "unclear: maybe swamp's own"; in the
  runs tried while building, swamp's own code made none. `sys` and `ffi` access
  isn't recorded. Programs the target starts, and what they access, aren't
  captured: their network is blocked all the same.
- **Your target's inputs.** `targetInputs` reaches the target through a file
  only it reads, deleted after the run, and the record keeps their names only.
  The model argument is marked sensitive. Given through the workflow, though,
  swamp keeps workflow inputs in its own run record as they are, and may send
  command arguments with its telemetry. For a secret value, run the model itself
  with an input file:
  `swamp behavior run deno-permission-probe-model run --input-file inputs.yaml`.
- **While a probe runs** (up to 10 minutes, plus the first download), the phrase
  waits for the probe's model and fails after swamp's lock timeout (60 s by
  default). Ask again when the probe is done.
- **Not recorded:** the target's printed output (only its exit code), a run
  swamp cancels, and a run in which swamp's source never started (the probe
  fails with a message instead).

## For the builder

Built by puddleworks-factory from the app spec `deno-permission-probe`. See
[CLAUDE.md](CLAUDE.md) for the bounded purpose and what is out of scope.

Spec:
[where it was agreed](http://127.0.0.1:3002/requests/b9d29160-1b11-4d13-b12a-0474d9ec0aac),
version 2, hash
`4216ef93c370fa376755908f40538911fc50e1d53c0048b8a2badfbe1b8e16b5`.

- Extension: `@puddleworks/deno-permission-probe` in
  `extensions/models/deno_permission_probe.ts`, with `_lib/log.ts` (reading the
  permission log), `_lib/source.ts` (the source cache), `_lib/sandbox.ts`
  (starting programs) and `_lib/report.ts` (the text)
- Entry point: workflow `@puddleworks/deno-permission-probe` in
  `workflows/workflow-deno-permission-probe.yaml` (method `run`)
- Recipe: workflow `@puddleworks/deno-permission-probe-recipe` in
  `workflows/workflow-deno-permission-probe-recipe.yaml` (read-only method
  `latest`, data `latest-TARGET`)
- Delivery method: `packaged_script`

Create the model instance both workflows run:

```bash
swamp model create @puddleworks/deno-permission-probe deno-permission-probe-model
```

Probe a workflow in another repo, then report it:

```bash
swamp workflow run @puddleworks/deno-permission-probe --input target=baseline-check \
  --input run=true --input repoDir=/path/to/Baseline-checks \
  --input inputFiles=sample/input/baseline.json
swamp workflow run @puddleworks/deno-permission-probe-recipe --input target=baseline-check
```

For the phrase to reach it, the desk's `puddlerouter.yaml` needs the recipe's
entry once the extension is released.

Test it:

```bash
make test
# or, without make:
DENO=$(swamp doctor extensions --json | jq -r '.denoPath')
$DENO check extensions/models/deno_permission_probe.ts
$DENO test --allow-read --allow-write --allow-run --allow-env --allow-net extensions/models/
```

The sandbox tests start real programs in the real sandbox. Where it can't start,
they are skipped with a message; `PROBE_SANDBOX_REQUIRED=1`, which CI sets,
makes that a failure.

CI (`.github/workflows/ci.yml`) runs the tests and a publish dry run. The dry
run needs two repository secrets, `SWAMP_API_KEY` and `SWAMP_SIGNIN_TOKEN`:
`swamp auth token create` prints both.
