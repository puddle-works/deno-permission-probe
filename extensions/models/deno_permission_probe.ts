/**
 * @puddleworks/deno-permission-probe — Deno and swamp permission and offline audit
 *
 * For one swamp workflow or behavior method, report the last recorded probe of
 * it; and, only when run is true, run it once with no network and record
 * whether it succeeded, the network, file and environment access its own code
 * attempted, and whether the given input files changed.
 *
 * A probe runs the target once, with swamp's own source at the installed
 * version (fetched once into the probe's own cache folder), under the Deno
 * swamp keeps, with the network blocked (sandbox-exec on macOS, unshare -rn on
 * Linux), telemetry, update checks and inbox notices off, and a 10 minute
 * limit. Access is taken from Deno's permission log with stack traces: only
 * entries made by extension code count, and swamp's own are left out. Env
 * variables are recorded by name only, URLs without query string, fragment or
 * sign-in details, target inputs by name only, and env values in paths as
 * their names. The target's printed output isn't recorded, only its exit code.
 *
 * Out of scope:
 * - Moving or clearing ~/.cache/deno or swamp bundle caches for cold-cache runs
 * - Pulling extensions or searching the registry
 * - Fixing the permissions an extension asks for
 * - Capturing the programs a target starts, or what those programs access
 * - Running on machines with neither sandbox-exec nor unshare
 *
 * Built by puddleworks-factory from the app spec `deno-permission-probe`.
 *
 * @module
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute, join } from "node:path";
import { z } from "npm:zod@4";
import { makeScrubber, readLog } from "./_lib/log.ts";
import {
  type InputFile,
  NOT_CAPTURED,
  type ProbeRecord,
  type ReportItem,
  reportItems,
} from "./_lib/report.ts";
import {
  checkSandbox,
  PRELOAD,
  type Ran,
  realRunner,
  type Runner,
  sandboxed,
} from "./_lib/sandbox.ts";
import { ensureSource, parseVersion } from "./_lib/source.ts";

/** Settings fixed once per model instance by the builder, not the person running it. */
export const GlobalArgsSchema = z.object({});
/** The settings, as the run method receives them. */
export type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Arguments for `run` — one per specification input. */
export const RunArgsSchema = z.object({
  target: z.string().min(1).describe(
    "The swamp workflow to probe, or the behavior whose method is probed.",
  ),
  method: z.string().default("").describe(
    "The behavior's method. Empty means target is a workflow.",
  ),
  run: z.boolean().default(false).describe(
    "Run the target once with no network and record the result. Only when true; otherwise the last recorded probe is reported.",
  ),
  repoDir: z.string().default("").describe(
    "Absolute path of the swamp repo that holds the target. Empty means the current repo.",
  ),
  targetInputs: z.string().default("").meta({ sensitive: true }).describe(
    "The target's own inputs, as a JSON object. Only their names are recorded.",
  ),
  inputFiles: z.string().default("").describe(
    "Files to hash before and after the run, separated by commas, relative to the target's repo.",
  ),
});
/** The inputs of one run. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/**
 * The inputs as a result keeps them: targetInputs as its names only, and env
 * values in repoDir and inputFiles as their names. Not marked sensitive, so
 * swamp stores it as plain data.
 */
export const StoredArgsSchema = z.object({
  target: z.string(),
  method: z.string(),
  run: z.boolean(),
  repoDir: z.string(),
  targetInputs: z.string(),
  inputFiles: z.string(),
});
/** The inputs as a result keeps them. */
export type StoredArgs = z.infer<typeof StoredArgsSchema>;

/** Arguments for `latest`, the read-only method the recipe calls. */
export const LatestArgsSchema = z.object({
  target: z.string().describe(
    "The workflow or behavior whose latest probe is reported.",
  ),
});
/** The inputs of one latest run. */
export type LatestArgs = z.infer<typeof LatestArgsSchema>;

const SeenSchema = z.object({ value: z.string(), unclear: z.boolean() });

