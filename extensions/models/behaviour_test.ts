/**
 * Tests for `run` and `latest` with swamp, the sandbox and the network faked:
 * every program goes through `behaviour.deps.runner`, so these tests start
 * none, and swamp's source is a ready folder in a temporary cache.
 *
 * Run with: make test
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { join } from "node:path";
import {
  behaviour,
  type Deps,
  model,
  recordName,
  ResultSchema,
  RunArgsSchema,
} from "./deno_permission_probe.ts";
import { NOT_CAPTURED } from "./_lib/report.ts";
import type { Command, Ran } from "./_lib/sandbox.ts";

const VERSION = "20261221.022613.0-sha.6281efde";
const CANARY = "QZXcanary4471";

/** A log line made by the target's own extension code. */
function own(permission: string, value: string | null, op = "x"): string {
  return JSON.stringify({
    permission,
    value,
    stack: [
      `${op} (ext:deno_fs/30_fs.js:1:1)`,
      "execute (file:///work/repo/.swamp/bundles/ab12/m.js:1:1)",
    ],
  });
}
/** A log line made by swamp itself. */
const SWAMP_LINE = JSON.stringify({
  permission: "read",
  value: "/work/repo/.swamp.yaml",
  stack: ["readTextFile (file:///cache/src/src/cli/context.ts:1:1)"],
});

interface World {
  home: string;
  repo: string;
  probeRepo: string;
  cache: string;
  calls: Command[];
  /** What the faked swamp run writes to the log. */
  log: string[];
  /** Code the faked run exits with; null with timedOut for a timeout. */
  exit: { code: number | null; timedOut?: boolean };
  /** Run during the faked run, as the target would. */
  during?: (c: Command) => Promise<void>;
  sandboxCode: number;
  workflows: string[];
  behaviors: Record<string, string[]>;
  seenTemp: string[];
  inputFileText: string[];
  writes: Array<{ spec: string; name: string; data: Record<string, unknown> }>;
  store: Map<string, Record<string, unknown>>;
  env: Record<string, string>;
}

async function world(): Promise<World> {
  const home = await Deno.makeTempDir({ prefix: "probe-home-" });
  const repo = join(home, "dev", "Baseline-checks");
  const probeRepo = join(home, "dev", "desk");
  const cache = join(home, ".cache");
  for (const d of [repo, probeRepo]) {
    await Deno.mkdir(join(d, "sample"), { recursive: true });
    await Deno.writeTextFile(join(d, ".swamp.yaml"), "");
  }
  await Deno.writeTextFile(join(repo, "sample", "input"), "a");
  await Deno.writeTextFile(join(repo, "sample", "keep"), "k");
  await Deno.writeTextFile(join(repo, "sample", "gone"), "g");
  const ready = join(cache, "deno-permission-probe", VERSION);
  await Deno.mkdir(join(ready, "src"), { recursive: true });
  await Deno.writeTextFile(join(ready, "ready"), "");
  return {
    home,
    repo,
    probeRepo,
    cache,
    calls: [],
    log: [SWAMP_LINE, own("env", "BASELINE_LEVEL")],
    exit: { code: 0 },
    sandboxCode: 0,
    workflows: ["baseline-check"],
    behaviors: { "sshole-local": ["scan"] },
    seenTemp: [],
    inputFileText: [],
    writes: [],
    store: new Map(),
    env: { HOME: home, PATH: "/usr/bin", CANARY, TMPDIR: "/var/tmp" },
  };
}

function ok(stdout = ""): Ran {
  return { code: 0, stdout, stderr: "", timedOut: false };
}

