/**
 * Tests for the source cache (`_lib/source.ts`): swamp's own source at the
 * installed version, fetched once into the probe's own cache folder.
 *
 * Run with: make test
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
} from "jsr:@std/assert@1.0.19";
import { join } from "node:path";
import {
  archiveCommit,
  ensureSource,
  parseVersion,
  prune,
  sourceUrl,
  stampVersion,
} from "./_lib/source.ts";
import type { Command, Ran } from "./_lib/sandbox.ts";

const VERSION = "20261221.022613.0-sha.6281efde";
const BUILD_INFO = [
  "// replaced by the compile script during release builds",
  'export const VERSION = "20260206.200442.0-sha.";',
  "",
  'export const GIT_SHA = "948fb52d";',
  "",
].join("\n");

/** A gzipped tar whose pax header names this commit, as GitHub's archives do. */
async function archive(commit: string): Promise<Uint8Array<ArrayBuffer>> {
  const record = `52 comment=${commit}\n`;
  const header = new Uint8Array(512);
  const put = (text: string, at: number) =>
    header.set(new TextEncoder().encode(text), at);
  put("pax_global_header", 0);
  put("0000666\0", 100);
  put(record.length.toString(8).padStart(11, "0") + "\0", 124);
  put("g", 156);
  put("ustar\x0000", 257);
  const body = new Uint8Array(512);
  body.set(new TextEncoder().encode(record));
  const tar = new Uint8Array([...header, ...body, ...new Uint8Array(1024)]);
  const zipped = new Blob([tar]).stream().pipeThrough(
    new CompressionStream("gzip"),
  );
  return new Uint8Array(await new Response(zipped).arrayBuffer());
}

interface Fake {
  calls: Command[];
  fetched: string[];
  runner: (c: Command) => Promise<Ran>;
  fetch: (url: string) => Promise<Response>;
}

function fake(
  opts: { commit?: string; status?: number; cacheFails?: boolean } = {},
): Fake {
  const calls: Command[] = [];
  const fetched: string[] = [];
  return {
    calls,
    fetched,
    runner: async (c) => {
      calls.push(c);
      if (c.cmd === "tar") {
        const into = c.args[c.args.indexOf("-C") + 1];
        await Deno.mkdir(join(into, "src/infrastructure/runtime"), {
          recursive: true,
        });
        await Deno.writeTextFile(join(into, "deno.json"), "{}");
        await Deno.writeTextFile(join(into, "main.ts"), "");
        await Deno.writeTextFile(
          join(into, "src/infrastructure/runtime/build_info.ts"),
          BUILD_INFO,
        );
      }
      if (c.args[0] === "cache" && opts.cacheFails) {
        return { code: 1, stdout: "", stderr: "no", timedOut: false };
      }
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    },
    fetch: async (url) => {
      fetched.push(url);
      if (opts.status && opts.status !== 200) {
        return new Response("gone", { status: opts.status });
      }
      return new Response(
        await archive(
          opts.commit ?? "6281efde9bc90c7b8ae15a434143e5a03845f202",
        ),
      );
    },
  };
}

Deno.test("the version comes from swamp --version, and a bad one is refused", () => {
  assertEquals(parseVersion(`swamp ${VERSION}\n`), VERSION);
  assertEquals(parseVersion(VERSION), VERSION);
  for (const bad of ["swamp dev", "swamp 2026.12.21", "swamp ../../x", ""]) {
    let threw = false;
    try {
      parseVersion(bad);
    } catch {
      threw = true;
    }
    assert(threw, bad);
  }
});

Deno.test("the source URL is the version's tag on swamp's GitHub repo", () => {
  assertEquals(
    sourceUrl(VERSION),
    `https://github.com/swamp-club/swamp/archive/refs/tags/v${VERSION}.tar.gz`,
  );
});

Deno.test("the version is stamped the way swamp's own compile does", () => {
  const stamped = stampVersion(BUILD_INFO, VERSION);
  assertMatch(stamped, new RegExp(`export const VERSION = "${VERSION}";`));
  assertMatch(stamped, /export const GIT_SHA = "6281efde";/);
});

Deno.test("the archive's commit is read from its pax header", async () => {
  const sha = "6281efde9bc90c7b8ae15a434143e5a03845f202";
  assertEquals(await archiveCommit(await archive(sha)), sha);
  assertEquals(await archiveCommit(new Uint8Array([1, 2, 3])), null);
});

Deno.test("a real git archive's commit is read too", async () => {
  const here = new URL("../..", import.meta.url).pathname;
  const head = new TextDecoder().decode(
    (await new Deno.Command("git", { args: ["-C", here, "rev-parse", "HEAD"] })
      .output()).stdout,
  ).trim();
  const out = await new Deno.Command("git", {
    args: ["-C", here, "archive", "--format=tar.gz", "HEAD", "LICENSE"],
  }).output();
  assertEquals(await archiveCommit(out.stdout), head);
});