/** The last probe of one target. */
export const ProbeRecordSchema = z.object({
  target: z.string(),
  kind: z.enum(["workflow", "behavior"]),
  method: z.string(),
  repoDir: z.string(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  swampVersion: z.string(),
  outcome: z.enum(["succeeded", "failed", "timed-out"]),
  exitCode: z.number().int().nullable(),
  network: z.array(SeenSchema),
  files: z.array(z.object({
    path: z.string(),
    modes: z.array(z.enum(["read", "write", "opened"])),
    unclear: z.boolean(),
  })),
  environment: z.array(SeenSchema),
  unreadableLines: z.number().int(),
  notCaptured: z.string(),
  inputNames: z.array(z.string()),
  inputFiles: z.array(z.object({
    path: z.string(),
    before: z.string(),
    after: z.string().nullable(),
    changed: z.boolean(),
  })),
});

/** One answer: the record's fields and its text. */
export const ItemSchema = ProbeRecordSchema.extend({ text: z.string() });

/** One run's result: the latest record for the target, as one item, or none. */
export const ResultSchema = z.object({
  args: StoredArgsSchema,
  items: z.array(ItemSchema),
  ranAt: z.iso.datetime(),
});
/** One run's result, as written to the result resource. */
export type Result = z.infer<typeof ResultSchema>;

/** What the probe reaches the outside world through; tests swap these. */
export interface Deps {
  runner: Runner;
  fetch: (url: string) => Promise<Response>;
  os: () => string;
  now: () => Date;
  env: () => Record<string, string>;
  /** $XDG_CACHE_HOME, or ~/.cache. */
  cacheRoot: () => string;
  /** The installed swamp. */
  swamp: string;
  limitMs: number;
}

/** Where the probe reads and writes records, and what swamp gave the method. */
interface Store {
  repoDir: string;
  signal?: AbortSignal;
  read(name: string): Promise<ProbeRecord | null>;
  write(name: string, record: ProbeRecord): Promise<void>;
  info(message: string, props?: Record<string, unknown>): void;
}

const NO_STORE: Store = {
  repoDir: "",
  read: () => Promise.resolve(null),
  write: () => Promise.reject(new Error("No store to record the probe in.")),
  info: () => {},
};
// Each run's store travels with its own async context, so runs that overlap in
// one process never see each other's.
const stores = new AsyncLocalStorage<Store>();

function current(): Store {
  return stores.getStore() ?? NO_STORE;
}

const TARGET = /^[A-Za-z0-9_@][A-Za-z0-9_.@/-]*$/;
const METHOD = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/;
// The recipe's word piece: what `latest` can be asked for.
const WORD = /^[\w.-]{1,64}$/;
const LIMIT_MS = 10 * 60 * 1000;
const QUIET = {
  SWAMP_NO_TELEMETRY: "1",
  SWAMP_NO_UPDATE_CHECK: "1",
  SWAMP_NO_INBOX_NOTICE: "1",
};
// The permissions swamp's own compile gives it.
const PERMISSIONS = [
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-run",
  "--allow-sys",
  "--allow-net",
  "--allow-ffi",
];

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** The record's name for a target: one per target, whatever repo or method. */
export async function recordName(target: string): Promise<string> {
  const slug = target.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 40);
  const hash = await sha256(new TextEncoder().encode(target));
  return `probe-${slug || "x"}-${hash.slice(0, 8)}`;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

async function hashFile(path: string): Promise<string | null> {
  try {
    return await sha256(await Deno.readFile(path));
  } catch {
    return null;
  }
}

function splitFiles(text: string): string[] {
  return text.split(",").map((f) => f.trim()).filter((f) => f !== "");
}

interface Checked {
  repoDir: string;
  inputs: Record<string, unknown> | null;
  files: string[];
}

/** Step 1: the inputs, before anything starts. */
async function checkInputs(args: RunArgs, store: Store): Promise<Checked> {
  if (!METHOD.test(args.method)) {
    throw new Error(`method must be a method name, not "${args.method}".`);
  }
  if (args.repoDir !== "" && !isAbsolute(args.repoDir)) {
    throw new Error(`repoDir must be an absolute path, not "${args.repoDir}".`);
  }
  const repoDir = args.repoDir || store.repoDir;
  if (!repoDir || !await isFile(join(repoDir, ".swamp.yaml"))) {
    throw new Error(
      `${repoDir || "(no folder)"} has no .swamp.yaml: not a swamp repo.`,
    );
  }
  let inputs: Record<string, unknown> | null = null;
  if (args.targetInputs.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args.targetInputs);
    } catch {
      parsed = undefined;
    }
    if (
      typeof parsed !== "object" || parsed === null || Array.isArray(parsed)
    ) {
      throw new Error(
        "targetInputs must be a JSON object of the target's inputs.",
      );
    }
    inputs = parsed as Record<string, unknown>;
  }
  const files = splitFiles(args.inputFiles);
  for (const file of files) {
    if (isAbsolute(file)) {
      throw new Error(
        `Input file ${file} must be relative to the target's repo.`,
      );
    }
    if (file.split(/[\\/]/).includes("..")) {
      throw new Error(`Input file ${file} must not use .. to leave the repo.`);
    }
    if (!await isFile(join(repoDir, file))) {
      throw new Error(`Input file ${file} isn't a file in the target's repo.`);
    }
  }
  return { repoDir, inputs, files };
}

