/**
 * The idle watchdog (docs/report-sort.md, "The idle watchdog"): an active
 * crewmate idle past the watchdog's minutes is woken with the next step its
 * newest event left, exits when nothing is left, and is never touched while
 * a real blocker holds it. Each case drives a real CrewSupervisor through
 * the crew harness (tests/helpers/crewHarness.ts) and reads the lane, the
 * record and the timeline.
 */
import { describe, expect, it } from "vitest";
import { endTurn, fakeCrewTimersEachTest } from "../../../tests/helpers/crewHarness";
import { idleLadderHarness, minutes, settle } from "../../../tests/helpers/idleLadderHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import type { TaskEvent } from "../storage/taskEventStore";
import { seedTask } from "../tasks/seedTask";
import { IDLE_NUDGE_TEXT } from "./idleWakes";
import { IDLE_WATCHDOG_MS, nextStepOf, WATCHDOG_WAKES } from "./idleWatchdog";

fakeCrewTimersEachTest();

describe("the idle watchdog (docs/report-sort.md)", () => {
  const { clock, stopped } = idleLadderHarness();

  const wakes = (tasks: Awaited<ReturnType<typeof stopped>>["tasks"], taskId: string) =>
    tasks
      .timeline(taskId)
      .filter((event) => event.kind === "steered" && event.actor === "supervisor");
  const resolveCard = (h: Awaited<ReturnType<typeof stopped>>) =>
    h.tasks.capture.recordCardResolved(h.taskId, {
      cardId: "card-limit",
      title: "Passed its $200 limit",
      action: "allow-more",
    });

  describe("a next step with nothing in the way", () => {
    it("wakes the crewmate with the step after ten idle minutes, once, as a task event", async () => {
      const h = await stopped();
      resolveCard(h);
      const prompts = h.crewmate.promptCalls.length;
      await h.at(IDLE_WATCHDOG_MS - 1);
      expect(h.crewmate.promptCalls).toHaveLength(prompts);
      await h.at(IDLE_WATCHDOG_MS);
      expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
      const told = h.crewmate.promptCalls.at(-1) ?? "";
      expect(told).toContain("a card of your task was resolved");
      expect(told).toContain('card "Passed its $200 limit": allow-more');
      expect(told).not.toBe(IDLE_NUDGE_TEXT);
      expect(wakes(h.tasks, h.taskId)).toHaveLength(1);
      expect(h.sorts.filter(({ rule }) => rule === "idle-watchdog")).toHaveLength(1);
      // Its turn ends without word: the same step is not told again.
      await endTurn(h.crewmate, h.taskId);
      await h.at(IDLE_WATCHDOG_MS * 3);
      expect(wakes(h.tasks, h.taskId).length).toBeLessThanOrEqual(WATCHDOG_WAKES);
      expect(h.crewmate.promptCalls.filter((prompt) => prompt === told)).toHaveLength(1);
    });

    it("reads the minutes from the setting", async () => {
      const h = await stopped({ idleWatchdogMs: () => minutes(3) });
      resolveCard(h);
      const prompts = h.crewmate.promptCalls.length;
      await h.at(minutes(3) - 1);
      expect(h.crewmate.promptCalls).toHaveLength(prompts);
      await h.at(minutes(3));
      expect(h.crewmate.promptCalls).toHaveLength(prompts + 1);
    });

    it("tells no step when the crewmate spoke after the newest step event", async () => {
      const h = await stopped();
      resolveCard(h);
      h.specs[0]?.onProgress?.("Carried on.");
      const prompts = h.crewmate.promptCalls.length;
      await h.at(IDLE_WATCHDOG_MS);
      const told = h.crewmate.promptCalls.slice(prompts);
      expect(told.some((prompt) => prompt.includes("That leaves a next step"))).toBe(false);
    });
  });

  describe("nothing left to do", () => {
    it("lets a crewmate whose work is finished exit, and a later event resumes it", async () => {
      const h = await stopped();
      seedDelivery(h.tasks, h.taskId, { finishedAt: clock.now });
      const prompts = h.crewmate.promptCalls.length;
      const disposed = h.crewmate.dispose.mock.calls.length;
      await h.at(IDLE_WATCHDOG_MS);
      expect(h.crewmate.dispose.mock.calls.length).toBe(disposed + 1);
      expect(h.crewmate.promptCalls).toHaveLength(prompts);
      expect(h.tasks.get(h.taskId)?.status).toBe("active");
      expect(h.sorts.filter(({ rule }) => rule === "idle-watchdog")).toHaveLength(1);
      // A review finding or a failed check is the next event on its lane.
      await h.supervisor.steer.steerCrewmate(h.taskId, "A check failed on your change.");
      await settle();
      expect(h.crewmate.promptCalls.length).toBeGreaterThan(prompts);
    });

    it("lets a crewmate whose open change waits on its checks exit", async () => {
      const h = await stopped({ readCheckWatch: async () => ({ state: "pending" }) as never });
      seedDelivery(h.tasks, h.taskId, {
        ciWatch: { head: "head-1", since: clock.now, nextAt: clock.now + minutes(5), tries: 0 },
      });
      const disposed = h.crewmate.dispose.mock.calls.length;
      await h.at(IDLE_WATCHDOG_MS);
      expect(h.crewmate.dispose.mock.calls.length).toBe(disposed + 1);
      expect(h.tasks.get(h.taskId)?.status).toBe("active");
    });

    it("keeps a crewmate that still has work running", async () => {
      const h = await stopped();
      const disposed = h.crewmate.dispose.mock.calls.length;
      await h.at(IDLE_WATCHDOG_MS);
      expect(h.crewmate.dispose.mock.calls.length).toBe(disposed);
    });
  });

  describe("a real blocker", () => {
    const untouched = async (h: Awaited<ReturnType<typeof stopped>>) => {
      resolveCard(h);
      const prompts = h.crewmate.promptCalls.length;
      const disposed = h.crewmate.dispose.mock.calls.length;
      await h.at(IDLE_WATCHDOG_MS * 2);
      expect(h.crewmate.promptCalls).toHaveLength(prompts);
      expect(h.crewmate.dispose.mock.calls.length).toBe(disposed);
      expect(wakes(h.tasks, h.taskId)).toEqual([]);
    };

    it("is not woken while an open blocks link stands", async () => {
      const h = await stopped();
      const owner = seedTask(h.tasks, { id: "owner", title: "Fix the fixture", status: "running" });
      h.tasks.graph.link(owner.id, h.taskId, "blocks", "firstmate");
      await untouched(h);
    });

    it("is not woken while a captain gate holds it", async () => {
      const h = await stopped();
      h.tasks.placement.setGate(h.taskId, { kind: "captain", ref: "head", reason: "the CI cap" });
      await untouched(h);
    });

    it("is not woken while an at-time gate holds it", async () => {
      const h = await stopped();
      h.tasks.placement.setGate(h.taskId, {
        kind: "at-time",
        until: clock.now + minutes(120),
        reason: "checks settle",
      });
      await untouched(h);
    });
  });

  describe("the step an event leaves (nextStepOf)", () => {
    let id = 0;
    const event = (
      kind: TaskEvent["kind"],
      actor: TaskEvent["actor"],
      text = `${kind} text`,
    ): TaskEvent => {
      id += 1;
      return {
        id,
        taskId: "t",
        at: id,
        actor,
        kind,
        text,
        data: null,
        ref: null,
        feed: false,
      };
    };

    it.each(["decided", "card_resolved", "steered"] as const)(
      "reads a newest %s as a step",
      (kind) => {
        expect(nextStepOf([event("report", "crewmate"), event(kind, "firstmate", "go")])).toEqual({
          event: kind,
          text: "go",
        });
      },
    );

    it("skips the host's notes, and is told once a host steer follows the step", () => {
      const step = event("card_resolved", "captain");
      expect(nextStepOf([step, event("note", "host")])?.event).toBe("card_resolved");
      expect(nextStepOf([step, event("steered", "supervisor"), event("note", "host")])).toBe(
        undefined,
      );
    });

    it("reads no step after a crewmate event or a plain host event", () => {
      expect(nextStepOf([event("card_resolved", "captain"), event("report", "crewmate")])).toBe(
        undefined,
      );
      expect(nextStepOf([event("card_resolved", "captain"), event("ci", "host")])).toBe(undefined);
    });

    it("reads no step in a failed turn, which the ladder routes itself", () => {
      expect(nextStepOf([event("report", "crewmate"), event("failed", "host")])).toBe(undefined);
    });

    it("stops after two wakes in a row with no word from the crewmate", () => {
      const quiet = [
        event("steered", "captain"),
        event("steered", "supervisor"),
        event("steered", "captain"),
        event("steered", "supervisor"),
        event("steered", "captain"),
      ];
      expect(nextStepOf(quiet)).toBe(undefined);
      expect(nextStepOf([event("report", "crewmate"), ...quiet.slice(2)])?.event).toBe("steered");
    });
  });
});
