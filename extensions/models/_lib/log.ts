/**
 * Reads Deno's permission log (DENO_AUDIT_PERMISSIONS, with
 * DENO_TRACE_PERMISSIONS=1 so each entry has its stack) and keeps what the
 * target's own extension code attempted. Pure: no file, process or network.
 *
 * @module
 */
import { isAbsolute, join, normalize, relative } from "node:path";

/** How a file was used, as far as the trace shows. */
export type Mode = "read" | "write" | "opened";

/** Whose code made an entry. */
export type Origin = "target" | "swamp" | "unclear";

/** One network address or env name the target attempted. */
export interface Seen {
  value: string;
  /** True when no frame said whose code it was: maybe swamp's own. */
  unclear: boolean;
}

/** One file the target used. */
export interface FileSeen {
  path: string;
  modes: Mode[];
  unclear: boolean;
}

/** What the target's own code attempted, from one log. */
export interface Access {
  network: Seen[];
  files: FileSeen[];
  environment: Seen[];
  /** Lines that weren't JSON, such as one cut off when the run was stopped. */
  unreadableLines: number;
  /** Entries other than imports, whoever made them; 0 means swamp never started. */
  entries: number;
}

/** Replaces env values in a string with their names. */
export type Scrubber = (text: string) => string;

/** Name given to Deno.env.toObject(), which Deno logs with a null value. */
export const EVERY_VARIABLE = "every variable (listed)";
/** Shown for a network address that can't be parsed, so nothing in it leaks. */
export const UNREADABLE_ADDRESS = "(address not readable)";

// Extension code runs from bundles swamp writes under the repo's .swamp
// folder: bundles/, report-bundles/, vault-bundles/ and the like, or a pulled
// extension's own folder.
const EXTENSION_CODE =
  /\/\.swamp\/(?:[a-z-]*bundles|(?:config\/)?pulled-extensions)\//;
const LOCATION = /(?:file:\/\/\/|https?:\/\/)[^\s)]+/;

/** The first frame that names a file or URL decides whose code an entry is. */
export function origin(stack: string[]): Origin {
  for (const frame of stack) {
    const at = frame.match(LOCATION);
    if (!at) continue;
    return EXTENSION_CODE.test(at[0]) ? "target" : "swamp";
  }
  return "unclear";
}

const WRITES = new Set([
  "writeFile",
  "writeFileSync",
  "writeTextFile",
  "writeTextFileSync",
  "op_fs_write_file_async",
  "op_fs_write_file_sync",
  "_writeFileGetRidSync",
  "appendFile",
  "appendFileSync",
  "mkdir",
  "mkdirSync",
  "mkdtemp",
  "mkdtempSync",
  "makeTempDir",
  "makeTempDirSync",
  "makeTempFile",
  "makeTempFileSync",
  "rename",
  "renameSync",
  "remove",
  "removeSync",
  "rm",
  "rmSync",
  "rmdir",
  "rmdirSync",
  "unlink",
  "unlinkSync",
  "truncate",
  "truncateSync",
  "chmod",
  "chmodSync",
  "chown",
  "chownSync",
  "utime",
  "utimeSync",
  "symlink",
  "symlinkSync",
  "link",
  "linkSync",
  "create",
  "createSync",
]);

const READS = new Set([
  "readFile",
  "readFileSync",
  "readTextFile",
  "readTextFileSync",
  "op_fs_read_file_async",
  "op_fs_read_file_sync",
  "op_fs_read_file_text_async",
  "op_fs_read_file_text_sync",
  "stat",
  "statSync",
  "lstat",
  "lstatSync",
  "readDir",
  "readDirSync",
  "readdir",
  "readdirSync",
  "opendir",
  "opendirSync",
  "realPath",
  "realPathSync",
  "realpath",
  "realpathSync",
  "readLink",
  "readLinkSync",
  "readlink",
  "readlinkSync",
  "exists",
  "existsSync",
  "access",
  "accessSync",
]);

// Deno's own ops, for the calls that log no named function above them.
const OP_READ =
  /^op_fs_(?:read_file|read_dir|stat|lstat|realpath|read_link|exists)(?:_|$)/;
const OP_WRITE =
  /^op_fs_(?:write_file|mkdir|remove|rename|chmod|chown|truncate|utime|symlink|link|make_temp)(?:_|$)/;

/** The function a frame names: its `[as x]` alias if it has one, without `Object.` or `async `. */
function frameName(frame: string): string {
  const head = frame.split(" (")[0];
  const alias = head.match(/ \[as ([^\]]+)\]$/);
  if (alias) return alias[1];
  const name = head.replace(/^async /, "").replace(/^new /, "");
  return name.slice(name.lastIndexOf(".") + 1);
}

/**
 * Whether a file entry was a read or a write. Deno logs both for nearly every
 * operation, so the operation is taken from the frames inside Deno itself
 * (`ext:` frames), the first one that names a known call. An open, a copy and
 * anything else unknown is `opened`.
 */
