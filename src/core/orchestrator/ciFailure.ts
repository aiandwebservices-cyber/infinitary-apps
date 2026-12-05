/**
 * What a failed check's job log says went wrong (docs/forge.md, "A failed
 * check's own log"): the test files that failed and the first error lines.
 * The host sends it to the change's crewmate in the wake that names the
 * red check, so the crewmate starts from the failure instead of reading a log.
 *
 * It reads tool output, never a person's meaning: the formats are the ones
 * the project's runners print (jest, vitest, Playwright, pytest, `go test`).
 * A log in another format gives no test file, only its first error lines; a
 * check with no test file is never matched against another change's.
 */

export type CheckFailure = {
  /** The check as the host names it. */
  check: string;
  /** Failing test files (a package for `go test`), repository-relative, in log order. */
  tests: string[];
  /** The first error lines after the first failure, cut to a short length. */
  lines: string[];
};

/** Most test files and error lines a wake carries; a longer list is cut, never the first ones. */
export const FAILURE_TESTS_MAX = 12;
export const FAILURE_LINES_MAX = 10;
const LINE_CHARS_MAX = 240;
/** Error lines taken after the first failure line, before the cut to `FAILURE_LINES_MAX`. */
const AFTER_FIRST_MAX = 8;

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips terminal colors
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** GitHub prefixes each log line with its time, to the tenth of a microsecond. */
const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
/** The runner's checkout folder, which a path may start with. */
const RUNNER_ROOT =
  /^\/(?:home\/runner|Users\/runner|__w|github\/workspace)\/(?:work\/)?[^/]+\/[^/]+\//;
const FILE_TOKEN = /(?:\.{0,2}\/)?[\w@.+~-]+(?:\/[\w@.+~-]+)*\.[A-Za-z][A-Za-z0-9]{0,4}(?![\w/])/;

/** `listing`: a runner's list of failed tests, whose error text comes later under its own heading. */
type Marker = { file?: string; line: string; listing?: true };

/** One cleaned log line: no colors, no time prefix, no trailing space. */
function cleaned(raw: string): string {
  return raw.replace(ANSI, "").replace(TIMESTAMP, "").replace(/\s+$/, "");
}

function normalized(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^file:\/\//, "")
    .replace(RUNNER_ROOT, "")
    .replace(/^\.\//, "")
    .replace(/:\d+(?::\d+)?$/, "");
}

/** The first file-like word in `text`, or nothing. */
function fileIn(text: string): string | undefined {
  const found = FILE_TOKEN.exec(text);
  return found ? normalized(found[0]) : undefined;
}

/**
 * Whether the line opens a failure, and which test file it names. The
 * first four patterns are the runners' own summary lines; a line that names
 * no file still opens a failure for its error lines.
 */
function markerOf(line: string): Marker | undefined {
  const text = line.trim();
  // `go test`: "FAIL\texample.com/pkg\t0.002s" names the package; "--- FAIL: TestX" the test.
  const pkg = /^FAIL\s+(\S+)\s+(?:[\d.]+s|\(cached\)|\[(?:build|setup) failed\])$/.exec(text);
  if (pkg) return { file: pkg[1], line: text };
  if (/^--- FAIL: /.test(text)) return { line: text };
  // jest: "FAIL path/to/x.test.ts"; vitest: "FAIL  x.test.ts > suite > test" or "FAIL  x.test.ts [ x.test.ts ]".
  const fail = /^FAIL\s+(.+)$/.exec(text);
  if (fail) {
    const file = fileIn(fail[1] ?? "");
    return file ? { file, line: text } : { line: text };
  }
  // pytest: "FAILED tests/test_x.py::test_name - AssertionError" and "ERROR tests/test_x.py".
  const py = /^(?:FAILED|ERROR)\s+([^\s:]+\.py)(?:::|\s|$)/.exec(text);
  if (py) return { file: normalized(py[1] ?? ""), line: text };
  // Playwright: "1) [chromium] › tests/a.spec.ts:3:7 › name" and "✘  1 a.spec.ts:3:7 › name".
  const spec = /^(\d+\)|[✘×x]\s+\d+)\s+(?:\[[^\]]+\]\s+›\s+)?(\S+?\.[cm]?[jt]sx?):\d+:\d+\s+›/.exec(
    text,
  );
  if (spec)
    return {
      file: normalized(spec[2] ?? ""),
      line: text.replace(/\s*[─-]{3,}\s*$/, ""),
      ...(spec[1]?.endsWith(")") ? {} : { listing: true as const }),
    };
  // jest names the failing test after a bullet; its file is on the FAIL line above.
  if (/^●\s+\S/.test(text) && !/^●\s+Console\b/.test(text)) return { line: text };
  return undefined;
}

