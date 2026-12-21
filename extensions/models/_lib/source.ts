/**
 * swamp's own source at the installed version, kept in the probe's own cache
 * folder with the dependencies it needs offline. The installed swamp is a
 * compiled program, which ignores DENO_AUDIT_PERMISSIONS, so the probe runs
 * the target from this source under swamp's own Deno instead.
 *
 * `swamp source fetch` keeps a source tree too, under ~/.swamp/source, but
 * the probe touches no cache but its own, so it fetches its own copy.
 *
 * @module
 */
import { join } from "node:path";
import type { Runner } from "./sandbox.ts";

const VERSION = /^(\d{8}\.\d{6}\.\d+)-sha\.([0-9a-f]{7,40})$/;
const LIFETIME_MS = 15 * 60 * 1000;
const READY = "ready";
const USED = "used";

/** The version in `swamp --version` output, or an error if it isn't a release. */
export function parseVersion(output: string): string {
  const word = output.trim().split(/\s+/).pop() ?? "";
  if (!VERSION.test(word)) {
    throw new Error(
      `swamp --version gave "${output.trim()}", not a released version, so its source can't be fetched.`,
    );
  }
  return word;
}

/** The release's source archive on GitHub. */
export function sourceUrl(version: string): string {
  return `https://github.com/swamp-club/swamp/archive/refs/tags/v${version}.tar.gz`;
}

/** Sets VERSION and GIT_SHA in build_info.ts as swamp's compile script does. */
export function stampVersion(text: string, version: string): string {
  const sha = version.match(VERSION)![2];
  return text
    .replace(
      /export const VERSION = "[^"]*";/,
      `export const VERSION = "${version}";`,
    )
    .replace(
      /export const GIT_SHA = "[^"]*";/,
      `export const GIT_SHA = "${sha}";`,
    );
}

