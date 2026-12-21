/**
 * Tests for the probe record's text (`_lib/report.ts`).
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
import {
  NOT_CAPTURED,
  type ProbeRecord,
  reportItems,
  reportText,
} from "./_lib/report.ts";

/** A record as a probe of baseline-check writes it. */
export function baselineRecord(over: Partial<ProbeRecord> = {}): ProbeRecord {
  return {
    target: "baseline-check",
    kind: "workflow",
    method: "",
    repoDir: "$HOME/dev/Baseline-checks",
    startedAt: "2026-12-21T11:02:00.000Z",
    finishedAt: "2026-12-21T11:02:33.000Z",
    swampVersion: "20261221.022613.0-sha.6281efde",
    outcome: "succeeded",
    exitCode: 0,
    network: [{ value: "https://example.com/", unclear: false }],
    files: [
      { path: "sample/input", modes: ["read"], unclear: false },
      { path: "out/report.md", modes: ["write"], unclear: false },
    ],
    environment: [{ value: "BASELINE_LEVEL", unclear: false }],
    unreadableLines: 0,
    notCaptured: NOT_CAPTURED,
    inputNames: [],
    inputFiles: [{
      path: "sample/input",
      before: "a".repeat(64),
      after: "a".repeat(64),
      changed: false,
    }],
    ...over,
  };
}

Deno.test("AC1: the text has every agreed part", () => {
  const text = reportText(baselineRecord());
  assertEquals(
    text,
    [
      "Probe of workflow baseline-check in $HOME/dev/Baseline-checks, finished 2026-12-21 11:02:33 UTC (swamp 20261221.022613.0-sha.6281efde).",
      "It succeeded with no network (exit code 0).",
      "Network (1):",
      "  https://example.com/",
      "Files (2):",
      "  sample/input (read)",
      "  out/report.md (write)",
      "Environment (1):",
      "  BASELINE_LEVEL",
      "Programs it started, and what they accessed, aren't captured.",
      "Input files: none changed (1 checked).",
    ].join("\n"),
  );
});

Deno.test("AC2: a behavior method is named with its method", () => {
  const text = reportText(baselineRecord({
    target: "sshole-local",
    kind: "behavior",
    method: "scan",
    outcome: "failed",
    exitCode: 1,
    inputFiles: [],
  }));
  assertStringIncludes(
    text,
    "Probe of method scan of behavior sshole-local in ",
  );
  assertStringIncludes(text, "It failed with no network (exit code 1).");
  assertStringIncludes(text, "Input files: none given.");
});

Deno.test("AC5: changed input files are named", () => {
  const text = reportText(baselineRecord({
    inputFiles: [
      { path: "a.txt", before: "1", after: "2", changed: true },
      { path: "b.txt", before: "1", after: null, changed: true },
      { path: "c.txt", before: "1", after: "1", changed: false },
    ],
  }));
  assertStringIncludes(text, "Input files changed: a.txt, b.txt (removed).");
  assertEquals(text.includes("c.txt"), false);
});

Deno.test("AC8: the programs sentence is always there, and never says none", () => {
  const empty = baselineRecord({
    network: [],
    files: [],
    environment: [],
    inputFiles: [],
  });
  for (const record of [baselineRecord(), empty]) {
    const text = reportText(record);
    assertStringIncludes(text, NOT_CAPTURED);
    assertEquals(/no programs|none (were )?started/i.test(text), false);
  }
  assertStringIncludes(reportText(empty), "Network: none.");
  assertStringIncludes(reportText(empty), "Files: none.");
  assertStringIncludes(reportText(empty), "Environment: none.");
});

Deno.test("at most 20 lines a kind, then how many more", () => {
  const files = Array.from({ length: 23 }, (_, i) => ({
    path: `f${i}`,
    modes: ["read" as const],
    unclear: false,
  }));
  const text = reportText(baselineRecord({ files }));
  assertStringIncludes(text, "Files (23):");
  assertStringIncludes(text, "  f19 (read)\n  ... and 3 more\n");
  assertEquals(text.includes("f20"), false);
});

Deno.test("unclear entries say they may be swamp's own", () => {
  const text = reportText(baselineRecord({
    network: [{ value: "example.invalid:80", unclear: true }],
    files: [{ path: "n2", modes: ["opened"], unclear: true }],
  }));
  assertStringIncludes(
    text,
    "  example.invalid:80 (unclear: maybe swamp's own)",
  );
  assertStringIncludes(text, "  n2 (opened; unclear: maybe swamp's own)");
});

Deno.test("a timed-out run, unreadable lines and input names are said", () => {
  const text = reportText(baselineRecord({
    outcome: "timed-out",
    exitCode: null,
    unreadableLines: 2,
    inputNames: ["level", "host"],
  }));
  assertStringIncludes(
    text,
    "It was stopped at the 10 minute limit, with no network.",
  );
  assertStringIncludes(text, "2 lines of the permission log couldn't be read.");
  assertStringIncludes(text, "Inputs given (names only): level, host.");
});

Deno.test("AC3: no record gives no items, so the recipe's empty answer shows", () => {
  assertEquals(reportItems(null), []);
});

Deno.test("a record gives one item with its text and its fields", () => {
  const record = baselineRecord();
  const items = reportItems(record);
  assertEquals(items.length, 1);
  assertEquals(items[0].text, reportText(record));
  assertEquals(items[0].target, "baseline-check");
  assert(Array.isArray(items[0].files));
});
