/**
 * A wait that stacks (docs/task-graph.md): the ready sweep starts a blocked
 * task on its blocker's reviewed, pushed version, and the start records a
 * task event that names that base. Each case drives a real CrewSupervisor
 * through the crew harness (tests/helpers/crewHarness.ts).
 */
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { seedTask } from "../tasks/seedTask";

fakeCrewTimersEachTest();

const HEAD = "a".repeat(40);

function stacked(opts: { review?: "pass" | "findings" } = {}) {
  const ctx = setup(fakeCrewmate());
  const { tasks, workspace } = ctx;
  const approvedBaseAt = vi.fn(async (_repo: string, head: string, ref: string) => ({
    sha: head,
    ref,
    fetch: "none" as const,
  }));
  Object.assign(workspace, { approvedBaseAt });
  const blocker = seedTask(tasks, {
    id: "blocker",
    title: "Blocker",
    status: "running",
    worktreeDir: "/w",
    branch: "inf/blocker",
  });
  seedDelivery(tasks, blocker.id, {
    mode: "direct-pr",
    prNumber: 7,
    headSha: HEAD,
    reviewVerdict: opts.review ?? "pass",
    reviewSha: HEAD,
  });
  seedTask(tasks, { id: "waiter", title: "Waiter", status: "queued", blockedBy: [blocker.id] });
  return { ...ctx, blocker, approvedBaseAt };
}

describe("a start stacked on a reviewed blocker", () => {
  it("begins the waiter on the blocker's reviewed version and records the base", async () => {
    const { supervisor, tasks, workspace, blocker, approvedBaseAt } = stacked();
    await supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(approvedBaseAt).toHaveBeenCalledWith(
      expect.any(String),
      HEAD,
      "inf/blocker",
      "origin",
      "reviewed",
    );
    const base = vi.mocked(workspace.createTaskWorktree).mock.calls.at(-1)?.[2];
    expect(base).toMatchObject({ sha: HEAD, ref: "inf/blocker" });
    expect(tasks.get("waiter")?.status).toBe("active");
    expect(
      tasks.timeline("waiter").find((event) => event.text.includes("starts stacked on"))?.text,
    ).toContain(`${blocker.key}'s reviewed version ${HEAD.slice(0, 7)} of inf/blocker`);
    // The wait stays: the waiter's merge still follows its blocker.
    expect(tasks.graph.liveBlocks("waiter")).toHaveLength(1);
  });

  it("starts nothing before the review passed", async () => {
    const { supervisor, tasks, workspace } = stacked({ review: "findings" });
    await supervisor.watch.sweepGates(Date.now());
    await tick();
    expect(tasks.get("waiter")?.status).toBe("open");
    expect(workspace.createTaskWorktree).not.toHaveBeenCalledWith(
      "waiter",
      expect.anything(),
      expect.anything(),
    );
  });
});
