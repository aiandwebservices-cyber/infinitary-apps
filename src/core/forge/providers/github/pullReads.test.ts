import { BATCH_BRANCH_PREFIX } from "@shared/batches";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestDeadlinesOnLoadClock, unitLoadClock } from "../../../../../tests/helpers/budgets";
import { GitHubTwin, type TwinPull } from "../../../../../tests/helpers/githubTwin";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { openDatabase } from "../../../storage/db";
import { PullReadStore } from "../../../storage/pullReadStore";
import { type ForgeChange, type ForgeChecks, ForgeError } from "../../forge";
import { GitHubForge } from "./githubForge";
import { FAILED_BACKOFF_MS, type PullReadStorage, PullReads, QUIET_AGE_MS } from "./pullReads";

/**
 * One GraphQL read per repository per minute replaces the three REST reads a
 * head's checks cost (the task's goal: "One GraphQL query per repository per
 * minute reads every open pull request ... The check watch, kept merges,
 * main-check wakes and check_change read that record instead of REST").
 * The REST reading is the oracle: each scenario is read both ways from one
 * local twin of GitHub's API and must come out the same.
 */

const location = {
  kind: "github",
  host: "github.com",
  owner: "acme",
  name: "widgets",
  dir: "/unused",
} as const;

const HEAD = "a".repeat(40);

let twin: GitHubTwin;
let time: number;
const now = () => time;

beforeEach(async () => {
  requestDeadlinesOnLoadClock(unitLoadClock());
  twin = await GitHubTwin.start();
  time = 1_700_000_000_000;
});
afterEach(async () => {
  await twin.stop();
});

function forgeOn(hub?: PullReads): GitHubForge {
  return new GitHubForge(location, {
    token: async () => twin.token,
    apiBaseUrl: twin.url,
    ...(hub ? { pullReads: hub } : {}),
  });
}

function hubOn(store?: PullReadStorage): PullReads {
  return new PullReads({ fetch, now, ...(store ? { store } : {}) });
}

function openPull(extra: Partial<TwinPull> = {}): TwinPull {
  const pull: TwinPull = {
    number: 7,
    title: "Add the widget",
    branch: "inf/add-widget",
    base: "main",
    head: HEAD,
    ...extra,
  };
  twin.pulls.push(pull);
  return pull;
}

const change = (pull: TwinPull): ForgeChange => ({
  number: pull.number,
  url: `https://github.com/acme/widgets/pull/${pull.number}`,
  branch: pull.branch,
  headSha: pull.head,
});

/** A commit status carries no last-change time in the record, so a settled one's finish is not compared. */
function sameChecks(recorded: ForgeChecks, rest: ForgeChecks, statuses: string[] = []) {
  const plain = (checks: ForgeChecks) =>
    JSON.parse(
      JSON.stringify({
        ...checks,
        items: checks.items.map((item) =>
          statuses.includes(item.name) ? { ...item, finishedAt: undefined } : item,
        ),
      }),
    );
  expect(plain(recorded)).toEqual(plain(rest));
}

const ISO = (minute: number) => `2026-12-04T10:${String(minute).padStart(2, "0")}:00Z`;

