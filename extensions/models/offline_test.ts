/**
 * AC4 with the real sandbox and a real Deno: a stand-in for swamp's source
 * runs a stand-in extension from the target repo's .swamp/bundles folder.
 * The extension fetches a local test server and starts curl to it. The
 * server must see no request, the fetch must be in the record, and curl's
 * own request must not.
 *
 * Only the installed swamp's three questions (version, Deno, target) are
 * answered by a fake. Skipped with a message where the sandbox can't start,
 * unless PROBE_SANDBOX_REQUIRED=1 (CI sets it).
 *
 * Run with: make test
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { join } from "node:path";
import { behaviour, model, RunArgsSchema } from "./deno_permission_probe.ts";
import { NOT_CAPTURED } from "./_lib/report.ts";
import { checkSandbox, realRunner } from "./_lib/sandbox.ts";

/** Whether the sandbox works here; logs why not, or fails where it must. */
async function sandboxWorks(): Promise<boolean> {
  try {
    await checkSandbox(Deno.build.os, realRunner);
    return true;
  } catch (e) {
    if (Deno.env.get("PROBE_SANDBOX_REQUIRED") === "1") throw e;
    console.warn(`Skipped: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

const VERSION = "20261221.022613.0-sha.6281efde";

const MAIN = `
// Stand-in for swamp's main.ts: "workflow run NAME --repo-dir DIR --json".
const repo = Deno.args[Deno.args.indexOf("--repo-dir") + 1];
Deno.readTextFileSync(repo + "/.swamp.yaml");
const ext = await import("file://" + repo + "/.swamp/bundles/ab12cd34/ext.js");
Deno.exit(await ext.execute());
`;

const EXT = `
export async function execute() {
  const port = Deno.readTextFileSync("port.txt").trim();
  Deno.env.get("PROBE_TEST_SETTING");
  let fetched = "no";
  try { await fetch("http://u:p@127.0.0.1:" + port + "/from-fetch?tok=1"); fetched = "yes"; } catch { /* blocked */ }
  await new Deno.Command("curl", { args: ["-sS", "-m", "3", "http://127.0.0.1:" + port + "/from-curl"], stdout: "null", stderr: "null" }).output();
  Deno.writeTextFileSync("out.txt", fetched);
  return fetched === "yes" ? 0 : 3;
}
`;

Deno.test("AC4: the target and programs it starts get no network; its attempt is recorded", async () => {
  if (!await sandboxWorks()) return;
  const home = await Deno.makeTempDir({ prefix: "probe-ac4-" });
  const seen: string[] = [];
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    (req) => {
      seen.push(new URL(req.url).pathname);
      return new Response("reached");
    },
  );
  const saved = { ...behaviour.deps };
  try {
    const repo = join(home, "repo");
    await Deno.mkdir(join(repo, ".swamp/bundles/ab12cd34"), {
      recursive: true,
    });
    await Deno.writeTextFile(join(repo, ".swamp.yaml"), "");
    await Deno.writeTextFile(join(repo, "port.txt"), String(server.addr.port));
    await Deno.writeTextFile(join(repo, ".swamp/bundles/ab12cd34/ext.js"), EXT);
    const dir = join(home, ".cache", "deno-permission-probe", VERSION);
    await Deno.mkdir(join(dir, "src"), { recursive: true });
    await Deno.writeTextFile(join(dir, "src/deno.json"), "{}");
    await Deno.writeTextFile(join(dir, "src/main.ts"), MAIN);
    await Deno.writeTextFile(join(dir, "ready"), "");
    Object.assign(behaviour.deps, {
      cacheRoot: () => join(home, ".cache"),
      env: () => ({ ...Deno.env.toObject(), PROBE_TEST_SETTING: "on" }),
      fetch: () => Promise.reject(new Error("no fetch in this test")),
      runner: (c: Parameters<typeof realRunner>[0]) => {
        if (c.cmd !== "swamp") return realRunner(c);
        const answer = c.args[0] === "--version"
          ? `swamp ${VERSION}`
          : c.args[0] === "doctor"
          ? JSON.stringify({ denoPath: Deno.execPath() })
          : "{}";
        return Promise.resolve({
          code: 0,
          stdout: answer,
          stderr: "",
          timedOut: false,
        });
      },
    });
    const writes: Array<{ spec: string; data: Record<string, unknown> }> = [];
    await model.methods.run.execute(
      RunArgsSchema.parse({ target: "stand-in", run: true, repoDir: repo }),
      {
        globalArgs: {},
        repoDir: repo,
        writeResource: (spec, name, data) => {
          writes.push({ spec, data });
          return Promise.resolve({ name });
        },
      },
    );
    assertEquals(seen, [], "the local server was reached");
    const record = writes.find((w) => w.spec === "probe")!.data;
    assertEquals(record.outcome, "failed");
    assertEquals(record.exitCode, 3);
    const network =
      (record.network as Array<{ value: string; unclear: boolean }>)
        .map((n) => n.value);
    assertEquals(network, [`http://127.0.0.1:${server.addr.port}/from-fetch`]);
    const files = (record.files as Array<{ path: string; modes: string[] }>)
      .map((f) => `${f.path} ${f.modes.join(",")}`);
    assert(files.includes("port.txt read"), files.join("; "));
    assert(files.includes("out.txt write"), files.join("; "));
    assertEquals(
      files.some((f) => f.startsWith(".swamp")),
      false,
      files.join("; "),
    );
    assertEquals(
      (record.environment as Array<{ value: string }>).map((e) => e.value),
      ["PROBE_TEST_SETTING"],
    );
    const result = writes.find((w) => w.spec === "result")!.data;
    const [item] = result.items as Array<{ text: string }>;
    assertStringIncludes(item.text, NOT_CAPTURED);
    assertEquals(item.text.includes("from-curl"), false);
  } finally {
    Object.assign(behaviour.deps, saved);
    await server.shutdown();
    await Deno.remove(home, { recursive: true });
  }
});
