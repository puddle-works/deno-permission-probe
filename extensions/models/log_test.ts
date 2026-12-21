/**
 * Tests for reading Deno's permission log (`_lib/log.ts`).
 *
 * testdata/deno-2.9.9-trace.jsonl holds real lines that Deno 2.9.9 wrote with
 * DENO_TRACE_PERMISSIONS=1, with the folders renamed: /work/repo is the
 * target's repo, /cache/... swamp's source and /tmp/probe-1a2b the probe's
 * own temporary folder. Lines from the stand-in extension `ops.js` exercise
 * one file operation each.
 *
 * Run with: make test
 *
 * @module
 */
import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  cleanAddress,
  fileMode,
  makeScrubber,
  origin,
  readLog,
} from "./_lib/log.ts";

const fixture = await Deno.readTextFile(
  new URL("./testdata/deno-2.9.9-trace.jsonl", import.meta.url),
);
const REPO = "/work/repo";
const NO_ENV = makeScrubber({});

Deno.test("swamp's own entries and the probe's preload are left out", () => {
  const access = readLog(fixture, { repoDir: REPO, scrub: NO_ENV });
  const names = access.environment.map((e) => e.value);
  assertEquals(names.includes("DENO_AUDIT_PERMISSIONS"), false);
  assertEquals(
    access.files.some((f) => f.path.includes("bundles")),
    false,
  );
});

Deno.test("the target's own env, network and file entries are kept", () => {
  const access = readLog(fixture, { repoDir: REPO, scrub: NO_ENV });
  assertEquals(access.environment, [{ value: "FEAS_CANARY", unclear: false }]);
  assertEquals(access.network[0], {
    value: "https://example.com/",
    unclear: false,
  });
  const inTxt = access.files.find((f) => f.path === "in.txt");
  assertEquals(inTxt, { path: "in.txt", modes: ["read"], unclear: false });
});

Deno.test("sys, ffi, import and run entries are left out", () => {
  const lines = [
    { permission: "sys", value: "uid" },
    { permission: "ffi", value: "libc.so" },
    { permission: "import", value: "https://jsr.io/x" },
    { permission: "run", value: "curl" },
  ].map((e) =>
    JSON.stringify({
      ...e,
      stack: ["x (file:///work/repo/.swamp/bundles/ab/m.js:1:1)"],
    })
  ).join("\n");
  const access = readLog(lines, { repoDir: REPO, scrub: NO_ENV });
  assertEquals(access, {
    network: [],
    files: [],
    environment: [],
    unreadableLines: 0,
    entries: 3,
  });
});

Deno.test("each file operation is marked read, write or opened from its trace", () => {
  const access = readLog(fixture, { repoDir: REPO, scrub: NO_ENV });
  const modes = Object.fromEntries(
    access.files.map((f) => [f.path, f.modes.join(",")]),
  );
  // writeTextFileSync, readTextFileSync, statSync, renameSync
  assertEquals(modes["w1"], "read,write");
  // writeTextFile, readFile, open, realPathSync, copyFileSync
  assertEquals(modes["w2"], "read,write,opened");
  assertEquals(modes["w3"], "write"); // renameSync's target, removeSync
  assertEquals(modes["w4"], "opened"); // Deno.open with write: true
  assertEquals(modes["w5"], "opened"); // copyFileSync's destination
  assertEquals(modes["d1"], "write"); // mkdirSync
  // node writeFileSync, readFileSync, existsSync, unlinkSync, fs/promises readFile
  assertEquals(modes["n1"], "read,write");
  // fs/promises writeFile, then a read stream whose open has no file frame
  assertEquals(modes["n2"], "write,opened");
});

Deno.test("entries with no file frame are kept and marked unclear", () => {
  const access = readLog(fixture, { repoDir: REPO, scrub: NO_ENV });
  // A node read stream opens its file with no file:// frame left.
  const streamOnly = fixture.split("\n").filter((l) =>
    l.includes("ReadStream._construct")
  ).join("\n");
  assertEquals(
    readLog(streamOnly, { repoDir: REPO, scrub: NO_ENV }).files,
    [{ path: "n2", modes: ["opened"], unclear: true }],
  );
  // node http's DNS lookup has no file:// frame either.
  assertEquals(
    access.network.find((n) => n.value === "example.invalid:80"),
    { value: "example.invalid:80", unclear: true },
  );
});