/** The commit in a gzipped tar's pax global header (as `git archive` writes it), or null. */
export async function archiveCommit(
  gz: Uint8Array<ArrayBuffer>,
): Promise<string | null> {
  let head: Uint8Array;
  try {
    const stream = new Blob([gz]).stream().pipeThrough(
      new DecompressionStream("gzip"),
    );
    const reader = stream.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    while (size < 1024) {
      const { value, done } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
    }
    await reader.cancel();
    head = new Uint8Array(size);
    let at = 0;
    for (const p of parts) {
      head.set(p, at);
      at += p.length;
    }
  } catch {
    return null;
  }
  if (head.length < 1024 || head[156] !== "g".charCodeAt(0)) return null;
  const body = new TextDecoder().decode(head.subarray(512, 1024));
  return body.match(/^\d+ comment=([0-9a-f]{40})\n/)?.[1] ?? null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** The start of a download folder's name. */
const FETCH_PREFIX = ".fetch-";
/** How long a download folder may sit before prune deletes it: a day. */
const FETCH_LIFETIME_MS = 24 * 60 * 60 * 1000;

async function lastUsed(dir: string): Promise<number> {
  for (const name of [USED, READY]) {
    try {
      return (await Deno.stat(join(dir, name))).mtime?.getTime() ?? 0;
    } catch {
      // try the next
    }
  }
  return (await Deno.stat(dir)).mtime?.getTime() ?? 0;
}

/**
 * Deletes the probe's older source folders: only real folders named as a
 * swamp version, other than `keep`, not used in the last 15 minutes (a probe
 * may still run from it; the next probe deletes it), and download folders
 * (`.fetch-*`) a killed probe left more than a day ago. Anything else is left.
 */
export async function prune(
  base: string,
  keep: string,
  now: Date,
  list: (dir: string) => AsyncIterable<Deno.DirEntry> = Deno.readDir,
): Promise<void> {
  for await (const entry of list(base)) {
    if (!entry.isDirectory || entry.isSymlink) continue;
    try {
      await pruneOne(join(base, entry.name), entry.name, keep, now);
    } catch (e) {
      // Another probe renamed or deleted it meanwhile: nothing to do.
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
}

async function pruneOne(
  dir: string,
  name: string,
  keep: string,
  now: Date,
): Promise<void> {
  if (name.startsWith(FETCH_PREFIX)) {
    // A download a killed probe left: deleted once no probe can still be
    // filling it.
    const made = (await Deno.stat(dir)).mtime?.getTime() ?? 0;
    if (now.getTime() - made >= FETCH_LIFETIME_MS) {
      await Deno.remove(dir, { recursive: true });
    }
    return;
  }
  if (name === keep || !VERSION.test(name)) return;
  if (now.getTime() - await lastUsed(dir) < LIFETIME_MS) return;
  await Deno.remove(dir, { recursive: true });
}

/** What ensureSource needs. */
export interface SourceOptions {
  version: string;
  /** The folder the probe's cache goes in: $XDG_CACHE_HOME or ~/.cache. */
  cacheRoot: string;
  /** The Deno swamp keeps. */
  deno: string;
  runner: Runner;
  fetch: (url: string) => Promise<Response>;
  now: () => Date;
}

/** Where a ready source is. */
export interface Source {
  srcDir: string;
  denoDir: string;
}

/**
 * The source for this version, fetched with network when it isn't there yet:
 * download, check the archive is the version's commit, unpack, stamp the
 * version, cache its dependencies, mark it ready and move it into place.
 * A failure leaves nothing behind. Older versions are deleted after.
 */
export async function ensureSource(options: SourceOptions): Promise<Source> {
  const base = join(options.cacheRoot, "deno-permission-probe");
  const dir = join(base, options.version);
  const source = { srcDir: join(dir, "src"), denoDir: join(dir, "deno-dir") };
  await Deno.mkdir(base, { recursive: true });
  if (!await exists(join(dir, READY))) {
    await fetchInto(base, dir, options);
  }
  await Deno.writeTextFile(join(dir, USED), "");
  await prune(base, options.version, options.now());
  return source;
}

async function fetchInto(
  base: string,
  dir: string,
  options: SourceOptions,
): Promise<void> {
  const tmp = await Deno.makeTempDir({ dir: base, prefix: FETCH_PREFIX });
  try {
    const url = sourceUrl(options.version);
    const response = await options.fetch(url);
    if (!response.ok) {
      throw new Error(
        `Fetching swamp's source for ${options.version} failed: ${response.status} from ${url}.`,
      );
    }
    const gz = new Uint8Array(await response.arrayBuffer());
    const commit = await archiveCommit(gz);
    const sha = options.version.match(VERSION)![2];
    if (!commit?.startsWith(sha)) {
      throw new Error(
        `The source archive for ${options.version} is commit ${
          commit ?? "(none)"
        }, not ${sha}: not used.`,
      );
    }
    const archive = join(tmp, "src.tar.gz");
    await Deno.writeFile(archive, gz);
    const src = join(tmp, "src");
    await Deno.mkdir(src);
    const untar = await options.runner({
      cmd: "tar",
      args: ["-xzf", archive, "-C", src, "--strip-components", "1"],
      capture: true,
    });
    if (untar.code !== 0) {
      throw new Error(
        `Unpacking swamp's source failed: ${untar.stderr.trim()}`,
      );
    }
    await Deno.remove(archive);
    const info = join(src, "src/infrastructure/runtime/build_info.ts");
    await Deno.writeTextFile(
      info,
      stampVersion(await Deno.readTextFile(info), options.version),
    );
    const cache = await options.runner({
      cmd: options.deno,
      args: [
        "cache",
        "-q",
        "--frozen",
        "--config",
        join(src, "deno.json"),
        join(src, "main.ts"),
      ],
      env: { ...Deno.env.toObject(), DENO_DIR: join(tmp, "deno-dir") },
      capture: true,
    });
    if (cache.code !== 0) {
      throw new Error(
        `deno cache of swamp's source failed: ${
          cache.stderr.trim().slice(-500)
        }`,
      );
    }
    await Deno.writeTextFile(join(tmp, READY), new Date().toISOString());
    try {
      await Deno.rename(tmp, dir);
    } catch (e) {
      // Another probe moved its copy into place first.
      if (!await exists(join(dir, READY))) throw e;
    }
  } finally {
    if (await exists(tmp)) await Deno.remove(tmp, { recursive: true });
  }
}
