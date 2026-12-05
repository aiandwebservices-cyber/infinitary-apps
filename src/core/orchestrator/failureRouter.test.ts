import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { Forge, WorkflowJobLine } from "../forge";
import { openInMemoryDatabase } from "../storage/db";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../storage/inboxStore";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import type { WatchedCheck } from "./checkWatch";
import { readCheckFailure } from "./failureLog";
import { FailureRouter } from "./failureRouter";
import { renderWake, type TypedWake } from "./wakes";

/**
 * The captain's ask (SCR-461): the first red check's log goes to the change's
 * own crewmate; a test red on two open changes, or on main's newest run, is a
 * main break counted against none of them and routed to one task; a test that
 * fails twice on one change stops its loop. The logs are real runner output
 * (`tests/fixtures/ci-logs`), read through the same `readCheckFailure` the
 * host uses, behind a stand-in forge that serves them as GitHub does.
 */

const VOICE = "tests/eval-harness/voice-eval.test.js";
const RATE = "tests/money/rate.test.js";
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const HERMETIC: WatchedCheck = { name: "hermetic-jest", state: "failure", run: 101 };

function fixture(name: string): string {
  return readFileSync(join(__dirname, "../../../tests/fixtures/ci-logs", name), "utf8");
}

/** A forge whose job logs are the fixtures, counting how many logs were read. */
function forgeServing(logs: Record<number, string>) {
  const reads: number[] = [];
  const forge = {
    workflows: {
      jobs: async (run: number) => ({
        jobs: [
          {
            id: run * 10,
            name: "hermetic-jest",
            status: "completed",
            conclusion: "failure",
            failedAt: null,
          },
        ] as WorkflowJobLine[],
        total: 1,
        complete: true,
      }),
      jobLog: async (run: number) => {
        reads.push(run);
        return { job: {}, text: logs[run] ?? "" };
      },
    },
  } as unknown as Forge;
  return { forge, reads };
}

function setup(options: { main?: string } = {}) {
  const db = openInMemoryDatabase();
  let now = 1_700_000_000_000;
  const tasks = new TaskService({ db, strict: true, now: () => now });
  const inbox = new InboxStore(db, { now: () => now });
  const served = forgeServing({
    101: fixture("jest-color.log"),
    102: fixture("jest-color.log"),
    103: fixture("jest-color.log"),
    // A change whose run failed in a different suite.
    104: fixture("pytest.log"),
    // The default branch's newest run.
    900: options.main ?? fixture("jest-color.log"),
  });
  const mainRead = { sha: "f".repeat(40), run: 900, red: options.main !== undefined };
  const steers: { taskId: string; wake: TypedWake }[] = [];
  const delivered: { taskId: string; wake: TypedWake }[] = [];
  const firstmate: TypedWake[] = [];
  const router = new FailureRouter({
    tasks,
    readFailure: (_task, check) => readCheckFailure(served.forge, check),
    readMainFailure: async (_task, check) =>
      mainRead.red
        ? {
            sha: mainRead.sha,
            failure: await readCheckFailure(served.forge, { name: check, run: mainRead.run }),
          }
        : undefined,
    woken: (taskId, once) => inbox.woken(taskId, once),
    steer: async (taskId, wake) => {
      steers.push({ taskId, wake });
      if (wake.once) inbox.enqueueSteerOnce(taskId, { ...wake, once: wake.once });
      delivered.push({ taskId, wake });
    },
    notifyFirstmate: (wake) => {
      if (inbox.enqueueWake(FIRSTMATE_RECIPIENT, wake, "agent") !== null) firstmate.push(wake);
    },
    now: () => now,
  });
  const change = (id: string, number: number, head: string) => {
    seedTask(tasks, { id, title: `Change ${number}`, status: "running", repoId: "aerocrm" });
    seedDelivery(tasks, id, { prNumber: number, headSha: head, ci: "red" });
    return id;
  };
  return {
    tasks,
    router,
    reads: served.reads,
    steers,
    delivered,
    firstmate,
    change,
    /** A change pushed a new version. */
    push: (id: string, head: string) => {
      now += 60_000;
      seedDelivery(tasks, id, { headSha: head });
    },
    kept: (id: string) => tasks.get(id)?.delivery?.ciFailures ?? [],
  };
}

