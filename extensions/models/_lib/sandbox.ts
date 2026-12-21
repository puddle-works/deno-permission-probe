/**
 * Starting programs: one runner every command goes through, and the sandbox
 * that blocks the network for the target and every program it starts.
 *
 * @module
 */

/** One program to start. */
export interface Command {
  cmd: string;
  args: string[];
  cwd?: string;
  /** The whole environment; the caller's when left out. */
  env?: Record<string, string>;
  /** Keep stdout and stderr; otherwise they go nowhere. */
  capture?: boolean;
  /** Stop it, and every program it started, after this long. */
  limitMs?: number;
  /** Stop it, and every program it started, when this aborts. */
  signal?: AbortSignal;
}

/** How a program ended. */
export interface Ran {
  /** null when it was stopped by a signal. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** True when it was stopped at its limit. */
  timedOut: boolean;
}

/** Starts one program and waits for it. */
export type Runner = (command: Command) => Promise<Ran>;

const decoder = new TextDecoder();

/**
 * The real runner. A program with a limit or a signal starts in its own
 * process group, so stopping it stops every program it started too.
 */
export const realRunner: Runner = async (c) => {
  const group = c.limitMs !== undefined || c.signal !== undefined;
  const child = new Deno.Command(c.cmd, {
    args: c.args,
    cwd: c.cwd,
    env: c.env,
    clearEnv: c.env !== undefined,
    stdin: "null",
    stdout: c.capture ? "piped" : "null",
    stderr: c.capture ? "piped" : "null",
    detached: group,
  }).spawn();
  let timedOut = false;
  const stop = () => {
    try {
      if (group) Deno.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  const timer = c.limitMs !== undefined
    ? setTimeout(() => {
      timedOut = true;
      stop();
    }, c.limitMs)
    : undefined;
  c.signal?.addEventListener("abort", stop, { once: true });
  try {
    if (c.capture) {
      const out = await child.output();
      return {
        code: out.signal ? null : out.code,
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr),
        timedOut,
      };
    }
    const status = await child.status;
    return {
      code: status.signal ? null : status.code,
      stdout: "",
      stderr: "",
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    c.signal?.removeEventListener("abort", stop);
    // Programs the target left running in its group go too.
    if (group) stop();
  }
};

/** The sandbox-exec profile: everything allowed but the network. */
export const MACOS_PROFILE = "(version 1)(allow default)(deny network*)";

/** argv run inside the sandbox for this OS, or an error for one with none. */
export function sandboxed(os: string, argv: string[]): string[] {
  switch (os) {
    case "darwin":
      return ["sandbox-exec", "-p", MACOS_PROFILE, ...argv];
    case "linux":
      return ["unshare", "-rn", ...argv];
    default:
      throw new Error(
        `No sandbox on ${os}: the probe needs sandbox-exec (macOS) or unshare (Linux) to block the network.`,
      );
  }
}

/** Fails with a message unless the sandbox starts a program here. */
export async function checkSandbox(os: string, runner: Runner): Promise<void> {
  const [cmd, ...args] = sandboxed(os, ["true"]);
  let ran: Ran;
  try {
    ran = await runner({ cmd, args, capture: true });
  } catch (e) {
    throw new Error(
      `${cmd} can't be started here (${
        e instanceof Error ? e.message : e
      }), so the network can't be blocked.`,
    );
  }
  if (ran.code !== 0) {
    const hint = os === "linux"
      ? " On Ubuntu 24.04 unprivileged user namespaces are restricted: sysctl kernel.apparmor_restrict_unprivileged_userns=0 lifts it."
      : "";
    throw new Error(
      `${cmd} refused to start a program (exit ${ran.code}: ${ran.stderr.trim()}), so the network can't be blocked.${hint}`,
    );
  }
}

/**
 * The preload swamp's source runs with: a deeper stack, so most entries reach
 * the frame that says whose code it was, and the log variables taken out of
 * the environment, so a Deno program the target starts doesn't write over the
 * log. Its own entries come from the temporary folder and count as swamp's.
 */
export const PRELOAD = [
  "(Error as unknown as { stackTraceLimit: number }).stackTraceLimit = 100;",
  'for (const k of ["DENO_AUDIT_PERMISSIONS", "DENO_TRACE_PERMISSIONS"]) Deno.env.delete(k);',
  "",
].join("\n");