/** A line that ends the error text: a code frame, a stack frame or a summary. */
function endsErrorText(line: string): boolean {
  const text = line.trim();
  return (
    /^>?\s*\d+\s*\|/.test(text) ||
    /^[❯›]\s/.test(text) ||
    /^at\s/.test(text) ||
    /^(?:Test Suites|Tests|Test Files|Snapshots|Time|Duration):?\s/.test(text) ||
    /^FAIL$/.test(text) ||
    /^##\[/.test(text)
  );
}

/** Read the failing test files and the first error lines out of a failed job's log text. */
export function readFailureLog(text: string): { tests: string[]; lines: string[] } {
  const rows = text.split(/\r?\n/).map(cleaned);
  const tests: string[] = [];
  let first = -1;
  let firstListing = -1;
  rows.forEach((row, index) => {
    const marker = markerOf(row);
    if (!marker) return;
    if (marker.listing) {
      if (firstListing < 0) firstListing = index;
    } else if (first < 0) first = index;
    if (marker.file && !tests.includes(marker.file)) tests.push(marker.file);
  });
  if (first < 0) first = firstListing;
  if (first < 0) {
    // No runner's failure line: the runner's own error lines are all there is.
    const errors = rows
      .map((row) => /^##\[error\](.*)$/.exec(row)?.[1]?.trim())
      .filter((row): row is string => Boolean(row));
    return { tests: [], lines: errors.slice(0, FAILURE_LINES_MAX).map(cut) };
  }
  const lines: string[] = [cut(markerOf(rows[first] ?? "")?.line ?? "")];
  // pytest prints its summary last; the assertions it explains are its "E   " lines above.
  if (/^(?:FAILED|ERROR)\s/.test(rows[first]?.trim() ?? "")) {
    const explained = rows
      .filter((row) => /^E\s{2,}\S/.test(row))
      .map((row) => cut(row.slice(1).trim()));
    return {
      tests: tests.slice(0, FAILURE_TESTS_MAX),
      lines: [...lines, ...explained].slice(0, FAILURE_LINES_MAX),
    };
  }
  let skipToDetails = false;
  for (let index = first + 1; index < rows.length && lines.length <= AFTER_FIRST_MAX; index += 1) {
    const row = rows[index] ?? "";
    const trimmed = row.trim();
    if (trimmed === "") continue;
    if (endsErrorText(row)) {
      if (skipToDetails) continue;
      break;
    }
    // A jest suite that could not load opens with advice; its error follows "Details:".
    if (/^Details:$/.test(trimmed)) {
      lines.splice(1);
      skipToDetails = false;
      continue;
    }
    if (markerOf(row)?.file !== undefined) break;
    if (/^Jest (?:encountered|failed to parse)/.test(trimmed)) skipToDetails = true;
    if (skipToDetails) continue;
    lines.push(cut(trimmed));
  }
  return { tests: tests.slice(0, FAILURE_TESTS_MAX), lines: lines.slice(0, FAILURE_LINES_MAX) };
}

function cut(text: string): string {
  return text.length > LINE_CHARS_MAX ? `${text.slice(0, LINE_CHARS_MAX - 1)}…` : text;
}

/** The test files two failures share. */
export function sharedTests(a: readonly string[], b: readonly string[]): string[] {
  return a.filter((test) => b.includes(test));
}