describe("a first red check", () => {
  it("names the failing test files and the first error lines, reading the log once", async () => {
    const t = setup();
    const id = t.change("c1", 1411, A);
    const route = await t.router.route(id, A, [HERMETIC]);
    expect(route?.failures).toEqual([
      {
        check: "hermetic-jest",
        tests: [VOICE, RATE],
        lines: [
          "FAIL  tests/eval-harness/voice-eval.test.js",
          "● voice eval fixture › fills every placeholder in the voice prompt",
          "Unfilled placeholders in voice prompt: opening_language",
        ],
      },
    ]);
    expect(route?.mainBreak).toBeUndefined();
    // The end-of-checks wake for the same version reads the record, not the log.
    await t.router.route(id, A, [HERMETIC]);
    expect(t.reads).toEqual([101]);
  });

  it("gives nothing for a check with no run and for a log that cannot be told apart", async () => {
    const t = setup();
    const id = t.change("c1", 1411, A);
    expect(
      await t.router.route(id, A, [{ name: "hermetic-jest", state: "failure" }]),
    ).toBeUndefined();
    expect(
      await t.router.route(id, A, [{ name: "lint", state: "success", run: 101 }]),
    ).toBeUndefined();
    expect(t.reads).toEqual([]);
  });
});

describe("a main break", () => {
  it("is called when the same test is red on two open changes: one first-mate wake, each crewmate told, none counted", async () => {
    const t = setup();
    const one = t.change("c1", 1411, A);
    const two = t.change("c2", 1413, B);
    const first = await t.router.route(one, A, [HERMETIC]);
    expect(first?.mainBreak).toBeUndefined();
    const second = await t.router.route(two, B, [{ ...HERMETIC, run: 102 }]);
    expect(second?.mainBreak).toEqual({ tests: [VOICE, RATE], main: false, changes: ["PR #1411"] });
    expect(second?.stopped).toBeUndefined();
    // The first mate hears once, naming both changes; the first change's crewmate is told it is no fault of its own.
    expect(t.firstmate).toHaveLength(1);
    expect(renderWake(t.firstmate[0] as TypedWake)).toContain(
      'fails in hermetic-jest on SCR-2 "Change 1413" (PR #1413), SCR-1 "Change 1411" (PR #1411). No change caused it',
    );
    expect(t.steers.map((steer) => steer.taskId)).toEqual(["c1"]);
    expect(renderWake(t.steers[0]?.wake as TypedWake)).toContain("no fault of your change");
    expect(t.kept("c1").every((entry) => entry.main)).toBe(true);
    expect(t.kept("c2").every((entry) => entry.main)).toBe(true);
  });

  it("tells the first mate again when a third change joins the break, and each crewmate once", async () => {
    const t = setup();
    const one = t.change("c1", 1411, A);
    const two = t.change("c2", 1413, B);
    const three = t.change("c3", 1414, C);
    await t.router.route(one, A, [HERMETIC]);
    await t.router.route(two, B, [{ ...HERMETIC, run: 102 }]);
    const third = await t.router.route(three, C, [{ ...HERMETIC, run: 103 }]);
    expect(third?.mainBreak?.changes).toEqual(["PR #1411", "PR #1413"]);
    expect(t.firstmate).toHaveLength(2);
    expect(renderWake(t.firstmate[1] as TypedWake)).toContain(
      '"Change 1414" (PR #1414), SCR-1 "Change 1411" (PR #1411), SCR-2 "Change 1413" (PR #1413)',
    );
    // The same three read again name no new fact: nothing more reaches the first mate or the crewmates.
    await t.router.route(three, C, [{ ...HERMETIC, run: 103 }]);
    expect(t.firstmate).toHaveLength(2);
    expect(t.delivered.filter((row) => row.taskId === "c1")).toHaveLength(1);
    expect(t.delivered.map((row) => row.taskId).sort()).toEqual(["c1", "c2"]);
  });

  it("is called when the default branch's newest run fails the same test, with no other change open", async () => {
    const t = setup({ main: fixture("jest-color.log") });
    const only = t.change("c1", 1411, A);
    const route = await t.router.route(only, A, [HERMETIC]);
    expect(route?.mainBreak).toEqual({ tests: [VOICE, RATE], main: true, changes: [] });
    expect(t.firstmate).toHaveLength(1);
    expect(t.steers).toEqual([]);
    expect(t.reads).toEqual([101, 900]);
  });

  it("is not called for a different failing test on main", async () => {
    const t = setup({ main: fixture("vitest.log") });
    const only = t.change("c1", 1411, A);
    const route = await t.router.route(only, A, [HERMETIC]);
    expect(route?.mainBreak).toBeUndefined();
    expect(t.firstmate).toEqual([]);
  });

  it("does not count a change that moved on since it failed", async () => {
    const t = setup();
    const one = t.change("c1", 1411, A);
    const two = t.change("c2", 1413, B);
    await t.router.route(one, A, [HERMETIC]);
    t.push(one, C);
    const route = await t.router.route(two, B, [{ ...HERMETIC, run: 102 }]);
    expect(route?.mainBreak).toBeUndefined();
    expect(t.firstmate).toEqual([]);
  });

  it("is not called for two changes that fail in different suites", async () => {
    const t = setup();
    const one = t.change("c1", 1411, A);
    const two = t.change("c2", 1413, B);
    await t.router.route(one, A, [HERMETIC]);
    const route = await t.router.route(two, B, [
      { name: "hermetic-jest", state: "failure", run: 104 },
    ]);
    expect(route?.mainBreak).toBeUndefined();
    expect(route?.failures[0]?.tests).toEqual(["tests/test_rates.py", "tests/test_leads.py"]);
  });
});

