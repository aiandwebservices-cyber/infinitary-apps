import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { PULL_READ_KEPT_MS, PullReadStore } from "./pullReadStore";

/**
 * The newest read of each repository's open pull requests is kept in the
 * saved record, one row a repository, so a restart reads from it before it
 * asks GitHub again (the task's goal: "writes it to the change record in
 * firstmate.db").
 */

describe("the record of each repository's open pull requests", () => {
  it("keeps the newest read of each repository whole", () => {
    const store = new PullReadStore(freshDatabase());
    store.write("github.com/acme/widgets", 1_000, '{"pulls":[1]}');
    store.write("github.com/acme/gadgets", 1_500, '{"pulls":[2]}');
    store.write("github.com/acme/widgets", 2_000, '{"pulls":[3]}');
    expect(store.read("github.com/acme/widgets")).toEqual({
      readAt: 2_000,
      snapshot: '{"pulls":[3]}',
    });
    expect(store.read("github.com/acme/gadgets")).toEqual({
      readAt: 1_500,
      snapshot: '{"pulls":[2]}',
    });
    expect(store.read("github.com/acme/other")).toBeUndefined();
  });

  it("drops a repository nothing has read for a week, so the table holds only watched ones", () => {
    const store = new PullReadStore(freshDatabase());
    store.write("github.com/acme/old", 1_000, "{}");
    store.write("github.com/acme/new", 1_000 + PULL_READ_KEPT_MS + 1, "{}");
    expect(store.read("github.com/acme/old")).toBeUndefined();
    expect(store.read("github.com/acme/new")).toBeDefined();
  });
});