function fakeRunner(w: World): Deps["runner"] {
  return async (c) => {
    w.calls.push(c);
    if (c.cmd === "sandbox-exec" || c.cmd === "unshare") {
      const at = c.args.indexOf("/opt/deno");
      if (at < 0) {
        return {
          code: w.sandboxCode,
          stdout: "",
          stderr: "denied",
          timedOut: false,
        };
      }
      // The sandboxed swamp run.
      const env = c.env!;
      const logPath = env.DENO_AUDIT_PERMISSIONS;
      w.seenTemp.push(join(logPath, ".."));
      const fileAt = c.args.indexOf("--input-file");
      if (fileAt >= 0) {
        const f = c.args[fileAt + 1];
        w.inputFileText.push(await Deno.readTextFile(f));
        assertEquals((await Deno.stat(f)).mode! & 0o777, 0o600);
      }
      await Deno.writeTextFile(logPath, w.log.join("\n") + "\n");
      await w.during?.(c);
      return {
        code: w.exit.code,
        stdout: "",
        stderr: "",
        timedOut: w.exit.timedOut ?? false,
      };
    }
    if (c.cmd === "swamp") {
      const [a, b, name] = c.args;
      if (a === "--version") return ok(`swamp ${VERSION}\n`);
      if (a === "doctor") return ok(JSON.stringify({ denoPath: "/opt/deno" }));
      if (a === "workflow" && b === "validate") {
        if (name === "broken") {
          return {
            code: 1,
            // As swamp writes it: the reason on stdout, nothing on stderr.
            stdout: JSON.stringify({
              workflowName: "broken",
              passed: false,
              validations: [
                { name: "Schema validation", passed: true },
                {
                  name: "Valid job dependency references",
                  passed: false,
                  error: "Invalid job references: main -> ghost",
                },
              ],
            }),
            stderr: "",
            timedOut: false,
          };
        }
        return w.workflows.includes(name) ? ok("{}") : {
          code: 1,
          stdout: "",
          // As swamp writes it: JSON on stderr.
          stderr: `{\n  "error": "Workflow not found: ${name}"\n}\n`,
          timedOut: false,
        };
      }
      if (a === "behavior" && b === "get") {
        const methods = w.behaviors[name];
        return methods
          ? ok(JSON.stringify({ methods: methods.map((m) => ({ name: m })) }))
          : { code: 1, stdout: "", stderr: "not found", timedOut: false };
      }
    }
    throw new Error(`unexpected program ${c.cmd} ${c.args.join(" ")}`);
  };
}

/** Runs `fn` with the faked world as the probe's dependencies. */
async function withWorld<T>(w: World, fn: () => Promise<T>): Promise<T> {
  const saved = { ...behaviour.deps };
  Object.assign(
    behaviour.deps,
    {
      runner: fakeRunner(w),
      fetch: () => Promise.reject(new Error("no network in tests")),
      os: () => "darwin",
      now: () => new Date("2026-12-21T11:02:33.000Z"),
      env: () => w.env,
      cacheRoot: () => w.cache,
      swamp: "swamp",
    } satisfies Partial<Deps>,
  );
  try {
    return await fn();
  } finally {
    Object.assign(behaviour.deps, saved);
  }
}

function context(w: World, over: Record<string, unknown> = {}) {
  return {
    globalArgs: {},
    repoDir: w.probeRepo,
    writeResource: (
      spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      w.writes.push({ spec, name, data });
      w.store.set(`${spec}/${name}`, data);
      return Promise.resolve({ name });
    },
    readResource: (name: string) =>
      Promise.resolve(w.store.get(`probe/${name}`) ?? null),
    ...over,
  };
}

async function probe(w: World, args: Record<string, unknown>, over = {}) {
  return await withWorld(w, () =>
    model.methods.run.execute(
      RunArgsSchema.parse({ run: true, repoDir: w.repo, ...args }),
      context(w, over),
    ));
}

async function latest(w: World, target: string) {
  return await withWorld(
    w,
    () => model.methods.latest.execute({ target }, context(w)),
  );
}

function itemsOf(w: World, name: string): Array<Record<string, unknown>> {
  const result = w.store.get(`result/${name}`);
  return (result?.items ?? []) as Array<Record<string, unknown>>;
}

function swampRun(w: World): Command {
  return w.calls.find((c) => c.args.includes("/opt/deno"))!;
}

