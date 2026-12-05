import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FAILURE_LINES_MAX, FAILURE_TESTS_MAX, readFailureLog, sharedTests } from "./ciFailure";

/**
 * The captain's ask (send the failing test files and the first error lines
 * to the change's crewmate): each fixture is a real run of the runner,
 * wrapped as GitHub Actions logs it (time prefix, group lines, the runner's
 * exit line). The jest and vitest runs fail the way AeroCRM #1409 did: a test
 * that imports a definition whose new placeholder the fixture lacks.
 */
const fixture = (name: string): string =>
  readFileSync(join(__dirname, "../../../tests/fixtures/ci-logs", name), "utf8");

describe("readFailureLog", () => {
  it("names the failing jest suites and the thrown message, with the log's colors and time prefixes", () => {
    const read = readFailureLog(fixture("jest-color.log"));
    expect(read.tests).toEqual([
      "tests/eval-harness/voice-eval.test.js",
      "tests/money/rate.test.js",
    ]);
    expect(read.lines).toEqual([
      "FAIL  tests/eval-harness/voice-eval.test.js",
      "● voice eval fixture › fills every placeholder in the voice prompt",
      "Unfilled placeholders in voice prompt: opening_language",
    ]);
  });

  it("names every failing jest suite, one that could not load included, and skips the loader's advice", () => {
    const read = readFailureLog(fixture("jest.log"));
    expect(read.tests).toEqual([
      "tests/money/broken-suite.test.js",
      "tests/money/rate.test.js",
      "tests/eval-harness/voice-eval.test.js",
    ]);
    expect(read.lines.at(-1)).toBe("SyntaxError: Cannot use import statement outside a module");
    expect(read.lines.join("\n")).not.toContain("Out of the box Jest supports Babel");
  });

  it("names the failing vitest files and the assertion with its diff", () => {
    const read = readFailureLog(fixture("vitest.log"));
    expect(read.tests).toEqual(["other.test.mjs", "rate.test.mjs"]);
    expect(read.lines.slice(0, 2)).toEqual([
      "FAIL  other.test.mjs > lists the dealers",
      "AssertionError: expected [ 'a' ] to deeply equal [ 'a', 'b' ]",
    ]);
  });

  it("names a Playwright spec by the error block, not by its line in the run's list", () => {
    const read = readFailureLog(fixture("playwright.log"));
    expect(read.tests).toEqual(["lead.spec.ts"]);
    expect(read.lines).toEqual([
      "1) lead.spec.ts:3:7 › lead intake › shows the dealer name",
      "Error: expect(received).toBe(expected) // Object.is equality",
      'Expected: "Acme Motors"',
      'Received: "Acme"',
    ]);
  });

  it("names a Go package and the failing test's message", () => {
    const read = readFailureLog(fixture("go.log"));
    expect(read.tests).toEqual(["example.com/crm/pay"]);
    expect(read.lines).toEqual([
      "--- FAIL: TestCentsRounds (0.00s)",
      "rate_test.go:5: Cents(12.345) = 1234, want 1235",
    ]);
  });

  it("names the pytest files, a collection error included, and what each assertion found", () => {
    const read = readFailureLog(fixture("pytest.log"));
    expect(read.tests).toEqual(["tests/test_rates.py", "tests/test_leads.py"]);
    expect(read.lines).toEqual([
      "FAILED tests/test_rates.py::test_apr_rounds - assert 0.3 == 0.31",
      "ModuleNotFoundError: No module named 'leads'",
      "assert 0.3 == 0.31",
      "+  where 0.3 = apr((0.1 + 0.2))",
    ]);
  });

  it("gives no test file, only the runner's error lines, for a log in a format it does not know", () => {
    const read = readFailureLog(
      "2026-12-04T05:54:12.0000000Z make: *** [all] Error 2\n2026-12-04T05:54:12.0000001Z ##[error]Process completed with exit code 2.\n",
    );
    expect(read).toEqual({ tests: [], lines: ["Process completed with exit code 2."] });
  });

  it("keeps the first test files and lines of a very long failure", () => {
    const many = Array.from({ length: 40 }, (_, i) => `FAIL tests/part${i}.test.ts`).join("\n");
    const read = readFailureLog(many);
    expect(read.tests).toHaveLength(FAILURE_TESTS_MAX);
    expect(read.tests[0]).toBe("tests/part0.test.ts");
    expect(read.lines.length).toBeLessThanOrEqual(FAILURE_LINES_MAX);
  });
});

describe("sharedTests", () => {
  it("lists the files both failures name, in the first's order", () => {
    expect(
      sharedTests(["a.test.ts", "b.test.ts", "c.test.ts"], ["c.test.ts", "a.test.ts"]),
    ).toEqual(["a.test.ts", "c.test.ts"]);
  });
});