Deno.test("an entry both kept and unclear counts as the target's", () => {
  const frame = (f: string) =>
    JSON.stringify({ permission: "env", value: "A", stack: [f] });
  const text = [
    frame("op (ext:deno_os/30_os.js:1:1)"),
    frame("x (file:///work/repo/.swamp/bundles/ab/m.js:1:1)"),
  ].join("\n");
  const access = readLog(text, { repoDir: REPO, scrub: NO_ENV });
  assertEquals(access.environment, [{ value: "A", unclear: false }]);
});

Deno.test("a pulled extension's code counts as the target's", () => {
  assertEquals(
    origin([
      "x (file:///work/repo/.swamp/pulled-extensions/@swamp/cve/sshole/models/bundles/s.js:1:1)",
    ]),
    "target",
  );
  assertEquals(
    origin(["x (file:///work/repo/.swamp/report-bundles/ab/r.js:1:1)"]),
    "target",
  );
  assertEquals(
    origin(["x (https://jsr.io/@std/fs/1.0.0/walk.ts:1:1)"]),
    "swamp",
  );
  assertEquals(origin(["op (ext:deno_fs/30_fs.js:1:1)"]), "unclear");
  assertEquals(origin([]), "unclear");
});

Deno.test("Deno.env.toObject is recorded as every variable", () => {
  const text = JSON.stringify({
    permission: "env",
    value: null,
    stack: ["x (file:///work/repo/.swamp/bundles/ab/m.js:1:1)"],
  });
  const access = readLog(text, { repoDir: REPO, scrub: NO_ENV });
  assertEquals(access.environment, [{
    value: "every variable (listed)",
    unclear: false,
  }]);
});

Deno.test("lines that aren't JSON are counted, not fatal", () => {
  const text = fixture + '{"permission":"env","va\nnot json\n\n';
  const access = readLog(text, { repoDir: REPO, scrub: NO_ENV });
  assertEquals(access.unreadableLines, 2);
  assertEquals(access.environment.length, 1);
});

Deno.test("entries counts every line but imports, so an empty log shows", () => {
  assertEquals(readLog("", { repoDir: REPO, scrub: NO_ENV }).entries, 0);
  const onlyImport = JSON.stringify({
    permission: "import",
    value: "https://jsr.io/x",
    stack: [],
  });
  assertEquals(
    readLog(onlyImport, { repoDir: REPO, scrub: NO_ENV }).entries,
    0,
  );
});

Deno.test("paths outside the repo stay absolute, inside it relative", () => {
  const entry = (value: string) =>
    JSON.stringify({
      permission: "read",
      value,
      stack: [
        "Object.readTextFileSync (ext:deno_fs/30_fs.js:1:1)",
        "x (file:///work/repo/.swamp/bundles/ab/m.js:1:1)",
      ],
    });
  const text = [
    entry("/etc/hosts"),
    entry("/work/repo/sample/input"),
    entry("sub/../other.txt"),
    entry("/work/repo-two/x"),
  ].join("\n");
  const access = readLog(text, { repoDir: REPO, scrub: NO_ENV });
  assertEquals(access.files.map((f) => f.path), [
    "/etc/hosts",
    "sample/input",
    "other.txt",
    "/work/repo-two/x",
  ]);
});

Deno.test("fileMode reads the operation from the top frames", () => {
  assertEquals(
    fileMode(["Object.statSync (ext:deno_fs/30_fs.js:1:1)"]),
    "read",
  );
  assertEquals(
    fileMode(["op_fs_read_file_text_async (ext:core/00_infra.js:1:1)"]),
    "read",
  );
  assertEquals(
    fileMode(["Object.removeSync (ext:deno_fs/30_fs.js:1:1)"]),
    "write",
  );
  assertEquals(
    fileMode([
      "op_fs_open_async (ext:core/00_infra.js:1:1)",
      "Object.open (ext:deno_fs/30_fs.js:1:1)",
    ]),
    "opened",
  );
  // An async read of a folder, as Deno 2.9.9 logs it for `for await (Deno.readDir())`.
  assertEquals(
    fileMode([
      "op_fs_read_dir_async (ext:core/00_infra.js:263:44)",
      "getRid (ext:deno_fs/30_fs.js:1:3188)",
      "Object.next (ext:deno_fs/30_fs.js:1:3296)",
      "runCheck (file:///work/repo/.swamp/bundles/ab/m.js:1:1)",
    ]),
    "read",
  );
  assertEquals(
    fileMode(["op_fs_stat_async (ext:core/00_infra.js:1:1)"]),
    "read",
  );
  assertEquals(
    fileMode(["op_fs_mkdir_async (ext:core/00_infra.js:1:1)"]),
    "write",
  );
  assertEquals(
    fileMode(["op_fs_remove_async (ext:core/00_infra.js:1:1)"]),
    "write",
  );
  assertEquals(
    fileMode(["op_fs_copy_file_async (ext:core/00_infra.js:1:1)"]),
    "opened",
  );
  // Stops at the first frame outside Deno: a caller named readFile is not the op.
  assertEquals(
    fileMode([
      "op_node_open (ext:core/00_infra.js:1:1)",
      "readFile (file:///work/repo/.swamp/bundles/ab/m.js:1:1)",
    ]),
    "opened",
  );
});