describe("a head's checks from the recorded read", () => {
  // Each case builds one head in the twin, reads it recorded and over REST,
  // and compares the two readings whole.
  const cases: {
    name: string;
    build: (pull: TwinPull) => void;
    statuses?: string[];
  }[] = [
    {
      name: "passed, failed and still running jobs with two commit statuses",
      statuses: ["ci/deploy", "ci/lint"],
      build: (pull) => {
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          branch: pull.branch,
          status: "in_progress",
          jobs: [
            { name: "Unit tests", conclusion: "success", startedAt: ISO(1), completedAt: ISO(4) },
            { name: "Types", conclusion: "failure", startedAt: ISO(1), completedAt: ISO(3) },
            { name: "Journeys", status: "in_progress", startedAt: ISO(2) },
          ],
        });
        const commit = twin.commit(pull.head);
        commit.statuses.push(
          {
            context: "ci/lint",
            state: "success",
            description: "ok",
            createdAt: ISO(1),
            updatedAt: ISO(2),
          },
          {
            context: "ci/deploy",
            state: "pending",
            url: "https://ci.example/1",
            createdAt: ISO(2),
            updatedAt: ISO(2),
          },
        );
      },
    },
    {
      name: "a later run of the same workflow deciding the check an earlier one failed",
      build: (pull) => {
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          number: 1,
          branch: pull.branch,
          status: "completed",
          jobs: [
            { name: "Unit tests", conclusion: "failure", startedAt: ISO(1), completedAt: ISO(3) },
            { name: "Types", conclusion: "success", startedAt: ISO(1), completedAt: ISO(2) },
          ],
        });
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          number: 2,
          branch: pull.branch,
          status: "completed",
          jobs: [
            { name: "Unit tests", conclusion: "success", startedAt: ISO(5), completedAt: ISO(8) },
          ],
        });
      },
    },
    {
      name: "a later run still running that has not made one of the earlier run's checks",
      build: (pull) => {
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          number: 1,
          branch: pull.branch,
          status: "completed",
          jobs: [
            { name: "Unit tests", conclusion: "success", startedAt: ISO(1), completedAt: ISO(3) },
            { name: "Journeys", conclusion: "cancelled", startedAt: ISO(1), completedAt: ISO(2) },
          ],
        });
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          number: 2,
          branch: pull.branch,
          status: "in_progress",
          jobs: [{ name: "Unit tests", status: "in_progress", startedAt: ISO(5) }],
        });
      },
    },
    {
      name: "a queued run that has made no check yet",
      build: (pull) => {
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          branch: pull.branch,
          status: "queued",
          jobs: [],
        });
      },
    },
    {
      name: "a push run on the same commit, which is not the pull request's check",
      build: (pull) => {
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          event: "pull_request",
          branch: pull.branch,
          status: "completed",
          jobs: [
            { name: "Unit tests", conclusion: "success", startedAt: ISO(1), completedAt: ISO(2) },
          ],
        });
        twin.workflowRun(pull.head, {
          workflow: "Deploy preview",
          event: "push",
          branch: pull.branch,
          status: "completed",
          jobs: [
            { name: "Preview", conclusion: "failure", startedAt: ISO(1), completedAt: ISO(2) },
          ],
        });
      },
    },
    {
      name: "a skipped job and a neutral check beside a passed one",
      build: (pull) => {
        twin.workflowRun(pull.head, {
          workflow: "Verify",
          branch: pull.branch,
          status: "completed",
          jobs: [
            { name: "Unit tests", conclusion: "success", startedAt: ISO(1), completedAt: ISO(2) },
            {
              name: "Deploy preview",
              conclusion: "skipped",
              startedAt: ISO(2),
              completedAt: ISO(2),
            },
            {
              name: "Coverage note",
              conclusion: "neutral",
              startedAt: ISO(1),
              completedAt: ISO(3),
            },
          ],
        });
      },
    },
    {
      name: "a check another app made, which no workflow run owns",
      build: (pull) => {
        const commit = twin.commit(pull.head);
        const suite = {
          id: twin.id(),
          status: "completed" as const,
          app: "codecov",
          branch: pull.branch,
        };
        commit.suites.push(suite);
        commit.runs.push({
          id: twin.id(),
          name: "codecov/patch",
          status: "completed",
          conclusion: "neutral",
          startedAt: ISO(1),
          completedAt: ISO(2),
          suite: suite.id,
        });
      },
    },
  ];

  for (const { name, build, statuses } of cases) {
    it(`reads as the REST reading does: ${name}`, async () => {
      const pull = openPull();
      build(pull);
      const recordedForge = forgeOn(hubOn());
      const restForge = forgeOn();
      twin.calls.length = 0;
      const recorded = await recordedForge.checks(change(pull), undefined, "quiet");
      expect(twin.count()).toMatchObject({ rest: 0, graphql: 1 });
      const rest = await restForge.checks(change(pull));
      // A reading with no items would pass any comparison.
      expect(rest.items.length).toBeGreaterThan(0);
      sameChecks(recorded, rest, statuses);
    });
  }

  it("reads the default branch's checks from the same one request", async () => {
    openPull();
    const main = "d".repeat(40);
    twin.workflowRun(main, {
      workflow: "Verify",
      event: "push",
      branch: "main",
      status: "completed",
      jobs: [{ name: "Unit tests", conclusion: "failure", startedAt: ISO(1), completedAt: ISO(2) }],
    });
    const recordedForge = forgeOn(hubOn());
    twin.calls.length = 0;
    const recorded = await recordedForge.branchChecks("quiet");
    expect(twin.count()).toMatchObject({ rest: 0, graphql: 1 });
    const rest = await forgeOn().branchChecks();
    expect(rest.checks.items.map((item) => item.name)).toEqual(["Unit tests"]);
    expect(recorded.sha).toBe(rest.sha);
    sameChecks(recorded.checks, rest.checks);
  });

  it("reads the pull request's readiness and its change as the REST reads give them", async () => {
    const pull = openPull({ mergeState: "BEHIND", mergeable: "MERGEABLE", draft: false });
    const forge = forgeOn(hubOn());
    const viaRest = await forgeOn().pull(pull.number);
    const viaRecord = await forge.recordedPull(pull.number, "quiet");
    expect(viaRecord).toMatchObject({
      number: 7,
      state: "open",
      merged: false,
      headSha: HEAD,
      base: "main",
      branch: "inf/add-widget",
      readiness: "behind",
      mergeable: true,
      mergeableState: "behind",
    });
    expect(viaRecord?.readiness).toBe(viaRest.readiness);
    expect(viaRecord?.mergeableState).toBe(viaRest.mergeableState);
    expect(await forge.recordedChange(pull.branch, "quiet")).toEqual(
      await forgeOn()
        .changeFor(pull.branch)
        .then((read) => ({ ...read, body: undefined })),
    );
  });
});

