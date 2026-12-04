import { cutText } from "@shared/textCut";

/** How many lines of a failing job's log, from its first error, the early wake carries. */
const EXCERPT_LINES = 6;
const EXCERPT_CHARS = 800;

// A line where a job's log first says something failed; the closing "Process completed" line is no cause.
const ERROR_LINE = /(?:\bFAIL\b|✗|✘|×|AssertionError|\bError\b:|error TS\d+|\bnot ok\b|^\s*\d+\) )/;
const CLOSING_LINE = /^##\[error\]Process completed with exit code/;
const TEST_FILE = /[\w@./-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w./-]+_test\.(?:go|py)|test_[\w]+\.py/;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const STAMP = /^\d{4}-\d\d-\d\dT[\d:.]+Z /;

/**
 * What a failing job's log says about its failure, for the crewmate's early
 * wake (docs/forge.md, "The check watch"): the first test file the log names
 * at or after its first error, and that error's first lines. Absent when the
 * log holds no error line.
 */
export function failureExcerpt(log: string): string | undefined {
  const lines = log.split(/\r?\n/).map((line) => line.replace(ANSI, "").replace(STAMP, ""));
  const first = lines.findIndex((line) => ERROR_LINE.test(line) && !CLOSING_LINE.test(line));
  if (first < 0) return undefined;
  const window = lines.slice(first, first + EXCERPT_LINES).filter((line) => line.trim() !== "");
  const file = lines.slice(Math.max(0, first - 2)).find((line) => TEST_FILE.test(line));
  const test = file?.match(TEST_FILE)?.[0];
  // i18n-exempt: text served to a model stays English (docs/i18n.md)
  return cutText(
    `${test ? `Failing test file: ${test}\n` : ""}First error lines:\n${window.join("\n")}`,
    EXCERPT_CHARS,
  );
}