function quiet(env: Record<string, string>): Record<string, string> {
  return { ...env, ...QUIET };
}

/**
 * What swamp said went wrong: the error of its JSON on stderr (a missing
 * workflow), else the failed checks of its JSON on stdout (a workflow that
 * doesn't validate), else its plain words.
 */
function swampError(stderr: string, stdout: string): string {
  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const err = parse(stderr.trim()) as { error?: unknown } | undefined;
  if (typeof err?.error === "string") return err.error;
  const out = parse(stdout.trim()) as { validations?: unknown } | undefined;
  if (Array.isArray(out?.validations)) {
    const failed = out.validations
      .filter((v) => v?.passed === false)
      .map((v) =>
        typeof v.error === "string" ? `${v.name}: ${v.error}` : `${v.name}`
      );
    if (failed.length > 0) return failed.join("; ");
  }
  return stderr.trim();
}

/**
 * Step 3: the target is there, as the installed swamp sees it. Validating a
 * workflow and getting a behavior also bundle its extension code, with
 * network, so the offline run finds the bundles made.
 */
async function checkTarget(
  args: RunArgs,
  repoDir: string,
  env: Record<string, string>,
): Promise<void> {
  const d = behaviour.deps;
  const ask = (argv: string[]) =>
    d.runner({
      cmd: d.swamp,
      args: [...argv, "--repo-dir", repoDir, "--json"],
      env: quiet(env),
      capture: true,
    });
  if (args.method === "") {
    const ran = await ask(["workflow", "validate", args.target]);
    if (ran.code !== 0) {
      const said = swampError(ran.stderr, ran.stdout).slice(0, 500);
      throw new Error(
        `Workflow ${args.target} isn't in that repo or doesn't validate` +
          (said ? `: ${said}` : "."),
      );
    }
    return;
  }
  const ran = await ask(["behavior", "get", args.target]);
  if (ran.code !== 0) {
    throw new Error(`There is no behavior ${args.target} in that repo.`);
  }
  let methods: string[] = [];
  try {
    const got = JSON.parse(ran.stdout) as {
      methods?: Array<{ name?: string }>;
    };
    methods = (got.methods ?? []).map((m) => m.name ?? "");
  } catch {
    // no methods read
  }
  if (!methods.includes(args.method)) {
    throw new Error(`Behavior ${args.target} has no method ${args.method}.`);
  }
}

/** Step 4: the installed version, the Deno swamp keeps, and the source for that version. */
async function source(env: Record<string, string>) {
  const d = behaviour.deps;
  const asked = (argv: string[]) =>
    d.runner({ cmd: d.swamp, args: argv, env: quiet(env), capture: true });
  const version = parseVersion((await asked(["--version"])).stdout);
  const doctor = await asked(["doctor", "extensions", "--json"]);
  let deno = "";
  try {
    const got = JSON.parse(doctor.stdout) as { denoPath?: unknown };
    deno = typeof got.denoPath === "string" ? got.denoPath : "";
  } catch {
    // checked below
  }
  if (!isAbsolute(deno)) {
    throw new Error(
      "swamp doctor extensions didn't say where swamp's Deno is.",
    );
  }
  const src = await ensureSource({
    version,
    cacheRoot: d.cacheRoot(),
    deno,
    runner: d.runner,
    fetch: d.fetch,
    now: d.now,
  });
  return { version, deno, ...src };
}

function hashAll(
  repoDir: string,
  files: string[],
): Promise<Array<string | null>> {
  return Promise.all(files.map((f) => hashFile(join(repoDir, f))));
}