describe("the same test failing twice on one change", () => {
  it("stops the loop at the second version: told once to push no more and write one note", async () => {
    const t = setup();
    const id = t.change("c1", 1409, A);
    expect((await t.router.route(id, A, [HERMETIC]))?.stopped).toBeUndefined();
    t.push(id, B);
    const second = await t.router.route(id, B, [{ ...HERMETIC, run: 102 }]);
    expect(second?.stopped).toEqual({ tests: [VOICE, RATE] });
    expect(second?.quiet).toBeUndefined();
    expect(t.firstmate).toEqual([]);
    // The end-of-checks wake of the same version, and later versions, send nothing more.
    const again = await t.router.route(id, B, [{ ...HERMETIC, run: 102 }]);
    expect(again?.quiet).toBe(true);
    t.push(id, C);
    const third = await t.router.route(id, C, [{ ...HERMETIC, run: 103 }]);
    expect(third?.quiet).toBe(true);
  });

  it("does not stop a change whose second failure is another test", async () => {
    const t = setup();
    const id = t.change("c1", 1409, A);
    await t.router.route(id, A, [HERMETIC]);
    t.push(id, B);
    const second = await t.router.route(id, B, [
      { name: "hermetic-jest", state: "failure", run: 104 },
    ]);
    expect(second?.stopped).toBeUndefined();
  });

  it("does not count a failure that was a main break against the change's loop", async () => {
    const t = setup();
    const one = t.change("c1", 1411, A);
    const two = t.change("c2", 1413, B);
    await t.router.route(one, A, [HERMETIC]);
    await t.router.route(two, B, [{ ...HERMETIC, run: 102 }]);
    t.push(one, C);
    const next = await t.router.route(one, C, [{ ...HERMETIC, run: 103 }]);
    // PR #1413 is still red on it at its own version, so this is still a break and no repeat.
    expect(next?.stopped).toBeUndefined();
    expect(next?.mainBreak?.tests).toEqual([VOICE, RATE]);
  });

  it("does not count a failure that main broke as the first of a change's two", async () => {
    const t = setup();
    const one = t.change("c1", 1411, A);
    const two = t.change("c2", 1413, B);
    await t.router.route(one, A, [HERMETIC]);
    await t.router.route(two, B, [{ ...HERMETIC, run: 102 }]);
    // The other change moved on and main is green, so only this change fails the test now: the version it failed on while main was broken does not make this its second.
    t.push(two, C);
    t.push(one, "d".repeat(40));
    const next = await t.router.route(one, "d".repeat(40), [{ ...HERMETIC, run: 103 }]);
    expect(next?.mainBreak).toBeUndefined();
    expect(next?.stopped).toBeUndefined();
  });
});
