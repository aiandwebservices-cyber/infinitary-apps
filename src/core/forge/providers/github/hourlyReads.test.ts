import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { requestDeadlinesOnLoadClock, unitLoadClock } from "../../../../../tests/helpers/budgets";
import { GitHubTwin } from "../../../../../tests/helpers/githubTwin";
import { insertDirectPrTask, setup } from "../../../../../tests/helpers/prCiHarness";
import { scratchDir } from "../../../../../tests/helpers/scratchDirs";
import { CheckWatcher } from "../../../orchestrator/checkWatch";
import type { TypedWake } from "../../../orchestrator/wakes";
import { InboxStore } from "../../../storage/inboxStore";
import { GitHubForge } from "./githubForge";
import { PullReads } from "./pullReads";

// Integration cohort (docs/test-cohorts.md): real git to make ten projects.
vi.mock("../../../utilityQos", async (importOriginal) =>
  (await import("../../../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

/**
 * The task's pass mark: "under 1,500 REST calls an hour with 10 open PRs,
 * proven on a local twin of GitHub's API". The real check watch and the real
 * check reads run for an hour of one-minute ticks over ten open pull
 * requests, once with the recorded read and once with REST only.
 */

const PULLS = 10;
const MINUTES = 60;
const REST_LIMIT = 1_500;
const MINUTE = 60_000;
const ISO = (minute: number) => `2026-12-04T10:${String(minute % 60).padStart(2, "0")}:00Z`;

beforeEach(() => requestDeadlinesOnLoadClock(unitLoadClock()));

type Hour = {
  rest: number;
  graphql: number;
  points: number;
  readings: number;
  /** The wakes the watch sent to crewmates over the hour. */
  wakes: number;
  /** What the check watch held for every pull request when the hour ended. */
  ends: string[];
};

/** The journeys job and the deploy status of one pull request's head settle. */
function finish(twin: GitHubTwin, number: number, conclusion: "success" | "failure") {
  const pull = twin.pulls.find((candidate) => candidate.number === number);
  if (!pull) throw new Error(`no pull request ${number} in the twin`);
  const commit = twin.commit(pull.head);
  for (const run of commit.runs) {
    if (run.status === "completed") continue;
    run.status = "completed";
    run.conclusion = conclusion;
    run.completedAt = ISO(25);
  }
  for (const suite of commit.suites) suite.status = "completed";
  for (const status of commit.statuses) status.state = conclusion;
}

/** A push to the pull request's branch: a new head whose checks start over. */
function push(twin: GitHubTwin, number: number) {
  const pull = twin.pulls.find((candidate) => candidate.number === number);
  if (!pull) throw new Error(`no pull request ${number} in the twin`);
  pull.head = "f".repeat(2) + pull.head.slice(2);
  twin.workflowRun(pull.head, {
    workflow: "Verify",
    branch: pull.branch,
    status: "in_progress",
    jobs: [
      { name: "Unit tests", status: "in_progress", startedAt: ISO(30) },
      { name: "Types", status: "in_progress", startedAt: ISO(30) },
      { name: "Journeys", status: "queued" },
    ],
  });
  twin.commit(pull.head).statuses.push({
    context: "ci/deploy",
    state: "pending",
    description: "waiting",
    createdAt: ISO(30),
    updatedAt: ISO(30),
  });
}

/** A failed job is run again: the same job starts over and settles later. */
function rerun(twin: GitHubTwin, number: number) {
  const pull = twin.pulls.find((candidate) => candidate.number === number);
  if (!pull) throw new Error(`no pull request ${number} in the twin`);
  for (const run of twin.commit(pull.head).runs) {
    if (run.conclusion !== "failure") continue;
    run.status = "in_progress";
    run.conclusion = undefined;
    run.completedAt = undefined;
    run.startedAt = ISO(38);
  }
}

async function runHour(recorded: boolean): Promise<Hour> {
  const twin = await GitHubTwin.start();
  try {
    let now = 1_700_000_000_000;
    const hub = recorded ? new PullReads({ fetch, now: () => now }) : undefined;
    const forge = new GitHubForge(
      { kind: "github", host: "github.com", owner: "acme", name: "widgets", dir: "/unused" },
      {
        token: async () => twin.token,
        apiBaseUrl: twin.url,
        ...(hub ? { pullReads: hub } : {}),
      },
    );
    const ids: string[] = [];
    const harness = setup({ forge: forge as never, forgeFor: () => forge, now: () => now });
    for (let n = 1; n <= PULLS; n++) {
      const head = n.toString(16).padStart(2, "0").repeat(20);
      const id = `ab12cd${String(n).padStart(2, "0")}`;
      ids.push(id);
      twin.pulls.push({
        number: n,
        title: `Change ${n}`,
        branch: `inf/change-${n}`,
        base: "main",
        head,
        mergeable: "MERGEABLE",
      });
      twin.workflowRun(head, {
        workflow: "Verify",
        branch: `inf/change-${n}`,
        status: "in_progress",
        jobs: [
          { name: "Unit tests", conclusion: "success", startedAt: ISO(1), completedAt: ISO(3) },
          { name: "Types", conclusion: "success", startedAt: ISO(1), completedAt: ISO(2) },
          { name: "Journeys", status: "in_progress", startedAt: ISO(2) },
        ],
      });
      twin.commit(head).statuses.push({
        context: "ci/deploy",
        state: "pending",
        description: "waiting",
        createdAt: ISO(1),
        updatedAt: ISO(1),
      });
      await insertDirectPrTask(harness.tasks, harness.repos, {
        id,
        branch: `inf/change-${n}`,
      });
      // The host learned of the pull request when the crewmate opened it.
      const { recordPr } = await import("../../../../../tests/helpers/prCiHarness");
      recordPr(harness.tasks, n, id);
    }
    for (const id of ids) await harness.service.checkTool.checkForCrew(id);

    const inbox = new InboxStore(harness.db, { now: () => now });
    let readings = 0;
    const steers: TypedWake[] = [];
    const watcher = new CheckWatcher({
      tasks: harness.tasks,
      inbox,
      runKept: () => {},
      read: (taskId, notBefore) => {
        readings++;
        return harness.service.checks.readWatched(taskId, notBefore ?? "quiet");
      },
      steer: async (_taskId, wake) => {
        steers.push(wake);
      },
    });
    const start = now;
    for (let minute = 1; minute <= MINUTES; minute++) {
      now = start + minute * MINUTE;
      if (minute === 20) for (let n = 1; n <= 5; n++) finish(twin, n, "success");
      if (minute === 30) push(twin, 7);
      if (minute === 35) finish(twin, 8, "failure");
      if (minute === 38) rerun(twin, 8);
      if (minute === 40) finish(twin, 6, "failure");
      if (minute === 45) finish(twin, 7, "success");
      if (minute === 50) finish(twin, 8, "success");
      await watcher.poll(now);
    }
    const counts = twin.count();
    const ends = ids.map((id) => `${id}:${harness.tasks.get(id)?.delivery?.ci ?? "none"}`);
    return { ...counts, readings, wakes: steers.length, ends };
  } finally {
    await twin.stop();
  }
}

describe("an hour of the check watch over ten open pull requests (docs/forge.md, 'Recorded reads')", () => {
  it("spends under 1,500 REST calls an hour, where REST alone spends over a thousand", async () => {
    const recorded = await runHour(true);
    const again = await runHour(true);
    const baseline = await runHour(false);

    const assertions: string[] = [];
    const check = (name: string, held: boolean) => {
      expect(held, name).toBe(true);
      assertions.push(name);
    };
    check(
      "the watch read each pull request at least twenty-five times",
      recorded.readings >= PULLS * 25,
    );
    check("the recorded hour spent under 1,500 REST calls", recorded.rest < REST_LIMIT);
    check(
      "the recorded hour asked GitHub's GraphQL once a minute",
      recorded.graphql <= MINUTES + 2,
    );
    check(
      "REST alone spends over 1,000 calls where the record spends a tenth of that or less",
      baseline.rest > 1_000 && recorded.rest * 10 <= baseline.rest,
    );
    check("the recorded hour read GraphQL", recorded.graphql > 0);
    check(
      "seven pull requests ended green and one red, among them the one pushed mid-hour and the one whose failed job was run again",
      recorded.ends.filter((end) => end.endsWith(":green")).length === 7 &&
        recorded.ends[5]?.endsWith(":red") === true &&
        recorded.ends[6]?.endsWith(":green") === true &&
        recorded.ends[7]?.endsWith(":green") === true,
    );
    check(
      "the watch woke crewmates as often either way",
      recorded.wakes === baseline.wakes && recorded.wakes > 0,
    );
    check(
      "a second recorded hour counts the same",
      JSON.stringify(again) === JSON.stringify(recorded),
    );
    check(
      "the watch ended the hour holding the same state either way",
      JSON.stringify(recorded.ends) === JSON.stringify(baseline.ends),
    );

    const proof = {
      scenario: "hourly-rest-calls-with-ten-open-pull-requests",
      seed: { pulls: PULLS, minutes: MINUTES, clock: "fixed" },
      twinRequestLog: {
        recorded: {
          rest: recorded.rest,
          graphql: recorded.graphql,
          graphqlPoints: recorded.points,
        },
        restOnly: { rest: baseline.rest, graphql: baseline.graphql },
      },
      readings: recorded.readings,
      wakes: recorded.wakes,
      limit: REST_LIMIT,
      assertions: assertions.length,
      result: assertions.length > 0 ? "pass" : "fail",
    };
    expect(proof.assertions).toBeGreaterThan(0);
    const folder = process.env.INFINITARY_PROOF_DIR ?? scratchDir("infinitary-hour-proof-");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "hourly-rest-proof.json"), `${JSON.stringify(proof, null, 2)}\n`);
  }, 20_000);
});
