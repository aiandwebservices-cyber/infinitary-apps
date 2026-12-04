import { describe, expect, it } from "vitest";
import { failureExcerpt } from "./failureExcerpt";

describe("failureExcerpt", () => {
  it("names the first failing test file and the first error lines, without stamps", () => {
    const log = [
      "2026-12-04T10:00:00.1Z > vitest run",
      "2026-12-04T10:00:05.2Z \u001b[31m FAIL \u001b[39m src/core/a.test.ts > adds",
      "2026-12-04T10:00:05.3Z AssertionError: expected 1 to be 2",
      "2026-12-04T10:00:05.4Z   at src/core/a.test.ts:9:3",
      "2026-12-04T10:00:06.0Z ##[error]Process completed with exit code 1.",
    ].join("\n");
    const excerpt = failureExcerpt(log);
    expect(excerpt).toContain("Failing test file: src/core/a.test.ts");
    expect(excerpt).toContain("FAIL  src/core/a.test.ts > adds");
    expect(excerpt).toContain("AssertionError: expected 1 to be 2");
    expect(excerpt).not.toContain("2026-12-04");
  });

  it("answers nothing when the log holds no error line", () => {
    expect(failureExcerpt("ok\n##[error]Process completed with exit code 1.")).toBeUndefined();
  });
});
