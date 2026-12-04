import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { releaseDisjointWaits } from "./disjointWaits";

/** A started blocker on branch `b` whose branch changes `changed`, and an unstarted waiter with `planned`. */
function setup(changed: string[] | null, planned: string[] | undefined) {
  const tasks = new TaskService({ db: freshDatabase(), strict: true });
  seedTask(tasks, {
    id: "blocker",
    title: "Blocker",
    status: "running",
    repoId: "r",
    repoDir: "/r",
    worktreeDir: "/w",
    branch: "b",
  });
  seedTask(tasks, {
    id: "waiter",
    title: "Waiter",
    status: "queued",
    repoId: "r",
    blockedBy: ["blocker"],
    ...(planned ? { shape: { kind: "unclear", planned_files: planned } } : {}),
  });
  const workspace = {
    branchHead: async () => "abc",
    reviewChangedFiles: async () => changed,
  };
  const release = () => releaseDisjointWaits({ tasks, workspace });
  const waits = () => tasks.graph.liveBlocks("waiter").length;
  return { tasks, release, waits };
}

describe("releaseDisjointWaits", () => {
  it("ends a wait whose blocker changes none of the planned files, and records why", async () => {
    const { tasks, release, waits } = setup(["src/a.ts"], ["src/b.ts", "docs/"]);
    expect(waits()).toBe(1);
    await release();
    expect(waits()).toBe(0);
    const event = tasks.timeline("waiter").find((e) => e.kind === "unlinked");
    expect(event?.text).toContain("changes none of this task's planned files");
  });

  it("keeps the wait when the blocker changes a planned file or a file in a planned folder", async () => {
    for (const planned of [["src/a.ts"], ["src/"]]) {
      const { release, waits } = setup(["src/a.ts"], planned);
      await release();
      expect(waits()).toBe(1);
    }
  });

  it("keeps the wait when overlap is unknown", async () => {
    for (const [changed, planned] of [
      [["src/a.ts"], undefined], // no plan
      [null, ["x.ts"]], // blocker's diff unreadable
      [[], ["x.ts"]], // blocker has changed nothing yet
    ] as const) {
      const { release, waits } = setup(changed ? [...changed] : changed, planned && [...planned]);
      await release();
      expect(waits()).toBe(1);
    }
  });
});