async function done(w: World) {
  await Deno.remove(w.home, { recursive: true });
}

Deno.test("AC1: a probe of baseline-check is recorded and latest answers it", async () => {
  const w = await world();
  try {
    w.log.push(own("net", "https://example.com/x?tok=1"));
    w.log.push(own("read", "sample/input", "readTextFile"));
    await probe(w, { target: "baseline-check", inputFiles: "sample/input" });
    await latest(w, "baseline-check");
    const [item] = itemsOf(w, "latest-baseline-check");
    const text = item.text as string;
    assertStringIncludes(
      text,
      "Probe of workflow baseline-check in $HOME/dev/Baseline-checks",
    );
    assertStringIncludes(text, "finished 2026-12-21 11:02:33 UTC");
    assertStringIncludes(text, "It succeeded with no network (exit code 0).");
    assertStringIncludes(text, "Network (1):\n  https://example.com/x");
    assertStringIncludes(text, "Files (1):\n  sample/input (read)");
    assertStringIncludes(text, "Environment (1):\n  BASELINE_LEVEL");
    assertStringIncludes(text, NOT_CAPTURED);
    assertStringIncludes(text, "Input files: none changed (1 checked).");
    assertEquals(item.swampVersion, VERSION);
  } finally {
    await done(w);
  }
});

Deno.test("AC2: a behavior method's probe is answered the same way", async () => {
  const w = await world();
  try {
    await probe(w, { target: "sshole-local", method: "scan" });
    const run = swampRun(w);
    assertEquals(
      run.args.slice(
        run.args.indexOf("behavior"),
        run.args.indexOf("behavior") + 4,
      ),
      ["behavior", "run", "sshole-local", "scan"],
    );
    await latest(w, "sshole-local");
    const [item] = itemsOf(w, "latest-sshole-local");
    assertStringIncludes(
      item.text as string,
      "Probe of method scan of behavior sshole-local",
    );
  } finally {
    await done(w);
  }
});

Deno.test("the newest probe of a target wins, from any repo or method", async () => {
  const w = await world();
  try {
    await probe(w, { target: "sshole-local", method: "scan" });
    w.behaviors["sshole-local"].push("check");
    await probe(w, {
      target: "sshole-local",
      method: "check",
      repoDir: w.probeRepo,
    });
    await latest(w, "sshole-local");
    const [item] = itemsOf(w, "latest-sshole-local");
    assertEquals(item.method, "check");
    assertEquals(item.repoDir, "$HOME/dev/desk");
  } finally {
    await done(w);
  }
});

Deno.test("AC3: no record gives no items", async () => {
  const w = await world();
  try {
    await latest(w, "baseline-check");
    assertEquals(itemsOf(w, "latest-baseline-check"), []);
    await withWorld(w, () =>
      model.methods.run.execute(
        RunArgsSchema.parse({ target: "baseline-check" }),
        context(w),
      ));
    assertEquals(itemsOf(w, "result"), []);
  } finally {
    await done(w);
  }
});

Deno.test("run=false and latest start nothing", async () => {
  const w = await world();
  try {
    await probe(w, { target: "baseline-check" });
    w.calls.length = 0;
    await withWorld(w, () =>
      model.methods.run.execute(
        RunArgsSchema.parse({ target: "baseline-check" }),
        context(w),
      ));
    await latest(w, "baseline-check");
    assertEquals(w.calls, []);
    assertEquals(itemsOf(w, "result").length, 1);
    assertEquals(Object.keys(model.methods.latest.arguments.shape), ["target"]);
  } finally {
    await done(w);
  }
});

Deno.test("latest refuses a name the recipe could not have captured", async () => {
  const w = await world();
  try {
    for (const bad of ["../x", "a/b", "@puddleworks/x", "", "x".repeat(65)]) {
      await assertRejects(() => latest(w, bad), Error, "target");
    }
    assertEquals(w.writes, []);
  } finally {
    await done(w);
  }
});