Deno.test("AC9: URLs lose sign-in details, query string and fragment", () => {
  assertEquals(
    cleanAddress("https://u:p@h.example/a/b?tok=1#f"),
    "https://h.example/a/b",
  );
  assertEquals(
    cleanAddress("http://h.example:8080/?x=1"),
    "http://h.example:8080/",
  );
  assertEquals(cleanAddress("h.example:443"), "h.example:443");
  assertEquals(cleanAddress("u:p@h.example:443"), "h.example:443");
  assertEquals(cleanAddress("https://u:p@[bad"), "(address not readable)");
});

Deno.test("AC9: the fixture's fetch with sign-in and query is cleaned", () => {
  const access = readLog(fixture, { repoDir: REPO, scrub: NO_ENV });
  const values = access.network.map((n) => n.value);
  assertEquals(values.includes("https://example.invalid/a"), true);
  assertEquals(
    values.some((v) => v.includes("tok=") || v.includes("u:p")),
    false,
  );
});

Deno.test("AC6: env values in paths and URLs become their names", () => {
  const scrub = makeScrubber({
    HOME: "/home-of-someone",
    TOKEN: "s3cr3t-value",
    PWD: "/work/repo",
    SHORT: "abc",
  });
  assertEquals(scrub("/home-of-someone/.config/x"), "$HOME/.config/x");
  assertEquals(
    scrub("https://h.example/s3cr3t-value/x"),
    "https://h.example/$TOKEN/x",
  );
  assertEquals(
    scrub("https://h.example/" + encodeURIComponent("/home-of-someone") + "/x"),
    "https://h.example/$HOME/x",
  );
  // PWD and OLDPWD are skipped, short values too.
  assertEquals(scrub("/work/repo/abc"), "/work/repo/abc");
});

Deno.test("AC6: HOME wins over a longer value that holds it", () => {
  const scrub = makeScrubber({
    HOME: "/home-of-someone",
    XDG_CACHE_HOME: "/home-of-someone/.cache",
  });
  assertEquals(scrub("/home-of-someone/.cache/x"), "$HOME/.cache/x");
  assertEquals(scrub("$HOME"), "$HOME");
});

Deno.test("AC6: no env value reaches what the log reader returns", () => {
  const env = { HOME: "/work", CANARY: "QZXcanary4471" };
  const lines = [
    {
      permission: "net",
      value: "https://h.example/QZXcanary4471/a?k=QZXcanary4471",
    },
    {
      permission: "net",
      value: "https://h.example/" + encodeURIComponent("Q Z/canary") + "/a",
    },
    { permission: "read", value: "/elsewhere/QZXcanary4471.txt" },
    { permission: "read", value: "/work/other/x" },
  ].map((e) =>
    JSON.stringify({
      ...e,
      stack: ["x (file:///work/repo/.swamp/bundles/ab/m.js:1:1)"],
    })
  ).join("\n");
  const access = readLog(lines, {
    repoDir: REPO,
    scrub: makeScrubber({ ...env, OTHER: "Q Z/canary" }),
  });
  const text = JSON.stringify(access);
  assertEquals(text.includes("QZXcanary4471"), false);
  assertEquals(text.includes("Q Z"), false);
  assertEquals(text.includes(encodeURIComponent("Q Z/canary")), false);
  assertEquals(access.files.map((f) => f.path), [
    "/elsewhere/$CANARY.txt",
    "$HOME/other/x",
  ]);
});