describe("a branch's change when a fork has the same branch name", () => {
  const FORK = { fullName: "stranger/widgets", id: 2 };

  it("reads the project's own pull request as REST does, and never the fork's", async () => {
    openPull({ number: 7, fork: FORK });
    const own = openPull({ number: 8 });
    const forge = forgeOn(hubOn());
    const recorded = await forge.recordedChange(own.branch, "quiet");
    expect(recorded).toMatchObject({ number: 8 });
    expect(recorded).toEqual(
      await forgeOn()
        .changeFor(own.branch)
        .then((read) => ({ ...read, body: undefined })),
    );
  });

  it("holds nothing for a branch only a fork has, where REST finds no change either", async () => {
    const pull = openPull({ number: 7, fork: FORK });
    expect(await forgeOn(hubOn()).recordedChange(pull.branch, "quiet")).toBeUndefined();
    expect(await forgeOn().changeFor(pull.branch)).toBeNull();
  });
});

describe("when the recorded read is not the answer", () => {
  it("reads over REST for a head the record does not hold", async () => {
    const pull = openPull();
    twin.workflowRun(HEAD, {
      workflow: "Verify",
      branch: pull.branch,
      status: "completed",
      jobs: [{ name: "Unit tests", conclusion: "success", startedAt: ISO(1), completedAt: ISO(2) }],
    });
    const forge = forgeOn(hubOn());
    await forge.checks(change(pull), undefined, "quiet");
    twin.calls.length = 0;
    const moved = { ...change(pull), headSha: "b".repeat(40) };
    const read = await forge.checks(moved, undefined, "quiet");
    expect(twin.count().rest).toBeGreaterThanOrEqual(3);
    expect(read.items).toEqual([]);
  });

  it("reads over REST for a head whose checks ran past the page", async () => {
    const pull = openPull();
    twin.workflowRun(HEAD, {
      workflow: "Verify",
      branch: pull.branch,
      status: "completed",
      jobs: Array.from({ length: 101 }, (_, index) => ({
        name: `job ${index}`,
        conclusion: "success" as const,
        startedAt: ISO(1),
        completedAt: ISO(2),
      })),
    });
    const forge = forgeOn(hubOn());
    twin.calls.length = 0;
    const read = await forge.checks(change(pull), undefined, "quiet");
    expect(twin.count().graphql).toBe(1);
    expect(twin.count().rest).toBeGreaterThanOrEqual(3);
    expect(read.items.filter((item) => item.name.startsWith("job "))).toHaveLength(101);
  });

  it("reads over REST for a batch's branch, whose recovery follows job attempts the record lacks", async () => {
    const pull = openPull({ branch: `${BATCH_BRANCH_PREFIX}2026-12-04-a` });
    const forge = forgeOn(hubOn());
    twin.calls.length = 0;
    await forge.checks(change(pull), undefined, "quiet");
    expect(twin.count().graphql).toBe(0);
    expect(twin.count().rest).toBeGreaterThanOrEqual(3);
  });

  it("falls back to REST while GitHub refuses the read, and asks again after the wait", async () => {
    const pull = openPull();
    twin.graphqlRefusal = 502;
    const hub = hubOn();
    const forge = forgeOn(hub);
    twin.calls.length = 0;
    expect(await forge.recordedChange(pull.branch, "quiet")).toBeUndefined();
    expect(twin.count().graphql).toBe(1);
    // Nothing is asked again until the wait is over, however many readers ask.
    time += FAILED_BACKOFF_MS - 1;
    expect(await forge.recordedChange(pull.branch, "quiet")).toBeUndefined();
    expect(await forge.recordedPull(pull.number, "quiet")).toBeUndefined();
    expect(twin.count().graphql).toBe(1);
    twin.graphqlRefusal = undefined;
    time += 1;
    expect(await forge.recordedChange(pull.branch, "quiet")).toMatchObject({ number: 7 });
    expect(twin.count().graphql).toBe(2);
  });

  it("holds nothing from an answer GitHub sent with errors, so a missing pull request is never read as closed", async () => {
    const pull = openPull();
    twin.graphqlPartial = true;
    const forge = forgeOn(hubOn());
    expect(await forge.recordedChange(pull.branch, "quiet")).toBeUndefined();
    expect(await forge.recordedPull(pull.number, "quiet")).toBeUndefined();
    twin.graphqlPartial = false;
    time += FAILED_BACKOFF_MS;
    expect(await forge.recordedChange(pull.branch, "quiet")).toMatchObject({ number: 7 });
  });

  it("asks GitHub no more than once a minute through a rate limit or an outage that lasts the hour, and reads the same over REST", async () => {
    const pull = openPull();
    twin.workflowRun(HEAD, {
      workflow: "Verify",
      branch: pull.branch,
      status: "completed",
      jobs: [{ name: "Unit tests", conclusion: "success", startedAt: ISO(1), completedAt: ISO(2) }],
    });
    const forge = forgeOn(hubOn());
    const viaRest = await forgeOn().checks(change(pull));
    for (const status of [403, 502]) {
      twin.graphqlRefusal = status;
      twin.calls.length = 0;
      const start = time + FAILED_BACKOFF_MS;
      for (let tick = 0; tick <= 180; tick++) {
        time = start + tick * 20_000;
        sameChecks(await forge.checks(change(pull), undefined, "quiet"), viaRest);
      }
      // Three readers a minute ask GitHub once, at each minute's start; every read went over REST.
      expect(twin.count().graphql).toBe(61);
      expect(twin.count().rest).toBeGreaterThanOrEqual(181 * 3);
    }
  });

  it("tells the sign-in it was rejected when GraphQL answers 401, and reads over REST where the same sign-in is refused too", async () => {
    const pull = openPull();
    const rejected: string[] = [];
    const forge = new GitHubForge(location, {
      token: async () => "not-the-twins-token",
      apiBaseUrl: twin.url,
      pullReads: hubOn(),
      onSignInRejected: () => rejected.push("rejected"),
    });
    twin.calls.length = 0;
    expect(await forge.recordedChange(pull.branch, "quiet")).toBeUndefined();
    expect(rejected).toEqual(["rejected"]);
    // The twin logs a refused sign-in as a plain request, so the one POST to /graphql is the ask.
    expect(
      twin.calls.filter((call) => call.method === "POST" && call.route === "/graphql"),
    ).toHaveLength(1);
    await expect(forge.checks(change(pull), undefined, "quiet")).rejects.toBeInstanceOf(ForgeError);
    expect(rejected.length).toBeGreaterThanOrEqual(2);
  });

  it("never answers a branch that two open pull requests share", async () => {
    openPull({ number: 7 });
    openPull({ number: 8, base: "release" });
    expect(await forgeOn(hubOn()).recordedChange("inf/add-widget", "quiet")).toBeUndefined();
  });

  it("holds a pull request the record lacks as unread, never as closed", async () => {
    openPull();
    const forge = forgeOn(hubOn());
    expect(await forge.recordedPull(99, "quiet")).toBeUndefined();
  });
});

