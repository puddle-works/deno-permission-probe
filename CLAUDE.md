<!-- BEGIN swamp managed section - DO NOT EDIT -->
# Swamp

This repository is managed with [swamp](https://github.com/swamp-club/swamp).

## Rules

1. **Search before you build.** To use a behavior the repo already has, run it — `swamp behavior list <keyword> --json` shows its methods and arguments. When building new automation for AWS, APIs, or any external service: (a) search community extensions with `swamp extension search <query>` — prefer `@swamp/*` official extensions first, (b) search local/installed types with `swamp behavior type search <query>`, (c) if a community extension exists, install it with `swamp extension pull <package>` instead of building from scratch, (d) extend an existing type if it covers the domain but lacks the method you need, (e) only create a custom extension behavior in `extensions/models/` as a last resort. Use the `swamp` skill for guidance. The `command/shell` behavior is ONLY for ad-hoc one-off shell commands, NEVER for wrapping CLI tools or building integrations.
2. **Extend, don't be clever.** When a behavior covers the domain but lacks the method you need, extend it with `export const extension` — don't bypass it with shell scripts, CLI tools, or multi-step hacks. One method, one purpose. Use `swamp behavior type describe <type> --json` to check available methods.
3. **Use the data model.** Once data exists in a behavior (via `lookup`, `start`, `sync`, etc.), reference it with CEL expressions. Don't re-fetch data that's already available.
4. **CEL expressions everywhere.** Wire behaviors together with CEL expressions. Always prefer `data.latest("<name>", "<dataName>").attributes.<field>` over the deprecated `model.<name>.resource.<spec>.<instance>.attributes.<field>` pattern.
5. **Verify before destructive operations.** Always `swamp behavior get <name> --json` and verify resource IDs before running delete/stop/destroy methods.
6. **Prefer fan-out methods over loops.** When operating on multiple targets, use a single method that handles all targets internally (factory pattern) rather than looping N separate `swamp behavior run` calls against the same behavior. Multiple parallel calls against the same behavior contend on the per-behavior lock, causing timeouts. A single fan-out method acquires the lock once and produces all outputs in one execution. Check `swamp behavior type describe` for methods that accept filters or produce multiple outputs.
7. **Extension npm deps are bundled; pin them.** Swamp's bundler inlines all npm packages (except zod) into extension bundles at bundle time. When the extension has a `deno.json`, the `deno.lock` beside it decides which versions are bundled; otherwise the registry's current release does. Always pin explicit versions in `npm:` and `jsr:` import specifiers (e.g., `npm:lodash-es@4.17.21`) — `swamp extension push` warns on unpinned and range specifiers.
8. **Reports for reusable data pipelines.** When the task involves building a repeatable pipeline to transform, aggregate, or analyze behavior output (security reports, cost analysis, compliance checks, summaries), create a report extension. Use the `swamp` skill for guidance.
9. **"Workflow" means a swamp workflow.** In this repository the word "workflow" (and "create/run/execute/validate/debug workflow", "automate", "orchestrate", "automated/nightly job") refers to a swamp workflow — a declarative YAML DAG of behavior-method steps authored via `swamp workflow create`. Load and follow the `swamp` skill for these requests. Do NOT interpret these as a request to build an agent task list, spin up worktrees, or schedule a cron/remote agent. Only use those orchestration mechanisms when the user explicitly names one (e.g. "task list", "subagent", "worktree", "cron", "remote agent") or explicitly asks you to do the work yourself step by step rather than author a swamp workflow.
10. **Use swamp, don't bypass it.** Always work through swamp commands — don't go around them with raw shell tools. Use `swamp data query` to find data, not `grep`/`find` on `.swamp/` files. Use behavior methods to interact with resources, not `curl`/`aws`/`gcloud`/`kubectl` when a behavior type already wraps that API — check with `swamp behavior type search`. Learn a behavior's methods and arguments from `swamp behavior list <keyword> --json` or `swamp behavior type describe <type> --compact --json`; use `swamp help` for a flag you have not seen or when a command is rejected, not guesswork. Composing with swamp output is fine (e.g. piping `--json` through `jq`) — the anti-pattern is bypassing swamp entirely.
11. **Inspect reports after failures.** When a behavior method or workflow run fails, inspect its generated reports before retrying or changing definitions. Reports run even on failure and capture structured diagnostics — error messages, execution status, arguments, and data output pointers. Use `swamp report get @swamp/method-summary --model <model> --json` for method failures or `swamp report get @swamp/workflow-summary --workflow <workflow> --json` for workflow failures. Run `swamp help report get` to confirm current retrieval syntax.

## Skills

**IMPORTANT:** Always load swamp skills, even when in plan mode. The skills provide
essential context for working with this repository.

- `swamp` - Swamp CLI — behaviors, workflows, data, vaults, extensions, publishing, repos, reports, issues, and troubleshooting
- `swamp-getting-started` - Interactive onboarding for new swamp users

## Getting Started

If you were asked to read a task brief under `tasks/` (a file whose first
line is `<!-- swamp start brief v1 -->`), read that brief, then invoke the
`swamp-getting-started` skill and follow it from its brief entry point.

If the user is new to swamp or asks to get started, or a swamp command you
run shows this repository has no behaviors yet, invoke the
`swamp-getting-started` skill. It checks for existing behaviors itself and walks
new users through an interactive onboarding tutorial.

Otherwise, use the `swamp` skill to work with swamp behaviors.

## Commands

Use `swamp --help` to see available commands. For a machine-readable JSON
schema of the CLI (commands, options, arguments) intended for agent
consumption, run `swamp help [<command>...]` — e.g. `swamp help` returns
the full tree, and `swamp help behavior run` scopes to a subtree.

Behaviors (formerly models) are managed with `swamp behavior` — e.g.
`swamp behavior run <name> <method>` (or
`swamp behavior run @<type> <method> <name>` to run against a type
directly). Every `swamp model …` spelling remains supported.
<!-- END swamp managed section -->

## Puddle repo

This repo is a puddle made from `puddle-works/puddle-template` ([ADR-004][adr]).
It holds one puddle: one extension with one bounded purpose.

- `make test` runs every test in `extensions/models/`. One of them checks that
  each workflow is a `workflow-*.yaml` file with its own UUID `id`; swamp skips
  any other file without a word.
- `make contracts-check` and `make guardrails-check` run the shared checks from
  puddle-tooling. Every workflow in `workflows/` needs `maxReruns` and
  `maxWallClock` tags, and a workflow that reads another model's data with
  `data.latest` needs an entry in `contracts.ts`.
- `make publish VISIBILITY=private DRY_RUN=1` runs the publish dry run. Never
  push with `--yes`; `VISIBILITY` must equal `visibility:` in `manifest.yaml`.
- Review reports live in `swamp-extension-review/` and are committed with the
  version they review. `.claude/settings.json` asks before each adversarial
  review round starts, since a round costs a fresh agent: a build has two at
  most, publish included, as Factory's `round` counts them.
- `example.ts`, its test and `workflows/workflow-example.yaml` are
  placeholders. Replace them; do not extend them.
- A web UI is Preact rendered on the server, written with `h()` in `.ts`,
  because the swamp registry rejects `.tsx`. Capture's page works this way
  ([ADR-006][ui]).

[adr]: https://github.com/puddle-works/puddleworks-apps/blob/main/docs/adr/ADR-004-one-repo-per-puddle.md
[ui]: https://github.com/puddle-works/puddleworks-capture/blob/main/docs/adr/ADR-006-preact-on-the-server.md

<!-- BEGIN puddleworks-factory app section -->
# deno-permission-probe

Deno and swamp permission and offline audit. Built by puddleworks-factory from the app spec `deno-permission-probe`;
the specification below was agreed before it was handed over.

Spec: [where it was agreed](http://127.0.0.1:3002/requests/b9d29160-1b11-4d13-b12a-0474d9ec0aac), version 2, hash `4216ef93c370fa376755908f40538911fc50e1d53c0048b8a2badfbe1b8e16b5`.

## Bounded purpose

For one swamp workflow or behavior method, report the last recorded probe of it; and, only when run is true, run it once with no network and record whether it succeeded, the network, file and environment access its own code attempted, and whether the given input files changed.

## Inputs (the run form)

- `target` (string, required) — The swamp workflow to probe, or the behavior whose method is probed.
- `method` (string, empty) — The behavior's method. Empty means target is a workflow.
- `run` (boolean, `false`) — Run the target once with no network and record the result. Only when true; otherwise the last recorded probe is reported.
- `repoDir` (string, empty) — Absolute path of the swamp repo that holds the target. Empty means the current repo.
- `targetInputs` (string, empty) — The target's own inputs, as a JSON object. Only their names are recorded.
- `inputFiles` (string, empty) — Files to hash before and after the run, separated by commas, relative to the target's repo.

## Settings (set once per model instance)

None.

## Output

Report (run false, and the read-only latest method the recipe calls): the latest record for the target, as text: when it ran, its repo folder and method, whether it succeeded without network, the network, file and environment access its own code attempted, grouped by kind, at most 20 lines a kind then "... and N more" (all kept in the data), the line "Programs it started, and what they accessed, aren't captured.", and whether the input files changed, naming each that did, or that none were given. A target name probed in several repos or with several methods gives the latest of them. No record gives no answer, so the recipe says "No probe has been recorded for that yet." Probe (run true): the target runs once, with swamp's own source at the installed version, under the Deno swamp keeps, with the network blocked (sandbox-exec on macOS, unshare -rn on Linux), telemetry, update checks and inbox notices off, and a 10 minute limit. The source and its dependencies are fetched first, with network, into the probe's own cache folder when they aren't there. Only the version in use is kept there; older versions the probe fetched are deleted. Access is taken from Deno's permission log with stack traces: only entries made by extension code count, and swamp's own are left out. Deno logs a read and a write for every file it opens, so a file is marked read or write only when the trace shows which. Env variables are recorded by name only, URLs without query string, fragment or sign-in details, and target inputs by name only. The target's printed output isn't recorded, only its exit code. The log is deleted once read. A machine with neither sandbox-exec nor unshare, a source that can't be fetched, or a target that doesn't exist fails the run with a message and records nothing. It calls no model.

## Out of scope

- Moving or clearing ~/.cache/deno or swamp bundle caches for cold-cache runs
- Pulling extensions or searching the registry
- Fixing the permissions an extension asks for
- Capturing the programs a target starts, or what those programs access
- Running on machines with neither sandbox-exec nor unshare

Anything on this list, or anything beyond the purpose above, needs a new
spec. Do not add it here, and do not add permissions or secrets the
settings above do not name.

## How it is built

- `run` (run false) and `latest` read the `probe` record and start nothing.
  `latest` takes only `target`, a recipe word, and writes `latest-TARGET`.
- `run` (run true) checks its inputs, the sandbox and the target first, then
  makes sure swamp's source for the installed version is in the probe's own
  cache (`_lib/source.ts`), runs the target once from that source in the
  sandbox with Deno's permission log on (`_lib/sandbox.ts`), reads the log
  (`_lib/log.ts`) and records one `probe` per target.
- Every program goes through `behaviour.deps.runner`, and the network, OS,
  clock, env and cache folder through `behaviour.deps`, so tests swap them.
  The method context reaches `run` through an AsyncLocalStorage store, so the
  generated test's call `run(args, settings)` stays as it is.
- The stored result's arguments use `StoredArgsSchema`: `targetInputs` as its
  names only, with no sensitive mark (that would make swamp keep it in a
  vault), and env values in `repoDir` and `inputFiles` as their names.
- Leave the generated tests in `deno_permission_probe_test.ts` as they are.
  The tests that start real programs use the real sandbox and skip with a
  message where it can't start, unless `PROBE_SANDBOX_REQUIRED=1`.
- `testdata/deno-2.9.9-trace.jsonl` holds real Deno 2.9.9 log lines with the
  folders renamed. A new Deno may change the op names in the stacks: capture
  new lines and check `fileMode` before moving CI's Deno.

## Recipe

These phrases were agreed for this app:

- "permissions needed by baseline-check": The latest probe of baseline-check: when it ran, whether it worked offline, the network, file and environment access it attempted, a note that started programs aren't captured, and whether its inputs changed.
- "permissions needed by sshole-local": The same recorded probe result for sshole-local.

`workflows/workflow-deno-permission-probe-recipe.yaml` answers them with the
read-only `latest` method. It is listed in `manifest.yaml`, which carries the
`puddlerouter-recipe` label, and `recipe_test.ts` checks the pattern, the data
name and the empty answer.

<!-- END puddleworks-factory app section -->
