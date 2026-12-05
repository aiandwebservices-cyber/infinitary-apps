/**
 * No live session during a wait (`waitSleep.ts`): a crewmate whose turn ends
 * into a wait for checks or for a decision card exits at once, takes no turn
 * while the host watches, and is woken exactly once with the result. Each
 * case drives a real CrewSupervisor through the crew harness and counts the
 * crewmate's prompts.
 */
import { describe, expect, it } from "vitest";
import { endTurn, fakeCrewTimersEachTest } from "../../../tests/helpers/crewHarness";
import { idleLadderHarness, minutes, settle } from "../../../tests/helpers/idleLadderHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { WatchedReading } from "./checkWatch";
import { WAIT_SLEEP_OFF_FLAG, waitSleeps } from "./waitSleep";

fakeCrewTimersEachTest();

const CHANGE = "pull request #7 https://github.com/acme/shop/pull/7";
const head = "head-1";
const running: WatchedReading = {
  kind: "pending",
  head,
  change: CHANGE,
  pending: [
    { name: "hermetic-jest", state: "pending" },
    { name: "money-pg", state: "pending" },
  ],
};
const firstRed: WatchedReading = {
  kind: "pending",
  head,
  change: CHANGE,
  pending: [{ name: "money-pg", state: "pending" }],
  failing: [{ name: "hermetic-jest", state: "failure", run: 42 }],
};
const finished = (state: "success" | "failure"): WatchedReading => ({
  kind: "finished",
  head,
  change: CHANGE,
  checks: [
    { name: "hermetic-jest", state, ...(state === "failure" ? { run: 42 } : {}) },
    { name: "money-pg", state: "success" },
  ],
});

describe("no live session during a wait (waitSleep.ts)", () => {
  const { clock, stopped } = idleLadderHarness();

  /** A stopped crewmate whose change's checks the host now watches, reading `readings` in turn. */
  async function waitingOnChecks(readings: WatchedReading[], sleeps = true) {
    let index = 0;
    const h = await stopped({
      waitSleeps: () => sleeps,
      readCheckWatch: async () => readings[Math.min(index++, readings.length - 1)] as never,
    });
    seedDelivery(h.tasks, h.taskId, {
      ciWatch: { head, since: clock.now, nextAt: clock.now, tries: 0 },
    });
    /** One host tick: the check watch reads once and the idle ladder runs. */
    const tick = async () => {
      clock.now += minutes(2);
      await h.supervisor.watch.pollCheckWatches(clock.now);
      h.supervisor.watch.reconcileIdle(clock.now);
      await settle();
    };
    return { ...h, tick, readCount: () => index };
  }

  it("has no turn while checks run, then one wake that names the failed check and its log", async () => {
    const h = await waitingOnChecks([running, running, firstRed, finished("failure")]);
    const prompts = h.crewmate.promptCalls.length;
    const disposed = h.crewmate.dispose.mock.calls.length;
    // The turn already ended into the wait: the crewmate exits at once, not after ten minutes.
    await h.at(0);
    expect(h.crewmate.dispose.mock.calls.length).toBe(disposed + 1);
    await h.tick();
    await h.tick();
    expect(h.crewmate.promptCalls).toHaveLength(prompts);
    await h.tick();
    expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
    const told = h.crewmate.promptCalls.at(-1) ?? "";
    expect(told).toContain("hermetic-jest (failure)");
    expect(told).toContain("log: https://github.com/acme/shop/actions/runs/42");
    expect(told).toContain("no wake follows when the rest finish");
    await endTurn(h.crewmate, h.taskId, "Looking into hermetic-jest.");
    // The rest finish red: no second wake for this version.
    for (let tick = 0; tick < 4; tick += 1) await h.tick();
    expect(h.readCount()).toBeGreaterThanOrEqual(4);
    expect(h.tasks.get(h.taskId)?.delivery?.ciWatch).toBeUndefined();
    expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
  });

  it("has no turn while checks run, then one wake when they pass", async () => {
    const h = await waitingOnChecks([running, running, running, finished("success")]);
    const prompts = h.crewmate.promptCalls.length;
    await h.at(0);
    for (let tick = 0; tick < 3; tick += 1) await h.tick();
    expect(h.crewmate.promptCalls).toHaveLength(prompts);
    for (let tick = 0; tick < 3; tick += 1) await h.tick();
    expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
    expect(h.crewmate.promptCalls.at(-1)).toContain("The checks on pull request #7");
    expect(h.crewmate.promptCalls.at(-1)).toContain("finished at head-1");
  });

  it("names the log in the finish wake when the first read already sees the checks done", async () => {
    const h = await waitingOnChecks([finished("failure")]);
    const prompts = h.crewmate.promptCalls.length;
    await h.tick();
    await h.tick();
    expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
    expect(h.crewmate.promptCalls.at(-1)).toContain(
      "hermetic-jest (log: https://github.com/acme/shop/actions/runs/42)",
    );
  });

  it("keeps today's crewmate and its two check wakes with the flag off", async () => {
    const h = await waitingOnChecks([firstRed, finished("failure")], false);
    const prompts = h.crewmate.promptCalls.length;
    const disposed = h.crewmate.dispose.mock.calls.length;
    await h.at(0);
    expect(h.crewmate.dispose.mock.calls.length).toBe(disposed);
    await h.tick();
    expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
    await endTurn(h.crewmate, h.taskId, "Looking into hermetic-jest.");
    await h.tick();
    expect(h.crewmate.promptCalls).toHaveLength(prompts + 2);
  });

  it("exits while its decision card waits, and the answer wakes it once", async () => {
    const h = await stopped({ waitSleeps: () => true });
    // A turn raises the card.
    await h.supervisor.steer.steerCrewmate(h.taskId, "Ask the captain which course to take.");
    await settle();
    await h.specs[0]?.onCard?.({
      title: "Pick a course",
      body: "<p>Pick the course to take.</p><p>Both keep the crew on schedule.</p>",
      actions: [
        { id: "hold", label: "Hold course" },
        { id: "change", label: "Plot new course", default: true },
      ],
    });
    const disposed = h.crewmate.dispose.mock.calls.length;
    // The card shows once the turn that raised it closes out.
    await endTurn(h.crewmate, h.taskId, "The course is the captain's call.");
    const prompts = h.crewmate.promptCalls.length;
    await h.at(minutes(1));
    expect(h.crewmate.dispose.mock.calls.length).toBe(disposed + 1);
    await h.at(minutes(60));
    expect(h.crewmate.promptCalls).toHaveLength(prompts);
    const card = h.cards().find((one) => one.title === "Pick a course");
    expect(card).toBeDefined();
    h.supervisor.cardActions.act(card?.id ?? "", "hold");
    await settle();
    await h.at(minutes(61));
    expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
    expect(h.crewmate.promptCalls.at(-1)).toContain("Hold course");
  });

  it("is on for the AeroCRM project only, and the flag turns it off", () => {
    expect(waitSleeps("aerocrm", false)).toBe(true);
    expect(waitSleeps("AeroCRM", false)).toBe(true);
    expect(waitSleeps("aerocrm", true)).toBe(false);
    expect(waitSleeps("shop", false)).toBe(false);
    expect(waitSleeps(undefined, false)).toBe(false);
    expect(WAIT_SLEEP_OFF_FLAG).toBe("wait-sleep-off");
  });
});
