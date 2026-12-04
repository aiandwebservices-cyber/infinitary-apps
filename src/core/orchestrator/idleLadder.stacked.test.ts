/**
 * A wait that stacks (docs/task-graph.md): a task started on its blocker's
 * reviewed version hears once for each fact that moves its base.
 */
import { describe, expect, it, vi } from "vitest";
import { endTurn, fakeCrewmate, fakeCrewTimersEachTest } from "../../../tests/helpers/crewHarness";
import { idleLadderHarness, minutes, settle } from "../../../tests/helpers/idleLadderHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { seedTask } from "../tasks/seedTask";
import { renderWake } from "./wakes";

fakeCrewTimersEachTest();

describe("a task started stacked on its blocker", () => {
  const { clock, clockedSetup } = idleLadderHarness();

  // A wait that stacks: a task started on its blocker's reviewed version hears once when that
  // blocker's branch changed after review, and once when it merged (docs/task-graph.md).
  it("tells a stacked task once when its blocker's branch changed, and once when it merged", async () => {
    const crewmate = fakeCrewmate();
    const { supervisor, tasks } = clockedSetup(crewmate);
    const head = "4c2e8a1f6b3d9e7a5c1f8b2d4e6a9c3f7b1d5e8a";
    const newer = "9d3a6e2b7c1f9d3a6e2b7c1f9d3a6e2b7c1f9d3a";
    const branch = "inf/csv-export-a1b2";
    const base = seedTask(tasks, {
      id: "base",
      title: "Add the CSV export",
      status: "completed",
      worktreeDir: "/work/base",
      sessionFile: "/tmp/base.jsonl",
      branch,
    });
    const later = seedTask(tasks, {
      id: "later",
      title: "Show the export in the panel",
      status: "completed",
      worktreeDir: "/work/later",
      sessionFile: "/tmp/later.jsonl",
      shape: { kind: "implement", stacked_on: { task: base.key, branch, head } },
    });
    tasks.graph.link(base.id, later.id, "blocks", "firstmate");
    seedDelivery(tasks, base.id, { headSha: head });
    const wake = (state: "changed" | "merged") =>
      renderWake({
        facts: {
          kind: "stacked-base",
          state,
          base: { key: base.key, title: base.title, branch, head },
          ...(state === "changed" ? { now: newer } : {}),
        },
      });
    const heard = () => [
      ...crewmate.promptCalls,
      ...vi.mocked(crewmate.steer).mock.calls.map(([text]) => String(text)),
    ];
    const count = (text: string) => heard().filter((line) => line.includes(text)).length;

    await supervisor.watch.sweepGates(clock.now);
    await settle();
    expect(count(wake("changed"))).toBe(0);

    seedDelivery(tasks, base.id, { headSha: newer });
    for (let sweep = 0; sweep < 2; sweep++) {
      clock.now += minutes(30);
      await supervisor.watch.sweepGates(clock.now);
      await settle();
    }
    expect(count(wake("changed"))).toBe(1);

    await endTurn(crewmate, later.id, "Rebased onto the new version.");
    tasks.close(base.id, { status: "done", reason: "merged", actor: "captain" });
    for (let sweep = 0; sweep < 2; sweep++) {
      clock.now += minutes(30);
      await supervisor.watch.sweepGates(clock.now);
      await settle();
    }
    expect(count(wake("merged"))).toBe(1);
    // The blocker's close is told here, not by the wait's own carry-on steer.
    expect(heard().some((text) => text.includes("Carry on from where you stopped"))).toBe(false);
  });
});