describe("how often GitHub is asked", () => {
  it("asks once for every reader of one repository in the same minute", async () => {
    const pulls = Array.from({ length: 10 }, (_, index) =>
      openPull({ number: 10 + index, branch: `inf/work-${index}`, head: String(index).repeat(40) }),
    );
    const hub = hubOn();
    twin.calls.length = 0;
    await Promise.all(
      pulls.flatMap((pull) => [
        // A new client for each call, as the app builds them: the hub outlives them.
        forgeOn(hub).recordedChange(pull.branch, "quiet"),
        forgeOn(hub).checks(change(pull), undefined, "quiet"),
        forgeOn(hub).recordedPull(pull.number, "quiet"),
      ]),
    );
    expect(twin.count()).toMatchObject({ rest: 0, graphql: 1 });
  });

  it("reuses a read under a minute old and asks again once it is that old", async () => {
    const pull = openPull();
    const forge = forgeOn(hubOn());
    twin.calls.length = 0;
    await forge.recordedChange(pull.branch, "quiet");
    time += QUIET_AGE_MS - 1;
    await forge.recordedChange(pull.branch, "quiet");
    expect(twin.count().graphql).toBe(1);
    time += 1;
    await forge.recordedChange(pull.branch, "quiet");
    expect(twin.count().graphql).toBe(2);
  });

  it("waits for a request sent after the ask when a crewmate just pushed", async () => {
    const pull = openPull();
    const forge = forgeOn(hubOn());
    await forge.recordedChange(pull.branch, "quiet");
    time += 5_000;
    pull.head = "c".repeat(40);
    const quiet = await forge.recordedChange(pull.branch, "quiet");
    expect(quiet?.headSha).toBe(HEAD);
    const asked = await forge.recordedChange(pull.branch, now());
    expect(asked?.headSha).toBe("c".repeat(40));
  });

  it("keeps the row in the saved database, and a reopened app reads from it without asking GitHub", async () => {
    const pull = openPull();
    const dir = scratchDir("infinitary-pull-reads-");
    let db = openDatabase(dir);
    const first = time;
    const hub = hubOn(new PullReadStore(db));
    twin.calls.length = 0;
    await Promise.all(
      Array.from({ length: 10 }, () => forgeOn(hub).recordedChange(pull.branch, "quiet")),
    );
    expect(twin.count().graphql).toBe(1);
    const row = db.prepare("SELECT repo, read_at, snapshot FROM pull_reads").all() as {
      repo: string;
      read_at: number;
      snapshot: string;
    }[];
    expect(row.map((item) => [item.repo, item.read_at])).toEqual([
      ["github.com/acme/widgets", first],
    ]);
    expect(JSON.parse(row[0]?.snapshot ?? "{}").pulls).toMatchObject([
      { number: 7, headSha: HEAD },
    ]);
    db.close();

    db = openDatabase(dir);
    twin.calls.length = 0;
    time = first + 30_000;
    expect(
      await forgeOn(hubOn(new PullReadStore(db))).recordedChange(pull.branch, "quiet"),
    ).toMatchObject({ number: 7, headSha: HEAD });
    expect(twin.count().graphql).toBe(0);
    time = first + 90_000;
    await forgeOn(hubOn(new PullReadStore(db))).recordedChange(pull.branch, "quiet");
    expect(twin.count().graphql).toBe(1);
    expect(db.prepare("SELECT read_at FROM pull_reads").all()).toEqual([
      { read_at: first + 90_000 },
    ]);
    db.close();
  });

  it("asks once for each repository when two are read on the same tick", async () => {
    openPull();
    const other = await GitHubTwin.start({ name: "gadgets" });
    try {
      other.pulls.push({
        number: 3,
        title: "Add the gadget",
        branch: "inf/add-gadget",
        base: "main",
        head: "e".repeat(40),
      });
      const hub = hubOn();
      const gadgets = new GitHubForge(
        { ...location, name: "gadgets" },
        { token: async () => other.token, apiBaseUrl: other.url, pullReads: hub },
      );
      twin.calls.length = 0;
      const [widget, gadget] = await Promise.all([
        forgeOn(hub).recordedChange("inf/add-widget", "quiet"),
        gadgets.recordedChange("inf/add-gadget", "quiet"),
      ]);
      expect(widget).toMatchObject({ number: 7 });
      expect(gadget).toMatchObject({ number: 3 });
      expect(twin.count().graphql).toBe(1);
      expect(other.count().graphql).toBe(1);
    } finally {
      await other.stop();
    }
  });

  it("starts from the kept record after a restart without asking GitHub", async () => {
    const pull = openPull();
    const rows = new Map<string, { readAt: number; snapshot: string }>();
    const store: PullReadStorage = {
      read: (repo) => rows.get(repo),
      write: (repo, readAt, snapshot) => rows.set(repo, { readAt, snapshot }),
    };
    await forgeOn(hubOn(store)).recordedChange(pull.branch, "quiet");
    expect([...rows.keys()]).toEqual(["github.com/acme/widgets"]);
    twin.calls.length = 0;
    time += 10_000;
    const afterRestart = await forgeOn(hubOn(store)).recordedChange(pull.branch, "quiet");
    expect(afterRestart).toMatchObject({ number: 7, headSha: HEAD });
    expect(twin.count().graphql).toBe(0);
  });
});