/** Runs the target once, offline, and returns its record. Records nothing itself. */
async function probe(args: RunArgs, store: Store): Promise<ProbeRecord> {
  const d = behaviour.deps;
  const checked = await checkInputs(args, store);
  const { repoDir } = checked;
  const os = d.os();
  await checkSandbox(os, d.runner);
  const env = d.env();
  await checkTarget(args, repoDir, env);
  const src = await source(env);
  store.info(
    "deno-permission-probe: probing {target} with swamp {version}",
    { target: args.target, version: src.version },
  );
  const before = await hashAll(repoDir, checked.files);
  const startedAt = d.now().toISOString();
  const tmp = await Deno.makeTempDir({ prefix: "deno-permission-probe-" });
  const log = join(tmp, "permissions.jsonl");
  const childEnv: Record<string, string> = {
    ...env,
    ...QUIET,
    DENO_DIR: src.denoDir,
    DENO_AUDIT_PERMISSIONS: log,
    DENO_TRACE_PERMISSIONS: "1",
  };
  let logText = "";
  let ran: Ran;
  try {
    await Deno.chmod(tmp, 0o700);
    const preload = join(tmp, "preload.ts");
    await Deno.writeTextFile(preload, PRELOAD);
    const inputArgs: string[] = [];
    if (checked.inputs) {
      const file = join(tmp, "inputs.json");
      await Deno.writeTextFile(file, JSON.stringify(checked.inputs), {
        mode: 0o600,
      });
      await Deno.chmod(file, 0o600);
      inputArgs.push("--input-file", file);
    }
    const what = args.method === ""
      ? ["workflow", "run", args.target]
      : ["behavior", "run", args.target, args.method];
    const [cmd, ...cmdArgs] = sandboxed(os, [
      src.deno,
      "run",
      "-q",
      "--no-prompt",
      ...PERMISSIONS,
      "--cached-only",
      "--unstable-bundle",
      "--unstable-net",
      "--preload",
      preload,
      "--config",
      join(src.srcDir, "deno.json"),
      join(src.srcDir, "main.ts"),
      ...what,
      "--repo-dir",
      repoDir,
      "--json",
      ...inputArgs,
    ]);
    ran = await d.runner({
      cmd,
      args: cmdArgs,
      cwd: repoDir,
      env: childEnv,
      limitMs: d.limitMs,
      signal: store.signal,
    });
    if (store.signal?.aborted) {
      throw new Error(
        `The probe of ${args.target} was cancelled; nothing is recorded.`,
      );
    }
    try {
      logText = await Deno.readTextFile(log);
    } catch {
      logText = "";
    }
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
  const finishedAt = d.now().toISOString();
  const scrub = makeScrubber(childEnv);
  const access = readLog(logText, { repoDir, scrub });
  if (access.entries === 0) {
    throw new Error(
      `swamp's source didn't start (exit ${
        ran.code ?? "by signal"
      }), so there is nothing to record.`,
    );
  }
  const after = await hashAll(repoDir, checked.files);
  const inputFiles: InputFile[] = checked.files.map((path, i) => ({
    path: scrub(path),
    before: before[i] ?? "",
    after: after[i],
    changed: before[i] !== after[i],
  }));
  return {
    target: args.target,
    kind: args.method === "" ? "workflow" : "behavior",
    method: args.method,
    repoDir: scrub(repoDir),
    startedAt,
    finishedAt,
    swampVersion: src.version,
    outcome: ran.timedOut
      ? "timed-out"
      : ran.code === 0
      ? "succeeded"
      : "failed",
    exitCode: ran.timedOut ? null : ran.code,
    network: access.network,
    files: access.files,
    environment: access.environment,
    unreadableLines: access.unreadableLines,
    notCaptured: NOT_CAPTURED,
    inputNames: Object.keys(checked.inputs ?? {}),
    inputFiles,
  };
}

/**
 * For one swamp workflow or behavior method, report the last recorded probe
 * of it; and, only when run is true, run it once with no network, record it,
 * and report that.
 */
export async function run(
  args: RunArgs,
  _settings: GlobalArgs,
): Promise<ReportItem[]> {
  if (!TARGET.test(args.target)) {
    throw new Error(
      `target must be a workflow or behavior name, not "${args.target}".`,
    );
  }
  const store = current();
  const name = await recordName(args.target);
  if (!args.run) return reportItems(await store.read(name));
  const record = await probe(args, store);
  await store.write(name, record);
  store.info("deno-permission-probe: recorded {target}: {outcome}", {
    target: args.target,
    outcome: record.outcome,
  });
  return reportItems(record);
}

/** The latest probe of one target. Reads the record only; starts nothing. */
export async function latest(args: LatestArgs): Promise<ReportItem[]> {
  if (!WORD.test(args.target)) {
    throw new Error(
      `target must be one word of letters, digits, _ . or -, not "${args.target}".`,
    );
  }
  return reportItems(await current().read(await recordName(args.target)));
}

function cacheRoot(): string {
  const env = Deno.env.toObject();
  return env.XDG_CACHE_HOME || join(env.HOME ?? "", ".cache");
}

/** What the run method calls. Tests swap `run`, or the dependencies in `deps`. */
export const behaviour = {
  run,
  latest,
  deps: {
    runner: realRunner,
    fetch: (url: string) => fetch(url),
    os: () => Deno.build.os,
    now: () => new Date(),
    env: () => Deno.env.toObject(),
    cacheRoot,
    swamp: "swamp",
    limitMs: LIMIT_MS,
  } as Deps,
};

interface MethodContext {
  globalArgs: GlobalArgs;
  writeResource: (
    specName: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  repoDir?: string;
  signal?: AbortSignal;
  logger?: { info(message: string, props?: Record<string, unknown>): void };
}

function storeFrom(
  context: MethodContext,
  handles: Array<{ name: string }>,
): Store {
  return {
    repoDir: context.repoDir ?? "",
    signal: context.signal,
    read: async (name) => {
      const parsed = ProbeRecordSchema.safeParse(
        await context.readResource?.(name),
      );
      return parsed.success ? parsed.data : null;
    },
    write: async (name, record) => {
      handles.push(
        await context.writeResource("probe", name, { ...record }),
      );
    },
    info: (message, props) => context.logger?.info(message, props),
  };
}

/** The inputs as the result keeps them. */
function stored(args: RunArgs): StoredArgs {
  const scrub = makeScrubber(behaviour.deps.env());
  let names = args.targetInputs;
  if (names !== "") {
    try {
      const parsed = JSON.parse(names);
      names = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? Object.keys(parsed).join(", ")
        : "(not a JSON object)";
    } catch {
      names = "(not a JSON object)";
    }
  }
  return {
    ...args,
    repoDir: scrub(args.repoDir),
    targetInputs: names,
    inputFiles: scrub(args.inputFiles),
  };
}

const RESULT_DESCRIPTION =
  "The latest probe of the target, as one item with its text and fields " +
  "(when it ran, repo folder, method, outcome without network, the network, " +
  "file and env access its own code attempted, the programs line, the input " +
  "files that changed), or no item when none is recorded. run writes it as " +
  "result, latest as latest-TARGET.";

const PROBE_DESCRIPTION =
  "The last probe of one target (instance probe-NAME-HASH), from any repo or " +
  "method: outcome, exit code, swamp version, network, file and env access by " +
  "the target's own code, input names and input file hashes. Env values, " +
  "query strings and sign-in details are left out.";

/** The `@puddleworks/deno-permission-probe` model: `run` (a report, or a probe when asked) and the read-only `latest`. */
export const model = {
  type: "@puddleworks/deno-permission-probe",
  version: "2026.12.18.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    result: {
      description: RESULT_DESCRIPTION,
      schema: ResultSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
    probe: {
      description: PROBE_DESCRIPTION,
      schema: ProbeRecordSchema,
      lifetime: "infinite" as const,
      garbageCollection: 20,
    },
  },
  methods: {
    run: {
      description:
        "For one swamp workflow or behavior method, report the last recorded probe of it; and, only when run is true, run it once with no network and record whether it succeeded, the network, file and environment access its own code attempted, and whether the given input files changed.",
      arguments: RunArgsSchema,
      execute: async (args: RunArgs, context: MethodContext) => {
        const handles: Array<{ name: string }> = [];
        const items = await stores.run(
          storeFrom(context, handles),
          () => behaviour.run(args, context.globalArgs),
        );
        const result: Result = {
          args: stored(args),
          items,
          ranAt: new Date().toISOString(),
        };
        const handle = await context.writeResource("result", "result", result);
        return { dataHandles: [handle, ...handles] };
      },
    },
    latest: {
      description:
        "Read-only: report the latest recorded probe of one workflow or behavior. Takes only target, starts nothing, and writes only its result, as latest-TARGET. The recipe calls this.",
      arguments: LatestArgsSchema,
      execute: async (args: LatestArgs, context: MethodContext) => {
        const items = await stores.run(
          storeFrom(context, []),
          () => behaviour.latest(args),
        );
        const result: Result = {
          args: stored(RunArgsSchema.parse({ target: args.target })),
          items,
          ranAt: new Date().toISOString(),
        };
        const handle = await context.writeResource(
          "result",
          `latest-${args.target}`,
          result,
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