Deno.test("AC5: changed and removed input files are named, untouched ones not", async () => {
  const w = await world();
  try {
    w.during = async () => {
      await Deno.writeTextFile(join(w.repo, "sample", "input"), "changed");
      await Deno.remove(join(w.repo, "sample", "gone"));
    };
    await probe(w, {
      target: "baseline-check",
      inputFiles: "sample/input, sample/keep,sample/gone",
    });
    const record = w.writes.find((x) => x.spec === "probe")!.data;
    const files = record.inputFiles as Array<Record<string, unknown>>;
    assertEquals(files.map((f) => [f.path, f.changed]), [
      ["sample/input", true],
      ["sample/keep", false],
      ["sample/gone", true],
    ]);
    assertEquals(files[2].after, null);
    const [item] = itemsOf(w, "result");
    assertStringIncludes(
      item.text as string,
      "Input files changed: sample/input, sample/gone (removed).",
    );
  } finally {
    await done(w);
  }
});

Deno.test("AC6: no env value reaches the record, the result or the text", async () => {
  const w = await world();
  try {
    w.log.push(own("net", `https://h.example/${CANARY}/a`));
    w.log.push(own("net", `https://h.example/${encodeURIComponent(w.home)}/b`));
    w.log.push(own("read", join(w.home, `${CANARY}.txt`), "readTextFile"));
    await probe(w, {
      target: "baseline-check",
      targetInputs: JSON.stringify({ token: CANARY, level: "high" }),
    });
    await latest(w, "baseline-check");
    const everything = JSON.stringify(w.writes);
    assertEquals(everything.includes(CANARY), false);
    assertEquals(everything.includes(w.home), false);
    assertEquals(everything.includes(encodeURIComponent(w.home)), false);
    assertStringIncludes(everything, "$HOME/$CANARY.txt");
    const result = w.writes.find((x) => x.spec === "result")!.data;
    const args = result.args as Record<string, unknown>;
    assertEquals(args.targetInputs, "token, level");
    assertEquals(args.repoDir, "$HOME/dev/Baseline-checks");
    // The inputs still reach the target, through a file only it reads.
    assertEquals(JSON.parse(w.inputFileText[0]), {
      token: CANARY,
      level: "high",
    });
  } finally {
    await done(w);
  }
});

Deno.test("AC7: another repo is probed there, and recorded where the probe runs", async () => {
  const w = await world();
  try {
    await probe(w, { target: "baseline-check" });
    for (
      const c of w.calls.filter((c) =>
        c.cmd === "swamp" && c.args[0] !== "--version" && c.args[0] !== "doctor"
      )
    ) {
      assertEquals(c.args[c.args.indexOf("--repo-dir") + 1], w.repo);
    }
    const run = swampRun(w);
    assertEquals(run.cwd, w.repo);
    assertEquals(run.args[run.args.indexOf("--repo-dir") + 1], w.repo);
    const record = w.writes.find((x) => x.spec === "probe")!;
    assertEquals(record.name, await recordName("baseline-check"));
  } finally {
    await done(w);
  }
});

Deno.test("AC7: an empty repoDir probes the repo the probe runs in", async () => {
  const w = await world();
  try {
    w.workflows.push("local-one");
    await probe(w, { target: "local-one", repoDir: "" });
    assertEquals(swampRun(w).cwd, w.probeRepo);
  } finally {
    await done(w);
  }
});

Deno.test("AC8: the record and the text say programs aren't captured, also when empty", async () => {
  const w = await world();
  try {
    w.log = [SWAMP_LINE];
    await probe(w, { target: "baseline-check" });
    const record = w.writes.find((x) => x.spec === "probe")!.data;
    assertEquals(record.notCaptured, NOT_CAPTURED);
    const [item] = itemsOf(w, "result");
    assertStringIncludes(item.text as string, NOT_CAPTURED);
    assertStringIncludes(item.text as string, "Network: none.");
  } finally {
    await done(w);
  }
});