export function fileMode(stack: string[]): Mode {
  for (const frame of stack) {
    if (LOCATION.test(frame)) break;
    const name = frameName(frame);
    if (WRITES.has(name) || OP_WRITE.test(name)) return "write";
    if (READS.has(name) || OP_READ.test(name)) return "read";
  }
  return "opened";
}

/**
 * A network address without sign-in details, query string or fragment.
 * Deno logs fetch with the whole URL and node's sockets as host:port.
 */
export function cleanAddress(value: string): string {
  if (value.includes("://")) {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host}${url.pathname}`;
    } catch {
      return UNREADABLE_ADDRESS;
    }
  }
  return value.replace(/^[^@/]*@/, "");
}

const SKIPPED_NAMES = new Set(["PWD", "OLDPWD"]);
const MIN_LENGTH = 4;

/**
 * A scrubber for these env values: each of 4 characters or more, as it is
 * and URL-encoded, becomes `$NAME`. HOME goes first, then the longest
 * values, in one pass so a name put in is never replaced again. PWD and
 * OLDPWD are skipped: they are folders HOME covers.
 */
export function makeScrubber(env: Record<string, string>): Scrubber {
  const byValue = new Map<string, string>();
  const names = Object.keys(env).filter((n) =>
    !SKIPPED_NAMES.has(n) && (env[n] ?? "").length >= MIN_LENGTH
  ).sort((a, b) =>
    a === "HOME" ? -1 : b === "HOME" ? 1 : env[b].length - env[a].length
  );
  for (const name of names) {
    for (const form of [env[name], encodeURIComponent(env[name])]) {
      if (!byValue.has(form)) byValue.set(form, name);
    }
  }
  if (byValue.size === 0) return (text) => text;
  const pattern = new RegExp(
    [...byValue.keys()].map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|"),
    "g",
  );
  return (text) => text.replace(pattern, (v) => `$${byValue.get(v)}`);
}

/** How the log reader shows paths and values. */
export interface ReadOptions {
  /** The target's repo: relative paths are resolved there and shown relative to it. */
  repoDir: string;
  scrub: Scrubber;
}

interface Entry {
  permission?: unknown;
  value?: unknown;
  stack?: unknown;
}

function showPath(value: string, options: ReadOptions): string {
  const full = normalize(
    isAbsolute(value) ? value : join(options.repoDir, value),
  );
  const inside = relative(options.repoDir, full);
  if (inside === "") return ".";
  if (!inside.startsWith("..") && !isAbsolute(inside)) {
    return options.scrub(inside);
  }
  return options.scrub(full);
}

class Collector {
  readonly order: string[] = [];
  readonly items = new Map<string, { unclear: boolean; modes: Set<Mode> }>();
  add(key: string, unclear: boolean, mode?: Mode): void {
    let item = this.items.get(key);
    if (!item) {
      item = { unclear, modes: new Set() };
      this.items.set(key, item);
      this.order.push(key);
    }
    item.unclear &&= unclear;
    if (mode) item.modes.add(mode);
  }
}

const MODE_ORDER: Mode[] = ["read", "write", "opened"];

/** Reads one permission log. */
export function readLog(text: string, options: ReadOptions): Access {
  const network = new Collector();
  const files = new Collector();
  const environment = new Collector();
  let unreadableLines = 0;
  let entries = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let entry: Entry;
    try {
      entry = JSON.parse(line);
    } catch {
      unreadableLines++;
      continue;
    }
    if (typeof entry !== "object" || entry === null) {
      unreadableLines++;
      continue;
    }
    const permission = entry.permission;
    if (permission === "import") continue;
    entries++;
    const stack = Array.isArray(entry.stack)
      ? entry.stack.filter((f): f is string => typeof f === "string")
      : [];
    const from = origin(stack);
    if (from === "swamp") continue;
    const unclear = from === "unclear";
    const value = typeof entry.value === "string" ? entry.value : null;
    switch (permission) {
      case "net":
        if (value !== null) {
          network.add(options.scrub(cleanAddress(value)), unclear);
        }
        break;
      case "env":
        environment.add(value ?? EVERY_VARIABLE, unclear);
        break;
      case "read":
      case "write":
        if (value !== null) {
          files.add(showPath(value, options), unclear, fileMode(stack));
        }
        break;
      default:
        // sys, ffi and run are outside what the probe records: programs it
        // starts aren't captured, and the record says so.
        break;
    }
  }
  return {
    network: network.order.map((value) => ({
      value,
      unclear: network.items.get(value)!.unclear,
    })),
    files: files.order.map((path) => {
      const item = files.items.get(path)!;
      return {
        path,
        modes: MODE_ORDER.filter((m) => item.modes.has(m)),
        unclear: item.unclear,
      };
    }),
    environment: environment.order.map((value) => ({
      value,
      unclear: environment.items.get(value)!.unclear,
    })),
    unreadableLines,
    entries,
  };
}
