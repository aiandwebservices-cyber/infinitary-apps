import { describe, expect, it } from "vitest";
import { stub } from "../../../../../tests/helpers/githubForgeStub";

/**
 * GitHub's own auto-merge request (SCR-446, auto-merge at open) against a local stub of
 * its GraphQL API: one reading, then one mutation that carries the app's own squash words
 * and holds the request to the checked version.
 */

const CHANGE = {
  number: 23,
  url: "https://github.com/octo/meter/pull/23",
  branch: "inf/fix-meter",
  headSha: "feedbeef",
  title: "fix(meter): correct the reading",
  body: "Why",
  squashMessage: "Why\n\nCo-authored words",
};

type Graphql = { query: string; variables: Record<string, unknown> };

const reading = (over: Record<string, unknown> = {}, allowed = true) => ({
  json: {
    data: {
      repository: {
        autoMergeAllowed: allowed,
        pullRequest: {
          id: "PR_23",
          state: "OPEN",
          isDraft: false,
          autoMergeRequest: null,
          ...over,
        },
      },
    },
  },
});

describe("GitHubForge auto-merge", () => {
  it("asks for a squash merge at the checked version with the saved story's words", async () => {
    const { forge, seen } = await stub({
      "POST /graphql": (call) =>
        (call.body as Graphql).query.startsWith("query")
          ? reading()
          : {
              json: {
                data: {
                  enablePullRequestAutoMerge: {
                    pullRequest: { autoMergeRequest: { enabledAt: "2026-12-04T10:00:00Z" } },
                  },
                },
              },
            },
    });
    await expect(forge.autoMerge(CHANGE, "feedbeef")).resolves.toBe("enabled");
    const mutation = seen
      .map((call) => call.body as Graphql)
      .find((b) => b.query.startsWith("mutation"));
    expect(mutation?.variables).toEqual({
      input: {
        pullRequestId: "PR_23",
        mergeMethod: "SQUASH",
        commitHeadline: "fix(meter): correct the reading",
        commitBody: "Why\n\nCo-authored words",
        expectedHeadOid: "feedbeef",
      },
    });
    // GraphQL only: nothing is spent from the REST allowance.
    expect(seen.every((call) => call.url === "/graphql")).toBe(true);
  });

  it("sends nothing when the host already holds the request", async () => {
    const { forge, seen } = await stub({
      "POST /graphql": () => reading({ autoMergeRequest: { enabledAt: "2026-12-04T10:00:00Z" } }),
    });
    await expect(forge.autoMerge(CHANGE, "feedbeef")).resolves.toBe("already");
    expect(seen).toHaveLength(1);
  });

  it("answers clean when the pull request already passes its rules, so the app's own merge goes ahead", async () => {
    const { forge } = await stub({
      "POST /graphql": (call) =>
        (call.body as Graphql).query.startsWith("query")
          ? reading()
          : { json: { errors: [{ message: "Pull request Pull request is in clean status" }] } },
    });
    await expect(forge.autoMerge(CHANGE, "feedbeef")).resolves.toBe("clean");
  });

  it("refuses a project that allows no auto-merge, a draft and a closed pull request, with nothing sent", async () => {
    for (const [answer, words] of [
      [reading({}, false), "does not allow auto-merge"],
      [reading({ isDraft: true }), "not an open, ready pull request"],
      [reading({ state: "CLOSED" }), "not an open, ready pull request"],
    ] as const) {
      const { forge, seen } = await stub({ "POST /graphql": () => answer });
      await expect(forge.autoMerge(CHANGE, "feedbeef")).rejects.toThrow(words);
      expect(seen).toHaveLength(1);
    }
  });

  it("refuses with the host's own words and never reads a missing request as enabled", async () => {
    const said = await stub({
      "POST /graphql": (call) =>
        (call.body as Graphql).query.startsWith("query")
          ? reading()
          : { json: { errors: [{ message: "Head branch is out of date" }] } },
    });
    await expect(said.forge.autoMerge(CHANGE, "feedbeef")).rejects.toThrow(
      "Head branch is out of date",
    );
    const silent = await stub({
      "POST /graphql": (call) =>
        (call.body as Graphql).query.startsWith("query")
          ? reading()
          : {
              json: {
                data: { enablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } },
              },
            },
    });
    await expect(silent.forge.autoMerge(CHANGE, "feedbeef")).rejects.toThrow("did not confirm");
  });

  it("takes back a held request and says nothing was held otherwise", async () => {
    const held = await stub({
      "POST /graphql": (call) =>
        (call.body as Graphql).query.startsWith("query")
          ? reading({ autoMergeRequest: { enabledAt: "2026-12-04T10:00:00Z" } })
          : {
              json: {
                data: { disablePullRequestAutoMerge: { pullRequest: { autoMergeRequest: null } } },
              },
            },
    });
    await expect(held.forge.cancelAutoMerge(23)).resolves.toBe(true);
    expect(
      held.seen
        .map((call) => (call.body as Graphql).query)
        .some((q) => q.includes("disablePullRequestAutoMerge")),
    ).toBe(true);
    const none = await stub({ "POST /graphql": () => reading() });
    await expect(none.forge.cancelAutoMerge(23)).resolves.toBe(false);
    expect(none.seen).toHaveLength(1);
  });

  it("refuses a contributor's fork, which never merges", async () => {
    const { forge, seen } = await stub({}, undefined, {
      owner: "octo",
      name: "meter",
      source: { fullName: "fork/meter", id: 1 },
    } as never);
    await expect(forge.autoMerge(CHANGE, "feedbeef")).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });
});