Deno.test("the swamp run gets the source, the preload, the log and no output", async () => {
  const w = await world();
  try {
    await probe(w, {
      target: "baseline-check",
      targetInputs: JSON.stringify({ level: "high" }),
    });
    const run = swampRun(w);
    assertEquals(run.cmd, "sandbox-exec");
    assertEquals(run.capture, undefined);
    assertEquals(run.limitMs, 10 * 60 * 1000);
    const env = run.env!;
    const dir = join(w.cache, "deno-permission-probe", VERSION);
    assertEquals(env.DENO_DIR, join(dir, "deno-dir"));
    assertEquals(env.DENO_TRACE_PERMISSIONS, "1");
    assertEquals(env.SWAMP_NO_TELEMETRY, "1");
    assertEquals(env.SWAMP_NO_UPDATE_CHECK, "1");
    assertEquals(env.SWAMP_NO_INBOX_NOTICE, "1");
    assertEquals(env.CANARY, CANARY);
    for (
      const flag of [
        "--no-prompt",
        "--cached-only",
        "--preload",
        "--json",
        "--input-file",
      ]
    ) {
      assert(run.args.includes(flag), flag);
    }
    assertEquals(
      run.args[run.args.indexOf("--config") + 1],
      join(dir, "src", "deno.json"),
    );
    assert(run.args.includes(join(dir, "src", "main.ts")));
    // The temporary folder with the log, preload and input file is gone.
    assertEquals(w.seenTemp.length, 1);
    await assertRejects(() => Deno.stat(w.seenTemp[0]), Deno.errors.NotFound);
  } finally {
    await done(w);
  }
});

Deno.test("a failed run and a timed-out run are recorded, and leave no log", async () => {
  for (
    const [exit, outcome, line] of [
      [{ code: 2 }, "failed", "It failed with no network (exit code 2)."],
      [
        { code: null, timedOut: true },
        "timed-out",
        "It was stopped at the 10 minute limit",
      ],
    ] as const
  ) {
    const w = await world();
    try {
      w.exit = exit;
      await probe(w, { target: "baseline-check" });
      const record = w.writes.find((x) => x.spec === "probe")!.data;
      assertEquals(record.outcome, outcome);
      assertStringIncludes(itemsOf(w, "result")[0].text as string, line);
      await assertRejects(() => Deno.stat(w.seenTemp[0]), Deno.errors.NotFound);
    } finally {
      await done(w);
    }
  }
});

Deno.test("a log with nothing but imports means swamp never started: nothing recorded", async () => {
  const w = await world();
  try {
    w.log = [
      JSON.stringify({
        permission: "import",
        value: "https://jsr.io/x",
        stack: [],
      }),
    ];
    w.exit = { code: 1 };
    await assertRejects(
      () => probe(w, { target: "baseline-check" }),
      Error,
      "swamp's source didn't start",
    );
    assertEquals(w.writes, []);
    await assertRejects(() => Deno.stat(w.seenTemp[0]), Deno.errors.NotFound);
  } finally {
    await done(w);
  }
});

Deno.test("a run swamp cancels is not recorded", async () => {
  const w = await world();
  try {
    const controller = new AbortController();
    w.during = () => {
      controller.abort();
      return Promise.resolve();
    };
    w.exit = { code: null };
    await assertRejects(
      () =>
        probe(w, { target: "baseline-check" }, { signal: controller.signal }),
      Error,
      "cancelled",
    );
    assertEquals(w.writes, []);
    assertEquals(swampRun(w).signal, controller.signal);
  } finally {
    await done(w);
  }
});

