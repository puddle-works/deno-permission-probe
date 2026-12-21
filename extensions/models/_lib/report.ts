/**
 * The probe record and its text: what `run` (run false), `latest` and the
 * recipe answer with. Pure.
 *
 * @module
 */
import type { FileSeen, Seen } from "./log.ts";

/** The sentence every record and answer carries (AC8). */
export const NOT_CAPTURED =
  "Programs it started, and what they accessed, aren't captured.";

/** Lines shown a kind before "... and N more"; the data keeps them all. */
export const LINES_A_KIND = 20;

/** One input file, hashed before and after the run. */
export interface InputFile {
  path: string;
  before: string;
  /** null when the file was gone after the run. */
  after: string | null;
  changed: boolean;
}

/** The last probe of one target. */
export interface ProbeRecord {
  target: string;
  kind: "workflow" | "behavior";
  method: string;
  repoDir: string;
  startedAt: string;
  finishedAt: string;
  swampVersion: string;
  outcome: "succeeded" | "failed" | "timed-out";
  exitCode: number | null;
  network: Seen[];
  files: FileSeen[];
  environment: Seen[];
  unreadableLines: number;
  notCaptured: string;
  inputNames: string[];
  inputFiles: InputFile[];
}

/** One answer item: the record's fields and its text. */
export type ReportItem = ProbeRecord & { text: string };

const UNCLEAR = "unclear: maybe swamp's own";

function when(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+Z$|Z$/, " UTC");
}

function kindLines(
  title: string,
  entries: string[],
): string[] {
  if (entries.length === 0) return [`${title}: none.`];
  const shown = entries.slice(0, LINES_A_KIND).map((e) => `  ${e}`);
  const more = entries.length - LINES_A_KIND;
  return [
    `${title} (${entries.length}):`,
    ...shown,
    ...(more > 0 ? [`  ... and ${more} more`] : []),
  ];
}

function seenLine(s: Seen): string {
  return s.unclear ? `${s.value} (${UNCLEAR})` : s.value;
}

function fileLine(f: FileSeen): string {
  const modes = f.modes.join(", ");
  return `${f.path} (${modes}${f.unclear ? `; ${UNCLEAR}` : ""})`;
}

function outcomeLine(r: ProbeRecord): string {
  switch (r.outcome) {
    case "succeeded":
      return `It succeeded with no network (exit code ${r.exitCode}).`;
    case "failed":
      return `It failed with no network (exit code ${r.exitCode}).`;
    case "timed-out":
      return "It was stopped at the 10 minute limit, with no network.";
  }
}

function inputLine(files: InputFile[]): string {
  if (files.length === 0) return "Input files: none given.";
  const changed = files.filter((f) => f.changed);
  if (changed.length === 0) {
    return `Input files: none changed (${files.length} checked).`;
  }
  const names = changed.map((f) =>
    f.after === null ? `${f.path} (removed)` : f.path
  );
  return `Input files changed: ${names.join(", ")}.`;
}

/** The record as the text the recipe answers with. */
export function reportText(r: ProbeRecord): string {
  const what = r.kind === "workflow"
    ? `workflow ${r.target}`
    : `method ${r.method} of behavior ${r.target}`;
  return [
    `Probe of ${what} in ${r.repoDir}, finished ${
      when(r.finishedAt)
    } (swamp ${r.swampVersion}).`,
    outcomeLine(r),
    ...(r.inputNames.length > 0
      ? [`Inputs given (names only): ${r.inputNames.join(", ")}.`]
      : []),
    ...kindLines("Network", r.network.map(seenLine)),
    ...kindLines("Files", r.files.map(fileLine)),
    ...kindLines("Environment", r.environment.map(seenLine)),
    ...(r.unreadableLines > 0
      ? [`${r.unreadableLines} lines of the permission log couldn't be read.`]
      : []),
    NOT_CAPTURED,
    inputLine(r.inputFiles),
  ].join("\n");
}

/** No record gives no items, so the recipe says its empty answer. */
export function reportItems(record: ProbeRecord | null): ReportItem[] {
  return record ? [{ ...record, text: reportText(record) }] : [];
}