Deno.test("a missing source is fetched, stamped, cached and marked ready", async () => {
  const root = await Deno.makeTempDir();
  try {
    const f = fake();
    const got = await ensureSource({
      version: VERSION,
      cacheRoot: root,
      deno: "/opt/deno",
      runner: f.runner,
      fetch: f.fetch,
      now: () => new Date(),
    });
    const dir = join(root, "deno-permission-probe", VERSION);
    assertEquals(got, {
      srcDir: join(dir, "src"),
      denoDir: join(dir, "deno-dir"),
    });
    assertEquals(f.fetched, [sourceUrl(VERSION)]);
    const cache = f.calls.find((c) => c.args[0] === "cache")!;
    assertEquals(cache.cmd, "/opt/deno");
    assert(cache.args.includes("--frozen"));
    assert(cache.env!.DENO_DIR.endsWith("deno-dir"));
    assert((await Deno.stat(join(dir, "ready"))).isFile);
    assertMatch(
      await Deno.readTextFile(
        join(dir, "src/src/infrastructure/runtime/build_info.ts"),
      ),
      new RegExp(VERSION),
    );
    const left = [...Deno.readDirSync(join(root, "deno-permission-probe"))]
      .map((e) => e.name);
    assertEquals(left, [VERSION]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a ready source fetches nothing", async () => {
  const root = await Deno.makeTempDir();
  try {
    const dir = join(root, "deno-permission-probe", VERSION);
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(join(dir, "ready"), "");
    const f = fake();
    await ensureSource({
      version: VERSION,
      cacheRoot: root,
      deno: "/opt/deno",
      runner: f.runner,
      fetch: f.fetch,
      now: () => new Date(),
    });
    assertEquals(f.fetched, []);
    assertEquals(f.calls, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const [name, opts, message] of [
    ["a failed download", { status: 404 }, /404/],
    ["an archive of another commit", { commit: "1".repeat(40) }, /commit/],
    ["a failed deno cache", { cacheFails: true }, /deno cache/],
  ] as const
) {
  Deno.test(`${name} leaves no ready source and no temporary folder`, async () => {
    const root = await Deno.makeTempDir();
    try {
      const f = fake(opts);
      await assertRejects(
        () =>
          ensureSource({
            version: VERSION,
            cacheRoot: root,
            deno: "/opt/deno",
            runner: f.runner,
            fetch: f.fetch,
            now: () => new Date(),
          }),
        Error,
        undefined,
      ).then((e) => assertMatch(e.message, message));
      const left = [...Deno.readDirSync(join(root, "deno-permission-probe"))];
      assertEquals(left, []);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("another probe that made the source first is fine", async () => {
  const root = await Deno.makeTempDir();
  try {
    const f = fake();
    const dir = join(root, "deno-permission-probe", VERSION);
    const runner = async (c: Command): Promise<Ran> => {
      const ran = await f.runner(c);
      if (c.args[0] === "cache") {
        await Deno.mkdir(dir, { recursive: true });
        await Deno.writeTextFile(join(dir, "ready"), "first");
      }
      return ran;
    };
    await ensureSource({
      version: VERSION,
      cacheRoot: root,
      deno: "/opt/deno",
      runner,
      fetch: f.fetch,
      now: () => new Date(),
    });
    assertEquals(await Deno.readTextFile(join(dir, "ready")), "first");
    const left = [...Deno.readDirSync(join(root, "deno-permission-probe"))]
      .map((e) => e.name);
    assertEquals(left, [VERSION]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("older versions are deleted; a recent one, a symlink and other names stay", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = join(root, "deno-permission-probe");
    const old = "20261218.014708.0-sha.c66f0828";
    const recent = "20261220.000000.0-sha.abcdef12";
    for (const v of [VERSION, old, recent]) {
      await Deno.mkdir(join(base, v), { recursive: true });
      await Deno.writeTextFile(join(base, v, "used"), "");
    }
    const now = new Date();
    await Deno.utime(
      join(base, old, "used"),
      now.getTime() / 1000 - 3600,
      now.getTime() / 1000 - 3600,
    );
    await Deno.mkdir(join(base, "notes"));
    const elsewhere = await Deno.makeTempDir();
    await Deno.symlink(elsewhere, join(base, "20261201.000000.0-sha.0000aaaa"));
    await prune(base, VERSION, now);
    const left = [...Deno.readDirSync(base)].map((e) => e.name).sort();
    assertEquals(
      left,
      [
        "20261201.000000.0-sha.0000aaaa",
        recent,
        VERSION,
        "notes",
      ].sort(),
    );
    assert((await Deno.stat(elsewhere)).isDirectory);
    await Deno.remove(elsewhere);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a download left by a killed probe is deleted after a day, a fresh one kept", async () => {
  const root = await Deno.makeTempDir();
  try {
    const base = join(root, "deno-permission-probe");
    const stale = join(base, ".fetch-stale1");
    const fresh = join(base, ".fetch-fresh1");
    for (const d of [stale, fresh]) {
      await Deno.mkdir(join(d, "src"), { recursive: true });
      await Deno.writeTextFile(join(d, "src.tar.gz"), "partial");
    }
    const now = new Date();
    const twoDaysAgo = now.getTime() / 1000 - 2 * 24 * 3600;
    await Deno.utime(stale, twoDaysAgo, twoDaysAgo);
    await prune(base, VERSION, now);
    const left = [...Deno.readDirSync(base)].map((e) => e.name);
    assertEquals(left, [".fetch-fresh1"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

function gone(name: string): Deno.DirEntry {
  return { name, isFile: false, isDirectory: true, isSymlink: false };
}

async function* vanished(): AsyncIterable<Deno.DirEntry> {
  yield gone(".fetch-gone1");
  yield gone("20200101.000000.0-sha.0000aaaa");
}

// Review finding L6: another probe may rename or delete a folder while
// prune runs; that folder is skipped, and the probe goes on.
Deno.test("prune skips folders that vanish while it runs", async () => {
  const root = await Deno.makeTempDir();
  try {
    await prune(root, VERSION, new Date(), vanished);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