for (
  const [name, args, message, setup] of [
    ["a target name with spaces", { target: "a b" }, "target"],
    ["a method name with a slash", { target: "x", method: "a/b" }, "method"],
    ["a repoDir with no .swamp.yaml", {
      target: "baseline-check",
      repoDir: "/",
    }, ".swamp.yaml"],
    ["targetInputs that aren't a JSON object", {
      target: "baseline-check",
      targetInputs: "[1]",
    }, "JSON object"],
    ["targetInputs that aren't JSON", {
      target: "baseline-check",
      targetInputs: "{x",
    }, "JSON object"],
    ["an absolute input file", {
      target: "baseline-check",
      inputFiles: "/etc/hosts",
    }, "relative"],
    ["an input file outside the repo", {
      target: "baseline-check",
      inputFiles: "../x",
    }, ".."],
    ["a missing input file", {
      target: "baseline-check",
      inputFiles: "sample/none",
    }, "sample/none"],
    [
      "a sandbox that refuses",
      { target: "baseline-check" },
      "refused",
      (w: World) => {
        w.sandboxCode = 1;
      },
    ],
    [
      "a missing workflow",
      { target: "nope" },
      "Workflow nope isn't in that repo or doesn't validate: Workflow not found: nope",
    ],
    ["a missing behavior", { target: "nope", method: "scan" }, "nope"],
    ["a missing method", { target: "sshole-local", method: "nope" }, "nope"],
  ] as const
) {
  Deno.test(`${name} fails before swamp runs, and records nothing`, async () => {
    const w = await world();
    try {
      (setup as ((w: World) => void) | undefined)?.(w);
      await assertRejects(() => probe(w, args), Error, message);
      assertEquals(w.writes, []);
      assertEquals(w.calls.some((c) => c.args.includes("/opt/deno")), false);
    } finally {
      await done(w);
    }
  });
}

// AC7: the folder of another repo must be a swamp repo, given absolute.
Deno.test("a relative repoDir fails before swamp runs, and records nothing", async () => {
  const w = await world();
  try {
    await assertRejects(
      () => probe(w, { target: "baseline-check", repoDir: "dev/x" }),
      Error,
      "absolute",
    );
    assertEquals(w.writes, []);
    assertEquals(w.calls, []);
  } finally {
    await done(w);
  }
});

// Review finding L4: a workflow that fails validation is not called missing.
Deno.test("a workflow that doesn't validate is not called missing, and swamp's words are given", async () => {
  const w = await world();
  try {
    await assertRejects(
      () => probe(w, { target: "broken" }),
      Error,
      "Workflow broken isn't in that repo or doesn't validate: Valid job dependency references: Invalid job references: main -> ghost",
    );
    assertEquals(w.writes, []);
  } finally {
    await done(w);
  }
});

Deno.test("an OS with no sandbox fails with a message", async () => {
  const w = await world();
  try {
    await withWorld(w, async () => {
      behaviour.deps.os = () => "windows";
      await assertRejects(
        () =>
          model.methods.run.execute(
            RunArgsSchema.parse({
              target: "baseline-check",
              run: true,
              repoDir: w.repo,
            }),
            context(w),
          ),
        Error,
        "sandbox-exec (macOS) or unshare (Linux)",
      );
    });
    assertEquals(w.writes, []);
  } finally {
    await done(w);
  }
});

Deno.test("the stored result passes its schema, with the arguments' names only", async () => {
  const w = await world();
  try {
    await probe(w, { target: "baseline-check", targetInputs: '{"a":1}' });
    const result = w.writes.find((x) => x.spec === "result")!.data;
    assertEquals(ResultSchema.safeParse(result).success, true);
    const latestResult =
      (await latest(w, "baseline-check"),
        w.store.get("result/latest-baseline-check"));
    assertEquals(ResultSchema.safeParse(latestResult).success, true);
  } finally {
    await done(w);
  }
});

Deno.test("targetInputs is marked sensitive; the stored copy is not", () => {
  const meta = RunArgsSchema.shape.targetInputs.meta() as {
    sensitive?: boolean;
  };
  assertEquals(meta?.sensitive, true);
  const stored = ResultSchema.shape.args.shape.targetInputs.meta() as
    | { sensitive?: boolean }
    | undefined;
  assertEquals(stored?.sensitive, undefined);
});
