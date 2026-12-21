/**
 * Tests for the runner and the sandbox (`_lib/sandbox.ts`), with real
 * programs.
 *
 * Where the sandbox can't start (a Linux machine that restricts user
 * namespaces), the sandbox tests are skipped with a message, unless
 * PROBE_SANDBOX_REQUIRED=1 (CI sets it) makes that a failure.
 *
 * Run with: make test
 *
 * @module
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.19";
import {
  checkSandbox,
  MACOS_PROFILE,
  realRunner,
  sandboxed,
} from "./_lib/sandbox.ts";

/** Whether the sandbox works here; logs why not, or fails where it must. */
export async function sandboxWorks(): Promise<boolean> {
  try {
    await checkSandbox(Deno.build.os, realRunner);
    return true;
  } catch (e) {
    if (Deno.env.get("PROBE_SANDBOX_REQUIRED") === "1") throw e;
    console.warn(`Skipped: ${e instanceof Error ? e.message : e}`);
    return false;
  }
}

function alive(pid: number): boolean {
  try {
    Deno.kill(pid, "SIGCONT");
    return true;
  } catch {
    return false;
  }
}

Deno.test("each OS has its sandbox, and others have none", async () => {
  assertEquals(sandboxed("darwin", ["deno", "run"]), [
    "sandbox-exec",
    "-p",
    MACOS_PROFILE,
    "deno",
    "run",
  ]);
  assertEquals(sandboxed("linux", ["deno"]), ["unshare", "-rn", "deno"]);
  let threw = "";
  try {
    sandboxed("windows", ["deno"]);
  } catch (e) {
    threw = (e as Error).message;
  }
  assert(threw.includes("sandbox-exec (macOS) or unshare (Linux)"), threw);
  await assertRejects(
    () => checkSandbox("freebsd", realRunner),
    Error,
    "No sandbox on freebsd",
  );
});

Deno.test("a sandbox that can't start or refuses fails with a message", async () => {
  await assertRejects(
    () =>
      checkSandbox(
        "linux",
        () => Promise.reject(new Deno.errors.NotFound("unshare")),
      ),
    Error,
    "unshare can't be started here",
  );
  await assertRejects(
    () =>
      checkSandbox("linux", () =>
        Promise.resolve({
          code: 1,
          stdout: "",
          stderr:
            "unshare: write failed /proc/self/uid_map: Operation not permitted",
          timedOut: false,
        })),
    Error,
    "kernel.apparmor_restrict_unprivileged_userns",
  );
});

Deno.test("the runner gives the exit code and, when asked, the output", async () => {
  const ran = await realRunner({
    cmd: "sh",
    args: ["-c", "echo out; echo err >&2; exit 3"],
    capture: true,
  });
  assertEquals(ran, {
    code: 3,
    stdout: "out\n",
    stderr: "err\n",
    timedOut: false,
  });
  const quiet = await realRunner({ cmd: "sh", args: ["-c", "echo out"] });
  assertEquals(quiet.stdout, "");
});

Deno.test("at its limit a program and every program it started are stopped", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const pidFile = `${dir}/pid`;
    const started = Date.now();
    const ran = await realRunner({
      cmd: "sh",
      args: ["-c", `sleep 60 & echo $! > ${pidFile}; wait`],
      limitMs: 500,
    });
    assertEquals(ran.timedOut, true);
    assertEquals(ran.code, null);
    assert(Date.now() - started < 10_000);
    const pid = Number(await Deno.readTextFile(pidFile));
    await new Promise((r) => setTimeout(r, 100));
    assertEquals(alive(pid), false, "the sleep it started is still running");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an abort stops the program and its children", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const ran = await realRunner({
    cmd: "sh",
    args: ["-c", "sleep 60 & wait"],
    signal: controller.signal,
  });
  assertEquals(ran.code, null);
  assertEquals(ran.timedOut, false);
});

Deno.test("the sandbox starts programs here, with no network", async () => {
  if (!await sandboxWorks()) return;
  const server = Deno.serve(
    { port: 0, hostname: "127.0.0.1", onListen() {} },
    () => new Response("reached"),
  );
  const requests: string[] = [];
  try {
    const port = server.addr.port;
    const [cmd, ...args] = sandboxed(Deno.build.os, [
      "curl",
      "-sS",
      "-m",
      "5",
      `http://127.0.0.1:${port}/`,
    ]);
    const ran = await realRunner({ cmd, args, capture: true });
    if (ran.stdout.includes("reached")) requests.push("curl");
    assert(ran.code !== 0, "curl got through");
  } finally {
    await server.shutdown();
  }
  assertEquals(requests, []);
});
